import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, cp, lstat, mkdir, readdir, readFile, readlink, realpath, rm, stat, symlink, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { DeletedFile, RestoreResult } from '../../../shared/files';
import { renameWithRetry, writeFileAtomic } from '../../fsRetry';

/**
 * The trash behind "Recently deleted". A delete by a bot moves the file or
 * folder here; nothing is destroyed until the entry is old enough to purge.
 *
 * Layout, under the workspace's state folder (outside the workspace, so a bot
 * cannot reach its own trash):
 *
 *   trash/<id>/manifest.json   what it was, where it came from, which task
 *   trash/<id>/item            the file, folder or link itself
 *
 * The manifest is written before the move. If the app stops between the two,
 * the entry is either complete (the item is there: it can be put back) or
 * empty (the original never moved: the entry is dropped). Written the other
 * way round, a crash left files in the trash that nothing knew about.
 *
 * A link (symlink, or a junction on Windows) is moved as a link. The folder
 * it points to is never entered and never touched.
 *
 * One exception, on Windows only and only when putting something back: making
 * a link to a file needs a right most accounts do not have (administrator, or
 * Developer Mode). When the link has to be made again (the trash is on
 * another drive than the bot's folder) and Windows refuses, a copy of the
 * file the link pointed to is put in its place and the result says so, but
 * only if the caller vouches that the file is one the bot may read anyway
 * (`mayCopy`; without it nothing is copied). A link that
 * leads out of the bot's folder is never turned into a copy: the link itself
 * gave the bot nothing, and a copy would hand it the file.
 *
 * Not verified in this build's tests: Windows junctions, and a real move
 * between two drives (the copy-then-delete path is tested by injecting the
 * error a cross-drive rename gives, and the refused link by injecting EPERM).
 */

/** Said in the result when a link came back as a copy of the file it pointed to. */
export const LINK_RESTORED_AS_COPY =
  'It was a link to another file. Windows did not allow the link to be made again, so a copy of that file was put back in its place; changing one will no longer change the other.';

export interface Trash {
  /** Moves a file or folder into the trash. Throws when it cannot be moved; the caller then asks before deleting for good. */
  moveToTrash(abs: string, taskId: string): Promise<DeletedFile>;
  /** Newest first. */
  list(): Promise<DeletedFile[]>;
  /** Puts it back where it was; refuses to overwrite something that now exists there. */
  restore(id: string): Promise<RestoreResult>;
  /** Removes entries older than `olderThanMs` for good. Returns how many. */
  purge(olderThanMs: number): Promise<number>;
}

/** The move into the trash failed and the original is where it was. */
export class TrashError extends Error {
  readonly trashFailed = true;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'TrashError';
  }
}

export interface TrashOptions {
  /** Paths shown to the user are relative to this folder when they lie inside it. */
  workspaceRoot?: string;
  now?(): Date;
  /** Test seam: stands in for the rename, to produce the error a move between drives gives. */
  rename?(from: string, to: string): Promise<void>;
  /** Test seam: stands in for making a link, to produce the error Windows gives an account that may not make one. */
  symlink?(target: string, path: string, type?: 'file' | 'junction'): Promise<void>;
  /**
   * Whether the content of this file (links followed, by its real path) may be copied into the bot's folder
   * when a link to it cannot be made again. Left out: never. Only a caller that knows what the bot may read
   * (its folder and the protected places inside it) can answer; the owner's "put back" passes such a check,
   * and the undo of a task does not, so there the link stays in Recently deleted.
   */
  mayCopy?(realTarget: string): Promise<boolean>;
}

/** What deleting a path would remove. Links are counted, never followed. */
export interface PathInventory {
  exists: boolean;
  kind: 'file' | 'directory' | 'link' | null;
  fileCount: number;
  totalBytes: number;
  /** The walk stopped at `maxFiles`; the real numbers are at least these. */
  capped: boolean;
}

interface Manifest {
  id: string;
  /** Where it was, resolved. Restore puts it back exactly here. */
  original: string;
  /** How the path is shown. */
  path: string;
  deletedAt: string;
  kind: 'file' | 'directory' | 'link';
  bytes: number;
  fileCount: number;
  taskId?: string;
  /** Present until the move has finished and the sizes are filled in. */
  pending?: true;
}

const TRASH_DIR = 'trash';
const ITEM = 'item';
const MANIFEST = 'manifest.json';
/** The shape of an id this module makes. An id of any other shape names nothing here. */
const ID_SHAPE = /^\d{8}-\d{6}-[0-9a-f]{8}$/;
const LIST_LIMIT = 500;

const codeOf = (err: unknown): string => (typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : '');

