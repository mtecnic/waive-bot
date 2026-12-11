import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AUDIT_GENESIS, AUDIT_REDACTED, AuditLog } from '../../src/main/audit/auditLog';
import type { AuditEntry, AuditInput } from '../../src/shared/audit';

const SECRET = 'sk-canary-9f8e7d6c5b4a';

describe('AuditLog', () => {
  let dir: string;
  let secrets: string[];
  let tick: number;
  const open = (): AuditLog => new AuditLog(dir, { now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)), secrets: () => secrets });
  const file = (): string => join(dir, 'audit.jsonl');
  const lines = async (): Promise<string[]> => (await readFile(file(), 'utf8')).split('\n').filter((line) => line !== '');
  const entry = (n: number): AuditInput => ({ kind: 'tool', botId: 'assistant', runId: `run-${n}`, tool: 'write_file', action: 'write', status: 'ok', resource: `file-${n}.txt` });
  const fill = async (log: AuditLog, count: number): Promise<AuditEntry[]> => {
    const out: AuditEntry[] = [];
    for (let i = 1; i <= count; i++) out.push(await log.append(entry(i)));
    return out;
  };

  beforeEach(async () => {
    dir = join(await mkdtemp(join(tmpdir(), 'waivebot-audit-')), 'audit');
    secrets = [];
    tick = 0;
  });
  afterEach(async () => {
    await rm(join(dir, '..'), { recursive: true, force: true });
  });

  it('writes one JSON entry per line, numbered from 1, each chained to the one before', async () => {
    const log = open();
    const written = await fill(log, 3);
    expect(written.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(written[0]?.prevHash).toBe(AUDIT_GENESIS);
    expect(written[1]?.prevHash).toBe(written[0]?.hash);
    expect(written[2]?.prevHash).toBe(written[1]?.hash);
    for (const e of written) expect(e.hash).toMatch(/^[0-9a-f]{64}$/);
    const stored = (await lines()).map((line) => JSON.parse(line) as AuditEntry);
    expect(stored).toEqual(written);
    expect(await log.verify()).toEqual({ ok: true });
  });

  it('an empty log verifies', async () => {
    expect(await open().verify()).toEqual({ ok: true });
    expect(await open().read({ limit: 10 })).toEqual([]);
  });

  it('keeps the order of appends made at the same moment (one writer)', async () => {
    const log = open();
    const written = await Promise.all(Array.from({ length: 40 }, (_, i) => log.append(entry(i + 1))));
    expect(written.map((e) => e.seq)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect((await lines()).map((line) => (JSON.parse(line) as AuditEntry).resource)).toEqual(Array.from({ length: 40 }, (_, i) => `file-${i + 1}.txt`));
    expect(await log.verify()).toEqual({ ok: true });
  });

  it('continues the chain after a restart', async () => {
    await fill(open(), 3);
    const log = open();
    const next = await log.append(entry(4));
    expect(next.seq).toBe(4);
    expect(await log.verify()).toEqual({ ok: true });
    expect(await open().verify()).toEqual({ ok: true });
  });

  describe('verify reports the first broken entry', () => {
    it('one changed byte', async () => {
      await fill(open(), 5);
      const text = await readFile(file(), 'utf8');
      await writeFile(file(), text.replace('file-3.txt', 'file-8.txt'));
      expect(await open().verify()).toEqual({ ok: false, brokenAtSeq: 3 });
    });

    it('a changed byte inside a hash', async () => {
      const written = await fill(open(), 4);
      const hash = written[1]?.hash ?? '';
      const flipped = (hash.startsWith('0') ? '1' : '0') + hash.slice(1);
      const all = await lines();
      all[1] = (all[1] ?? '').replace(`"hash":"${hash}"`, `"hash":"${flipped}"`);
      await writeFile(file(), `${all.join('\n')}\n`);
      expect(await open().verify()).toEqual({ ok: false, brokenAtSeq: 2 });
    });

    it('a deleted line', async () => {
      await fill(open(), 5);
      const all = await lines();
      all.splice(1, 1);
      await writeFile(file(), `${all.join('\n')}\n`);
      expect(await open().verify()).toEqual({ ok: false, brokenAtSeq: 2 });
    });

    it('reordered lines', async () => {
      await fill(open(), 5);
      const all = await lines();
      [all[2], all[3]] = [all[3] as string, all[2] as string];
      await writeFile(file(), `${all.join('\n')}\n`);
      expect(await open().verify()).toEqual({ ok: false, brokenAtSeq: 3 });
    });

    it('lines cut off the end, or the whole file removed', async () => {
      await fill(open(), 5);
      const all = await lines();
      await writeFile(file(), `${all.slice(0, 3).join('\n')}\n`);
      expect(await open().verify()).toEqual({ ok: false, brokenAtSeq: 4 });
      await rm(file());
      expect(await open().verify()).toEqual({ ok: false, brokenAtSeq: 1 });
    });

    it('an added field and an inserted line', async () => {
      await fill(open(), 3);
      const all = await lines();
      const edited = { ...(JSON.parse(all[0] ?? '') as AuditEntry), note: 'added later' };
      await writeFile(file(), `${[JSON.stringify(edited), ...all.slice(1)].join('\n')}\n`);
      expect(await open().verify()).toEqual({ ok: false, brokenAtSeq: 1 });
      await writeFile(file(), `${[all[0], all[0], ...all.slice(1)].join('\n')}\n`);
      expect(await open().verify()).toEqual({ ok: false, brokenAtSeq: 2 });
    });

    it('a write that was cut short: the damage is reported and later entries still go on their own lines', async () => {
      await fill(open(), 2);
      await writeFile(file(), `${await readFile(file(), 'utf8')}{"seq":3,"at":"2026`);
      const log = open();
      const next = await log.append(entry(3));
      expect(next.seq).toBe(3);
      expect((await lines()).length).toBe(4);
      expect(await log.verify()).toEqual({ ok: false, brokenAtSeq: 3 });
    });
  });

  it('pages backwards, newest first', async () => {
    const log = open();
    await fill(log, 25);
    const first = await log.read({ limit: 10 });
    expect(first.map((e) => e.seq)).toEqual([25, 24, 23, 22, 21, 20, 19, 18, 17, 16]);
    const second = await log.read({ limit: 10, beforeSeq: first[first.length - 1]?.seq });
    expect(second.map((e) => e.seq)).toEqual([15, 14, 13, 12, 11, 10, 9, 8, 7, 6]);
    const third = await log.read({ limit: 10, beforeSeq: 6 });
    expect(third.map((e) => e.seq)).toEqual([5, 4, 3, 2, 1]);
    expect(await log.read({ limit: 10, beforeSeq: 1 })).toEqual([]);
  });

  describe('secrets (P-166)', () => {
    it('replaces a known secret value in every free-text field, by exact match, before hashing', async () => {
      secrets = [SECRET];
      const log = open();
      const written = await log.append({
        kind: 'tool',
        botId: 'assistant',
        runId: `run-${SECRET}`,
        sessionId: 'chat-1',
        tool: 'web_fetch',
        action: `get ${SECRET}`,
        status: `failed ${SECRET}`,
        resource: `https://api.example.com/?key=${SECRET}`,
        detail: `Authorization: Bearer ${SECRET} was sent twice: ${SECRET}`,
        payloadHash: 'abc',
      });
      const raw = await readFile(file(), 'utf8');
      expect(raw).not.toContain(SECRET);
      expect(written.resource).toBe(`https://api.example.com/?key=${AUDIT_REDACTED}`);
      expect(written.detail).toBe(`Authorization: Bearer ${AUDIT_REDACTED} was sent twice: ${AUDIT_REDACTED}`);
      expect(written.runId).toContain(AUDIT_REDACTED);
      expect(written.action).toContain(AUDIT_REDACTED);
      expect(written.status).not.toContain(SECRET);
      expect(await log.verify()).toEqual({ ok: true });
    });

    it('also removes values it was told about directly, and leaves near-matches alone', async () => {
      const log = open();
      log.noteSecret(SECRET);
      const written = await log.append({ kind: 'secret', status: 'released', detail: `${SECRET} and ${SECRET.toUpperCase()} and ${SECRET.slice(0, -1)}` });
      expect(written.detail).toBe(`${AUDIT_REDACTED} and ${SECRET.toUpperCase()} and ${SECRET.slice(0, -1)}`);
    });

    it('removes the longer of two overlapping secrets whole', async () => {
      secrets = ['token-abc', 'token-abc-extended'];
      const written = await open().append({ kind: 'tool', status: 'ok', detail: 'used token-abc-extended here' });
      expect(written.detail).toBe(`used ${AUDIT_REDACTED} here`);
    });

    it('does not treat very short values as secrets', async () => {
      secrets = ['ok', ''];
      const written = await open().append({ kind: 'tool', status: 'ok', detail: 'ok then' });
      expect(written).toMatchObject({ status: 'ok', detail: 'ok then' });
    });
  });

  it('caps resource and detail, and keeps only the fields an entry has', async () => {
    const log = open();
    const written = await log.append({
      kind: 'tool',
      status: 'ok',
      resource: 'r'.repeat(10_000),
      detail: 'd'.repeat(10_000),
      body: 'the whole file content',
      payload: { content: 'x' },
    } as AuditInput);
    expect(written.resource).toHaveLength(2048);
    expect(written.detail).toHaveLength(4000);
    expect(Object.keys(written).sort()).toEqual(['at', 'detail', 'hash', 'kind', 'prevHash', 'resource', 'seq', 'status']);
    expect(await readFile(file(), 'utf8')).not.toContain('whole file content');
  });

  it('a secret cut by the cap is still removed, because redaction comes first', async () => {
    secrets = [SECRET];
    const written = await open().append({ kind: 'tool', status: 'ok', resource: `${'r'.repeat(2040)}${SECRET}` });
    expect(written.resource).not.toContain(SECRET.slice(0, 8));
  });
});
