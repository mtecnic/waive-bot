import type { BotDefinition } from '../../../../shared/bots';
import { hasCalendar, hasContacts } from '../../../../shared/dav';
import type { MailAttachmentView, MailboxConfig, MailDraft, MailDraftEdit, MailGrant, SendRule } from '../../../../shared/mail';
import { EmailAddress } from '../../../../shared/mail';
import type { Settings } from '../../../../shared/settings';
import { toggleToolName } from '../bots/botCopy';
import { grantOf, withGrant } from '../mailboxes/mailboxCopy';

/**
 * The decisions and the words of the Mail page, kept apart from the drawing
 * so they can be checked without a screen.
 */

export const MAIL_TABS = ['mailboxes', 'messages', 'drafts', 'access', 'rules'] as const;
export type MailTab = (typeof MAIL_TABS)[number];

export const TAB_COPY: Readonly<Record<MailTab, string>> = {
  mailboxes: 'Mailboxes',
  messages: 'Messages',
  drafts: 'Drafts',
  access: 'Who can do what',
  rules: 'Sending rules',
};

export const GRANT_FLAGS = ['read', 'draft', 'organise', 'send', 'calendar', 'contacts'] as const;
export type GrantFlag = (typeof GRANT_FLAGS)[number];

/** The columns to show. Contacts get one only once an address book is in use somewhere: before that it would be an empty column for everybody. */
export function grantFlagsFor(mailboxes: readonly MailboxConfig[]): readonly GrantFlag[] {
  return mailboxes.some(hasContacts) ? GRANT_FLAGS : GRANT_FLAGS.filter((flag) => flag !== 'contacts');
}

export const FLAG_COPY: Readonly<Record<GrantFlag, { head: string; help: string }>> = {
  read: { head: 'Read', help: 'Search this mailbox and read summaries of its messages.' },
  draft: { head: 'Write drafts', help: 'Write drafts and put files on them. A draft is not sent.' },
  organise: { head: 'Tidy', help: 'Label, move and mark messages. Nothing is deleted for good.' },
  send: { head: 'Ask to send', help: 'Ask you to send a draft. You see the whole message first, unless a sending rule below covers it.' },
  calendar: { head: 'Calendar', help: 'Look at the calendar that belongs to this mailbox, or also ask you to add, change and cancel entries.' },
  contacts: { head: 'Contacts', help: 'Look people up in the address books you chose for this mailbox: name, organisation, email and phone. It cannot change them, and finding somebody there does not let it write to them.' },
};

/** The tools a bot needs on its list for each thing it may do with mail. */
export const TOOLS_FOR: Readonly<Record<'read' | 'draft' | 'organise' | 'send' | 'calendar-read' | 'calendar-write' | 'contacts-read', readonly string[]>> = {
  read: ['mail_search', 'mail_read', 'mail_attachment'],
  draft: ['mail_draft', 'mail_attach'],
  organise: ['mail_organise'],
  send: ['mail_send'],
  'calendar-read': ['calendar_events'],
  // Adding, changing and cancelling all ask the owner first; the grant only decides whether the bot may ask.
  'calendar-write': ['calendar_create', 'calendar_update', 'calendar_cancel'],
  'contacts-read': ['contacts_search'],
};

type Need = keyof typeof TOOLS_FOR;

function needs(grant: MailGrant): Need[] {
  return [
    ...(grant.read ? (['read'] as const) : []),
    ...(grant.draft ? (['draft'] as const) : []),
    ...(grant.organise ? (['organise'] as const) : []),
    ...(grant.send ? (['send'] as const) : []),
    ...(grant.calendar !== 'none' ? (['calendar-read'] as const) : []),
    ...(grant.calendar === 'write' ? (['calendar-write'] as const) : []),
    ...(grant.contacts === 'read' ? (['contacts-read'] as const) : []),
  ];
}

/**
 * A bot's tool list brought in line with what it may do with mail: a tool is
 * on the list exactly when some mailbox grants the use it belongs to. Every
 * other name on the list is left exactly as it was.
 */
