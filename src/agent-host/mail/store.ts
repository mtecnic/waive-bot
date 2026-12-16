/**
 * The local mail cache: mail/cache.sqlite.
 *
 * Holds what was fetched (headers, sanitised text, links, attachment facts
 * and extracted text) and a full-text index over it, for as long as the
 * mailbox's retention window says. It lives in the app's data folder, which
 * no bot's sandbox can read; bots reach it only through the mail tools.
 *
 * Messages the security filter withheld are stored, so the owner can see
 * them, but they are never put in the index and every query made for a bot
 * excludes them in SQL.
 *
 * The file carries a layout version and is migrated from every earlier one
 * on open (X-17). Synchronous, as node:sqlite is.
 */
import type { SniffResult } from '../../shared/attachments';
import type { MailAddress, MailAttachmentState, MailboxStatus, MailMessageMeta } from '../../shared/mail';
import { closeIfRefused, hasFts5 } from '../storage/sqlite';
import type { SqliteDb, SqliteValue } from '../storage/sqlite';
import type { MailLink } from './sanitize';

export const MAIL_SCHEMA_VERSION = 4;

export class MailSchemaError extends Error {
  constructor(found: number) {
    super(`The mail cache was made by a newer version of the app (layout ${found}; this version knows up to ${MAIL_SCHEMA_VERSION}).`);
    this.name = 'MailSchemaError';
  }
}

export interface StoredAttachment {
  partId: string;
  filename: string;
  declaredMime: string;
  inline: boolean;
  /** Empty when the file could not be put in quarantine. */
  sha256: string;
  sizeBytes: number;
  sniff?: SniffResult;
  state: MailAttachmentState;
  extractedText?: string;
  /** A document summary and the hash of the text it was made from. */
  summaryJson?: string;
  summaryHash?: string;
}

export interface StoredMessage {
  mailboxId: string;
  /**
   * The id this app knows the message by. It is given once and never changes, so a draft that answers the
   * message, a routine that was started for it and a summary made of it keep pointing at it after it moved.
   */
  messageId: string;
  /** The folder the message is in now, named as people read it. Absent means the inbox. */
  folder?: string;
  /**
   * How the mailbox's server names the message where it is now, when that differs from `messageId`: an IMAP
   * message gets a new number when it is moved to another folder or the folder is renumbered.
   */
  providerRef?: string;
  providerThreadId?: string;
  /** The Message-ID header, without brackets. */
  rfcMessageId: string;
  inReplyTo?: string;
  references: string[];
  threadKey: string;
  from: MailAddress;
  replyTo?: MailAddress;
  to: MailAddress[];
  cc: MailAddress[];
  subject: string;
  /** ISO 8601, always written by toISOString so that text order is time order. */
  receivedAt: string;
  labels: string[];
  unread: boolean;
  text: string;
  links: MailLink[];
  withheld?: { ruleId: string };
  /** The rule that held this message before the owner released it. */
  released?: { ruleId: string };
  /** How the sender was verified by the mailbox's own server, or why not ("no:<reason>"). */
  auth: string;
  autoSubmitted: boolean;
  /** True for mail that was already there when the mailbox was connected. It never starts a routine. */
  backfill: boolean;
  hasAttachments: boolean;
  summaryJson?: string;
  summaryHash?: string;
}

export interface MailboxRow {
  id: string;
  cursor: string | null;
  lastSyncAt?: string;
  state?: MailboxStatus['state'];
  message?: string;
  firstSyncDone: boolean;
}

export interface StoreQuery {
  mailboxIds: readonly string[];
  text?: string;
  from?: string;
  subject?: string;
  label?: string;
  since?: string;
  until?: string;
  /** Only this folder; "INBOX" in any letter case is the inbox. Absent means every folder kept. */
  folder?: string;
  unreadOnly?: boolean;
  hasAttachment?: boolean;
  /** 'bot': withheld messages do not exist. 'owner': everything. 'withheld': only the withheld ones. */
  view: 'bot' | 'owner' | 'withheld';
  limit: number;
}

