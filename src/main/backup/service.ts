import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { AuditInput } from '../../shared/audit';
import { BACKUP_EXTENSION, BACKUP_TEXTS } from '../../shared/backup';
import type { BackupMade, BackupMakeReq, BackupMakeResult, BackupPhase, BackupSizes, BackupStatus, BackupStepResult, RestoreApplyReq, RestoredNote, RestoreOpenReq } from '../../shared/backup';
import type { Settings } from '../../shared/settings';
import { removeWithRetry } from '../fsRetry';
import { isInsidePath } from '../policy/protectedPaths';
import type { Cipher, Vault } from '../vault';
import { BackupError } from './format';
import type { BackupErrorCode } from './format';
import { makeBackup, measure } from './make';
import { MARKER_FILE, RESTORE_DIR } from './marker';
import { noteForWindow, readNote, writeNote } from './notes';
import { openBackup } from './open';
import type { OpenedBackup } from './open';
import { foldersOf } from './places';
import type { PcPlaces, PlaceWorld } from './places';
import { prepareRestore } from './prepare';
import { OpenedSecrets } from './secrets';
import { shownName } from './shown';

/**
 * Making a backup and restoring one, as the page sees it: one thing at a
 * time, its progress, and plain sentences when it does not work out. Files
 * are chosen in the system's own windows here in the main process; the page
 * is told their names and never names one itself.
 */

export interface BackupServiceDeps {
  /** The app's data folder. */
  dir: string;
  settings(): Settings;
  vault: Pick<Vault, 'exportEach' | 'noteReleased'>;
  cipher: Cipher;
  audit: { append(entry: AuditInput): Promise<unknown> };
  appVersion: string;
  here: PcPlaces;
  /** The folder a bot works in on this PC with these settings, or null when it has none that can be used. */
  botFolder(settings: Settings, botId: string): string | null;
  /** The folder a bot has when none was chosen for it. */
  defaultFolder(botId: string): string | null;
  /** Whether a folder may be given to a bot at all on this PC. */
  usableFolder(path: string): boolean;
  /** Where a path leads on this PC, or null where nothing is ever opened for a bot. */
  leadsTo(path: string): string | null;
  /** The system's windows. Null when the owner closed them. */
  pickTarget(name: string): Promise<string | null>;
  pickSource(): Promise<string | null>;
  onChanged(status: BackupStatus): void;
  /** Ends the app and starts it again. */
  restart(): void;
  now(): Date;
  log(message: string, err?: unknown): void;
}

export interface BackupService {
  status(): BackupStatus;
  sizes(): Promise<BackupSizes>;
  make(req: BackupMakeReq): Promise<BackupMakeResult>;
  choose(): Promise<BackupStepResult>;
  open(req: RestoreOpenReq): Promise<BackupStepResult>;
  apply(req: RestoreApplyReq): Promise<BackupStepResult>;
  /** Stops what is going on, as far as it can still be stopped. */
  cancel(): void;
  /** Puts away an opened backup. */
  discard(): Promise<void>;
  restored(): Promise<RestoredNote | null>;
  restoredSeen(): Promise<RestoredNote | null>;
  /** The secrets in the backup that is open. For the activity log alone, and gone as soon as it is put away. */
  openedSecrets(): readonly string[];
  /** Once per start: writes how the last restore went into the activity log and removes working files left behind. */
  started(): Promise<void>;
  /** The app is quitting: ends what is going on and waits until its files are gone. */
  stop(): Promise<void>;
}

const OPEN_WORDS: Readonly<Record<BackupErrorCode, string>> = {
  'not-a-backup': BACKUP_TEXTS.notABackup,
  'newer-format': BACKUP_TEXTS.newerFormat,
  'newer-app': BACKUP_TEXTS.newerFormat,
  password: BACKUP_TEXTS.password,
  damaged: BACKUP_TEXTS.damaged,
  contents: BACKUP_TEXTS.badContents,
  'too-large': BACKUP_TEXTS.tooLarge,
  cancelled: BACKUP_TEXTS.cancelled,
  'no-space': BACKUP_TEXTS.noSpace,
};

const codeOf = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
};
/** What the log may hold about a failure: never a path or a message made from the file. */
const kindOf = (err: unknown): string => (err instanceof BackupError ? err.code : codeOf(err) || (err instanceof Error ? err.name : typeof err));

const WRITE_CODES = new Set(['EACCES', 'EPERM', 'EROFS', 'EIO', 'EBUSY', 'ENOENT', 'ENOTDIR', 'EISDIR', 'EFBIG', 'EDQUOT', 'ENXIO', 'EEXIST', 'ENOTCONN', 'EINVAL', 'EUNKNOWN', 'UNKNOWN']);

/** `C:\...\name` or `/.../name`, with the ending of a backup. A name the owner confirmed in the window is never turned into that of another file that is there. */
function withEnding(path: string): string {
  if (path.toLowerCase().endsWith(`.${BACKUP_EXTENSION}`)) return path;
  const ended = `${path}.${BACKUP_EXTENSION}`;
  return existsSync(ended) ? path : ended;
}

