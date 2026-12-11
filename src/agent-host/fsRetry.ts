import { randomBytes } from 'node:crypto';
// The one place in this process that may call the system's rename: everything else goes through the retries below.
import { rename, rm, writeFile } from 'node:fs/promises';
import { createFsRetry } from '../shared/fsRetry';
import type { FileOps } from '../shared/fsRetry';

export { isBusyError, REMOVE_WAITS_MS, RENAME_WAITS_MS } from '../shared/fsRetry';
export type { AtomicWriteOptions, FileOps, RetryOps } from '../shared/fsRetry';

/** The real file calls of this process. */
export const REAL_RETRY_OPS: FileOps = {
  rename,
  removeTree: (path) => rm(path, { recursive: true, force: true }),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  writeFile: (path, data, options) => writeFile(path, data, options),
  token: () => randomBytes(6).toString('hex'),
};

/**
 * Renaming, removing and replacing files with the waits Windows needs when another program holds a file for
 * a moment. What each does, and why, is in src/shared/fsRetry.ts; this file only binds it to Node's file calls.
 */
export const { renameWithRetry, removeWithRetry, writeFileAtomic } = createFsRetry(REAL_RETRY_OPS);
