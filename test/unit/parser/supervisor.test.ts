import { FONT_PDF_TEXT, makeFontPdf } from '../../fixtures/docs/fontPdf';
import { makeDoc, makePpt, makeXls } from '../../fixtures/docs/legacyOffice';
import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PARSER_LIMITS } from '../../../src/shared/attachments';
import type { ParserJob, ParserLimits, ParserReply } from '../../../src/shared/attachments';
import type { ForkLike, ParserChildLike, ParserForkOptions } from '../../../src/main/parser/parserSupervisor';
import { MAX_PARSERS, PARSER_ENV, ParserSupervisor, electronHeapArgs } from '../../../src/main/parser/parserSupervisor';
import { encodePng } from '../../../src/parser-child/png';
import { testImage } from '../../fixtures/docs/make';
import { makeTempDir, removeTempDirAsync } from '../../fixtures/platform';
import { fixture, text } from './helpers';
import { WAIT, quiet, until } from '../../fixtures/waits';

const log = (): void => undefined;

/** A stand-in for a utility process, driven by the test. */
class FakeChild implements ParserChildLike {
  posted: unknown[] = [];
  killed = 0;
  private onMessage: ((message: unknown) => void) | null = null;
  private onExit: ((code: number) => void) | null = null;
  postMessage(message: unknown): void {
    this.posted.push(message);
  }
  on(_event: 'message', listener: (message: unknown) => void): void {
    this.onMessage = listener;
  }
  once(_event: 'exit', listener: (code: number) => void): void {
    this.onExit = listener;
  }
  kill(): boolean {
    this.killed += 1;
    return true;
  }
  reply(message: unknown): void {
    this.onMessage?.(message);
  }
  exit(code: number): void {
    this.onExit?.(code);
  }
}

const SNIFF = { detected: 'pdf', declared: 'pdf', mismatch: false, macro: false, encrypted: false, sizeBytes: 5, sha256: 'b'.repeat(64) } as const;
const okText = (value: string, extra: Record<string, unknown> = {}): unknown => ({ type: 'result', reply: { ok: true, sniff: SNIFF, format: 'pdf', text: value, approxTokens: 0, warnings: [], ...extra } });

let dir: string;
let children: FakeChild[];
let forks: { path: string; args: string[]; options: ParserForkOptions }[];
let fakeFork: ForkLike;

beforeEach(() => {
  dir = makeTempDir('wb-parser-');
  children = [];
  forks = [];
  fakeFork = (path, args, options) => {
    forks.push({ path, args, options });
    const child = new FakeChild();
    children.push(child);
    return child;
  };
});
afterEach(async () => {
  // Tried again for a moment: on Windows a reader process that has only just ended can still hold the folder.
  await removeTempDirAsync(dir);
});

async function stored(supervisor: ParserSupervisor, bytes: Uint8Array = text('hello'), name = 'a.pdf', mode: ParserJob['mode'] = 'extract'): Promise<ParserJob> {
  const { sha256 } = await supervisor.putBytes(bytes);
  return { mode, sha256, declaredName: name };
}

/**
 * Waits until `count` parsers have been started and each has been handed its job. Waited for, not slept for: a
 * parser starts only after its file was read, however busy the machine is, and an answer or an exit given to
 * one before that would reach nobody.
 */
const started = (count: number): Promise<void> =>
  vi.waitFor(() => {
    expect(children).toHaveLength(count);
    expect(children.every((child) => child.posted.length > 0)).toBe(true);
  }, WAIT);

/** Asks for a job and waits until its parser is there and has the job. */
async function begin(supervisor: ParserSupervisor, job: ParserJob): Promise<{ pending: Promise<ParserReply> }> {
  const before = children.length;
  const pending = supervisor.run(job);
  await started(before + 1);
  return { pending };
}

