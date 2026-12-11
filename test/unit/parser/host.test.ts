import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXTRACT_ALLOWANCE_TOKENS, attachmentHeader } from '../../../src/shared/attachments';
import type { ParserJob, ParserReply } from '../../../src/shared/attachments';
import { defaultBot } from '../../../src/shared/bots';
import type { SandboxPolicy } from '../../../src/shared/sandbox';
import { Settings } from '../../../src/shared/settings';
import { cacheKey, createExtractCache, isCacheable } from '../../../src/agent-host/attachments/cache';
import { createQuarantine, ownerKey } from '../../../src/agent-host/attachments/quarantine';
import { createAttachmentService } from '../../../src/agent-host/attachments/service';
import type { AttachmentService, VisionFallback } from '../../../src/agent-host/attachments/types';
import type { ToolRunContext } from '../../../src/agent-host/contracts';
import { NOTHING_CONFIGURED } from '../../../src/agent-host/tools/offer';
import { DOCUMENT_REFUSALS, GIF_REFUSAL, readDocumentTool } from '../../../src/agent-host/tools/builtin/readDocument';
import { PERMANENT_NOTE, REFUSAL_PREFIX, RETRY_NOTE } from '../../../src/agent-host/tools/refusals';
import { createToolRegistry } from '../../../src/agent-host/tools/registry';
import { createWorkspaceAccess } from '../../../src/agent-host/workspace/paths';
import { estimateTextTokens } from '../../../src/providers/tokens';
import { encodePng } from '../../../src/parser-child/png';
import { makePdf, testImage } from '../../fixtures/docs/make';
import { fixture, inProcessParser, text } from './helpers';

const log = (): void => undefined;
const sha = (n: string): string => n.repeat(64).slice(0, 64);

let dir: string;
let now: Date;
let settings: Settings;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'wb-attach-')));
  now = new Date('2026-06-01T09:00:00Z');
  settings = Settings.parse({});
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function service(options: { vision?: VisionFallback; link?: { runParser(job: ParserJob): Promise<ParserReply> } } = {}): { attachments: AttachmentService; parser: ReturnType<typeof inProcessParser> } {
  const parser = inProcessParser(dir);
  const attachments = createAttachmentService({
    dir,
    link: options.link ?? parser,
    ...(options.vision !== undefined ? { vision: options.vision } : {}),
    estimateTokens: estimateTextTokens,
    settings: () => settings,
    now: () => now,
    log,
  });
  return { attachments, parser };
}

