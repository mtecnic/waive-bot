import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SPILL_MARKER_PREFIX, createSpillStore, parseSpillMarker, shouldSpill, spillMarker } from '../../src/agent-host/context/spillStore';
import type { SpillStore } from '../../src/agent-host/contracts';
import { STANDARD_PROFILE } from '../../src/agent-host/profile';

const LIMITS = STANDARD_PROFILE.results;
let root: string;
let store: SpillStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'waivebot-spill-'));
  store = createSpillStore(join(root, 'scratch'), LIMITS);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const numbered = (count: number, width = 60): string => Array.from({ length: count }, (_, i) => `line ${i + 1} ${'x'.repeat(width)}`).join('\n');

describe('spilling (P-205, P-207)', () => {
  it('saves the whole output under scratch/<botId>/<sessionId>/ and reports its size', async () => {
    const text = numbered(2000);
    const ref = await store.spill({ botId: 'bot-a', sessionId: 'session-1' }, 'run_command', text);
    expect(ref.path.startsWith(join(root, 'scratch', 'bot-a', 'session-1'))).toBe(true);
    expect(await readFile(ref.path, 'utf8')).toBe(text);
    expect(ref.lines).toBe(2000);
    expect(ref.bytes).toBe(Buffer.byteLength(text));
    if (process.platform !== 'win32') expect((await stat(ref.path)).mode & 0o777).toBe(0o600);
  });

  it('holds everything that was captured, not the preview: capture, spill, then preview', async () => {
    // Far over every preview limit, up to the hard cap on capture.
    const text = `${numbered(12_000, 70)}\nTHE LAST LINE`;
    expect(text.length).toBeGreaterThan(LIMITS.spillAtChars * 10);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(LIMITS.hardCapBytes);
    const ref = await store.spill({ botId: 'bot-a', sessionId: 'session-1' }, 'run_command', text);
    const preview = store.preview(text, ref);
    const saved = await readFile(ref.path, 'utf8');
    expect(saved).toBe(text);
    expect(saved.length).toBeGreaterThan(preview.length * 50);
    // The part the preview leaves out is exactly what the file is for.
    expect(preview).not.toContain('line 6000 ');
    expect(saved).toContain('line 6000 ');
  });

  it('previews whole lines from head and tail, with the omitted line range and the file named', async () => {
    const text = numbered(1000);
    const ref = await store.spill({ botId: 'bot-a', sessionId: 'session-1' }, 'run_command', text);
    const preview = store.preview(text, ref);
    const lines = preview.split('\n');
    const markerAt = lines.findIndex((line) => line.startsWith(SPILL_MARKER_PREFIX));
    expect(markerAt).toBeGreaterThan(0);
    const source = text.split('\n');
    // Every line shown is a whole line of the output.
    expect(lines.slice(0, markerAt)).toEqual(source.slice(0, markerAt));
    const tailCount = lines.length - markerAt - 1;
    expect(tailCount).toBeGreaterThan(0);
    expect(lines.slice(markerAt + 1)).toEqual(source.slice(-tailCount));
    expect(lines.slice(0, markerAt).join('\n').length).toBeLessThanOrEqual(LIMITS.head);
    expect(lines.slice(markerAt + 1).join('\n').length).toBeLessThanOrEqual(LIMITS.tail);

    const marker = parseSpillMarker(preview);
    expect(marker).toEqual({ fromLine: markerAt + 1, toLine: 1000 - tailCount, lines: 1000, bytes: ref.bytes, path: ref.path });
    expect(lines[markerAt]).toBe(spillMarker(ref, markerAt + 1, 1000 - tailCount));
  });

  it('keeps the marker wording stable', () => {
    const ref = { path: '/data/scratch/s1/spill-0000000000001-0001-run-command.txt', lines: 900, bytes: 51234 };
    expect(spillMarker(ref, 21, 880)).toBe(
      "[Output shortened: lines 21-880 of 900 are not shown. The full output (51234 bytes) is saved: read_file '/data/scratch/s1/spill-0000000000001-0001-run-command.txt' with start_line and end_line.]",
    );
    expect(parseSpillMarker('no marker here')).toBeNull();
  });

  it('returns a short text unchanged and clips one enormous line instead of cutting it mid-way without saying so', async () => {
    const short = 'a\nb\nc\n';
    expect(store.preview(short, { path: '/x', lines: 3, bytes: 6 })).toBe(short);
    const one = 'J'.repeat(200_000);
    const ref = await store.spill({ botId: 'bot-a', sessionId: 'session-1' }, 'web_fetch', one);
    const preview = store.preview(one, ref);
    expect(preview.length).toBeLessThan(LIMITS.lineClip + 400);
    expect(preview).toContain(`[... ${200_000 - LIMITS.lineClip} more characters on this line]`);
    expect(preview).toContain(`read_file '${ref.path}'`);
  });

  it('refuses a session id that could leave the scratch folder', async () => {
    for (const id of ['../x', 'a/b', '', '..', 'a\\b']) await expect(store.spill({ botId: 'bot-a', sessionId: id }, 'x', 'text')).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);
  });

  it('refuses a bot id that could leave the scratch folder, and a session named like the private home or temp folder', async () => {
    for (const botId of ['../x', 'a/b', '', '..', 'A']) await expect(store.spill({ botId, sessionId: 's1' }, 'x', 'text')).rejects.toThrow();
    for (const sessionId of ['home', 'tmp']) await expect(store.spill({ botId: 'bot-a', sessionId }, 'x', 'text')).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);
  });

  it('keeps each bot\u2019s output in its own folder, even for the same conversation', async () => {
    const a = await store.spill({ botId: 'bot-a', sessionId: 'session-1' }, 'x', 'from a');
    const b = await store.spill({ botId: 'bot-b', sessionId: 'session-1' }, 'x', 'from b');
    expect(a.path.startsWith(join(root, 'scratch', 'bot-a') + sep)).toBe(true);
    expect(b.path.startsWith(join(root, 'scratch', 'bot-b') + sep)).toBe(true);
  });

  it('saves runaway reasoning for the user to inspect, away from the workspace (P-087)', async () => {
    const ref = await store.spill({ botId: 'bot-a', sessionId: 'session-1' }, 'thinking', 'thinking about thinking '.repeat(5000));
    expect(ref.path).toMatch(/spill-\d{13}-\d{4}-thinking\.txt$/);
    expect(store.isSpillPath(ref.path)).toBe(true);
  });
});