export function withMailTools(bot: BotDefinition, mailboxes: readonly MailboxConfig[]): BotDefinition {
  const wanted = new Set<string>();
  for (const mailbox of mailboxes) for (const need of needs(grantOf(mailbox, bot.id))) for (const tool of TOOLS_FOR[need]) wanted.add(tool);
  let tools: string[] = [...bot.tools];
  for (const tool of Object.values(TOOLS_FOR).flat()) {
    const has = tools.includes(tool);
    if (wanted.has(tool) !== has) tools = toggleToolName(tools, tool, wanted.has(tool));
  }
  return tools.length === bot.tools.length && tools.every((tool, i) => tool === bot.tools[i]) ? bot : { ...bot, tools };
}

export type GrantValue = boolean | MailGrant['calendar'];

/**
 * Settings with one box of the "who can do what" table changed. The grant is
 * what decides; the tool names follow it, so the owner never has to tick the
 * same thing in two places and a bot never keeps a mail tool it has no
 * mailbox for.
 */
export function applyGrant(settings: Settings, botId: string, mailboxId: string, flag: GrantFlag, value: GrantValue): Settings {
  const mailbox = settings.mail.mailboxes.find((entry) => entry.id === mailboxId);
  if (mailbox === undefined || !settings.bots.some((bot) => bot.id === botId)) return settings;
  const patch: Partial<Omit<MailGrant, 'botId'>> = flag === 'calendar' ? { calendar: value === true ? 'read' : value === false ? 'none' : value } : flag === 'contacts' ? { contacts: value === true || value === 'read' ? 'read' : 'none' } : { [flag]: value === true };
  const mailboxes = settings.mail.mailboxes.map((entry) => (entry.id === mailboxId ? withGrant(entry, botId, patch) : entry));
  // A bot that may no longer send from a mailbox has no use for a rule that lets it send from there unasked.
  const sendRules = settings.mail.sendRules.filter((rule) => rule.botId !== botId || mailboxes.some((entry) => entry.id === rule.mailboxId && grantOf(entry, botId).send));
  return {
    ...settings,
    bots: settings.bots.map((bot) => (bot.id === botId ? withMailTools(bot, mailboxes) : bot)),
    mail: { ...settings.mail, mailboxes, sendRules: sendRules.length === settings.mail.sendRules.length ? settings.mail.sendRules : sendRules },
  };
}

/** Whether a box can be ticked at all, and why not when it cannot. */
export function grantBlocked(mailbox: MailboxConfig, bot: Pick<BotDefinition, 'chatOnly' | 'preset'>, flag: GrantFlag): string | null {
  if (bot.chatOnly) return 'This bot only chats and uses no tools.';
  if (flag === 'organise' && !mailbox.features.organise) return 'Tidy: this mailbox was connected for reading only. Switch on \u201cTidy up\u201d for it under Mailboxes first.';
  if (flag === 'send' && !mailbox.features.send) return 'Ask to send: this mailbox was connected without sending. Switch on \u201cSend\u201d for it under Mailboxes first.';
  if (flag === 'calendar' && !hasCalendar(mailbox)) return 'Calendar: no calendar was chosen for this mailbox. Set it up under Mailboxes, "Calendar and contacts".';
  if (flag === 'contacts' && !hasContacts(mailbox)) return mailbox.provider === 'imap' ? 'Contacts: no address book was chosen for this mailbox. Set it up under Mailboxes, "Calendar and contacts".' : 'Contacts: only a mailbox connected with a password can have an address book here.';
  if (flag === 'calendar' && !mailbox.features.calendar) return 'Calendar: no calendar is connected with this mailbox. Switch on \u201cCalendar\u201d for it under Mailboxes first.';
  if (bot.preset === 'locked' && flag !== 'read' && flag !== 'calendar' && flag !== 'contacts') return 'This bot is set to "look, never touch", so it cannot change or send anything.';
  return null;
}

/**
 * Why boxes in the table are greyed out, each reason once, in the order the
 * columns stand. Shown under the table: a tooltip on a greyed box is no help
 * to somebody who does not think to hover, or who is on a touch screen.
 */
