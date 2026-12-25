import type { MemorySearchHit } from '../../shared/memory';
import { emptyWal } from '../storage/sqlite';
import type { SqliteDb } from '../storage/sqlite';
import { fileKey, indexableLines, queryTerms, snippetOf } from './invertedIndex';
import type { MemoryIndex } from './invertedIndex';

/**
 * Version of the index's tables. The index holds nothing that is not in the
 * Markdown files, so moving from any other version (an empty file, an older
 * layout, a file written by a newer build) is the same step: drop what is
 * there and build this layout, and the next `sync` fills it again. A new
 * layout raises this number; nothing else is needed.
 *
 * Version 2 has the same tables as 1. A file of version 1 can still hold words
 * of lines that were deleted, in its free pages; it is made anew once.
 */
export const FTS_SCHEMA_VERSION = 2;

function userVersion(db: SqliteDb): number {
  const row = db.prepare('PRAGMA user_version').get();
  const value = row?.['user_version'];
  return typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : 0;
}

/** Brings the database to the current layout. Returns the version it was found at. */
export function migrateFtsIndex(db: SqliteDb): number {
  // For this connection, so each time: what is deleted is overwritten, not only unlinked (as in mail/store.ts).
  db.exec('PRAGMA secure_delete = ON');
  const found = userVersion(db);
  if (found === FTS_SCHEMA_VERSION) return found;
  const isNew = db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get() === undefined;
  const stamp = (): void => db.exec(`PRAGMA user_version = ${FTS_SCHEMA_VERSION}`);
  db.transaction(() => {
    db.exec('DROP TABLE IF EXISTS memory_lines');
    db.exec('DROP TABLE IF EXISTS memory_files');
    // The layout of a build before versions were stamped (one row per whole file).
    db.exec('DROP TABLE IF EXISTS memory_docs');
    db.exec('CREATE TABLE memory_files (scope TEXT NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (scope, path))');
    db.exec(
      "CREATE VIRTUAL TABLE memory_lines USING fts5(scope UNINDEXED, path UNINDEXED, line UNINDEXED, body, tokenize = 'unicode61 remove_diacritics 2')",
    );
    try {
      // The index keeps the words of deleted rows until its parts are merged; with this it overwrites them at once.
      db.exec("INSERT INTO memory_lines (memory_lines, rank) VALUES ('secure-delete', 1)");
    } catch {
      // An SQLite from before that option.
    }
    if (isNew) stamp();
  });
  if (!isNew) {
    // Whatever an earlier layout left in pages that are not in use. Stamped only when that worked: if there is no
    // room for it now, the next start does all of this again, and until then the store searches without this file.
    db.exec('VACUUM');
    stamp();
    emptyWal(db);
  }
  return found;
}

/**
 * FTS5 index in memory/index.sqlite, one row per line of each file. The file
 * can be deleted at any time; it is rebuilt from the Markdown files.
 * Throws when this SQLite has no FTS5; the store then uses the inverted index.
 */
export function createFtsIndex(db: SqliteDb): MemoryIndex {
  migrateFtsIndex(db);
  const allFiles = db.prepare('SELECT scope, path, hash FROM memory_files');
  const dropLines = db.prepare('DELETE FROM memory_lines WHERE scope = ? AND path = ?');
  const linesOf = db.prepare('SELECT rowid AS id, line, body FROM memory_lines WHERE scope = ? AND path = ?');
  const dropLine = db.prepare('DELETE FROM memory_lines WHERE rowid = ?');
  const dropFile = db.prepare('DELETE FROM memory_files WHERE scope = ? AND path = ?');
  const putFile = db.prepare('INSERT INTO memory_files (scope, path, hash) VALUES (?, ?, ?)');
  const putLine = db.prepare('INSERT INTO memory_lines (scope, path, line, body) VALUES (?, ?, ?, ?)');
  const find = db.prepare(
    "SELECT scope, path, line, body, bm25(memory_lines) AS rank FROM memory_lines WHERE memory_lines MATCH ? AND (scope = ? OR scope = 'shared') ORDER BY rank, path, line LIMIT ?",
  );

  return {
    sync(files) {
      const known = new Map<string, { scope: string; path: string; hash: string }>();
      for (const row of allFiles.all()) {
        const scope = String(row['scope']);
        const path = String(row['path']);
        known.set(fileKey(scope, path), { scope, path, hash: String(row['hash']) });
      }
      const changed = files.filter((file) => known.get(fileKey(file.scope, file.path))?.hash !== file.hash);
      const keep = new Set(files.map((file) => fileKey(file.scope, file.path)));
      const gone = [...known.entries()].filter(([key]) => !keep.has(key)).map(([, file]) => file);
      if (changed.length === 0 && gone.length === 0) return;
      const deletes = gone.length > 0 || changed.some((file) => known.has(fileKey(file.scope, file.path)));
      db.transaction(() => {
        for (const file of gone) dropLines.run(file.scope, file.path);
        for (const file of [...gone, ...changed]) dropFile.run(file.scope, file.path);
        for (const file of changed) {
          putFile.run(file.scope, file.path, file.hash);
          // Overwriting what is deleted takes time, so in a long file only the lines that are not as they were go.
          const now = new Map(indexableLines(file.content).map(({ line, text }) => [line, text]));
          for (const row of known.has(fileKey(file.scope, file.path)) ? linesOf.all(file.scope, file.path) : []) {
            if (now.get(Number(row['line'])) === row['body']) now.delete(Number(row['line']));
            else dropLine.run(row['id'] as number);
          }
          for (const [line, text] of now) putLine.run(file.scope, file.path, line, text);
        }
      });
      if (deletes) emptyWal(db);
    },

    search(scope, query, limit) {
      const terms = queryTerms(query);
      if (terms.length === 0 || limit <= 0) return [];
      // Each word is quoted, so nothing the caller typed is read as FTS syntax; the star makes it match word starts.
      const match = terms.map((term) => `"${term.replace(/"/g, '')}"*`).join(' OR ');
      const hits: MemorySearchHit[] = [];
      for (const row of find.all(match, scope, Math.floor(limit))) {
        const line = Number(row['line']);
        const rowScope = String(row['scope']);
        hits.push({
          scope: rowScope,
          path: String(row['path']),
          snippet: snippetOf(String(row['body'])),
          // bm25 is smaller for better matches; the contract's score is larger for better ones.
          score: -Number(row['rank']),
          ...(Number.isFinite(line) ? { line } : {}),
        });
      }
      return hits;
    },
  };
}
