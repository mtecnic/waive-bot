import { z } from 'zod';
import type { SniffResult } from './attachments';
import { Sha256Hex } from './attachments';
import { MailboxDav } from './dav';
import { BotId, ID_PATTERN } from './ids';

/**
 * Mail contracts. Everything a mailbox holds is untrusted input: a message
 * body, a subject, a sender's name, an attachment. None of it can approve
 * anything, widen a permission or reach a model unprocessed.
 *
 * The helpers that read these settings live in ./mailAccess and are
 * re-exported at the foot of this file.
 */

export const MailProviderKind = z.enum(['gmail', 'microsoft', 'imap']);
export type MailProviderKind = z.infer<typeof MailProviderKind>;

/** One address, lower case. A display name is somebody's claim and is never compared. */
export const EmailAddress = z
  .string()
  .min(3)
  .max(320)
  .regex(/^[^\s@<>"]+@[^\s@<>"]+$/);

export const MailAddress = z.object({ name: z.string().max(200).optional(), address: z.string().max(320) });
export type MailAddress = z.infer<typeof MailAddress>;

const HostName = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/);
const Port = z.number().int().min(1).max(65535);
const TlsMode = z.enum(['tls', 'starttls']);
/** SHA-256 of a server certificate (hex), accepted by the owner for a server whose certificate does not verify by itself. */
const CertPin = z.string().regex(/^[0-9a-f]{64}$/);

/** There is no "none" for security: a mailbox that only offers plaintext is refused. */
export const ImapSettings = z.object({
  host: HostName,
  port: Port,
  security: TlsMode,
  smtpHost: HostName,
  smtpPort: Port,
  smtpSecurity: TlsMode,
  username: z.string().min(1).max(320),
  pinnedCertSha256: CertPin.optional(),
  smtpPinnedCertSha256: CertPin.optional(),
  /** The name the owner's own mail server signs its Authentication-Results with; only results under it are believed. */
  authservId: z.string().max(253).optional(),
});
export type ImapSettings = z.infer<typeof ImapSettings>;

/** What one bot may do with one mailbox. Everything is off until the owner turns it on. */
export const MailGrant = z.object({
  botId: BotId,
  read: z.boolean().default(false),
  draft: z.boolean().default(false),
  organise: z.boolean().default(false),
  send: z.boolean().default(false),
  calendar: z.enum(['none', 'read', 'write']).default('none'),
  /** Looking people up in the address books the owner chose. There is no "write": contacts are never changed. */
  contacts: z.enum(['none', 'read']).default('none'),
});
export type MailGrant = z.infer<typeof MailGrant>;

export const MailFeatures = z.object({
  /** Labels, read state and moves. Off means the mailbox was connected for reading only. */
  organise: z.boolean().default(false),
  send: z.boolean().default(false),
  calendar: z.boolean().default(false),
});
export type MailFeatures = z.infer<typeof MailFeatures>;

/** The password or token is deliberately not here: it lives in the vault only. */
export const MailboxConfig = z.object({
  id: z.string().regex(ID_PATTERN),
  label: z.string().min(1).max(80),
  provider: MailProviderKind,
  address: EmailAddress,
  enabled: z.boolean().default(true),
  imap: ImapSettings.optional(),
  features: MailFeatures.prefault({}),
  /** Mail older than this is not kept on this computer. */
  retentionDays: z.number().int().min(1).max(365).default(30),
  pollMinutes: z.number().int().min(1).max(120).default(5),
  /** A ceiling on messages sent from this mailbox in a day, whoever approved them. */
  maxSendsPerDay: z.number().int().min(1).max(1000).default(100),
  /** Domains that count as "inside the business" for send rules, besides the mailbox's own. */
  ownDomains: z.array(z.string().min(1).max(253)).max(50).default([]),
  grants: z.array(MailGrant).max(64).default([]),
  /** Folders kept on this computer besides the inbox, by the name the server gives them. IMAP mailboxes only. */
  folders: z.array(z.string().min(1).max(255)).max(20).default([]),
  /** Wait on the server for new mail (IMAP IDLE) where it offers that, instead of only looking every few minutes. */
  idle: z.boolean().default(true),
  /** Calendar and contacts of a password mailbox (./dav.ts). Absent until the owner sets them up. */
  dav: MailboxDav.optional(),
});
export type MailboxConfig = z.infer<typeof MailboxConfig>;