export function createBackupService(deps: BackupServiceDeps): BackupService {
  let phase: BackupPhase = 'idle';
  let stopper: AbortController | null = null;
  let running: Promise<unknown> = Promise.resolve();
  let doneBytes = 0;
  let totalBytes = 0;
  let source: { path: string; name: string; bytes: number } | null = null;
  let opened: OpenedBackup | null = null;
  const inFile = new OpenedSecrets();
  let lastTold = 0;

  const status = (): BackupStatus => ({
    phase,
    doneBytes,
    totalBytes,
    ...(source !== null ? { chosen: { name: shownName(source.name), bytes: source.bytes } } : {}),
    ...(opened !== null ? { contents: opened.contents } : {}),
  });
  const tell = (): void => {
    lastTold = Date.now();
    deps.onChanged(status());
  };
  const progress = (done: number, total: number): void => {
    doneBytes = done;
    totalBytes = total;
    // Often enough for a bar that moves, and no more.
    if (Date.now() - lastTold >= 150) tell();
  };
  const record = (entry: Omit<AuditInput, 'kind'>): Promise<unknown> => deps.audit.append({ kind: 'backup', ...entry }).catch((err: unknown) => deps.log('backup: the activity log could not be written', kindOf(err)));

  /** Runs one thing, with nothing else beside it. `idle` again afterwards, unless it ends in a restart. */
  const alone = async <T>(as: BackupPhase, work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const control = new AbortController();
    stopper = control;
    phase = as;
    doneBytes = 0;
    totalBytes = 0;
    tell();
    const done = work(control.signal);
    running = done.catch(() => undefined);
    try {
      return await done;
    } finally {
      stopper = null;
      // `work` may have set it: from there on the app only restarts.
      if ((phase as BackupPhase) !== 'restarting') phase = 'idle';
      tell();
    }
  };
  const busy = { ok: false, message: BACKUP_TEXTS.busy } as const;
  const cancelled = { ok: false, cancelled: true, message: BACKUP_TEXTS.cancelled } as const;
  /** A window of the system is open, or something is going on. Taken before the first wait, so that two clicks are one. */
  let choosing = false;
  const taken = (): boolean => choosing || phase !== 'idle';

  const inData = (path: string): boolean => {
    const real = (folder: string): string => {
      try {
        return realpathSync(folder);
      } catch {
        return folder;
      }
    };
    return isInsidePath(path, deps.dir, deps.here.platform) || isInsidePath(real(dirname(path)), real(deps.dir), deps.here.platform);
  };

  const world = (there: PcPlaces): PlaceWorld => ({
    there,
    here: deps.here,
    kind: (path) => {
      try {
        return statSync(path).isDirectory() ? 'folder' : 'file';
      } catch {
        return null;
      }
    },
    taken: (path) => {
      try {
        return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
      } catch {
        return true;
      }
    },
    usable: (path) => deps.usableFolder(path),
    leadsTo: (path) => deps.leadsTo(path),
    defaultFolder: (botId) => deps.defaultFolder(botId),
    foldersHere: () => foldersOf(deps.settings().bots, deps.defaultFolder),
  });

  const putAway = async (): Promise<void> => {
    const old = opened;
    opened = null;
    inFile.forget();
    if (old !== null) await removeWithRetry(old.folder).catch((err: unknown) => deps.log('restore: a prepared folder could not be removed', err));
  };

  const makeWords = (err: unknown): string => {
    if (err instanceof BackupError) return err.code === 'no-space' ? BACKUP_TEXTS.noSpaceThere : err.code === 'too-large' ? BACKUP_TEXTS.tooLargeToMake : BACKUP_TEXTS.changing;
    if (codeOf(err) === 'ENOSPC') return BACKUP_TEXTS.noSpaceThere;
    return WRITE_CODES.has(codeOf(err)) ? BACKUP_TEXTS.writeFailed : BACKUP_TEXTS.changing;
  };

  const service: BackupService = {
    status,

    sizes: () => measure({ dir: deps.dir, settings: deps.settings, here: deps.here, botFolder: (id) => deps.botFolder(deps.settings(), id) }),

    async make({ password, botFiles }) {
      if (taken()) return busy;
      choosing = true;
      let target: string | null;
      try {
        const now = deps.now();
        const two = (n: number): string => String(n).padStart(2, '0');
        target = await deps.pickTarget(`waivebot-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}.${BACKUP_EXTENSION}`);
      } finally {
        choosing = false;
      }
      if (target === null) return cancelled;
      const path = withEnding(target);
      if (inData(path)) return { ok: false, message: BACKUP_TEXTS.insideData };
      return alone('making', async (signal): Promise<BackupMakeResult> => {
        try {
          const made: BackupMade = await makeBackup(
            { dir: deps.dir, settings: deps.settings, vault: deps.vault, appVersion: deps.appVersion, here: deps.here, botFolder: (id) => deps.botFolder(deps.settings(), id), now: deps.now, log: deps.log },
            { target: path, password, botFiles, signal, progress },
          );
          await record({
            action: 'backup',
            status: 'made',
            detail: `${made.bytes} bytes. Conversations: ${made.conversations}. Saved keys and passwords: ${made.secrets}.${made.botFiles !== undefined ? ` Files of bots: ${made.botFiles.files}.` : ' Without the files of bots.'}`,
          });
          return { ok: true, made };
        } catch (err) {
          if (signal.aborted) return cancelled;
          deps.log('backup: not made', kindOf(err));
          return { ok: false, message: makeWords(err) };
        }
      });
    },

    async choose() {
      if (taken()) return busy;
      choosing = true;
      try {
        const path = await deps.pickSource();
        if (path === null) return cancelled;
        const info = await stat(path).catch(() => null);
        if (info === null) return { ok: false, message: BACKUP_TEXTS.readFailed };
        if (!info.isFile()) return { ok: false, message: BACKUP_TEXTS.notABackup };
        await putAway();
        source = { path, name: basename(path), bytes: info.size };
        tell();
        return { ok: true };
      } finally {
        choosing = false;
      }
    },

    async open({ password }) {
      if (taken()) return busy;
      const from = source;
      if (from === null) return { ok: false, message: BACKUP_TEXTS.noFile };
      return alone('opening', async (signal): Promise<BackupStepResult> => {
        await putAway();
        try {
          opened = await openBackup(
            { dir: deps.dir, cipher: deps.cipher, appVersion: deps.appVersion, world, noteReleased: (value) => inFile.add(value), now: deps.now, log: deps.log },
            { source: from.path, password, signal, progress },
          );
          return { ok: true };
        } catch (err) {
          inFile.forget();
          if (signal.aborted) return cancelled;
          deps.log('restore: the backup could not be opened', kindOf(err));
          return { ok: false, message: err instanceof BackupError ? OPEN_WORDS[err.code] : codeOf(err) === 'ENOSPC' ? BACKUP_TEXTS.noSpace : BACKUP_TEXTS.readFailed };
        }
      });
    },

    async apply({ id, accept }) {
      if (taken()) return busy;
      const ready = opened;
      if (ready === null || ready.id !== id) return { ok: false, message: BACKUP_TEXTS.gone };
      return alone('restoring', async (): Promise<BackupStepResult> => {
        try {
          const { entries } = await prepareRestore({ dir: deps.dir, cipher: deps.cipher, now: deps.now, log: deps.log }, ready, accept);
          await record({ action: 'restore', status: 'prepared', detail: `A backup made ${ready.manifest.madeAt} by version ${ready.manifest.app}, ${entries} parts. It is put in place at the next start.` });
        } catch (err) {
          deps.log('restore: could not be prepared', err);
          return { ok: false, message: codeOf(err) === 'ENOSPC' ? BACKUP_TEXTS.noSpace : BACKUP_TEXTS.prepareFailed };
        }
        phase = 'restarting';
        tell();
        deps.restart();
        return { ok: true };
      });
    },

    cancel() {
      // Preparing the restart is short and is not cut in the middle.
      if (phase === 'making' || phase === 'opening') stopper?.abort();
    },

    async discard() {
      if (taken()) return;
      source = null;
      await putAway();
      tell();
    },

    openedSecrets: () => inFile.values(),

    async restored() {
      const note = await readNote(deps.dir);
      return note === null ? null : noteForWindow(deps.dir, note);
    },

    async restoredSeen() {
      const note = await readNote(deps.dir);
      if (note === null) return null;
      const seen = { ...note, seen: true };
      await writeNote(deps.dir, seen);
      return noteForWindow(deps.dir, seen);
    },

    async started() {
      const note = await readNote(deps.dir);
      if (note !== null && !note.logged) {
        await record(
          note.outcome === 'done'
            ? { action: 'restore', status: 'done', detail: `${note.madeAt !== undefined ? `The backup made ${note.madeAt}` : 'The backup'} is in place. All bots are paused.${note.before !== undefined ? ` What was here before is in ${note.before}.` : ''}` }
            : {
                action: 'restore',
                status: 'put-back',
                detail: `${note.before === undefined ? 'It did not work out. Everything is as it was before.' : `It was cut off and could not be finished. Some of what was here before is in ${note.before}.`}${note.files !== undefined ? ` Files of bots out of the backup are in ${note.files.join(', ')}.` : ''}`,
              },
        );
        await writeNote(deps.dir, { ...note, logged: true });
      }
      const folder = join(deps.dir, 'backup');
      for (const name of await readdir(folder).catch(() => [])) if (name.startsWith('work-')) await rm(join(folder, name), { recursive: true, force: true }).catch(() => undefined);
    },

    async stop() {
      service.cancel();
      await running;
      // A restore that was agreed to waits in its folder for the next start.
      if (phase !== 'restarting' && !existsSync(join(deps.dir, MARKER_FILE))) await removeWithRetry(join(deps.dir, RESTORE_DIR)).catch(() => undefined);
    },
  };
  return service;
}
