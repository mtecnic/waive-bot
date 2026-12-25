import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, stat, statfs } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { OUTBOX_SCHEMA_VERSION } from '../../agent-host/mail/outbox';
import { SCHEDULER_SCHEMA_VERSION } from '../../agent-host/scheduler/store';
import type { BackupMade, BackupSizes, DoAgain } from '../../shared/backup';
import { SETTINGS_VERSION } from '../../shared/settings';
import type { Settings } from '../../shared/settings';
import { removeWithRetry, renameWithRetry } from '../fsRetry';
import { isInsidePath } from '../policy/protectedPaths';
import type { PortableSecret, Vault } from '../vault';
import { cleanFile, cleanSettings, isEdited } from './clean';
import { ContentWriter, MAX_BOT_FILE_BYTES, MAX_DATA_FILE_BYTES, MAX_ENTRIES } from './content';
import { copyDatabase, draftAttachments } from './databases';
import { isGone, openPlain, pour, SMALL_BYTES, TRIES, unchanged, walk, wholeLines } from './files';
import { BackupError, deriveKey, newHeader, SealingWriter } from './format';
import { NameBook, spelled } from './names';
import type { PcPlaces } from './places';
import { secretOwner, secretParts, travels } from './secrets';
import { DATA_TABLE, partOf } from './table';

/**
 * Makes a backup while the app is running.
 *
 * The agent host is neither paused nor asked. It writes its files in ways
 * that survive being cut off at any moment (a file is replaced in one step, a
 * transcript only grows by whole lines, a database keeps itself), because the
 * app has to come up again after a power cut. This reads them under the same
 * rule: a small file in one go, a transcript up to its last complete line and
 * after the notes that stand beside it, a database through SQLite's own copy.
 * What is in the backup is what this PC would have found after a power cut at
 * that moment, and the first start after a restore puts it right the same way.
 */

export interface MakeDeps {
  /** The app's data folder. */
  dir: string;
  settings(): Settings;
  vault: Pick<Vault, 'exportEach' | 'noteReleased'>;
  appVersion: string;
  here: PcPlaces;
  /** The folder a bot works in on this PC, or null when it has none that can be used. */
  botFolder(botId: string): string | null;
  now(): Date;
  log(message: string, err?: unknown): void;
}

export interface MakeRequest {
  /** Where the owner chose to save it. */
  target: string;
  password: string;
  botFiles: boolean;
  signal: AbortSignal;
  progress(done: number, total: number): void;
}

