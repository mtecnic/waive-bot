import { hasCalendar, hasContacts } from './dav';
import type { ImapSettings, MailboxConfig, MailNeed, MailSettings, MailUse, SendRule } from './mail';

/**
 * Pure readers of the mail settings: who may do what with which mailbox.
 * The main process uses them to decide (a credential is released only for a
 * use the bot was granted); the host uses them only to know what to offer.
 */

export interface MailAccess {
  read: boolean;
  draft: boolean;
  organise: boolean;
  send: boolean;
  calendar: 'none' | 'read' | 'write';
  contacts: 'none' | 'read';
}

export const NO_MAIL_ACCESS: MailAccess = { read: false, draft: false, organise: false, send: false, calendar: 'none', contacts: 'none' };

type WithMail = { mail: MailSettings };

function effective(mailbox: MailboxConfig, botId: string): MailAccess {
  if (!mailbox.enabled) return NO_MAIL_ACCESS;
  const grant = mailbox.grants.find((entry) => entry.botId === botId);
  if (grant === undefined) return NO_MAIL_ACCESS;
  // A grant never reaches past what the mailbox itself was connected for.
  return {
    read: grant.read,
    draft: grant.draft,
    organise: grant.organise && mailbox.features.organise,
    send: grant.send && mailbox.features.send,
    // A password mailbox has a calendar and contacts only where the owner chose which ones.
    calendar: mailbox.features.calendar && hasCalendar(mailbox) ? grant.calendar : 'none',
    contacts: hasContacts(mailbox) ? grant.contacts : 'none',
  };
}

/** What this bot may do with this mailbox right now. All false for an unknown, disabled or ungranted mailbox. */
export function grantFor(settings: WithMail, botId: string, mailboxId: string): MailAccess {
  const mailbox = settings.mail.mailboxes.find((entry) => entry.id === mailboxId);
  return mailbox === undefined ? NO_MAIL_ACCESS : effective(mailbox, botId);
}

/** What this bot may do with at least one mailbox: decides which mail tools it is offered at all. */
export function mailAccessFor(settings: WithMail, botId: string): MailAccess {
  const out: MailAccess = { ...NO_MAIL_ACCESS };
  for (const mailbox of settings.mail.mailboxes) {
    const access = effective(mailbox, botId);
    out.read ||= access.read;
    out.draft ||= access.draft;
    out.organise ||= access.organise;
    out.send ||= access.send;
    if (access.contacts === 'read') out.contacts = 'read';
    if (access.calendar === 'write' || (access.calendar === 'read' && out.calendar === 'none')) out.calendar = access.calendar;
  }
  return out;
}

export function accessCovers(access: MailAccess, need: MailNeed): boolean {
  switch (need) {
    case 'read':
      return access.read;
    case 'draft':
      return access.draft;
    case 'organise':
      return access.organise;
    case 'send':
      return access.send;
    case 'calendar-read':
      return access.calendar !== 'none';
    case 'calendar-write':
      return access.calendar === 'write';
    case 'contacts-read':
      return access.contacts === 'read';
  }
}

/**
 * The uses that, on a password mailbox, go to its calendar and contacts
 * addresses (./dav.ts) and never to its mail servers. Which password goes
 * where is decided by this alone.
 */
export function isDavUse(use: MailUse): boolean {
  return use === 'calendar-read' || use === 'calendar-write' || use === 'contacts-read';
}

/** The mailboxes this bot may use for `need`, in the owner's order. */
export function mailboxesFor(settings: WithMail, botId: string, need: MailNeed): MailboxConfig[] {
  return settings.mail.mailboxes.filter((mailbox) => accessCovers(effective(mailbox, botId), need));
}

function domainOf(address: string): string {
  const at = address.lastIndexOf('@');
  return at < 0 ? '' : address.slice(at + 1).trim().toLowerCase();
}

/** The domains that count as the business's own for this mailbox: its address's, plus those the owner listed. */
export function ownDomainsOf(mailbox: Pick<MailboxConfig, 'address' | 'ownDomains'>): string[] {
  const out = new Set<string>();
  const own = domainOf(mailbox.address);
  if (own !== '') out.add(own);
  for (const domain of mailbox.ownDomains) {
    const clean = domain.trim().toLowerCase().replace(/^@/, '');
    if (clean !== '') out.add(clean);
  }
  return [...out];
}

/** How far back a mailbox is kept and how often it is asked for news. */
export function syncWindow(mailbox: Pick<MailboxConfig, 'retentionDays' | 'pollMinutes'>, now: Date): { sinceIso: string; pollMs: number } {
  return {
    sinceIso: new Date(now.getTime() - mailbox.retentionDays * 86_400_000).toISOString(),
    pollMs: mailbox.pollMinutes * 60_000,
  };
}

export interface MailEndpoint {
  host: string;
  port: number;
  security: 'tls' | 'starttls';
  /** Present when the owner accepted exactly this certificate for a server that does not verify by itself. */
  pinnedCertSha256?: string;
}