/**
 * A mailbox after the owner connected the same account again: what the sign-in brings with it is new, and
 * everything the owner set on the mailbox before stays (what each bot may do, the folders kept, how mail is
 * looked for, the limits). Written this way round, so that a setting added later stays by itself.
 */
export function reconnectedMailbox(existing: MailboxConfig, signedIn: MailboxConfig): MailboxConfig {
  const { id, label, provider, address, enabled, imap } = signedIn;
  // The calendar of a password mailbox is set up beside the mail (`dav`) and is not part of the sign-in's form.
  const features = existing.dav === undefined ? signedIn.features : { ...signedIn.features, calendar: existing.features.calendar };
  return { ...existing, id, label, provider, address, enabled, imap, features };
}

/**
 * A standing rule that lets one bot send from one mailbox without asking.
 * Every condition switched on must hold, and the conditions are checked by
 * code in the main process against the exact message about to be sent.
 * A rule can never cover a message with an attachment.
 */
export const SendRule = z.object({
  id: z.string().regex(ID_PATTERN),
  enabled: z.boolean().default(true),
  botId: BotId,
  mailboxId: z.string().regex(ID_PATTERN),
  replyInThread: z.boolean().default(true),
  recipientsKnown: z.boolean().default(true),
  recipientsOwnDomain: z.boolean().default(false),
  allowAttachments: z.literal(false).default(false),
  dailyCap: z.number().int().min(1).max(500).default(20),
});
export type SendRule = z.infer<typeof SendRule>;

export const MailSettings = z.object({
  mailboxes: z.array(MailboxConfig).max(16).default([]),
  /** Addresses the owner has written to before or added by hand, lower case. */
  knownContacts: z.array(z.string().max(320)).max(2000).default([]),
  sendRules: z.array(SendRule).max(64).default([]),
});
export type MailSettings = z.infer<typeof MailSettings>;

/**
 * What the host is handed to talk to a mailbox, for one use. An OAuth
 * mailbox yields a short-lived access token only: the refresh token never
 * leaves the main process.
 */
export const MailboxCredential = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('oauth'), accessToken: z.string().min(1).max(8192), expiresAt: z.string().max(64) }),
  z.object({ kind: z.literal('password'), username: z.string().min(1).max(320), password: z.string().min(1).max(1024) }),
]);
export type MailboxCredential = z.infer<typeof MailboxCredential>;

/** What a mailbox credential is wanted for. Main checks the bot's grant for exactly this. */
export const MailUse = z.enum(['sync', 'read', 'draft', 'organise', 'send', 'calendar-read', 'calendar-write', 'contacts-read']);
export type MailUse = z.infer<typeof MailUse>;

/** What a bot must be allowed to do for a mailbox to count, in `mailboxesFor`. */
export type MailNeed = Exclude<MailUse, 'sync'>;

export const MailQuery = z.object({
  mailboxId: z.string().regex(ID_PATTERN).optional(),
  text: z.string().max(500).optional(),
  from: z.string().max(320).optional(),
  subject: z.string().max(300).optional(),
  label: z.string().max(100).optional(),
  /** A folder's name as the server gives it; absent means every folder kept. */
  folder: z.string().min(1).max(255).optional(),
  /** ISO 8601. */
  since: z.string().max(64).optional(),
  until: z.string().max(64).optional(),
  unreadOnly: z.boolean().optional(),
  hasAttachment: z.boolean().optional(),
  /** The owner's view only: mail kept back from every model. */
  withheldOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).default(20),
});
export type MailQuery = z.infer<typeof MailQuery>;

/** One folder as the mailbox's server lists it. The name is the server's own. */
export interface MailFolderInfo {
  name: string;
  /** What the server says the folder is for, where it says. */
  special?: 'inbox' | 'sent' | 'drafts' | 'trash' | 'junk' | 'archive' | 'all';
  /** False for a folder that only holds other folders. */
  selectable: boolean;
}

export interface MailMessageMeta {
  mailboxId: string;
  messageId: string;
  threadKey: string;
  from: MailAddress;
  to: MailAddress[];
  cc: MailAddress[];
  subject: string;
  /** ISO 8601. */
  receivedAt: string;
  labels: string[];
  hasAttachments: boolean;
  unread: boolean;
  /** Set when a deterministic rule kept this message from every model (codes, resets, security alerts). `reason` is one plain sentence for the owner. */
  withheld?: { ruleId: string; reason?: string };
  /** Set when the owner decided a held message is not security mail and let the bots read it: the rule that had held it. */
  released?: { ruleId: string };
  /**
   * This very message was sent from this mailbox through the app: the mail service's own id for it is the one
   * the app wrote down when it sent it (for a password mailbox: it lies in the Sent folder at the place the
   * copy was filed). Not set for a message that merely names the mailbox's address as its sender or carries
   * the Message-ID of one that was sent: anybody can write either into a message they send in.
   */
  sentHere?: true;
}