/** `20261225-143005`, in local time: part of folder names the owner may look for. */
export function stamp(at: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`;
}

const HASH = /[0-9a-f]{64}/g;

/** Collects everything that looks like the name of a kept file from text that goes by in parts. */
class HashFinder {
  readonly found = new Set<string>();
  private carry = '';

  feed(data: Uint8Array | string): void {
    const text = this.carry + (typeof data === 'string' ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('latin1'));
    for (const match of text.matchAll(HASH)) this.found.add(match[0]);
    this.carry = text.slice(-63);
  }

  /** The next file begins: a name does not reach from one file into the next. */
  break(): void {
    this.carry = '';
  }
}

interface BotFolder {
  bots: string[];
  path: string;
}

/** The folders of all bots, each once however many bots share it, and none that lies inside another of them. */
function botFolders(deps: Pick<MakeDeps, 'settings' | 'botFolder' | 'here'>): BotFolder[] {
  const folders: BotFolder[] = [];
  for (const bot of deps.settings().bots) {
    const path = deps.botFolder(bot.id);
    if (path === null) continue;
    const same = folders.find((folder) => isInsidePath(folder.path, path, deps.here.platform) && isInsidePath(path, folder.path, deps.here.platform));
    if (same !== undefined) same.bots.push(bot.id);
    else folders.push({ bots: [bot.id], path });
  }
  return folders;
}

/** What of a bot's folder is passed over: folders of other bots inside it (they come on their own) and the backup being written. */
function skipIn(folder: BotFolder, all: readonly BotFolder[], target: string | null): (abs: string) => boolean {
  const others = new Set(all.filter((other) => other !== folder).map((other) => other.path));
  return (abs) => others.has(abs) || (target !== null && (abs === target || abs === partFile(target)));
}

const partFile = (target: string): string => `${target}.part`;

/** About how large a backup would be, for the page: looked at without reading any file. */
export async function measure(deps: Pick<MakeDeps, 'dir' | 'settings' | 'botFolder' | 'here'>, signal?: AbortSignal): Promise<BackupSizes> {
  let dataBytes = 0;
  for (const file of await dataFiles(deps.dir, signal)) dataBytes += file.bytes;
  const folders = botFolders(deps);
  const botFiles = { files: 0, bytes: 0 };
  for (const folder of folders) {
    const seen = await walk(folder.path, { max: MAX_ENTRIES, skip: skipIn(folder, folders, null), ...(signal !== undefined ? { signal } : {}) }).catch(() => null);
    if (seen === null) continue;
    botFiles.files += seen.files.length;
    botFiles.bytes += seen.bytes;
  }
  return { dataBytes, botFiles };
}

interface DataFile {
  /** In the data folder, with forward slashes. */
  path: string;
  bytes: number;
}

/** Files whose name is as the app writes it come first, so that one that only looks like it cannot take its place. */
function rightFirst<T extends { path: string }>(files: readonly T[], below: string): T[] {
  const right = files.map((file) => spelled(`${below}${file.path}`) === `${below}${file.path}`);
  return [...files.filter((_, at) => right[at]), ...files.filter((_, at) => !right[at])];
}

/** Every file of the data folder the table puts in a backup, transcripts after the notes beside them. */
async function dataFiles(dir: string, signal?: AbortSignal): Promise<DataFile[]> {
  const out: DataFile[] = [];
  for (const row of DATA_TABLE) {
    if (row.parts.length === 0 || row.name === 'settings.json') continue;
    const seen = await walk(join(dir, row.name), { max: MAX_ENTRIES, ...(signal !== undefined ? { signal } : {}) });
    const files = seen.files.map((file) => ({ path: `${row.name}/${file.path}`, bytes: file.bytes })).filter((file) => partOf(file.path) !== null);
    const last = (file: DataFile): number => (partOf(file.path)?.how === 'lines' ? 1 : 0);
    out.push(...rightFirst(files, 'data/').sort((a, b) => last(a) - last(b)));
  }
  return out;
}

/** What the owner will have to do again on the other PC because it is not in the backup, as far as this PC has any of it. What the settings say is worked out where it is opened. */
function notCarried(dir: string): DoAgain[] {
  const here = (...parts: string[]): boolean => existsSync(join(dir, ...parts));
  return [
    ...(here('approvals', 'grants.json') || here('approvals', 'learned.json') || here('approvals', 'inbox.json') ? [{ what: 'permissions' as const }] : []),
    ...(here('trust', 'folders.json') ? [{ what: 'trusted-folders' as const }] : []),
    ...(here('Partitions') ? [{ what: 'browser' as const }] : []),
    ...(here('relay', 'state.json') ? [{ what: 'devices' as const }] : []),
  ];
}

/** Writes the backup beside the place the owner chose and puts it there once it is whole. A backup that did not work out leaves no file. */
export async function makeBackup(deps: MakeDeps, req: MakeRequest): Promise<BackupMade> {
  const { signal } = req;
  const madeAt = deps.now();
  const work = join(deps.dir, 'backup', `work-${randomBytes(6).toString('hex')}`);
  const part = partFile(req.target);
  await mkdir(work, { recursive: true, mode: 0o700 });
  let made = false;
  try {
    const settings = deps.settings();
    const clean = cleanSettings(settings);
    const files = await dataFiles(deps.dir, signal);
    const folders = req.botFiles ? botFolders(deps) : [];
    const walked = [];
    for (const folder of folders) walked.push(await walk(folder.path, { max: MAX_ENTRIES, skip: skipIn(folder, folders, req.target), signal }));
    let total = files.reduce((sum, file) => sum + file.bytes, 0) + walked.reduce((sum, folder) => sum + folder.bytes, 0);
    const free = await statfs(dirname(req.target)).catch(() => null);
    if (free !== null && free.bavail * free.bsize < total) throw new BackupError('no-space');
    let done = 0;
    req.progress(0, total);

    const { header, bytes: head } = newHeader();
    const key = await deriveKey(req.password, header);
    signal.throwIfAborted();
    // A file left over from an attempt that was cut off is replaced; the place itself is only written to at the end.
    await removeWithRetry(part);
    const out = await open(part, 'wx', 0o600);
    try {
      let size = 0;
      const put = async (data: Uint8Array): Promise<void> => {
        signal.throwIfAborted();
        let at = 0;
        while (at < data.length) at += (await out.write(data, at, data.length - at)).bytesWritten;
        size += data.length;
      };
      await put(head);
      const sealed = new SealingWriter(key, header, head, put);
      const content = new ContentWriter(sealed);
      const book = new NameBook();
      const hashes = new HashFinder();
      const leftOut: string[] = [];
      let conversations = 0;

      await content.manifest({
        v: 1,
        madeAt: madeAt.toISOString(),
        app: deps.appVersion,
        system: deps.here.platform === 'win32' ? 'win32' : deps.here.platform === 'darwin' ? 'darwin' : 'linux',
        home: deps.here.home,
        documents: deps.here.documents,
        layouts: { settings: SETTINGS_VERSION, scheduler: SCHEDULER_SCHEMA_VERSION, outbox: OUTBOX_SCHEMA_VERSION },
        ...(req.botFiles ? { folders: folders.map((folder) => ({ bots: folder.bots, was: folder.path })) } : {}),
        again: [...notCarried(deps.dir), ...clean.again],
      });
      await content.file('data/settings.json', Buffer.from(`${JSON.stringify(clean.settings, null, 2)}\n`, 'utf8'));

      // Secrets: one at a time out of the vault and into the locked file. None of them touches the disk in any other form.
      let secrets = 0;
      const unreadable = await deps.vault.exportEach(
        async (secret: PortableSecret) => {
          signal.throwIfAborted();
          for (const value of secretParts(secret.value)) deps.vault.noteReleased(value);
          const body = Buffer.from(JSON.stringify(secret), 'utf8');
          await content.secret(body);
          body.fill(0);
          secrets += 1;
        },
        (name) => !travels(name),
      );
      const secretsLeftOut = [...new Set(unreadable.map((name) => secretOwner(settings, name)))];

      const step = (bytes: number): void => {
        done += bytes;
        req.progress(Math.min(done, total), total);
      };

      const dataFile = async (path: string): Promise<void> => {
        const name = spelled(`data/${path}`);
        const kept = name.slice('data/'.length);
        // One no other PC could have, or one a restore would refuse. The rest is worth having without it.
        if (!book.add(name)) {
          leftOut.push(path);
          return;
        }
        const how = partOf(path)?.how ?? 'copy';
        const source = how === 'sqlite' ? join(work, basename(path)) : join(deps.dir, ...path.split('/'));
        if (how === 'sqlite') {
          await copyDatabase(join(deps.dir, ...path.split('/')), source);
          if (path === 'mail/outbox.sqlite') hashes.feed(draftAttachments(source));
        }
        if (await one(content, source, name, how, isEdited(kept) ? (text) => cleanFile(kept, text) : null, path.startsWith('attachments/') ? null : hashes, signal)) {
          if (/^sessions\/[^/]+\.jsonl$/.test(path)) conversations += 1;
        }
        hashes.break();
      };

      for (const file of files) {
        // Kept files come last, once it is known which of them anything refers to.
        if (file.path.startsWith('attachments/')) continue;
        await dataFile(file.path);
        step(file.bytes);
      }
      for (const file of files) {
        if (!file.path.startsWith('attachments/quarantine/')) continue;
        if (hashes.found.has(basename(file.path))) await dataFile(file.path);
        step(file.bytes);
      }
      const owners = await ownersOf(deps.dir, hashes.found);
      if (owners !== null) await content.file('data/attachments/owners.json', owners);

      // The activity log as a record. Its note of where it ends is read first, so the log is never behind it.
      const record = `data/audit-earlier/${stamp(madeAt)}`;
      for (const [file, how] of [['audit.head.json', 'copy'], ['audit.jsonl', 'lines']] as const) await one(content, join(deps.dir, 'audit', file), `${record}/${file}`, how, null, null, signal);

      const bots = { files: 0, bytes: 0 };
      for (const [index, folder] of folders.entries()) {
        const seen = walked[index];
        if (seen === undefined) continue;
        leftOut.push(...seen.passedOver);
        for (const file of rightFirst(seen.files, `bots/${index}/`)) {
          // Under the name the app itself goes by where it is one of those: `agents.md` is that file on Windows and on a Mac.
          const name = spelled(`bots/${index}/${file.path}`);
          // A name another system cannot have, or one that would fall together with another there.
          const taken = file.bytes <= MAX_BOT_FILE_BYTES && book.add(name) && (await one(content, join(folder.path, ...file.path.split('/')), name, 'copy', null, null, signal, true).catch((err: unknown) => {
            if (signal.aborted || (err as NodeJS.ErrnoException).code === undefined || (err as NodeJS.ErrnoException).code === 'ENOSPC') throw err;
            return false;
          }));
          if (taken) {
            bots.files += 1;
            bots.bytes += file.bytes;
          } else leftOut.push(file.path);
          step(file.bytes);
        }
      }

      await content.end(secretsLeftOut);
      await sealed.end();
      await out.sync().catch((err: NodeJS.ErrnoException) => {
        // Some network folders do not know this request. Anything else means that the file did not get there whole.
        if (!['EINVAL', 'ENOSYS', 'ENOTSUP', 'EPERM'].includes(err.code ?? '')) throw err;
      });
      total = done;
      req.progress(total, total);
      await out.close();
      signal.throwIfAborted();
      await renameWithRetry(part, req.target);
      made = true;
      return {
        name: basename(req.target),
        bytes: size,
        conversations,
        secrets,
        ...(req.botFiles ? { botFiles: bots } : {}),
        leftOut: { names: leftOut.slice(0, 20), count: leftOut.length },
        secretsLeftOut,
      };
    } finally {
      key.fill(0);
      await out.close().catch(() => undefined);
    }
  } finally {
    if (!made) await removeWithRetry(part).catch((err: unknown) => deps.log('backup: an unfinished file could not be removed', err));
    await removeWithRetry(work).catch((err: unknown) => deps.log('backup: working files could not be removed', err));
  }
}

/** One file into the backup. False when it was not there (any more), or kept changing (`mayFail`; otherwise that is an error). */
async function one(content: ContentWriter, source: string, name: string, how: 'copy' | 'lines' | 'sqlite', edit: ((text: string) => string | null) | null, hashes: HashFinder | null, signal: AbortSignal, mayFail = false): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    signal.throwIfAborted();
    let file;
    try {
      file = await openPlain(source);
    } catch (err) {
      if (isGone(err)) return false;
      throw err;
    }
    try {
      const before = await file.stat();
      if (!before.isFile()) return false;
      if (before.size > MAX_DATA_FILE_BYTES && !mayFail) throw new BackupError('too-large');
      const size = how === 'lines' ? await wholeLines(file, before.size) : before.size;
      // A file of lines only grows, so what was there when it was opened stays as it is.
      const steady = async (): Promise<boolean> => how === 'lines' || unchanged(before, await file.stat());
      if (size <= SMALL_BYTES) {
        const parts: Buffer[] = [];
        await pour(file, size, (data) => {
          parts.push(Buffer.from(data));
          return Promise.resolve();
        });
        let body: Buffer = Buffer.concat(parts);
        if (body.length === size && (await steady())) {
          if (edit !== null) {
            const text = edit(body.toString('utf8'));
            if (text === null) return false;
            body = Buffer.from(text, 'utf8');
          }
          hashes?.feed(body);
          await content.file(name, body);
          return true;
        }
      } else {
        // The files that are edited on the way are small by nature. One that is not has something wrong with it.
        if (edit !== null) return false;
        const whole = await content.stream(name, size, async (put) => {
          await pour(
            file,
            size,
            async (data) => {
              hashes?.feed(data);
              await put(data);
            },
            signal,
          );
          return steady();
        });
        if (whole) return true;
      }
    } finally {
      await file.close();
    }
    if (attempt >= TRIES) {
      if (mayFail) return false;
      throw new BackupError('contents');
    }
    await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
  }
}

/** The list of who holds which kept file, for the files that are in the backup. */
async function ownersOf(dir: string, wanted: ReadonlySet<string>): Promise<Buffer | null> {
  const source = join(dir, 'attachments', 'owners.json');
  try {
    if ((await stat(source)).size > 64 * 1024 * 1024) return null;
    const file = await openPlain(source);
    try {
      const all = JSON.parse(await file.readFile('utf8')) as unknown;
      if (typeof all !== 'object' || all === null) return null;
      return Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(all).filter(([hash]) => wanted.has(hash)))), 'utf8');
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}
