import { randomUUID } from 'node:crypto';
import { normaliseMessageId } from './threading';
import { existsSync } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import type { AuditInput } from '../../shared/audit';
import { blockedKindForName } from '../../shared/attachments';
import { attachmentLimits } from '../../shared/attachmentLimits';
import type { MailboxConfig, MailDraft, MailDraftState } from '../../shared/mail';
import { grantFor, MailDraftEdit } from '../../shared/mail';
import type { ReleaseAttachmentResult } from '../../shared/ipc';
import type { Settings } from '../../shared/settings';
import type { AttachmentService } from '../attachments/types';
import type { HostServices, Log } from '../contracts';
import type { SqliteDb, SqliteValue } from '../storage/sqlite';
import { closeIfRefused, openSqlite } from '../storage/sqlite';
import { createWorkspaceAccess } from '../workspace/paths';
import { MAX_DRAFT_ATTACHMENTS, MAX_MESSAGE_ATTACHMENT_BYTES, readOutgoingFile } from './outgoingAttachments';
import { canonicalAddresses, hashPayload, sha256Hex } from './payload';
import { createSender } from './send';
import type { ApprovedSender, Sender } from './send';
import type { MailAttachmentRef, MailOutbox, MailService, MimeCodec, OutgoingMime, SentRecord } from './types';

export interface MailOutboxDeps {
  /** mail/ under the profile folder: outbox.sqlite lives here. */
  dir: string;
  settings(): Settings;
  mail: MailService;
  mime: MimeCodec;
  attachments: AttachmentService;
  approvals: HostServices['approvals'];
  audit: HostServices['audit'];
  /** The bot's containment rules, to resolve where a released attachment goes and where an outgoing one comes from. */
  policy: HostServices['policy'];
  /** Registers the handler that sends a draft the owner allowed from the inbox. */
  deferred: HostServices['deferred'];
  notifyChanged(mailboxId: string): void;
  now(): Date;
  log: Log;
  /** Tests only: where the database comes from. */
  openDb?: (file: string) => SqliteDb;
  /**
   * How long after start the drafts still waiting for an answer are asked
   * about again (an approval given while the host was restarting would
   * otherwise never be acted on). 0 switches it off.
   */
  resumeAfterMs?: number;
}