export interface MailStore {
  schemaVersion(): number;
  /** Whether full-text search is backed by an index. Without one, search still works, by scanning. */
  indexed(): boolean;
  mailbox(id: string): MailboxRow;
  mailboxIds(): string[];
  setCursor(id: string, cursor: string): void;
  setStatus(id: string, state: MailboxStatus['state'], message: string | undefined, lastSyncAt?: string): void;
  markFirstSyncDone(id: string): void;
  /** Where the fetch of one folder besides the inbox stands. Each folder has its own numbering, so its own cursor. */
  folderState(mailboxId: string, folder: string): { cursor: string | null; firstSyncDone: boolean };
  setFolderCursor(mailboxId: string, folder: string, cursor: string): void;
  markFolderSynced(mailboxId: string, folder: string): void;
  has(mailboxId: string, messageId: string): boolean;
  /** Whether a message the server names `ref` in `folder` is already kept, under whatever id. */
  hasRef(mailboxId: string, folder: string | undefined, ref: string): boolean;
  /** Every kept message with this Message-ID header (a few at most): the candidates for "the same message, somewhere else now". */
  allByRfcId(mailboxId: string, rfcMessageId: string): StoredMessage[];
  /** Notes that a kept message is now somewhere else on the server. Its id, summary and thread stay as they are. */
  relocate(mailboxId: string, messageId: string, to: { folder: string | undefined; providerRef: string }, flags?: { labels: string[]; unread: boolean }): boolean;
  /** Removes what was kept of folders the owner no longer wants kept (never the inbox), and their cursors. */
  dropFoldersExcept(mailboxId: string, keep: readonly string[]): { deleted: number; hadFiles: boolean };
  /** Adds a message with its attachments and, unless it is withheld, its index row. False when it was already there. */
  insert(message: StoredMessage, attachments: StoredAttachment[]): boolean;
  /**
   * Adds several messages as one write to the disk: all of them are kept or, if one cannot be stored, none.
   * Returns the ones that were new, in the order given. A first fetch stores hundreds of messages, and a
   * write of its own for each is what made it slow (most of all on Windows, where each one waits for the disk).
   */
  insertMany(entries: readonly { message: StoredMessage; attachments: StoredAttachment[] }[]): StoredMessage[];
  updateFlags(mailboxId: string, messageId: string, labels: string[], unread: boolean): boolean;
  remove(mailboxId: string, messageId: string): boolean;
  get(mailboxId: string, messageId: string): StoredMessage | null;
  attachments(mailboxId: string, messageId: string): StoredAttachment[];
  thread(mailboxId: string, threadKey: string): StoredMessage[];
  /** The thread of the stored message with this Message-ID header. */
  threadKeyOf(mailboxId: string, rfcMessageId: string): string | undefined;
  byRfcId(mailboxId: string, rfcMessageId: string): StoredMessage | null;
  search(query: StoreQuery): { rows: StoredMessage[]; more: boolean };
  /**
   * The owner's release of a held message: it stops being withheld, keeps a note of the rule that had held it,
   * and enters the index like any other message. Returns that rule, or null when the message is not held.
   */
  releaseWithheld(mailboxId: string, messageId: string): string | null;
  /** Withheld messages in these mailboxes inside a time range: a number, never content. */
  withheldCount(mailboxIds: readonly string[], since?: string, until?: string, folder?: string): number;
  counts(mailboxId: string): { messages: number; withheld: number };
  setSummary(mailboxId: string, messageId: string, hash: string, json: string): void;
  /** A message summary made earlier from text with this hash, in any message. */
  summaryByHash(hash: string): string | undefined;
  setAttachmentText(mailboxId: string, messageId: string, partId: string, state: MailAttachmentState, text: string | undefined, sniff?: SniffResult): void;
  setAttachmentSummary(mailboxId: string, messageId: string, partId: string, hash: string, json: string): void;
  attachmentSummaryByHash(hash: string): string | undefined;
  /** Deletes messages received before a moment, with their index rows. Returns how many, and whether any had files in quarantine. */
  deleteOlderThan(mailboxId: string, beforeIso: string): { deleted: number; hadFiles: boolean };
  /** The quarantined files the mailbox's remaining messages still refer to. */
  keptFiles(mailboxId: string): { sha256: string; sizeBytes: number }[];
  /** Removes everything kept for a mailbox and then scrubs the file so the removed content is not left in freed pages. */
  purge(mailboxId: string): void;
  close(): void;
}

type Row = Record<string, unknown>;

const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const flag = (value: unknown): boolean => value === 1 || value === 1n;

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value === '') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

/** ISO text in one fixed form, so that comparing strings compares times. An unreadable date becomes `fallback`. */
export function isoOrFallback(value: string | undefined, fallback: string): string {
  const time = value === undefined ? Number.NaN : Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : fallback;
}

const FTS_CREATE = `CREATE VIRTUAL TABLE mail_fts USING fts5(subject, sender, body, attachments, tokenize = 'unicode61 remove_diacritics 2')`;

/**
 * Entry n takes the file from version n to n + 1. A change of layout is a
 * new entry, never an edit of an old one.
 */