/** The two servers of a password mailbox, as the wire clients and the credential binding both need them. */
export function imapEndpoints(imap: ImapSettings): { incoming: MailEndpoint; outgoing: MailEndpoint; username: string; authservId?: string } {
  return {
    incoming: {
      host: imap.host.toLowerCase(),
      port: imap.port,
      security: imap.security,
      ...(imap.pinnedCertSha256 !== undefined ? { pinnedCertSha256: imap.pinnedCertSha256 } : {}),
    },
    outgoing: {
      host: imap.smtpHost.toLowerCase(),
      port: imap.smtpPort,
      security: imap.smtpSecurity,
      ...(imap.smtpPinnedCertSha256 !== undefined ? { pinnedCertSha256: imap.smtpPinnedCertSha256 } : {}),
    },
    username: imap.username,
    ...(imap.authservId !== undefined && imap.authservId !== '' ? { authservId: imap.authservId.toLowerCase() } : {}),
  };
}

/** The facts about one outgoing message that a send rule is judged on. All computed by code from the payload and the mail store. */
export interface SendRuleFacts {
  botId: string;
  mailboxId: string;
  /** Every To, Cc and Bcc address, lower case. */
  recipients: string[];
  attachmentCount: number;
  replyInThread: boolean;
  /** The thread was started by an automatic sender (auto-reply, mailing robot): never answered by rule. */
  autoSubmittedThread: boolean;
}

/**
 * Whether a standing rule covers a message, or the reason it does not.
 * Deterministic, and deliberately narrow: a rule never covers a message with
 * no recipient, with an attachment, or in a thread an automatic sender began
 * (that is how two auto-responders write to each other all night).
 */
export function sendRuleCovers(
  rule: SendRule,
  facts: SendRuleFacts,
  context: { knownContacts: readonly string[]; ownDomains: readonly string[] },
): { covers: true } | { covers: false; reason: string } {
  const no = (reason: string): { covers: false; reason: string } => ({ covers: false, reason });
  if (!rule.enabled) return no('rule-off');
  if (rule.botId !== facts.botId || rule.mailboxId !== facts.mailboxId) return no('other-bot-or-mailbox');
  if (facts.recipients.length === 0) return no('no-recipient');
  if (facts.attachmentCount > 0 && rule.allowAttachments === false) return no('has-attachment');
  if (facts.autoSubmittedThread) return no('automatic-sender');
  if (rule.replyInThread && !facts.replyInThread) return no('not-a-reply');
  const known = new Set(context.knownContacts.map((address) => address.trim().toLowerCase()));
  const own = new Set(context.ownDomains.map((domain) => domain.toLowerCase()));
  for (const recipient of facts.recipients) {
    const address = recipient.trim().toLowerCase();
    const isOwn = own.has(domainOf(address));
    if (rule.recipientsOwnDomain && !isOwn) return no('recipient-outside-own-domain');
    // Somebody inside the business is known without having to be listed.
    if (rule.recipientsKnown && !isOwn && !known.has(address)) return no('recipient-unknown');
  }
  return { covers: true };
}

/** The two ceilings a rule-based send is counted against: the rule's own and the mailbox's. */
export function sendCapsFor(settings: WithMail, rule: Pick<SendRule, 'mailboxId' | 'dailyCap'>): { ruleDailyCap: number; mailboxDailyMax: number } | null {
  const mailbox = settings.mail.mailboxes.find((entry) => entry.id === rule.mailboxId);
  if (mailbox === undefined) return null;
  return { ruleDailyCap: rule.dailyCap, mailboxDailyMax: mailbox.maxSendsPerDay };
}

/**
 * Settings with every reference to a bot or mailbox that no longer exists
 * taken out: grants, send rules. Used by the settings migration (a stale
 * reference is dropped, not a reason to reject the file) and by the main
 * process when a bot or a mailbox is removed.
 */
export function pruneMailReferences(mail: MailSettings, botIds: ReadonlySet<string>): MailSettings {
  const mailboxIds = new Set(mail.mailboxes.map((mailbox) => mailbox.id));
  const mailboxes = mail.mailboxes.map((mailbox) => {
    const grants = mailbox.grants.filter((grant) => botIds.has(grant.botId));
    return grants.length === mailbox.grants.length ? mailbox : { ...mailbox, grants };
  });
  const sendRules = mail.sendRules.filter((rule) => botIds.has(rule.botId) && mailboxIds.has(rule.mailboxId));
  const unchanged = sendRules.length === mail.sendRules.length && mailboxes.every((mailbox, i) => mailbox === mail.mailboxes[i]);
  return unchanged ? mail : { ...mail, mailboxes, sendRules };
}

/**
 * An id for a new mailbox, made from its address so the owner can recognise
 * it in a list, and different from every id in use. Ids are lower-case
 * letters, digits and hyphens: safe as a file name and as a vault key.
 */
export function newMailboxId(existing: readonly string[], address: string): string {
  const base =
    address
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'mailbox';
  const taken = new Set(existing);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}