/** The outbox as the composition root builds it: the seam, what the send tool needs, and housekeeping. */
export interface HostMailOutbox extends MailOutbox, ApprovedSender {
  /** Asks again for every draft still marked as waiting. */
  resumePending(): Promise<void>;
  /** Resolves when no copy is being written to or removed from a mailbox's Drafts folder. */
  idle(): Promise<void>;
  close(): void;
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

/** The version this build reads and writes. */
export const OUTBOX_SCHEMA_VERSION = 3;

/**
 * Entry n takes a database at version n to n + 1. A change of layout is a new
 * entry, never an edit of an old one (X-17): files the owner already has
 * were made by the old ones.
 */
export const OUTBOX_MIGRATIONS: readonly string[] = [
  // 0 -> 1: drafts, and which quarantined attachments the owner gave to which bot.
  `
  CREATE TABLE drafts (
    id TEXT PRIMARY KEY,
    mailbox_id TEXT NOT NULL,
    bot_id TEXT,
    recipients TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    in_reply_to TEXT,
    attachments TEXT NOT NULL,
    state TEXT NOT NULL,
    note TEXT,
    server_draft_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX drafts_by_mailbox ON drafts (mailbox_id, updated_at DESC);
  CREATE TABLE releases (
    sha256 TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    attachment_id TEXT NOT NULL,
    path TEXT NOT NULL,
    released_at TEXT NOT NULL,
    PRIMARY KEY (sha256, bot_id)
  );
  `,
  // 1 -> 2: what was sent, the hash a waiting draft was asked about, and the per-mailbox daily counter (P-322).
  `
  ALTER TABLE drafts ADD COLUMN asked_hash TEXT;
  ALTER TABLE drafts ADD COLUMN sent_message_id TEXT;
  CREATE INDEX drafts_by_asked ON drafts (asked_hash);
  CREATE TABLE send_log (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    draft_id TEXT NOT NULL,
    mailbox_id TEXT NOT NULL,
    bot_id TEXT,
    payload_hash TEXT NOT NULL,
    message_id TEXT NOT NULL,
    sent_at TEXT NOT NULL
  );
  CREATE TABLE send_counts (
    mailbox_id TEXT PRIMARY KEY,
    window_day TEXT NOT NULL,
    window_opened_at TEXT NOT NULL,
    count INTEGER NOT NULL
  );
  `,
  // 2 -> 3: the service's own id for a sent message, and the folder its copy was filed in, where known.
  `
  ALTER TABLE send_log ADD COLUMN server_id TEXT;
  ALTER TABLE send_log ADD COLUMN server_folder TEXT;
  `,
];

/** The file was written by a newer build; writing to a layout this build does not know could damage it. */
export class OutboxSchemaError extends Error {
  constructor(found: number) {
    super(`The drafts file was made by a newer version of the app (layout ${found}; this version knows up to ${OUTBOX_SCHEMA_VERSION}).`);
    this.name = 'OutboxSchemaError';
  }
}

function migrate(db: SqliteDb): number {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get();
  let version = typeof row?.['version'] === 'number' ? row['version'] : 0;
  if (version > OUTBOX_MIGRATIONS.length) throw new OutboxSchemaError(version);
  while (version < OUTBOX_MIGRATIONS.length) {
    const step = OUTBOX_MIGRATIONS[version] as string;
    const next = version + 1;
    // One step, one transaction: a step that fails half way leaves the file at the version it had.
    db.transaction(() => {
      db.exec(step);
      db.exec('DELETE FROM schema_version');
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(next);
    });
    version = next;
  }
  return version;
}

export interface StoredDraft extends MailDraft {
  serverDraftId?: string;
  /** The payload hash the last send request for this draft was made with. */
  askedHash?: string;
  sentMessageId?: string;
}

export interface SendLogRow {
  draftId: string;
  mailboxId: string;
  botId?: string;
  payloadHash: string;
  messageId: string;
  sentAt: string;
  /** The service's own id for the sent message, where the connector returned one. */
  serverId?: string;
  /** The folder the copy was filed in (a password mailbox). */
  serverFolder?: string;
}

export interface OutboxStore {
  schemaVersion(): number;
  get(id: string): StoredDraft | null;
  /** Newest first; discarded drafts are not listed. */
  list(): StoredDraft[];
  put(draft: StoredDraft, createdAt: string): void;
  byAskedHash(hash: string): StoredDraft[];
  byState(state: MailDraftState): StoredDraft[];
  addRelease(row: { sha256: string; botId: string; ref: MailAttachmentRef; path: string; at: string }): void;
  isReleased(sha256: string, botId: string): boolean;
  logSend(row: SendLogRow): void;
  sendLog(mailboxId: string): SendLogRow[];
  /** What was written down when this mailbox sent a message with this Message-ID through the app; null when it sent none. */
  sentRecord(mailboxId: string, messageId: string): SentRecord | null;
  /** Whether a file at this path was handed to this bot from a mail (the path it was copied to), whatever it holds now. */
  isReleasedPath(path: string, botId: string): boolean;
  /**
   * Counts one message against the mailbox's day, or refuses when the day is
   * full. The window belongs to a local calendar day: it is opened (its day
   * and opening time written) by the first send that arrives after the
   * boundary and never moved by later ones, so the count really starts again
   * each day instead of sliding.
   */
  takeSendSlot(mailboxId: string, max: number, now: Date): { ok: true; count: number } | { ok: false; count: number };
  /** Gives back a slot taken for a message that provably did not leave. */
  refundSendSlot(mailboxId: string, now: Date): void;
  sentToday(mailboxId: string, now: Date): number;
  purgeMailbox(mailboxId: string): void;
  close(): void;
}

/** The local calendar day, as the owner's clock shows it. */
export function localDayKey(now: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

type Row = Record<string, unknown>;
const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const DRAFT_STATES: readonly MailDraftState[] = ['draft', 'awaiting-approval', 'sent', 'failed', 'discarded'];

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function toDraft(row: Row): StoredDraft {
  let recipients: { to?: unknown; cc?: unknown; bcc?: unknown } = {};
  let attachments: MailDraft['attachments'] = [];
  try {
    recipients = JSON.parse(String(row['recipients'])) as typeof recipients;
    const parsed = JSON.parse(String(row['attachments'])) as unknown;
    if (Array.isArray(parsed)) {
      attachments = parsed.flatMap((item: unknown) => {
        const file = item as Partial<MailDraft['attachments'][number]> | null;
        return file !== null && typeof file === 'object' && typeof file.name === 'string' && typeof file.path === 'string' && typeof file.sizeBytes === 'number' && typeof file.sha256 === 'string'
          ? [{ name: file.name, path: file.path, sizeBytes: file.sizeBytes, sha256: file.sha256 }]
          : [];
      });
    }
  } catch {
    // A row that cannot be read is shown with what can be: an empty recipient list cannot be sent.
  }
  const state = DRAFT_STATES.find((known) => known === row['state']) ?? 'failed';
  const botId = text(row['bot_id']);
  const inReplyTo = text(row['in_reply_to']);
  const note = text(row['note']);
  const serverDraftId = text(row['server_draft_id']);
  const askedHash = text(row['asked_hash']);
  const sentMessageId = text(row['sent_message_id']);
  return {
    id: String(row['id']),
    mailboxId: String(row['mailbox_id']),
    ...(botId !== undefined ? { botId } : {}),
    to: stringList(recipients.to),
    cc: stringList(recipients.cc),
    bcc: stringList(recipients.bcc),
    subject: String(row['subject']),
    text: String(row['body']),
    ...(inReplyTo !== undefined ? { inReplyTo } : {}),
    attachments,
    state,
    updatedAt: String(row['updated_at']),
    ...(note !== undefined ? { note } : {}),
    ...(serverDraftId !== undefined ? { serverDraftId } : {}),
    ...(askedHash !== undefined ? { askedHash } : {}),
    ...(sentMessageId !== undefined ? { sentMessageId } : {}),
  };
}

/** Opens the store on a database, bringing its layout up to date first. Throws OutboxSchemaError for a newer file. */
export function openOutboxStore(db: SqliteDb): OutboxStore {
  const version = closeIfRefused(db, () => migrate(db));
  const many = (sql: string, ...params: SqliteValue[]): StoredDraft[] => db.prepare(sql).all(...params).map(toDraft);

  const windowOf = (mailboxId: string, now: Date): { day: string; count: number; open: boolean } => {
    const row = db.prepare('SELECT window_day, count FROM send_counts WHERE mailbox_id = ?').get(mailboxId);
    const today = localDayKey(now);
    // Yesterday's row is simply not today's: it is replaced when today's first send arrives, not before.
    if (row === undefined || row['window_day'] !== today) return { day: today, count: 0, open: false };
    return { day: today, count: Number(row['count']), open: true };
  };

  return {
    schemaVersion: () => version,
    get(id) {
      const row = db.prepare('SELECT * FROM drafts WHERE id = ?').get(id);
      return row === undefined ? null : toDraft(row);
    },
    list: () => many("SELECT * FROM drafts WHERE state != 'discarded' ORDER BY updated_at DESC, id LIMIT 500"),
    put(draft, createdAt) {
      db.prepare(
        `INSERT INTO drafts (id, mailbox_id, bot_id, recipients, subject, body, in_reply_to, attachments, state, note, server_draft_id, asked_hash, sent_message_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET recipients = excluded.recipients, subject = excluded.subject, body = excluded.body, in_reply_to = excluded.in_reply_to,
           attachments = excluded.attachments, state = excluded.state, note = excluded.note, server_draft_id = excluded.server_draft_id,
           asked_hash = excluded.asked_hash, sent_message_id = excluded.sent_message_id, updated_at = excluded.updated_at`,
      ).run(
        draft.id,
        draft.mailboxId,
        draft.botId ?? null,
        JSON.stringify({ to: draft.to, cc: draft.cc, bcc: draft.bcc }),
        draft.subject,
        draft.text,
        draft.inReplyTo ?? null,
        JSON.stringify(draft.attachments),
        draft.state,
        draft.note ?? null,
        draft.serverDraftId ?? null,
        draft.askedHash ?? null,
        draft.sentMessageId ?? null,
        createdAt,
        draft.updatedAt,
      );
    },
    byAskedHash: (hash) => many('SELECT * FROM drafts WHERE asked_hash = ?', hash),
    byState: (state) => many('SELECT * FROM drafts WHERE state = ? ORDER BY updated_at', state),
    addRelease(row) {
      db.prepare(
        `INSERT INTO releases (sha256, bot_id, mailbox_id, message_id, attachment_id, path, released_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(sha256, bot_id) DO UPDATE SET path = excluded.path, released_at = excluded.released_at`,
      ).run(row.sha256, row.botId, row.ref.mailboxId, row.ref.messageId, row.ref.attachmentId, row.path, row.at);
    },
    isReleased: (sha256, botId) => db.prepare('SELECT 1 AS found FROM releases WHERE sha256 = ? AND bot_id = ?').get(sha256, botId) !== undefined,
    // Compared without regard to case: on Windows and on a Mac the same file answers to both spellings. (Where
    // case does tell two files apart, a file beside a handed-over one that differs only in case counts as it.)
    isReleasedPath: (path, botId) => {
      const wanted = path.toLowerCase();
      return db
        .prepare('SELECT path FROM releases WHERE bot_id = ?')
        .all(botId)
        .some((row) => String((row as { path?: unknown }).path).toLowerCase() === wanted);
    },
    sentRecord(mailboxId, messageId) {
      if (messageId === '') return null;
      const row = db.prepare('SELECT server_id, server_folder FROM send_log WHERE mailbox_id = ? AND message_id = ? ORDER BY seq DESC LIMIT 1').get(mailboxId, messageId);
      if (row === undefined) return null;
      const serverId = text(row['server_id']);
      const folder = text(row['server_folder']);
      return { ...(serverId !== undefined ? { serverId } : {}), ...(folder !== undefined ? { folder } : {}) };
    },
    logSend(row) {
      db.prepare('INSERT INTO send_log (draft_id, mailbox_id, bot_id, payload_hash, message_id, sent_at, server_id, server_folder) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        row.draftId,
        row.mailboxId,
        row.botId ?? null,
        row.payloadHash,
        row.messageId,
        row.sentAt,
        row.serverId ?? null,
        row.serverFolder ?? null,
      );
    },
    sendLog: (mailboxId) =>
      db
        .prepare('SELECT * FROM send_log WHERE mailbox_id = ? ORDER BY seq')
        .all(mailboxId)
        .map((row) => {
          const botId = text(row['bot_id']);
          const serverId = text(row['server_id']);
          const serverFolder = text(row['server_folder']);
          return {
            draftId: String(row['draft_id']),
            mailboxId: String(row['mailbox_id']),
            ...(botId !== undefined ? { botId } : {}),
            payloadHash: String(row['payload_hash']),
            messageId: String(row['message_id']),
            sentAt: String(row['sent_at']),
            ...(serverId !== undefined ? { serverId } : {}),
            ...(serverFolder !== undefined ? { serverFolder } : {}),
          };
        }),
    takeSendSlot(mailboxId, max, now) {
      return db.transaction(() => {
        const current = windowOf(mailboxId, now);
        if (current.count >= max) return { ok: false as const, count: current.count };
        if (current.open) {
          db.prepare('UPDATE send_counts SET count = count + 1 WHERE mailbox_id = ?').run(mailboxId);
        } else {
          db.prepare(
            `INSERT INTO send_counts (mailbox_id, window_day, window_opened_at, count) VALUES (?, ?, ?, 1)
             ON CONFLICT(mailbox_id) DO UPDATE SET window_day = excluded.window_day, window_opened_at = excluded.window_opened_at, count = 1`,
          ).run(mailboxId, current.day, now.toISOString());
        }
        return { ok: true as const, count: current.count + 1 };
      });
    },
    refundSendSlot(mailboxId, now) {
      db.prepare('UPDATE send_counts SET count = count - 1 WHERE mailbox_id = ? AND window_day = ? AND count > 0').run(mailboxId, localDayKey(now));
    },
    sentToday: (mailboxId, now) => windowOf(mailboxId, now).count,
    purgeMailbox(mailboxId) {
      db.transaction(() => {
        for (const table of ['drafts', 'releases', 'send_log', 'send_counts']) db.prepare(`DELETE FROM ${table} WHERE mailbox_id = ?`).run(mailboxId);
      });
    },
    close: () => db.close(),
  };
}

// ---------------------------------------------------------------------------
// The outbox
// ---------------------------------------------------------------------------

const UNAVAILABLE = 'Drafts cannot be kept on this computer right now, so nothing was saved or sent.';
const MIRROR_TIMEOUT_MS = 20_000;
/** A copy with large files is given longer, by its size: a second for every 64 KiB, and never more than ten minutes more. */
export const mirrorTimeoutMs = (bytes: number): number => MIRROR_TIMEOUT_MS + Math.min(10 * 60_000, Math.ceil(bytes / (64 * 1024)) * 1000);
const RELEASE_FOLDER = 'from-mail';

/** A file name that is safe inside a workspace on any system: no folders, no control characters, not hidden, not too long. */
export function safeFileName(name: string): string {
  const base = name
    .replace(/[\\/]/g, '_')
    // eslint-disable-next-line no-control-regex -- control characters are exactly what must not reach a file name
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
    .slice(0, 120);
  return base === '' ? 'attachment' : base;
}

/**
 * Drafts and the send path.
 *
 * A draft is a row in mail/outbox.sqlite. Whoever changes it (a bot or the
 * owner) changes what the canonical payload hashes to, so an approval given
 * for the earlier text can no longer be used: nothing has to remember to
 * cancel it. Sending is in ./send; this file keeps the drafts, the record of
 * which quarantined attachments the owner gave to which bot, and the copies
 * in the mailbox's own Drafts folder.
 */
export function createMailOutbox(deps: MailOutboxDeps): HostMailOutbox {
  let store: OutboxStore | null = null;
  let broken = false;
  let closed = false;

  const openStore = (): OutboxStore | null => {
    if (store !== null || broken || closed) return store;
    try {
      store = openOutboxStore((deps.openDb ?? openSqlite)(join(deps.dir, 'outbox.sqlite')));
    } catch (err) {
      // No store means no drafts and no sending; it never means "send without a record".
      broken = true;
      deps.log('the drafts file could not be opened', err);
    }
    return store;
  };
  const needStore = (): OutboxStore => {
    const opened = openStore();
    if (opened === null) throw new Error(UNAVAILABLE);
    return opened;
  };

  const mailboxOf = (id: string): MailboxConfig | undefined => deps.settings().mail.mailboxes.find((mailbox) => mailbox.id === id);

  const audit = async (entry: AuditInput): Promise<void> => {
    try {
      await deps.audit.append(entry);
    } catch (err) {
      deps.log('a mail record could not be written to the activity log', err);
    }
  };

  const changed = (mailboxId: string): void => {
    try {
      deps.notifyChanged(mailboxId);
    } catch (err) {
      deps.log('the page could not be told about a draft', err);
    }
  };

  const view = (draft: StoredDraft): MailDraft => {
    const { serverDraftId: _server, askedHash: _asked, sentMessageId: _sent, ...shown } = draft;
    return shown;
  };

  /** Identifiers and a hash of the draft's content, for the activity log. Never the content. */
  const contentHash = (draft: MailDraft): string =>
    hashPayload({
      mailboxId: draft.mailboxId,
      to: canonicalAddresses(draft.to),
      cc: canonicalAddresses(draft.cc),
      bcc: canonicalAddresses(draft.bcc),
      subject: draft.subject,
      text: draft.text,
      inReplyTo: draft.inReplyTo ?? null,
      attachments: draft.attachments.map((file) => file.sha256),
    });

  const sender: Sender = createSender({
    deps,
    store: needStore,
    mailboxOf,
    audit,
    changed,
  });

  /**
   * Work on the mailbox's own Drafts folder, one step at a time per draft and
   * never in the way: the draft kept here is the real one, so saving it does
   * not wait for a mail server, and a server that is slow or away costs the
   * owner nothing but the copy.
   */
  const chains = new Map<string, Promise<void>>();
  const later = (id: string, work: () => Promise<void>): void => {
    const next = (chains.get(id) ?? Promise.resolve()).then(work).catch((err: unknown) => deps.log('a copy in a Drafts folder could not be kept up to date', err));
    chains.set(id, next);
    void next.then(() => {
      if (chains.get(id) === next) chains.delete(id);
    });
  };

  /** Copies the draft, as it is when its turn comes, into the mailbox's Drafts folder where the server keeps one. */
  const mirrorLater = (id: string): void =>
    later(id, async () => {
      if (closed) return;
      const draft = openStore()?.get(id) ?? null;
      if (draft === null || (draft.state !== 'draft' && draft.state !== 'awaiting-approval' && draft.state !== 'failed')) return;
      const mailbox = mailboxOf(draft.mailboxId);
      if (mailbox === undefined || !mailbox.enabled) return;
      const connector = deps.mail.connector(draft.mailboxId);
      if (!connector.capabilities().serverDrafts) return;
      const files = await sender.readFiles(draft);
      const source: OutgoingMime = {
        from: { address: mailbox.address },
        to: draft.to.map((address) => ({ address })),
        cc: draft.cc.map((address) => ({ address })),
        bcc: draft.bcc.map((address) => ({ address })),
        subject: draft.subject,
        text: draft.text,
        ...(draft.inReplyTo !== undefined ? { inReplyTo: draft.inReplyTo } : {}),
        attachments: files.ok ? files.files.map((file) => ({ filename: file.name, mime: file.mime, content: file.bytes })) : [],
        messageId: sender.newMessageId(mailbox),
        date: deps.now().toISOString(),
      };
      // The parts go along with the whole: a service that takes a large message only in pieces makes the copy from them.
      const raw = deps.mime.compose(source);
      const saved = await connector.saveDraft(raw, draft.serverDraftId, AbortSignal.timeout(mirrorTimeoutMs(raw.byteLength)), source);
      if (closed) return;
      // Only the server's id is written back, onto the row as it is now: an edit made meanwhile is not undone.
      const latest = openStore()?.get(id) ?? null;
      if (latest !== null && latest.serverDraftId !== saved.draftId) openStore()?.put({ ...latest, serverDraftId: saved.draftId }, latest.updatedAt);
    });

  /** Takes the copy out of the mailbox's Drafts folder: the draft was sent or discarded. */
  const removeLater = (id: string): void =>
    later(id, async () => {
      if (closed) return;
      const draft = openStore()?.get(id) ?? null;
      if (draft === null || draft.serverDraftId === undefined) return;
      const serverDraftId = draft.serverDraftId;
      await deps.mail.connector(draft.mailboxId).deleteDraft(serverDraftId, AbortSignal.timeout(MIRROR_TIMEOUT_MS));
      if (closed) return;
      const latest = openStore()?.get(id) ?? null;
      if (latest !== null && latest.serverDraftId === serverDraftId) {
        const { serverDraftId: _gone, ...rest } = latest;
        openStore()?.put(rest, latest.updatedAt);
      }
    });
  sender.onSent((draft) => {
    removeLater(draft.id);
    return Promise.resolve();
  });

  const outbox: HostMailOutbox = {
    list() {
      const opened = openStore();
      return Promise.resolve(opened === null ? [] : opened.list().map(view));
    },

    get(id) {
      const found = openStore()?.get(id) ?? null;
      return Promise.resolve(found === null || found.state === 'discarded' ? null : view(found));
    },

    async save(input, by, botId) {
      const db = needStore();
      const parsed = MailDraftEdit.safeParse(input);
      if (!parsed.success) throw new Error('This draft cannot be saved: an address is not a usable email address, or a part of it is too long.');
      const edit = parsed.data;
      if (by === 'bot' && (botId === undefined || botId === '')) throw new Error('A draft written by a bot needs to say which bot.');

      const existing = edit.id === undefined ? null : db.get(edit.id);
      if (edit.id !== undefined && (existing === null || existing.state === 'discarded')) throw new Error('This draft no longer exists.');
      if (existing !== null && existing.state === 'sent') throw new Error('This message has already been sent, so it cannot be changed.');
      // A bot changes only what it wrote itself: not another bot's draft and not the owner's.
      if (existing !== null && by === 'bot' && existing.botId !== botId) throw new Error('This draft no longer exists.');
      if (existing !== null && existing.mailboxId !== edit.mailboxId) throw new Error('A draft stays with the mailbox it was written for. Write a new one for the other mailbox.');

      const mailbox = mailboxOf(edit.mailboxId);
      if (mailbox === undefined || !mailbox.enabled) throw new Error('This mailbox is not connected.');
      if (by === 'bot' && !grantFor(deps.settings(), botId as string, edit.mailboxId).draft) throw new Error('This bot may not write drafts for that mailbox.');

      const removed = new Set(edit.removeAttachments ?? []);
      const now = deps.now().toISOString();
      const inReplyTo = edit.inReplyTo !== undefined && edit.inReplyTo.trim() !== '' ? edit.inReplyTo.trim() : undefined;
      const draft: StoredDraft = {
        id: existing?.id ?? `d-${randomUUID()}`,
        mailboxId: edit.mailboxId,
        ...(existing !== null ? (existing.botId !== undefined ? { botId: existing.botId } : {}) : by === 'bot' ? { botId: botId as string } : {}),
        to: edit.to.map((address) => address.trim()),
        cc: edit.cc.map((address) => address.trim()),
        bcc: edit.bcc.map((address) => address.trim()),
        subject: edit.subject,
        text: edit.text,
        ...(inReplyTo !== undefined ? { inReplyTo } : {}),
        attachments: (existing?.attachments ?? []).filter((file) => !removed.has(file.sha256)),
        // Whatever it was waiting for was asked about the earlier text. It is a draft again.
        state: 'draft',
        updatedAt: now,
        ...(existing?.serverDraftId !== undefined ? { serverDraftId: existing.serverDraftId } : {}),
        // Kept, so that an answer to the earlier request finds this draft and asks afresh for what it says now.
        ...(existing?.askedHash !== undefined ? { askedHash: existing.askedHash } : {}),
      };
      db.put(draft, now);
      mirrorLater(draft.id);
      await audit({
        kind: 'mail',
        ...(by === 'bot' ? { botId: botId as string } : {}),
        action: 'mail-draft',
        status: existing === null ? 'draft-created' : 'draft-changed',
        resource: `mailbox:${draft.mailboxId}/draft:${draft.id}`,
        detail: `by ${by}; recipients ${draft.to.length + draft.cc.length + draft.bcc.length}; attachments ${draft.attachments.length}`,
        payloadHash: contentHash(draft),
      });
      changed(draft.mailboxId);
      return view(draft);
    },

    async discard(id) {
      const db = openStore();
      const draft = db?.get(id) ?? null;
      if (db === null || draft === null || draft.state === 'discarded') return;
      // A sent message is history, not a draft: it stays in the list of what went out.
      if (draft.state === 'sent') return;
      const now = deps.now().toISOString();
      // The server's id stays on the row until the copy there is gone.
      const { askedHash: _asked, note: _note, ...rest } = draft;
      db.put({ ...rest, state: 'discarded', updatedAt: now }, now);
      removeLater(draft.id);
      await audit({ kind: 'mail', action: 'mail-draft', status: 'draft-discarded', resource: `mailbox:${draft.mailboxId}/draft:${draft.id}`, payloadHash: contentHash(draft) });
      changed(draft.mailboxId);
    },

    async payloadFor(id) {
      const built = await sender.describe(id);
      return { payload: built.payload, facts: built.facts };
    },

    describeSend: (id, by) => sender.describeForBot(id, by),

    async attach(id, file, botId) {
      const db = needStore();
      const existing = db.get(id);
      if (existing === null || existing.state === 'discarded' || existing.botId !== botId) throw new Error('This draft no longer exists.');
      if (existing.state === 'sent') throw new Error('This message has already been sent, so it cannot be changed.');
      if (!grantFor(deps.settings(), botId, existing.mailboxId).draft) throw new Error('This bot may not write drafts for that mailbox.');
      if (existing.attachments.length >= MAX_DRAFT_ATTACHMENTS) throw new Error(`A message can carry at most ${MAX_DRAFT_ATTACHMENTS} files.`);

      const policy = await deps.policy.sandbox(botId);
      if (policy === null) throw new Error('This bot no longer exists.');
      // Checked here again, whatever the caller did: this is the only door a file comes through onto a draft.
      const checked = await readOutgoingFile({
        path: file.abs,
        botId,
        workspace: createWorkspaceAccess(policy),
        maxFileBytes: attachmentLimits(deps.settings()).maxFileBytes,
        isQuarantinedMail: (sha256) => deps.attachments.isQuarantinedMail(sha256),
        isReleased: (sha256, bot) => Promise.resolve(db.isReleased(sha256, bot)),
        wasHandedOver: (abs, bot) => db.isReleasedPath(abs, bot),
      });
      if (!checked.ok) throw new Error(checked.message);
      if (existing.attachments.some((entry) => entry.sha256 === checked.sha256)) return view(existing);
      const total = existing.attachments.reduce((sum, entry) => sum + entry.sizeBytes, 0) + checked.sizeBytes;
      if (total > MAX_MESSAGE_ATTACHMENT_BYTES) throw new Error('Together the files on this message would be larger than 25 MB, which most mail servers refuse.');

      const now = deps.now().toISOString();
      const name = safeFileName(file.name === '' ? checked.name : file.name);
      const draft: StoredDraft = {
        ...existing,
        attachments: [...existing.attachments, { name, path: checked.abs, sizeBytes: checked.sizeBytes, sha256: checked.sha256 }],
        state: 'draft',
        updatedAt: now,
      };
      delete draft.note;
      db.put(draft, now);
      mirrorLater(draft.id);
      await audit({
        kind: 'mail',
        botId,
        action: 'mail-draft',
        status: 'draft-changed',
        resource: `mailbox:${draft.mailboxId}/draft:${draft.id}`,
        detail: `file attached; attachments ${draft.attachments.length}`,
        payloadHash: contentHash(draft),
      });
      changed(draft.mailboxId);
      return view(draft);
    },

    send: (id, signal) => sender.askAndSend(id, { unattended: true, signal }).then((result) => ({ ok: result.state === 'sent', message: result.message })),
    sendApproved: (id, payloadHash, signal) => sender.deliver(id, payloadHash, signal),
    requestSendAsOwner: (id) => sender.requestAsOwner(id),
    resumePending: () => sender.resumePending(),

    isReleased(sha256, botId) {
      return Promise.resolve(openStore()?.isReleased(sha256, botId) ?? false);
    },

    sentRecord(mailboxId, messageId) {
      try {
        return openStore()?.sentRecord(mailboxId, normaliseMessageId(messageId)) ?? null;
      } catch {
        // Not known is not "sent here".
        return null;
      }
    },

    async release(ref, botId): Promise<ReleaseAttachmentResult> {
      const no = (message: string): ReleaseAttachmentResult => ({ ok: false, message });
      const db = openStore();
      if (db === null) return no(UNAVAILABLE);
      const found = await deps.mail.attachmentRef(ref).catch(() => null);
      if (found === null) return no('This attachment is no longer kept on this computer.');
      // Decided by what the file is, never by what it is called: a blocked, disguised or macro file stays where it is.
      if (found.state === 'blocked' || blockedKindForName(found.filename) !== null) return no('This kind of file can run programs, so it is never handed to a bot.');
      if (found.sniff.mismatch) return no('This file is not what its name says it is, so it is not handed to a bot.');
      if (found.sniff.macro) return no('This file contains macros, so it is not handed to a bot.');

      const bytes = await deps.attachments.readOriginal(found.sha256).catch(() => null);
      // The original, byte for byte: never the text that was extracted from it and never a preview (P-318).
      if (bytes === null || sha256Hex(bytes) !== found.sha256) return no('The original file could not be read back, so nothing was copied.');

      const policy = await deps.policy.sandbox(botId);
      if (policy === null) return no('This bot no longer exists.');
      const workspace = createWorkspaceAccess(policy);
      const clean = safeFileName(found.filename);
      const ext = extname(clean);
      const stem = ext === '' ? clean : clean.slice(0, -ext.length);
      let written: { abs: string; rel: string } | null = null;
      for (let n = 0; n < 50 && written === null; n += 1) {
        const candidate = `${RELEASE_FOLDER}/${n === 0 ? clean : `${stem}-${n + 1}${ext}`}`;
        const resolved = await workspace.resolve(candidate, 'write');
        if (!resolved.ok) return no('The file could not be put in this bot\'s folder.');
        try {
          await mkdir(dirname(resolved.abs), { recursive: true });
          // 'wx': an existing file is never replaced, and a link planted at that name is not followed.
          const handle = await open(resolved.abs, 'wx', 0o600);
          try {
            await handle.writeFile(bytes);
          } finally {
            await handle.close();
          }
          written = { abs: resolved.abs, rel: resolved.rel };
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
            deps.log('a released attachment could not be written', err);
            return no('The file could not be written to this bot\'s folder.');
          }
        }
      }
      if (written === null) return no('There are already too many files with this name in the bot\'s folder.');

      db.addRelease({ sha256: found.sha256, botId, ref, path: written.abs, at: deps.now().toISOString() });
      await audit({
        kind: 'attachment',
        botId,
        action: 'write',
        status: 'released',
        resource: `mailbox:${ref.mailboxId}/message:${ref.messageId}/attachment:${ref.attachmentId}`.slice(0, 2048),
        detail: `original bytes copied to the bot's folder; ${bytes.byteLength} bytes`,
        payloadHash: found.sha256,
      });
      return { ok: true, path: written.rel };
    },

    purgeMailbox(mailboxId) {
      try {
        openStore()?.purgeMailbox(mailboxId);
      } catch (err) {
        deps.log(`the drafts of ${mailboxId} could not be cleared`, err);
        return Promise.reject(new Error('The drafts of this mailbox could not be cleared.'));
      }
      return Promise.resolve();
    },

    idle: async () => {
      while (chains.size > 0) await Promise.all([...chains.values()]);
    },

    close() {
      closed = true;
      if (resumeTimer !== undefined) clearTimeout(resumeTimer);
      try {
        store?.close();
      } catch {
        // Already closed.
      }
      store = null;
    },
  };

  const resumeAfterMs = deps.resumeAfterMs ?? 5000;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  if (resumeAfterMs > 0) {
    resumeTimer = setTimeout(() => {
      // Only when there is a drafts file already: looking must not be what creates one.
      if (!closed && (store !== null || existsSync(join(deps.dir, 'outbox.sqlite')))) {
        void sender.resumePending().catch((err: unknown) => deps.log('waiting drafts could not be asked about again', err));
      }
    }, resumeAfterMs);
    // Never a reason to keep the process alive.
    resumeTimer.unref();
  }

  return outbox;
}
