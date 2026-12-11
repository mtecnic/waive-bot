/**
 * Host-wide locks, one per file. Two writers (two bots, a bot and a helper,
 * a bot and the undo button) never interleave on one file: the read of the
 * old content, the undo copy and the write all happen while the lock is held.
 * The earlier project took its lock around the disk write only, and two
 * parallel writes raced on the revision that was recorded after it.
 */
const tails = new Map<string, Promise<void>>();

/** Windows file names are case-insensitive, so `A.txt` and `a.txt` are one lock there. */
function keyOf(abs: string): string {
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/**
 * Runs `fn` while holding the lock for one file. Callers queue in the order
 * they asked; the lock is released when `fn` settles, whether it resolved or
 * threw. Not re-entrant: `fn` must not ask for the same file again.
 */
export function withFileLock<T>(abs: string, fn: () => Promise<T>): Promise<T> {
  const key = keyOf(abs);
  const before = tails.get(key) ?? Promise.resolve();
  const run = before.then(fn);
  // The queue's tail never rejects, so one failed writer does not fail the next.
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  tails.set(key, tail);
  void tail.then(() => {
    // Forget idle files, so the map holds only locks that are in use.
    if (tails.get(key) === tail) tails.delete(key);
  });
  return run;
}

/** How many files have a writer or a queue right now. For tests. */
export function heldFileLocks(): number {
  return tails.size;
}
