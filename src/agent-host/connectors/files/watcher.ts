import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, stat } from 'node:fs/promises';
import nodePath from 'node:path';
import { z } from 'zod';
import type { FilesConnector } from '../../../shared/connectors';
import { connectorToolName, FILES_TOOL_READ } from '../../../shared/connectorTools';
import type { FireResult, Routine, RoutineEvent } from '../../../shared/routines';
import type { Settings } from '../../../shared/settings';
import type { Timers } from '../../../providers/types';
import type { Log } from '../../contracts';
import { dataNote } from '../../tools/guardrails';
import { isOwnWrite } from './ownWrites';
import { writeFileAtomic } from '../../fsRetry';

export interface FolderWatcherDeps {
  /** `<userData>/watch-folders`: which files were already seen (state.json, with a `version` field). */
  dir: string;
  settings(): Settings;
  routines: { list(): Promise<Routine[]>; fireEvent(routineId: string, event: RoutineEvent): Promise<FireResult> };
  /** Replaces the wait between two looks. Test builds only. */
  pollMs?: number;
  timers: Timers;
  now(): Date;
  log: Log;
}

export interface FolderWatcher {
  start(): void;
  stop(): void;
  /** One look at every watched folder now. Resolves with how many routines were started. */
  scanNow(): Promise<number>;
  onSettingsChanged(settings: Settings): void;
}

export const FOLDER_POLL_MS = 30_000;
/** Version of watch-folders/state.json. */
export const WATCH_STATE_VERSION = 1;
export const WATCH_STATE_FILE = 'state.json';

/** How far below a watched folder files are looked for, and how many are tracked per folder. */
const MAX_DEPTH = 4;
const MAX_FILES_PER_FOLDER = 5000;
/** New files acted on in one look at one folder. The rest wait for the next look; the routine's own rate cap does the real limiting. */
const MAX_FIRES_PER_SCAN = 25;
/** A file that has gone is remembered this long, so a drive that was unplugged and comes back does not look like new files. */
const FORGET_GONE_AFTER_MS = 30 * 24 * 3_600_000;

const FileState = z.object({
  size: z.number(),
  mtimeMs: z.number(),
  /** False while the file is still waiting to hold still for one look. */
  handled: z.boolean(),
  /** Epoch ms when it was first found missing. */
  goneSince: z.number().optional(),
});
type FileState = z.infer<typeof FileState>;
const FolderState = z.object({ since: z.string(), files: z.record(z.string(), FileState) });
type FolderState = z.infer<typeof FolderState>;
const StateFile = z.object({ version: z.literal(WATCH_STATE_VERSION), folders: z.record(z.string(), FolderState) });
type StateFile = z.infer<typeof StateFile>;

/** Names other programs give a file while they are still writing it. Such a file is not there yet. */
function unfinished(name: string): boolean {
  const lower = name.toLowerCase();
  return name.startsWith('.') || name.startsWith('~$') || lower.endsWith('.tmp') || lower.endsWith('.part') || lower.endsWith('.partial') || lower.endsWith('.crdownload') || lower.endsWith('.download');
}

