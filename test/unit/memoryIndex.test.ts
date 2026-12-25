import { describe, expect, it } from 'vitest';
import { createFtsIndex, FTS_SCHEMA_VERSION, migrateFtsIndex } from '../../src/agent-host/memory/ftsIndex';
import { createInvertedIndex, queryTerms, tokenize } from '../../src/agent-host/memory/invertedIndex';
import type { IndexedFile, MemoryIndex } from '../../src/agent-host/memory/invertedIndex';
import { hasFts5, openSqlite } from '../../src/agent-host/storage/sqlite';
import type { SqliteDb } from '../../src/agent-host/storage/sqlite';

const file = (scope: string, path: string, content: string, hash = `${content.length}:${content}`): IndexedFile => ({ scope, path, content, hash });

const version = (db: SqliteDb): number => Number(db.prepare('PRAGMA user_version').get()?.['user_version']);
const tables = (db: SqliteDb): string[] =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'memory_%' AND name NOT LIKE 'memory_lines_%' ORDER BY name")
    .all()
    .map((row) => String(row['name']));

// One suite, run against both indexes: whichever one a computer ends up with must answer the same way.
const kinds: [string, () => MemoryIndex][] = [
  ['inverted index (fallback)', () => createInvertedIndex()],
  ['FTS5 index (node:sqlite)', () => createFtsIndex(openSqlite(':memory:'))],
];

describe.each(kinds)('memory search: %s', (_name, make) => {
  const base = (): IndexedFile[] => [
    file('books', 'MEMORY.md', '# Memory\n\n- The owner prefers invoices as PDF.\n- The accountant is Dana at Northside Books.\n'),
    file('books', 'daily/2026-12-03.md', '# 2026-12-03\n- 09:10 Sent the October invoices to Dana.\n'),
    file('shared', 'USER.md', '# About the owner\n\nThe café opens at seven. Deliveries arrive on Tuesday.\n'),
    file('mail', 'MEMORY.md', '- The mail bot answers supplier invoices within a day.\n'),
  ];

  it('finds a line by a word in it, with its file and line number', () => {
    const index = make();
    index.sync(base());
    const hits = index.search('books', 'accountant', 5);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ scope: 'books', path: 'MEMORY.md', line: 4, snippet: '- The accountant is Dana at Northside Books.' });
    expect(hits[0]!.score).toBeGreaterThan(0);
  });

  it("searches the bot's own scope and the shared one only", () => {
    const index = make();
    index.sync(base());
    const invoices = index.search('books', 'invoices', 10);
    expect(invoices.map((hit) => hit.scope).sort()).toEqual(['books', 'books']);
    expect(invoices.some((hit) => hit.path === 'daily/2026-12-03.md')).toBe(true);
    // The mail bot's own notes are never returned to another bot.
    expect(index.search('books', 'supplier', 10)).toEqual([]);
    expect(index.search('mail', 'supplier', 10)).toHaveLength(1);
    // Shared notes are found from every scope.
    expect(index.search('books', 'deliveries', 10)[0]).toMatchObject({ scope: 'shared', path: 'USER.md' });
    expect(index.search('mail', 'deliveries', 10)[0]).toMatchObject({ scope: 'shared', path: 'USER.md' });
    expect(index.search('shared', 'accountant', 10)).toEqual([]);
  });

  it('matches whatever the case or accents, and the start of a word', () => {
    const index = make();
    index.sync(base());
    expect(index.search('books', 'DANA', 5).length).toBeGreaterThan(0);
    expect(index.search('books', 'cafe', 5)[0]).toMatchObject({ scope: 'shared' });
    expect(index.search('books', 'invoic', 5).length).toBeGreaterThan(0);
  });

  it('ranks a line holding more of the words first', () => {
    const index = make();
    index.sync(base());
    const hits = index.search('books', 'october invoices dana', 5);
    expect(hits[0]).toMatchObject({ path: 'daily/2026-12-03.md' });
    expect(hits.length).toBeGreaterThan(1);
    expect(hits[0]!.score).toBeGreaterThanOrEqual(hits[1]!.score);
  });

  it('honours the limit and answers an empty or wordless query with nothing', () => {
    const index = make();
    index.sync(base());
    expect(index.search('books', 'the', 1)).toHaveLength(1);
    expect(index.search('books', '', 5)).toEqual([]);
    expect(index.search('books', '!!! ---', 5)).toEqual([]);
    expect(index.search('books', 'dana', 0)).toEqual([]);
  });

  it('reads query text as words, never as search syntax', () => {
    const index = make();
    index.sync(base());
    for (const query of ['"dana', 'dana OR', 'NEAR(dana', 'body:dana', 'dana*', "dana'; DROP TABLE memory_lines; --", 'AND', '(']) {
      expect(() => index.search('books', query, 5)).not.toThrow();
    }
    expect(index.search('books', '"dana', 5).length).toBeGreaterThan(0);
    expect(index.search('books', 'accountant', 5)).toHaveLength(1);
  });

  it('follows the files it is given: changed content is found, old content and removed files are not', () => {
    const index = make();
    index.sync(base());
    const next = base().filter((f) => f.path !== 'daily/2026-12-03.md');
    next[0] = file('books', 'MEMORY.md', '# Memory\n\n- The owner prefers invoices on paper.\n- The bookkeeper is Lee.\n');
    index.sync(next);
    expect(index.search('books', 'bookkeeper', 5)).toHaveLength(1);
    expect(index.search('books', 'accountant', 5)).toEqual([]);
    expect(index.search('books', 'october', 5)).toEqual([]);
    // Unchanged files are still there.
    expect(index.search('books', 'deliveries', 5)).toHaveLength(1);
    index.sync([]);
    expect(index.search('books', 'bookkeeper', 5)).toEqual([]);
  });

  it('syncing the same files again changes nothing', () => {
    const index = make();
    index.sync(base());
    index.sync(base());
    expect(index.search('books', 'accountant', 5)).toHaveLength(1);
    expect(index.search('books', 'invoices', 10)).toHaveLength(2);
  });

  it('keeps a long line to a short snippet', () => {
    const index = make();
    index.sync([file('books', 'MEMORY.md', `- needle ${'x'.repeat(2000)}`)]);
    const [hit] = index.search('books', 'needle', 1);
    expect(hit!.snippet.length).toBeLessThanOrEqual(240);
    expect(hit!.snippet.endsWith('…')).toBe(true);
  });
});

