import { emptyWal } from '../storage/sqlite';
import type { SqliteDb } from '../storage/sqlite';

/**
 * The vectors of memory lines, one row per line, in a file of its own (memory/vectors.sqlite), or in this process
 * where there is no SQLite. It holds nothing that is not in the Markdown files (a position, a fingerprint of the
 * text, and numbers a model made from it) and no text at all; it can be deleted at any time and is filled again.
 * A row that is deleted leaves the file as well: it is overwritten, and `sweep` empties the write-ahead file.
 *
 * Search is a plain comparison with every line of the scopes asked for. No clever structure: for the most lines
 * there can be (`MAX_MEANING_LINES`) it takes a fraction of a second, it never misses a line, and there is nothing
 * to keep in step. It goes page by page and lets everything else in this process have its turn in between.
 */

/** Any other version of the layout is dropped and built again, as in ftsIndex.ts. */
export const VECTOR_SCHEMA_VERSION = 2;

/** Lines compared before anything else gets a turn. */
const PAGE_LINES = 256;

export interface VectorRow {
  line: number;
  /** Fingerprint of the text the vector was made from. */
  hash: string;
  vector: Float32Array;
}

export interface NearLine {
  scope: string;
  path: string;
  line: number;
  /** Cosine of the angle between the two vectors: 1 is the same direction. */
  score: number;
}

export interface ScanQuery {
  /** Only lines of these scopes are read at all. */
  scopes: readonly string[];
  vector: Float32Array;
  /** How many of the nearest lines are wanted. */
  count: number;
  minScore: number;
  /** Whether that line still reads as it did when its vector was made. Asked only for lines that would be among the nearest. */
  current(scope: string, path: string, line: number, hash: string): boolean;
}

export interface VectorIndex {
  readonly kind: 'sqlite' | 'memory';
  /** The files it has lines of. */
  files(): { scope: string; path: string }[];
  /** The lines it has of one file, with the fingerprint of each. */
  linesOf(scope: string, path: string): Map<number, string>;
  /** The vector of a text it already knows, from whichever line. */
  vectorOf(hash: string): Float32Array | undefined;
  /** Changes one file's rows, all of it or nothing. */
  update(scope: string, path: string, drop: readonly number[], put: readonly VectorRow[]): void;
  dropFile(scope: string, path: string): void;
  /** The length of the vectors in it, or undefined while it is empty. */
  dim(): number | undefined;
  /** Everything goes, because the model gives vectors of another length now. `day` is kept: the last one this happened on. */
  clear(day: string): void;
  clearedOn(): string | undefined;
  /** After rows were deleted or replaced: nothing of them stays in the files. Without such rows it does nothing. */
  sweep(): void;
  /**
   * The host on the internet the owner said yes to, for a model that an Ollama only passes on. It is kept beside
   * the vectors because it goes when they go: with "Off", or with another model.
   */
  agreed(): string | undefined;
  agree(host: string): void;
  /** The nearest lines, nearest first, and how many lines were compared. */
  scan(query: ScanQuery): Promise<{ near: NearLine[]; compared: number }>;
  close(): void;
}

export const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Both of length 1, so the product is the cosine. */
function product(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += (a[i] as number) * (b[i] as number);
  return sum;
}

/** Keeps the best `count` of what it is shown. */
function best(query: ScanQuery): { consider(scope: string, path: string, line: number, hash: string, vector: Float32Array): void; list(): NearLine[] } {
  const kept: NearLine[] = [];
  return {
    consider(scope, path, line, hash, vector) {
      if (vector.length !== query.vector.length) return;
      const score = product(vector, query.vector);
      const last = kept[kept.length - 1];
      if (!(score >= query.minScore) || (kept.length >= query.count && last !== undefined && score <= last.score)) return;
      if (!query.current(scope, path, line, hash)) return;
      let at = kept.length;
      while (at > 0 && (kept[at - 1] as NearLine).score < score) at -= 1;
      kept.splice(at, 0, { scope, path, line, score });
      if (kept.length > query.count) kept.pop();
    },
    list: () => kept,
  };
}

const toBytes = (vector: Float32Array): Uint8Array => new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);