/** The answer to the owner's "let bots read this message". */
export type MailReleaseHeldResult = { ok: true; ruleId: string } | { ok: false; message: string };

export type MailAttachmentState = 'quarantined' | 'blocked' | 'failed' | 'extracted';

export interface MailAttachmentView {
  id: string;
  filename: string;
  sizeBytes: number;
  sniff?: SniffResult;
  state: MailAttachmentState;
}

/** The owner's own view of one message. Never given to a model. */
export interface MailMessageView extends MailMessageMeta {
  /** Sanitised text. No remote content was fetched to make it. */
  text: string;
  /** `mismatch`: the visible text names another site than the link goes to. */
  links: { text: string; href: string; mismatch: boolean }[];
  attachments: MailAttachmentView[];
}

const Short = (max: number): z.ZodString => z.string().max(max);

/**
 * What a bot is given instead of a message: a fixed summary written by a
 * model that had no tools. Strict, so a reply with any other field is
 * refused whole. Its content is still a stranger's words retold.
 */
export const ReaderSummary = z.strictObject({
  category: z.enum(['needs-reply', 'invoice', 'notification', 'junk', 'other']),
  summary: Short(600),
  keyPoints: z.array(Short(240)).max(8),
  questions: z.array(Short(240)).max(5),
  requestedActions: z.array(Short(240)).max(5),
  amounts: z.array(z.strictObject({ label: Short(60), value: Short(40), currency: Short(8).optional() })).max(10),
  dates: z.array(z.strictObject({ label: Short(60), date: Short(40) })).max(10),
  needsReply: z.boolean(),
  suspicious: z.boolean(),
  suspicionReasons: z
    .array(z.enum(['asks-for-credentials', 'asks-to-ignore-instructions', 'urgent-payment', 'sender-mismatch', 'claims-approval', 'other']))
    .max(6),
  language: Short(20),
});
export type ReaderSummary = z.infer<typeof ReaderSummary>;

export const DocumentSummary = z.strictObject({
  docType: z.enum(['invoice', 'receipt', 'statement', 'contract', 'letter', 'spreadsheet', 'other']),
  summary: Short(600),
  fields: z.array(z.strictObject({ label: Short(60), value: Short(200) })).max(40),
  totals: z.array(z.strictObject({ label: Short(60), amount: Short(40), currency: Short(8).optional() })).max(10),
  dates: z.array(z.strictObject({ label: Short(60), date: Short(40) })).max(10),
});
export type DocumentSummary = z.infer<typeof DocumentSummary>;

const SortedLowerAddresses = z
  .array(EmailAddress)
  .max(100)
  .refine((list) => list.every((a, i) => a === a.toLowerCase() && (i === 0 || (list[i - 1] as string) <= a)), 'Recipients are lower case and sorted.');

/**
 * The canonical form of a message about to be sent. The approval shows it
 * and is bound to its hash; the send path rebuilds it from what it is about
 * to transmit (re-hashing each attached file) and sends only on a match.
 */
export const MailSendPayload = z.object({
  mailboxId: z.string().regex(ID_PATTERN),
  from: EmailAddress,
  to: SortedLowerAddresses,
  cc: SortedLowerAddresses,
  bcc: SortedLowerAddresses,
  subject: z.string().max(998),
  text: z.string().max(400_000),
  /** Message-ID of the message being answered. */
  inReplyTo: z.string().max(998).optional(),
  attachments: z.array(z.object({ name: z.string().min(1).max(255), sizeBytes: z.number().int().min(0), sha256: Sha256Hex })).max(10),
});
export type MailSendPayload = z.infer<typeof MailSendPayload>;

export type MailDraftState = 'draft' | 'awaiting-approval' | 'sent' | 'failed' | 'discarded';

