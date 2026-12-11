import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { MAX_CANVAS_TEXT_BYTES } from '../../shared/canvas';
import type { CanvasFile, CanvasReadResult, CanvasSaveResult, FileRevision } from '../../shared/canvas';
import type { OkMessage, SaveReplyResult } from '../../shared/ipc';
import type { SandboxPolicy } from '../../shared/sandbox';
import type { Log, WorkspaceAccess } from '../contracts';
import { createWorkspaceAccess, isInsidePath } from './paths';
import { createRevisionStore, writeFileAtomic } from './revisions';
import { applyForm, captureForm } from './textForm';
import { withFileLock } from './writeLock';

/**
 * The owner's own view of a file in a bot's folder, for the side panel
 * beside a chat (ledger rows P-371 to P-374): read it, step back through
 * the versions the app kept, restore one, save an edit, save a reply as a
 * new file.
 *
 * Every path is resolved the way a tool's would be (`createWorkspaceAccess`:
 * inside the bot's folder by resolution, links followed before the check),
 * and then held to a narrower rule than a bot's: the panel shows the bot's
 * own folder only, never an extra readable folder and never a folder that
 * holds tool state. A save keeps the old version first and is refused when
 * the file changed since it was read, so an edit made on the page can never
 * silently replace what a bot wrote in the meantime.
 *
 * The earlier project's editor wrote straight over the file and recorded
 * the revision afterwards; here the copy is on disk before the write, under
 * the same per-file lock the bots' own writes take.
 */
export interface CanvasFilesDeps {
  /** A bot's rules as main resolved them. Null: the bot is gone. */
  policy(botId: string): Promise<SandboxPolicy | null>;
  /**
   * The rules of the copy a reviewed bot works in for this conversation, as main resolved them; null when the
   * conversation has no such copy (then the bot's own folder is read). Only ever used for reading.
   */
  reviewCopyPolicy?(botId: string, sessionId: string): Promise<SandboxPolicy | null>;
  /** The files of a bot changed (a save, a restore). */
  onChanged(botId: string): void;
  now(): Date;
  log: Log;
}

export interface CanvasFiles {
  /**
   * With `sessionId`: when that conversation's bot works in a review copy, the file is read from the copy
   * (where the bot wrote it) and marked `inReviewCopy`. The owner's folder does not hold it yet.
   */
  readText(botId: string, path: string, sessionId?: string): Promise<CanvasReadResult>;
  /** Newest first. */
  revisions(botId: string, path: string): Promise<FileRevision[]>;
  revisionText(botId: string, revId: string): Promise<CanvasReadResult>;
  restoreRevision(botId: string, revId: string): Promise<OkMessage>;
  saveText(botId: string, path: string, content: string, expectedHash: string): Promise<CanvasSaveResult>;
  /** Writes a new file; an existing one is never replaced (a number is added to the name). */
  saveReply(botId: string, name: string, content: string): Promise<SaveReplyResult>;
}

/** The folder replies saved from the page go to, inside the bot's folder. */
export const REPLIES_FOLDER = 'replies';
/** The task id an owner's edit is recorded under in the undo history. */
export const ownerEditTaskId = (at: Date): string => `owner-edit:${at.toISOString()}`;
export const ownerReplyTaskId = (at: Date): string => `owner-reply:${at.toISOString()}`;

/** Folders that hold tool state, not the owner's work. The same names the file tools never list. */
const STATE_FOLDERS: ReadonlySet<string> = new Set(['.git', '.hg', '.svn', '.trash', '.waivebot']);
/** A picture larger than this is not sent to the page; it is offered as "open the folder" instead. */
const MAX_CANVAS_IMAGE_BYTES = 5 * 1024 * 1024;
/** Past this nothing is read at all (the same bound the file tools use). */
const MAX_HASHED_BYTES = 50 * 1024 * 1024;
const MAX_REVISIONS_LISTED = 100;
const MAX_REPLY_NAME_TRIES = 200;

