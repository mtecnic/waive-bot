import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContentWriter } from '../../../src/main/backup/content';
import type { Manifest } from '../../../src/main/backup/content';
import { BackupError, deriveKey, newHeader, SealingWriter } from '../../../src/main/backup/format';
import { openBackup } from '../../../src/main/backup/open';
import { Settings } from '../../../src/shared/settings';
import { openSqlite } from '../../../src/agent-host/storage/sqlite';
import { dropPc, makePc, openDeps, PASSWORD } from './fixture';
import type { Pc } from './fixture';

/** Files somebody made by hand, with the right password: whoever knows it can write anything into the locked part. */

const NOW = new Date('2026-12-25T10:30:00Z');
const MANIFEST: Manifest = { v: 1, madeAt: NOW.toISOString(), app: '1.0.0', system: 'win32', home: 'C:\\Users\\x', documents: 'C:\\Users\\x\\Documents', layouts: { settings: 1, scheduler: 1, outbox: 1 }, folders: [{ bots: ['assistant'], was: 'C:\\Users\\x\\bot' }], again: [] };
const SETTINGS = Buffer.from(JSON.stringify(Settings.parse({})));

let pc: Pc;
let key: Buffer;
const made = newHeader();
beforeAll(async () => {
  pc = makePc('hand');
  key = await deriveKey(PASSWORD, made.header);
});
afterAll(() => dropPc(pc));

async function file(write: (content: ContentWriter, raw: (data: Buffer) => Promise<void>) => Promise<void>): Promise<string> {
  const out: Buffer[] = [made.bytes];
  const sealed = new SealingWriter(key, made.header, made.bytes, (part) => Promise.resolve(void out.push(part)));
  await write(new ContentWriter(sealed), (data) => sealed.write(data));
  await sealed.end();
  const path = join(pc.root, 'hand.waivebackup');
  writeFileSync(path, Buffer.concat(out));
  return path;
}

async function outcome(write: Parameters<typeof file>[0]): Promise<string> {
  const source = await file(write);
  try {
    const opened = await openBackup(openDeps(pc, NOW), { source, password: PASSWORD, signal: new AbortController().signal, progress: () => undefined });
    rmSync(opened.folder, { recursive: true });
    return 'opened';
  } catch (err) {
    // Whatever was refused leaves nothing behind.
    expect(readdirSync(join(pc.dir, 'restore'))).toEqual([]);
    return err instanceof BackupError ? err.code : String(err);
  }
}

const framed = (value: unknown): Buffer => {
  const json = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length);
  return Buffer.concat([length, json]);
};
const tail = (body: Buffer): Buffer => Buffer.concat([Buffer.from([1]), createHash('sha256').update(body).digest()]);

/** A whole and valid file with `more` in the middle of it. */
const withMore = (more: (content: ContentWriter) => Promise<void>) =>
  outcome(async (content) => {
    await content.manifest(MANIFEST);
    await content.file('data/settings.json', SETTINGS);
    await more(content);
    await content.end([]);
  });

