import { z } from 'zod';
import type { GitKind } from './gitTrust';

/**
 * Learned trust: what the owner allowed the same way several times in a row can stop asking.
 *
 * Three things ask every time whatever a bot's level is: a mail being sent, a message being sent, and a Git
 * command that runs outside the protective container. For these, and only these, the main process counts the
 * owner's own answers. After enough "allow" answers in a row for the same narrow pattern, the next request of
 * that pattern offers one more answer, "Allow and stop asking for this", and choosing it creates a learned rule.
 *
 * A rule is made of the owner's answers and nothing else. No model output, no tool result, no message from a
 * chat platform and no content of any file can create one, widen one or stand in for one. This file holds the
 * shapes and the words; the counting and the rules live in the main process (main/approvals/learned.ts).
 */

/** How many "allow" answers in a row make the offer, unless the owner set another number. */
export const LEARN_DEFAULT_COUNT = 3;
/** The owner can ask for more answers, never fewer than two. */
export const LEARN_MIN_COUNT = 2;
export const LEARN_MAX_COUNT = 20;
/** Two answers closer together than this count as one: a run of clicks is not a run of decisions. */
export const LEARN_MIN_GAP_MS = 5000;
/** A rule that was not used for this long ends by itself. */
export const LEARNED_RULE_IDLE_DAYS = 60;
/** How many messages a day one bot may send from one mailbox by learned rule. The mailbox's own daily ceiling applies as well. */
export const LEARNED_SEND_DAILY_CAP = 20;

/** How often one bot may send with Git by learned rule within any 24 hours. */
export const LEARNED_PUSH_DAILY_CAP = 20;

/**
 * The owner's settings for learning: on or off for every bot, and how many answers it takes. The two about Git
 * widen what a rule may answer, and are off until the owner switches them on. Added later; a file without them
 * reads as off.
 */
export const LearningSettings = z.object({
  enabled: z.boolean().default(true),
  count: z.number().int().min(LEARN_MIN_COUNT).max(LEARN_MAX_COUNT).default(LEARN_DEFAULT_COUNT),
  /** A push of one branch to one address can be learned like the other kinds of Git command. */
  gitPush: z.boolean().default(false),
  /** A learned Git rule also answers while the app's window is away and in work that runs with nobody present. */
  gitAlone: z.boolean().default(false),
});
export type LearningSettings = z.infer<typeof LearningSettings>;

/**
 * The narrow thing one rule covers. Always for one bot (the bot is kept beside it, not in it).
 *
 * - `mail`: one mailbox, one recipient (an exact address, or `@domain` for anyone at one domain), whether the
 *   message is a reply within a thread to people already on it, and whether it carries attachments.
 * - `message`: one platform and one channel or person there.
 * - `git`: one repository folder inside the bot's folder, one kind of command (looking; changing without
 *   discarding; fetching; sending), for fetching the one address it comes from, scheme included, and for sending
 *   the one address and the one branch. Sending is learned only where the owner switched that on (`gitPush`).
 */
export const LearnedAtom = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('mail'),
    mailboxId: z.string().min(1).max(64),
    /** A lower-case address, or "@domain" for everybody at that domain. */
    to: z.string().min(3).max(320),
    reply: z.boolean(),
    attachments: z.boolean(),
  }),
  z.object({ type: z.literal('message'), platform: z.string().min(1).max(32), destination: z.string().min(1).max(200) }),
  z.object({
    type: z.literal('git'),
    /** The repository folder as it really is on disk. */
    repo: z.string().min(1).max(4096),
    kind: z.enum(['read', 'local', 'fetch', 'push']),
    /** For `fetch`: the one address it comes from, as "https://host/path" or "ssh://user@host/path". For `push`: the one it goes to. */
    remote: z.string().min(1).max(2048).optional(),
    /** For `push`: the one branch, here and there. */
    branch: z.string().min(1).max(200).optional(),
  }),
]);
export type LearnedAtom = z.infer<typeof LearnedAtom>;

/** One name for one atom: two atoms are the same pattern exactly when their keys are equal. */
export function atomKey(atom: LearnedAtom): string {
  switch (atom.type) {
    case 'mail':
      return `mail|${atom.mailboxId}|${atom.reply ? 'reply' : 'new'}|${atom.attachments ? 'files' : 'plain'}|${atom.to}`;
    case 'message':
      return `message|${atom.platform}|${atom.destination}`;
    case 'git':
      // A branch name holds no bar (isPlainBranchName), so the parts cannot run into each other.
      return `git|${atom.kind}|${atom.remote ?? ''}|${atom.branch !== undefined ? `${atom.branch}|` : ''}${atom.repo}`;
  }
}

