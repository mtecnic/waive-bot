/**
 * The seams of the mail subsystem. Types only: the modules behind them are
 * built separately and meet here. Nothing in this file may be changed by a
 * module that implements it.
 *
 * Everything that comes out of a mailbox is untrusted input. A bot never
 * receives a message body: it receives a `ReaderSummary` written by a model
 * call that had no tools, and mail withheld by the deterministic pre-filter
 * (codes, resets, security alerts) reaches no model and no bot search at all.
 */
import type { ApprovalRequestInput } from '../../shared/approvals';
import type { SniffResult } from '../../shared/attachments';
import type {
  CertificateInfo,
  DocumentSummary,
  MailAddress,
  MailAttachmentState,
  MailAttachmentView,
  MailboxConfig,
  MailboxCredential,
  MailboxStatus,
  MailConnectResult,
  MailConnectTrust,
  MailReleaseHeldResult,
  MailDraft,
  MailDraftEdit,
  MailFolderInfo,
  MailMessageMeta,
  MailMessageView,
  MailNeed,
  MailProviderKind,
  MailQuery,
  MailSendPayload,
  MailUse,
  ReaderSummary,
} from '../../shared/mail';
import type { MailRequestSendResult, ReleaseAttachmentResult } from '../../shared/ipc';
import type { Settings } from '../../shared/settings';
import type { Log } from '../contracts';

/** A message as its server names it. `id` is the provider's own id (a Gmail id, a Graph id, or "<uidvalidity>:<uid>" for IMAP). */
export interface RawMailRef {
  id: string;
  threadId?: string;
  folder?: string;
}

/** One message, parsed. Every string in it was written by the sender. */
export interface ParsedMail {
  /** The Message-ID header, without angle brackets. Empty when the message has none. */
  messageId: string;
  inReplyTo?: string;
  references: string[];
  from: MailAddress;
  replyTo?: MailAddress;
  to: MailAddress[];
  cc: MailAddress[];
  bcc: MailAddress[];
  subject: string;
  /** ISO 8601, from the Date header; the time of receipt is the store's, not this. */
  date: string;
  text?: string;
  html?: string;
  headers: { name: string; value: string }[];
  attachments: { partId: string; filename: string; declaredMime: string; inline: boolean; content: Uint8Array }[];
  /** Every Authentication-Results header, top first. Which of them to believe is decided elsewhere (only the owner's own server's). */
  authResults: string[];
  /** Sent by a machine: Auto-Submitted other than "no", a list or bulk precedence, or an auto-reply marker. */
  autoSubmitted: boolean;
}

export interface OutgoingMime {
  from: MailAddress;
  to: MailAddress[];
  cc: MailAddress[];
  bcc: MailAddress[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
  attachments: { filename: string; mime: string; content: Uint8Array }[];
  messageId: string;
  /** ISO 8601. */
  date: string;
}

export interface MimeCodec {
  /** Never throws for a malformed message: what cannot be read is left out. Never fetches anything. */
  parse(raw: Uint8Array): ParsedMail;
  /** The bytes to hand to a server. Bcc recipients are in the envelope only, never in a header. */
  compose(message: OutgoingMime): Uint8Array;
}

export type MailConnectorErrorKind = 'auth' | 'needs-sign-in' | 'rate-limit' | 'unavailable' | 'not-found' | 'tls' | 'plaintext-refused' | 'protocol' | 'timeout';

/** What a mailbox connector throws. The message is plain language and holds no credential and no message content. */
export class MailConnectorError extends Error {
  readonly kind: MailConnectorErrorKind;
  readonly retryAfterMs?: number;
  /** With 'tls': what the server presented, so the owner can decide to accept exactly it. */
  readonly certificate?: CertificateInfo;
  /**
   * With 'auth': the server said in so many words that sign-in with a password is switched off for this mailbox
   * ("basic authentication is disabled"). A fact about the reply, never the reply's text.
   */
  readonly passwordSignInOff?: boolean;

