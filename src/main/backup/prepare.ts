import { existsSync } from 'node:fs';
import { cp, mkdir, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DoAgain } from '../../shared/backup';
import { Settings } from '../../shared/settings';
import { removeWithRetry, renameWithRetry } from '../fsRetry';
import { writeFileAtomic } from '../settingsStore';
import type { Cipher } from '../vault';
import { asideName, partOf, putAside } from './aside';
import { digestOf } from './digest';
import { stamp } from './make';
import { MARKER_FILE, writeMarker } from './marker';
import type { RestorePlan } from './marker';
import { writeNote } from './notes';
import { mergeAgain } from './open';
import type { OpenedBackup } from './open';
import { applyPlaces, NewFolders } from './places';
import { shownAgain, shownName } from './shown';
import { restoredEntries } from './table';

/**
 * The last step in the running app, after the owner's "Replace what is on
 * this PC": the places they ticked are put into the prepared settings, the
 * files of the bots' folders go into new folders made for them (places.ts,
 * `NewFolders`), and the note for the next start is written. What the app
 * uses is still untouched when this is done. The note is there, naming those
 * folders, before the first of them is.
 */

export interface PrepareDeps {
  dir: string;
  cipher: Cipher;
  now(): Date;
  log(message: string, err?: unknown): void;
}

const onAnotherDisk = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'EXDEV';

/** Puts a prepared folder to `to`, a name nothing has yet (`NewFolders`). Never into a folder that is there, whatever happened since. */
async function place(from: string, to: string): Promise<void> {
  // Made here first: that fails when there is something by that name after all.
  await mkdir(dirname(to), { recursive: true });
  await mkdir(to);
  await rmdir(to);
  try {
    await renameWithRetry(from, to);
  } catch (err) {
    if (!onAnotherDisk(err)) throw err;
    // Another disk: copied beside the place first, so that a half copied folder never stands there.
    const part = partOf(to);
    // Fails when there is one: what is copied into, and taken away when it does not work out, was made right here.
    await mkdir(part);
    try {
      await cp(from, part, { recursive: true });
      await renameWithRetry(part, to);
    } catch (failed) {
      await removeWithRetry(part).catch(() => undefined);
      throw failed;
    }
  }
}

