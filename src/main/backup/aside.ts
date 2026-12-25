import { rmdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

/**
 * The files of the bots' folders are the one thing a restore puts outside the
 * data folder: into new folders where bots have theirs. A restore that is put
 * back must not leave them there, because a bot the owner had before may have
 * the same name, and would then work with files out of the backup.
 *
 * So the note about a restore (marker.ts) names those folders before anything
 * is put into them, and putting back moves them away: into a folder of their
 * own beside the one that keeps what this PC had. Nothing in them is deleted.
 * On another disk that would be a copy, which can take long and needs room at
 * a moment when no window is there yet: there they stay where they are, under
 * a name no bot has.
 */

/** Beside `before-restore-<time>`, with the same time. */
export const asideName = (before: string): string => before.replace(/^before-restore-/, 'from-backup-');

interface AsideOps {
  move(from: string, to: string): Promise<void>;
  makeFolder(path: string): Promise<void>;
}

/** Where files for `folder` are copied together first, when they come from another disk (prepare.ts). */
export const partOf = (folder: string): string => `${folder}.part`;

const elsewhere = (folder: string, before: string): string => `${folder} (not restored, ${before.replace(/^before-restore-/, '')})`;

/** Moves the folders of a restore that did not come to be out of the way. Can be cut off anywhere and done again. Says where they are now. */
export async function putAside(dir: string, before: string, folders: readonly string[], ops: AsideOps, there: (path: string) => Promise<boolean>, log: (message: string, err?: unknown) => void): Promise<string[]> {
  const aside = join(dir, asideName(before));
  const free = async (path: string): Promise<string> => {
    for (let n = 1; ; n += 1) {
      const name = n === 1 ? path : `${path} ${n}`;
      if (!(await there(name))) return name;
    }
  };
  for (const folder of folders.flatMap((path) => [path, partOf(path)])) {
    try {
      // One that was only made and never used goes: there is nothing in it.
      await rmdir(folder).catch(() => undefined);
      if (!(await there(folder))) continue;
      await ops.makeFolder(aside);
      await ops.move(folder, await free(join(aside, basename(folder)))).catch(async (err: unknown) => {
        if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
        await ops.move(folder, await free(elsewhere(folder, before)));
      });
    } catch (err) {
      // In use, say. What this PC had is back all the same, and the owner is told where these are.
      log('restore: a folder with files from the backup could not be moved away', err);
    }
  }
  await rmdir(aside).catch(() => undefined);
  return whereAside(dir, before, folders, there);
}

/** Where files out of the backup are, as far as they are anywhere. Also after a start that was cut off had moved them. */
export async function whereAside(dir: string, before: string, folders: readonly string[], there: (path: string) => Promise<boolean>): Promise<string[]> {
  const places = [join(dir, asideName(before)), ...folders.flatMap((path) => [path, partOf(path)]).flatMap((folder) => [folder, elsewhere(folder, before)])];
  const found: string[] = [];
  for (const place of places) if (await there(place).catch(() => false)) found.push(place);
  return found;
}