const sizeWords = (bytes: number): string => (bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`);

/** What identifies one arrival: where the file is and what it looked like when it had settled. */
export function folderEventKey(connectorId: string, abs: string, file: { size: number; mtimeMs: number }): string {
  return `folder:${createHash('sha256').update(`${connectorId}\n${abs}\n${file.size}\n${file.mtimeMs}`, 'utf8').digest('hex')}`;
}

/**
 * Watches the folders of files connectors that a routine with a 'folder'
 * trigger names, and starts that routine once per new file (C4).
 *
 * It polls; nothing here depends on the operating system's change
 * notifications, which differ between systems and are lost on network
 * drives. The rules, in the order they matter:
 *
 * - The first look at a folder starts nothing. Whatever is already there
 *   was there before the owner asked to be told about new files.
 * - A file counts as arrived only when its size and time were the same on
 *   two looks in a row, so a file that is still being copied in is left
 *   alone until the copy is done. Names programs use while writing
 *   (`~$…`, `.tmp`, `.part`, `.crdownload`, hidden files) never count.
 * - One arrival starts a routine once. The event key is made from the
 *   file's place, size and time, and the scheduler refuses a key it has
 *   seen; what was handled is also kept in state.json across restarts.
 *   A file that another program replaces counts as a new arrival; a row
 *   this app's own append tool added does not.
 * - Links are not followed and are not files.
 * - A folder that cannot be opened is skipped for that look and its state
 *   is kept. Files that have gone are remembered for 30 days, so a drive
 *   that comes back does not start a run per file.
 *
 * The file's name is somebody else's text: it reaches the run inside the
 * data frame. The content is not passed at all; the bot reads it with the
 * connector's own read tool, if the owner gave it that tool.
 */
export function createFolderWatcher(deps: FolderWatcherDeps): FolderWatcher {
  const stateFile = nodePath.join(deps.dir, WATCH_STATE_FILE);
  const pollMs = Math.max(20, deps.pollMs ?? FOLDER_POLL_MS);
  let state: StateFile | null = null;
  let timer: unknown = null;
  let running = false;
  let queue: Promise<unknown> = Promise.resolve();

  const load = async (): Promise<StateFile> => {
    if (state !== null) return state;
    try {
      const parsed = StateFile.safeParse(JSON.parse(await readFile(stateFile, 'utf8')));
      if (parsed.success) {
        state = parsed.data;
        return state;
      }
      // A file from a version this build does not know, or a damaged one. Starting over means every folder gets
      // its first look again, which starts nothing: the safe direction.
      deps.log('watched folders: the saved state could not be used and was started afresh');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') deps.log('watched folders: the saved state could not be read and was started afresh', err);
    }
    state = { version: WATCH_STATE_VERSION, folders: {} };
    return state;
  };

  const save = async (next: StateFile): Promise<void> => {
    await mkdir(deps.dir, { recursive: true });
    await writeFileAtomic(stateFile, JSON.stringify(next));
  };

  /** Every ordinary file below `root`, by its path relative to it. Null when the folder cannot be opened. */
  const walk = async (root: string): Promise<Map<string, { abs: string; size: number; mtimeMs: number }> | null> => {
    const found = new Map<string, { abs: string; size: number; mtimeMs: number }>();
    const visit = async (dir: string, rel: string, depth: number): Promise<boolean> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return false;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (found.size >= MAX_FILES_PER_FOLDER) return true;
        if (entry.isSymbolicLink() || unfinished(entry.name)) continue;
        const abs = nodePath.join(dir, entry.name);
        const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`;
        if (entry.isDirectory()) {
          // A subfolder that cannot be opened hides only itself.
          if (depth < MAX_DEPTH) await visit(abs, relPath, depth + 1);
        } else if (entry.isFile()) {
          const info = await stat(abs).catch(() => null);
          if (info !== null) found.set(relPath, { abs, size: info.size, mtimeMs: info.mtimeMs });
        }
      }
      return true;
    };
    return (await visit(root, '', 0)) ? found : null;
  };

  const eventFor = (connector: FilesConnector, folderAlias: string, rel: string, file: { abs: string; size: number; mtimeMs: number }): RoutineEvent => {
    const shown = `${folderAlias}/${rel}`;
    const readTool = connectorToolName(connector.id, FILES_TOOL_READ);
    return {
      key: folderEventKey(connector.id, file.abs, file),
      label: `New file: ${shown}`.replace(/\s+/g, ' ').slice(0, 200),
      promptBlock: dataNote(`A new file arrived in a folder the user shares: ${shown} (${sizeWords(file.size)}). If you have the tool ${readTool}, use it with this path to read the file.`, 'a shared folder (the name of a file that arrived)').slice(0, 20_000),
    };
  };

  const scan = async (): Promise<number> => {
    const settings = deps.settings();
    let routines: Routine[];
    try {
      routines = await deps.routines.list();
    } catch (err) {
      deps.log('watched folders: the tasks could not be listed', err);
      return 0;
    }
    const byConnector = new Map<string, Routine[]>();
    for (const routine of routines) {
      if (routine.trigger.kind !== 'folder') continue;
      byConnector.set(routine.trigger.connectorId, [...(byConnector.get(routine.trigger.connectorId) ?? []), routine]);
    }
    const current = await load();
    const nowMs = deps.now().getTime();
    let started = 0;
    let dirty = false;
    const live = new Set<string>();

    for (const connector of settings.connectors) {
      if (connector.kind !== 'files' || !connector.enabled) continue;
      const watching = byConnector.get(connector.id);
      if (watching === undefined) continue;
      for (const folder of connector.folders) {
        const key = `${connector.id}\n${folder.path}`;
        live.add(key);
        let root: string;
        try {
          root = await realpath(folder.path);
        } catch {
          continue;
        }
        const files = await walk(root);
        // Not there right now (a drive that is unplugged): nothing is learned and nothing is forgotten.
        if (files === null) continue;
        const known = current.folders[key];
        if (known === undefined) {
          // The first look: everything that is here now is old news.
          const baseline: Record<string, FileState> = {};
          for (const [rel, file] of files) baseline[rel] = { size: file.size, mtimeMs: file.mtimeMs, handled: true };
          current.folders[key] = { since: deps.now().toISOString(), files: baseline };
          dirty = true;
          continue;
        }
        const alias = nodePath.basename(root) === '' ? 'Folder' : nodePath.basename(root);
        let fired = 0;
        for (const [rel, file] of files) {
          const seen = known.files[rel];
          if (seen === undefined) {
            known.files[rel] = { size: file.size, mtimeMs: file.mtimeMs, handled: false };
            dirty = true;
            continue;
          }
          const same = seen.size === file.size && seen.mtimeMs === file.mtimeMs;
          if (seen.goneSince !== undefined) {
            delete seen.goneSince;
            dirty = true;
          }
          if (!same) {
            // Changed since the last look. A row this app added itself is not an arrival; anything else has to
            // hold still for one look before it counts.
            known.files[rel] = { size: file.size, mtimeMs: file.mtimeMs, handled: isOwnWrite(file.abs, file) };
            dirty = true;
            continue;
          }
          if (seen.handled) continue;
          if (fired >= MAX_FIRES_PER_SCAN) continue;
          fired += 1;
          const suffix = nodePath.extname(rel).toLowerCase();
          const event = eventFor(connector, alias, rel, file);
          let retry = false;
          for (const routine of watching) {
            if (routine.trigger.kind !== 'folder' || !routine.enabled) continue;
            const wanted = routine.trigger.suffixes;
            if (wanted !== undefined && wanted.length > 0 && !wanted.some((entry) => entry.toLowerCase() === suffix)) continue;
            let result: FireResult;
            try {
              result = await deps.routines.fireEvent(routine.id, event);
            } catch (err) {
              deps.log(`watched folders: task ${routine.id} could not be started`, err);
              result = { state: 'unavailable' };
            }
            if (result.state === 'started' || result.state === 'queued') started += 1;
            // Not taken this time (the schedule is not running, or its waiting list is full): asked again at the
            // next look. The key is the same, so a routine that did take it is not started twice.
            if (result.state === 'unavailable') retry = true;
          }
          if (!retry) {
            seen.handled = true;
            dirty = true;
          }
        }
        for (const [rel, seen] of Object.entries(known.files)) {
          if (files.has(rel)) continue;
          if (seen.goneSince === undefined) {
            seen.goneSince = nowMs;
            dirty = true;
          } else if (nowMs - seen.goneSince > FORGET_GONE_AFTER_MS) {
            delete known.files[rel];
            dirty = true;
          }
        }
      }
    }
    // A folder nobody watches any more is forgotten; watched again later, it gets a first look again.
    for (const key of Object.keys(current.folders)) {
      if (!live.has(key)) {
        delete current.folders[key];
        dirty = true;
      }
    }
    if (dirty) {
      try {
        await save(current);
      } catch (err) {
        deps.log('watched folders: the state could not be saved', err);
      }
    }
    return started;
  };

  /** One look at a time, whoever asks. */
  const scanNow = (): Promise<number> => {
    const next = queue.then(scan, scan);
    queue = next.catch(() => undefined);
    return next.catch((err: unknown) => {
      deps.log('watched folders: a look failed', err);
      return 0;
    });
  };

  const schedule = (): void => {
    if (!running) return;
    timer = deps.timers.setTimeout(() => {
      timer = null;
      void scanNow().finally(schedule);
    }, pollMs);
  };

  return {
    start() {
      if (running) return;
      running = true;
      // The first look happens straight away, so folders get their baseline before anything can arrive unnoticed.
      void scanNow().finally(schedule);
    },
    stop() {
      running = false;
      if (timer !== null) deps.timers.clearTimeout(timer);
      timer = null;
    },
    scanNow,
    // Settings are read afresh at every look; nothing is cached that a change could make stale.
    onSettingsChanged: () => undefined,
  };
}
