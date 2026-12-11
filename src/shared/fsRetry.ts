/**
 * Replacing and removing files where another program may hold them for a
 * moment. On Windows a file that is open elsewhere (a virus scanner reading
 * what was just written, the search indexer, a sync client such as OneDrive,
 * a program that has only just ended) cannot be renamed over, renamed away
 * or deleted: the call fails with EPERM, EBUSY or EACCES, and the same call
 * succeeds a few milliseconds later. Every place in the app that puts a file
 * in place by renaming goes through here, so a save does not fail, and a
 * settings or state file is not lost, because of that moment.
 *
 * This file is the logic only and touches no file itself: it loads in every
 * process. The real file calls are bound to it once per process
 * (src/main/fsRetry.ts, src/agent-host/fsRetry.ts), and those two files are
 * the only places in src/ that may call the system's rename
 * (test/unit/staticRules.test.ts).
 */

/**
 * How Windows says "somebody still has this open". These are waited out; any
 * other failure is real and is thrown at once. ENOTEMPTY belongs here for
 * folders: a file inside that was deleted while still open stays listed
 * until its last handle closes.
 */
const BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

export function isBusyError(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' && BUSY_CODES.has(code);
}

/** The file calls and the clock, so a test can play a file that stays locked for a while. */
export interface RetryOps {
  rename(from: string, to: string): Promise<void>;
  /** Removes a file or a whole folder; a path that is not there is not an error. */
  removeTree(path: string): Promise<void>;
  wait(ms: number): Promise<void>;
}

/** What writeFileAtomic needs on top: writing the draft, and a name for it that nothing else uses. */
export interface FileOps extends RetryOps {
  writeFile(path: string, data: string | Uint8Array, options: { mode?: number }): Promise<void>;
  /** A few characters that differ from call to call. */
  token(): string;
}

/** The waits between tries of a removal: about three seconds in all, long enough for a program that was just ended to let go. */
export const REMOVE_WAITS_MS: readonly number[] = [50, 100, 200, 400, 800, 1500];
/** The waits between tries of a rename onto a file: short, because the caller is usually saving something. */
export const RENAME_WAITS_MS: readonly number[] = [20, 40, 60, 80];

async function retried(action: () => Promise<void>, waits: readonly number[], ops: Pick<RetryOps, 'wait'>): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await action();
      return;
    } catch (err) {
      const wait = waits[attempt];
      if (wait === undefined || !isBusyError(err)) throw err;
      await ops.wait(wait);
    }
  }
}

export interface AtomicWriteOptions {
  /** The permission bits of the new file (ignored by Windows). */
  mode?: number;
  /** Test seam: any of the file calls. */
  ops?: Partial<FileOps>;
  /** The waits between tries of the rename. */
  waits?: readonly number[];
}

export interface FsRetry {
  /** rename, tried again while the destination or the source is held by another program. Throws the last error. */
  renameWithRetry(from: string, to: string, ops?: Partial<RetryOps>, waits?: readonly number[]): Promise<void>;
  /** Removes a file or folder, tried again while something in it is held by another program. Throws the last error. */
  removeWithRetry(path: string, ops?: Partial<RetryOps>, waits?: readonly number[]): Promise<void>;
  /**
   * Replaces a file in one step: the content is written to a draft beside it
   * (same folder, so the same disk) and the draft is renamed over the file,
   * with the retries above. A reader, or a start after a crash, finds the old
   * content or the new, never half of either. The folder must exist. When it
   * fails the draft is removed and the error is thrown; the old file is as
   * it was.
   */
  writeFileAtomic(path: string, data: string | Uint8Array, options?: AtomicWriteOptions): Promise<void>;
}

/** Binds the logic to one process's file calls. */
export function createFsRetry(real: FileOps): FsRetry {
  const renameWithRetry: FsRetry['renameWithRetry'] = (from, to, ops = {}, waits = RENAME_WAITS_MS) => {
    const all = { ...real, ...ops };
    return retried(() => all.rename(from, to), waits, all);
  };
  const removeWithRetry: FsRetry['removeWithRetry'] = (path, ops = {}, waits = REMOVE_WAITS_MS) => {
    const all = { ...real, ...ops };
    return retried(() => all.removeTree(path), waits, all);
  };
  const writeFileAtomic: FsRetry['writeFileAtomic'] = async (path, data, options = {}) => {
    const all = { ...real, ...options.ops };
    const draft = `${path}.${all.token()}.tmp`;
    try {
      await all.writeFile(draft, data, options.mode !== undefined ? { mode: options.mode } : {});
      await retried(() => all.rename(draft, path), options.waits ?? RENAME_WAITS_MS, all);
    } catch (err) {
      await all.removeTree(draft).catch(() => undefined);
      throw err;
    }
  };
  return { renameWithRetry, removeWithRetry, writeFileAtomic };
}