describe('ParserSupervisor', () => {
  it('putBytes stores under the hash, once, owner-only, with no extension', async () => {
    const supervisor = new ParserSupervisor({ quarantineDir: join(dir, 'quarantine'), log });
    const first = await supervisor.putBytes(text('hello'));
    expect(first).toEqual({ sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824', sizeBytes: 5 });
    expect(await supervisor.putBytes(text('hello'))).toEqual(first);
    expect(await readdir(join(dir, 'quarantine'))).toEqual([first.sha256]);
    if (process.platform !== 'win32') expect((await stat(join(dir, 'quarantine', first.sha256))).mode & 0o777).toBe(0o600);
  });

  it('starts one process per job with the heap cap, one marker variable and nothing of the app\'s environment, and hands it the bytes and the limits', async () => {
    const supervisor = new ParserSupervisor({ quarantineDir: dir, fork: fakeFork, childPath: '/app/parserChild.js', limits: { heapMb: 128 }, log });
    const job = await stored(supervisor);
    const { pending } = await begin(supervisor, job);
    expect(forks).toHaveLength(1);
    expect(forks[0]).toMatchObject({ path: '/app/parserChild.js', args: [], options: { execArgv: ['--js-flags=--max-old-space-size=128'], env: { DOCUMENT_READER: '1' }, stdio: 'ignore' } });
    // An empty object would hand the child the app's whole environment (observed with Electron 45), so it must never be one.
    expect(Object.keys(forks[0]?.options.env ?? {})).toEqual(Object.keys(PARSER_ENV));
    expect(electronHeapArgs(256)).toEqual(['--js-flags=--max-old-space-size=256']);
    const posted = children[0]?.posted[0] as { type: string; job: ParserJob; bytes: Uint8Array; limits: typeof PARSER_LIMITS };
    expect(posted.type).toBe('job');
    expect(posted.job).toEqual(job);
    expect(Buffer.from(posted.bytes).toString()).toBe('hello');
    expect(posted.limits).toEqual({ ...PARSER_LIMITS, heapMb: 128 });
    children[0]?.reply(okText('## Page 1\n\nhello'));
    expect(await pending).toMatchObject({ ok: true, text: '## Page 1\n\nhello' });
    // Single use: the process is ended once it has answered.
    expect(children[0]?.killed).toBe(1);
  });

  it('answers "unavailable" without a way to start a process, for a file that is gone, and for one that no longer matches its hash; "malformed" for a bad job', async () => {
    const none = new ParserSupervisor({ quarantineDir: dir, log });
    expect(await none.run(await stored(none))).toMatchObject({ ok: false, reason: 'unavailable' });
    const supervisor = new ParserSupervisor({ quarantineDir: dir, fork: fakeFork, log });
    expect(await supervisor.run({ mode: 'extract', sha256: 'c'.repeat(64), declaredName: 'a.pdf' })).toMatchObject({ ok: false, reason: 'unavailable' });
    const job = await stored(supervisor);
    await writeFile(join(dir, job.sha256), 'tampered');
    expect(await supervisor.run(job)).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(await supervisor.run({ mode: 'extract', sha256: 'not-a-hash', declaredName: 'a.pdf' })).toMatchObject({ ok: false, reason: 'malformed' });
    expect(await supervisor.run({ ...job, path: '/etc/passwd' } as ParserJob)).toMatchObject({ ok: false });
    expect(forks).toHaveLength(0);
    const throwing = new ParserSupervisor({ quarantineDir: dir, fork: () => { throw new Error('no such file'); }, log });
    expect(await throwing.run(await stored(throwing, text('other')))).toMatchObject({ ok: false, reason: 'unavailable' });
  });

  it('E14 timeout: a parser that does not answer inside the wall clock is killed and the file fails with "timeout"', async () => {
    const supervisor = new ParserSupervisor({ quarantineDir: dir, fork: fakeFork, limits: { wallMs: 60 }, log });
    const started = Date.now();
    const reply = await supervisor.run(await stored(supervisor));
    expect(reply).toMatchObject({ ok: false, reason: 'timeout' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
    expect(children[0]?.killed).toBe(1);
    // An answer after the kill changes nothing.
    children[0]?.reply(okText('late'));
  });

  it('E14 memory: a process that dies of heap exhaustion fails the file with "memory"; any other death is "crash"', async () => {
    const supervisor = new ParserSupervisor({ quarantineDir: dir, fork: fakeFork, log });
    for (const [code, reason] of [[5, 'memory'], [134, 'memory'], [1, 'crash'], [139, 'crash'], [0, 'crash']] as const) {
      const { pending } = await begin(supervisor, await stored(supervisor));
      children[children.length - 1]?.exit(code);
      expect(await pending, String(code)).toMatchObject({ ok: false, reason });
    }
    // The child's own cooperative "memory" and "timeout" answers pass through as they are.
    const { pending } = await begin(supervisor, await stored(supervisor));
    children[children.length - 1]?.reply({ type: 'result', reply: { ok: false, reason: 'memory', message: 'stopped' } });
    expect(await pending).toEqual({ ok: false, reason: 'memory', message: 'stopped' });
  });

  it('E14 output cap: an oversized reply is refused, not passed on', async () => {
    const supervisor = new ParserSupervisor({ quarantineDir: dir, fork: fakeFork, limits: { maxOutputChars: 1000 }, log });
    const ask = async (message: unknown, mode: ParserJob['mode'] = 'extract'): Promise<ParserReply> => {
      const { pending } = await begin(supervisor, await stored(supervisor, text('hello'), 'a.pdf', mode));
      children[children.length - 1]?.reply(message);
      return pending;
    };
    expect(await ask(okText('x'.repeat(1001)))).toMatchObject({ ok: false, reason: 'too-large' });
    expect(await ask(okText('x'.repeat(999)))).toMatchObject({ ok: true });
    // Beyond every bound of the reply's shape: still "too large", decided without holding on to the text.
    expect(await ask(okText('x'.repeat(PARSER_LIMITS.maxOutputChars * 2 + 1)))).toMatchObject({ ok: false, reason: 'too-large' });
    const doc = (blocks: unknown[]): unknown => ({ type: 'result', reply: { ok: true, doc: { title: 't', format: 'csv', blocks, notes: [] } } });
    expect(await ask(doc([{ kind: 'table', rows: [['x'.repeat(600), 'y'.repeat(600)]], moreRows: 0, moreCols: 0 }]), 'preview')).toMatchObject({ ok: false, reason: 'too-large' });
    expect(await ask(doc([{ kind: 'table', rows: Array.from({ length: 501 }, () => ['a']), moreRows: 0, moreCols: 0 }]), 'preview')).toMatchObject({ ok: false, reason: 'too-large' });
    expect(await ask(doc([{ kind: 'paragraph', text: 'fine' }]), 'preview')).toMatchObject({ ok: true, doc: { blocks: [{ kind: 'paragraph', text: 'fine' }] } });
  });

  it('checks the shape of the answer: unknown fields are dropped, a wrong shape or the wrong kind of answer is a "crash"', async () => {
    const supervisor = new ParserSupervisor({ quarantineDir: dir, fork: fakeFork, log });
    const ask = async (message: unknown, mode: ParserJob['mode'] = 'extract'): Promise<ParserReply> => {
      const { pending } = await begin(supervisor, await stored(supervisor, text('hello'), 'a.pdf', mode));
      children[children.length - 1]?.reply(message);
      return pending;
    };
    const extra = await ask(okText('fine', { html: '<script>x</script>', pageImages: [{ page: 1, sha256: 'f'.repeat(64), mediaType: 'image/png' }] }));
    expect(extra).toMatchObject({ ok: true, text: 'fine' });
    expect(extra).not.toHaveProperty('html');
    // The child cannot name a file in quarantine itself: references are only ever made here, from bytes it sent.
    expect(extra).not.toHaveProperty('pageImages');
    expect(await ask({ type: 'result', reply: { ok: true, text: 5 } })).toMatchObject({ ok: false, reason: 'crash' });
    expect(await ask('nonsense')).toMatchObject({ ok: false, reason: 'crash' });
    expect(await ask({ type: 'result', reply: { ok: false, reason: 'made-up', message: 'x' } })).toMatchObject({ ok: false, reason: 'crash' });
    // A preview answered with an extract (or the other way round) is not accepted.
    expect(await ask(okText('fine'), 'preview')).toMatchObject({ ok: false, reason: 'crash' });
    expect(await ask({ type: 'result', reply: { ok: true, doc: { title: 't', format: 'csv', blocks: [{ kind: 'html', text: '<b>' }], notes: [] } } }, 'preview')).toMatchObject({ ok: false, reason: 'crash' });
    expect(await ask({ type: 'result', reply: { ok: true, sniff: SNIFF } }, 'sniff')).toEqual({ ok: true, sniff: SNIFF });
  });

  it('stores the pictures of text-less pages in quarantine and returns them by hash; pictures for other pages, or that are not PNGs, are dropped', async () => {
    const supervisor = new ParserSupervisor({ quarantineDir: dir, fork: fakeFork, log });
    const png = encodePng(testImage(4, 4), 4, 4, 3) ?? new Uint8Array();
    const { pending } = await begin(supervisor, await stored(supervisor));
    children[0]?.reply({
      ...(okText('note', { pages: 3, textlessPages: [2] }) as object),
      pageImages: [
        { page: 2, mediaType: 'image/png', bytes: png },
        { page: 3, mediaType: 'image/png', bytes: png },
        { page: 2, mediaType: 'image/png', bytes: text('#!/bin/sh not a picture') },
      ],
    });
    const reply = await pending;
    if (!reply.ok || !('text' in reply)) throw new Error('expected an extract');
    expect(reply.pageImages).toHaveLength(1);
    expect(reply.pageImages?.[0]).toMatchObject({ page: 2, mediaType: 'image/png' });
    expect(new Uint8Array(await readFile(join(dir, reply.pageImages?.[0]?.sha256 ?? '')))).toEqual(png);
    expect(await readdir(dir)).toHaveLength(2);
  });

  it('a process that ends while the pictures of its answer are still being stored has answered: the exit is not a crash (seen on Windows, where files are slower than the process is to end)', async () => {
    const supervisor = new ParserSupervisor({ quarantineDir: dir, fork: fakeFork, log });
    const png = encodePng(testImage(4, 4), 4, 4, 3) ?? new Uint8Array();
    const { pending } = await begin(supervisor, await stored(supervisor));
    children[0]?.reply({ ...(okText('note', { pages: 1, textlessPages: [1] }) as object), pageImages: [{ page: 1, mediaType: 'image/png', bytes: png }] });
    // The exit arrives before a single file operation of the storing has finished.
    children[0]?.exit(0);
    const reply = await pending;
    if (!reply.ok || !('text' in reply)) throw new Error(`expected an extract, got ${JSON.stringify(reply)}`);
    expect(reply.pageImages).toHaveLength(1);
    expect(new Uint8Array(await readFile(join(dir, reply.pageImages?.[0]?.sha256 ?? '')))).toEqual(png);

    // An exit with no answer before it is still that file's failure.
    const { pending: dead } = await begin(supervisor, await stored(supervisor, text('other')));
    children[1]?.exit(1);
    expect(await dead).toMatchObject({ ok: false, reason: 'crash' });
  });

  it('runs at most two parsers at once; a failure fails that file only and the queue moves on', async () => {
    const supervisor = new ParserSupervisor({ quarantineDir: dir, fork: fakeFork, log });
    const jobs = await Promise.all([1, 2, 3, 4].map((n) => stored(supervisor, text(`file ${n}`))));
    const pending = jobs.map((job) => supervisor.run(job));
    // Which job a parser was handed is read from the job itself: files are read side by side, so the order the
    // parsers start in is not the order the jobs were asked in.
    const jobOf = (child: FakeChild): number => jobs.findIndex((job) => job.sha256 === (child.posted[0] as { job: ParserJob }).job.sha256);
    await started(MAX_PARSERS);
    // A real wait: a third parser would be started once its file had been read, and while two are at work
    // nothing later shows that it was held back.
    await quiet();
    expect(children).toHaveLength(MAX_PARSERS);
    const crashed = jobOf(children[0] as FakeChild);
    children[0]?.exit(139);
    expect(await pending[crashed]).toMatchObject({ ok: false, reason: 'crash' });
    // The crash freed a place: a third parser starts, and never more than two run at once.
    await started(3);
    for (const index of [1, 2]) {
      const child = children[index] as FakeChild;
      child.reply(okText(`job ${jobOf(child)}`));
      expect(await pending[jobOf(child)]).toMatchObject({ ok: true, text: `job ${jobOf(child)}` });
    }
    await started(4);
    const last = children[3] as FakeChild;
    expect(new Set(children.map(jobOf)).size).toBe(4);
    last.reply(okText(`job ${jobOf(last)}`));
    expect(await pending[jobOf(last)]).toMatchObject({ ok: true, text: `job ${jobOf(last)}` });
  });

  it('dispose ends what is running and starts nothing afterwards', async () => {
    const supervisor = new ParserSupervisor({ quarantineDir: dir, fork: fakeFork, limits: { wallMs: 80 }, log });
    const job = await stored(supervisor);
    const { pending } = await begin(supervisor, job);
    supervisor.dispose();
    expect(children[0]?.killed).toBeGreaterThanOrEqual(1);
    children[0]?.exit(1);
    expect(await pending).toMatchObject({ ok: false });
    expect(await supervisor.run(job)).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(children).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The built parser, forked by plain Node. This is the real child code in a real separate process; what it is
// not is an Electron utility process (that was tried by hand, see the report). Needs `npm run build` first.
//
// Without out/ the group is skipped on a developer's machine, and the one test before it says so in its name.
// Where CI is set that test fails instead: the CI jobs build before the unit tests, so a missing file there
// means the build broke or the order of the steps changed, and these tests must not quietly stop running.

const BUILT = resolve(__dirname, '../../../out/main/parserChild.js');
const built = existsSync(BUILT);
const ON_CI = process.env['CI'] !== undefined && process.env['CI'] !== '';
if (!built) console.warn(`[parser] ${BUILT} does not exist: the tests that fork the built parser are skipped. Run "npm run build" to include them.`);

describe('the built parser on this machine', () => {
  it(built ? 'out/main/parserChild.js is there' : 'SKIPPING the tests of the built parser: out/main/parserChild.js is not there. Run `npm run build` first.', () => {
    // A developer's machine without the build still passes; a CI job must have built it.
    if (ON_CI) expect(built, `the document reader was not built at ${BUILT}; in CI the build step comes before the unit tests`).toBe(true);
  });
});

/** How each reader process started below ended, so a failure on a machine nobody can log in to explains itself. */
let exits: string[] = [];
beforeEach(() => {
  exits = [];
});
const ended = (): string => `\nhow the reader processes ended: ${exits.length === 0 ? '(none has ended yet)' : exits.join('; ')}`;

/** child_process.fork behind the supervisor's fork interface. */
const nodeFork: ForkLike = (modulePath, args, options) => {
  const child = fork(modulePath, args, { execArgv: options.execArgv, env: options.env, serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  // A process that is ended while its file is still on the way to it (the wall-clock test) can fail that
  // write, on Windows above all. That is the job's failure, which the supervisor reports from the exit; left
  // unheard it would be an error of the test run itself.
  child.on('error', (err) => exits.push(`error ${err.message}`));
  child.once('exit', (code, signal) => exits.push(`code ${String(code)} signal ${String(signal)}`));
  return {
    postMessage: (message) => void child.send(message as object, () => undefined),
    on: (_event, listener) => child.on('message', listener),
    once: (_event, listener) => child.once('exit', (code, signal) => listener(code ?? (signal === 'SIGABRT' ? 134 : 1))),
    kill: () => child.kill('SIGKILL'),
  };
};
const nodeHeapArgs = (heapMb: number): string[] => [`--max-old-space-size=${heapMb}`];

describe.skipIf(!built)('the built parser in its own process (plain Node fork of out/main/parserChild.js)', () => {
  const real = (limits: Partial<ParserLimits> = {}): ParserSupervisor => new ParserSupervisor({ quarantineDir: dir, fork: nodeFork, childPath: BUILT, heapArgs: nodeHeapArgs, limits, log });

  it('E13: reads a PDF, a Word file and a spreadsheet, one process each', async () => {
    const supervisor = real();
    const pdf = await supervisor.run(await stored(supervisor, fixture('text.pdf'), 'text.pdf'));
    expect(pdf).toMatchObject({ ok: true, format: 'pdf', pages: 2 });
    expect(pdf.ok && 'text' in pdf && pdf.text).toContain('Total due: 1,250.00 EUR');
    const docx = await supervisor.run(await stored(supervisor, fixture('sample.docx'), 'sample.docx'));
    expect(docx.ok && 'text' in docx && docx.text).toContain('# Quarterly report');
    const sheet = await supervisor.run(await stored(supervisor, fixture('sample.xlsx'), 'sample.xlsx', 'preview'));
    expect(sheet).toMatchObject({ ok: true, doc: { format: 'xlsx' } });
  }, 30_000);

  it('reads Chinese, Japanese and Korean text in fonts that are not in the PDF: the character tables are in the built file', async () => {
    const supervisor = real();
    const reply = await supervisor.run(await stored(supervisor, makeFontPdf(), 'cjk.pdf'));
    expect(reply.ok && 'text' in reply && reply.text).toBe(`## Page 1\n\n${FONT_PDF_TEXT}`);
  }, 30_000);

  it('reads Word, Excel and PowerPoint files from before 2007', async () => {
    const supervisor = real();
    const doc = await supervisor.run(await stored(supervisor, makeDoc({ pieces: [{ text: 'An old letter\r' }] }), 'letter.doc'));
    expect(doc).toMatchObject({ ok: true, format: 'doc', text: 'An old letter' });
    const xls = await supervisor.run(await stored(supervisor, makeXls({ sheets: [{ name: 'Orders', cells: [{ row: 0, col: 0, label: 'Item' }] }] }), 'orders.xls'));
    expect(xls).toMatchObject({ ok: true, format: 'xls' });
    const ppt = await supervisor.run(await stored(supervisor, makePpt({ slides: [{ texts: [{ kind: 0, text: 'Welcome' }] }] }), 'deck.ppt', 'preview'));
    expect(ppt).toMatchObject({ ok: true, doc: { format: 'ppt', blocks: [{ kind: 'slide', n: 1, title: 'Welcome' }] } });
    const locked = await supervisor.run(await stored(supervisor, makeDoc({ pieces: [{ text: 'x\r' }], encrypted: true }), 'locked.doc'));
    expect(locked).toMatchObject({ ok: false, reason: 'encrypted' });
  }, 30_000);

  it('E13: a scanned page comes back as a stored PNG, named by its hash', async () => {
    const supervisor = real();
    const reply = await supervisor.run(await stored(supervisor, fixture('scan.pdf'), 'scan.pdf'));
    if (!reply.ok || !('text' in reply)) throw new Error('expected an extract');
    expect(reply.textlessPages).toEqual([1]);
    const picture = await readFile(join(dir, reply.pageImages?.[0]?.sha256 ?? 'missing'));
    expect(Array.from(picture.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  }, 30_000);

  it('E14: the four hostile files each fail alone, and the file after them is read', async () => {
    const supervisor = real();
    const reasons: string[] = [];
    for (const name of ['renamed-program.pdf', 'macro.docx', 'bomb.docx', 'malformed.pdf']) {
      const reply = await supervisor.run(await stored(supervisor, fixture(name), name));
      reasons.push(reply.ok ? 'ok' : reply.reason);
    }
    expect(reasons).toEqual(['blocked-type', 'macro', 'bomb', 'malformed']);
    expect(await supervisor.run(await stored(supervisor, fixture('text.pdf'), 'text.pdf'))).toMatchObject({ ok: true });
  }, 30_000);

  it('E14: a wall clock shorter than the process needs to start kills it: "timeout", and the next job (with time) works', async () => {
    const hasty = real({ wallMs: 1 });
    expect(await hasty.run(await stored(hasty, fixture('text.pdf'), 'text.pdf')), ended()).toMatchObject({ ok: false, reason: 'timeout' });
    const patient = real();
    expect(await patient.run(await stored(patient, fixture('text.pdf'), 'text.pdf'))).toMatchObject({ ok: true });
  }, 30_000);

  it('E14: with a heap too small for the job the file fails with "memory" (by the parser\'s own check or by the process dying), and the next job works', async () => {
    const starved = real({ heapMb: 16 });
    const reply = await starved.run(await stored(starved, fixture('text.pdf'), 'text.pdf'));
    // A process that dies of its heap is recognised by its exit code, which differs between systems (see
    // OUT_OF_MEMORY_EXITS in the supervisor): when this fails, the message says which code it was here.
    // Only for the message of a failure: how the process ended is noted a moment after its answer is in.
    await until(() => exits.length > 0, 'the reader process to end').catch(() => undefined);
    expect(reply, ended()).toMatchObject({ ok: false, reason: 'memory' });
    const fed = real();
    expect(await fed.run(await stored(fed, fixture('text.pdf'), 'text.pdf'))).toMatchObject({ ok: true });
  }, 30_000);

  it('the lockdown is in force inside the built file: the network, files, processes and the environment are out of reach', async () => {
    const probe = join(dir, 'probe.cjs');
    await writeFile(
      probe,
      `require(${JSON.stringify(BUILT)});
const out = { env: Object.keys(process.env).length };
for (const name of ['net', 'node:fs', 'fs/promises', 'child_process', 'worker_threads', 'https', 'dns', 'electron', 'zlib']) { try { require(name); out[name] = 'loaded'; } catch { out[name] = 'refused'; } }
try { fetch('http://127.0.0.1:9'); out.fetch = 'called'; } catch { out.fetch = 'refused'; }
try { process.getBuiltinModule('fs'); out.lookup = 'loaded'; } catch { out.lookup = 'refused'; }
try { process.binding('fs'); out.binding = 'loaded'; } catch { out.binding = 'refused'; }
process.send(out, () => process.exit(0));`,
    );
    const report = await new Promise<Record<string, unknown>>((done, fail) => {
      const child = fork(probe, [], { env: { SECRET_TOKEN: 'x', OTHER: 'y' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      child.once('message', (message) => done(message as Record<string, unknown>));
      child.once('error', fail);
      child.once('exit', (code) => fail(new Error(`probe exited with ${String(code)}`)));
    });
    expect(report).toEqual({ env: 0, net: 'refused', 'node:fs': 'refused', 'fs/promises': 'refused', child_process: 'refused', worker_threads: 'refused', https: 'refused', dns: 'refused', electron: 'refused', zlib: 'loaded', fetch: 'refused', lookup: 'refused', binding: 'refused' });
  }, 30_000);
});
