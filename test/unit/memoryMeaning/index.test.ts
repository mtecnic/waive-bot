import { describe, expect, it, vi } from 'vitest';
import { inOrderOfWorth, MAX_LINE_CHARS, meaningLines } from '../../../src/agent-host/memory/meaningLines';
import { mergeByRank } from '../../../src/agent-host/memory/mergeByRank';
import { createSqliteVectors, createVectorsInMemory } from '../../../src/agent-host/memory/vectorIndex';
import type { VectorIndex } from '../../../src/agent-host/memory/vectorIndex';
import { openSqlite } from '../../../src/agent-host/storage/sqlite';
import type { MemorySearchHit } from '../../../src/shared/memory';

const unit = (...values: number[]): Float32Array => {
  const length = Math.hypot(...values);
  return Float32Array.from(values, (value) => value / length);
};
const always = (): boolean => true;

const kinds: [string, () => VectorIndex][] = [
  ['in memory', () => createVectorsInMemory()],
  ['in SQLite', () => createSqliteVectors(openSqlite(':memory:'), 'model-1')],
];

describe.each(kinds)('the index of vectors: %s', (_name, make) => {
  const filled = (): VectorIndex => {
    const index = make();
    index.update('books', 'MEMORY.md', [], [
      { line: 1, hash: 'a', vector: unit(1, 0, 0) },
      { line: 2, hash: 'b', vector: unit(1, 1, 0) },
    ]);
    index.update('shared', 'USER.md', [], [{ line: 1, hash: 'c', vector: unit(0, 0, 1) }]);
    index.update('mail', 'MEMORY.md', [], [{ line: 1, hash: 'd', vector: unit(1, 0, 0) }]);
    return index;
  };

  it('gives the nearest lines of the scopes it is asked about, nearest first, and compares no others', async () => {
    const index = filled();
    const { near, compared } = await index.scan({ scopes: ['books', 'shared'], vector: unit(1, 0.1, 0), count: 5, minScore: 0.2, current: always });
    expect(near.map((hit) => `${hit.scope}:${hit.line}`)).toEqual(['books:1', 'books:2']);
    expect(near[0]?.score).toBeCloseTo(0.995, 2);
    // Three lines are in these two scopes. The fourth, the closest of all, was not even read.
    expect(compared).toBe(3);
    expect((await index.scan({ scopes: ['books'], vector: unit(1, 0, 0), count: 1, minScore: 0, current: always })).near).toHaveLength(1);
  });

  it('leaves out a line that reads differently by now, and takes the next one', async () => {
    const { near } = await filled().scan({ scopes: ['books'], vector: unit(1, 0, 0), count: 1, minScore: 0, current: (_scope, _path, line) => line !== 1 });
    expect(near.map((hit) => hit.line)).toEqual([2]);
  });

  it('lets something else have a turn after every 256 lines it compared', async () => {
    const index = make();
    index.update('books', 'MEMORY.md', [], Array.from({ length: 2000 }, (_, i) => ({ line: i + 1, hash: String(i), vector: unit(1, i, 0) })));
    const turns = vi.spyOn(globalThis, 'setImmediate');
    try {
      const { compared } = await index.scan({ scopes: ['books'], vector: unit(1, 0, 0), count: 1, minScore: 0, current: always });
      expect(compared).toBe(2000);
      expect(turns.mock.calls.length).toBeGreaterThanOrEqual(7);
    } finally {
      turns.mockRestore();
    }
  });

  it('knows texts by their fingerprint, as long as a line has them', () => {
    const index = filled();
    expect(index.vectorOf('b')).toEqual(unit(1, 1, 0));
    index.update('books', 'MEMORY.md', [], [{ line: 7, hash: 'b', vector: unit(1, 1, 0) }]);
    index.update('books', 'MEMORY.md', [2], []);
    expect(index.vectorOf('b')).toBeDefined();
    index.update('books', 'MEMORY.md', [], [{ line: 7, hash: 'e', vector: unit(1, 2, 0) }]);
    expect(index.vectorOf('b')).toBeUndefined();
    expect(index.linesOf('books', 'MEMORY.md')).toEqual(new Map([[1, 'a'], [7, 'e']]));
  });

  it('drops a file, and everything', async () => {
    const index = filled();
    expect(index.dim()).toBe(3);
    index.dropFile('books', 'MEMORY.md');
    expect(index.files().map((file) => file.scope).sort()).toEqual(['mail', 'shared']);
    expect(index.clearedOn()).toBeUndefined();
    index.clear('2026-12-24');
    index.clear('2026-12-25');
    expect(index.clearedOn()).toBe('2026-12-25');
    expect(index.dim()).toBeUndefined();
    expect(index.files()).toEqual([]);
    expect((await index.scan({ scopes: ['shared'], vector: unit(0, 0, 1), count: 5, minScore: -1, current: always })).compared).toBe(0);
  });
});