describe('what is never spilled (P-206, P-208)', () => {
  const huge = 'z'.repeat(LIMITS.spillAtChars + 1);

  it('spills output over the limit and nothing at or under it', () => {
    expect(shouldSpill({ text: huge }, store, LIMITS)).toBe(true);
    expect(shouldSpill({ text: 'z'.repeat(LIMITS.spillAtChars) }, store, LIMITS)).toBe(false);
  });

  it('never spills the read of a spill file again', async () => {
    const ref = await store.spill({ botId: 'bot-a', sessionId: 'session-1' }, 'run_command', huge);
    expect(store.isSpillPath(ref.path)).toBe(true);
    expect(shouldSpill({ text: huge, readPath: ref.path }, store, LIMITS)).toBe(false);
    // Reading it back any number of times leaves the one file.
    expect(await readdir(join(root, 'scratch', 'bot-a', 'session-1'))).toHaveLength(1);
  });

  it('recognises only its own files directly inside a session folder of its own root', async () => {
    const ref = await store.spill({ botId: 'bot-a', sessionId: 'session-1' }, 'run_command', huge);
    const dir = join(root, 'scratch', 'bot-a', 'session-1');
    await writeFile(join(dir, 'notes.txt'), 'x');
    expect(store.isSpillPath(join(dir, 'notes.txt'))).toBe(false);
    expect(store.isSpillPath(join(root, 'elsewhere', 'bot-a', 'session-1', ref.path.split(/[\\/]/).pop() ?? ''))).toBe(false);
    expect(store.isSpillPath(join(dir, 'deeper', ref.path.split(/[\\/]/).pop() ?? ''))).toBe(false);
    expect(store.isSpillPath(join(dir, '..', 'session-1', ref.path.split(/[\\/]/).pop() ?? ''))).toBe(true);
  });

  it('never spills content that already has a durable copy, or a result marked to arrive whole', () => {
    expect(shouldSpill({ text: huge, durable: true, readPath: '/docs/waivebot/assistant/big.csv' }, store, LIMITS)).toBe(false);
    expect(shouldSpill({ text: huge, spillExempt: true }, store, LIMITS)).toBe(false);
  });
});

describe('the cap per conversation (P-211)', () => {
  it('keeps at most 40 spill files, removing the oldest', async () => {
    const small = createSpillStore(join(root, 'scratch'), LIMITS);
    const paths: string[] = [];
    for (let i = 0; i < LIMITS.maxSpills + 5; i += 1) paths.push((await small.spill({ botId: 'bot-a', sessionId: 'session-1' }, `out ${i}`, `content ${i}`)).path);
    const left = await readdir(join(root, 'scratch', 'bot-a', 'session-1'));
    expect(LIMITS.maxSpills).toBe(40);
    expect(left).toHaveLength(40);
    for (const gone of paths.slice(0, 5)) expect(left).not.toContain(gone.split(/[\\/]/).pop());
    expect(await readFile(paths[paths.length - 1] ?? '', 'utf8')).toBe(`content ${LIMITS.maxSpills + 4}`);
  });

  it('counts each conversation on its own and leaves other files alone', async () => {
    const tiny = createSpillStore(join(root, 'scratch'), { ...LIMITS, maxSpills: 2 });
    await tiny.spill({ botId: 'bot-a', sessionId: 'session-a' }, 'x', '1');
    await writeFile(join(root, 'scratch', 'bot-a', 'session-a', 'my-notes.md'), 'keep me');
    await tiny.spill({ botId: 'bot-a', sessionId: 'session-b' }, 'x', '1');
    await tiny.spill({ botId: 'bot-a', sessionId: 'session-a' }, 'x', '2');
    await tiny.spill({ botId: 'bot-a', sessionId: 'session-a' }, 'x', '3');
    await tiny.prune({ botId: 'bot-a', sessionId: 'session-a' });
    await tiny.prune({ botId: 'bot-a', sessionId: 'never-used' });
    const a = await readdir(join(root, 'scratch', 'bot-a', 'session-a'));
    expect(a.filter((name) => name.startsWith('spill-'))).toHaveLength(2);
    expect(a).toContain('my-notes.md');
    expect(await readdir(join(root, 'scratch', 'bot-a', 'session-b'))).toHaveLength(1);
  });
});
