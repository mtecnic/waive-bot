import { randomBytes } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { mkdir, open, readFile, rm, statfs, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { OUTBOX_SCHEMA_VERSION } from '../../agent-host/mail/outbox';
import { SCHEDULER_SCHEMA_VERSION } from '../../agent-host/scheduler/store';
import { LEVELS_TAKEN_BACK } from '../../shared/backup';
import type { BackupContents, DoAgain, PlaceOffer } from '../../shared/backup';
import { levelAtLeast } from '../../shared/sandbox';
import { Settings, SETTINGS_VERSION } from '../../shared/settings';
import { isNewerVersion } from '../../shared/updates';
import { removeWithRetry } from '../fsRetry';
import { Vault } from '../vault';
import type { Cipher, PortableSecret } from '../vault';
import { cleanFile, cleanSettings, isEdited, isSettled, settleFile } from './clean';
import { MAX_BOT_FILE_BYTES, MAX_DATA_FILE_BYTES, readContent } from './content';
import type { EntryTarget, Manifest } from './content';
import { settleOutbox, settleScheduler } from './databases';
import { walk } from './files';
import { BackupError, deriveKey, openChunks, readHeader } from './format';
import { RESTORE_DIR } from './marker';
import { NameBook } from './names';
import { packagesIn } from './packages';
import { NewFolders, offerPlaces } from './places';
import type { PlaceWorld } from './places';
import { fitAddresses } from './reach';
import { secretParts, travels } from './secrets';
import { chatsIn, localPrograms, shownAgain, shownLine, shownName, shownPlaces, startsIn, toldAgain } from './shown';
import { switchOff } from './switches';
import { partOf } from './table';

/**
 * Opens a backup and prepares a restore, without touching anything the app
 * uses: everything goes into a new folder of its own,
 * `<data folder>/restore/<id>/`, and is checked there. What cannot be read to
 * its very end, or holds anything the table does not name, is thrown away.
 */

export interface OpenDeps {
  dir: string;
  cipher: Cipher;
  appVersion: string;
  /** This PC, for the places the settings name. The other PC is in the backup. */
  world(there: PlaceWorld['there']): PlaceWorld;
  /** Every secret that passes. The activity log takes it out wherever it turns up, for as long as the backup is open. */
  noteReleased(value: string): void;
  now(): Date;
  log(message: string, err?: unknown): void;
}

export interface OpenRequest {
  source: string;
  password: string;
  signal: AbortSignal;
  progress(done: number, total: number): void;
}

export interface BotFolderInside {
  bots: string[];
  was: string;
  files: number;
  bytes: number;
}

/** A backup that was read to the end, checked, and lies ready. */
export interface OpenedBackup {
  id: string;
  /** Its folder in `restore/`; below it `new/` and `bots/<number>/`. */
  folder: string;
  manifest: Manifest;
  /** Cleaned, switched off and valid, with the places still as they were on the other PC. */
  settings: Settings;
  /** Every place in them, exactly as it is written there. `contents` has them as they are shown. */
  offers: PlaceOffer[];
  folders: BotFolderInside[];
  world: PlaceWorld;
  contents: BackupContents;
}

const SecretBody = z.object({ key: z.string().min(1).max(200), value: z.string().min(1).max(128 * 1024), boundTo: z.string().max(4096).optional() }).strict();

/** Room that stays free on the disk whatever is restored. */
const SPARE_BYTES = 256 * 1024 * 1024;

/** Puts lists of the same thing together, in the order they first came. */
export function mergeAgain(...lists: readonly (readonly DoAgain[])[]): DoAgain[] {
  const out = new Map<DoAgain['what'], DoAgain>();
  for (const item of lists.flat()) {
    const known = out.get(item.what);
    if (known === undefined) {
      out.set(item.what, item);
      continue;
    }
    const names = [...new Set([...(known.names ?? []), ...(item.names ?? [])])];
    const count = Math.max(known.count ?? 0, item.count ?? 0, names.length);
    out.set(item.what, { what: item.what, ...(names.length > 0 ? { names } : {}), ...(count > 0 ? { count } : {}) });
  }
  return [...out.values()];
}

export async function openBackup(deps: OpenDeps, req: OpenRequest): Promise<OpenedBackup> {
  const id = randomBytes(8).toString('hex');
  const folder = join(deps.dir, RESTORE_DIR, id);
  const file = await open(req.source, 'r');
  let kept = false;
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new BackupError('not-a-backup');
    const head = await readHeader(file, info.size);
    const free = await statfs(deps.dir).catch(() => null);
    if (free !== null && free.bavail * free.bsize < info.size + SPARE_BYTES) throw new BackupError('no-space');
    const key = await deriveKey(req.password, head.header);
    try {
      req.signal.throwIfAborted();
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const opened = await unpack(deps, req, id, folder, counted(openChunks(file, info.size, head, key), req, info.size));
      kept = true;
      return opened;
    } finally {
      key.fill(0);
    }
  } finally {
    await file.close();
    if (!kept) await removeWithRetry(folder).catch((err: unknown) => deps.log('restore: a prepared folder could not be removed', err));
  }
}