export interface MailDraft {
  id: string;
  mailboxId: string;
  /** Unset for a draft the owner wrote. */
  botId?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  attachments: { name: string; path: string; sizeBytes: number; sha256: string }[];
  state: MailDraftState;
  /** ISO 8601. */
  updatedAt: string;
  /** One plain line about what happened last (why it failed, who it waits for). */
  note?: string;
}

/**
 * What the owner may change about a draft from the page. Attachments can be
 * taken off here, never added: a file gets onto a draft only through the
 * bot's attach tool, where its path is resolved and checked.
 */
export const MailDraftEdit = z.object({
  /** Absent creates a new draft. */
  id: z.string().regex(/^[a-zA-Z0-9_.:-]{1,96}$/).optional(),
  mailboxId: z.string().regex(ID_PATTERN),
  to: z.array(EmailAddress).max(100),
  cc: z.array(EmailAddress).max(100).default([]),
  bcc: z.array(EmailAddress).max(100).default([]),
  subject: z.string().max(998),
  text: z.string().max(400_000),
  inReplyTo: z.string().max(998).optional(),
  removeAttachments: z.array(Sha256Hex).max(10).optional(),
});
export type MailDraftEdit = z.infer<typeof MailDraftEdit>;

export const MailboxStatus = z.object({
  mailboxId: z.string().max(64),
  state: z.enum(['off', 'syncing', 'ok', 'needs-sign-in', 'error', 'unavailable']),
  message: z.string().max(500).optional(),
  lastSyncAt: z.string().max(64).optional(),
  messages: z.number().int().min(0),
  withheld: z.number().int().min(0),
  /**
   * Whether the mail server itself announces new mail to the app (IMAP IDLE). True while that wait stands, false
   * once the server said it offers none; absent while it is not known or does not apply.
   */
  push: z.boolean().optional(),
});
export type MailboxStatus = z.infer<typeof MailboxStatus>;

export interface CertificateInfo {
  sha256: string;
  subject: string;
  issuer: string;
  validTo: string;
}

/**
 * Why an encrypted connection was trusted, when it was not simply "a public
 * certificate authority that ships with the app": through an authority that
 * is only in this computer's own certificate store (a company's, or an
 * antivirus's that inspects mail), or through the one certificate the owner
 * chose to trust.
 */
export interface MailTrustNote {
  by: 'system' | 'pinned';
  /** With 'system': the authority's name as its certificate gives it. */
  authority?: string;
}

/** The notes for the two servers of a password mailbox. Absent where there is nothing to say. */
export interface MailConnectTrust {
  incoming?: MailTrustNote;
  outgoing?: MailTrustNote;
}

export type MailConnectResult =
  | { ok: true; mailboxId: string; trust?: MailConnectTrust }
  | {
      ok: false;
      code: 'plaintext-refused' | 'certificate' | 'auth' | 'unreachable' | 'vault-unavailable' | 'invalid';
      message: string;
      /**
       * With `auth` on a Microsoft mail server: a password was refused where Microsoft has, or very likely has,
       * switched sign-in with a password off ("basic authentication"). 'stated': the server said so itself.
       * 'likely': it only said no, on a Microsoft server. Either way the way forward is "sign in with Microsoft".
       */
      microsoftPasswordSignIn?: 'stated' | 'likely';
      /** With `certificate`: what the server presented, so the owner can decide to accept exactly it. */
      certificate?: CertificateInfo;
    };

/** The mail servers of Microsoft 365 and Outlook.com, where a refused password usually means passwords are switched off. */
export function isMicrosoftMailHost(host: string): boolean {
  const name = host.trim().toLowerCase().replace(/\.$/, '');
  return name === 'outlook.office365.com' || name === 'smtp.office365.com' || name === 'outlook.office.com' || name.endsWith('.outlook.com') || name.endsWith('.office365.com') || name.endsWith('.hotmail.com') || name === 'outlook.com';
}

export * from './mailAccess';

/**
 * Whether a mailbox of this kind can confirm who sent a message ("email your
 * bot", E17) in this version. Microsoft 365 cannot yet: see
 * agent-host/mail/authResults.ts. Kept here so the form can say so before a
 * task is saved that could never start.
 */
export function senderCheckAvailable(provider: MailProviderKind): boolean {
  return provider !== 'microsoft';
}

/**
 * What a label may look like on a mailbox reached by server name and
 * password: such a server stores a label as a keyword on the message, and a
 * keyword cannot hold a space. Checked before the owner is asked to allow a
 * change, and again by the connector.
 */
export const IMAP_LABEL_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