export async function inspectPath(abs: string, maxFiles = Number.POSITIVE_INFINITY): Promise<PathInventory> {
  let stat;
  try {
    stat = await lstat(abs);
  } catch {
    return { exists: false, kind: null, fileCount: 0, totalBytes: 0, capped: false };
  }
  if (stat.isSymbolicLink()) return { exists: true, kind: 'link', fileCount: 1, totalBytes: 0, capped: false };
  if (!stat.isDirectory()) return { exists: true, kind: 'file', fileCount: 1, totalBytes: stat.size, capped: false };
  let fileCount = 0;
  let totalBytes = 0;
  let capped = false;
  // An explicit stack, so a very deep tree cannot exhaust the call stack.
  const pending = [abs];
  while (pending.length > 0 && !capped) {
    const dir = pending.pop();
    if (dir === undefined) break;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(full);
        continue;
      }
      fileCount += 1;
      if (entry.isFile()) {
        try {
          totalBytes += (await lstat(full)).size;
        } catch {
          // Gone meanwhile: it no longer counts.
        }
      }
      if (fileCount >= maxFiles) {
        capped = true;
        break;
      }
    }
  }
  return { exists: true, kind: 'directory', fileCount, totalBytes, capped };
}

function shownPath(abs: string, workspaceRoot: string | undefined): string {
  if (workspaceRoot === undefined) return abs;
  const root = workspaceRoot.replace(/[\\/]+$/, '');
  const fold = (text: string): string => (process.platform === 'win32' ? text.toLowerCase() : text);
  if (fold(abs).startsWith(fold(root)) && (abs.length === root.length || abs[root.length] === '/' || abs[root.length] === '\\')) {
    return abs.slice(root.length + 1).split('\\').join('/');
  }
  return abs;
}