export function greyedReasons(mailboxes: readonly MailboxConfig[], bots: readonly Pick<BotDefinition, 'chatOnly' | 'preset'>[]): { reasons: string[]; fixUnderMailboxes: boolean } {
  const reasons: string[] = [];
  let fixUnderMailboxes = false;
  for (const flag of grantFlagsFor(mailboxes)) {
    for (const mailbox of mailboxes) {
      for (const bot of bots) {
        const reason = grantBlocked(mailbox, bot, flag);
        if (reason === null) continue;
        if (!reasons.includes(reason)) reasons.push(reason);
        // Only what the mailbox itself lacks is switched on under Mailboxes; a bot's own setting is not.
        if (!bot.chatOnly && ((flag === 'organise' && !mailbox.features.organise) || (flag === 'send' && !mailbox.features.send) || (flag === 'calendar' && !(mailbox.features.calendar && hasCalendar(mailbox))) || (flag === 'contacts' && mailbox.provider === 'imap' && !hasContacts(mailbox)))) {
          fixUnderMailboxes = true;
        }
      }
    }
  }
  return { reasons, fixUnderMailboxes };
}

// ---------------------------------------------------------------------------
// Sending rules
// ---------------------------------------------------------------------------

export const NOTHING_WITHOUT_YES =
  'Nothing is sent without your yes, unless a rule here matches. A rule is checked by the app itself against the finished message; a bot cannot decide that a rule applies.';

export const RULE_LIMITS =
  'A rule never covers a message with a file attached, and never an answer to an automatic sender such as an out-of-office reply. Those always come to you.';

/** A new rule with the narrowest conditions, for a bot and a mailbox that bot may already send from. Null when there is no such pair. */
export function newSendRule(settings: Settings): SendRule | null {
  for (const mailbox of settings.mail.mailboxes) {
    for (const bot of settings.bots) {
      if (!mailbox.features.send || !grantOf(mailbox, bot.id).send) continue;
      const taken = new Set(settings.mail.sendRules.map((rule) => rule.id));
      let id = 'rule-1';
      for (let n = 2; taken.has(id); n += 1) id = `rule-${n}`;
      return { id, enabled: true, botId: bot.id, mailboxId: mailbox.id, replyInThread: true, recipientsKnown: true, recipientsOwnDomain: false, allowAttachments: false, dailyCap: 20 };
    }
  }
  return null;
}

/** The pairs a rule can be written for: a rule for a bot that may not send from the mailbox would never apply. */
export function ruleTargets(settings: Settings): { botId: string; botName: string; mailboxId: string; mailboxLabel: string }[] {
  return settings.mail.mailboxes.flatMap((mailbox) =>
    settings.bots.filter((bot) => mailbox.features.send && grantOf(mailbox, bot.id).send).map((bot) => ({ botId: bot.id, botName: bot.name, mailboxId: mailbox.id, mailboxLabel: mailbox.label })),
  );
}

/** Why a rule as it stands would never let anything through, or null. */
export function ruleProblem(rule: SendRule, settings: Settings): string | null {
  if (!rule.replyInThread && !rule.recipientsKnown && !rule.recipientsOwnDomain) return 'With every condition off this rule lets nothing through. Switch on at least one.';
  const mailbox = settings.mail.mailboxes.find((entry) => entry.id === rule.mailboxId);
  if (mailbox === undefined) return 'The mailbox of this rule is no longer connected.';
  if (!mailbox.features.send || !grantOf(mailbox, rule.botId).send) return 'This bot may not ask to send from this mailbox, so the rule never applies. Allow it under "Who can do what".';
  return null;
}

/** A rule in one sentence, as the owner would say it. */
export function ruleSentence(rule: SendRule, names: { bot: string; mailbox: string }): string {
  const conditions = [
    ...(rule.replyInThread ? ['it answers a message in a conversation everyone it goes to was already part of'] : []),
    ...(rule.recipientsKnown ? ['everyone it goes to is a known contact or inside your business'] : []),
    ...(rule.recipientsOwnDomain ? ['everyone it goes to has an address at your own business'] : []),
  ];
  if (conditions.length === 0) return `${names.bot} may send nothing from ${names.mailbox} without asking (no condition is switched on).`;
  return `${names.bot} may send from ${names.mailbox} without asking when ${conditions.join(', and ')}; at most ${rule.dailyCap} ${rule.dailyCap === 1 ? 'message' : 'messages'} a day.`;
}

export function withRule(settings: Settings, rule: SendRule): Settings {
  const exists = settings.mail.sendRules.some((entry) => entry.id === rule.id);
  const sendRules = exists ? settings.mail.sendRules.map((entry) => (entry.id === rule.id ? rule : entry)) : [...settings.mail.sendRules, rule];
  return { ...settings, mail: { ...settings.mail, sendRules } };
}