/** Prepares everything for the next start. Throws, with nothing left behind, when any of it does not work out. */
export async function prepareRestore(deps: PrepareDeps, opened: OpenedBackup, accept: readonly string[]): Promise<{ again: DoAgain[]; entries: number }> {
  const fresh = join(opened.folder, 'new');
  const now = deps.now();
  // Only what was shown can be agreed to.
  const shown = new Set(opened.contents.places.rows.map((place) => place.id));
  const placed = applyPlaces(opened.settings, opened.offers, new Set(accept.filter((id) => shown.has(id))), opened.world);
  let { settings } = placed;
  let { again } = placed;
  const { id } = opened;
  const { madeAt } = opened.manifest;
  const before = freeName(deps.dir, now);
  const plan = { v: 1, id, before, madeAt, preparedAt: now.toISOString() } as const;
  /** What goes into a new folder, and the new folders nothing comes into. Worked out first, done after the note names them. */
  const toPlace: { from: string; to: string }[] = [];
  const toMake: string[] = [];
  const begun: { from: string | null; to: string }[] = [];
  try {
    const { world } = opened;
    const free = new NewFolders(world, opened.manifest.madeAt);
    const had = new Map(opened.settings.bots.map((bot) => [bot.id, bot.workspaceRoot ?? bot.folderToChoose]));
    const give = (botId: string, folder: { workspaceRoot: string } | { folderToChoose: string }): void => {
      settings = { ...settings, bots: settings.bots.map((bot) => (bot.id === botId ? { ...bot, ...folder } : bot)) };
    };
    const without = (botId: string): boolean => settings.bots.some((bot) => bot.id === botId && bot.workspaceRoot === undefined && bot.folderToChoose === undefined);
    const lists: Record<'bot-files' | 'files-left-out' | 'own-folder' | 'bot-folder', string[]> = { 'bot-files': [], 'files-left-out': [], 'own-folder': [], 'bot-folder': [] };
    // The files first, whatever was ticked: a bot that was given no folder on this PC works where its files are.
    for (const [index, inside] of opened.folders.entries()) {
      const bots = settings.bots.filter((bot) => inside.bots.includes(bot.id));
      const [first] = bots;
      if (inside.files === 0 || first === undefined) continue;
      const names = bots.map((bot) => shownName(bot.name)).join(', ');
      const to = free.next(first.id, true);
      if (to === null) {
        lists['files-left-out'].push(names);
        continue;
      }
      const from = join(opened.folder, 'bots', String(index));
      toPlace.push({ from, to });
      for (const bot of bots) if (without(bot.id)) give(bot.id, { workspaceRoot: to });
      lists['bot-files'].push(`${names}: ${to} (was ${inside.was})`);
    }
    for (const { id, name } of settings.bots) {
      if (!without(id)) continue;
      const was = had.get(id);
      const to = free.next(id);
      if (to === null) {
        if (was === undefined) continue;
        give(id, { folderToChoose: was });
        lists['bot-folder'].push(`${shownName(name)}: ${was}`);
        continue;
      }
      // The folder every bot has by default, and it is not there yet: the app makes it when the bot needs it.
      if (to !== world.defaultFolder(id)) {
        toMake.push(to);
        give(id, { workspaceRoot: to });
      } else if (was === undefined) continue;
      lists['own-folder'].push(`${shownName(name)}: ${to}${was !== undefined ? ` (was ${was})` : ''}`);
    }
    for (const what of ['bot-files', 'files-left-out', 'own-folder', 'bot-folder'] as const) if (lists[what].length > 0) again = mergeAgain(again, [{ what, names: lists[what], count: lists[what].length }]);

    // Before the first of them is there, so that a start after this was cut off knows what to move away.
    const folders = [...toPlace.map(({ to }) => to), ...toMake];
    const named = folders.length > 0 ? { folders } : {};
    if (folders.length > 0) await writeMarker(deps.dir, { ...plan, direction: 'placing', entries: restoredEntries().map(({ name }) => ({ name, digest: null })), ...named }, deps.cipher);
    for (const { from, to } of toPlace) {
      await place(from, to);
      begun.push({ from, to });
    }
    for (const to of toMake) {
      await mkdir(dirname(to), { recursive: true });
      await mkdir(to);
      begun.push({ from: null, to });
    }

    const all = shownAgain(mergeAgain(opened.contents.again, again));
    await writeFileAtomic(join(fresh, 'settings.json'), `${JSON.stringify(Settings.parse(settings), null, 2)}\n`);
    await writeNote(fresh, { v: 1, outcome: 'done', madeAt, before, again: all, seen: false, logged: false });

    const entries: RestorePlan['entries'] = [];
    for (const { name } of restoredEntries()) entries.push({ name, digest: existsSync(join(fresh, name)) ? await digestOf(join(fresh, name)) : null });
    await writeMarker(deps.dir, { ...plan, direction: 'forward', entries, ...named }, deps.cipher);
    return { again: all, entries: entries.filter((entry) => entry.digest !== null).length };
  } catch (err) {
    // Only what was just put there goes back: nothing else was written. On another disk it is a copy, and moved out of the way like after a restart.
    const left: string[] = [];
    for (const { from, to } of begun.reverse()) await (from === null ? rmdir(to) : renameWithRetry(to, from)).catch(() => left.push(to));
    if (left.length > 0) await putAside(deps.dir, before, left, { move: renameWithRetry, makeFolder: async (path) => void (await mkdir(path, { recursive: true, mode: 0o700 })) }, (path) => Promise.resolve(existsSync(path)), deps.log);
    // Last, because until then a start would have to do the same.
    await removeWithRetry(join(deps.dir, MARKER_FILE)).catch(() => undefined);
    throw err;
  }
}

/** The folder what is here now will be kept in. */
function freeName(dir: string, now: Date): string {
  const base = `before-restore-${stamp(now)}`;
  for (let n = 1; ; n += 1) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (!existsSync(join(dir, name)) && !existsSync(join(dir, asideName(name)))) return name;
  }
}
