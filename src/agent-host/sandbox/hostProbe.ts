import { readlink, realpath } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { botFoldersNow } from './botFolders';
import { createProbe } from './interpreters';
import type { Probe } from './interpreters';
import { isInsideWin } from './winContainer';

/**
 * Looking for the owner's programs outside every container, under the owner's own account. Such a look starts
 * what it finds, and the owner's PATH may name a folder a bot works in (`node_modules\.bin`, `.venv\Scripts`):
 * a file the bot left there as `git.exe` must not be what is started. So nothing here starts a file before its
 * place was compared with the folders of all bots as they are at that moment, and one that lies in such a
 * folder is passed over for the next on PATH.
 */

/** Swapped in tests, and by a caller with a disk of its own. */
type Realpath = (path: string) => Promise<string>;

/** No system follows more links than this for one path. */
const MAX_LINKS = 64;

const pathsOf = (platform: NodeJS.Platform): typeof posix => (platform === 'win32' ? win32 : posix);

/** Whether `child` is `parent` or lies in it. Without a difference between upper and lower case on every system: some disks make none. */
function isWithin(parent: string, child: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return isInsideWin(child, parent);
  // Not by the Windows rules here: they read a backslash in a name as a separator, and "x\..\.." as the way out.
  const plain = (path: string): string => path.normalize('NFC').toLowerCase();
  const rel = posix.relative(plain(parent), plain(child));
  return rel === '' || (rel !== '..' && !rel.startsWith('../'));
}

/**
 * Every place the system passes on its way to this file: each folder and each link, one after the other. Where a
 * link leads in the end is not enough. One that leads through a bot's folder and out again (the `python` of an
 * environment is a link to the real one) can be turned by the bot between the look and the start.
 */
async function wayTo(path: string, platform: NodeJS.Platform, real: Realpath): Promise<string[] | null> {
  const paths = pathsOf(platform);
  const names = (text: string): string[] => text.split(platform === 'win32' ? /[\\/]/ : '/');
  // Windows takes "folder\.." out before it looks at the disk; elsewhere the way really leads through the folder.
  const written = platform === 'win32' ? win32.normalize(path) : path;
  const passed: string[] = [];
  let at = paths.parse(written).root;
  let left = names(written.slice(at.length));
  for (let links = 0; left.length > 0; ) {
    const [name = '', ...rest] = left;
    left = rest;
    if (name === '' || name === '.') continue;
    if (name === '..') {
      at = paths.dirname(at);
      continue;
    }
    const next = paths.join(at, name);
    passed.push(next);
    const target = await readlink(next).catch(() => null);
    if (target === null) {
      at = next;
      continue;
    }
    links += 1;
    if (links > MAX_LINKS) return null;
    // A folder on the way may be written in its short form (Windows: "PROJEC~1").
    passed.push(paths.join(await real(at).catch(() => at), name));
    const { root } = paths.parse(target);
    // "\folder" on Windows is on the same drive; anything else that is absolute names its own root.
    if (paths.isAbsolute(target)) at = root === '\\' || root === '/' ? paths.parse(at).root : root;
    left = [...names(target.slice(root.length)), ...left];
  }
  return passed;
}

/** How long a look waits for a bot's folder that said before where it is. A folder on this PC answers in less than one millisecond. */
const PLACE_WAIT_MS = 500;
/** How long it is not asked again after an answer that took longer. Each question holds one of the few threads Node reads files with. */
const PLACE_PAUSE_MS = 10_000;
const places = new Map<string, { last: string | null; asking: Promise<void> | null; answered: boolean; slow: boolean; notBefore: number }>();

/**
 * Where a bot's folder really is, asked every time. One on a network drive that is gone takes many seconds to say
 * so, and would hold up every command of every bot: then the last place it had counts until it answers. Null: it
 * has never been found anywhere.
 */
async function placeOf(dir: string): Promise<string | null> {
  const known = places.get(dir) ?? { last: null, asking: null, answered: false, slow: false, notBefore: 0 };
  places.set(dir, known);
  if (known.asking === null) {
    const began = Date.now();
    if (began < known.notBefore) return known.last;
    known.asking = realpath(dir)
      .then((place) => void (known.last = place))
      .catch(() => undefined)
      .finally(() => {
        const now = Date.now();
        Object.assign(known, { asking: null, answered: true, slow: false, notBefore: now - began > PLACE_WAIT_MS ? now + PLACE_PAUSE_MS : 0 });
      });
  }
  if (!known.answered) await known.asking;
  else if (!known.slow) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        known.slow = known.asking !== null;
        resolve();
      }, PLACE_WAIT_MS);
    });
    await Promise.race([known.asking, late]);
    clearTimeout(timer);
  }
  return known.last;
}