export const MAIL_MIGRATIONS: readonly ((db: SqliteDb, fts: boolean) => void)[] = [
  // 0 -> 1: mailboxes, messages and attachments.
  (db) =>
    db.exec(`
      CREATE TABLE mailboxes (
        id TEXT PRIMARY KEY,
        cursor TEXT,
        last_sync_at TEXT,
        state TEXT,
        message TEXT,
        first_sync_done INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        mailbox_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        folder TEXT,
        provider_thread_id TEXT,
        rfc_message_id TEXT NOT NULL,
        in_reply_to TEXT,
        refs TEXT NOT NULL,
        thread_key TEXT NOT NULL,
        from_name TEXT,
        from_address TEXT NOT NULL,
        reply_to TEXT,
        to_json TEXT NOT NULL,
        cc_json TEXT NOT NULL,
        subject TEXT NOT NULL,
        received_at TEXT NOT NULL,
        labels_json TEXT NOT NULL,
        unread INTEGER NOT NULL,
        body TEXT NOT NULL,
        links_json TEXT NOT NULL,
        withheld_rule TEXT,
        auth TEXT NOT NULL,
        auto_submitted INTEGER NOT NULL,
        backfill INTEGER NOT NULL,
        has_attachments INTEGER NOT NULL,
        UNIQUE (mailbox_id, message_id)
      );
      CREATE INDEX messages_by_time ON messages (mailbox_id, received_at DESC);
      CREATE INDEX messages_by_thread ON messages (mailbox_id, thread_key);
      CREATE INDEX messages_by_rfc ON messages (mailbox_id, rfc_message_id);
      CREATE TABLE attachments (
        mailbox_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        part_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        declared_mime TEXT NOT NULL,
        inline INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sniff_json TEXT,
        state TEXT NOT NULL,
        extracted_text TEXT,
        PRIMARY KEY (mailbox_id, message_id, part_id)
      );
    `),
  // 1 -> 2: the full-text index, filled from what is already stored, and reader summaries kept with the hash
  // of the text they were made from.
  (db, fts) => {
    db.exec(`
      ALTER TABLE messages ADD COLUMN summary_json TEXT;
      ALTER TABLE messages ADD COLUMN summary_hash TEXT;
      ALTER TABLE attachments ADD COLUMN summary_json TEXT;
      ALTER TABLE attachments ADD COLUMN summary_hash TEXT;
      CREATE INDEX messages_by_summary ON messages (summary_hash);
      CREATE INDEX attachments_by_summary ON attachments (summary_hash);
    `);
    if (fts) buildIndex(db);
  },
  // 2 -> 3: folders besides the inbox. Every message already had a `folder` column (empty or the inbox for
  // all mail kept so far, which stays as it is). New: where the server holds a message now, apart from the
  // id the app knows it by, so a message keeps its id when it moves; and one cursor per extra folder.
  (db) =>
    db.exec(`
      ALTER TABLE messages ADD COLUMN provider_ref TEXT;
      CREATE INDEX messages_by_folder ON messages (mailbox_id, folder, provider_ref);
      CREATE TABLE folder_state (
        mailbox_id TEXT NOT NULL,
        folder TEXT NOT NULL,
        cursor TEXT,
        first_sync_done INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (mailbox_id, folder)
      );
    `),
  // 3 -> 4: the owner can release a message the security filter held. The rule that had held it is kept.
  (db) => db.exec('ALTER TABLE messages ADD COLUMN released_rule TEXT'),
];

function buildIndex(db: SqliteDb): void {
  db.exec(FTS_CREATE);
  // Withheld messages are never indexed.
  db.exec(`
    INSERT INTO mail_fts (rowid, subject, sender, body, attachments)
    SELECT m.seq, m.subject, COALESCE(m.from_name, '') || ' ' || m.from_address, m.body,
      COALESCE((SELECT group_concat(a.filename || ' ' || COALESCE(a.extracted_text, ''), ' ') FROM attachments a
                WHERE a.mailbox_id = m.mailbox_id AND a.message_id = m.message_id), '')
    FROM messages m WHERE m.withheld_rule IS NULL
  `);
}

function migrate(db: SqliteDb, fts: boolean): number {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get();
  let version = typeof row?.['version'] === 'number' ? row['version'] : 0;
  if (version > MAIL_MIGRATIONS.length) throw new MailSchemaError(version);
  while (version < MAIL_MIGRATIONS.length) {
    const step = MAIL_MIGRATIONS[version] as (db: SqliteDb, fts: boolean) => void;
    const next = version + 1;
    db.transaction(() => {
      step(db, fts);
      db.exec('DELETE FROM schema_version');
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(next);
    });
    version = next;
  }
  return version;
}

function toMessage(row: Row): StoredMessage {
  const fromName = str(row['from_name']);
  const rule = str(row['withheld_rule']);
  const releasedRule = str(row['released_rule']);
  const folder = str(row['folder']);
  const providerThreadId = str(row['provider_thread_id']);
  const providerRef = str(row['provider_ref']);
  const inReplyTo = str(row['in_reply_to']);
  const replyTo = parseJson<MailAddress | null>(row['reply_to'], null);
  const summaryJson = str(row['summary_json']);
  const summaryHash = str(row['summary_hash']);
  return {
    mailboxId: String(row['mailbox_id']),
    messageId: String(row['message_id']),
    ...(folder !== undefined ? { folder } : {}),
    ...(providerRef !== undefined && providerRef !== String(row['message_id']) ? { providerRef } : {}),
    ...(providerThreadId !== undefined ? { providerThreadId } : {}),
    rfcMessageId: String(row['rfc_message_id']),
    ...(inReplyTo !== undefined ? { inReplyTo } : {}),
    references: parseJson<string[]>(row['refs'], []),
    threadKey: String(row['thread_key']),
    from: { ...(fromName !== undefined ? { name: fromName } : {}), address: String(row['from_address']) },
    ...(replyTo !== null ? { replyTo } : {}),
    to: parseJson<MailAddress[]>(row['to_json'], []),
    cc: parseJson<MailAddress[]>(row['cc_json'], []),
    subject: String(row['subject']),
    receivedAt: String(row['received_at']),
    labels: parseJson<string[]>(row['labels_json'], []),
    unread: flag(row['unread']),
    text: String(row['body']),
    links: parseJson<MailLink[]>(row['links_json'], []),
    ...(rule !== undefined ? { withheld: { ruleId: rule } } : {}),
    ...(releasedRule !== undefined ? { released: { ruleId: releasedRule } } : {}),
    auth: String(row['auth']),
    autoSubmitted: flag(row['auto_submitted']),
    backfill: flag(row['backfill']),
    hasAttachments: flag(row['has_attachments']),
    ...(summaryJson !== undefined ? { summaryJson } : {}),
    ...(summaryHash !== undefined ? { summaryHash } : {}),
  };
}