async function* counted(chunks: AsyncGenerator<Buffer>, req: OpenRequest, total: number): AsyncGenerator<Buffer> {
  let done = 0;
  for await (const chunk of chunks) {
    req.signal.throwIfAborted();
    done += chunk.length;
    req.progress(Math.min(done, total), total);
    yield chunk;
  }
}

/** Where a file goes that this PC has no place for: read and checked like any other, and kept nowhere. */
const nowhere = (after: (counts: boolean) => void): EntryTarget => ({
  write: () => Promise.resolve(),
  close: (counts) => Promise.resolve(after(counts)),
  abort: () => Promise.resolve(),
});

/** A new file, never one that is there, open for this app's owner alone. */
async function newFile(path: string, sync: boolean, after: (counts: boolean, bytes: number, sha256: string) => void): Promise<EntryTarget> {
  let out: FileHandle;
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    out = await open(path, 'wx', 0o600);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    // Taken already, by a name this disk takes for the same.
    if (code === 'EEXIST' || code === 'ENOTDIR' || code === 'EISDIR') throw new BackupError('contents');
    throw err;
  }
  let bytes = 0;
  return {
    async write(data) {
      let at = 0;
      while (at < data.length) at += (await out.write(data, at, data.length - at)).bytesWritten;
      bytes += data.length;
    },
    async close(counts, sha256) {
      if (counts && sync) await out.sync();
      await out.close();
      if (!counts) await rm(path);
      after(counts, bytes, sha256);
    },
    abort: () => out.close().catch(() => undefined),
  };
}

