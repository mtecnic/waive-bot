import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SandboxPolicy } from '../../src/shared/sandbox';
import type { AnyToolSpec, ReadTracker, ToolOutput, ToolRunContext } from '../../src/agent-host/contracts';
import { createReadTracker } from '../../src/agent-host/loop/readTracker';
import { coerceArgs } from '../../src/agent-host/tools/argShape';
import { editFileTool } from '../../src/agent-host/tools/builtin/editApply';
import {
  deleteFileTool,
  EMPTY_OVERWRITE_REFUSAL,
  listFilesTool,
  READ_DEFAULT_LINES,
  READ_LINE_CLIP,
  READ_MAX_LINES,
  readBudgetChars,
  readFileTool,
  SEARCH_LINE_CLIP,
  searchFilesTool,
  writeFileTool,
} from '../../src/agent-host/tools/builtin/files';
import { createTrash } from '../../src/agent-host/tools/builtin/trash';
import { refusalText, RefusedBeforeAsking } from '../../src/agent-host/tools/refusals';
import { toToolParameters } from '../../src/agent-host/tools/schema';
import { createWorkspaceAccess } from '../../src/agent-host/workspace/paths';
import { createRevisionStore } from '../../src/agent-host/workspace/revisions';
import { NO_SYMLINKS } from '../fixtures/platform';

let base: string;
let root: string;
let policy: SandboxPolicy;
let tracker: ReadTracker;
let ctx: ToolRunContext;

const sha = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'wb-files-')));
  root = join(base, 'ws');
  await mkdir(root, { recursive: true });
  await mkdir(join(base, 'appdata', 'scratch', 's1'), { recursive: true });
  policy = {
    botId: 'assistant',
    workspaceRoot: root,
    readablePaths: [],
    writablePaths: [],
    deniedPaths: [join(base, 'appdata')],
    readOnlyPaths: [],
    scratchDir: join(base, 'appdata', 'scratch', 's1'),
    stateDir: join(base, 'appdata', 'workspaces', 'w1'),
    network: { mode: 'off' },
    envAllowlist: [],
    limits: { defaultTimeoutMs: 1000, shellTimeoutMs: 1000, maxTimeoutMs: 1000, maxStdoutBytes: 1000, maxStderrBytes: 1000 },
    preset: 'ask',
  };
  // The tracker the loop makes: it hashes the file's bytes.
  tracker = createReadTracker({ hashFile: async (abs) => readFile(abs).then(sha, () => null) });
  ctx = {
    botId: 'assistant',
    runId: 'run-1',
    taskId: 'task-1',
    sessionId: 's1',
    turnId: 'turn-1',
    depth: 0,
    runKind: 'chat',
    unattended: false,
    signal: new AbortController().signal,
    policy,
    workspace: createWorkspaceAccess(policy),
    readTracker: tracker,
    noteSecret: () => undefined,
    emit: () => undefined,
  } as unknown as ToolRunContext;
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const at = (rel: string): string => join(root, rel);

/**
 * Runs a tool the way the executor does: arguments are shaped and validated,
 * the approval is described, and then the same arguments object is run. What
 * the loop does after a successful change (telling the tracker) is done too.
 */
async function call(tool: AnyToolSpec, raw: unknown): Promise<ToolOutput & { approval: Awaited<ReturnType<NonNullable<AnyToolSpec['approval']>>> | undefined }> {
  const parsed = coerceArgs(tool.schema, raw);
  if (!parsed.ok) throw new Error(`invalid arguments: ${parsed.error}`);
  let approval: Awaited<ReturnType<NonNullable<AnyToolSpec['approval']>>> | undefined;
  try {
    approval = tool.approval === undefined ? undefined : await tool.approval(parsed.args, ctx);
  } catch (err) {
    // As in the executor: refused before asking, the refusal is the result and `run` is never called.
    if (err instanceof RefusedBeforeAsking) return { ...err.output, approval: null };
    throw err;
  }
  const out = await tool.run(parsed.args, ctx);
  if (out.ok) {
    const changed = [...(out.meta?.written ?? []), ...(out.meta?.deleted ?? [])];
    // As the loop does: a tool that wrote one file and says what it wrote is believed, and the disk is not read back.
    const wroteOne = out.meta?.written?.length === 1 && changed.length === 1 ? out.meta.contentHash : undefined;
    for (const path of changed) tracker.onWrite(path, wroteOne);
  }
  return { ...out, approval };
}

