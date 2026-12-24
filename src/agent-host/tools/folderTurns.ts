import { realpath as fsRealpath } from 'node:fs/promises';
import { basename, dirname, join, posix, win32 } from 'node:path';

/**
 * Who may be writing in which folders at this moment, across all bots and conversations.
 *
 * A Git command that goes by a learned rule runs outside the protective container, and nobody sees it. Before it
 * starts, the main process reads the repository's settings, because a setting can name a program for Git to start.
 * Git reads them after that, some commands several times until they end (a fetch starts further Gits when the other
 * side has answered). Whatever else can write in that folder in the meantime could put a program there. So such a
 * command has the folder for itself: it begins when nothing else of a bot's is at work there, and nothing else
 * begins until it has ended.
 *
 * What counts as being at work is a tool call that can write in a folder, for as long as it runs. On Windows, the only
 * system with such commands, a program in the container ends with the call that started it: the container's helper
 * holds everything in one job object that is closed with it (native/waivebot-run). An add-on program in the container
 * goes on running, but in a folder of its own. Not seen from here: what runs outside the container and goes on after
 * its call (a coding program or a command line the owner allowed by hand can leave something running), an add-on
 * without the container, and what the owner does in the app or with programs of their own.
 */
export interface FolderUser {
  /** Two calls of one bot always count as being in the same place: they share its private home folder. */
  botId: string;
  /** Every folder the call may write in. Null: not known, which counts as everywhere. */
  folders: readonly string[] | null;
}

export interface FolderTurns {
  /** Before a call that may write: waits while a command has one of the folders for itself. Returns what ends it, or null when that took longer than `waitMs`. Rejects when `signal` fires first. */
  writing(user: FolderUser, waitMs: number, signal: AbortSignal): Promise<(() => void) | null>;
  /**
   * Waits until nobody else is at work in the folders and then holds them. Null when that took longer than
   * `waitMs`. Rejects when `signal` fires first.
   */
  alone(user: FolderUser, waitMs: number, signal: AbortSignal): Promise<(() => void) | null>;
}

interface Entry {
  botId: string;
  /** Null: could not be looked up, which counts as everywhere. */
  folders: readonly string[] | null;
  alone: boolean;
}

/** Also a path without a drive (`\shop`): no path of another system begins with a backslash. */
const WINDOWS_PATH = /^(?:[a-z]:[\\/]|\\|\/\/)/i;

function within(parent: string, child: string): boolean {
  const windows = WINDOWS_PATH.test(parent) || WINDOWS_PATH.test(child);
  const paths = windows ? win32 : posix;
  const rel = windows ? paths.relative(parent.toLowerCase(), child.toLowerCase()) : paths.relative(parent, child);
  // `..x` is a name like any other; only `..` as a whole step leads out.
  return !/^\.\.(?:[\\/]|$)/.test(rel) && !paths.isAbsolute(rel);
}

function meet(a: Entry, b: Entry): boolean {
  if (a.botId === b.botId || a.folders === null || b.folders === null) return true;
  const others = b.folders;
  return a.folders.some((mine) => others.some((theirs) => within(mine, theirs) || within(theirs, mine)));
}

export function createFolderTurns(realpath: (path: string) => Promise<string> = fsRealpath): FolderTurns {
  const at = new Set<Entry>();
  let waiting: (() => void)[] = [];

  /** The folder as it really is on disk: two bots may name the same one differently. One that is not there yet is where its parent is. */
  const real = async (folder: string): Promise<string> => {
    try {
      return await realpath(folder);
    } catch (err) {
      const parent = dirname(folder);
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || parent === folder) throw err;
      return join(await real(parent), basename(folder));
    }
  };
  const entryOf = async (user: FolderUser, alone: boolean): Promise<Entry> => {
    try {
      return { botId: user.botId, folders: user.folders === null ? null : await Promise.all(user.folders.map(real)), alone };
    } catch {
      return { botId: user.botId, folders: null, alone };
    }
  };
  const enter = (entry: Entry): (() => void) => {
    at.add(entry);
    return () => {
      if (!at.delete(entry)) return;
      const woken = waiting;
      waiting = [];
      for (const wake of woken) wake();
    };
  };
  /** Resolves at the next leaving (true) or when the time is up (false). */
  const change = (waitMs: number, signal: AbortSignal): Promise<boolean> =>
    new Promise((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        waiting = waiting.filter((other) => other !== wake);
      };
      const wake = (): void => (done(), resolve(true));
      const onAbort = (): void => (done(), reject(new Error('stopped while waiting for a folder')));
      const timer = setTimeout(() => (done(), resolve(false)), Math.max(0, waitMs));
      signal.addEventListener('abort', onAbort, { once: true });
      waiting.push(wake);
      if (signal.aborted) onAbort();
    });

  const take = async (user: FolderUser, alone: boolean, waitMs: number, signal: AbortSignal): Promise<(() => void) | null> => {
    const entry = await entryOf(user, alone);
    const until = performance.now() + waitMs;
    while ([...at].some((other) => (alone || other.alone) && meet(other, entry))) {
      const left = until - performance.now();
      if (left <= 0 || !(await change(left, signal))) return null;
    }
    return enter(entry);
  };
  return {
    writing: (user, waitMs, signal) => take(user, false, waitMs, signal),
    alone: (user, waitMs, signal) => take(user, true, waitMs, signal),
  };
}