describe('the index in SQLite', () => {
  const stay = (db: ReturnType<typeof openSqlite>): typeof db => ({ ...db, exec: (sql) => db.exec(sql), prepare: (sql) => db.prepare(sql), transaction: (work) => db.transaction(work), close: () => undefined });

  it('keeps the rows for the same model and drops them for another, or for another layout', () => {
    const db = stay(openSqlite(':memory:'));
    const put = (index: VectorIndex): void => index.update('books', 'MEMORY.md', [], [{ line: 1, hash: 'a', vector: unit(1, 0) }]);
    put(createSqliteVectors(db, 'model-1'));
    expect(createSqliteVectors(db, 'model-1').vectorOf('a')).toEqual(unit(1, 0));
    expect(createSqliteVectors(db, 'model-2').vectorOf('a')).toBeUndefined();
    put(createSqliteVectors(db, 'model-2'));
    db.exec('PRAGMA user_version = 99');
    expect(createSqliteVectors(db, 'model-2').vectorOf('a')).toBeUndefined();
  });

  it('holds no text of the memory', () => {
    const db = stay(openSqlite(':memory:'));
    createSqliteVectors(db, 'model-1').update('books', 'MEMORY.md', [], [{ line: 1, hash: 'a', vector: unit(1, 0) }]);
    expect(Object.keys(db.prepare('SELECT * FROM memory_vectors').get() ?? {}).sort()).toEqual(['dim', 'hash', 'line', 'model', 'path', 'scope', 'vector']);
  });
});

describe('one list out of two', () => {
  const hit = (line: number, scope = 'books'): MemorySearchHit => ({ scope, path: 'MEMORY.md', line, snippet: `line ${line}`, score: line });
  const lines = (hits: MemorySearchHit[]): number[] => hits.map((h) => h.line ?? 0);

  it('puts a line that both found before one that either found first, each line once', () => {
    expect(lines(mergeByRank([[hit(1), hit(2), hit(3)], [hit(4), hit(3), hit(5)]], 10))).toEqual([3, 1, 4, 2, 5]);
  });

  it('goes by the place in the list and not by the score', () => {
    const loud = { ...hit(9), score: 1_000_000 };
    expect(lines(mergeByRank([[hit(1)], [hit(2), loud]], 10))).toEqual([1, 2, 9]);
  });

  it('gives a tie to the words, tells the same line of two memories apart, and keeps to the limit', () => {
    expect(mergeByRank([[hit(1)], [hit(1, 'shared')]], 10).map((h) => h.scope)).toEqual(['books', 'shared']);
    expect(mergeByRank([[hit(1), hit(2)], [hit(3), hit(4)]], 3)).toHaveLength(3);
    expect(mergeByRank([[], []], 3)).toEqual([]);
  });
});

describe('the lines as they are sent', () => {
  it('puts the heading in front, leaves the bullet out, and counts lines as the word search does', () => {
    const got = meaningLines('# Memory\n\n## Mrs. Keller ##\n- prefers mornings\n* and tea\n\n---\nPlain text\n');
    expect(got.map(({ line, text }) => [line, text])).toEqual([
      [1, 'Memory'],
      [3, 'Mrs. Keller'],
      [4, 'Mrs. Keller: prefers mornings'],
      [5, 'Mrs. Keller: and tea'],
      [8, 'Mrs. Keller: Plain text'],
    ]);
    expect(got[2]?.shown).toBe('- prefers mornings');
  });

  it('has another fingerprint under another heading', () => {
    const one = meaningLines('## A\n- x1\n')[1];
    const two = meaningLines('## B\n- x1\n')[1];
    expect(one?.hash).not.toBe(two?.hash);
  });

  it('sends the beginning of a line without end, never half a character', () => {
    const text = meaningLines(`${'x'.repeat(MAX_LINE_CHARS - 1)}\u{1F600}${'y'.repeat(50)}`)[0]?.text ?? '';
    expect(text).toHaveLength(MAX_LINE_CHARS - 1);
  });

  it('takes the lasting notes of every memory first, then the days, newest first', () => {
    const file = (scope: string, path: string): { scope: string; path: string; content: string; hash: string } => ({ scope, path, content: '', hash: '' });
    const files = [file('a', 'daily/2026-01-01.md'), file('b', 'daily/2026-03-01.md'), file('b', 'USER.md'), file('a', 'MEMORY.md')];
    expect(inOrderOfWorth(files).map((f) => `${f.scope}/${f.path}`)).toEqual(['a/MEMORY.md', 'b/USER.md', 'b/daily/2026-03-01.md', 'a/daily/2026-01-01.md']);
  });
});