/** A stored vector, or undefined when the row is damaged. */
function fromBytes(raw: unknown, dim: unknown): Float32Array | undefined {
  if (!(raw instanceof Uint8Array) || typeof dim !== 'number' || dim <= 0 || raw.byteLength !== dim * 4) return undefined;
  if (raw.byteOffset % 4 === 0) return new Float32Array(raw.buffer, raw.byteOffset, dim);
  return new Float32Array(raw.slice().buffer);
}

const TABLE =
  'CREATE TABLE memory_vectors (scope TEXT NOT NULL, path TEXT NOT NULL, line INTEGER NOT NULL, hash TEXT NOT NULL, model TEXT NOT NULL, dim INTEGER NOT NULL, vector BLOB NOT NULL, UNIQUE (scope, path, line))';

/** Opens the index for one model in an open database. Rows of any other model go: their numbers mean nothing beside this one's. */
export function createSqliteVectors(db: SqliteDb, model: string): VectorIndex {
  // For this connection, so each time: what is deleted is overwritten, not only unlinked (as in mail/store.ts).
  db.exec('PRAGMA secure_delete = ON');
  let deleted = false;
  const found = Number(db.prepare('PRAGMA user_version').get()?.['user_version']);
  const build = (): void => {
    deleted = true;
    db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS memory_vectors');
      db.exec('DROP TABLE IF EXISTS memory_vectors_agreed');
      db.exec('CREATE TABLE memory_vectors_agreed (host TEXT NOT NULL)');
      db.exec('DROP TABLE IF EXISTS memory_vectors_cleared');
      db.exec('CREATE TABLE memory_vectors_cleared (day TEXT NOT NULL)');
      db.exec(TABLE);
      db.exec('CREATE INDEX memory_vectors_hash ON memory_vectors (hash)');
      db.exec('CREATE INDEX memory_vectors_scope ON memory_vectors (scope)');
      db.exec(`PRAGMA user_version = ${VECTOR_SCHEMA_VERSION}`);
    });
  };
  if (found !== VECTOR_SCHEMA_VERSION || db.prepare('SELECT 1 FROM memory_vectors WHERE model <> ? LIMIT 1').get(model) !== undefined) build();

  const files = db.prepare('SELECT DISTINCT scope, path FROM memory_vectors');
  const lines = db.prepare('SELECT line, hash FROM memory_vectors WHERE scope = ? AND path = ?');
  const byHash = db.prepare('SELECT dim, vector FROM memory_vectors WHERE hash = ? LIMIT 1');
  const dropLine = db.prepare('DELETE FROM memory_vectors WHERE scope = ? AND path = ? AND line = ?');
  const dropAll = db.prepare('DELETE FROM memory_vectors WHERE scope = ? AND path = ?');
  const put = db.prepare('INSERT INTO memory_vectors (scope, path, line, hash, model, dim, vector) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const anyDim = db.prepare('SELECT dim FROM memory_vectors LIMIT 1');
  const lastCleared = db.prepare('SELECT day FROM memory_vectors_cleared LIMIT 1');
  const agreedTo = db.prepare('SELECT host FROM memory_vectors_agreed LIMIT 1');
  const page = db.prepare('SELECT rowid AS id, path, line, hash, dim, vector FROM memory_vectors WHERE scope = ? AND rowid > ? ORDER BY rowid LIMIT ?');

  return {
    kind: 'sqlite',
    files: () => files.all().map((row) => ({ scope: String(row['scope']), path: String(row['path']) })),
    linesOf: (scope, path) => new Map(lines.all(scope, path).map((row) => [Number(row['line']), String(row['hash'])])),
    vectorOf(hash) {
      const row = byHash.get(hash);
      return row === undefined ? undefined : fromBytes(row['vector'], row['dim']);
    },
    update(scope, path, drop, rows) {
      if (drop.length === 0 && rows.length === 0) return;
      db.transaction(() => {
        for (const line of [...drop, ...rows.map((row) => row.line)]) if (Number(dropLine.run(scope, path, line).changes) > 0) deleted = true;
        for (const row of rows) put.run(scope, path, row.line, row.hash, model, row.vector.length, toBytes(row.vector));
      });
    },
    dropFile(scope, path) {
      dropAll.run(scope, path);
      deleted = true;
    },
    dim() {
      const value = anyDim.get()?.['dim'];
      return typeof value === 'number' ? value : undefined;
    },
    clear(day) {
      db.transaction(() => {
        db.exec('DELETE FROM memory_vectors');
        db.exec('DELETE FROM memory_vectors_cleared');
        db.prepare('INSERT INTO memory_vectors_cleared (day) VALUES (?)').run(day);
      });
      deleted = true;
    },
    clearedOn() {
      const day = lastCleared.get()?.['day'];
      return typeof day === 'string' ? day : undefined;
    },
    sweep() {
      if (!deleted) return;
      deleted = false;
      emptyWal(db);
    },
    agreed() {
      const host = agreedTo.get()?.['host'];
      return typeof host === 'string' ? host : undefined;
    },
    agree(host) {
      db.transaction(() => {
        db.exec('DELETE FROM memory_vectors_agreed');
        db.prepare('INSERT INTO memory_vectors_agreed (host) VALUES (?)').run(host);
      });
    },
    async scan(query) {
      const nearest = best(query);
      let compared = 0;
      for (const scope of query.scopes) {
        let after = 0;
        for (;;) {
          const rows = page.all(scope, after, PAGE_LINES);
          for (const row of rows) {
            after = Number(row['id']);
            const vector = fromBytes(row['vector'], row['dim']);
            if (vector === undefined) continue;
            compared += 1;
            nearest.consider(scope, String(row['path']), Number(row['line']), String(row['hash']), vector);
          }
          if (rows.length < PAGE_LINES) break;
          await nextTurn();
        }
      }
      return { near: nearest.list(), compared };
    },
    close: () => db.close(),
  };
}

