/**
 * Builds the shop database as a SQLite file, fresh, wherever a test asks
 * for it (no database file is kept in the repository).
 *
 * `bigTable` adds a table of that many numbered rows, for the row-limit tests.
 */
import { rmSync } from 'node:fs';
import { SHOP_DATA, SHOP_SCHEMA } from './shopSql';

interface Db {
  exec(sql: string): void;
  close(): void;
}

export function buildShopDatabase(file: string, options: { bigTable?: number } = {}): void {
  const sqlite = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.('node:sqlite') as { DatabaseSync: new (file: string) => Db } | undefined;
  if (sqlite === undefined) throw new Error('This version of Node has no built-in SQLite.');
  rmSync(file, { force: true });
  const db = new sqlite.DatabaseSync(file);
  try {
    for (const statement of [...SHOP_SCHEMA, ...SHOP_DATA]) db.exec(statement);
    if (options.bigTable !== undefined) {
      db.exec('CREATE TABLE numbers (n INTEGER PRIMARY KEY, label TEXT)');
      db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ${Math.floor(options.bigTable)}) INSERT INTO numbers (n, label) SELECT n, 'row ' || n FROM seq`);
    }
  } finally {
    db.close();
  }
}