function toAttachment(row: Row): StoredAttachment {
  const sniff = parseJson<SniffResult | null>(row['sniff_json'], null);
  const extractedText = str(row['extracted_text']);
  const summaryJson = str(row['summary_json']);
  const summaryHash = str(row['summary_hash']);
  return {
    partId: String(row['part_id']),
    filename: String(row['filename']),
    declaredMime: String(row['declared_mime']),
    inline: flag(row['inline']),
    sha256: String(row['sha256']),
    sizeBytes: Number(row['size_bytes']),
    ...(sniff !== null ? { sniff } : {}),
    state: String(row['state']) as MailAttachmentState,
    ...(extractedText !== undefined ? { extractedText } : {}),
    ...(summaryJson !== undefined ? { summaryJson } : {}),
    ...(summaryHash !== undefined ? { summaryHash } : {}),
  };
}

/** What a stored message looks like in a list. */
export function toMeta(message: StoredMessage): MailMessageMeta {
  return {
    mailboxId: message.mailboxId,
    messageId: message.messageId,
    threadKey: message.threadKey,
    from: message.from,
    to: message.to,
    cc: message.cc,
    subject: message.subject,
    receivedAt: message.receivedAt,
    labels: message.labels,
    hasAttachments: message.hasAttachments,
    unread: message.unread,
    ...(message.withheld !== undefined ? { withheld: message.withheld } : {}),
    ...(message.released !== undefined ? { released: message.released } : {}),
  };
}

/** The owner's words as an index query: every word must appear, the last one may be the start of a word. */
export function ftsQuery(text: string): string | null {
  const words = (text.normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 12);
  if (words.length === 0) return null;
  return words.map((word, index) => `"${word.replace(/"/g, '')}"${index === words.length - 1 ? '*' : ''}`).join(' AND ');
}

/** The SQL that picks one folder: the inbox is also every message stored without a folder. */
function folderClause(column: string, folder: string): { sql: string; args: SqliteValue[] } {
  return folder.toUpperCase() === 'INBOX' ? { sql: `(${column} IS NULL OR upper(${column}) = 'INBOX')`, args: [] } : { sql: `${column} = ?`, args: [folder] };
}