async function unpack(deps: OpenDeps, req: OpenRequest, id: string, folder: string, chunks: AsyncGenerator<Buffer>): Promise<OpenedBackup> {
  const fresh = join(folder, 'new');
  await mkdir(fresh, { mode: 0o700 });
  const book = new NameBook();
  const secrets: PortableSecret[] = [];
  let manifest: Manifest | null = null;
  let folders: BotFolderInside[] = [];
  let leftOut: string[] = [];
  let tooLong = 0;

  await readContent(chunks, {
    manifest(read) {
      const { layouts } = read;
      if (isNewerVersion(read.app, deps.appVersion) || layouts.settings > SETTINGS_VERSION || layouts.scheduler > SCHEDULER_SCHEMA_VERSION || layouts.outbox > OUTBOX_SCHEMA_VERSION) throw new BackupError('newer-app');
      manifest = read;
      folders = (read.folders ?? []).map((entry) => ({ bots: entry.bots, was: entry.was, files: 0, bytes: 0 }));
      return Promise.resolve();
    },
    async file(name, size) {
      const [kind = '', ...parts] = name.split('/');
      const below = parts.join('/');
      // The one place where names are judged: plain, written as the app writes them, and none twice.
      if (!book.add(name)) throw new BackupError('contents');
      const again = (counts: boolean): void => {
        if (!counts) book.forget(name);
      };
      if (kind === 'data' && partOf(below) !== null) {
        if (size > MAX_DATA_FILE_BYTES) throw new BackupError('too-large');
        return newFile(join(fresh, ...parts), true, (counts, _bytes, sha256) => {
          again(counts);
          // A kept file is called after its content, and the app relies on that wherever it opens one.
          if (counts && below.startsWith('attachments/quarantine/') && parts.at(-1) !== sha256) throw new BackupError('contents');
        });
      }
      const [number = '', ...inner] = parts;
      const home = /^(?:0|[1-9]\d?)$/.test(number) ? folders[Number(number)] : undefined;
      if (kind !== 'bots' || home === undefined || inner.length === 0) throw new BackupError('contents');
      if (size > MAX_BOT_FILE_BYTES) throw new BackupError('too-large');
      return newFile(join(folder, 'bots', number, ...inner), false, (counts, bytes) => {
        again(counts);
        if (counts) {
          home.files += 1;
          home.bytes += bytes;
        }
      }).catch((err: unknown) => {
        // How long a whole path may be differs from system to system. The other files are worth having without it.
        if ((err as NodeJS.ErrnoException).code !== 'ENAMETOOLONG') throw err;
        return nowhere((counts) => {
          again(counts);
          if (counts) tooLong += 1;
        });
      });
    },
    secret(body) {
      let parsed;
      try {
        parsed = SecretBody.parse(JSON.parse(body.toString('utf8')));
      } catch {
        throw new BackupError('contents');
      }
      body.fill(0);
      if (!travels(parsed.key)) return;
      deps.noteReleased(parsed.value);
      for (const value of secretParts(parsed.value)) deps.noteReleased(value);
      secrets.push({ key: parsed.key, value: parsed.value, ...(parsed.boundTo !== undefined ? { boundTo: parsed.boundTo } : {}) });
    },
    end(names) {
      leftOut = names;
    },
  });
  // From here on the whole file has been read and every check in it has passed.
  if (manifest === null) throw new BackupError('contents');
  const read: Manifest = manifest;

  const was = await settingsIn(fresh);
  const packages = await packagesIn(fresh);
  const clean = cleanSettings(was);
  const off = switchOff(clean.settings, new Set([...packages].flatMap(([name, says]) => (says === null ? [] : [name]))));
  // Last, so that nothing that is off already takes the room of something that is on.
  const { settings, addresses, again: noRoom } = fitAddresses(off.settings);
  const settled: DoAgain[] = [];
  const inside = (await walk(fresh, { max: Number.MAX_SAFE_INTEGER })).files.map((file) => file.path);
  const present = new Set(inside);
  const scheduler = present.has('scheduler/scheduler.sqlite') ? settleScheduler(join(fresh, 'scheduler', 'scheduler.sqlite'), deps.now()) : null;
  if (scheduler !== null) settled.push(...scheduler.again);
  settled.push(...(await cleanFiles(fresh, inside, (id) => scheduler?.names.get(id) ?? id)));
  if (present.has('mail/outbox.sqlite')) settled.push(...settleOutbox(join(fresh, 'mail', 'outbox.sqlite'), deps.now(), DRAFT_NOTE));

  // Locked again with this PC's own secure storage, before anything is said to be ready.
  const secretsKept = await deps.cipher.isAvailable();
  let stored = 0;
  if (secretsKept) stored = await new Vault(fresh, deps.cipher).importAll(secrets);
  secrets.length = 0;
  req.signal.throwIfAborted();

  const world = deps.world({ platform: read.system, home: read.home, documents: read.documents });
  const offers = offerPlaces(settings, world);
  const free = new NewFolders(world, read.madeAt);
  const contents: BackupContents = {
    id,
    madeAt: read.madeAt,
    system: read.system === 'win32' ? 'windows' : read.system === 'darwin' ? 'mac' : 'linux',
    appVersion: read.app,
    bots: settings.bots.map((bot, index) => {
      const had = was.bots[index]?.preset;
      return { name: shownName(bot.name), level: bot.preset, acts: levelAtLeast(bot.preset, 'auto'), ...(had !== undefined && had !== bot.preset && Object.hasOwn(LEVELS_TAKEN_BACK, had) ? { was: had as keyof typeof LEVELS_TAKEN_BACK } : {}) };
    }),
    conversations: [...present].filter((path) => /^sessions\/[^/]+\.jsonl$/.test(path)).length,
    mailboxes: settings.mail.mailboxes.length,
    secrets: stored,
    secretsKept,
    ...(read.folders !== undefined
      ? {
          botFiles: {
            files: folders.reduce((sum, entry) => sum + entry.files, 0),
            bytes: folders.reduce((sum, entry) => sum + entry.bytes, 0),
            folders: folders.flatMap((entry) => {
              const bots = settings.bots.filter((bot) => entry.bots.includes(bot.id));
              const [first] = bots;
              if (first === undefined || entry.files === 0) return [];
              const into = free.next(first.id, true);
              return [{ bots: bots.map((bot) => shownName(bot.name)), was: shownLine(entry.was), files: entry.files, bytes: entry.bytes, ...(into !== null ? { into: shownLine(into) } : {}) }];
            }),
          },
        }
      : {}),
    tasks: scheduler?.tasks ?? { total: 0, reminders: 0, on: [] },
    starts: startsIn(was, packages),
    chats: chatsIn(was),
    addresses,
    places: shownPlaces(offers),
    again: shownAgain(
      mergeAgain(
        noRoom,
        off.again,
        toldAgain(read.again),
        clean.again,
        localPrograms(settings),
        settled,
        tooLong > 0 ? [{ what: 'files-too-long', count: tooLong }] : [],
        secretsKept ? [] : [{ what: 'no-secrets' }],
        leftOut.length > 0 ? [{ what: 'secrets', names: leftOut, count: leftOut.length }] : [],
      ),
    ),
  };
  return { id, folder, manifest: read, settings, offers, folders, world, contents };
}

const DRAFT_NOTE = 'This waited for your yes on the other PC. Check there that it was not sent before you send it here.';

async function settingsIn(fresh: string): Promise<Settings> {
  try {
    return Settings.parse(JSON.parse(await readFile(join(fresh, 'settings.json'), 'utf8')));
  } catch {
    throw new BackupError('contents');
  }
}

/** Applies to the unpacked files what was applied when the backup was made, because a file made by something else is no way around it, and takes out the marks of a yes that are only named here. */
async function cleanFiles(fresh: string, files: readonly string[], taskName: (id: string) => string): Promise<DoAgain[]> {
  const again: DoAgain[] = [];
  for (const path of files) {
    if (!isEdited(path) && !isSettled(path)) continue;
    const file = join(fresh, ...path.split('/'));
    const clean = cleanFile(path, await readFile(file, 'utf8'));
    const settled = clean === null ? null : settleFile(path, clean, taskName);
    if (settled === null || settled.text === null) {
      await rm(file);
      continue;
    }
    again.push(...settled.again);
    await writeFile(file, settled.text, { mode: 0o600, flush: true });
  }
  return again;
}