describe('E14: quarantine', () => {
  it('stores a file once under the hash of its content, with a generated name, no extension, owner-only, in the layout the main process uses', async () => {
    const quarantine = createQuarantine({ dir, now: () => now, log });
    const stored = await quarantine.put(text('hello'), { kind: 'web' });
    expect(stored).toEqual({ sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824', sizeBytes: 5 });
    await quarantine.put(text('hello'), { kind: 'mail', mailboxId: 'shop' });
    expect(await readdir(join(dir, 'quarantine'))).toEqual([stored.sha256]);
    if (process.platform !== 'win32') expect((await stat(join(dir, 'quarantine', stored.sha256))).mode & 0o777).toBe(0o600);
    expect(await quarantine.size(stored.sha256)).toBe(5);
    expect(await quarantine.size('../../etc/passwd')).toBeNull();
    expect(ownerKey({ kind: 'mail', mailboxId: 'shop' })).toBe('mail:shop');
  });

  it('readOriginal hands out the bytes only while they still match their name', async () => {
    const quarantine = createQuarantine({ dir, now: () => now, log });
    const { sha256 } = await quarantine.put(text('hello'), { kind: 'transient' });
    expect(Buffer.from((await quarantine.readOriginal(sha256)) ?? []).toString()).toBe('hello');
    await writeFile(join(dir, 'quarantine', sha256), 'changed behind our back');
    expect(await quarantine.readOriginal(sha256)).toBeNull();
    expect(await quarantine.readOriginal(sha('b'))).toBeNull();
    expect(await quarantine.readOriginal('../owners.json')).toBeNull();
  });

  it('releaseOwner deletes only the files nobody else holds', async () => {
    const quarantine = createQuarantine({ dir, now: () => now, log });
    const shared = await quarantine.put(text('in two mailboxes'), { kind: 'mail', mailboxId: 'shop' });
    await quarantine.put(text('in two mailboxes'), { kind: 'mail', mailboxId: 'office' });
    const own = await quarantine.put(text('only in shop'), { kind: 'mail', mailboxId: 'shop' });
    const web = await quarantine.put(text('a fetched pdf'), { kind: 'web' });
    expect(await quarantine.ownedByMail(shared.sha256)).toBe(true);
    expect(await quarantine.ownedByMail(web.sha256)).toBe(false);

    expect(await quarantine.releaseOwner({ kind: 'mail', mailboxId: 'shop' })).toEqual([own.sha256]);
    expect((await readdir(join(dir, 'quarantine'))).sort()).toEqual([shared.sha256, web.sha256].sort());
    expect(await quarantine.ownedByMail(shared.sha256)).toBe(true);
    expect(await quarantine.releaseOwner({ kind: 'mail', mailboxId: 'office' })).toEqual([shared.sha256]);
    expect(await readdir(join(dir, 'quarantine'))).toEqual([web.sha256]);

    // The bookkeeping survives a restart.
    const again = createQuarantine({ dir, now: () => now, log });
    expect(await again.releaseOwner({ kind: 'web' })).toEqual([web.sha256]);
    expect(await readdir(join(dir, 'quarantine'))).toEqual([]);
  });

  it('one-off claims end by themselves, mail claims never do, and files nobody claims are removed once old', async () => {
    const quarantine = createQuarantine({ dir, now: () => now, log });
    const transient = await quarantine.put(text('a preview'), { kind: 'transient' });
    const web = await quarantine.put(text('a fetched pdf'), { kind: 'web' });
    const mail = await quarantine.put(text('an attachment'), { kind: 'mail', mailboxId: 'shop' });
    // What the main process stores for a one-off read has no entry here at all.
    const orphan = join(dir, 'quarantine', sha('d'));
    await writeFile(orphan, 'stored by main');
    const page = join(dir, 'quarantine', sha('e'));
    await writeFile(page, 'a page picture');
    await quarantine.adopt(sha('e'), mail.sha256);

    expect(await quarantine.sweep()).toEqual([]);
    now = new Date(now.getTime() + 2 * 3600_000);
    const old = new Date(now.getTime() - 2 * 3600_000);
    await utimes(orphan, old, old);
    expect((await quarantine.sweep()).sort()).toEqual([transient.sha256, sha('d')].sort());
    now = new Date(now.getTime() + 30 * 3600_000);
    expect(await quarantine.sweep()).toEqual([web.sha256]);
    // The mailbox's file and the picture made from it stay until the mailbox lets go, then go together.
    expect((await readdir(join(dir, 'quarantine'))).sort()).toEqual([mail.sha256, sha('e')].sort());
    expect((await quarantine.releaseOwner({ kind: 'mail', mailboxId: 'shop' })).sort()).toEqual([mail.sha256, sha('e')].sort());
  });
});

describe('the cache of extracted text', () => {
  it('keeps results by hash and by what the name claims, keeps only outcomes that depend on the bytes, and is bounded', async () => {
    const cache = createExtractCache({ dir, log, maxEntries: 3, pruneEvery: 1 });
    const ok = { ok: true as const, sniff: { detected: 'txt' as const, declared: null, mismatch: false, macro: false, encrypted: false, sizeBytes: 1, sha256: sha('a') }, format: 'txt' as const, text: 'hello', approxTokens: 2, warnings: [] };
    await cache.set(sha('a'), { name: 'a.txt' }, ok);
    expect(await cache.get(sha('a'), { name: 'other-name.TXT' })).toEqual(ok);
    expect(await cache.get(sha('a'), { name: 'a.csv' })).toBeNull();
    expect(cacheKey(sha('a'), { name: 'a.txt' })).not.toBe(cacheKey(sha('a'), { name: 'a', mime: 'application/pdf' }));

    expect(isCacheable({ ok: false, reason: 'macro', message: '' })).toBe(true);
    expect(isCacheable({ ok: false, reason: 'timeout', message: '' })).toBe(false);
    expect(isCacheable({ ok: false, reason: 'crash', message: '' })).toBe(false);
    expect(isCacheable({ ok: false, reason: 'unavailable', message: '' })).toBe(false);
    await cache.set(sha('b'), { name: 'b.txt' }, { ok: false, reason: 'timeout', message: 'slow' });
    expect(await cache.get(sha('b'), { name: 'b.txt' })).toBeNull();

    for (const n of ['1', '2', '3', '4', '5']) await cache.set(sha(n), { name: 'n.txt' }, ok);
    expect((await readdir(join(dir, 'extracted'))).length).toBeLessThanOrEqual(3);
    await cache.forget([sha('5')]);
    expect(await cache.get(sha('5'), { name: 'n.txt' })).toBeNull();
  });
});

describe('the attachment service', () => {
  it('E13: extracts through the parser, counts tokens with the shared estimator, and parses the same file once', async () => {
    const { attachments, parser } = service();
    const { sha256 } = await attachments.put(fixture('text.pdf'), { kind: 'transient' });
    const first = await attachments.extract(sha256, { name: 'invoice.pdf' });
    if (!first.ok) throw new Error(first.message);
    expect(first.text).toContain('Total due: 1,250.00 EUR');
    expect(first.approxTokens).toBe(estimateTextTokens(first.text));
    expect(first.truncated).toBeUndefined();
    expect(await attachments.extract(sha256, { name: 'invoice.pdf' })).toEqual(first);
    expect(parser.calls.filter((job) => job.mode === 'extract')).toHaveLength(1);
    expect((await readdir(join(dir, 'extracted'))).length).toBe(1);
    expect(attachments.available()).toBe(true);
  });

  it('P-312: a long document keeps its first 60 % and last 20 % of the allowance, with a marker saying how much was left out', async () => {
    const { attachments } = service();
    const lines = Array.from({ length: 6000 }, (_, i) => `Line ${i + 1}: the quick brown fox jumps over the lazy dog near the riverbank.`);
    const { sha256 } = await attachments.put(text(lines.join('\n')), { kind: 'transient' });
    const result = await attachments.extract(sha256, { name: 'long.txt' });
    if (!result.ok) throw new Error(result.message);
    const whole = estimateTextTokens(lines.join('\n'));
    expect(whole).toBeGreaterThan(EXTRACT_ALLOWANCE_TOKENS * 3);
    expect(result.approxTokens).toBeLessThanOrEqual(EXTRACT_ALLOWANCE_TOKENS);
    expect(result.approxTokens).toBeGreaterThan(EXTRACT_ALLOWANCE_TOKENS * 0.7);
    expect(result.truncated?.omittedChars).toBeGreaterThan(0);

    const [head, marker, tail] = result.text.split('\n\n');
    expect(head?.startsWith('Line 1: ')).toBe(true);
    expect(tail?.endsWith(lines[5999] ?? '')).toBe(true);
    expect(marker).toMatch(/^\[\.\.\. about \d+ tokens \(\d+ characters\) in the middle of this file were left out because it is long \.\.\.\]$/);
    // The shares: the head is about three times the tail, and both are cut on line boundaries.
    const headTokens = estimateTextTokens(head ?? '');
    const tailTokens = estimateTextTokens(tail ?? '');
    expect(headTokens).toBeLessThanOrEqual(EXTRACT_ALLOWANCE_TOKENS * 0.6);
    expect(headTokens).toBeGreaterThan(EXTRACT_ALLOWANCE_TOKENS * 0.55);
    expect(tailTokens).toBeLessThanOrEqual(EXTRACT_ALLOWANCE_TOKENS * 0.2);
    expect(tailTokens).toBeGreaterThan(EXTRACT_ALLOWANCE_TOKENS * 0.17);
    expect((head ?? '').split('\n').every((line) => /^Line \d+: .*riverbank\.$/.test(line))).toBe(true);
    // A short file is returned whole, with no marker.
    const short = await attachments.put(text('short'), { kind: 'transient' });
    expect(await attachments.extract(short.sha256, { name: 's.txt' })).toMatchObject({ ok: true, text: 'short' });
  });

  it('P-316: the size limit is a setting, read at the time of the call, and an over-limit file never reaches the parser', async () => {
    const { attachments, parser } = service();
    const { sha256 } = await attachments.put(new Uint8Array(1024 * 1024 + 1).fill(0x61), { kind: 'transient' });
    settings = Settings.parse({ attachments: { maxFileMb: 1 } });
    expect(await attachments.extract(sha256, { name: 'big.txt' })).toEqual({ ok: false, reason: 'too-large', message: 'This file is larger than 1 MB, the limit set for attachments, so it was not opened.' });
    expect(await attachments.preview(sha256, { name: 'big.txt' })).toMatchObject({ ok: false, reason: 'too-large' });
    expect(parser.calls).toHaveLength(0);
    settings = Settings.parse({ attachments: { maxFileMb: 2 } });
    expect(await attachments.extract(sha256, { name: 'big.txt' })).toMatchObject({ ok: true });
  });

  it('P-313: the note about what was read names the pages the picture model really read, and the ones it failed on apart', async () => {
    const vision: VisionFallback = {
      readPages: () => Promise.resolve({ ok: true, text: '--- Page 2 ---\nTotal 12.00', pagesRead: [2], pagesFailed: [3] }),
    };
    const { attachments } = service({ vision });
    const scan = makePdf([{ text: ['Cover'] }, { image: { width: 16, height: 16, rgb: testImage(16, 16) } }, { image: { width: 24, height: 24, rgb: testImage(24, 24) } }]);
    const { sha256 } = await attachments.put(scan, { kind: 'mail', mailboxId: 'shop' });
    const scope = { scope: { runId: 'r', taskId: 't', botId: 'assistant' }, signal: new AbortController().signal };
    const result = await attachments.extract(sha256, { name: 'scan.pdf' }, { vision: scope });
    if (!result.ok) throw new Error(result.message);
    expect(result.warnings).toEqual([
      'The text of page 2 was read from pictures by a model, so it may contain mistakes.',
      'The text of page 3 could not be read: the model that reads pictures gave nothing back for it.',
    ]);
  });

  it('E13: a scan is read by the picture model when the caller may spend on it, up to the owner\'s page cap, and the result says so', async () => {
    const asked: { name: string; pages: number[] }[] = [];
    const forgotten: string[] = [];
    const vision: VisionFallback = {
      readPages: (input) => {
        asked.push({ name: input.name, pages: input.pages.map((page) => page.page) });
        return Promise.resolve({ ok: true, text: 'Invoice total: 480.00 EUR' });
      },
      forget: (hashes) => (forgotten.push(...hashes), Promise.resolve()),
    };
    const { attachments } = service({ vision });
    const scan = makePdf([{ text: ['Cover'] }, { image: { width: 16, height: 16, rgb: testImage(16, 16) } }, { image: { width: 24, height: 24, rgb: testImage(24, 24) } }, { image: { width: 8, height: 8, rgb: testImage(8, 8) } }]);
    const { sha256 } = await attachments.put(scan, { kind: 'mail', mailboxId: 'shop' });
    settings = Settings.parse({ attachments: { visionPageCap: 2 } });
    const scope = { scope: { runId: 'r', taskId: 't', botId: 'assistant' }, signal: new AbortController().signal };
    const result = await attachments.extract(sha256, { name: 'scan.pdf' }, { vision: scope });
    if (!result.ok) throw new Error(result.message);
    expect(asked).toEqual([{ name: 'scan.pdf', pages: [2, 3] }]);
    expect(result.visionUsed).toBe(true);
    expect(result.text).toContain('## Text read from the scanned pages by the picture model\n\nInvoice total: 480.00 EUR');
    expect(result.textlessPages).toEqual([2, 3, 4]);
    expect(result.warnings).toEqual(['The text of pages 2, 3 was read from pictures by a model, so it may contain mistakes.', 'The text of page 4 was not read: only 2 scanned pages are read from one file.']);
    expect(result.approxTokens).toBe(estimateTextTokens(result.text));
    // The page pictures live in quarantine under the same claim as the file they came from.
    expect((await readdir(join(dir, 'quarantine'))).length).toBe(4);
    const held = await readdir(join(dir, 'quarantine'));
    await attachments.releaseOwner({ kind: 'mail', mailboxId: 'shop' });
    expect(await readdir(join(dir, 'quarantine'))).toEqual([]);
    expect(await readdir(join(dir, 'extracted'))).toEqual([]);
    // P-314: what the picture model read from those pages goes with them: the scan and its three page pictures.
    expect(forgotten).toHaveLength(4);
    expect(forgotten).toContain(sha256);
    for (const hash of forgotten) expect(held.some((name) => name.startsWith(hash))).toBe(true);
  });

  it('E13: without the picture model the caller is told plainly that the pages could not be read', async () => {
    const calls: string[] = [];
    const vision: VisionFallback = { readPages: () => (calls.push('asked'), Promise.resolve({ ok: false, reason: 'no-vision-model' })) };
    const { attachments } = service({ vision });
    const { sha256 } = await attachments.put(fixture('scan.pdf'), { kind: 'transient' });
    const scope = { scope: { runId: 'r', taskId: 't', botId: 'assistant' }, signal: new AbortController().signal };
    const last = (result: Awaited<ReturnType<AttachmentService['extract']>>): string => (result.ok ? (result.warnings[result.warnings.length - 1] ?? '') : result.message);

    // Not asked for (no run to charge it to): nothing is sent anywhere.
    const plain = await attachments.extract(sha256, { name: 'scan.pdf' });
    expect(last(plain)).toBe('The text of page 1 could not be read: it is a picture of text, and pictures are not read at this step.');
    expect(plain.ok && plain.visionUsed).toBeUndefined();
    expect(calls).toEqual([]);
    // Switched off by the owner: nothing is sent either.
    settings = Settings.parse({ attachments: { visionForScans: false } });
    expect(last(await attachments.extract(sha256, { name: 'scan.pdf' }, { vision: scope }))).toBe('The text of page 1 could not be read: it is a picture of text, and reading scanned pages with a picture model is switched off in the settings.');
    expect(calls).toEqual([]);
    // Asked, and no model can do it.
    settings = Settings.parse({});
    expect(last(await attachments.extract(sha256, { name: 'scan.pdf' }, { vision: scope }))).toBe('The text of page 1 could not be read: it is a picture of text, and no model that reads pictures is set up.');
    expect(calls).toEqual(['asked']);
    // No fallback wired at all.
    const bare = service();
    expect(last(await bare.attachments.extract(sha256, { name: 'scan.pdf' }, { vision: scope }))).toMatch(/no model that reads pictures is set up\.$/);
  });

  it('E14: one file\'s failure is that file\'s alone, and an unreachable parser is "unavailable", not an exception', async () => {
    const { attachments } = service();
    const bad = await attachments.put(fixture('malformed.pdf'), { kind: 'transient' });
    const good = await attachments.put(fixture('sample.docx'), { kind: 'transient' });
    expect(await attachments.extract(bad.sha256, { name: 'broken.pdf' })).toMatchObject({ ok: false, reason: 'malformed' });
    expect(await attachments.extract(good.sha256, { name: 'report.docx' })).toMatchObject({ ok: true, format: 'docx' });
    expect(await attachments.extract(sha('c'), { name: 'gone.pdf' })).toMatchObject({ ok: false, reason: 'unavailable' });

    const down = service({ link: { runParser: () => Promise.reject(new Error('main is not answering')) } });
    const { sha256 } = await down.attachments.put(text('x'), { kind: 'transient' });
    expect(await down.attachments.extract(sha256, { name: 'a.txt' })).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(await down.attachments.preview(sha256, { name: 'a.txt' })).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(await down.attachments.sniff(sha256, { name: 'a.txt' })).toMatchObject({ detected: 'unknown', sizeBytes: 1 });
    expect(down.attachments.available()).toBe(false);
    // A timeout is not remembered: the next call asks the parser again.
    let calls = 0;
    const flaky = service({ link: { runParser: () => ((calls += 1), Promise.resolve({ ok: false, reason: 'timeout', message: 'slow' })) } });
    const stored = await flaky.attachments.put(text('y'), { kind: 'transient' });
    await flaky.attachments.extract(stored.sha256, { name: 'a.txt' });
    await flaky.attachments.extract(stored.sha256, { name: 'a.txt' });
    expect(calls).toBe(2);
    expect(flaky.attachments.available()).toBe(true);
  });

  it('sniff, preview and readOriginal go through the same quarantine', async () => {
    const { attachments } = service();
    const { sha256 } = await attachments.put(fixture('sample.xlsx'), { kind: 'mail', mailboxId: 'shop' });
    expect(await attachments.sniff(sha256, { name: 'orders.pdf' })).toMatchObject({ detected: 'xlsx', declared: 'pdf', mismatch: true });
    expect(await attachments.preview(sha256, { name: 'orders.xlsx' })).toMatchObject({ ok: true, doc: { format: 'xlsx' } });
    expect(await attachments.readOriginal(sha256)).toEqual(fixture('sample.xlsx'));
    expect(await attachments.isQuarantinedMail(sha256)).toBe(true);
  });
});

describe('read_document', () => {
  let root: string;
  let ctx: ToolRunContext;
  let attachments: AttachmentService;
  let visionCalls: number;

  beforeEach(async () => {
    root = join(dir, 'ws');
    await mkdir(root, { recursive: true });
    const policy = {
      botId: 'assistant',
      workspaceRoot: root,
      readablePaths: [],
      writablePaths: [],
      deniedPaths: [join(dir, 'appdata')],
      readOnlyPaths: [],
      scratchDir: join(dir, 'appdata', 'scratch', 's1'),
      stateDir: join(dir, 'appdata', 'workspaces', 'w1'),
      network: { mode: 'off' },
    } as unknown as SandboxPolicy;
    visionCalls = 0;
    attachments = createAttachmentService({
      dir: join(dir, 'appdata', 'attachments'),
      link: inProcessParser(join(dir, 'appdata', 'attachments')),
      vision: { readPages: () => ((visionCalls += 1), Promise.resolve({ ok: true, text: 'Total 12.00' })) },
      estimateTokens: estimateTextTokens,
      settings: () => settings,
      log,
    });
    ctx = {
      botId: 'assistant',
      bot: defaultBot(),
      runId: 'run-1',
      taskId: 'task-1',
      sessionId: 's1',
      turnId: 'turn-1',
      signal: new AbortController().signal,
      policy,
      workspace: createWorkspaceAccess(policy),
      services: { attachments, settings: () => settings },
    } as unknown as ToolRunContext;
  });

  const put = async (name: string, bytes: Uint8Array): Promise<void> => writeFile(join(root, name), bytes);
  const read = (path: string): ReturnType<typeof readDocumentTool.run> => readDocumentTool.run({ path }, ctx);

  it('is a read tool of the documents category, offered only when the parser can be reached and the bot has it', () => {
    expect(readDocumentTool).toMatchObject({ name: 'read_document', category: 'documents', effect: 'read', network: 'none' });
    const offer = (documents: boolean): unknown => readDocumentTool.available?.({ configured: { ...NOTHING_CONFIGURED, documents } } as never);
    expect(offer(true)).toBe(true);
    expect(offer(false)).toBe(false);
    // A fresh registry each time: a tool that was just available stays offered for a grace period.
    const offered = (documents: boolean): string[] => {
      const registry = createToolRegistry();
      registry.register(readDocumentTool);
      return registry.offered({ bot: { ...defaultBot(), tools: ['read_document'] }, runKind: 'chat', depth: 0, chatOnly: false, unattended: false, capabilities: {} as never, configured: { ...NOTHING_CONFIGURED, documents } }).map((spec) => spec.name);
    };
    expect(offered(true)).toEqual(['read_document']);
    expect(offered(false)).toEqual([]);
  });

  it('E13: returns the header followed by the text', async () => {
    await put('invoice.pdf', fixture('text.pdf'));
    const out = await read('invoice.pdf');
    expect(out.ok).toBe(true);
    const [header, ...rest] = out.modelText.split('\n');
    const body = rest.join('\n');
    expect(header).toBe(attachmentHeader('invoice.pdf', 'pdf', estimateTextTokens(body)));
    expect(header).toMatch(/^\[Document: invoice\.pdf \(PDF, ~\d+ tokens\)\]$/);
    expect(body).toBe('## Page 1\n\nInvoice 2041 for Northwind Traders\nTotal due: 1,250.00 EUR\n\n## Page 2\n\nPayment within 30 days.');
    expect(out.summary).toBe('Read invoice.pdf (2 pages)');
    expect(out.ui).toEqual({ kind: 'document', name: 'invoice.pdf', format: 'pdf', pages: 2 });
    expect(out.meta?.read).toEqual([join(root, 'invoice.pdf')]);
    expect(out.images).toBeUndefined();
    await put('orders.xlsx', fixture('sample.xlsx'));
    expect((await read('orders.xlsx')).modelText).toContain('[Note: This workbook has hidden sheets; they are included and marked.]\n## Sheet: Orders');
  });

  it('E13: a scanned PDF is read through the picture model, charged to this run, and the result says so', async () => {
    await put('scan.pdf', fixture('scan.pdf'));
    const out = await read('scan.pdf');
    expect(out.ok).toBe(true);
    expect(visionCalls).toBe(1);
    expect(out.modelText).toContain('[Note: The text of page 1 was read from pictures by a model, so it may contain mistakes.]');
    expect(out.modelText).toContain('Total 12.00');
    expect(out.summary).toBe('Read scan.pdf (1 page), scanned pages read by the picture model');
  });

  it('P-101: for a picture it returns a reference in images (never the picture itself) and one line of text', async () => {
    const png = encodePng(testImage(8, 8), 8, 8, 3) ?? new Uint8Array();
    await put('photo.png', png);
    const out = await read('photo.png');
    expect(out).toMatchObject({ ok: true, modelText: 'photo.png is a picture. It is attached for you to look at.', images: [{ path: join(root, 'photo.png'), mediaType: 'image/png' }] });
    expect(JSON.stringify(out)).not.toContain(Buffer.from(png).toString('base64').slice(0, 24));
    // The kind comes from the bytes: a picture called .pdf is a mismatch, and a GIF cannot be shown.
    await put('photo.pdf', png);
    expect((await read('photo.pdf')).modelText).toBe(DOCUMENT_REFUSALS.mismatch);
    await put('anim.gif', text('GIF89a........'));
    expect((await read('anim.gif')).modelText).toBe(GIF_REFUSAL);
  });

  it('E14, P-311: a blocked or mismatched file is refused, with a refusal that states permanence and a direction', async () => {
    const cases: [string, Uint8Array, keyof typeof DOCUMENT_REFUSALS][] = [
      ['renamed-program.pdf', fixture('renamed-program.pdf'), 'blocked-type'],
      ['macro.docx', fixture('macro.docx'), 'macro'],
      ['bomb.docx', fixture('bomb.docx'), 'bomb'],
      ['malformed.pdf', fixture('malformed.pdf'), 'malformed'],
      ['locked.pdf', fixture('encrypted.pdf'), 'encrypted'],
      ['bundle.zip', fixture('nested.zip'), 'blocked-type'],
      ['report.docx', fixture('text.pdf'), 'mismatch'],
      ['noise.dat', new Uint8Array([0, 1, 2, 3, 0, 255, 254]), 'unsupported'],
    ];
    for (const [name, bytes, reason] of cases) {
      await put(name, bytes);
      const out = await read(name);
      expect(out.ok, name).toBe(false);
      expect(out.modelText, name).toBe(DOCUMENT_REFUSALS[reason]);
      expect(out.status, name).toBe('policy_refused');
      // Nothing from the file reaches the model in a refusal, not even its name.
      expect(out.modelText).not.toContain(name);
    }
    // The file after them is read as usual.
    await put('fine.docx', fixture('sample.docx'));
    expect((await read('fine.docx')).ok).toBe(true);
  });

  it('every refusal says what was not done, whether trying again can help, and what to do instead (P-181, P-183)', () => {
    const DIRECTION = /instead|carry on|continue|again|then |use |say |check |read |look /i;
    for (const [reason, refusal] of [...Object.entries(DOCUMENT_REFUSALS), ['gif', GIF_REFUSAL] as const]) {
      expect(refusal.startsWith(REFUSAL_PREFIX), reason).toBe(true);
      const permanent = refusal.includes(PERMANENT_NOTE);
      expect(permanent !== refusal.includes(RETRY_NOTE), reason).toBe(true);
      expect(permanent, reason).toBe(reason !== 'crash' && reason !== 'unavailable');
      const after = refusal.slice(refusal.indexOf(permanent ? PERMANENT_NOTE : RETRY_NOTE) + (permanent ? PERMANENT_NOTE : RETRY_NOTE).length);
      expect(after.trim().length, reason).toBeGreaterThan(20);
      expect(after, reason).toMatch(DIRECTION);
      expect(refusal, reason).not.toMatch(/\$\{|%s|undefined/);
    }
  });

  it('P-316: a file over the owner\'s size limit is refused before it is read; paths outside the workspace and folders are refused as for any file tool', async () => {
    await put('big.pdf', new Uint8Array(1024 * 1024 + 10));
    settings = Settings.parse({ attachments: { maxFileMb: 1 } });
    const out = await read('big.pdf');
    expect(out).toMatchObject({ ok: false, status: 'policy_refused', modelText: DOCUMENT_REFUSALS['too-large'] });
    expect(await readdir(join(dir, 'appdata')).catch(() => [])).toEqual([]);

    expect((await read('../outside.pdf')).ok).toBe(false);
    expect((await read('missing.pdf')).modelText).toContain('No file or folder exists at that path.');
    await mkdir(join(root, 'folder'));
    expect((await read('folder')).modelText).toContain('That path is a folder, not a file.');
  });

  it('an unreachable parser is a failure that may pass, not a permanent refusal', async () => {
    const down = createAttachmentService({ dir: join(dir, 'down'), link: { runParser: () => Promise.resolve({ ok: false, reason: 'unavailable', message: 'x' }) }, estimateTokens: estimateTextTokens, settings: () => settings, log });
    await put('a.pdf', fixture('text.pdf'));
    const out = await readDocumentTool.run({ path: 'a.pdf' }, { ...ctx, services: { attachments: down, settings: () => settings } } as unknown as ToolRunContext);
    expect(out).toMatchObject({ ok: false, modelText: DOCUMENT_REFUSALS.unavailable });
    expect(out.status).toBeUndefined();
    expect(await readFile(join(root, 'a.pdf'))).toHaveLength(fixture('text.pdf').length);
  });
});