const likeArg = (value: string): string => `%${value.toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

/** Opens the store on a database, bringing its layout up to date first. Throws MailSchemaError for a newer file. */
export function openMailStore(db: SqliteDb, options: { fts?: boolean } = {}): MailStore {
  const prepared = closeIfRefused(db, () => {
    const ftsWanted = options.fts ?? hasFts5(db);
    // Deleted rows are overwritten in place, not just unlinked: mail that left the window must not sit in free pages.
    db.exec('PRAGMA secure_delete = ON');
    const found = migrate(db, ftsWanted);
    let fts = db.prepare(`SELECT 1 AS x FROM sqlite_master WHERE name = 'mail_fts'`).get() !== undefined;
    if (!fts && ftsWanted) {
      // A file made where the index was not available, opened where it is.
      db.transaction(() => buildIndex(db));
      fts = true;
    }
    if (fts) {
      try {
        // The index keeps removed words until its segments are merged; this makes it overwrite them at once.
        db.exec(`INSERT INTO mail_fts (mail_fts, rank) VALUES ('secure-delete', 1)`);
      } catch {
        // An older SQLite without the option: purge still merges the index before it scrubs the file.
      }
    }
    return { version: found, fts };
  });
  let version = prepared.version;
  const fts = prepared.fts;

  const ensureMailbox = (id: string): void => {
    db.prepare('INSERT INTO mailboxes (id) VALUES (?) ON CONFLICT (id) DO NOTHING').run(id);
  };

  const seqOf = (mailboxId: string, messageId: string): number | undefined => {
    const row = db.prepare('SELECT seq FROM messages WHERE mailbox_id = ? AND message_id = ?').get(mailboxId, messageId);
    return row === undefined ? undefined : Number(row['seq']);
  };

  const attachmentIndexText = (mailboxId: string, messageId: string): string =>
    db
      .prepare('SELECT filename, extracted_text FROM attachments WHERE mailbox_id = ? AND message_id = ?')
      .all(mailboxId, messageId)
      .map((row) => `${String(row['filename'])} ${str(row['extracted_text']) ?? ''}`)
      .join(' ');

  const removeBySeq = (seq: number, mailboxId: string, messageId: string): void => {
    if (fts) db.prepare('DELETE FROM mail_fts WHERE rowid = ?').run(seq);
    db.prepare('DELETE FROM attachments WHERE mailbox_id = ? AND message_id = ?').run(mailboxId, messageId);
    db.prepare('DELETE FROM messages WHERE seq = ?').run(seq);
  };

  const scrub = (): void => {
    if (fts) {
      try {
        db.exec(`INSERT INTO mail_fts (mail_fts) VALUES ('optimize')`);
      } catch {
        // Nothing to merge.
      }
    }
    // The write-ahead file holds copies of pages as they were; it is folded in and emptied before and after
    // the rebuild, so neither the old pages nor the rebuild's own copies outlive the purge.
    for (const sql of ['PRAGMA wal_checkpoint(TRUNCATE)', 'VACUUM', 'PRAGMA wal_checkpoint(TRUNCATE)']) {
      try {
        db.exec(sql);
      } catch {
        // An in-memory database has no file to scrub.
      }
    }
  };

  const store: MailStore = {
    schemaVersion() {
      const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get();
      version = typeof row?.['version'] === 'number' ? row['version'] : version;
      return version;
    },

    indexed: () => fts,

    mailbox(id) {
      const row = db.prepare('SELECT * FROM mailboxes WHERE id = ?').get(id);
      if (row === undefined) return { id, cursor: null, firstSyncDone: false };
      const lastSyncAt = str(row['last_sync_at']);
      const state = str(row['state']) as MailboxStatus['state'] | undefined;
      const message = str(row['message']);
      return {
        id,
        cursor: str(row['cursor']) ?? null,
        ...(lastSyncAt !== undefined ? { lastSyncAt } : {}),
        ...(state !== undefined ? { state } : {}),
        ...(message !== undefined ? { message } : {}),
        firstSyncDone: flag(row['first_sync_done']),
      };
    },

    mailboxIds: () => db.prepare('SELECT id FROM mailboxes ORDER BY id').all().map((row) => String(row['id'])),

    setCursor(id, cursor) {
      ensureMailbox(id);
      db.prepare('UPDATE mailboxes SET cursor = ? WHERE id = ?').run(cursor, id);
    },

    setStatus(id, state, message, lastSyncAt) {
      ensureMailbox(id);
      db.prepare('UPDATE mailboxes SET state = ?, message = ?, last_sync_at = COALESCE(?, last_sync_at) WHERE id = ?').run(state, message ?? null, lastSyncAt ?? null, id);
    },

    markFirstSyncDone(id) {
      ensureMailbox(id);
      db.prepare('UPDATE mailboxes SET first_sync_done = 1 WHERE id = ?').run(id);
    },

    folderState(mailboxId, folder) {
      const row = db.prepare('SELECT cursor, first_sync_done FROM folder_state WHERE mailbox_id = ? AND folder = ?').get(mailboxId, folder);
      return { cursor: str(row?.['cursor']) ?? null, firstSyncDone: flag(row?.['first_sync_done']) };
    },

    setFolderCursor(mailboxId, folder, cursor) {
      db.prepare('INSERT INTO folder_state (mailbox_id, folder, cursor) VALUES (?, ?, ?) ON CONFLICT (mailbox_id, folder) DO UPDATE SET cursor = excluded.cursor').run(mailboxId, folder, cursor);
    },

    markFolderSynced(mailboxId, folder) {
      db.prepare('INSERT INTO folder_state (mailbox_id, folder, first_sync_done) VALUES (?, ?, 1) ON CONFLICT (mailbox_id, folder) DO UPDATE SET first_sync_done = 1').run(mailboxId, folder);
    },

    has: (mailboxId, messageId) => seqOf(mailboxId, messageId) !== undefined,

    hasRef(mailboxId, folder, ref) {
      const where = folderClause('folder', folder ?? 'INBOX');
      return db.prepare(`SELECT 1 AS x FROM messages WHERE mailbox_id = ? AND ${where.sql} AND COALESCE(provider_ref, message_id) = ? LIMIT 1`).get(mailboxId, ...where.args, ref) !== undefined;
    },

    allByRfcId(mailboxId, rfcMessageId) {
      if (rfcMessageId === '') return [];
      return db.prepare('SELECT * FROM messages WHERE mailbox_id = ? AND rfc_message_id = ? ORDER BY seq LIMIT 8').all(mailboxId, rfcMessageId).map(toMessage);
    },

    relocate(mailboxId, messageId, to, flags) {
      return db.transaction(() => {
        const moved = Number(db.prepare('UPDATE messages SET folder = ?, provider_ref = ? WHERE mailbox_id = ? AND message_id = ?').run(to.folder ?? null, to.providerRef, mailboxId, messageId).changes) > 0;
        if (moved && flags !== undefined) db.prepare('UPDATE messages SET labels_json = ?, unread = ? WHERE mailbox_id = ? AND message_id = ?').run(JSON.stringify(flags.labels), flags.unread ? 1 : 0, mailboxId, messageId);
        return moved;
      });
    },

    dropFoldersExcept(mailboxId, keep) {
      return db.transaction(() => {
        const kept = new Set(keep);
        const rows = db.prepare(`SELECT seq, message_id, folder FROM messages WHERE mailbox_id = ? AND folder IS NOT NULL AND upper(folder) <> 'INBOX'`).all(mailboxId);
        let deleted = 0;
        let hadFiles = false;
        for (const row of rows) {
          if (kept.has(String(row['folder']))) continue;
          const messageId = String(row['message_id']);
          if (!hadFiles && db.prepare(`SELECT 1 AS x FROM attachments WHERE mailbox_id = ? AND message_id = ? AND sha256 <> '' LIMIT 1`).get(mailboxId, messageId) !== undefined) hadFiles = true;
          removeBySeq(Number(row['seq']), mailboxId, messageId);
          deleted += 1;
        }
        // The cursor goes too: a folder picked again later is fetched from the start, as a new one.
        for (const row of db.prepare('SELECT folder FROM folder_state WHERE mailbox_id = ?').all(mailboxId)) {
          if (!kept.has(String(row['folder']))) db.prepare('DELETE FROM folder_state WHERE mailbox_id = ? AND folder = ?').run(mailboxId, String(row['folder']));
        }
        return { deleted, hadFiles };
      });
    },

    insert(message, attachments) {
      return db.transaction(() => {
        if (seqOf(message.mailboxId, message.messageId) !== undefined) return false;
        ensureMailbox(message.mailboxId);
        const values: SqliteValue[] = [
          message.mailboxId,
          message.messageId,
          message.folder ?? null,
          message.providerRef ?? null,
          message.providerThreadId ?? null,
          message.rfcMessageId,
          message.inReplyTo ?? null,
          JSON.stringify(message.references),
          message.threadKey,
          message.from.name ?? null,
          message.from.address,
          message.replyTo !== undefined ? JSON.stringify(message.replyTo) : null,
          JSON.stringify(message.to),
          JSON.stringify(message.cc),
          message.subject,
          message.receivedAt,
          JSON.stringify(message.labels),
          message.unread ? 1 : 0,
          message.text,
          JSON.stringify(message.links),
          message.withheld?.ruleId ?? null,
          message.auth,
          message.autoSubmitted ? 1 : 0,
          message.backfill ? 1 : 0,
          attachments.some((entry) => !entry.inline) ? 1 : 0,
        ];
        const result = db
          .prepare(
            `INSERT INTO messages (mailbox_id, message_id, folder, provider_ref, provider_thread_id, rfc_message_id, in_reply_to, refs, thread_key, from_name, from_address,
               reply_to, to_json, cc_json, subject, received_at, labels_json, unread, body, links_json, withheld_rule, auth, auto_submitted, backfill, has_attachments)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(...values);
        for (const entry of attachments) {
          db.prepare(
            `INSERT INTO attachments (mailbox_id, message_id, part_id, filename, declared_mime, inline, sha256, size_bytes, sniff_json, state, extracted_text)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          ).run(
            message.mailboxId,
            message.messageId,
            entry.partId,
            entry.filename,
            entry.declaredMime,
            entry.inline ? 1 : 0,
            entry.sha256,
            entry.sizeBytes,
            entry.sniff !== undefined ? JSON.stringify(entry.sniff) : null,
            entry.state,
            entry.extractedText ?? null,
          );
        }
        // The one place a message enters the index, and a withheld one never does.
        if (fts && message.withheld === undefined) {
          db.prepare('INSERT INTO mail_fts (rowid, subject, sender, body, attachments) VALUES (?, ?, ?, ?, ?)').run(
            Number(result.lastInsertRowid),
            message.subject,
            `${message.from.name ?? ''} ${message.from.address}`,
            message.text,
            attachments.map((entry) => entry.filename).join(' '),
          );
        }
        return true;
      });
    },

    insertMany(entries) {
      if (entries.length === 0) return [];
      // `insert` opens a transaction of its own, which joins this one: one commit for the lot.
      return db.transaction(() => entries.filter((entry) => store.insert(entry.message, entry.attachments)).map((entry) => entry.message));
    },

    updateFlags(mailboxId, messageId, labels, unread) {
      return Number(db.prepare('UPDATE messages SET labels_json = ?, unread = ? WHERE mailbox_id = ? AND message_id = ?').run(JSON.stringify(labels), unread ? 1 : 0, mailboxId, messageId).changes) > 0;
    },

    remove(mailboxId, messageId) {
      return db.transaction(() => {
        const seq = seqOf(mailboxId, messageId);
        if (seq === undefined) return false;
        removeBySeq(seq, mailboxId, messageId);
        return true;
      });
    },

    get(mailboxId, messageId) {
      const row = db.prepare('SELECT * FROM messages WHERE mailbox_id = ? AND message_id = ?').get(mailboxId, messageId);
      return row === undefined ? null : toMessage(row);
    },

    attachments: (mailboxId, messageId) => db.prepare('SELECT * FROM attachments WHERE mailbox_id = ? AND message_id = ? ORDER BY rowid').all(mailboxId, messageId).map(toAttachment),

    thread: (mailboxId, threadKey) => db.prepare('SELECT * FROM messages WHERE mailbox_id = ? AND thread_key = ? ORDER BY received_at, seq LIMIT 200').all(mailboxId, threadKey).map(toMessage),

    threadKeyOf(mailboxId, rfcMessageId) {
      if (rfcMessageId === '') return undefined;
      return str(db.prepare('SELECT thread_key FROM messages WHERE mailbox_id = ? AND rfc_message_id = ? LIMIT 1').get(mailboxId, rfcMessageId)?.['thread_key']);
    },

    byRfcId(mailboxId, rfcMessageId) {
      if (rfcMessageId === '') return null;
      const row = db.prepare('SELECT * FROM messages WHERE mailbox_id = ? AND rfc_message_id = ? ORDER BY seq LIMIT 1').get(mailboxId, rfcMessageId);
      return row === undefined ? null : toMessage(row);
    },

    search(query) {
      if (query.mailboxIds.length === 0) return { rows: [], more: false };
      const where: string[] = [`m.mailbox_id IN (${query.mailboxIds.map(() => '?').join(', ')})`];
      const args: SqliteValue[] = [...query.mailboxIds];
      if (query.view === 'bot') where.push('m.withheld_rule IS NULL');
      if (query.view === 'withheld') where.push('m.withheld_rule IS NOT NULL');
      const words = query.text?.trim() ?? '';
      if (words !== '') {
        const match = fts ? ftsQuery(words) : null;
        // Withheld mail is not in the index. For the owner it is found by its subject and sender instead.
        const plain = `(lower(m.subject) LIKE ? ESCAPE '\\' OR lower(m.from_address) LIKE ? ESCAPE '\\' OR lower(COALESCE(m.from_name, '')) LIKE ? ESCAPE '\\')`;
        const like = likeArg(words);
        if (match !== null) {
          if (query.view === 'bot') {
            where.push('m.seq IN (SELECT rowid FROM mail_fts WHERE mail_fts MATCH ?)');
            args.push(match);
          } else {
            where.push(`(m.seq IN (SELECT rowid FROM mail_fts WHERE mail_fts MATCH ?) OR (m.withheld_rule IS NOT NULL AND ${plain}))`);
            args.push(match, like, like, like);
          }
        } else {
          // No index here: the same question, answered by reading. Withheld bodies are still never searched for a bot
          // (the view clause above has already removed them).
          const body = query.view === 'bot' ? `lower(m.body) LIKE ? ESCAPE '\\'` : `(m.withheld_rule IS NULL AND lower(m.body) LIKE ? ESCAPE '\\')`;
          const files = `(m.withheld_rule IS NULL AND EXISTS (SELECT 1 FROM attachments a WHERE a.mailbox_id = m.mailbox_id AND a.message_id = m.message_id AND (lower(a.filename) LIKE ? ESCAPE '\\' OR lower(COALESCE(a.extracted_text, '')) LIKE ? ESCAPE '\\')))`;
          where.push(`(${plain} OR ${body} OR ${files})`);
          args.push(like, like, like, like, like, like);
        }
      }
      if (query.from !== undefined && query.from.trim() !== '') {
        where.push(`(lower(m.from_address) LIKE ? ESCAPE '\\' OR lower(COALESCE(m.from_name, '')) LIKE ? ESCAPE '\\')`);
        args.push(likeArg(query.from.trim()), likeArg(query.from.trim()));
      }
      if (query.subject !== undefined && query.subject.trim() !== '') {
        where.push(`lower(m.subject) LIKE ? ESCAPE '\\'`);
        args.push(likeArg(query.subject.trim()));
      }
      if (query.label !== undefined && query.label.trim() !== '') {
        where.push(`lower(m.labels_json) LIKE ? ESCAPE '\\'`);
        args.push(likeArg(JSON.stringify(query.label.trim())));
      }
      if (query.folder !== undefined && query.folder !== '') {
        const only = folderClause('m.folder', query.folder);
        where.push(only.sql);
        args.push(...only.args);
      }
      if (query.since !== undefined) {
        where.push('m.received_at >= ?');
        args.push(isoOrFallback(query.since, '0000'));
      }
      if (query.until !== undefined) {
        where.push('m.received_at <= ?');
        args.push(isoOrFallback(query.until, '9999'));
      }
      if (query.unreadOnly === true) where.push('m.unread = 1');
      if (query.hasAttachment !== undefined) where.push(`m.has_attachments = ${query.hasAttachment ? 1 : 0}`);
      const limit = Math.max(1, Math.min(Math.floor(query.limit) || 1, 200));
      const rows = db
        .prepare(`SELECT m.* FROM messages m WHERE ${where.join(' AND ')} ORDER BY m.received_at DESC, m.seq DESC LIMIT ?`)
        .all(...args, limit + 1)
        .map(toMessage);
      return { rows: rows.slice(0, limit), more: rows.length > limit };
    },

    releaseWithheld(mailboxId, messageId) {
      return db.transaction(() => {
        const row = db.prepare('SELECT seq, withheld_rule, subject, from_name, from_address, body FROM messages WHERE mailbox_id = ? AND message_id = ?').get(mailboxId, messageId);
        const rule = row === undefined ? undefined : str(row['withheld_rule']);
        if (row === undefined || rule === undefined) return null;
        db.prepare('UPDATE messages SET withheld_rule = NULL, released_rule = ? WHERE mailbox_id = ? AND message_id = ?').run(rule, mailboxId, messageId);
        // The second place a message enters the index: only ever on the owner's own decision.
        if (fts) {
          db.prepare('INSERT INTO mail_fts (rowid, subject, sender, body, attachments) VALUES (?, ?, ?, ?, ?)').run(
            Number(row['seq']),
            String(row['subject']),
            `${str(row['from_name']) ?? ''} ${String(row['from_address'])}`,
            String(row['body']),
            attachmentIndexText(mailboxId, messageId),
          );
        }
        return rule;
      });
    },

    withheldCount(mailboxIds, since, until, folder) {
      if (mailboxIds.length === 0) return 0;
      const where = [`mailbox_id IN (${mailboxIds.map(() => '?').join(', ')})`, 'withheld_rule IS NOT NULL'];
      const args: SqliteValue[] = [...mailboxIds];
      if (folder !== undefined && folder !== '') {
        const only = folderClause('folder', folder);
        where.push(only.sql);
        args.push(...only.args);
      }
      if (since !== undefined) {
        where.push('received_at >= ?');
        args.push(isoOrFallback(since, '0000'));
      }
      if (until !== undefined) {
        where.push('received_at <= ?');
        args.push(isoOrFallback(until, '9999'));
      }
      return Number(db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE ${where.join(' AND ')}`).get(...args)?.['n'] ?? 0);
    },

    counts(mailboxId) {
      const row = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(withheld_rule IS NOT NULL), 0) AS w FROM messages WHERE mailbox_id = ?').get(mailboxId);
      return { messages: Number(row?.['n'] ?? 0), withheld: Number(row?.['w'] ?? 0) };
    },

    setSummary(mailboxId, messageId, hash, json) {
      // A withheld message never gets a summary, whoever asks.
      db.prepare('UPDATE messages SET summary_json = ?, summary_hash = ? WHERE mailbox_id = ? AND message_id = ? AND withheld_rule IS NULL').run(json, hash, mailboxId, messageId);
    },

    summaryByHash: (hash) => str(db.prepare('SELECT summary_json FROM messages WHERE summary_hash = ? AND withheld_rule IS NULL LIMIT 1').get(hash)?.['summary_json']),

    setAttachmentText(mailboxId, messageId, partId, state, text, sniff) {
      db.transaction(() => {
        db.prepare(
          'UPDATE attachments SET state = ?, extracted_text = COALESCE(?, extracted_text), sniff_json = COALESCE(?, sniff_json) WHERE mailbox_id = ? AND message_id = ? AND part_id = ?',
        ).run(state, text ?? null, sniff !== undefined ? JSON.stringify(sniff) : null, mailboxId, messageId, partId);
        if (!fts || text === undefined) return;
        const row = db.prepare('SELECT seq, withheld_rule FROM messages WHERE mailbox_id = ? AND message_id = ?').get(mailboxId, messageId);
        if (row === undefined || str(row['withheld_rule']) !== undefined) return;
        db.prepare('UPDATE mail_fts SET attachments = ? WHERE rowid = ?').run(attachmentIndexText(mailboxId, messageId), Number(row['seq']));
      });
    },

    setAttachmentSummary(mailboxId, messageId, partId, hash, json) {
      db.prepare('UPDATE attachments SET summary_json = ?, summary_hash = ? WHERE mailbox_id = ? AND message_id = ? AND part_id = ?').run(json, hash, mailboxId, messageId, partId);
    },

    attachmentSummaryByHash: (hash) => str(db.prepare('SELECT summary_json FROM attachments WHERE summary_hash = ? LIMIT 1').get(hash)?.['summary_json']),

    deleteOlderThan(mailboxId, beforeIso) {
      return db.transaction(() => {
        const old = db.prepare('SELECT seq, message_id, has_attachments FROM messages WHERE mailbox_id = ? AND received_at < ?').all(mailboxId, isoOrFallback(beforeIso, '0000'));
        let hadFiles = false;
        for (const row of old) {
          const messageId = String(row['message_id']);
          if (!hadFiles && db.prepare(`SELECT 1 AS x FROM attachments WHERE mailbox_id = ? AND message_id = ? AND sha256 <> '' LIMIT 1`).get(mailboxId, messageId) !== undefined) hadFiles = true;
          removeBySeq(Number(row['seq']), mailboxId, messageId);
        }
        return { deleted: old.length, hadFiles };
      });
    },

    keptFiles: (mailboxId) =>
      db
        .prepare(`SELECT sha256, MAX(size_bytes) AS size FROM attachments WHERE mailbox_id = ? AND sha256 <> '' GROUP BY sha256`)
        .all(mailboxId)
        .map((row) => ({ sha256: String(row['sha256']), sizeBytes: Number(row['size']) })),

    purge(mailboxId) {
      db.transaction(() => {
        if (fts) db.prepare('DELETE FROM mail_fts WHERE rowid IN (SELECT seq FROM messages WHERE mailbox_id = ?)').run(mailboxId);
        db.prepare('DELETE FROM attachments WHERE mailbox_id = ?').run(mailboxId);
        db.prepare('DELETE FROM messages WHERE mailbox_id = ?').run(mailboxId);
        db.prepare('DELETE FROM mailboxes WHERE id = ?').run(mailboxId);
        db.prepare('DELETE FROM folder_state WHERE mailbox_id = ?').run(mailboxId);
      });
      scrub();
    },

    close: () => db.close(),
  };
  return store;
}
