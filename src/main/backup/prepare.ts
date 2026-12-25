import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, rmdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { DoAgain } from '../../shared/backup';
import { Settings } from '../../shared/settings';
import { removeWithRetry, renameWithRetry } from '../fsRetry';
import { writeFileAtomic } from '../settingsStore';
import type { Cipher } from '../vault';
import { digestOf } from './digest';
import { stamp } from './make';
import { MARKER_FILE, writeMarker } from './marker';
import type { RestorePlan } from './marker';
import { writeNote } from './notes';
import { mergeAgain } from './open';
import type { OpenedBackup } from './open';
import { applyPlaces } from './places';
import { shownAgain } from './shown';
import { restoredEntries } from './table';

/**
 * The last step in the running app, after the owner's "Replace what is on
 * this PC": the places they agreed to are put into the prepared settings, the
 * files of the bots' folders go where they belong, and the note for the next
 * start is written. What the app uses is still untouched when this is done.
 */

export interface PrepareDeps {
  dir: string;
  cipher: Cipher;
  now(): Date;
  /** The folder a bot would work in with these settings, or null when it would have none. */
  botFolder(settings: Settings, botId: string): string | null;
  log(message: string, err?: unknown): void;
}

const onAnotherDisk = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'EXDEV';

async function isFree(folder: string): Promise<boolean> {
  try {
    return (await readdir(folder)).length === 0;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return !existsSync(folder);
    return false;
  }
}

/** A name of its own beside `folder`, which is in use. */
function beside(folder: string, madeAt: string): string {
  const name = `${basename(folder)} (from the backup of ${madeAt.slice(0, 10)})`;
  for (let n = 1; ; n += 1) {
    const path = join(dirname(folder), n === 1 ? name : `${name} ${n}`);
    if (!existsSync(path)) return path;
  }
}

/** Puts a prepared folder to `to`, which is not there or empty. */
async function place(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  // An empty folder makes room. One that is not empty cannot be removed this way, whatever happened since it was looked at.
  await rmdir(to).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  });
  try {
    await renameWithRetry(from, to);
  } catch (err) {
    if (!onAnotherDisk(err)) throw err;
    // Another disk: copied beside the place first, so that a half copied folder never stands there.
    const part = `${to}.part`;
    try {
      await cp(from, part, { recursive: true, errorOnExist: true, force: false });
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
  const moved: { from: string; to: string }[] = [];
  try {
    const went: string[] = [];
    const stayed: string[] = [];
    for (const [index, inside] of opened.folders.entries()) {
      const from = join(opened.folder, 'bots', String(index));
      const bots = settings.bots.filter((bot) => inside.bots.includes(bot.id));
      const first = bots[0];
      if (inside.files === 0 || first === undefined) continue;
      // The files need a place. Where the owner agreed to none, that is the folder every bot has by default.
      const without = (bot: Settings['bots'][number], folder: { workspaceRoot?: string }): Settings['bots'][number] => {
        const { folderToChoose: _open, workspaceRoot: _was, ...rest } = bot;
        return { ...rest, ...folder };
      };
      const all = settings;
      const change = (folder: { workspaceRoot?: string }): Settings => ({ ...all, bots: all.bots.map((bot) => (inside.bots.includes(bot.id) ? without(bot, folder) : bot)) });
      let to = deps.botFolder(settings, first.id);
      if (to === null) to = deps.botFolder(change({}), first.id);
      // Not even that one can be used on this PC: the files stay in the backup, and the list says the folder is to be chosen.
      if (to === null) {
        stayed.push(first.name);
        continue;
      }
      const target = (await isFree(to)) ? to : beside(to, opened.manifest.madeAt);
      settings = change({ workspaceRoot: target });
      if (deps.botFolder(settings, first.id) === null) throw new Error('a folder beside the bot\'s own cannot be used');
      await place(from, target);
      moved.push({ from, to: target });
      went.push(`${bots.map((bot) => bot.name).join(', ')}: ${target}`);
    }
    if (went.length > 0) again = mergeAgain(again, [{ what: 'bot-files', names: went, count: went.length }]);
    if (stayed.length > 0) again = mergeAgain(again, [{ what: 'files-left-out', names: stayed, count: stayed.length }]);
    // A bot whose files were put in a folder has one, whatever was agreed to about the old one.
    const open = settings.bots.filter((bot) => bot.folderToChoose !== undefined);
    again = again.flatMap((item) => (item.what !== 'bot-folder' ? [item] : open.length === 0 ? [] : [{ what: item.what, names: open.map((bot) => `${bot.name}: ${bot.folderToChoose ?? ''}`), count: open.length }]));

    const all = shownAgain(mergeAgain(opened.contents.again, again));
    const before = freeName(deps.dir, now);
    await writeFileAtomic(join(fresh, 'settings.json'), `${JSON.stringify(Settings.parse(settings), null, 2)}\n`);
    await writeNote(fresh, { v: 1, outcome: 'done', madeAt: opened.manifest.madeAt, before, again: all, seen: false, logged: false });

    const entries: RestorePlan['entries'] = [];
    for (const { name } of restoredEntries()) entries.push({ name, digest: existsSync(join(fresh, name)) ? await digestOf(join(fresh, name)) : null });
    await writeMarker(deps.dir, { v: 1, id: opened.id, before, madeAt: opened.manifest.madeAt, preparedAt: now.toISOString(), direction: 'forward', entries }, deps.cipher);
    return { again: all, entries: entries.filter((entry) => entry.digest !== null).length };
  } catch (err) {
    await removeWithRetry(join(deps.dir, MARKER_FILE)).catch(() => undefined);
    // Only what was just put there goes back: nothing else was written.
    for (const { from, to } of moved.reverse()) await renameWithRetry(to, from).catch((failed: unknown) => deps.log('restore: a folder that was put in place could not be taken back', failed));
    throw err;
  }
}

/** The folder what is here now will be kept in. */
function freeName(dir: string, now: Date): string {
  const base = `before-restore-${stamp(now)}`;
  for (let n = 1; ; n += 1) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (!existsSync(join(dir, name))) return name;
  }
}
