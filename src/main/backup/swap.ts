import { lstat, mkdir, open, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { SHOWN_NAMES } from '../../shared/backup';
import { removeWithRetry, renameWithRetry } from '../fsRetry';
import type { Cipher } from '../vault';
import { putAside, whereAside } from './aside';
import { digestOf } from './digest';
import { isGone } from './files';
import { isFresh, MARKER_FILE, readMarker, RESTORE_DIR, writeMarker } from './marker';
import type { RestorePlan } from './marker';
import { NOTE_PATH, writeNote } from './notes';

/**
 * Puts a prepared restore in place. This runs at the start of the app,
 * before anything else opens a file in the data folder, and it may be cut off
 * after any step: the next start goes on from there, or puts everything back.
 *
 * Three places take part: `restore/<id>/new/` with what comes (S), the data
 * folder itself (L), and `before-restore-<time>/` with what goes (B). Before
 * the first move the note is written once more with the list of what this PC
 * had. From that list and from where an entry is now follows what was done
 * with it, so no other journal is needed:
 *
 *   it was here, and is not in B:  it has not been moved yet
 *   something comes, and is in S:  it has not been put in place yet
 *
 * Every step is one rename inside one folder, which a file system does whole
 * or not at all. Nothing is deleted but the note, what was left of the
 * prepared folder, and an empty folder. The new folders for the bots' files
 * were filled by the running app; putting back moves them out of the way
 * (aside.ts).
 */

export interface SwapOps {
  /** Every step that changes something on the disk goes through one of these, so a test can stop at each of them. */
  move(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  mark(plan: RestorePlan): Promise<void>;
  makeFolder(path: string): Promise<void>;
  /** `left`: the folder that still has things of this PC in it, when they could not be moved back. `files`: where files out of the backup are. */
  note(outcome: 'put-back', plan: RestorePlan | null, left?: string, files?: readonly string[]): Promise<void>;
}

export interface SwapDeps {
  dir: string;
  cipher: Cipher;
  now(): Date;
  /** The system's own question, on a PC where the note cannot be proven: whether to carry out a restore, or to put one back that was cut off. */
  ask(what: 'restore' | 'put-back'): Promise<boolean>;
  log(message: string, err?: unknown): void;
  /** The folders bots have theirs in when none was chosen. Where the note cannot be proven, a folder it names is moved away only out of one of these. */
  botsFolders?: readonly string[];
  ops?: Partial<SwapOps>;
}

/**
 * 'none': there was nothing to do. 'done': the restore is in place. 'put-back': it is not, and everything is as it
 * was. 'stuck': neither way could be finished, so the data folder is a mixture and the app must not start with it;
 * the note stays, and the next start tries again.
 */
export type SwapResult = 'none' | 'done' | 'put-back' | 'stuck';

async function there(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    if (isGone(err)) return false;
    throw err;
  }
}

/** Has the disk keep the names in a folder. Windows does this by itself and does not allow it to be asked. */
async function settle(folder: string): Promise<void> {
  try {
    const handle = await open(folder, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // As good as this system gets.
  }
}

export async function finishRestore(deps: SwapDeps): Promise<SwapResult> {
  const { dir, cipher } = deps;
  const ops: SwapOps = {
    move: (from, to) => renameWithRetry(from, to, {}, [50, 100, 200, 400, 800, 1500, 3000]),
    remove: (path) => removeWithRetry(path),
    mark: (plan) => writeMarker(dir, plan, cipher),
    makeFolder: async (path) => {
      await mkdir(path, { recursive: true, mode: 0o700 });
    },
    note: (outcome, plan, left, files = []) => writeNote(dir, { v: 1, outcome, ...(plan !== null ? { madeAt: plan.madeAt } : {}), ...(left !== undefined ? { before: left } : {}), ...(files.length > 0 ? { files: files.slice(0, SHOWN_NAMES) } : {}), again: [], seen: false, logged: false }),
    ...deps.ops,
  };
  /** What was prepared and is of no use any more. That it cannot be removed is no reason not to start. */
  const tidy = async (): Promise<void> => {
    if (await there(join(dir, RESTORE_DIR)).catch(() => false)) await ops.remove(join(dir, RESTORE_DIR)).catch((err: unknown) => deps.log('restore: a prepared folder could not be removed', err));
  };

  const found = await readMarker(dir, cipher);
  if (found.kind === 'none') {
    // Left from a backup that was opened and never restored, or from a restore that is done.
    await tidy();
    return 'none';
  }
  /** The new folders of bots a note names, as far as it is believed about them. */
  const foldersOf = ({ folders = [] }: RestorePlan, proven: boolean): string[] => folders.filter((folder) => proven || deps.botsFolders?.includes(dirname(folder)) === true);
  const clearOf = (plan: RestorePlan, proven: boolean): Promise<string[]> => putAside(dir, plan.before, foldersOf(plan, proven), ops, there, deps.log);
  /** `files`: where files out of the backup are, when any had been put in their folders. */
  const refuse = async (plan: RestorePlan | null, why: string, files: readonly string[], begunIn?: string): Promise<SwapResult> => {
    deps.log(`restore: not carried out, ${why}`);
    // Cut off in the middle, and now not to be believed: nothing is moved, but the owner is told where the rest of it is.
    const left = begunIn !== undefined && (await there(join(dir, begunIn)).catch(() => false)) ? begunIn : undefined;
    await ops.note('put-back', plan, left, files).catch((err: unknown) => deps.log('restore: the note about it could not be written', err));
    await ops.remove(join(dir, MARKER_FILE));
    await tidy();
    return 'put-back';
  };
  /** Nothing is moved on the word of a note that is not believed. The owner is told where the files are. */
  const onlyTold = (plan: RestorePlan): Promise<string[]> => whereAside(dir, plan.before, foldersOf(plan, false), there);
  if (found.kind === 'refused') {
    const { claims } = found;
    return refuse(null, 'the note about it was not written by this app', claims === undefined ? [] : await onlyTold(claims), claims?.had === undefined ? undefined : claims.before);
  }

  let plan = found.plan;
  const prepared = join(dir, RESTORE_DIR, plan.id, 'new');
  const before = join(dir, plan.before);
  const S = (name: string): string => join(prepared, name);
  const L = (name: string): string => join(dir, name);
  const B = (name: string): string => join(before, name);

  const forward = async (): Promise<void> => {
    const had = new Set(plan.had);
    // What is still to be put in place has to be, to the byte, what the owner agreed to.
    for (const { name, digest } of plan.entries) {
      if (digest === null || !(await there(S(name)))) continue;
      if ((await digestOf(S(name))) !== digest) throw new Error('something in the prepared folder was changed');
    }
    await ops.makeFolder(before);
    for (const { name, digest } of plan.entries) {
      if (had.has(name) && !(await there(B(name)))) await ops.move(L(name), B(name));
      if (digest === null) continue;
      if (await there(S(name))) {
        if (await there(L(name))) throw new Error('something stands where the restore belongs');
        await ops.move(S(name), L(name));
      } else if (!(await there(L(name)))) throw new Error('something prepared is missing');
    }
    await settle(before);
    await settle(dir);
  };

  const back = async (): Promise<void> => {
    const had = new Set(plan.had);
    for (const { name, digest } of [...plan.entries].reverse()) {
      const old = await there(B(name));
      // What stands in its place is what the restore put there: nothing was here before, or that is in `before`.
      if (digest !== null && (old || !had.has(name)) && (await there(L(name)))) {
        if (await there(S(name))) {
          // Both are there. The app's own note is the one written below, by a start that was cut off right after it.
          if (name === NOTE_PATH[0]) await ops.remove(L(name));
          else {
            // Anything else was made by somebody else since. It is not the app's to delete, so it is kept with a name of its own.
            await ops.makeFolder(before);
            await ops.move(L(name), `${B(name)}.found`);
          }
        } else {
          await ops.makeFolder(prepared);
          await ops.move(L(name), S(name));
        }
      }
      if (old) await ops.move(B(name), L(name));
    }
    await settle(dir);
  };

  const putBack = async (): Promise<SwapResult> => {
    if (plan.direction !== 'back') {
      plan = { ...plan, direction: 'back' };
      // Without it (a full disk, say) this still goes back, and only a start that is cut off now would go forward again.
      await ops.mark(plan).catch((err: unknown) => deps.log('restore: could not note that it goes back', err));
    }
    try {
      await back();
      // Only goes when it is empty, which it is.
      await rmdir(before).catch(() => undefined);
      const files = await clearOf(plan, found.proven);
      await ops.note('put-back', plan, undefined, files).catch((err: unknown) => deps.log('restore: the note about it could not be written', err));
      await ops.remove(join(dir, MARKER_FILE));
    } catch (err) {
      deps.log('restore: could not be put back', err);
      return 'stuck';
    }
    await tidy();
    return 'put-back';
  };

  if (!found.proven && !(plan.direction === 'forward' && (await deps.ask('restore')))) {
    // Putting back moves files as well, so a note made by somebody else could use that way too: it is asked about like the other.
    const begun = plan.direction !== 'forward' || plan.had !== undefined;
    return begun && (await deps.ask('put-back')) ? putBack() : refuse(plan, 'the owner said no', await onlyTold(plan), begun ? plan.before : undefined);
  }
  if (plan.direction !== 'forward') return putBack();
  try {
    if (plan.had === undefined) {
      if (!isFresh(plan, deps.now())) return await refuse(plan, 'it was prepared too long ago', await clearOf(plan, found.proven));
      if (await there(before)) return await refuse(plan, 'the folder for what is here now exists already', await clearOf(plan, found.proven));
      for (const { name, digest } of plan.entries) if (digest !== null && !(await there(S(name)))) return await refuse(plan, 'something prepared is missing', await clearOf(plan, found.proven));
      const had: string[] = [];
      for (const { name } of plan.entries) if (await there(L(name))) had.push(name);
      plan = { ...plan, had };
      await ops.mark(plan);
    }
    await forward();
  } catch (err) {
    deps.log('restore: did not work out, putting everything back', err);
    return putBack();
  }
  // Empty when there was nothing on this PC before.
  await rmdir(before).catch(() => undefined);
  try {
    await ops.remove(join(dir, MARKER_FILE));
  } catch (err) {
    // With the note still there the next start finds everything in place and only removes the note. Nothing may be written until then.
    deps.log('restore: the note could not be removed', err);
    return 'stuck';
  }
  await settle(dir);
  await tidy();
  return 'done';
}
