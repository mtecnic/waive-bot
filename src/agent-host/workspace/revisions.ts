import { createHash, randomBytes } from 'node:crypto';
import { appendFile, chmod, lstat, mkdir, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { FileChange, UndoTaskResult } from '../../shared/files';
import { createTrash } from '../tools/builtin/trash';
import { withFileLock } from './writeLock';
import { renameWithRetry } from '../fsRetry';

/**
 * Undo for what bots do to files. Before a file is written, edited or
 * deleted, what it held (or the fact that it was not there) is recorded under
 * the task that is about to change it. "Undo this task" puts every file the
 * task touched back as it was before the task.
 *
 * It keeps its own copies. It does not use Git: the folder a small business
 * points a bot at is rarely a repository, and the computer may have no Git at
 * all. The earlier project's only undo was a Git tree, so there it did nothing
 * for exactly the people who needed it.
 *
 * Layout, under the workspace's state folder (outside the workspace):
 *
 *   revisions/index.jsonl     one line per recorded change, appended
 *   revisions/blobs/<sha256>  prior contents, stored once per distinct content
 *
 * Undoing is itself recorded, so an undo can be undone. The store is bounded
 * by total size and by age; the oldest records go first.
 *
 * Store objects are cheap and hold no state: any number may be made for one
 * folder. Writers of one folder are serialised through the index's lock.
 */

export interface RevisionStore {
  /**
   * Call before a file is changed: keeps its current content (or the fact that it did not exist) for this task.
   * Rejects when the copy cannot be kept; the caller must then not change the file.
   */
  checkpoint(abs: string, taskId: string): Promise<void>;
  /** Call after a file or folder went to the trash: undoing the task puts it back from there. */
  noteDeleted(abs: string, taskId: string, trashId: string): Promise<void>;
  /** Newest first. Changes that were already undone are left out. */
  list(q: { taskId?: string; limit?: number }): Promise<FileChange[]>;
  restore(revId: string): Promise<{ ok: boolean; path?: string; error?: string }>;
  /** Puts every file the task touched back as it was, newest change first. Needs no Git. */
  undoTask(taskId: string): Promise<UndoTaskResult>;
  /** Drops records past the age or size bound. Returns how many. */
  prune(): Promise<number>;
}

export interface RevisionStoreOptions {
  /** Paths shown to the user are relative to this folder when they lie inside it. */
  workspaceRoot?: string;
  /** Total size of kept contents. Default 200 MB. */
  maxBytes?: number;
  /** Default 30 days. */
  maxAgeMs?: number;
  /** One file larger than this is not copied, and the change is refused. Default 50 MB. */
  maxFileBytes?: number;
  now?(): Date;
}

interface Entry {
  id: string;
  taskId: string;
  abs: string;
  /** How the path is shown. */
  path: string;
  at: string;
  /** What was there before the change. */
  before: 'missing' | 'file' | 'trash';
  /** Name of the blob holding the prior content, for `file`. */
  blob?: string;
  bytes?: number;
  /** File mode before the change, so an undo does not make a script unrunnable. */
  mode?: number;
  /** The trash entry holding it, for `trash`. */
  trashId?: string;
  undone?: true;
}

/** The task id an undo is recorded under, so undoing is visible in the history and can itself be reversed. */
export const undoTaskId = (taskId: string): string => `undo:${taskId}`;

const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;
const DEFAULT_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_ENTRIES = 5000;
const PRUNE_EVERY_MS = 10 * 60 * 1000;

/** When each folder was last pruned, so a busy task does not rescan the store on every write. */
const lastPruned = new Map<string, number>();

const codeOf = (err: unknown): string => (typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : '');

function shownPath(abs: string, workspaceRoot: string | undefined): string {
  if (workspaceRoot === undefined) return abs;
  const root = workspaceRoot.replace(/[\\/]+$/, '');
  const fold = (text: string): string => (process.platform === 'win32' ? text.toLowerCase() : text);
  if (fold(abs).startsWith(fold(root)) && (abs[root.length] === '/' || abs[root.length] === '\\')) return abs.slice(root.length + 1).split('\\').join('/');
  return abs;
}

/** Replaces a file in one step, so a reader never sees half of it. */
export async function writeFileAtomic(abs: string, data: Uint8Array | string, mode?: number): Promise<void> {
  const tmp = join(dirname(abs), `.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, data, mode !== undefined ? { mode } : {});
    if (mode !== undefined) await chmod(tmp, mode).catch(() => undefined);
    await renameWithRetry(tmp, abs);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    // Windows refuses to rename over a file another program has open; writing in place still works there.
    if (codeOf(err) === 'EPERM' || codeOf(err) === 'EBUSY' || codeOf(err) === 'EACCES') {
      await writeFile(abs, data);
      return;
    }
    throw err;
  }
}

/** An undo that cannot be done, with the reason in words fit to show after "<file>: ". */
class UndoFailure extends Error {
  constructor(readonly why: string) {
    super(why);
    this.name = 'UndoFailure';
  }
}

/** `stateDir` is workspaces/<workspaceId>; revisions live in its `revisions` folder. */
export function createRevisionStore(stateDir: string, options: RevisionStoreOptions = {}): RevisionStore {
  const dir = join(stateDir, 'revisions');
  const blobs = join(dir, 'blobs');
  const indexFile = join(dir, 'index.jsonl');
  const now = options.now ?? (() => new Date());
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;

  const locked = <T>(fn: () => Promise<T>): Promise<T> => withFileLock(indexFile, fn);

  const readIndex = async (): Promise<Entry[]> => {
    let text: string;
    try {
      text = await readFile(indexFile, 'utf8');
    } catch {
      return [];
    }
    const byId = new Map<string, Entry>();
    for (const line of text.split('\n')) {
      if (line === '') continue;
      try {
        const raw: unknown = JSON.parse(line);
        if (typeof raw !== 'object' || raw === null) continue;
        const e = raw as Partial<Entry>;
        if (typeof e.id !== 'string' || typeof e.taskId !== 'string' || typeof e.abs !== 'string' || typeof e.at !== 'string') continue;
        if (e.before !== 'missing' && e.before !== 'file' && e.before !== 'trash') continue;
        // A later line for the same id replaces the earlier one: that is how "undone" is recorded without rewriting.
        byId.set(e.id, { ...(e as Entry), path: typeof e.path === 'string' ? e.path : e.abs });
      } catch {
        // A torn last line (the app stopped mid-append) is skipped; the lines before it are whole.
      }
    }
    return [...byId.values()];
  };

  const append = async (entry: Entry): Promise<void> => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await appendFile(indexFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  };

  const rewrite = async (entries: Entry[]): Promise<void> => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(indexFile, entries.map((e) => `${JSON.stringify(e)}\n`).join(''), 0o600);
  };

  const newId = (): string => `${now().getTime().toString(36)}-${randomBytes(5).toString('hex')}`;

  /** Records what `abs` holds right now. Must be called with the index lock held. */
  const record = async (abs: string, taskId: string): Promise<Entry> => {
    const base = { id: newId(), taskId, abs, path: shownPath(abs, options.workspaceRoot), at: now().toISOString() };
    let stat;
    try {
      stat = await lstat(abs);
    } catch (err) {
      if (codeOf(err) !== 'ENOENT' && codeOf(err) !== 'ENOTDIR') throw err;
      const entry: Entry = { ...base, before: 'missing' };
      await append(entry);
      return entry;
    }
    if (!stat.isFile()) throw new Error('Only a plain file can be kept for undo.');
    if (stat.size > maxFileBytes) throw new Error('The file is too large to keep a copy for undo.');
    const data = await readFile(abs);
    const blob = createHash('sha256').update(data).digest('hex');
    await mkdir(blobs, { recursive: true, mode: 0o700 });
    const target = join(blobs, blob);
    // Content is stored once: twenty edits of one file in a task that keeps putting the same text back cost one copy.
    const have = await lstat(target).then(
      () => true,
      () => false,
    );
    if (!have) await writeFileAtomic(target, data, 0o600);
    // The copy is on disk before the index names it: a crash leaves an unused blob, never a record with nothing behind it.
    const entry: Entry = { ...base, before: 'file', blob, bytes: data.byteLength, mode: stat.mode & 0o777 };
    await append(entry);
    return entry;
  };

  const pruneLocked = async (): Promise<number> => {
    const entries = (await readIndex()).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    const cutoff = now().getTime() - maxAgeMs;
    let kept = entries.filter((e) => {
      const at = Date.parse(e.at);
      return !Number.isNaN(at) && at >= cutoff;
    });
    if (kept.length > MAX_ENTRIES) kept = kept.slice(kept.length - MAX_ENTRIES);
    // Size is counted per distinct content, newest first, and the oldest records past the bound are dropped.
    const seen = new Set<string>();
    let total = 0;
    let firstKept = 0;
    for (let i = kept.length - 1; i >= 0; i -= 1) {
      const e = kept[i];
      if (e === undefined || e.blob === undefined || seen.has(e.blob)) continue;
      if (total + (e.bytes ?? 0) > maxBytes) {
        firstKept = i + 1;
        break;
      }
      seen.add(e.blob);
      total += e.bytes ?? 0;
    }
    kept = kept.slice(firstKept);
    const dropped = entries.length - kept.length;
    const used = new Set(kept.flatMap((e) => (e.blob !== undefined ? [e.blob] : [])));
    let orphans = false;
    try {
      for (const name of await readdir(blobs)) {
        if (used.has(name)) continue;
        orphans = true;
        await rm(join(blobs, name), { force: true }).catch(() => undefined);
      }
    } catch {
      // No blobs folder yet.
    }
    if (dropped > 0 || orphans || entries.some((e) => e.undone === true)) await rewrite(kept);
    lastPruned.set(dir, now().getTime());
    return dropped;
  };

  const maybePrune = async (): Promise<void> => {
    const last = lastPruned.get(dir);
    if (last !== undefined && now().getTime() - last < PRUNE_EVERY_MS) return;
    await pruneLocked().catch(() => undefined);
  };

  /** Puts `abs` back to what `entry` recorded. The caller holds the file's lock and has recorded the current state. */
  const putBack = async (entry: Entry): Promise<'restored' | 'removed'> => {
    if (entry.before === 'missing') {
      await unlink(entry.abs).catch((err: unknown) => {
        if (codeOf(err) !== 'ENOENT') throw err;
      });
      return 'removed';
    }
    if (entry.before === 'trash') {
      if (entry.trashId === undefined) throw new UndoFailure('its deleted copy is no longer kept');
      // Whatever the task put in its place has just been recorded; it makes way for what was there before.
      await unlink(entry.abs).catch((err: unknown) => {
        if (codeOf(err) !== 'ENOENT') throw err;
      });
      const result = await createTrash(stateDir, options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}).restore(entry.trashId);
      if (!result.ok) throw new UndoFailure('it could not be moved back out of Recently deleted');
      return 'restored';
    }
    if (entry.blob === undefined) throw new UndoFailure('its earlier version is no longer kept');
    const data = await readFile(join(blobs, entry.blob));
    await mkdir(dirname(entry.abs), { recursive: true });
    await writeFileAtomic(entry.abs, data, entry.mode);
    return 'restored';
  };

  const markUndone = async (ids: readonly string[], all: Entry[]): Promise<void> => {
    const wanted = new Set(ids);
    for (const entry of all) {
      if (wanted.has(entry.id)) await append({ ...entry, undone: true });
    }
  };

  /** One file back to the state `entry` recorded, with the state it has now recorded first. */
  const undoOne = async (entry: Entry, recordAs: string): Promise<'restored' | 'removed' | 'already'> =>
    withFileLock(entry.abs, async () => {
      const current = await lstat(entry.abs).catch(() => null);
      // A folder now sits where the file was: nothing here knows how to keep it, so it is left alone.
      if (current !== null && !current.isFile()) throw new UndoFailure('a folder is at that place now');
      if (entry.before === 'trash' && entry.trashId !== undefined) {
        // The task deleted it. If it is no longer in Recently deleted, the owner has put it back by hand (or
        // it was cleared out). This is looked at before anything is touched: the old order removed whatever
        // was at the place first, and so deleted the very file the owner had just restored.
        const trash = createTrash(stateDir, options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {});
        const held = (await trash.list().catch(() => [])).some((item) => item.id === entry.trashId);
        if (!held) {
          if (current !== null) return 'already';
          throw new UndoFailure('it is no longer in Recently deleted');
        }
      }
      await locked(() => record(entry.abs, recordAs));
      return putBack(entry);
    });

  const changeOf = (entry: Entry): FileChange['change'] => (entry.before === 'missing' ? 'created' : entry.before === 'trash' ? 'deleted' : 'modified');

  return {
    async checkpoint(abs, taskId): Promise<void> {
      await locked(async () => {
        await record(abs, taskId);
        await maybePrune();
      });
    },

    async noteDeleted(abs, taskId, trashId): Promise<void> {
      await locked(() => append({ id: newId(), taskId, abs, path: shownPath(abs, options.workspaceRoot), at: now().toISOString(), before: 'trash', trashId }));
    },

    async list(q): Promise<FileChange[]> {
      const entries = (await readIndex())
        .filter((e) => e.undone !== true && (q.taskId === undefined || e.taskId === q.taskId))
        .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
      const limit = q.limit !== undefined && q.limit > 0 ? q.limit : entries.length;
      return entries.slice(0, limit).map((e) => ({ path: e.path, change: changeOf(e), at: e.at, taskId: e.taskId, revId: e.id }));
    },

    async restore(revId): Promise<{ ok: boolean; path?: string; error?: string }> {
      const entry = (await readIndex()).find((e) => e.id === revId);
      if (entry === undefined) return { ok: false, error: 'That earlier version is no longer kept.' };
      try {
        await undoOne(entry, undoTaskId(entry.taskId));
        return { ok: true, path: entry.path };
      } catch (err) {
        return { ok: false, path: entry.path, error: `It could not be put back (${err instanceof Error ? err.message : 'unknown reason'}).` };
      }
    },

    async undoTask(taskId): Promise<UndoTaskResult> {
      const result: UndoTaskResult = { restored: [], removed: [], failed: [] };
      const all = await readIndex();
      const mine = all.filter((e) => e.taskId === taskId && e.undone !== true).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
      // The first record of each file in the task is its state before the task. Later records of the same file
      // are steps inside the task and are covered by going back to the first.
      const firstByFile = new Map<string, Entry>();
      const lastAt = new Map<string, string>();
      for (const entry of mine) {
        if (!firstByFile.has(entry.abs)) firstByFile.set(entry.abs, entry);
        lastAt.set(entry.abs, entry.at);
      }
      // Newest change first, so files are put back in the reverse of the order the task touched them.
      const files = [...firstByFile.values()].sort((a, b) => ((lastAt.get(a.abs) ?? '') < (lastAt.get(b.abs) ?? '') ? 1 : -1));
      const done: string[] = [];
      for (const entry of files) {
        try {
          const outcome = await undoOne(entry, undoTaskId(taskId));
          if (outcome === 'already') (result.alreadyBack ??= []).push(entry.path);
          else (outcome === 'removed' ? result.removed : result.restored).push(entry.path);
          // Already back counts as done: there is nothing left to undo for it, so it must not be offered again.
          done.push(entry.abs);
        } catch (err) {
          result.failed.push(entry.path);
          // Only the app's own fixed words are passed on; a system error text says nothing to an owner.
          (result.reasons ??= {})[entry.path] = err instanceof UndoFailure ? err.why : 'it could not be written';
        }
      }
      const undoneFiles = new Set(done);
      await locked(() =>
        markUndone(
          mine.filter((e) => undoneFiles.has(e.abs)).map((e) => e.id),
          mine,
        ),
      );
      return result;
    },

    prune: () => locked(pruneLocked),
  };
}
