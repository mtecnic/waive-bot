import { constants } from 'node:fs';
import { access, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { keepMeaningWhereChosen } from '../shared/meaning';
import { keepApprovalsInDm, Settings } from '../shared/settings';
import { renameWithRetry } from './fsRetry';
import { keepSheetTicks, withSheetTick } from './sheetTicks';
import type { SheetTick } from './sheetTicks';

let tempCounter = 0;

function errorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/**
 * Replaces `file` so that a crash or power loss leaves either the old or the
 * new content, never a truncated mix. The temp file lives in the same
 * directory because rename is only atomic within one filesystem.
 */
export async function writeFileAtomic(file: string, data: string): Promise<void> {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${basename(file)}.${process.pid}.${++tempCounter}.tmp`);
  try {
    const handle = await open(tmp, 'w', 0o600);
    try {
      await handle.writeFile(data, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(tmp, file);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
  // Persist the rename itself. Directories cannot be opened for sync on
  // Windows, and the data is already safe there, so failure is ignored.
  try {
    const dirHandle = await open(dir, 'r');
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    /* best effort */
  }
}

/**
 * Moves an unreadable file aside instead of deleting it, so the user (or a
 * support session) can still recover what was in it. Returns the new path.
 */
export async function quarantineFile(file: string): Promise<string> {
  for (let n = 1; ; n++) {
    const target = `${file}.bad-${n}`;
    try {
      await access(target, constants.F_OK);
    } catch {
      await renameWithRetry(file, target);
      return target;
    }
  }
}

/** Reads a file as UTF-8, or null when it does not exist. */
export async function readFileIfExists(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null;
    throw err;
  }
}

export type SettingsListener = (settings: Settings) => void;

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * `current` with the parts replaced that differ between `next` and `base`.
 * A part the two agree on was not touched by whoever made `next`, so it is
 * left as `current` has it. Where all three hold an object for a part, the
 * same is done inside it, part by part, however deep; a list is one part and
 * is taken or left whole.
 *
 * Going inside matters when two changes to the same top-level part follow
 * each other faster than the first one's answer comes back: a site added to
 * the browser's list and, a moment later, its "keep sign-ins" switch. The
 * second change was made from a copy that did not have the site yet. Taken
 * as a whole part it used to put the old, empty list back (seen in the
 * Windows end-to-end run).
 *
 * Exported for its test.
 */
export function mergeChangedParts(current: Settings, next: Settings, base: Settings): Settings {
  return mergeObjects(current as Record<string, unknown>, next as Record<string, unknown>, base as Record<string, unknown>) as Settings;
}

function mergeObjects(current: Record<string, unknown>, wanted: Record<string, unknown>, from: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...current };
  for (const key of new Set([...Object.keys(wanted), ...Object.keys(from)])) {
    if (JSON.stringify(wanted[key]) === JSON.stringify(from[key])) continue;
    if (wanted[key] === undefined) delete merged[key];
    else if (isPlainObject(wanted[key]) && isPlainObject(from[key]) && isPlainObject(current[key])) merged[key] = mergeObjects(current[key], wanted[key], from[key]);
    else merged[key] = wanted[key];
  }
  return merged;
}

export class SettingsStore {
  private readonly file: string;
  private current: Settings = Settings.parse({});
  private readonly listeners = new Set<SettingsListener>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly startupNotices: string[] = [];

  constructor(dir: string) {
    this.file = join(dir, 'settings.json');
  }

  /**
   * Things the user should be told once about how start-up went. Today: that
   * a settings file which could not be used was set aside, not deleted.
   */
  notices(): string[] {
    return [...this.startupNotices];
  }

  /**
   * Reads settings.json. A missing file yields defaults. A file that is not
   * JSON, or is JSON but does not fit the schema (including one written by a
   * newer version), is moved aside, never deleted and never rewritten; the
   * app starts with defaults and says so.
   */
  load(): Promise<Settings> {
    return this.enqueue(async () => {
      const raw = await readFileIfExists(this.file);
      if (raw === null) {
        this.current = Settings.parse({});
        return this.current;
      }
      let parsed: Settings | null = null;
      try {
        const result = Settings.safeParse(JSON.parse(raw));
        if (result.success) parsed = result.data;
      } catch {
        /* not JSON */
      }
      if (parsed === null) {
        const kept = await quarantineFile(this.file);
        this.startupNotices.push(
          `Your saved settings could not be read, so the app started with its default settings. Nothing was deleted: the old file was kept as "${basename(kept)}" in the app's data folder.`,
        );
        parsed = Settings.parse({});
      }
      this.current = parsed;
      return this.current;
    });
  }

  get(): Settings {
    return this.current;
  }

  /**
   * Replaces the whole of the settings: validates, persists, then publishes.
   * Rejects (and changes nothing) when `next` is invalid.
   *
   * Only for a caller that really means "the whole file is now this". A
   * caller that read the settings, changed a part and writes them back must
   * use `update`: writes wait their turn, so a value built from `get()` may
   * be older than a write that is still waiting, and writing it back whole
   * would undo that write.
   */
  set(next: unknown): Promise<Settings> {
    // Validate before queueing so an invalid call fails fast and never
    // delays or reorders valid writes.
    const result = Settings.safeParse(next);
    if (!result.success) return Promise.reject(result.error);
    const value = result.data;
    return this.enqueue(() => this.store(value));
  }

  /**
   * Changes the settings as they are at the moment the change is applied:
   * `change` is given what every earlier write left behind, never a copy
   * read before them. Two changes to different parts therefore both hold,
   * whichever was asked for first. Rejects (and changes nothing) when what
   * `change` returns is invalid or `change` throws. `change` must not wait
   * for anything and must have no effect of its own.
   */
  update(change: (current: Settings) => unknown): Promise<Settings> {
    return this.enqueue(() => {
      const result = Settings.safeParse(change(this.current));
      if (!result.success) return Promise.reject(result.error);
      return this.store(result.data);
    });
  }

  /**
   * What a page sends when it saves: the settings it wants (`next`) and the
   * settings it started from (`base`). Only the top-level parts the page
   * really changed are taken from it; every other part stays as it is here
   * now. The page's copy can be a moment behind (a mailbox this process has
   * just added, something a model server was just found to need), and saving
   * that copy whole used to delete what the page had not seen yet.
   */
  merge(next: unknown, base: unknown): Promise<Settings> {
    const wanted = Settings.safeParse(next);
    if (!wanted.success) return Promise.reject(wanted.error);
    const from = Settings.safeParse(base);
    if (!from.success) return Promise.reject(from.error);
    // A model for finding by meaning is chosen for the service as the page showed it. If that service has moved
    // since the page's copy was made, nobody said yes to where the memory would go now.
    return this.update((current) => keepMeaningWhereChosen(wanted.data, mergeChangedParts(current, wanted.data, from.data)));
  }

  /**
   * The owner's tick "Bots may add rows here without asking" for one spreadsheet (sheetTicks.ts). The one way such
   * a tick is ever set: `set`, `update` and `merge` can keep one or end it, whatever they are given. Called for the
   * owner's click on the connection's page. False when there is nothing to tick, and then nothing is saved.
   */
  tickSheet(tick: SheetTick): Promise<boolean> {
    return this.enqueue(async () => {
      const wanted = withSheetTick(this.current, tick);
      if (wanted === null) return false;
      await this.store(wanted, tick);
      return true;
    });
  }

  private async store(wanted: Settings, ticked?: SheetTick): Promise<Settings> {
    // Rules about what a save may leave behind are applied here, where every save passes, whoever asked for it.
    const value = keepSheetTicks(this.current, keepMeaningWhereChosen(this.current, keepApprovalsInDm(this.current, wanted)), ticked);
    await writeFileAtomic(this.file, `${JSON.stringify(value, null, 2)}\n`);
    this.current = value;
    for (const listener of [...this.listeners]) {
      try {
        listener(value);
      } catch (err) {
        // One faulty subscriber must not stop the others or fail the write.
        console.error('[settings] change listener failed', err);
      }
    }
    return value;
  }

  onChange(cb: SettingsListener): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