export const CANVAS_MESSAGES = {
  botGone: 'That bot is no longer there.',
  outside: "Only files inside this bot's folder can be opened here.",
  stateFolder: 'That folder holds the working data of a tool, not your files, so it is not opened or changed here.',
  unusable: 'That file cannot be opened.',
  missing: 'That file is no longer there.',
  folder: 'That is a folder, not a file.',
  tooLarge: 'That file is too large to show here. Open the folder to look at it.',
  tooLargeToEdit: 'That file is too large to edit here.',
  notText: 'That file is not text, so it cannot be edited here.',
  changed: 'The file was changed after you opened it, so your edit was not saved. Open it again to see what is there now.',
  noUndoCopy: 'The version that is there now could not be kept, so the file was left as it is.',
  saveFailed: 'The file could not be saved.',
  revisionGone: 'That earlier version is no longer kept.',
  badName: 'That name cannot be used for a file.',
  noFreeName: 'A free file name could not be found. Try another name.',
} as const;

const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

const codeOf = (err: unknown): string => (typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : '');

function looksBinary(data: Uint8Array): boolean {
  const end = Math.min(data.length, 8192);
  for (let i = 0; i < end; i += 1) if (data[i] === 0) return true;
  return false;
}

/**
 * Whether the bytes really start like the kind of picture the name claims.
 * The page builds a `data:` address from the extension, so a file that is
 * merely named `.png` must not get there. SVG is never a picture here: it
 * is a document that can carry scripts, and is shown as its text.
 */
function isPicture(ext: string, data: Uint8Array): boolean {
  const starts = (...bytes: number[]): boolean => bytes.every((byte, i) => data[i] === byte);
  switch (ext) {
    case '.png':
      return starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case '.jpg':
    case '.jpeg':
      return starts(0xff, 0xd8, 0xff);
    case '.gif':
      return starts(0x47, 0x49, 0x46, 0x38);
    case '.webp':
      return starts(0x52, 0x49, 0x46, 0x46) && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50;
    default:
      return false;
  }
}

function inStateFolder(rel: string): boolean {
  return rel.split('/').some((part) => STATE_FOLDERS.has(process.platform === 'win32' ? part.toLowerCase() : part));
}