/**
 * What the activity log names a rule by: its kind and nothing that identifies a person. The address a mail
 * rule is for is not written to the log (the log lists what was done, not who was written to); the rule's id
 * is, and the list on the Approvals page shows the rest for as long as the rule exists.
 */
export function atomAuditKey(atom: LearnedAtom): string {
  switch (atom.type) {
    case 'mail':
      return `learned:mail:${atom.reply ? 'reply' : 'new'}:${atom.attachments ? 'files' : 'plain'}:${atom.to.startsWith('@') ? 'domain' : 'address'}:${atom.mailboxId}`;
    case 'message':
      return `learned:message:${atom.platform}`;
    case 'git':
      return `learned:git:${atom.kind}`;
  }
}

/** A learned rule as the owner sees it listed. */
export const LearnedRule = z.object({
  id: z.string().min(1).max(96),
  botId: z.string().min(1).max(64),
  atom: LearnedAtom,
  /** ISO 8601. */
  createdAt: z.string().max(64),
  /** 'offered': the owner chose "Allow and stop asking for this". 'full-auto': made at the last counted answer, at Full auto. */
  how: z.enum(['offered', 'full-auto']),
  /** When the answers it was learned from were given, oldest first. */
  answers: z.array(z.string().max(64)).max(LEARN_MAX_COUNT),
  lastUsedAt: z.string().max(64).optional(),
  uses: z.number().int().min(0),
});
export type LearnedRule = z.infer<typeof LearnedRule>;

/**
 * What the main process attaches to a waiting request that belongs to a pattern it counts. Set by the main
 * process only; the asker cannot supply it. It tells the card what to show and takes no part in any decision:
 * when an answer arrives, the main process works everything out again from its own records.
 */
export interface LearnProgress {
  /** What a rule made from this request would cover, exact recipients only: the parts no rule covers yet. */
  atoms: LearnedAtom[];
  /**
   * The whole pattern of the request as it was when this was worked out, every part of it. An answer counts
   * only if the request still has this very pattern when the answer arrives: what the owner was shown is what
   * is learned, whatever was changed on disk in between.
   */
  pattern: LearnedAtom[];
  /** "Allow" answers in a row so far, for the least-allowed part of this request. */
  count: number;
  needed: number;
  /** Enough answers were given: this request offers "Allow and stop asking for this". */
  offered: boolean;
  /** With `offered`: domains for which "anyone at …" may be chosen instead. Never a public mail provider. */
  domains?: string[];
  /** At Full auto the rule is made by itself at the last answer; the card says so instead of offering a button. */
  automatic?: boolean;
  /**
   * A rule covers this request and it asks all the same, because of something about this moment: the run read
   * things other people wrote, today's limit for sending by rule is reached, today's count cannot be read, the
   * rule on risky combinations holds the bot back, or (for a Git command) the app's window was not shown or
   * something else was at work in the folder when the bot asked.
   */
  held?: 'untrusted-content' | 'daily-cap' | 'counts-unreadable' | 'risky-combination' | 'window-away' | 'folder-in-use';
}

/** Told to the app's window when a rule was made without a button, at Full auto. */
export interface LearnedNotice {
  rules: LearnedRule[];
  botName: string;
}

// ---------------------------------------------------------------------------
// Mail patterns
// ---------------------------------------------------------------------------

/**
 * Mail services anybody can get an address at. A rule is never offered for "anyone at" one of these: the people
 * there have nothing to do with each other. A short built-in list of the large ones; any other domain can be
 * offered, and the owner decides.
 */
export const PUBLIC_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'hotmail.co.uk', 'hotmail.de', 'hotmail.fr', 'live.com', 'live.co.uk', 'live.de', 'msn.com',
  'yahoo.com', 'yahoo.co.uk', 'yahoo.de', 'yahoo.fr', 'ymail.com', 'rocketmail.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'pm.me',
  'gmx.de', 'gmx.net', 'gmx.at', 'gmx.ch', 'gmx.com', 'web.de', 't-online.de', 'freenet.de', 'mail.com', 'email.com', 'zoho.com', 'yandex.com', 'yandex.ru', 'mail.ru',
  'qq.com', '163.com', '126.com', 'fastmail.com', 'fastmail.fm', 'hey.com', 'tutanota.com', 'tuta.io', 'tutamail.com', 'posteo.de', 'mailbox.org', 'hushmail.com',
  'comcast.net', 'verizon.net', 'att.net', 'sbcglobal.net', 'btinternet.com', 'orange.fr', 'wanadoo.fr', 'free.fr', 'laposte.net', 'libero.it', 'virgilio.it', 'seznam.cz',
  'wp.pl', 'o2.pl', 'bluewin.ch', 'naver.com', 'daum.net', 'rediffmail.com', 'duck.com',
]);