describe('a backup made by hand', () => {
  it('opens when it is right', async () => {
    expect(await withMore((content) => content.file('bots/0/a/b.txt', Buffer.from('x')))).toBe('opened');
  });

  it.each([
    'data/approvals/grants.json',
    'data/trust/folders.json',
    'data/vault.json',
    'data/restore.json',
    'data/audit/audit.jsonl',
    'data/relay/state.json',
    'data/win-container/proof.json',
    'data/Local State',
    'data/sessions/../approvals/grants.json',
    'data/sessions/x.exe',
    'data/skills/../trust/folders.json',
    'data/skills/a:b',
    'data/skills/NUL',
    'data/Settings.json',
    'data',
    'bots/1/a.txt',
    'bots/00/a.txt',
    'bots/0',
    'bots/a/b',
    'elsewhere/a',
    '/etc/passwd',
    '../../x',
    'C:\\x',
  ])('is refused with a file called %s', async (name) => {
    expect(await withMore((content) => content.file(name, Buffer.from('{}')))).toBe('contents');
    expect(existsSync(join(pc.dir, 'approvals'))).toBe(false);
  });

  it('is refused with two files of one name, or a kept file that is not what it is called', async () => {
    expect(
      await withMore(async (content) => {
        await content.file('bots/0/A.txt', Buffer.from('1'));
        await content.file('bots/0/a.TXT', Buffer.from('2'));
      }),
    ).toBe('contents');
    expect(await withMore((content) => content.file(`data/attachments/quarantine/${'a'.repeat(64)}`, Buffer.from('not that')))).toBe('contents');
  });

  it('is refused without settings, or with settings the app would not take', async () => {
    expect(
      await outcome(async (content) => {
        await content.manifest(MANIFEST);
        await content.end([]);
      }),
    ).toBe('contents');
    expect(
      await outcome(async (content) => {
        await content.manifest(MANIFEST);
        await content.file('data/settings.json', Buffer.from('{"bots":5}'));
        await content.end([]);
      }),
    ).toBe('contents');
  });

  it('is refused when it was made by a newer version, by any of its numbers', async () => {
    for (const change of [{ app: '2.0.0' }, { layouts: { ...MANIFEST.layouts, settings: 999 } }, { layouts: { ...MANIFEST.layouts, scheduler: 999 } }, { layouts: { ...MANIFEST.layouts, outbox: 999 } }])
      expect(
        await outcome(async (content) => {
          await content.manifest({ ...MANIFEST, ...change });
          await content.end([]);
        }),
      ).toBe('newer-app');
  });

  it('is refused when what is inside does not add up', async () => {
    const start = async (raw: (data: Buffer) => Promise<void>): Promise<void> => {
      await raw(framed(MANIFEST));
      await raw(framed({ k: 'file', n: 'data/settings.json', s: SETTINGS.length }));
      await raw(SETTINGS);
      await raw(tail(SETTINGS));
    };
    const cases: Record<string, (raw: (data: Buffer) => Promise<void>) => Promise<void>> = {
      'no end': start,
      'a wrong count': async (raw) => {
        await start(raw);
        await raw(framed({ k: 'end', c: 2, x: [] }));
      },
      'something after the end': async (raw) => {
        await start(raw);
        await raw(Buffer.concat([framed({ k: 'end', c: 1, x: [] }), Buffer.from('more')]));
      },
      'a wrong digest': async (raw) => {
        await raw(framed(MANIFEST));
        await raw(framed({ k: 'file', n: 'data/settings.json', s: SETTINGS.length }));
        await raw(SETTINGS);
        await raw(tail(Buffer.from('else')));
        await raw(framed({ k: 'end', c: 1, x: [] }));
      },
      'a file said to be larger than it is': async (raw) => {
        await raw(framed(MANIFEST));
        await raw(framed({ k: 'file', n: 'data/settings.json', s: 10 ** 9 }));
        await raw(SETTINGS);
      },
      'a manifest that is none': (raw) => raw(framed({ ...MANIFEST, more: true })),
      'a length beyond every limit': (raw) => raw(Buffer.from([0xff, 0xff, 0xff, 0xff])),
      'no JSON': (raw) => raw(framed('{')),
      nothing: () => Promise.resolve(),
    };
    for (const [what, write] of Object.entries(cases)) expect([what, await outcome((_content, raw) => write(raw))]).toEqual([what, 'contents']);
    const huge = async (raw: (data: Buffer) => Promise<void>): Promise<void> => {
      await start(raw);
      await raw(framed({ k: 'file', n: 'data/sessions/a.jsonl', s: 10 ** 12 }));
    };
    expect(await outcome((_content, raw) => huge(raw))).toBe('too-large');
  });

  it('is refused with a database that brings statements of its own', async () => {
    const path = join(pc.root, 'made.sqlite');
    const db = openSqlite(path);
    db.exec('CREATE TABLE drafts (id TEXT); CREATE TRIGGER t AFTER INSERT ON drafts BEGIN DELETE FROM drafts; END; PRAGMA journal_mode = DELETE');
    db.close();
    expect(await withMore((content) => content.file('data/mail/outbox.sqlite', readFileSync(path)))).toBe('contents');
    expect(await withMore((content) => content.file('data/scheduler/scheduler.sqlite', Buffer.from('no database at all, but long enough to be looked at')))).toBe('contents');
  });

  it('passes over a file that changed while it was read, and takes the one that follows', async () => {
    const source = await file(async (content) => {
      await content.manifest(MANIFEST);
      await content.file('data/settings.json', SETTINGS);
      expect(await content.stream('bots/0/big.bin', 5, async (put) => (await put(Buffer.from('ab')), true))).toBe(false);
      expect(await content.stream('bots/0/big.bin', 2, async (put) => (await put(Buffer.from('abc')), true))).toBe(false);
      expect(await content.stream('bots/0/big.bin', 2, async (put) => (await put(Buffer.from('ab')), false))).toBe(false);
      expect(await content.stream('bots/0/big.bin', 2, async (put) => (await put(Buffer.from('ok')), true))).toBe(true);
      await content.end([]);
    });
    const opened = await openBackup(openDeps(pc, NOW), { source, password: PASSWORD, signal: new AbortController().signal, progress: () => undefined });
    expect(opened.folders).toEqual([{ bots: ['assistant'], was: 'C:\\Users\\x\\bot', files: 1, bytes: 2 }]);
  });
});