describe('read_file (P-185, P-186)', () => {
  it('returns numbered lines once, with a header, a content hash and where it can be read again', async () => {
    await writeFile(at('a.txt'), 'alpha unique-one\nbeta\ngamma\n');
    const out = await call(readFileTool, { path: 'a.txt' });
    expect(out.ok).toBe(true);
    expect(out.modelText).toBe('Contents of a.txt (lines 1-3 of 3, 28 B):\n   1| alpha unique-one\n   2| beta\n   3| gamma');
    // One copy: the raw text does not ride along with the numbered text.
    expect(out.modelText.split('unique-one').length - 1).toBe(1);
    expect(JSON.stringify(out.meta) + JSON.stringify(out.ui ?? null)).not.toContain('unique-one');
    expect(out.meta?.contentHash).toBe(sha('alpha unique-one\nbeta\ngamma\n'));
    expect(out.meta?.read).toEqual([at('a.txt')]);
    expect(out.meta?.durable).toEqual({ path: 'a.txt', hash: out.meta?.contentHash });
    expect(readFileTool.contentKind).toBe('own-file');
    expect(readFileTool.effect).toBe('read');
    expect(readFileTool.approval).toBeUndefined();
  });

  it(`returns ${READ_DEFAULT_LINES} lines by default and says how to go on`, async () => {
    await writeFile(at('long.txt'), Array.from({ length: 1200 }, (_, i) => `row ${i + 1}`).join('\n'));
    const out = await call(readFileTool, { path: 'long.txt' });
    const lines = out.modelText.split('\n');
    expect(lines[0]).toBe('Contents of long.txt (lines 1-500 of 1200, 9.5 KB):');
    expect(lines).toHaveLength(1 + 500 + 1);
    expect(lines[500]).toBe(' 500| row 500');
    expect(lines[501]).toBe('[Lines 501-1200 are not shown. To go on, call read_file with start_line=501.]');
    expect(out.meta?.durable).toMatchObject({ path: 'long.txt', startLine: 1, endLine: 500 });
  });

  it('reads a range by start_line and end_line, or by start_line and limit', async () => {
    await writeFile(at('long.txt'), Array.from({ length: 1200 }, (_, i) => `row ${i + 1}`).join('\n'));
    const range = await call(readFileTool, { path: 'long.txt', start_line: 601, end_line: 603 });
    expect(range.modelText.split('\n').slice(0, 4)).toEqual(['Contents of long.txt (lines 601-603 of 1200, 9.5 KB):', ' 601| row 601', ' 602| row 602', ' 603| row 603']);
    const limited = await call(readFileTool, { path: 'long.txt', start_line: 1199, limit: 10 });
    expect(limited.modelText).toBe('Contents of long.txt (lines 1199-1200 of 1200, 9.5 KB):\n1199| row 1199\n1200| row 1200');
    const past = await call(readFileTool, { path: 'long.txt', start_line: 5000 });
    expect(past.modelText).toMatch(/only 1200 lines, so there is nothing at line 5000/);
  });

  it(`never returns more than ${READ_MAX_LINES} lines or more text than one result may hold, and always says where to go on`, async () => {
    // Lines as short as lines get: the line cap is what stops this read.
    await writeFile(at('huge.txt'), '\n'.repeat(7000));
    const roomy = { ...ctx, services: { meter: { snapshot: () => ({ context: { window: 10_000_000 } }) } } } as unknown as ToolRunContext;
    expect(readBudgetChars(roomy)).toBe(23_600);
    const parsed = coerceArgs(readFileTool.schema, { path: 'huge.txt', start_line: 1, end_line: 7000 });
    if (!parsed.ok) throw new Error(parsed.error);
    const byLines = await readFileTool.run(parsed.args, { ...ctx, services: { meter: { snapshot: () => ({ context: undefined }) } } } as unknown as ToolRunContext);
    const shown = byLines.modelText.split('\n').length - 2;
    expect(shown).toBeLessThanOrEqual(READ_MAX_LINES);
    expect(byLines.modelText.length).toBeLessThanOrEqual(24_000);
    expect(byLines.modelText).toMatch(new RegExp(`\\[Lines ${shown + 1}-7000 are not shown\\. To go on, call read_file with start_line=${shown + 1}\\.\\]$`));
    expect(byLines.meta?.durable).toMatchObject({ startLine: 1, endLine: shown });

    // A larger limit than the tool takes is lowered to the cap, not refused.
    const lowered = coerceArgs(readFileTool.schema, { path: 'huge.txt', limit: 99_999 });
    expect(lowered.ok && lowered.args.limit).toBe(READ_MAX_LINES);

    // A small model gets a smaller read: the cap follows the context window.
    const small = { ...ctx, services: { meter: { snapshot: () => ({ context: { window: 8000 } }) } } } as unknown as ToolRunContext;
    await writeFile(at('wide-rows.txt'), Array.from({ length: 400 }, (_, i) => `row ${i + 1} ${'data '.repeat(20)}`).join('\n'));
    const rows = coerceArgs(readFileTool.schema, { path: 'wide-rows.txt' });
    if (!rows.ok) throw new Error(rows.error);
    const cut = await readFileTool.run(rows.args, small);
    expect(cut.modelText.length).toBeLessThanOrEqual(4000);
    expect(cut.modelText).toMatch(/\[Lines \d+-400 are not shown\. To go on, call read_file with start_line=\d+\.\]$/);
  });

  it(`clips a line longer than ${READ_LINE_CLIP} characters and says how much was left out`, async () => {
    await writeFile(at('wide.txt'), `short\n${'w'.repeat(10_000)}\nlast\n`);
    const out = await call(readFileTool, { path: 'wide.txt' });
    const lines = out.modelText.split('\n');
    expect(lines[2]).toBe(`   2| ${'w'.repeat(READ_LINE_CLIP)} [… 8000 more characters on this line]`);
    expect(lines[3]).toBe('   3| last');
  });

  it('end_line 0, or no end_line, means to the end of the file, never an empty read', async () => {
    // One file per call, so no call is answered as a repeat of the one before.
    for (const name of ['a.txt', 'b.txt', 'c.txt']) await writeFile(at(name), 'one\ntwo\nthree\nfour\n');
    const zero = await call(readFileTool, { path: 'a.txt', start_line: 2, end_line: 0 });
    expect(zero.modelText).toBe('Contents of a.txt (lines 2-4 of 4, 19 B):\n   2| two\n   3| three\n   4| four');
    const omitted = await call(readFileTool, { path: 'b.txt', start_line: 3 });
    expect(omitted.modelText).toBe('Contents of b.txt (lines 3-4 of 4, 19 B):\n   3| three\n   4| four');
    const bothZero = await call(readFileTool, { path: 'c.txt', start_line: 0, end_line: 0 });
    expect(bothZero.modelText.split('\n')).toHaveLength(5);
  });

  it('registers the read with the tracker, and an identical read of an unchanged file is answered with the skip text', async () => {
    await writeFile(at('a.txt'), 'one\ntwo\n');
    expect(await tracker.staleSince(at('a.txt'))).toBe(true);
    const first = await call(readFileTool, { path: 'a.txt' });
    expect(first.ok).toBe(true);
    expect(tracker.hashAtRead(at('a.txt'))).toBe(first.meta?.contentHash);
    expect(await tracker.staleSince(at('a.txt'))).toBe(false);

    const again = await call(readFileTool, { path: './a.txt' });
    expect(again.ok).toBe(false);
    expect(again.status).toBe('skipped');
    expect(again.modelText).toMatch(/^NOT DONE: this file has not changed since you read it/);
    expect(again.modelText).not.toContain('one');
    // Once the file changes, the read runs again.
    await writeFile(at('a.txt'), 'one\ntwo\nthree\n');
    const fresh = await call(readFileTool, { path: 'a.txt' });
    expect(fresh.ok).toBe(true);
    expect(fresh.modelText).toContain('   3| three');
  });

  it('strips a byte-order mark and carriage returns from what is shown, and reads an empty file', async () => {
    await writeFile(at('win.txt'), '﻿first\r\nsecond\r\n');
    expect((await call(readFileTool, { path: 'win.txt' })).modelText).toBe('Contents of win.txt (lines 1-2 of 2, 18 B):\n   1| first\n   2| second');
    await writeFile(at('empty.txt'), '');
    expect((await call(readFileTool, { path: 'empty.txt' })).modelText).toBe('Contents of empty.txt (empty file):');
  });

  it('refuses a missing file, a folder, a binary file and a path outside, each with its fixed text', async () => {
    await mkdir(at('dir'));
    await writeFile(at('data.bin'), Buffer.from([1, 2, 0, 3, 4]));
    expect((await call(readFileTool, { path: 'nope.txt' })).modelText).toBe(refusalText('notFound'));
    expect((await call(readFileTool, { path: 'dir' })).modelText).toBe(refusalText('isDirectory'));
    expect((await call(readFileTool, { path: 'data.bin' })).modelText).toBe(refusalText('binaryFile'));
    const outside = await call(readFileTool, { path: '../appdata/vault.json' });
    expect([outside.ok, outside.status, outside.modelText]).toEqual([false, 'policy_refused', refusalText('protectedPath')]);
    expect((await call(readFileTool, { path: '/etc/hostname' })).modelText).toBe(refusalText('outsideWorkspace'));
  });

  it('a spill file in scratch can be read; a picture is attached instead of being dumped as text', async () => {
    await writeFile(join(policy.scratchDir, 'spill-1.txt'), 'the full output');
    const spill = await call(readFileTool, { path: join(policy.scratchDir, 'spill-1.txt') });
    expect(spill.ok).toBe(true);
    expect(spill.modelText).toContain('   1| the full output');
    await writeFile(at('logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]));
    const picture = await call(readFileTool, { path: 'logo.png' });
    expect(picture.images).toEqual([{ path: at('logo.png'), mediaType: 'image/png' }]);
    expect(picture.modelText).toBe('logo.png is a picture (7 B). It is attached for you to look at.');
  });
});

describe('list_files', () => {
  it('lists files with sizes and folders, two levels by default, without hidden state folders', async () => {
    await mkdir(at('notes/deep/deeper'), { recursive: true });
    await mkdir(at('.git/objects'), { recursive: true });
    await mkdir(at('.trash'), { recursive: true });
    await mkdir(at('node_modules/pkg'), { recursive: true });
    await writeFile(at('.git/config'), 'x');
    await writeFile(at('node_modules/pkg/index.js'), 'x');
    await writeFile(at('readme.md'), 'x'.repeat(2048));
    await writeFile(at('notes/a.md'), 'hello');
    await writeFile(at('notes/deep/b.md'), 'b');
    await writeFile(at('.env.example'), 'KEY=');
    const out = await call(listFilesTool, {});
    expect(out.ok).toBe(true);
    expect(out.modelText.split('\n')).toEqual(['Files in . (6 entries, 2 levels deep):', '.env.example  4 B', 'node_modules/', 'notes/', 'notes/a.md  5 B', 'notes/deep/', 'readme.md  2.0 KB']);
    const deeper = await call(listFilesTool, { path: 'notes', depth: 3 });
    expect(deeper.modelText.split('\n')).toEqual(['Files in notes (4 entries, 3 levels deep):', 'notes/a.md  5 B', 'notes/deep/', 'notes/deep/b.md  1 B', 'notes/deep/deeper/']);
  });

  it('is bounded: a folder with very many entries is cut with a count of the rest', async () => {
    await mkdir(at('many'));
    await Promise.all(Array.from({ length: 450 }, (_, i) => writeFile(at(`many/f${String(i).padStart(3, '0')}.txt`), '')));
    const out = await call(listFilesTool, { path: 'many' });
    const lines = out.modelText.split('\n');
    expect(lines[0]).toBe('Files in many (400+ entries, 2 levels deep):');
    expect(lines).toHaveLength(402);
    expect(lines[401]).toBe('[50 more entries are not listed. List a subfolder, or use search_files to find a file by name.]');
  });

  it.skipIf(NO_SYMLINKS)('names a link without following it, and says so for an empty folder, a file and a missing path', async () => {
    await mkdir(join(base, 'elsewhere'));
    await writeFile(join(base, 'elsewhere', 'private.txt'), 'x');
    await symlink(join(base, 'elsewhere'), at('out'), 'dir');
    await mkdir(at('empty'));
    await writeFile(at('f.txt'), 'abc');
    const out = await call(listFilesTool, { depth: 5 });
    expect(out.modelText).toContain('out  (link)');
    expect(out.modelText).not.toContain('private.txt');
    expect((await call(listFilesTool, { path: 'empty' })).modelText).toBe('Files in empty: the folder is empty.');
    expect((await call(listFilesTool, { path: 'f.txt' })).modelText).toMatch(/f\.txt is a file \(3 B\), not a folder/);
    expect((await call(listFilesTool, { path: 'nope' })).modelText).toBe(refusalText('notFound'));
    expect((await call(listFilesTool, { path: '..' })).modelText).toBe(refusalText('outsideWorkspace'));
  });
});

describe('search_files (P-199)', () => {
  beforeEach(async () => {
    await mkdir(at('src/lib'), { recursive: true });
    await mkdir(at('.git'), { recursive: true });
    await mkdir(at('node_modules/x'), { recursive: true });
    await writeFile(at('src/a.ts'), 'const total = 1;\nfunction add() {}\nconst Total2 = 2;\n');
    await writeFile(at('src/lib/b.md'), '# Notes\nthe total is here\nnothing else\n');
    await writeFile(at('.git/HEAD'), 'total total total');
    await writeFile(at('node_modules/x/index.js'), 'total');
    await writeFile(at('data.bin'), Buffer.concat([Buffer.from('total'), Buffer.from([0, 1, 2])]));
  });

  it('finds plain text, ignoring case by default, as path:line: text, and skips binaries and state folders', async () => {
    const out = await call(searchFilesTool, { pattern: 'total' });
    expect(out.ok).toBe(true);
    expect(out.modelText.split('\n')).toEqual(['3 matches in 2 files under .:', 'src/a.ts:1: const total = 1;', 'src/a.ts:3: const Total2 = 2;', 'src/lib/b.md:2: the total is here']);
    const exact = await call(searchFilesTool, { pattern: 'Total', case_sensitive: true });
    expect(exact.modelText.split('\n')).toEqual(['1 match in 1 file under .:', 'src/a.ts:3: const Total2 = 2;']);
  });

  it('takes a regular expression, a glob filter and a folder or single file to search', async () => {
    const regex = await call(searchFilesTool, { pattern: '^function\\s+\\w+', regex: true });
    expect(regex.modelText).toContain('src/a.ts:2: function add() {}');
    const glob = await call(searchFilesTool, { pattern: 'total', file_glob: '*.md' });
    expect(glob.modelText.split('\n')).toEqual(['1 match in 1 file under .:', 'src/lib/b.md:2: the total is here']);
    const deepGlob = await call(searchFilesTool, { pattern: 'total', file_glob: 'src/**/*.ts' });
    expect(deepGlob.modelText).toContain('src/a.ts:1:');
    expect(deepGlob.modelText).not.toContain('b.md');
    const folder = await call(searchFilesTool, { pattern: 'total', path: 'src/lib' });
    expect(folder.modelText.split('\n')[0]).toBe('1 match in 1 file under src/lib:');
    const oneFile = await call(searchFilesTool, { pattern: 'add', path: 'src/a.ts' });
    expect(oneFile.modelText).toContain('src/a.ts:2: function add() {}');
  });

  it('a result with no matches is ok, not an error', async () => {
    const out = await call(searchFilesTool, { pattern: 'zebra crossing' });
    expect(out.ok).toBe(true);
    expect(out.modelText).toBe('No matches in . (2 files searched).');
    expect(out.summary).toBe('Searched .: no matches');
  });

  it('clamps an over-large context argument instead of refusing it, and shows the context it then uses', async () => {
    await writeFile(at('ctx.txt'), Array.from({ length: 40 }, (_, i) => (i === 20 ? 'needle here' : `line ${i + 1}`)).join('\n'));
    const out = await call(searchFilesTool, { pattern: 'needle', context: 500, path: 'ctx.txt' });
    expect(out.ok).toBe(true);
    const lines = out.modelText.split('\n');
    expect(lines).toHaveLength(1 + 5 + 1 + 5);
    expect(lines[1]).toBe('ctx.txt-16- line 16');
    expect(lines[6]).toBe('ctx.txt:21: needle here');
    expect(lines[11]).toBe('ctx.txt-26- line 26');
    expect(JSON.stringify(toToolParameters(searchFilesTool.schema))).toMatch(/at most 5; a larger value is lowered to 5/);
  });

  it('clips every output line in the tool: one enormous line cannot flood the result', async () => {
    // The earlier project's search backend ignored its own column limit, and a 633,007-character line went out whole.
    const giant = `${'a'.repeat(300_000)}NEEDLE${'b'.repeat(333_000)}`;
    await writeFile(at('min.js'), `before\n${giant}\nafter\n`);
    const out = await call(searchFilesTool, { pattern: 'NEEDLE', context: 1, case_sensitive: true });
    const lines = out.modelText.split('\n');
    expect(lines).toHaveLength(4);
    for (const line of lines) expect(line.length).toBeLessThan(SEARCH_LINE_CLIP + 80);
    // The part shown is the part around the match.
    expect(lines[2]).toMatch(/^min\.js:2: …a+NEEDLEb+… \[633006 characters on this line\]$/);
    expect(out.modelText.length).toBeLessThan(1200);
  });

  it('stops at the result limit and says so', async () => {
    await writeFile(at('many.txt'), Array.from({ length: 500 }, (_, i) => `hit ${i}`).join('\n'));
    const out = await call(searchFilesTool, { pattern: 'hit', path: 'many.txt', max_results: 7 });
    expect(out.modelText.split('\n')).toHaveLength(1 + 7 + 1);
    expect(out.modelText).toMatch(/\[Stopped at 7 matches\./);
  });

  it('skips a file over the size cap', async () => {
    await writeFile(at('big.log'), `${'x'.repeat(2 * 1024 * 1024)}\ntotal\n`);
    const out = await call(searchFilesTool, { pattern: 'total', file_glob: '*.log' });
    expect(out.modelText).toMatch(/^No matches/);
  });

  it('a pattern that is not a valid expression is a plain failure, and one that would run for ever is stopped', async () => {
    const bad = await call(searchFilesTool, { pattern: '(unclosed', regex: true });
    expect([bad.ok, bad.summary]).toEqual([false, 'Not searched: the pattern is not a valid regular expression']);
    await writeFile(at('trap.txt'), `${'a'.repeat(40)}!\n`);
    const started = Date.now();
    const slow = await call(searchFilesTool, { pattern: '^(a+)+$', regex: true, path: 'trap.txt' });
    expect(Date.now() - started).toBeLessThan(3000);
    expect([slow.ok, slow.summary]).toEqual([false, 'Search stopped: the pattern was too slow']);
    // The same text as a literal is just a search.
    expect((await call(searchFilesTool, { pattern: '^(a+)+$', path: 'trap.txt' })).ok).toBe(true);
  });

  it('prose that looks like an attack to a pattern filter is searched like any other text (X-46)', async () => {
    await writeFile(at('prose.md'), 'The onset=early cohort; see ../notes and DROP TABLE of contents.\n');
    for (const pattern of ['onset=', '../notes', 'DROP TABLE', '; see']) {
      const out = await call(searchFilesTool, { pattern, path: 'prose.md' });
      expect(out.modelText, pattern).toContain('prose.md:1: The onset=early cohort; see ../notes and DROP TABLE of contents.');
    }
  });
});

describe('write_file (P-187, P-188, P-189, P-195, P-197, P-203)', () => {
  it('returns one line with path, size and line count, and never the content', async () => {
    const content = 'line one SENTINEL\nline two\nline three\n';
    const out = await call(writeFileTool, { path: 'notes/new.md', content });
    expect(out.ok).toBe(true);
    expect(out.modelText).toBe('Created notes/new.md: 3 lines, 38 B.');
    expect(out.modelText.split('\n')).toHaveLength(1);
    expect(JSON.stringify([out.modelText, out.summary, out.ui, out.meta])).not.toContain('SENTINEL');
    expect(await readFile(at('notes/new.md'), 'utf8')).toBe(content);
    expect(out.ui).toEqual({ kind: 'file', path: 'notes/new.md', change: 'created', bytes: 38 });
    expect(out.meta?.written).toEqual([at('notes/new.md')]);

    const replaced = await call(writeFileTool, { path: 'notes/new.md', content: 'shorter\n' });
    expect(replaced.modelText).toBe('Replaced notes/new.md: the whole file is now the content you sent (1 line, 8 B).');
    const same = await call(writeFileTool, { path: 'notes/new.md', content: 'shorter\n' });
    expect(same.modelText).toBe('Unchanged notes/new.md: it already held exactly this content (1 line, 8 B).');
    expect(same.meta?.written).toBeUndefined();
  });

  it('describes the action for approval with the complete content, bound to the resolved path', async () => {
    const content = 'x'.repeat(5000);
    const out = await call(writeFileTool, { path: 'notes/../big.txt', content });
    expect(out.approval).toEqual({
      kind: 'tool-call',
      action: 'write',
      ruleKey: 'tool:write_file',
      summary: 'Write big.txt (4.9 KB)',
      payload: { tool: 'write_file', path: at('big.txt'), bytes: 5000, content },
      reason: expect.stringMatching(/create or replace this file/),
      alwaysAllowOffered: true,
    });
    expect(writeFileTool.effect).toBe('write');
    expect(writeFileTool.sequenceKeys?.({ path: 'a\\b.txt', content: '' })).toEqual(writeFileTool.sequenceKeys?.({ path: './a/b.txt', content: '' }));
  });

  it('refuses empty content over a file that is not empty', async () => {
    await writeFile(at('keep.md'), 'important');
    const out = await call(writeFileTool, { path: 'keep.md', content: '' });
    expect([out.ok, out.modelText]).toEqual([false, EMPTY_OVERWRITE_REFUSAL]);
    expect(EMPTY_OVERWRITE_REFUSAL).toMatch(/^NOT DONE: .*delete_file instead\.$/);
    expect(await readFile(at('keep.md'), 'utf8')).toBe('important');
    expect(await createRevisionStore(policy.stateDir).list({})).toEqual([]);
    // An empty new file, and emptying an already empty file, are ordinary writes.
    expect((await call(writeFileTool, { path: 'blank.md', content: '' })).modelText).toBe('Created blank.md: 0 lines, 0 B.');
    expect((await call(writeFileTool, { path: 'blank.md', content: '' })).ok).toBe(true);
  });

  it('keeps the byte-order mark and the line endings of the file it replaces', async () => {
    await writeFile(at('win.ini'), '﻿[a]\r\nx=1\r\n');
    await call(writeFileTool, { path: 'win.ini', content: '[a]\nx=2\ny=3\n' });
    const bytes = readFileSync(at('win.ini'));
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.toString('utf8')).toBe('﻿[a]\r\nx=2\r\ny=3\r\n');
    // A file with plain line feeds is not given carriage returns, and a new file is written as sent.
    await writeFile(at('unix.txt'), 'a\nb\n');
    await call(writeFileTool, { path: 'unix.txt', content: 'c\r\nd\r\n' });
    expect(readFileSync(at('unix.txt'), 'utf8')).toBe('c\nd\n');
    await call(writeFileTool, { path: 'fresh.txt', content: 'c\r\nd\r\n' });
    expect(readFileSync(at('fresh.txt'), 'utf8')).toBe('c\r\nd\r\n');
  });

  it('records the earlier version before writing, so the task can be undone', async () => {
    await writeFile(at('prices.csv'), 'tea,3\n');
    await call(writeFileTool, { path: 'prices.csv', content: 'tea,300\n' });
    await call(writeFileTool, { path: 'report.md', content: '# Report\n' });
    const store = createRevisionStore(policy.stateDir, { workspaceRoot: root });
    expect((await store.list({ taskId: 'task-1' })).map((c) => [c.path, c.change]).sort()).toEqual([
      ['prices.csv', 'modified'],
      ['report.md', 'created'],
    ]);
    expect(await store.undoTask('task-1')).toEqual({ restored: ['prices.csv'], removed: ['report.md'], failed: [] });
    expect(readFileSync(at('prices.csv'), 'utf8')).toBe('tea,3\n');
    expect(existsSync(at('report.md'))).toBe(false);
    // The undo history is outside the workspace.
    expect(readdirSync(root)).toEqual(['prices.csv']);
  });

  it('serialises writes to one file through the whole operation, revision included', async () => {
    await writeFile(at('race.txt'), 'v0');
    const outs = await Promise.all(Array.from({ length: 12 }, (_, i) => call(writeFileTool, { path: 'race.txt', content: `version ${i + 1}\n` })));
    expect(outs.every((out) => out.ok)).toBe(true);
    const final = readFileSync(at('race.txt'), 'utf8');
    const versions = Array.from({ length: 12 }, (_, i) => `version ${i + 1}\n`);
    expect(versions).toContain(final);
    // Whatever order the writers got the lock in, each one recorded exactly the state the writer before it
    // left: the starting content once, every version but the last once, nothing twice and nothing missing.
    const store = createRevisionStore(policy.stateDir, { workspaceRoot: root });
    const revisions = await store.list({ taskId: 'task-1' });
    expect(revisions).toHaveLength(12);
    const before: string[] = [];
    for (const revision of revisions) {
      await store.restore(revision.revId ?? '');
      before.push(readFileSync(at('race.txt'), 'utf8'));
    }
    expect(before.sort()).toEqual(['v0', ...versions.filter((version) => version !== final)].sort());
  });

  it('a JSON file that does not parse or a script with a syntax error carries a warning and is still written', async () => {
    const bad = await call(writeFileTool, { path: 'conf.json', content: '{"a": 1,}' });
    expect(bad.ok).toBe(true);
    expect(bad.modelText).toMatch(/^Created conf\.json: 1 line, 9 B\.\nWARNING: this file does not parse as JSON\./);
    expect(readFileSync(at('conf.json'), 'utf8')).toBe('{"a": 1,}');
    expect((await call(writeFileTool, { path: 'ok.json', content: '{"a": 1}' })).modelText).toBe('Created ok.json: 1 line, 8 B.');
    // P-197: a script that cannot be parsed is said so too. It is compiled to find that out, never run.
    expect((await call(writeFileTool, { path: 'broken.js', content: 'const a = (1;\n' })).modelText).toMatch(/^Created broken\.js: 1 line, 14 B\.\nWARNING: this file has a JavaScript syntax error on line 1: /);
    expect((await call(writeFileTool, { path: 'module.mjs', content: 'import x from "y";\n' })).modelText).not.toMatch(/WARNING/);
  });

  it('a path that is refused is not asked about and not written, even if it becomes allowed in between', async () => {
    const parsed = coerceArgs(writeFileTool.schema, { path: '../outside.txt', content: 'x' });
    if (!parsed.ok) throw new Error(parsed.error);
    // The asking step itself refuses, with the result; the executor never calls `run` after that, so a folder
    // that becomes allowed a moment later cannot turn "nothing was asked" into "it was written".
    let thrown: unknown;
    await writeFileTool.approval?.(parsed.args, ctx).catch((err: unknown) => (thrown = err));
    expect(thrown).toBeInstanceOf(RefusedBeforeAsking);
    const out = (thrown as RefusedBeforeAsking).output;
    expect([out.ok, out.status, out.modelText]).toEqual([false, 'policy_refused', refusalText('outsideWorkspace')]);
    expect(existsSync(join(base, 'outside.txt'))).toBe(false);
    const folder = await (async () => {
      await mkdir(at('adir'));
      return call(writeFileTool, { path: 'adir', content: 'x' });
    })();
    expect(folder.modelText).toBe(refusalText('isDirectory'));
  });

  it('file names with dots, semicolons and other punctuation are ordinary names in every file tool (P-175, X-46)', async () => {
    for (const name of ['draft..md', 'Q;A.md', 'notes/v1..v2 (final).txt', 'a && b.txt', "it's.md"]) {
      const content = `content of ${name} with onset= and ../ in it\n`;
      expect((await call(writeFileTool, { path: name, content })).ok, name).toBe(true);
      const read = await call(readFileTool, { path: name });
      expect(read.modelText, name).toContain(`   1| content of ${name} with onset= and ../ in it`);
      const edited = await call(editFileTool, { path: name, edits: [{ old_string: 'content of', new_string: 'text of' }] });
      expect(edited.ok, name).toBe(true);
      expect(readFileSync(at(name), 'utf8')).toBe(`text of ${name} with onset= and ../ in it\n`);
    }
    expect((await call(listFilesTool, {})).modelText).toContain('draft..md');
    expect((await call(searchFilesTool, { pattern: 'onset=' })).modelText).toContain('Q;A.md:1:');
    expect((await call(deleteFileTool, { path: 'Q;A.md' })).ok).toBe(true);
    expect(existsSync(at('Q;A.md'))).toBe(false);
  });
});

describe('edit_file (P-190, P-195 to P-198)', () => {
  it('refuses a file that has not been read, then edits it once it has, and shows the changed lines', async () => {
    await writeFile(at('conf.json'), '{\n  "a": 1,\n  "b": 2\n}\n');
    const unread = await call(editFileTool, { path: 'conf.json', edits: [{ old_string: '"a": 1', new_string: '"a": 10' }] });
    expect([unread.ok, unread.modelText]).toEqual([false, refusalText('mustReadFirst')]);
    expect(readFileSync(at('conf.json'), 'utf8')).toContain('"a": 1,');

    await call(readFileTool, { path: 'conf.json' });
    const out = await call(editFileTool, { path: 'conf.json', edits: [{ old_string: '"a": 1', new_string: '"a": 10' }] });
    expect(out.ok).toBe(true);
    expect(out.modelText).toMatch(/^Edited conf\.json \(4 lines\):\n- replaced text, now line 2\n/);
    expect(out.modelText).toMatch(/ {3}2\| {3}"a": 10,/);
    expect(readFileSync(at('conf.json'), 'utf8')).toBe('{\n  "a": 10,\n  "b": 2\n}\n');
    expect(out.ui).toEqual({ kind: 'file', path: 'conf.json', change: 'modified', bytes: 24 });
    expect(out.meta?.written).toEqual([at('conf.json')]);
  });

  it('refuses, with "read it again", when the file changed on disk since the bot read it', async () => {
    await writeFile(at('a.md'), 'one\ntwo\n');
    await call(readFileTool, { path: 'a.md' });
    // Someone else (the user, another program) changes the file.
    await writeFile(at('a.md'), 'one\ntwo\nthree added by the user\n');
    const out = await call(editFileTool, { path: 'a.md', edits: [{ old_string: 'two', new_string: 'TWO' }] });
    expect([out.ok, out.modelText]).toEqual([false, refusalText('staleRead')]);
    expect(out.modelText).toMatch(/Read it again with read_file/);
    expect(readFileSync(at('a.md'), 'utf8')).toBe('one\ntwo\nthree added by the user\n');
    // After reading it again the same edit goes through.
    await call(readFileTool, { path: 'a.md' });
    expect((await call(editFileTool, { path: 'a.md', edits: [{ old_string: 'two', new_string: 'TWO' }] })).ok).toBe(true);
    expect(readFileSync(at('a.md'), 'utf8')).toBe('one\nTWO\nthree added by the user\n');
  });

  it("the bot's own write or edit does not make it read the file again, while a change by anyone else still does", async () => {
    await call(writeFileTool, { path: 'own.md', content: 'alpha\nbeta\n' });
    const first = await call(editFileTool, { path: 'own.md', edits: [{ old_string: 'alpha', new_string: 'ALPHA' }] });
    expect(first.ok).toBe(true);
    const second = await call(editFileTool, { path: 'own.md', edits: [{ old_string: 'beta', new_string: 'BETA' }] });
    expect(second.ok).toBe(true);
    await writeFile(at('own.md'), 'changed underneath\n');
    const third = await call(editFileTool, { path: 'own.md', edits: [{ old_string: 'BETA', new_string: 'x' }] });
    expect(third.modelText).toBe(refusalText('staleRead'));
  });

  it('applies a batch together or not at all, and passes the engine\'s error on whole', async () => {
    await writeFile(at('conf.json'), '{\n  "a": 10,\n  "b": 2\n}\n');
    await call(readFileTool, { path: 'conf.json' });
    const clash = await call(editFileTool, {
      path: 'conf.json',
      edits: [
        { old_string: '"b": 2', new_string: '"b": 20,' },
        { start_line: 3, end_line: 3, expected: '"b": 2', new_string: '  "b": 2' },
      ],
    });
    expect(clash.ok).toBe(false);
    expect(clash.modelText).toMatch(/^FAILED: Edit of conf\.json refused: edits 1 and 2 overlap/);
    expect(readFileSync(at('conf.json'), 'utf8')).toBe('{\n  "a": 10,\n  "b": 2\n}\n');

    // Edits sent as a JSON string are read as a list, as models sometimes send them.
    const batch = await call(editFileTool, {
      path: 'conf.json',
      edits: JSON.stringify([
        { old_string: '"b": 2', new_string: '"b": 20,' },
        { insert_after_line: 3, new_string: '  "c": 3' },
      ]),
    });
    expect(batch.ok).toBe(true);
    expect(readFileSync(at('conf.json'), 'utf8')).toBe('{\n  "a": 10,\n  "b": 20,\n  "c": 3\n}\n');
    expect(batch.modelText).toMatch(/- edit 1: replaced text, now line 3\n- edit 2: inserted after line 3, now line 4/);

    const missing = await call(editFileTool, { path: 'conf.json', edits: [{ old_string: '"zzz": 1', new_string: 'x' }] });
    expect(missing.modelText).toMatch(/^FAILED: Edit of conf\.json refused: old_string not found/);
    const lineMode = await call(editFileTool, { path: 'conf.json', edits: [{ start_line: 2, end_line: 2, new_string: 'x' }] });
    expect(lineMode.modelText).toMatch(/^FAILED: Edit of conf\.json refused: line mode needs expected/);
  });

  it('warns when an edit breaks a JSON file that parsed before, and only then', async () => {
    await writeFile(at('conf.json'), '{\n  "c": 3\n}\n');
    await call(readFileTool, { path: 'conf.json' });
    const broke = await call(editFileTool, { path: 'conf.json', edits: [{ old_string: '"c": 3', new_string: '"c": 3,' }] });
    expect(broke.ok).toBe(true);
    expect(broke.modelText).toMatch(/WARNING: the file no longer parses as JSON after this edit/);
    // It was already broken: a further edit says nothing about that.
    const still = await call(editFileTool, { path: 'conf.json', edits: [{ old_string: '"c": 3,', new_string: '"c": 4,' }] });
    expect(still.modelText).not.toMatch(/WARNING/);
  });

  it('a CRLF file with a BOM is byte-identical outside the edited line', async () => {
    const before = Buffer.from('﻿name = Shop\r\ncolour = blue\r\nsize = 3\r\n', 'utf8');
    await writeFile(at('shop.ini'), before);
    await call(readFileTool, { path: 'shop.ini' });
    const out = await call(editFileTool, { path: 'shop.ini', edits: [{ start_line: 2, end_line: 2, expected: 'colour = blue', new_string: 'colour = green\nshade = dark' }] });
    expect(out.ok).toBe(true);
    const after = readFileSync(at('shop.ini'));
    expect(after.toString('utf8')).toBe('﻿name = Shop\r\ncolour = green\r\nshade = dark\r\nsize = 3\r\n');
    const head = Buffer.byteLength('﻿name = Shop\r\n');
    expect(after.subarray(0, head).equals(before.subarray(0, head))).toBe(true);
    expect(after.subarray(after.length - 10).equals(before.subarray(before.length - 10))).toBe(true);
  });

  it('keeps the earlier version for undo, and says to use write_file for a file that does not exist', async () => {
    await writeFile(at('a.md'), 'one\n');
    await call(readFileTool, { path: 'a.md' });
    await call(editFileTool, { path: 'a.md', edits: [{ old_string: 'one', new_string: 'ONE' }] });
    const store = createRevisionStore(policy.stateDir, { workspaceRoot: root });
    expect(await store.undoTask('task-1')).toEqual({ restored: ['a.md'], removed: [], failed: [] });
    expect(readFileSync(at('a.md'), 'utf8')).toBe('one\n');

    const gone = await call(editFileTool, { path: 'none.txt', edits: [{ old_string: 'a', new_string: 'b' }] });
    expect(gone.modelText).toBe(`${refusalText('notFound')}\nTo create a new file use write_file.`);
  });

  it('describes the action for approval with every edit, and takes at most 50 edits', async () => {
    await writeFile(at('a.md'), 'one\n');
    await call(readFileTool, { path: 'a.md' });
    const edits = [{ old_string: 'one', new_string: 'ONE' }];
    const out = await call(editFileTool, { path: 'a.md', edits });
    expect(out.approval).toEqual({
      kind: 'tool-call',
      action: 'edit',
      ruleKey: 'tool:edit_file',
      summary: 'Change a.md (1 edit)',
      payload: { tool: 'edit_file', path: at('a.md'), edits },
      reason: expect.stringMatching(/change this file/),
      alwaysAllowOffered: true,
    });
    const many = coerceArgs(editFileTool.schema, { path: 'a.md', edits: Array.from({ length: 51 }, () => ({ insert_after_line: 0, new_string: 'x' })) });
    expect(many.ok).toBe(false);
    expect(coerceArgs(editFileTool.schema, { path: 'a.md', edits: Array.from({ length: 50 }, () => ({ insert_after_line: 0, new_string: 'x' })) }).ok).toBe(true);
  });
});

describe('delete_file (P-200, P-201, P-202 facts)', () => {
  it('moves the file to the trash outside the workspace and never destroys it', async () => {
    await writeFile(at('old.md'), 'still here somewhere');
    const out = await call(deleteFileTool, { path: 'old.md' });
    expect(out.ok).toBe(true);
    expect(out.modelText).toBe('Deleted old.md (moved to Recently deleted; the user can put it back).');
    expect(out.meta?.deleted).toEqual([at('old.md')]);
    expect(out.ui).toEqual({ kind: 'file', path: 'old.md', change: 'deleted', bytes: 20 });
    expect(existsSync(at('old.md'))).toBe(false);

    const trash = createTrash(policy.stateDir, { workspaceRoot: root });
    const [entry] = await trash.list();
    expect(entry).toMatchObject({ path: 'old.md', bytes: 20, taskId: 'task-1' });
    expect(readFileSync(join(policy.stateDir, 'trash', entry?.id ?? '', 'item'), 'utf8')).toBe('still here somewhere');
    expect((await trash.restore(entry?.id ?? '')).ok).toBe(true);
    expect(readFileSync(at('old.md'), 'utf8')).toBe('still here somewhere');
  });

  it('a delete is part of the task and is undone with it', async () => {
    await writeFile(at('old.md'), 'bring me back');
    await call(deleteFileTool, { path: 'old.md' });
    const store = createRevisionStore(policy.stateDir, { workspaceRoot: root });
    expect((await store.list({ taskId: 'task-1' })).map((c) => [c.path, c.change])).toEqual([['old.md', 'deleted']]);
    expect(await store.undoTask('task-1')).toEqual({ restored: ['old.md'], removed: [], failed: [] });
    expect(readFileSync(at('old.md'), 'utf8')).toBe('bring me back');
  });

  it.skipIf(NO_SYMLINKS)('deleting a folder that is a link removes the link only; the folder it points to is untouched', async () => {
    await mkdir(at('linked/real'), { recursive: true });
    await writeFile(at('linked/real/a.md'), 'kept');
    await symlink(at('linked/real'), at('linked/shortcut'), 'dir');
    const out = await call(deleteFileTool, { path: 'linked/shortcut' });
    expect(out.ok).toBe(true);
    expect(out.modelText).toBe('Removed the link linked/shortcut (moved to Recently deleted). What it points to was not touched.');
    expect(existsSync(at('linked/shortcut'))).toBe(false);
    expect(readFileSync(at('linked/real/a.md'), 'utf8')).toBe('kept');
    const [entry] = await createTrash(policy.stateDir).list();
    expect(lstatSync(join(policy.stateDir, 'trash', entry?.id ?? '', 'item')).isSymbolicLink()).toBe(true);
    expect(out.approval).toMatchObject({ payload: { kind: 'link', fileCount: 1, totalBytes: 0 }, summary: 'Delete the link linked/shortcut' });
  });

  it.skipIf(NO_SYMLINKS)('a link that points outside the workspace can be removed, and what it points to stays', async () => {
    await mkdir(join(base, 'elsewhere'));
    await writeFile(join(base, 'elsewhere', 'precious.txt'), 'precious');
    await symlink(join(base, 'elsewhere'), at('out'), 'dir');
    expect((await call(deleteFileTool, { path: 'out' })).ok).toBe(true);
    expect(readFileSync(join(base, 'elsewhere', 'precious.txt'), 'utf8')).toBe('precious');
    // Through a link, nothing outside can be deleted.
    await symlink(join(base, 'elsewhere'), at('out2'), 'dir');
    const through = await call(deleteFileTool, { path: 'out2/precious.txt' });
    expect([through.ok, through.modelText]).toEqual([false, refusalText('outsideWorkspace')]);
    expect(through.approval).toBeNull();
  });

  it('describes the delete with the facts the always-ask rules need', async () => {
    await mkdir(at('proj/src'), { recursive: true });
    await writeFile(at('proj/src/a.txt'), '12345');
    await writeFile(at('proj/b.txt'), '123');
    const parsed = coerceArgs(deleteFileTool.schema, { path: 'proj' });
    if (!parsed.ok) throw new Error(parsed.error);
    expect(await deleteFileTool.approval?.(parsed.args, ctx)).toEqual({
      kind: 'delete',
      action: 'delete',
      ruleKey: 'tool:delete_file',
      summary: 'Delete the folder proj (2 files)',
      payload: { tool: 'delete_file', path: at('proj'), kind: 'directory', fileCount: 2, totalBytes: 8 },
      reason: expect.stringMatching(/moved to Recently deleted/),
      alwaysAllowOffered: true,
      facts: { fileCount: 2, totalBytes: 8, isWorkspaceRoot: false, isTrash: false, trashFailed: false },
    });
    // The description is the same when asked again, so an approval of it still matches when the delete runs.
    expect(await deleteFileTool.approval?.(parsed.args, ctx)).toEqual(await deleteFileTool.approval?.(parsed.args, ctx));

    const whole = coerceArgs(deleteFileTool.schema, { path: '.' });
    if (!whole.ok) throw new Error(whole.error);
    expect((await deleteFileTool.approval?.(whole.args, ctx))?.facts).toMatchObject({ isWorkspaceRoot: true, fileCount: 2 });
  });

  it('counts past the 200-file line, and reports a trash that cannot take the item', async () => {
    await mkdir(at('bulk'));
    await Promise.all(Array.from({ length: 230 }, (_, i) => writeFile(at(`bulk/f${i}`), 'x')));
    const parsed = coerceArgs(deleteFileTool.schema, { path: 'bulk' });
    if (!parsed.ok) throw new Error(parsed.error);
    const many = await deleteFileTool.approval?.(parsed.args, ctx);
    expect(many?.facts?.fileCount).toBeGreaterThan(200);
    expect(many?.summary).toBe('Delete the folder bulk (201+ files)');

    // A state folder that cannot be made: a file sits where its parent should be.
    await writeFile(join(base, 'appdata', 'in-the-way'), 'a file, not a folder');
    const stuck = { ...ctx, policy: { ...policy, stateDir: join(base, 'appdata', 'in-the-way', 'w1') } } as ToolRunContext;
    const blocked = await deleteFileTool.approval?.(parsed.args, stuck);
    expect(blocked?.facts?.trashFailed).toBe(true);
    // And the delete itself then fails safe: nothing is removed.
    const out = await deleteFileTool.run(parsed.args, stuck);
    expect(out.ok).toBe(false);
    expect(out.modelText).toMatch(/^FAILED: bulk could not be moved to Recently deleted, so it was not deleted\./);
    expect(readdirSync(at('bulk'))).toHaveLength(230);
  });

  it('refuses a missing path and a protected one', async () => {
    expect((await call(deleteFileTool, { path: 'nope.txt' })).modelText).toBe(refusalText('notFound'));
    const state = await call(deleteFileTool, { path: join(policy.stateDir, 'trash') });
    expect([state.ok, state.modelText, state.approval]).toEqual([false, refusalText('protectedPath'), null]);
  });
});

describe('the file tools as a set', () => {
  const tools = [readFileTool, listFilesTool, searchFilesTool, writeFileTool, editFileTool, deleteFileTool];

  it('each has a name, a description, caps, and an approval exactly when it changes something', () => {
    expect(tools.map((tool) => tool.name)).toEqual(['read_file', 'list_files', 'search_files', 'write_file', 'edit_file', 'delete_file']);
    for (const tool of tools) {
      expect(tool.category).toBe('files');
      expect(tool.network).toBe('none');
      expect(tool.description.length).toBeGreaterThan(40);
      expect(tool.timeoutMs).toBeGreaterThan(1000);
      expect(tool.maxInputBytes).toBeGreaterThan(0);
      expect(tool.maxOutputBytes).toBeGreaterThan(0);
      expect(tool.available).toBeUndefined();
      expect(typeof tool.approval === 'function', tool.name).toBe(tool.effect === 'write');
      const parameters = toToolParameters(tool.schema);
      expect(parameters['type']).toBe('object');
    }
  });
});