export function withoutRule(settings: Settings, ruleId: string): Settings {
  return { ...settings, mail: { ...settings.mail, sendRules: settings.mail.sendRules.filter((rule) => rule.id !== ruleId) } };
}

/** The contacts list with one address added: lower case, once, and only if it is an address. */
export function addKnownContact(contacts: readonly string[], typed: string): { ok: true; contacts: string[] } | { ok: false; message: string } {
  const address = typed.trim().toLowerCase();
  if (address === '') return { ok: false, message: 'Type an email address first.' };
  if (!EmailAddress.safeParse(address).success) return { ok: false, message: 'That does not look like an email address. It should read like name@example.com.' };
  if (contacts.includes(address)) return { ok: false, message: 'That address is already on the list.' };
  if (contacts.length >= 2000) return { ok: false, message: 'The list is full. Remove an address you no longer need first.' };
  return { ok: true, contacts: [...contacts, address].sort() };
}

// ---------------------------------------------------------------------------
// Messages and drafts
// ---------------------------------------------------------------------------

export const WITHHELD_MARK = 'Kept from bots';
/** The words for letting a held message through: what it does, that it is recorded, and that it cannot be taken back. */
export const RELEASE_HELD_COPY = {
  ask: 'Not security mail? Let bots read it',
  confirm:
    'From now on every bot that may read this mailbox can find and read this message, and it may be shown to an AI model. Do this only when the message holds no code, no password link and no sign-in warning. Your decision is written to the activity log and cannot be taken back.',
  yes: 'Yes, let bots read this message',
  no: 'Keep it from bots',
  done: 'Released. Bots that may read this mailbox can find this message from now on. Tasks that start on new mail do not run for it.',
  failed: 'The message could not be released just now. Nothing was changed.',
  released: 'You let bots read this message. The security filter had held it back.',
} as const;

/** What the reading pane says above a held message: the general rule, and why this one was held. */
export function withheldNote(withheld: { ruleId: string; reason?: string }): string {
  return withheld.reason !== undefined && withheld.reason !== '' ? `${WITHHELD_HELP} ${withheld.reason}` : WITHHELD_HELP;
}
export const WITHHELD_HELP = 'This looks like a security code, a password reset or a sign-in warning, so no bot and no AI model is shown it. Only you can read it here.';

export function attachmentWords(file: Pick<MailAttachmentView, 'state' | 'sniff'>): { text: string; canPreview: boolean; canRelease: boolean } {
  if (file.state === 'blocked') return { text: 'Blocked: this kind of file can run programs, so it is never opened or handed to a bot.', canPreview: false, canRelease: false };
  if (file.sniff?.mismatch === true) return { text: 'Kept aside: this file is not what its name says it is.', canPreview: false, canRelease: false };
  if (file.sniff?.macro === true) return { text: 'Kept aside: this file contains macros.', canPreview: true, canRelease: false };
  if (file.state === 'failed') return { text: 'This file could not be read safely. It stays where it is.', canPreview: false, canRelease: true };
  if (file.state === 'extracted') return { text: 'Checked. Bots can read a summary of it; the file itself stays here unless you hand it over.', canPreview: true, canRelease: true };
  return { text: 'Kept aside, not opened yet.', canPreview: true, canRelease: true };
}

export const DRAFT_STATE_COPY: Readonly<Record<MailDraft['state'], string>> = {
  draft: 'Draft, not sent',
  'awaiting-approval': 'Waiting for your yes in Approvals',
  sent: 'Sent',
  failed: 'Not sent',
  discarded: 'Discarded',
};

/** Addresses as typed in one box, separated by commas, semicolons, spaces or new lines. */
export function parseRecipients(typed: string): { ok: true; addresses: string[] } | { ok: false; message: string } {
  const parts = typed
    .split(/[\s,;]+/)
    .map((part) => part.trim())
    .filter((part) => part !== '');
  const bad = parts.filter((part) => !EmailAddress.safeParse(part).success);
  if (bad.length > 0) return { ok: false, message: `${bad.length === 1 ? 'This is not an email address' : 'These are not email addresses'}: ${bad.slice(0, 3).join(', ')}` };
  if (parts.length > 100) return { ok: false, message: 'A message can go to at most 100 addresses.' };
  return { ok: true, addresses: [...new Set(parts)] };
}

export interface DraftForm {
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  text: string;
}