/** `stateDir` is workspaces/<workspaceId>; entries live in its `trash` folder. */
export function createTrash(stateDir: string, options: TrashOptions = {}): Trash {
  const root = join(stateDir, TRASH_DIR);
  const now = options.now ?? (() => new Date());
  const move = options.rename ?? renameWithRetry;
  const makeLink = options.symlink ?? symlink;
  // Without a caller that knows what the bot may read, nothing is ever copied: this file knows the bot's folder
  // at most, not the protected places inside it.
  const mayCopy = options.mayCopy ?? ((): Promise<boolean> => Promise.resolve(false));

  const newId = (): string => {
    const iso = now().toISOString();
    return `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}-${randomBytes(4).toString('hex')}`;
  };

  const saveManifest = async (manifest: Manifest): Promise<void> => {
    const file = join(root, manifest.id, MANIFEST);
    await writeFileAtomic(file, JSON.stringify(manifest), { mode: 0o600 });
  };

  const readManifest = async (id: string): Promise<Manifest | null> => {
    if (!ID_SHAPE.test(id)) return null;
    try {
      const raw: unknown = JSON.parse(await readFile(join(root, id, MANIFEST), 'utf8'));
      if (typeof raw !== 'object' || raw === null) return null;
      const m = raw as Partial<Manifest>;
      if (m.id !== id || typeof m.original !== 'string' || typeof m.path !== 'string' || typeof m.deletedAt !== 'string') return null;
      return {
        id,
        original: m.original,
        path: m.path,
        deletedAt: m.deletedAt,
        kind: m.kind === 'directory' || m.kind === 'link' ? m.kind : 'file',
        bytes: typeof m.bytes === 'number' ? m.bytes : 0,
        fileCount: typeof m.fileCount === 'number' ? m.fileCount : 0,
        ...(typeof m.taskId === 'string' ? { taskId: m.taskId } : {}),
        ...(m.pending === true ? { pending: true as const } : {}),
      };
    } catch {
      return null;
    }
  };

  /**
   * Moves `from` to `to`. A rename is one step and cannot half-happen. Across
   * drives a rename is refused by the system, so the item is copied and only
   * then removed; a failed copy leaves the original whole.
   */
  const relocate = async (from: string, to: string, kind: Manifest['kind'], copyIfLinkRefused = false): Promise<'moved' | 'copied'> => {
    try {
      await move(from, to);
      return 'moved';
    } catch (err) {
      if (codeOf(err) !== 'EXDEV') throw err;
    }
    if (kind === 'link') {
      // The link is recreated and the old link removed. Its target is not read, entered or changed.
      // On Windows a link to a folder is recreated as a junction, which needs no special rights.
      const text = await readlink(from);
      // What the link names, read from where the link is and from where it is going: one of the two is its home.
      const targetFrom = (linkAt: string): string => (isAbsolute(text) ? text : resolve(dirname(linkAt), text));
      const isFolder = (path: string): Promise<boolean> => stat(path).then((s) => s.isDirectory(), () => false);
      const toFolder = (await isFolder(from)) || (await isFolder(targetFrom(to)));
      try {
        await makeLink(text, to, process.platform === 'win32' ? (toFolder ? 'junction' : 'file') : undefined);
      } catch (err) {
        // Windows, an account that may not make links to files. Only when putting back, and only for a file.
        if (!copyIfLinkRefused || toFolder || codeOf(err) !== 'EPERM') throw err;
        let real: string;
        try {
          real = await realpath(targetFrom(to));
          if (!(await stat(real)).isFile() || !(await mayCopy(real))) throw err;
        } catch {
          // The file is gone, is not a file, or is not the bot's to read: the refusal stands as it was.
          throw err;
        }
        // Never over something that appeared there meanwhile.
        await copyFile(real, to, fsConstants.COPYFILE_EXCL);
        await unlink(from);
        return 'copied';
      }
      await unlink(from);
      return 'moved';
    }
    try {
      await cp(from, to, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true, preserveTimestamps: true });
    } catch (err) {
      await rm(to, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
    // Removing a folder removes links inside it as links; nothing they point to is followed.
    await rm(from, { recursive: true, force: true });
    return 'moved';
  };

  const toDeleted = (m: Manifest, bytes = m.bytes): DeletedFile => ({
    id: m.id,
    path: m.path,
    deletedAt: m.deletedAt,
    bytes,
    ...(m.taskId !== undefined ? { taskId: m.taskId } : {}),
  });

  const ids = async (): Promise<string[]> => {
    try {
      const entries = await readdir(root, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isDirectory() && ID_SHAPE.test(entry.name))
        .map((entry) => entry.name)
        .sort()
        .reverse();
    } catch {
      return [];
    }
  };

  return {
    async moveToTrash(abs, taskId): Promise<DeletedFile> {
      const before = await inspectPath(abs);
      if (!before.exists || before.kind === null) throw new TrashError('There is nothing at that path to delete.');
      const id = newId();
      const dir = join(root, id);
      const manifest: Manifest = {
        id,
        original: abs,
        path: shownPath(abs, options.workspaceRoot),
        deletedAt: now().toISOString(),
        kind: before.kind,
        bytes: 0,
        fileCount: 0,
        ...(taskId !== '' ? { taskId } : {}),
        pending: true,
      };
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        // Before the move: from here on a crash leaves an entry that says what the item is and where it belongs.
        await saveManifest(manifest);
        await relocate(abs, join(dir, ITEM), before.kind);
      } catch (err) {
        const stillThere = (await inspectPath(abs)).exists;
        // Only an entry with nothing in it is dropped. If the copy was made and the original could not be
        // removed, the copy stays listed.
        if (stillThere && !(await inspectPath(join(dir, ITEM))).exists) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        throw new TrashError(`It could not be moved to Recently deleted (${codeOf(err) || 'the move failed'}), so it was not deleted.`, { cause: err });
      }
      const after = await inspectPath(join(dir, ITEM));
      delete manifest.pending;
      manifest.bytes = after.totalBytes;
      manifest.fileCount = after.fileCount;
      try {
        await saveManifest(manifest);
      } catch {
        // The pending manifest is still valid; list() fills the sizes in from the item.
      }
      return toDeleted(manifest);
    },

    async list(): Promise<DeletedFile[]> {
      const out: DeletedFile[] = [];
      for (const id of await ids()) {
        if (out.length >= LIST_LIMIT) break;
        const manifest = await readManifest(id);
        if (manifest === null) continue;
        if (manifest.pending !== true) {
          out.push(toDeleted(manifest));
          continue;
        }
        // The app stopped mid-delete. Either the item made it here, or it never left.
        const item = await inspectPath(join(root, id, ITEM));
        if (item.exists) out.push(toDeleted(manifest, item.totalBytes));
        else await rm(join(root, id), { recursive: true, force: true }).catch(() => undefined);
      }
      return out.sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : a.deletedAt > b.deletedAt ? -1 : 0));
    },

    async restore(id): Promise<RestoreResult> {
      const manifest = await readManifest(id);
      if (manifest === null) return { ok: false, error: 'This item is no longer in Recently deleted.' };
      const item = join(root, id, ITEM);
      if (!(await inspectPath(item)).exists) return { ok: false, error: 'This item is no longer in Recently deleted.' };
      if ((await inspectPath(manifest.original)).exists) {
        return { ok: false, path: manifest.path, error: 'Something else is at that place now, so it was not put back. Move or rename what is there, then try again.' };
      }
      let how: 'moved' | 'copied';
      try {
        await mkdir(dirname(manifest.original), { recursive: true });
        how = await relocate(item, manifest.original, manifest.kind, true);
      } catch (err) {
        return { ok: false, path: manifest.path, error: `It could not be put back (${codeOf(err) || 'the move failed'}). It is still in Recently deleted.` };
      }
      await rm(join(root, id), { recursive: true, force: true }).catch(() => undefined);
      return { ok: true, path: manifest.path, ...(how === 'copied' ? { note: LINK_RESTORED_AS_COPY } : {}) };
    },

    async purge(olderThanMs): Promise<number> {
      const cutoff = now().getTime() - olderThanMs;
      let removed = 0;
      for (const id of await ids()) {
        const manifest = await readManifest(id);
        const deletedAt = manifest === null ? Number.NaN : Date.parse(manifest.deletedAt);
        if (manifest === null || Number.isNaN(deletedAt) || deletedAt > cutoff) continue;
        try {
          await rm(join(root, id), { recursive: true, force: true });
          removed += 1;
        } catch {
          // Left for the next purge.
        }
      }
      return removed;
    },
  };
}

/** True when `abs` is the trash of this state folder or lies inside it. */
export function isTrashPath(stateDir: string, abs: string): boolean {
  const root = join(stateDir, TRASH_DIR);
  return abs === root || abs.startsWith(root + sep);
}