/** The domain of an address, lower case; '' when it has none. */
export function mailDomainOf(address: string): string {
  const at = address.lastIndexOf('@');
  return at < 0 ? '' : address.slice(at + 1).trim().toLowerCase();
}

export function isPublicMailDomain(domain: string): boolean {
  return PUBLIC_MAIL_DOMAINS.has(domain.trim().toLowerCase());
}

/**
 * An address as a rule holds it: trimmed, lower case. Null when it is not one address, or holds anything but
 * printable ASCII: a rule is shown to the owner by its address, and a letter that looks like another, or a
 * character that is not seen at all, would make the rule read as one for somebody else.
 */
export function normaliseAddress(address: string): string | null {
  const value = address.trim().toLowerCase();
  if (value.length < 3 || value.length > 320 || !/^[\x21-\x7e]+$/.test(value) || /[,;<>"()\\]/.test(value)) return null;
  const at = value.lastIndexOf('@');
  if (at <= 0 || at === value.length - 1 || value.indexOf('@') !== at) return null;
  return value;
}

export interface MailPatternInput {
  mailboxId: string;
  /** Every recipient: to, cc and bcc together. */
  recipients: readonly string[];
  /** The host's finding: a reply inside a thread, to people who were already on it. */
  replyInThread: boolean;
  attachmentCount: number;
}

/**
 * The atoms of one message: one per recipient, each an exact address. Null when the message has no recipient,
 * or one that cannot be read as a single address; such a message belongs to no pattern and always asks.
 */
export function mailAtoms(input: MailPatternInput): LearnedAtom[] | null {
  const seen = new Set<string>();
  for (const recipient of input.recipients) {
    const address = normaliseAddress(recipient);
    if (address === null) return null;
    seen.add(address);
  }
  if (seen.size === 0 || seen.size > 100) return null;
  return [...seen].sort().map((to) => ({ type: 'mail' as const, mailboxId: input.mailboxId, to, reply: input.replyInThread, attachments: input.attachmentCount > 0 }));
}

/** The same atom for "anyone at its domain", or null when that may not be offered (a public mail provider, or no domain). */
export function domainAtom(atom: LearnedAtom): LearnedAtom | null {
  if (atom.type !== 'mail' || atom.to.startsWith('@')) return null;
  const domain = mailDomainOf(atom.to);
  if (domain === '' || !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(domain) || !domain.includes('.') || isPublicMailDomain(domain)) return null;
  return { ...atom, to: `@${domain}` };
}

/**
 * Whether a rule's atom covers the atom of a request.
 *
 * Mail: same mailbox; the rule's recipient is that address, or is "@domain" and the address is at exactly that
 * domain (a subdomain is another domain); a rule for new messages also covers a reply, never the other way
 * round; a rule learned with attachments also covers a message without, never the other way round.
 * Messages and Git: only the very same atom.
 */
export function atomCovers(rule: LearnedAtom, asked: LearnedAtom): boolean {
  if (rule.type === 'mail' && asked.type === 'mail') {
    if (rule.mailboxId !== asked.mailboxId || asked.to.startsWith('@')) return false;
    const sameRecipient = rule.to.startsWith('@') ? mailDomainOf(asked.to) === rule.to.slice(1) : rule.to === asked.to;
    if (!sameRecipient) return false;
    if (rule.reply && !asked.reply) return false;
    if (!rule.attachments && asked.attachments) return false;
    return true;
  }
  return atomKey(rule) === atomKey(asked);
}

// ---------------------------------------------------------------------------
// Message patterns
// ---------------------------------------------------------------------------

/**
 * The atom of a message sent to a chat platform. No tool of this build asks to send one (the bots' answers on
 * Discord, Telegram and Slack go back into the conversation they came from and are not requests), so nothing
 * produces this atom yet; it is here so that such a tool has one pattern to use: the platform and the one
 * channel or person, never "the platform as a whole".
 */
export function messageAtom(platform: string, destination: string): LearnedAtom | null {
  const where = platform.trim().toLowerCase();
  const whom = destination.trim();
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(where) || whom === '' || whom.length > 200 || /[\s\0]/.test(whom)) return null;
  return { type: 'message', platform: where, destination: whom };
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

const GIT_KIND_WORDS: Readonly<Record<GitKind, string>> = {
  read: 'Git commands that only look (status, log, diff and the like)',
  local: 'Git commands that change the repository on this PC without throwing anything away (add, commit, switch, merge and the like)',
  fetch: 'Git commands that fetch from another computer (fetch, pull)',
  push: 'sending with Git (push)',
};

function folderName(path: string): string {
  const pieces = path.split(/[\\/]/).filter((piece) => piece !== '');
  return pieces[pieces.length - 1] ?? path;
}

function listOf(words: readonly string[]): string {
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1] as string}`;
}

export interface DescribeNames {
  botName: string;
  /** The address of a mailbox by its id, when known. */
  mailboxAddress?(id: string): string | undefined;
}

/**
 * Exactly what stops asking, as one plain phrase: "replies from Ada to a@example.com in existing threads,
 * without attachments". Used on the card that offers a rule and in the list of rules. The names are data and
 * are shown as text.
 */
export function describeAtoms(atoms: readonly LearnedAtom[], names: DescribeNames): string {
  const first = atoms[0];
  if (first === undefined) return '';
  if (first.type === 'mail') {
    const mail = atoms.filter((atom): atom is Extract<LearnedAtom, { type: 'mail' }> => atom.type === 'mail');
    const whom = listOf(mail.map((atom) => (atom.to.startsWith('@') ? `anyone at ${atom.to.slice(1)}` : atom.to)));
    const from = names.mailboxAddress?.(first.mailboxId);
    const sender = `from ${names.botName}${from !== undefined ? ` (sent from ${from})` : ''}`;
    const what = first.reply ? `replies ${sender} to ${whom} in existing threads` : `messages ${sender} to ${whom}, new ones and replies`;
    // Each address is a rule of its own: said wherever more than one is named, so "to A and B" is not read as "only to both".
    const each = mail.length > 1 ? ' (each of these addresses by itself as well)' : '';
    return `${what}${each}, ${first.attachments ? 'with or without attachments from the bot’s own folder' : 'without attachments'}`;
  }
  if (first.type === 'message') return `messages from ${names.botName} to ${first.destination} on ${first.platform}`;
  if (first.kind === 'push') return `${GIT_KIND_WORDS.push}, by ${names.botName}, of the branch “${first.branch ?? ''}” in the folder “${folderName(first.repo)}”, to ${first.remote ?? ''} only`;
  const where = first.remote !== undefined ? `, from ${first.remote} only` : '';
  return `${GIT_KIND_WORDS[first.kind]} from ${names.botName} in the folder “${folderName(first.repo)}”${where}`;
}

/** The line under a request that is being counted: how far along it is. */
export function describeProgress(progress: Pick<LearnProgress, 'count' | 'needed' | 'offered' | 'automatic'>): string {
  const times = (n: number): string => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);
  if (progress.offered) return `You have allowed this ${times(progress.count)} in a row.`;
  const left = progress.needed - progress.count;
  const after = left === 1 ? 'after one more' : `after ${left} more`;
  const then = progress.automatic === true ? 'the app stops asking for this by itself and tells you' : 'you can stop being asked';
  if (progress.count === 0) return `If you allow this ${times(progress.needed)} in a row, ${then}.`;
  return `Allowed ${times(progress.count)} in a row; ${after} ${then}.`;
}

/**
 * What the owner should know before they stop being asked about something, where there is more to know than what it
 * covers. Null for everything but a push: whether a push only adds is worked out from files the bot can write.
 */
export function learnWarning(atoms: readonly LearnedAtom[]): string | null {
  if (!atoms.some((atom) => atom.type === 'git' && atom.kind === 'push')) return null;
  return 'The app cannot say what a push carries. And a bot that was tricked could overwrite or delete that branch there, not only add to it, unless the server protects the branch.';
}

/** Why a request asks although a rule covers it, in the app's own fixed words. */
export const LEARN_HELD_WORDS: Readonly<Record<NonNullable<LearnProgress['held']>, string>> = {
  'untrusted-content': 'You stopped being asked for this, but in this conversation the bot has read things written by other people (a web page, a file from outside, another bot’s words, or mail from someone it has no such permission for), or the app cannot tell whether it has, so it asks',
  'daily-cap': 'You stopped being asked for this, but today’s limit for sending without asking is reached, so it asks',
  'counts-unreadable': 'You stopped being asked for this, but the app cannot read how much was sent today, so every message asks until tomorrow',
  'risky-combination': 'You stopped being asked for this, but this bot reads things written by strangers, can see your private information and has a way to send things out, so it asks',
  'window-away': 'You stopped being asked for this, but the app’s window was closed or put away when the bot asked, and a Git command goes without asking only while the window is open, so it asks',
  'folder-in-use': 'You stopped being asked for this, but something else this bot was doing, or another bot in this folder, was not finished when it asked, and a Git command goes without asking only when it has the folder to itself, so it asks',
};

/** How a rule came to be, for the list. */
export function describeHow(rule: Pick<LearnedRule, 'how'>): string {
  return rule.how === 'full-auto' ? 'Made by the app at Full auto, after you allowed it' : 'You chose “Allow and stop asking for this” after allowing it';
}
