import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFtsIndex } from '../../../src/agent-host/memory/ftsIndex';
import { openSqlite, SqliteUnavailableError } from '../../../src/agent-host/storage/sqlite';
import type { SqliteDb } from '../../../src/agent-host/storage/sqlite';
import { WAIT } from '../../fixtures/waits';
import { HOSTED_MODEL, LOCAL_MODEL, rig } from './rig';
import type { Rig, RigOptions } from './rig';

/** A place that is there and cannot be read right now. The tests may run with every right, so it is said here. */
const stuck = vi.hoisted(() => ({ at: '', how: '' }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof fsPromises>();
  const guard =
    (how: string, real: (...args: never[]) => Promise<unknown>) =>
    (...args: never[]): Promise<unknown> =>
      stuck.how === how && String(args[0]) === stuck.at ? Promise.reject(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })) : real(...args);
  return { ...fs, readdir: guard('readdir', fs.readdir as never), stat: guard('stat', fs.stat as never), readFile: guard('readFile', fs.readFile as never) };
});

// What the two index files keep of memory, and what it takes to make them anew.
const rigs: Rig[] = [];
const open = async (options: RigOptions = {}): Promise<Rig> => {
  const made = await rig(options);
  rigs.push(made);
  return made;
};
afterEach(async () => {
  vi.restoreAllMocks();
  stuck.how = '';
  for (const made of rigs.splice(0)) await made.end();
});

const notes = (n: number, from = 0): string => Array.from({ length: n }, (_, i) => `- Note number ${from + i}\n`).join('');
const vectorsAt = (r: Rig): string => join(r.dir, 'vectors.sqlite');
const rows = (r: Rig): Record<string, unknown>[] => {
  const db = openSqlite(vectorsAt(r));
  try {
    return db.prepare('SELECT scope, path, line, hash, vector FROM memory_vectors ORDER BY scope, path, line').all();
  } finally {
    db.close();
  }
};
/** Whether this is anywhere in the file or in what is still to be written into it. */
const holds = (file: string, what: string | Uint8Array): boolean => ['', '-wal'].some((end) => existsSync(`${file}${end}`) && readFileSync(`${file}${end}`).includes(Buffer.from(what as string)));
const real = Date.now.bind(Date);
const later = (ms: number): void => void vi.spyOn(Date, 'now').mockImplementation(() => real() + ms);