describe('the words of a file and of a query', () => {
  it('are cut the same way', () => {
    expect(tokenize('Café-Müller: 3 crates, due_2026!')).toEqual(['cafe', 'muller', '3', 'crates', 'due', '2026']);
    expect(queryTerms('Dana dana  DANA books')).toEqual(['dana', 'books']);
    expect(queryTerms(Array.from({ length: 40 }, (_v, i) => `w${i}`).join(' '))).toHaveLength(12);
  });
});

describe('the FTS index has a schema version and a tested migration (X-17)', () => {
  it('has FTS5 in this build of SQLite', () => {
    // If this fails the store falls back to the inverted index; it is asserted so the fallback is not silently the only path tested.
    expect(hasFts5(openSqlite(':memory:'))).toBe(true);
  });

  it('builds the current layout in an empty database and stamps its version', () => {
    const db = openSqlite(':memory:');
    expect(version(db)).toBe(0);
    expect(migrateFtsIndex(db)).toBe(0);
    expect(version(db)).toBe(FTS_SCHEMA_VERSION);
    expect(tables(db)).toEqual(['memory_files', 'memory_lines']);
  });

  it('leaves a database that is already current alone, with its rows', () => {
    const db = openSqlite(':memory:');
    const index = createFtsIndex(db);
    index.sync([file('books', 'MEMORY.md', '- The accountant is Dana.')]);
    expect(migrateFtsIndex(db)).toBe(FTS_SCHEMA_VERSION);
    expect(createFtsIndex(db).search('books', 'accountant', 5)).toHaveLength(1);
  });

  it('migrates the unversioned whole-file layout: old tables go, and the next sync refills from the files', () => {
    const db = openSqlite(':memory:');
    // Version 0 as an early build would have left it: one row per whole file, no version stamp.
    db.exec('CREATE VIRTUAL TABLE memory_docs USING fts5(scope UNINDEXED, path UNINDEXED, body)');
    db.prepare('INSERT INTO memory_docs (scope, path, body) VALUES (?, ?, ?)').run('books', 'MEMORY.md', 'stale text about llamas');
    const index = createFtsIndex(db);
    expect(version(db)).toBe(FTS_SCHEMA_VERSION);
    expect(tables(db)).toEqual(['memory_files', 'memory_lines']);
    expect(index.search('books', 'llamas', 5)).toEqual([]);
    index.sync([file('books', 'MEMORY.md', '- The accountant is Dana.')]);
    expect(index.search('books', 'accountant', 5)).toHaveLength(1);
  });

  it('rebuilds rather than misreads a database stamped by a newer build', () => {
    const db = openSqlite(':memory:');
    createFtsIndex(db).sync([file('books', 'MEMORY.md', '- The accountant is Dana.')]);
    db.exec(`PRAGMA user_version = ${FTS_SCHEMA_VERSION + 7}`);
    const index = createFtsIndex(db);
    expect(version(db)).toBe(FTS_SCHEMA_VERSION);
    // The index is derived data: nothing is lost, it is filled again from the Markdown files.
    expect(index.search('books', 'accountant', 5)).toEqual([]);
    index.sync([file('books', 'MEMORY.md', '- The accountant is Dana.')]);
    expect(index.search('books', 'accountant', 5)).toHaveLength(1);
  });

  it('replaces only the lines of a file that are not as they were, and ends up like an index made anew', () => {
    const db = openSqlite(':memory:');
    const index = createFtsIndex(db);
    const ids = (): Map<string, unknown> => new Map(db.prepare('SELECT rowid AS id, line, body FROM memory_lines').all().map((row) => [`${row['line']} ${row['body']}`, row['id']]));
    index.sync([file('books', 'a.md', '- one\n- two\n- three\n'), file('mail', 'a.md', '- one\n')]);
    const before = ids();
    index.sync([file('books', 'a.md', '- one\n- zwei\n- three\n- four\n'), file('mail', 'a.md', '- one\n')]);
    const after = ids();
    expect([...after.keys()].sort()).toEqual(['1 - one', '1 - one', '2 - zwei', '3 - three', '4 - four'].filter((key, at, all) => all.indexOf(key) === at));
    expect(after.get('3 - three')).toBe(before.get('3 - three'));
    expect(index.search('books', 'two', 5)).toEqual([]);

    // Lines put in, taken out, changed, doubled and swapped.
    let seed = 7;
    const below = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
    let lines = Array.from({ length: 12 }, (_, i) => `- word${i}`);
    const everything = (from: SqliteDb): unknown[] => from.prepare('SELECT scope, path, line, body FROM memory_lines ORDER BY scope, path, line').all();
    for (let round = 0; round < 60; round += 1) {
      const at = below(lines.length + 1);
      const next = [...lines];
      next.splice(at, below(3), ...Array.from({ length: below(3) }, () => ['', `- word${below(20)}`][Math.min(1, below(5))] as string));
      lines = next;
      const files = [file('books', 'a.md', lines.join('\n')), file('mail', 'a.md', `- one\n${round % 2 === 0 ? '- more' : ''}`)];
      index.sync(files);
      const anew = openSqlite(':memory:');
      const other = createFtsIndex(anew);
      other.sync(files);
      expect(everything(db)).toEqual(everything(anew));
      const found = (one: MemoryIndex): unknown[] => one.search('books', 'word1 word7 more', 20).map(({ path, line, snippet }) => `${path} ${line} ${snippet}`).sort();
      expect(found(index)).toEqual(found(other));
      anew.close();
    }
  });
});