/** `liesOutside` for many places and the same folders. */
async function outsideOf(dirs: readonly string[], platform: NodeJS.Platform, disk?: Realpath): Promise<(path: string) => Promise<boolean>> {
  const resolve = disk ?? ((path: string) => realpath(path));
  const place = disk === undefined ? placeOf : (dir: string) => disk(dir).catch(() => null);
  const all = new Set([...dirs, ...(await Promise.all(dirs.map(place))).filter((real) => real !== null)]);
  return async (path) => {
    const real = await resolve(path).catch(() => null);
    const way = real === null || !pathsOf(platform).isAbsolute(path) ? null : await wayTo(path, platform, resolve);
    if (real === null || way === null) return false;
    const passed = [path, real, ...way];
    return ![...all].some((dir) => passed.some((place) => isWithin(dir, place, platform)));
  };
}

/**
 * Whether a place lies outside all of these folders: by its name, by where it really is, and by every link on the
 * way there. A place that cannot be looked up is not said to be outside.
 */
export async function liesOutside(path: string, dirs: readonly string[], platform: NodeJS.Platform = process.platform, disk?: Realpath): Promise<boolean> {
  return (await outsideOf(dirs, platform, disk))(path);
}

/** Whether the name of a place alone already puts it into one of these folders. Nothing is looked up. */
export function namedInside(path: string, dirs: readonly string[], platform: NodeJS.Platform): boolean {
  return dirs.some((dir) => isWithin(dir, path, platform));
}

/** Whether no bot can change what lies at this place, by the rules as they are now. Not known is no. */
export async function outsideBotFolders(path: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const dirs = await botFoldersNow();
  return dirs !== null && (dirs.length === 0 || (await liesOutside(path, dirs, platform)));
}

/**
 * The environment with the folders of the bots taken off PATH, for a program the app starts outside a container:
 * it looks other programs up there itself (`#!/usr/bin/env node`, or the `node` in a `claude.cmd`). Entries that
 * are no full path go too: they mean the folder the program happens to stand in. On Windows cmd.exe looks there
 * first in any case, before PATH, and a coding program stands in a bot's folder: the variable switches that off.
 *
 * Folders are looked at, not each file in them: a link the owner made in a good folder that leads to a program in
 * a bot's folder is not found here (`liesOutside` finds it where the app itself looks a program up).
 */
export async function withoutBotFolders(env: Record<string, string>, platform: NodeJS.Platform = process.platform): Promise<Record<string, string>> {
  const { delimiter, isAbsolute } = pathsOf(platform);
  const dirs = await botFoldersNow();
  const outside = dirs === null ? () => Promise.resolve(false) : dirs.length === 0 ? () => Promise.resolve(true) : await outsideOf(dirs, platform);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() !== 'PATH') {
      out[name] = value;
      continue;
    }
    const entries = value.split(delimiter).filter((dir) => isAbsolute(dir));
    const kept = await Promise.all(entries.map(outside));
    const path = entries.filter((_, at) => kept[at] === true).join(delimiter);
    // Elsewhere an empty PATH means "the folder it stands in", and none at all the system's own. On Windows a
    // missing one would be filled in with the app's own, which is the one that was just cleaned.
    if (path !== '' || platform === 'win32') out[name] = path;
  }
  if (platform === 'win32') out['NoDefaultCurrentDirectoryInExePath'] = '1';
  return out;
}

const hostProbes = new Map<string, Probe>();

/**
 * A probe over the host's own PATH. The only reader of the host environment besides `buildChildEnv`.
 *
 * One per PATH for the life of the process: a probe believes a program only after running it, and starting
 * PowerShell to find out that it starts takes seconds on Windows. Whoever asks second gets the first answer,
 * as long as the program still lies outside every bot's folder; that is looked at each time (`createProbe`). So
 * whoever needs the program asks again and does not keep the answer.
 */
export function createHostProbe(platform: NodeJS.Platform): Probe {
  const key = [platform, process.env['PATH'] ?? process.env['Path'] ?? '', process.env['PATHEXT'] ?? ''].join('\n');
  let probe = hostProbes.get(key);
  if (probe === undefined) {
    probe = createProbe({ platform, env: process.env, trusted: (file) => outsideBotFolders(file, platform), startEnv: (env) => withoutBotFolders(env, platform) });
    hostProbes.set(key, probe);
  }
  return probe;
}