export function formOf(draft: Pick<MailDraft, 'to' | 'cc' | 'bcc' | 'subject' | 'text'>): DraftForm {
  return { to: draft.to.join(', '), cc: draft.cc.join(', '), bcc: draft.bcc.join(', '), subject: draft.subject, text: draft.text };
}

/** What to save for an edited draft, or what is wrong with the form. Files can be taken off here, never added. */
export function draftEditOf(draft: Pick<MailDraft, 'id' | 'mailboxId' | 'inReplyTo'>, form: DraftForm, removeAttachments: readonly string[] = []): { ok: true; edit: MailDraftEdit } | { ok: false; message: string } {
  const to = parseRecipients(form.to);
  if (!to.ok) return to;
  const cc = parseRecipients(form.cc);
  if (!cc.ok) return cc;
  const bcc = parseRecipients(form.bcc);
  if (!bcc.ok) return bcc;
  if (form.subject.length > 998) return { ok: false, message: 'The subject is too long.' };
  return {
    ok: true,
    edit: {
      id: draft.id,
      mailboxId: draft.mailboxId,
      to: to.addresses,
      cc: cc.addresses,
      bcc: bcc.addresses,
      subject: form.subject,
      text: form.text,
      ...(draft.inReplyTo !== undefined ? { inReplyTo: draft.inReplyTo } : {}),
      ...(removeAttachments.length > 0 ? { removeAttachments: [...removeAttachments] } : {}),
    },
  };
}

/** Whether "Ask to send" can be pressed, and what it says when it cannot. */
export function sendBlocked(draft: Pick<MailDraft, 'state' | 'to' | 'cc' | 'bcc'>, dirty: boolean): string | null {
  if (draft.state === 'sent') return 'This message has been sent.';
  if (draft.state === 'awaiting-approval') return 'This is already waiting for your yes in Approvals.';
  if (dirty) return 'Save your changes first: you are asked about the message as it is saved.';
  if (draft.to.length + draft.cc.length + draft.bcc.length === 0) return 'Add somebody to send it to first.';
  return null;
}

/**
 * What the owner is told, wherever they are, about a message that was
 * allowed and then did not go out. Without it the approval card simply
 * disappears and "Nothing is waiting for you" reads as "it was sent".
 */
export function failedSendWords(draft: Pick<MailDraft, 'to' | 'subject' | 'note'>): string {
  const first = draft.to[0];
  const who = first === undefined ? '' : ` to ${first}${draft.to.length > 1 ? ` and ${draft.to.length - 1} more` : ''}`;
  const subject = draft.subject.trim() === '' ? 'The message' : `The message \u201c${draft.subject.trim().slice(0, 80)}\u201d`;
  // The draft's own note already starts with "Not sent"; only its reason is wanted here.
  const reason = (draft.note ?? '').replace(/^Not sent[.:]\s*/i, '').trim();
  return `${subject}${who} was not sent.${reason === '' ? '' : ` ${reason.charAt(0).toUpperCase()}${reason.slice(1)}${/[.!?]$/.test(reason) ? '' : '.'}`} It is kept as a draft, so nothing is lost.`;
}

/** The drafts whose send was tried and failed, newest first. */
export function failedSends<T extends Pick<MailDraft, 'state' | 'updatedAt'>>(drafts: readonly T[]): T[] {
  return drafts.filter((draft) => draft.state === 'failed').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** What an attachment's row says once its file was handed to a bot in this sitting. */
export function givenWords(botName: string, path: string | undefined): string {
  return `Given to ${botName}${path !== undefined && path !== '' ? ` as ${path}` : ''}. The original stays here as well.`;
}

export const givenKey = (messageId: string, attachmentId: string): string => `${messageId}\u0000${attachmentId}`;

/**
 * The folders of a mailbox the Mail page can narrow its list to: the inbox, then whatever else the owner
 * chose to keep. Only a password mailbox keeps more than its inbox.
 */
export function folderOptions(mailbox: { provider: string; folders: readonly string[] } | undefined): string[] {
  if (mailbox === undefined || mailbox.provider !== 'imap') return ['INBOX'];
  return ['INBOX', ...mailbox.folders.filter((name, index, all) => name.toUpperCase() !== 'INBOX' && all.indexOf(name) === index)];
}

export function folderLabel(name: string): string {
  return name.toUpperCase() === 'INBOX' ? 'Inbox' : name;
}