/** Cuts at a character boundary, so a file cut short never ends in half a letter. */
function decodeBounded(data: Uint8Array, max: number): { text: string; truncated: boolean } {
  if (data.byteLength <= max) return { text: Buffer.from(data).toString('utf8'), truncated: false };
  let end = max;
  // A UTF-8 continuation byte is 10xxxxxx: step back to the start of the character that was cut.
  while (end > 0 && ((data[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return { text: Buffer.from(data.subarray(0, end)).toString('utf8'), truncated: true };
}

function describe(rel: string, data: Uint8Array): CanvasFile {
  const base = { path: rel, bytes: data.byteLength, hash: sha256(data) };
  const ext = extname(rel).toLowerCase();
  if (isPicture(ext, data)) {
    if (data.byteLength > MAX_CANVAS_IMAGE_BYTES) return { ...base, kind: 'binary', truncated: false };
    return { ...base, kind: 'image', dataBase64: Buffer.from(data).toString('base64'), truncated: false };
  }
  if (looksBinary(data)) return { ...base, kind: 'binary', truncated: false };
  const { text, truncated } = decodeBounded(data, MAX_CANVAS_TEXT_BYTES);
  return { ...base, kind: 'text', text, truncated };
}

interface RevisionEntry {
  id: string;
  taskId: string;
  abs: string;
  at: string;
  before: 'missing' | 'file' | 'trash';
  blob?: string;
  bytes?: number;
  undone?: true;
}

/**
 * The revision store's index, read as it documents itself (one JSON line
 * per change, a later line for the same id replacing the earlier one). The
 * store's own interface lists changes by task and has no way to list the
 * versions of one file or to read a kept version; this reads, and never
 * writes: putting a version back goes through the store's `restore`.
 */
async function readRevisionIndex(stateDir: string): Promise<RevisionEntry[]> {
  let text: string;
  try {
    text = await readFile(join(stateDir, 'revisions', 'index.jsonl'), 'utf8');
  } catch {
    return [];
  }
  const byId = new Map<string, RevisionEntry>();
  for (const line of text.split('\n')) {
    if (line === '') continue;
    try {
      const raw: unknown = JSON.parse(line);
      if (typeof raw !== 'object' || raw === null) continue;
      const e = raw as Partial<RevisionEntry>;
      if (typeof e.id !== 'string' || typeof e.taskId !== 'string' || typeof e.abs !== 'string' || typeof e.at !== 'string') continue;
      if (e.before !== 'missing' && e.before !== 'file' && e.before !== 'trash') continue;
      byId.set(e.id, e as RevisionEntry);
    } catch {
      // A torn last line is skipped, as the store does.
    }
  }
  return [...byId.values()];
}

type Located = { ok: true; policy: SandboxPolicy; access: WorkspaceAccess; abs: string; rel: string } | { ok: false; message: string };

export function createCanvasFiles(deps: CanvasFilesDeps): CanvasFiles {
  /** One path of one bot, held to the panel's rule: inside the bot's own folder, and not in a state folder. */
  const locate = async (botId: string, path: string, intent: 'read' | 'write', given?: SandboxPolicy): Promise<Located> => {
    const policy = given ?? (await deps.policy(botId).catch(() => null));
    if (policy === null) return { ok: false, message: CANVAS_MESSAGES.botGone };
    const access = createWorkspaceAccess(policy);
    const resolved = await access.resolve(path, intent);
    // The resolver's refusal text is written for a model; the owner gets the panel's own sentence.
    if (!resolved.ok) return { ok: false, message: CANVAS_MESSAGES.outside };
    if (!resolved.insideWorkspace || resolved.rel === '') return { ok: false, message: CANVAS_MESSAGES.outside };
    if (inStateFolder(resolved.rel)) return { ok: false, message: CANVAS_MESSAGES.stateFolder };
    return { ok: true, policy, access, abs: resolved.abs, rel: resolved.rel };
  };

  const storeFor = (policy: SandboxPolicy) => createRevisionStore(policy.stateDir, { workspaceRoot: policy.workspaceRoot, now: deps.now });

  /** A kept version, checked to belong to a file this bot's panel may show. */
  const locateRevision = async (
    botId: string,
    revId: string,
    intent: 'read' | 'write',
  ): Promise<{ ok: true; entry: RevisionEntry; place: Extract<Located, { ok: true }> } | { ok: false; message: string }> => {
    const policy = await deps.policy(botId).catch(() => null);
    if (policy === null) return { ok: false, message: CANVAS_MESSAGES.botGone };
    const entry = (await readRevisionIndex(policy.stateDir)).find((e) => e.id === revId);
    if (entry === undefined || entry.undone === true) return { ok: false, message: CANVAS_MESSAGES.revisionGone };
    // The record names an absolute path. It is resolved again now, under today's rules: a version of a file
    // that has since moved out of this bot's reach is not shown or put back through this bot.
    const place = await locate(botId, entry.abs, intent);
    if (!place.ok) return place;
    if (!isInsidePath(place.abs, entry.abs) || !isInsidePath(entry.abs, place.abs)) {
      // The path now leads somewhere else (a link was put in its place).
      return { ok: false, message: CANVAS_MESSAGES.outside };
    }
    return { ok: true, entry, place };
  };

  return {
    async readText(botId, path, sessionId): Promise<CanvasReadResult> {
      // A reviewed bot wrote in its copy, so that is where its files are until the owner accepts them. Without
      // this the panel would show the folder's old version, or "no longer there" for a file the bot just made.
      const copy = sessionId !== undefined && deps.reviewCopyPolicy !== undefined ? await deps.reviewCopyPolicy(botId, sessionId).catch(() => null) : null;
      const place = await locate(botId, path, 'read', copy ?? undefined);
      if (!place.ok) return place;
      const stat = await lstat(place.abs).catch(() => null);
      if (stat === null) return { ok: false, message: CANVAS_MESSAGES.missing };
      if (stat.isDirectory()) return { ok: false, message: CANVAS_MESSAGES.folder };
      if (!stat.isFile()) return { ok: false, message: CANVAS_MESSAGES.unusable };
      if (stat.size > MAX_HASHED_BYTES) return { ok: false, message: CANVAS_MESSAGES.tooLarge };
      try {
        const file = describe(place.rel, await readFile(place.abs));
        return { ok: true, file: copy !== null ? { ...file, inReviewCopy: true } : file };
      } catch (err) {
        deps.log('a file could not be read for the side panel', err);
        return { ok: false, message: CANVAS_MESSAGES.unusable };
      }
    },

    async revisions(botId, path): Promise<FileRevision[]> {
      const place = await locate(botId, path, 'read');
      if (!place.ok) return [];
      const same = (abs: string): boolean => (process.platform === 'win32' ? abs.toLowerCase() === place.abs.toLowerCase() : abs === place.abs);
      return (await readRevisionIndex(place.policy.stateDir))
        .filter((e) => e.undone !== true && e.before === 'file' && e.blob !== undefined && same(e.abs))
        .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
        .slice(0, MAX_REVISIONS_LISTED)
        .map((e) => ({ id: e.id, taskId: e.taskId, at: e.at, bytes: e.bytes ?? 0 }));
    },

    async revisionText(botId, revId): Promise<CanvasReadResult> {
      const found = await locateRevision(botId, revId, 'read');
      if (!found.ok) return found;
      const { entry, place } = found;
      // The blob's name is the hash of its content, as the store wrote it; anything else is not a blob name.
      if (entry.before !== 'file' || entry.blob === undefined || !/^[0-9a-f]{64}$/.test(entry.blob)) return { ok: false, message: CANVAS_MESSAGES.revisionGone };
      try {
        const data = await readFile(join(place.policy.stateDir, 'revisions', 'blobs', entry.blob));
        return { ok: true, file: describe(place.rel, data) };
      } catch {
        return { ok: false, message: CANVAS_MESSAGES.revisionGone };
      }
    },

    async restoreRevision(botId, revId): Promise<OkMessage> {
      const found = await locateRevision(botId, revId, 'write');
      if (!found.ok) return found;
      // The store records what is there now before it puts the old version back, so a restore can be undone too.
      const result = await storeFor(found.place.policy)
        .restore(revId)
        .catch((err: unknown) => {
          deps.log('an earlier version could not be restored', err);
          return { ok: false, error: CANVAS_MESSAGES.saveFailed };
        });
      if (!result.ok) return { ok: false, message: result.error ?? CANVAS_MESSAGES.saveFailed };
      deps.onChanged(botId);
      return { ok: true };
    },

    async saveText(botId, path, content, expectedHash): Promise<CanvasSaveResult> {
      const place = await locate(botId, path, 'write');
      if (!place.ok) return place;
      if (Buffer.byteLength(content, 'utf8') > MAX_CANVAS_TEXT_BYTES) return { ok: false, message: CANVAS_MESSAGES.tooLargeToEdit };
      const { abs, policy } = place;

      // The same lock a bot's write takes: comparing, keeping the old version and writing are one step.
      return withFileLock(abs, async (): Promise<CanvasSaveResult> => {
        const stat = await lstat(abs).catch(() => null);
        // An edit is of a file that was opened. If it is gone, the owner is told rather than a new file made.
        if (stat === null) return { ok: false, conflict: true, message: CANVAS_MESSAGES.missing };
        if (!stat.isFile()) return { ok: false, message: CANVAS_MESSAGES.folder };
        // The page was shown only the first part of a file this large; saving would cut the rest off.
        if (stat.size > MAX_CANVAS_TEXT_BYTES) return { ok: false, message: CANVAS_MESSAGES.tooLargeToEdit };
        let existing: Buffer;
        try {
          existing = await readFile(abs);
        } catch {
          return { ok: false, message: CANVAS_MESSAGES.saveFailed };
        }
        if (sha256(existing) !== expectedHash) return { ok: false, conflict: true, message: CANVAS_MESSAGES.changed };
        if (looksBinary(existing)) return { ok: false, message: CANVAS_MESSAGES.notText };
        // A text box hands back plain line feeds; a Windows file keeps its line endings and its byte-order mark.
        const data = Buffer.from(applyForm(content, captureForm(existing.toString('utf8'))), 'utf8');
        if (existing.equals(data)) return { ok: true, hash: expectedHash };
        try {
          await storeFor(policy).checkpoint(abs, ownerEditTaskId(deps.now()));
        } catch (err) {
          deps.log('the current version could not be kept before an edit', err);
          return { ok: false, message: CANVAS_MESSAGES.noUndoCopy };
        }
        try {
          await writeFileAtomic(abs, data, stat.mode & 0o777);
        } catch (err) {
          deps.log('an edit could not be saved', err);
          return { ok: false, message: CANVAS_MESSAGES.saveFailed };
        }
        deps.onChanged(botId);
        return { ok: true, hash: sha256(data) };
      });
    },

    async saveReply(botId, name, content): Promise<SaveReplyResult> {
      const clean = replyFileName(name);
      if (clean === null) return { ok: false, message: CANVAS_MESSAGES.badName };
      if (content === '' || Buffer.byteLength(content, 'utf8') > MAX_CANVAS_TEXT_BYTES) return { ok: false, message: CANVAS_MESSAGES.tooLargeToEdit };
      const ext = extname(clean);
      const stem = clean.slice(0, clean.length - ext.length);
      for (let n = 1; n <= MAX_REPLY_NAME_TRIES; n += 1) {
        const candidate = `${REPLIES_FOLDER}/${n === 1 ? clean : `${stem}-${String(n)}${ext}`}`;
        const place = await locate(botId, candidate, 'write');
        if (!place.ok) return place;
        const { abs, policy, rel } = place;
        const outcome = await withFileLock(abs, async (): Promise<'written' | 'taken' | 'failed'> => {
          // Anything at the name, a link included, counts as taken.
          if ((await lstat(abs).catch(() => null)) !== null) return 'taken';
          try {
            await mkdir(dirname(abs), { recursive: true });
            // Recorded as "was not there", so undoing this takes the file away again.
            await storeFor(policy).checkpoint(abs, ownerReplyTaskId(deps.now()));
            // Created only if nothing is there: an existing file is never replaced, even one made this instant.
            const handle = await open(abs, 'wx');
            try {
              await handle.writeFile(content, 'utf8');
            } finally {
              await handle.close();
            }
            return 'written';
          } catch (err) {
            if (codeOf(err) === 'EEXIST') return 'taken';
            deps.log('a reply could not be saved as a file', err);
            return 'failed';
          }
        });
        if (outcome === 'written') {
          deps.onChanged(botId);
          return { ok: true, path: rel };
        }
        if (outcome === 'failed') return { ok: false, message: CANVAS_MESSAGES.saveFailed };
      }
      return { ok: false, message: CANVAS_MESSAGES.noFreeName };
    },
  };
}

/**
 * One plain file name for a saved reply, or null. The request schema already
 * holds the name to one path part; it is checked again here, where it is
 * used. A reply is text, so the file is Markdown unless the name says
 * `.txt`: a reply can never be saved under a name that would be run.
 */
export function replyFileName(name: string): string | null {
  const trimmed = name.trim();
  // eslint-disable-next-line no-control-regex -- control characters are exactly what must not be in a file name
  if (trimmed === '' || trimmed.length > 120 || /[/\\:*?"<>|\u0000-\u001f]/.test(trimmed)) return null;
  if (trimmed === '.' || trimmed === '..' || trimmed.startsWith('.')) return null;
  // Windows drops trailing dots and spaces, which would make two names one file.
  const base = trimmed.replace(/[. ]+$/, '');
  if (base === '') return null;
  const ext = extname(base).toLowerCase();
  return ext === '.md' || ext === '.txt' ? base : `${base}.md`;
}