  constructor(kind: MailConnectorErrorKind, message: string, extra: { retryAfterMs?: number; certificate?: CertificateInfo; passwordSignInOff?: boolean } = {}) {
    super(message);
    this.name = 'MailConnectorError';
    this.kind = kind;
    if (extra.retryAfterMs !== undefined) this.retryAfterMs = extra.retryAfterMs;
    if (extra.certificate !== undefined) this.certificate = extra.certificate;
    if (extra.passwordSignInOff === true) this.passwordSignInOff = true;
  }
}

/**
 * Whether a server's refusal of a password says that passwords are switched off, not that this one is wrong.
 * Microsoft 365 answers so when the organisation has "basic authentication" off: on sending with
 * "535 5.7.139 Authentication unsuccessful, basic authentication is disabled" or "SmtpClientAuthentication is
 * disabled for the Tenant", on reading with a text that names "BasicAuthBlocked". Other servers use similar words.
 */
export function saysPasswordSignInOff(reply: string): boolean {
  return /\b5\.7\.139\b|basic ?auth(?:entication)?\b[^.\n]{0,60}\b(?:disabled|blocked|not (?:allowed|supported|enabled)|turned off|switched off)|basicauthblocked|smtpclientauthentication is disabled/i.test(reply.slice(0, 2000));
}

/** Asks main for the mailbox's credential, for one use. Called per operation; a connector keeps nothing between calls. */
export interface MailCredentialSource {
  /** Rejects with a MailConnectorError ('needs-sign-in' or 'auth') when main releases nothing. */
  get(use: MailUse, opts?: { fresh?: boolean }): Promise<MailboxCredential>;
}

export interface MailboxCapabilities {
  labels: boolean;
  folders: boolean;
  threads: boolean;
  /** Drafts saved through the connector show up in the owner's own mail program. */
  serverDrafts: boolean;
  /** The server keeps the sent copy itself (Gmail, Graph); otherwise the caller appends one. */
  savesSentCopy: boolean;
}

export interface MailModification {
  addLabels?: string[];
  removeLabels?: string[];
  moveTo?: 'archive' | 'trash' | 'junk' | 'inbox' | string;
  markRead?: boolean;
}

export interface MailSyncResult {
  added: RawMailRef[];
  changed: RawMailRef[];
  /** Ids of messages that are gone. */
  removed: string[];
  /** Opaque; handed back on the next call. */
  cursor: string;
}

/**
 * One mailbox on one provider. Gmail, Microsoft Graph and IMAP with SMTP
 * all look like this to the rest of the app. A connector sends exactly the
 * bytes it is given and decides nothing: whether a message may be sent was
 * settled before `send` is called.
 */
export interface MailboxConnector {
  readonly mailboxId: string;
  readonly provider: MailProviderKind;
  capabilities(): MailboxCapabilities;
  /** Signs in and reports whose mailbox this is, and for a password mailbox why its servers' certificates were trusted when that is worth saying. */
  check(signal: AbortSignal): Promise<{ address: string; trust?: MailConnectTrust }>;
  /** Changes since `cursor`; with null, everything since `sinceIso` up to `max` messages, newest first. */
  /** `folder` is a folder's name as the server gives it; absent means the inbox. Only a connector whose `capabilities().folders` is true is ever given one. */
  sync(cursor: string | null, opts: { sinceIso: string; max: number; folder?: string }, signal: AbortSignal): Promise<MailSyncResult>;
  fetchRaw(ref: RawMailRef, signal: AbortSignal): Promise<{ raw: Uint8Array; labels: string[]; receivedAt: string; unread: boolean }>;
  modify(ref: RawMailRef, change: MailModification, signal: AbortSignal): Promise<void>;
  /**
   * `source` is what `raw` was composed from, as for `send`: a connector whose service takes a large message
   * only in pieces makes the draft from it. Every other connector stores `raw` and ignores it.
   */
  saveDraft(raw: Uint8Array, existing: string | undefined, signal: AbortSignal, source?: OutgoingMime): Promise<{ draftId: string }>;
  deleteDraft(draftId: string, signal: AbortSignal): Promise<void>;
  /**
   * `source` is what `raw` was composed from. A connector whose service takes a large message only in pieces
   * (Microsoft Graph: the text first, then each file) composes those pieces from it; every other connector
   * sends `raw` and ignores it. Without it such a connector refuses a message that is too large for one request.
   */
  /**
   * `id`: the service's own id for the message as it now lies in the mailbox, where the service gives one (the
   * message id of Gmail; for a password mailbox the place of the copy this connector filed, with `folder` the
   * folder it filed it in, named as people read it). It is what later tells the mailbox's own message from one
   * that merely carries the same Message-ID (mail/service.ts, `sentHere`). Left out where nothing of the kind
   * is known.
   */
  send(raw: Uint8Array, envelope: { from: string; to: string[] }, opts: { threadId?: string; source?: OutgoingMime }, signal: AbortSignal): Promise<{ id?: string; folder?: string }>;
  /** The folders the server has, for the owner to choose from. Empty where the provider has none to offer. */
  listFolders(signal: AbortSignal): Promise<MailFolderInfo[]>;
  /**
   * Waits on the server for news in one folder (IMAP IDLE) and calls `onChange` each time there is some.
   * Resolves when `signal` fires; rejects with a MailConnectorError when the wait cannot be kept up, and the
   * caller falls back to looking every few minutes. Absent on a connector whose server has no such wait.
   * The wait is renewed every `refreshMs`, because servers drop one that is left standing.
   */
  idle?(folder: string, opts: { refreshMs: number; onChange(): void }, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

export interface MailConnectorDeps {
  credentials: MailCredentialSource;
  mime: MimeCodec;
  /** Test builds only: a mock Gmail or Graph server on loopback. */
  apiBase?: string;
  /** Test builds only: mail server name -> "127.0.0.1:port". */
  testHosts?: Record<string, string>;
  /** Test builds only: a PEM file with the certificate authority the mock servers' certificates chain to. */
  testCaFile?: string;
  fetch?: typeof fetch;
  /** Test builds only: the first pause before an upload that broke off is picked up again (it doubles each time). */
  uploadRetryBaseMs?: number;
  now(): Date;
  log: Log;
}

export type MailConnectorFactory = (mailbox: MailboxConfig, deps: MailConnectorDeps) => MailboxConnector;

/** Who is asking, for a bot's tool call: the grant is checked for this bot, and the reader's model call is metered to this run. */
export interface MailAccess {
  botId: string;
  scope: { runId: string; taskId: string; botId: string };
  signal: AbortSignal;
}

export interface MailThreadMessage extends MailMessageMeta {
  summary: ReaderSummary;
  attachments: { id: string; filename: string; sizeBytes: number; state: MailAttachmentState }[];
}

export interface MailAttachmentRef {
  mailboxId: string;
  messageId: string;
  attachmentId: string;
}

/** What the mail tools may do. Every method checks the bot's grant for the mailbox itself; a tool cannot skip it. */
export interface MailReadApi {
  mailboxesFor(botId: string, need: MailNeed): MailboxConfig[];
  /** Local search. Withheld mail is never in `rows`; `withheld` only says how many matches were kept back. */
  search(access: MailAccess, query: MailQuery): Promise<{ rows: MailMessageMeta[]; withheld: number; more: boolean }>;
  /** Null when there is no such thread, or the bot may not read that mailbox. */
  readThread(access: MailAccess, ref: { mailboxId: string; messageId: string }): Promise<{ messages: MailThreadMessage[]; withheld: number } | null>;
  readAttachment(access: MailAccess, ref: MailAttachmentRef): Promise<{ ok: true; filename: string; summary: DocumentSummary; note?: string } | { ok: false; message: string }>;
  organise(access: MailAccess, ref: { mailboxId: string; messageIds: string[] }, change: MailModification): Promise<{ changed: number }>;
  /** Facts about a reply, from the store alone: whether `inReplyTo` is a message this mailbox holds and the recipients were on its thread. */
  threadFacts(
    mailboxId: string,
    inReplyTo: string | undefined,
    recipients: string[],
  ): {
    replyInThread: boolean;
    autoSubmittedThread: boolean;
    references: string[];
    providerThreadId?: string;
    /** Who wrote the last message of that thread that did not come from the mailbox itself; null when none did. Left out when the thread is not known. */
    latestInboundFrom?: string | null;
  };
  attachmentRef(ref: MailAttachmentRef): Promise<{ sha256: string; filename: string; sniff: SniffResult; state: MailAttachmentState } | null>;
  /** Throws a MailConnectorError('unavailable') for a mailbox that is unknown or switched off. */
  connector(mailboxId: string): MailboxConnector;
  status(): MailboxStatus[];
}

export interface MailService extends MailReadApi {
  start(): void;
  stop(): Promise<void>;
  onSettingsChanged(settings: Settings): void;
  /** Checks an account that is not saved yet, with a password that is kept nowhere. Never rejects. */
  verifyImap(mailbox: MailboxConfig, secret: string): Promise<MailConnectResult>;
  syncNow(mailboxId: string): Promise<void>;
  /** Deletes the local copy of a mailbox: messages, index, quarantined attachments. */
  purge(mailboxId: string): Promise<void>;
  /** Stops syncing a mailbox that is being disconnected. */
  forget(mailboxId: string, purge: boolean): Promise<void>;
  /** The owner's own list: withheld mail is included and marked. */
  ownerList(query: MailQuery): Promise<MailMessageMeta[]>;
  ownerRead(mailboxId: string, messageId: string): Promise<MailMessageView | null>;
  /**
   * The owner says a held message is ordinary mail. It becomes readable and findable for bots that may read the
   * mailbox, and the decision is written to the activity log with the rule that had held it. Never rejects.
   */
  ownerRelease(mailboxId: string, messageId: string): Promise<MailReleaseHeldResult>;
  /** The owner's view of one message's attachments, for previews and release. */
  ownerAttachment(ref: MailAttachmentRef): Promise<(MailAttachmentView & { sha256: string }) | null>;
  /** The folders a mailbox's server has, for the owner's settings page. Empty when it cannot be asked. Never rejects. */
  listFolders(mailboxId: string): Promise<MailFolderInfo[]>;
  /** Registers something else that keeps per-mailbox data (the outbox, the quarantine) to be cleared with a purge. */
  onPurge(hook: (mailboxId: string) => Promise<void>): void;
}

/** What the app wrote down about a message when it sent it (mail/outbox.ts, the send log). */
export interface SentRecord {
  /** The service's own id for the sent message, as the connector's `send` returned it. */
  serverId?: string;
  /** For a password mailbox: the folder the connector filed the copy in. */
  folder?: string;
}

/**
 * Drafts and sending. A draft is only ever sent through `send`, which
 * rebuilds the canonical payload from what it is about to transmit
 * (re-hashing each attached file), asks for approval of exactly that, and
 * redeems the approval immediately before handing the bytes to the connector.
 */
export interface MailOutbox {
  list(): Promise<MailDraft[]>;
  get(id: string): Promise<MailDraft | null>;
  /** Throws a plain-language Error when the draft cannot be saved (unknown mailbox, bad address, too many attachments). */
  save(edit: MailDraftEdit, by: 'bot' | 'owner', botId?: string): Promise<MailDraft>;
  discard(id: string): Promise<void>;
  /** The canonical payload of a draft as it is now, and the facts an approval and a send rule are judged on. */
  payloadFor(id: string): Promise<{ payload: MailSendPayload; facts: NonNullable<ApprovalRequestInput['facts']> }>;
  /** Adds a file from the bot's workspace to a draft. The path is resolved and checked before anything is read. */
  attach(id: string, file: { abs: string; name: string }, botId: string): Promise<MailDraft>;
  /** Sends an approved draft. Called by the mail tool and by the deferred-approval handler; never by a model directly. */
  send(id: string, signal: AbortSignal): Promise<{ ok: boolean; message: string }>;
  /** The owner pressed Send in the Mail page: goes through the same approval as a bot's send. */
  requestSendAsOwner(id: string): Promise<MailRequestSendResult>;
  /** Whether the owner released this quarantined attachment to this bot's workspace. */
  isReleased(sha256: string, botId: string): Promise<boolean>;
  /**
   * The app's own record of a message this mailbox sent through it, by Message-ID: the service's id for the
   * message at the time (and the folder a copy was filed in), where the service gave one. Null when no message
   * with this Message-ID was sent from here.
   */
  sentRecord?(mailboxId: string, messageId: string): SentRecord | null;
  /** Copies a checked attachment into a bot's workspace on the owner's say-so. */
  release(ref: MailAttachmentRef, botId: string): Promise<ReleaseAttachmentResult>;
  purgeMailbox(mailboxId: string): Promise<void>;
}