/** The same without SQLite: kept while the app runs, and made again at the next start. */
export function createVectorsInMemory(): VectorIndex {
  const scopes = new Map<string, Map<string, Map<number, VectorRow>>>();
  /** Every text it knows, with how many lines read like that. */
  const texts = new Map<string, { vector: Float32Array; lines: number }>();
  const forget = (row: VectorRow | undefined): void => {
    const known = row === undefined ? undefined : texts.get(row.hash);
    if (row === undefined || known === undefined) return;
    known.lines -= 1;
    if (known.lines === 0) texts.delete(row.hash);
  };
  const clear = (): void => {
    scopes.clear();
    texts.clear();
  };
  let host: string | undefined;
  let cleared: string | undefined;
  return {
    kind: 'memory',
    files: () => [...scopes].flatMap(([scope, paths]) => [...paths.keys()].map((path) => ({ scope, path }))),
    linesOf: (scope, path) => new Map([...(scopes.get(scope)?.get(path)?.values() ?? [])].map((row) => [row.line, row.hash])),
    vectorOf: (hash) => texts.get(hash)?.vector,
    update(scope, path, drop, put) {
      let paths = scopes.get(scope);
      if (paths === undefined) scopes.set(scope, (paths = new Map()));
      let rows = paths.get(path);
      if (rows === undefined) paths.set(path, (rows = new Map()));
      for (const line of drop) {
        forget(rows.get(line));
        rows.delete(line);
      }
      for (const row of put) {
        forget(rows.get(row.line));
        rows.set(row.line, row);
        const known = texts.get(row.hash);
        if (known === undefined) texts.set(row.hash, { vector: row.vector, lines: 1 });
        else known.lines += 1;
      }
      if (rows.size === 0) paths.delete(path);
    },
    dropFile(scope, path) {
      for (const row of scopes.get(scope)?.get(path)?.values() ?? []) forget(row);
      scopes.get(scope)?.delete(path);
    },
    dim: () => texts.values().next().value?.vector.length,
    clear(day) {
      clear();
      cleared = day;
    },
    clearedOn: () => cleared,
    sweep: () => undefined,
    agreed: () => host,
    agree: (to) => void (host = to),
    async scan(query) {
      const nearest = best(query);
      let compared = 0;
      for (const scope of query.scopes) {
        for (const [path, rows] of [...(scopes.get(scope) ?? [])]) {
          for (const row of [...rows.values()]) {
            compared += 1;
            nearest.consider(scope, path, row.line, row.hash, row.vector);
            if (compared % PAGE_LINES === 0) await nextTurn();
          }
        }
      }
      return { near: nearest.list(), compared };
    },
    close: clear,
  };
}
