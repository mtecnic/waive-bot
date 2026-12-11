/**
 * What this app's own append tool last wrote, by file. The folder watcher
 * looks here so that a bot adding a row to a table does not count as "a new
 * file arrived" and start the routine that added it, round and round.
 * Memory only: after a restart the watcher's saved state already holds the
 * file as it was left.
 */
const written = new Map<string, { size: number; mtimeMs: number }>();
const MAX = 2000;

export function noteOwnWrite(abs: string, stat: { size: number; mtimeMs: number }): void {
  if (written.size >= MAX) {
    const oldest = written.keys().next();
    if (!oldest.done) written.delete(oldest.value);
  }
  written.delete(abs);
  written.set(abs, { size: stat.size, mtimeMs: stat.mtimeMs });
}

/** True when the file is exactly as this app's own append left it. */
export function isOwnWrite(abs: string, stat: { size: number; mtimeMs: number }): boolean {
  const own = written.get(abs);
  return own !== undefined && own.size === stat.size && own.mtimeMs === stat.mtimeMs;
}