describe('a deleted line leaves the files, not only the index', () => {
  const SECRET = 'Unhappy about the invoice, the meeting and the dog: Zephyrine 4711';
  const ways: [string, (r: Rig) => Promise<unknown>][] = [
    ['deleted in the editor of the app', async (r) => r.store.write('books', 'MEMORY.md', notes(40), (await r.store.read('books', 'MEMORY.md'))?.hash)],
    ['deleted with all of that memory', (r) => r.store.reset('books')],
    ['deleted in another program', (r) => r.put('books', 'MEMORY.md', notes(40))],
  ];
  it.each(ways)('%s', async (name, erase) => {
    const r = await open({ files: { 'books/MEMORY.md': `${notes(40)}- ${SECRET}\n`, 'shared/MEMORY.md': notes(40, 100) }, model: HOSTED_MODEL });
    await r.store.search('books', 'zephyrine');
    const words = join(r.dir, 'index.sqlite');
    const row = rows(r).find(({ scope, line }) => scope === 'books' && line === 41)!;
    const traces = [String(row['hash']), row['vector'] as Uint8Array];
    for (const trace of traces) expect(holds(vectorsAt(r), trace)).toBe(true);
    expect(holds(words, 'Zephyrine')).toBe(true);

    await erase(r);
    await r.meaning.settled();
    // The app sees to the word index when it was the app that changed the file, and otherwise at the next search.
    if (name.includes('another')) await r.store.search('books', 'number');
    for (const trace of traces) expect(holds(vectorsAt(r), trace)).toBe(false);
    for (const word of ['Zephyrine', 'zephyrine']) expect(holds(words, word)).toBe(false);
    // The rest is still there.
    expect(await r.store.search('shared', 'number')).toHaveLength(8);
    expect(r.meaning.status()).toMatchObject({ trouble: null, ready: name.includes('all') ? 40 : 80 });
  });

  it('also when the app is closed right after a memory was deleted', async () => {
    const r = await open({ files: { 'books/MEMORY.md': notes(3), 'shared/MEMORY.md': notes(2, 100) }, model: HOSTED_MODEL });
    await r.store.reset('books');
    await r.meaning.stop();
    r.meaning.close();
    expect(rows(r).map((row) => row['scope'])).toEqual(['shared', 'shared']);
  });

  it('also when it was deleted before the index was opened, and the app is closed again', async () => {
    const r = await open({ files: { 'books/MEMORY.md': notes(3), 'shared/MEMORY.md': notes(2, 100) }, model: HOSTED_MODEL });
    await r.restart({ waits: { startMs: 60_000 } });
    await r.store.reset('books');
    await r.meaning.stop();
    r.meaning.close();
    expect(rows(r).map((row) => row['scope'])).toEqual(['shared', 'shared']);
  });

  /** An index file made before what is deleted was overwritten. `stamp`: the number of its layout; there was one before they had any. */
  const oldFile = async (stamp: number): Promise<{ r: Rig; file: string }> => {
    const r = await open({ files: { 'books/MEMORY.md': notes(3) } });
    const file = join(r.dir, 'index.sqlite');
    const old = openSqlite(file);
    old.exec('PRAGMA secure_delete = OFF');
    old.exec('CREATE TABLE memory_files (scope TEXT NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (scope, path))');
    old.exec("CREATE VIRTUAL TABLE memory_lines USING fts5(scope UNINDEXED, path UNINDEXED, line UNINDEXED, body, tokenize = 'unicode61 remove_diacritics 2')");
    // Enough of it to fill pages of its own, which are out of use afterwards.
    const put = old.prepare('INSERT INTO memory_lines (scope, path, line, body) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < 500; i += 1) put.run('books', 'MEMORY.md', i, `${SECRET} ${i}`);
    old.exec('DELETE FROM memory_lines');
    old.exec(`PRAGMA user_version = ${stamp}`);
    old.close();
    expect(holds(file, 'Zephyrine')).toBe(true);
    return { r, file };
  };
  it.each([0, 1])('what an index file of an earlier layout still held of deleted lines is gone once it is opened: %i', async (stamp) => {
    const { r, file } = await oldFile(stamp);
    expect(await r.store.search('books', 'number')).toHaveLength(3);
    for (const word of ['Zephyrine', 'zephyrine']) expect(holds(file, word)).toBe(false);
  });

  it('and if there was no room for that, it is done at the next start', async () => {
    const { file } = await oldFile(1);
    const db = openSqlite(file);
    const full = (sql: string): void => {
      if (sql === 'VACUUM') throw Object.assign(new Error('database or disk is full'), { errcode: 13 });
      db.exec(sql);
    };
    expect(() => createFtsIndex({ ...db, exec: full })).toThrow('full');
    db.close();
    expect(holds(file, 'Zephyrine')).toBe(true);
    const next = openSqlite(file);
    createFtsIndex(next);
    next.close();
    for (const word of ['Zephyrine', 'zephyrine']) expect(holds(file, word)).toBe(false);
  });
});

describe('the whole memory is not sent again after a short disturbance', () => {
  it('the memory folder was away for a moment, three times', async () => {
    const r = await open({ files: { 'books/MEMORY.md': notes(100) }, model: HOSTED_MODEL });
    for (let i = 0; i < 3; i += 1) {
      renameSync(join(r.dir, 'books'), join(r.dir, '..', 'away'));
      r.meaning.memoryChanged();
      await r.meaning.settled();
      expect(r.meaning.status().ready).toBe(0);
      renameSync(join(r.dir, '..', 'away'), join(r.dir, 'books'));
      r.meaning.memoryChanged();
      await r.meaning.settled();
      expect(r.meaning.status().ready).toBe(100);
    }
    expect(r.service.texts()).toHaveLength(100);
  });

  it('a file that stays away is taken out of the index in the end', async () => {
    const r = await open({ files: { 'books/MEMORY.md': notes(3), 'shared/MEMORY.md': notes(2, 100) }, model: HOSTED_MODEL });
    rmSync(join(r.dir, 'books', 'MEMORY.md'));
    r.meaning.memoryChanged();
    await r.meaning.settled();
    expect(rows(r)).toHaveLength(5);
    later(600_001);
    r.meaning.memoryChanged();
    await r.meaning.settled();
    expect(rows(r)).toHaveLength(2);
  });

  it.each([
    ['the memory folder', 'readdir', ''],
    ["a bot's daily notes", 'readdir', 'books/daily'],
    ['a file (its size)', 'stat', 'books/daily/2026-12-01.md'],
    ['a file (its text)', 'readFile', 'books/daily/2026-12-01.md'],
  ])('%s cannot be read for a while: %s fails', async (_name, how, at) => {
    const r = await open({ files: { 'books/MEMORY.md': notes(3), 'books/daily/2026-12-01.md': notes(4, 100) }, model: HOSTED_MODEL });
    stuck.at = at === '' ? r.dir : join(r.dir, at);
    stuck.how = how;
    // A new run, so that nothing is known from before.
    await r.restart();
    // However long it takes: it is there, and nothing says that it was deleted.
    later(3_600_000);
    r.meaning.memoryChanged();
    await r.meaning.settled();
    expect(rows(r)).toHaveLength(7);
    stuck.how = '';
    r.meaning.memoryChanged();
    await r.meaning.settled();
    expect(r.meaning.status()).toMatchObject({ lines: 7, ready: 7 });
    expect(r.service.texts()).toHaveLength(7);
  });

  it('another program holds the index file while the app starts: it is waited for, and nothing is sent', async () => {
    const r = await open({ files: { 'books/MEMORY.md': notes(100) }, model: HOSTED_MODEL });
    await r.meaning.stop();
    r.meaning.close();
    const other = openSqlite(vectorsAt(r));
    other.exec('PRAGMA locking_mode = EXCLUSIVE');
    other.exec('BEGIN EXCLUSIVE');
    await r.restart({ waits: { retryMs: [40] } });
    expect(r.meaning.status()).toMatchObject({ trouble: 'not-saved', saved: true });
    expect(await r.meaning.search('books', 'number 7')).toEqual(await r.store.search('books', 'number 7'));
    // Far longer than it takes to give up on a file that cannot be opened.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(r.service.texts()).toHaveLength(100);
    other.close();
    await vi.waitFor(() => expect(r.meaning.status()).toMatchObject({ trouble: null, ready: 100 }), WAIT);
    expect(r.service.texts()).toHaveLength(100);
  });

  it('another program holds the index file while the app uses it: what was paid for is kept until it can be saved', async () => {
    const r = await open({ files: { 'books/MEMORY.md': notes(100) }, model: HOSTED_MODEL, waits: { retryMs: [40] } });
    const other = openSqlite(vectorsAt(r));
    other.exec('BEGIN IMMEDIATE');
    await r.put('books', 'USER.md', '- One more\n');
    expect(r.meaning.status()).toMatchObject({ trouble: 'not-saved', lines: 101, ready: 100 });
    // Another line meanwhile is not sent either: there is no room for it yet.
    await r.put('shared', 'USER.md', '- And another\n');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(r.service.texts().slice(100)).toEqual(['One more']);
    // A search that works says nothing about saving.
    expect((await r.meaning.search('books', 'number 7')).length).toBeGreaterThan(0);
    expect(r.meaning.status().trouble).toBe('not-saved');
    other.close();
    await vi.waitFor(() => expect(r.meaning.status()).toMatchObject({ trouble: null, ready: 102 }), WAIT);
    expect(r.service.texts().slice(100).filter((text) => text !== 'number 7')).toEqual(['One more', 'And another']);
  });

  it('the disk is full: nothing is lost and nothing is sent twice', async () => {
    let db: SqliteDb | undefined;
    const r = await open({
      files: { 'books/MEMORY.md': notes(300) },
      model: HOSTED_MODEL,
      waits: { retryMs: [40] },
      openDb: (file) => {
        db = openSqlite(file);
        db.exec('PRAGMA max_page_count = 30');
        return db;
      },
    });
    const { ready, trouble } = r.meaning.status();
    expect(trouble).toBe('not-saved');
    expect(ready).toBeGreaterThan(0);
    const sent = r.service.texts().length;
    expect(sent).toBeLessThanOrEqual(ready + 32);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(r.service.texts()).toHaveLength(sent);
    db!.exec('PRAGMA max_page_count = 100000');
    await vi.waitFor(() => expect(r.meaning.status()).toMatchObject({ trouble: null, ready: 300, saved: true }), WAIT);
    expect(r.service.texts()).toHaveLength(300);
  });

  it.each([[LOCAL_MODEL, 50, null], [HOSTED_MODEL, 32, 'once-a-day']])('an index that is found damaged again and again is held in memory, and the page is told: %s', async (model, ready, trouble) => {
    const r = await open({
      files: { 'books/MEMORY.md': notes(50) },
      model,
      openDb: (file) => {
        const db = openSqlite(file);
        return {
          ...db,
          prepare: (sql) => {
            const statement = db.prepare(sql);
            return sql.startsWith('INSERT INTO memory_vectors ') ? { ...statement, run: () => { throw Object.assign(new Error('database disk image is malformed'), { errcode: 11 }); }, get: statement.get.bind(statement), all: statement.all.bind(statement) } : statement;
          },
        };
      },
    });
    // What had come back is not lost with the file. The rest would be a second time on that day for a service that may charge.
    expect(r.meaning.status()).toMatchObject({ ready, trouble, saved: false });
    expect(r.service.texts()).toHaveLength(ready);
  });
});

describe('an index that cannot be kept on the disk at all', () => {
  const blocked = async (model: string, over: RigOptions = {}): Promise<Rig> => {
    const r = await open({ files: { 'books/MEMORY.md': notes(50) }, model, start: false, waits: { retryMs: [10] }, ...over });
    // A folder where the file belongs.
    mkdirSync(vectorsAt(r));
    writeFileSync(join(vectorsAt(r), 'x'), '');
    r.meaning.start();
    await vi.waitFor(() => expect(r.meaning.status()).toMatchObject({ ready: 50, trouble: null, saved: false }), WAIT);
    return r;
  };

  it('is held in memory after a few tries. A hosted service gets the whole memory once a day at most', async () => {
    const r = await blocked(HOSTED_MODEL);
    expect(r.service.texts()).toHaveLength(50);
    for (let i = 0; i < 3; i += 1) {
      await r.restart();
      await vi.waitFor(() => expect(r.meaning.status()).toMatchObject({ trouble: 'once-a-day', ready: 0 }), WAIT);
      expect(await r.meaning.search('books', 'number 7')).toEqual(await r.store.search('books', 'number 7'));
    }
    expect(r.service.texts()).toHaveLength(50);
    // The next day begins while the app runs.
    let now = new Date(2026, 11, 25, 23, 59, 59, 800);
    await r.restart({ now: () => now });
    await vi.waitFor(() => expect(r.meaning.status().trouble).toBe('once-a-day'), WAIT);
    now = new Date(2026, 11, 26, 0, 0, 1);
    await vi.waitFor(() => expect(r.meaning.status()).toMatchObject({ ready: 50, trouble: null }), { timeout: 4000 });
    expect(r.service.texts()).toHaveLength(100);
    // What is new on that day is sent as usual.
    await r.put('books', 'USER.md', '- One more\n');
    expect(r.service.texts()).toHaveLength(101);
  });

  it.each([['there is no room for it', 13], ['opening it fails for lack of room', 10]])('while the disk is full nothing is sent, however often the app starts: %s', async (_what, errcode) => {
    let full = true;
    const openDb = (file: string): SqliteDb => {
      if (full) throw new SqliteUnavailableError('The database could not be opened.', { cause: Object.assign(new Error('no room'), { errcode }) });
      return openSqlite(file);
    };
    const r = await open({ files: { 'books/MEMORY.md': notes(50) }, model: HOSTED_MODEL, openDb, waits: { retryMs: [10] } });
    for (let start = 0; start < 3; start += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(r.meaning.status()).toMatchObject({ trouble: 'not-saved', ready: 0 });
      // What was used cannot be written down either.
      r.used.length = 0;
      await r.restart();
    }
    expect(r.service.texts()).toEqual([]);
    full = false;
    await vi.waitFor(() => expect(r.meaning.status()).toMatchObject({ trouble: null, ready: 50, saved: true }), WAIT);
    expect(r.service.texts()).toHaveLength(50);
  });

  it('a model on this PC does it again at every start', async () => {
    const r = await blocked(LOCAL_MODEL);
    await r.restart();
    await vi.waitFor(() => expect(r.meaning.status()).toMatchObject({ ready: 50, trouble: null, saved: false }), WAIT);
    expect(r.service.texts()).toHaveLength(100);
  });

  it('without SQLite there is nothing to wait for', async () => {
    const r = await open({
      files: { 'books/MEMORY.md': notes(5) },
      model: HOSTED_MODEL,
      openDb: () => {
        throw new SqliteUnavailableError('This version of Node has no built-in SQLite.');
      },
    });
    expect(r.meaning.status()).toMatchObject({ ready: 5, trouble: null, saved: false });
  });
});
