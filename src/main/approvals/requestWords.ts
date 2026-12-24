import { askedEveryTime, GRANT_ALWAYS_WORDS, grantWords, offersAlways, REPOSITORY_CONCERN_LEAD, repositoryConcernLabel, warningLabels } from '../../shared/approvalCard';
import { isDeferredKind } from '../../shared/approvals';
import type { ApprovalItem } from '../../shared/approvals';
import { SheetCellsPayload, SheetRowsPayload } from '../../shared/connectors';
import type { DiscordApprovalAnswer } from '../../shared/discordApprovals';
import { HOME_SECURE_WAIT_WORDS } from '../../shared/homeAssistant';
import { MailSendPayload } from '../../shared/mail';
import { clip, HIDDEN, UNLESS_EMOJI, wholeEnd } from '../../shared/plainText';
import { isMessagingSession, sessionKindOfId } from '../../shared/sessions';
import type { DmStyle } from './dmStyle';
import { mustAlwaysAsk } from './rules';

/**
 * A waiting request as the owner reads it in a direct message on Discord or Telegram. Written here, in the main
 * process, from the request the inbox stored; the agent host only carries the finished text. What it says and which
 * answers it offers are the same on both; how it is marked up is the service's (dmStyle.ts).
 *
 * It is a short form, not the request. It names the bot that asks (any bot of the app; the bot on that service only
 * carries the message, and the text says so when the two differ), says where the request arose when that is not the
 * owner's own chat, what kind of action this is and what it is aimed at (the command line, the file, the
 * recipients and subject, the address), and repeats the warnings of the app's own card. It never holds the text
 * of a mail, what would be written into a file, or anything a tool returned: a direct message leaves this
 * computer and stays on a service the app does not control. The bot's own reason for asking is left out as
 * well, because a model wrote it. For the kinds of action it can only name in one line, it says that there is
 * more to read in the app.
 *
 * Which answers it offers is worked out by the same code as the card's buttons (shared/approvalCard.ts), and
 * never more than the main process would honour. Where the thing an owner has to read to say yes did not fit,
 * or cannot be shown exactly as it is, only "Decline" is offered, and the message says where the whole of it is.
 * That holds for a command line and its folder, a database statement, a file's path, a web address and a list
 * of recipients. A mail's subject may be cut: it is not what the yes is aimed at.
 */

/** How much room each part may take. Together with the fixed words they stay inside one message (2000 characters on Discord). */
const COMMAND_MAX = 800;
const PATH_MAX = 260;
const ADDRESS_MAX = 300;
const LINE_MAX = 200;
const RECIPIENTS_MAX = 400;
const WARNINGS_MAX = 4;
/** What a finding about a repository is made of, as the main process writes it (gitCheck.ts): a short code, with a setting's name where one was found. */
const PLAIN_CONCERN = /^[A-Za-z0-9.()_ -]{1,120}$/;
const CUT_MARK = ' … (cut)';
const CHANGED_MARK = ' (not shown exactly)';

export const REQUEST_WORDS = {
  readAll: 'Open waivebot to read all of it.',
  whole: 'The whole request is in waivebot. You can answer there or here.',
  more: 'There is more to read in waivebot.',
  approved: 'Approved',
  approvedAlways: 'Approved, and allowed from now on',
  approvedTask: 'Approved for this task',
  declined: 'Declined',
  inApp: 'Answered in the app',
  /** Said on the message on one service when the button on the other was pressed first. */
  elsewhere: (place: string): string => `Answered on ${place}`,
  gone: 'No longer needed',
  /** The owner did not answer in the time a turn in their direct messages waits. */
  timeUp: 'The time to answer is up. Nothing was done',
  /**
   * A request that had been left for later, allowed from here. For a message, the line is written from what
   * then happened and not from what was meant to: plain "Approved" until the app knows.
   */
  approvedSent: 'Approved: it was sent',
  approvedChanged: 'Approved, but the draft has changed since: it is waiting again in waivebot',
  approvedNotSent: 'Approved, but it could not be sent: it is kept as a draft in waivebot',
  approvedNextRun: 'Approved: it may do exactly this, once, the next time it runs',
  approvedWriteAgain: 'Approved: it may do exactly this, once, the next time it tries. To let it go on now, write to it in that conversation in waivebot',
  approvedWithinHour: 'Approved: it may do exactly this once, if it is asked for again within the hour',
  /** A request other people set in motion that cannot be approved from here. */
  readAndAnswer: 'Open waivebot to read all of it and answer there.',
  /** In place of what the app's look at a repository found, where that cannot be shown here as it is. */
  concernInApp: 'Open waivebot to read what was found',
  approvedTaskAgain: 'Approved: the task is started again and may now do this',
  approvedTaskWaits: 'Approved. The task has more requests waiting; it starts again when the last one is answered',
  approvedTaskManual: 'Approved, but the task could not be started again from here: use "Run again" on the Team page of waivebot',
  dismissed: 'Declined: nothing was done',
  /** Said on a message whose buttons were withdrawn because the owner's settings for this changed. */
  answerInApp: 'This request has to be answered in waivebot',
  waiting: (count: number): string => (count === 1 ? '1 more is waiting in waivebot.' : `${count} more are waiting in waivebot.`),
  noMore: 'Nothing more is waiting in waivebot.',
  restInApp: 'What is waiting has to be answered in waivebot.',
} as const;

export const BUTTON_LABELS: Record<DiscordApprovalAnswer, string> = { once: 'Approve', always: 'Always', task: 'Auto for this task', deny: 'Decline' };

/**
 * Letters that are read from right to left (Hebrew, Arabic and the other scripts in those blocks). Next to
 * Latin text they change the order in which a line is drawn without any mark doing it, so a command, a path or
 * an address that holds one is not shown as if it were exact. A mail's subject may hold them.
 */
const RIGHT_TO_LEFT = '\\u0590-\\u08ff\\ufb1d-\\ufdff\\ufe70-\\ufeff\\u{10800}-\\u{10fff}\\u{1e800}-\\u{1efff}';
/** For a text shown as a block: a line break and a tab are what they look like. */
const NOT_EXACT_BLOCK = new RegExp(`(?![\\n\\t])[${HIDDEN}${RIGHT_TO_LEFT}]`, 'u');
/** For a value on one line that is what a yes is aimed at (a folder, an address, a name the permission is for). */
const NOT_EXACT_LINE = new RegExp(`[${HIDDEN}${RIGHT_TO_LEFT}]`, 'u');
/** For a line of ordinary writing, such as a mail's subject or a task's name: any script and any emoji, nothing hidden. */
const NOT_PLAIN_LINE = new RegExp(`${UNLESS_EMOJI}[${HIDDEN}]`, 'u');
/** Where the first character stands that one of these finds; the end of the text when there is none. */
const firstOf = (text: string, ...patterns: (RegExp | null)[]): number => Math.min(...patterns.map((pattern) => pattern?.exec(text)?.index ?? text.length));

export interface Shown {
  text: string;
  /** True only when what is shown is the value itself, all of it and unchanged. */
  whole: boolean;
}

/**
 * A text as a block of its own, character for character. It is cut where it gets too long, where it holds
 * something that cannot be shown as what it is, and where it would end the block early.
 */
export function exact(style: DmStyle, text: string, limit: number): Shown {
  const fence = style.endsBlock === null ? -1 : text.indexOf(style.endsBlock);
  const end = wholeEnd(text, Math.min(fence === -1 ? text.length : fence, firstOf(text, NOT_EXACT_BLOCK, style.takenOut), limit));
  const whole = end === text.length;
  return { text: style.block(`${text.slice(0, end)}${whole ? '' : CUT_MARK}`), whole };
}

/**
 * A short value on one line. `strict` is for a value a yes is aimed at. The value is "whole" only when it is
 * shown as it is: not cut, with no character that cannot be shown, and without any of the changes this makes to
 * fit a line (runs of blank space made one space, on Discord a backtick shown as an apostrophe because it would end
 * the span the value sits in). Anything else carries a visible mark.
 */
export function inline(style: DmStyle, text: string, limit: number = LINE_MAX, strict = false): Shown {
  const flat = text.replace(/\s+/gu, ' ').trim();
  const end = wholeEnd(flat, Math.min(limit, firstOf(flat, strict ? NOT_EXACT_LINE : NOT_PLAIN_LINE, style.takenOut)));
  const cut = end < flat.length;
  const kept = flat.slice(0, end);
  const shown = style.endsSpan === null ? kept : kept.replaceAll(style.endsSpan, "'");
  const whole = !cut && flat === text && shown === kept;
  return { text: style.span(`${shown}${cut ? CUT_MARK : whole ? '' : CHANGED_MARK}`), whole };
}

const asRecord = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const asText = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/**
 * A web address as host and path, and whether more follows them. The address is taken apart by the URL parser,
 * which writes a host in its plain form (an international name as `xn--…`) and a path with everything outside
 * plain characters encoded, so what is shown cannot be drawn as another address. A sign-in part is never shown.
 */
function addressOf(url: string | null): { shown: string; more: boolean } | null {
  if (url === null) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return { shown: `${parsed.protocol}//${parsed.host}${parsed.pathname}`, more: parsed.search !== '' || parsed.hash !== '' };
  } catch {
    return null;
  }
}

interface Target {
  /** "wants to …", in the app's own words. */
  wants: string;
  lines: string[];
  /** False when what has to be read before a yes could not be shown whole: then only "Decline" is offered. */
  readable: boolean;
  /**
   * True when the message shows the action itself (the command, the statement, the path, the address) and not
   * only a part or a one-line name of it. A mail is not shown in full (its text is left out), and neither is
   * any kind that is named by its summary.
   */
  full: boolean;
}

/** What the request is aimed at. Every branch reads the stored payload; none of them shows a body, a file's content or a result. */
function targetOf(style: DmStyle, item: Pick<ApprovalItem, 'kind' | 'action' | 'payload' | 'summary' | 'ruleKey'>): Target {
  const payload = asRecord(item.payload);
  const tool = asText(payload?.['tool']);

  if (item.kind === 'mail-send') {
    const parsed = MailSendPayload.safeParse(item.payload);
    if (parsed.success) {
      const mail = parsed.data;
      const from = inline(style, mail.from, LINE_MAX, true);
      const to = inline(style, mail.to.length > 0 ? mail.to.join(', ') : 'nobody', RECIPIENTS_MAX, true);
      const lines = [`From the mailbox: ${from.text}`, `To: ${to.text}`];
      let readable = from.whole && to.whole;
      for (const [label, list] of [
        ['Copy to', mail.cc],
        ['Hidden copy to', mail.bcc],
      ] as const) {
        if (list.length === 0) continue;
        const shown = inline(style, list.join(', '), RECIPIENTS_MAX, true);
        lines.push(`${label}: ${shown.text}`);
        readable = readable && shown.whole;
      }
      // The subject is not what the yes is aimed at: it may be cut, with the mark.
      lines.push(`Subject: ${inline(style, mail.subject === '' ? '(no subject)' : mail.subject).text}`);
      lines.push(mail.attachments.length === 0 ? 'Files attached: none' : `Files attached: ${mail.attachments.length}`);
      lines.push('The text of the message is not shown here.');
      return { wants: 'send a mail', lines, readable, full: false };
    }
  }

  if (item.kind === 'command' || tool === 'run_command') {
    const command = asText(payload?.['command']);
    if (command !== null) {
      const shown = exact(style, command, COMMAND_MAX);
      const lines = [shown.text];
      let readable = shown.whole;
      const cwd = asText(payload?.['cwd']);
      if (cwd !== null) {
        // Where a command runs is part of what it does: a folder that cannot be shown whole is not approved from here.
        const folder = inline(style, cwd, PATH_MAX, true);
        lines.push(`In the folder: ${folder.text}`);
        readable = readable && folder.whole;
      }
      // Something fed to the command is part of what runs, and it is not shown here.
      const fed = asText(payload?.['stdin']) !== null;
      if (fed) lines.push('The command is also given text to read, which is not shown here.');
      return { wants: 'run a command', lines, readable: readable && !fed, full: true };
    }
  }

  if (item.kind === 'db-statement') {
    const sql = asText(payload?.['sql']);
    if (sql !== null) {
      const shown = exact(style, sql, COMMAND_MAX);
      const lines = [shown.text];
      let readable = shown.whole;
      const connection = asText(payload?.['connectorId']);
      if (connection !== null) {
        const through = inline(style, connection, LINE_MAX, true);
        lines.push(`Through the connection: ${through.text}`);
        readable = readable && through.whole;
      }
      return { wants: 'change data in a database', lines, readable, full: true };
    }
  }

  if (tool === 'write_file' || tool === 'edit_file' || tool === 'write_spreadsheet' || tool === 'delete_file' || item.kind === 'delete') {
    const path = asText(payload?.['path']);
    if (path !== null) {
      // The path is the file that is written, changed or deleted: cut, it could be any file.
      const shown = exact(style, path, PATH_MAX);
      const wants = tool === 'write_file' ? 'write a file' : tool === 'edit_file' ? 'change a file' : tool === 'write_spreadsheet' ? 'write an Excel file' : payload?.['kind'] === 'directory' ? 'delete a folder' : 'delete a file';
      const lines = [shown.text];
      if (tool === 'write_file' || tool === 'edit_file' || tool === 'write_spreadsheet') lines.push('What would be written is not shown here.');
      return { wants, lines, readable: shown.whole, full: true };
    }
  }

  if (item.kind === 'network-request' || tool === 'web_fetch') {
    const address = addressOf(asText(payload?.['url']));
    if (address !== null) {
      // Host and path, whole or not at all: the end of a host is who it belongs to, and a cut one could be anybody's.
      const shown = inline(style, address.shown, ADDRESS_MAX, true);
      return { wants: 'open a web address', lines: [`The address: ${shown.text}${address.more ? ', with more after the ?' : ''}`], readable: shown.whole, full: true };
    }
    if (item.ruleKey.startsWith('net:')) {
      const host = inline(style, item.ruleKey.slice(4), ADDRESS_MAX, true);
      return { wants: 'open a web address', lines: [`On the site: ${host.text}`, REQUEST_WORDS.more], readable: host.whole, full: false };
    }
  }

  if (item.action === 'sheet-write') {
    // A change to a Google spreadsheet. Whoever may edit it names its tabs, so the request's one-line name, which
    // repeats them inside a sentence, is not used here: each name stands on a line of its own, and one that cannot
    // be shown as it is leaves only "Decline". The counts are worked out from what would be written.
    const cells = SheetCellsPayload.safeParse(item.payload);
    const rows = cells.success ? null : SheetRowsPayload.safeParse(item.payload);
    const change = cells.success ? cells.data : rows?.success === true ? rows.data : null;
    if (change !== null) {
      const name = inline(style, change.spreadsheet.name, LINE_MAX, true);
      const tab = inline(style, change.tab, LINE_MAX, true);
      const what = 'cells' in change ? `Cells to change: ${String(change.cells.length)}` : `Rows to add at the end: ${String(change.rows.length)}`;
      return { wants: 'change a Google spreadsheet', lines: [`The spreadsheet: ${name.text}`, `The tab: ${tab.text}`, what, REQUEST_WORDS.more], readable: name.whole && tab.whole, full: false };
    }
    // Not in the form this app writes them in: there is nothing to show that a yes could be aimed at.
    return { wants: 'change a Google spreadsheet', lines: [REQUEST_WORDS.more], readable: false, full: false };
  }

  // Every other kind (an add-on tool, a change through a connection, a calendar entry, a step in the browser or
  // in another app, a coding program, a plan, a hand-over): its name in the app's own words and the one line the
  // app itself titles the request with. What it would do in detail is not here, and the message says so.
  return { wants: KIND_WORDS[item.kind] ?? 'do something that needs your OK', lines: [inline(style, item.summary, 300).text, REQUEST_WORDS.more], readable: true, full: false };
}

const KIND_WORDS: Partial<Record<ApprovalItem['kind'], string>> = {
  'tool-call': 'use one of its tools',
  command: 'run a command',
  'network-request': 'open a web address',
  delete: 'delete something',
  plan: 'follow a plan',
  'mail-send': 'send a mail',
  'mail-change': 'tidy mail',
  'calendar-event': 'add a calendar entry',
  'connector-call': 'change something through a connection',
  'db-statement': 'change data in a database',
  browser: 'use its browser',
  'mcp-call': 'use an add-on tool',
  'engine-run': 'start a coding program',
  desktop: 'do something in another app',
};

const PLATFORM_NAMES: Record<string, string> = { discord: 'Discord', telegram: 'Telegram', slack: 'Slack' };

/**
 * Where the request arose, when that is not the owner's own chat with the bot: one fixed sentence, chosen here
 * from the kind of conversation the request names. The owner should know that a yes answers something other
 * people set in motion, or something that was not typed by them just now. The app's card says the same with the
 * conversation's title (`describeAsker`); titles are kept by the page and a model can have written them, so
 * this message has only the kind. Null for an ordinary chat.
 */
function askedWhere(item: Pick<ApprovalItem, 'sessionId' | 'state'>): string | null {
  const id = item.sessionId;
  if (id === undefined) return item.state === 'queued' ? 'Asked while nobody was at the app.' : null;
  switch (sessionKindOfId(id)) {
    case 'gateway': {
      const platform = PLATFORM_NAMES[id.slice(0, id.indexOf('-'))] ?? 'a chat platform';
      // A turn on a platform is waited on only where the main process agreed that it is the owner's own direct
      // messages (the inbox's `ownerAtMessaging`); every other request from a platform was left for later.
      return item.state === 'pending' ? `Asked in your own direct messages with it on ${platform}.` : `Asked while answering people on ${platform}.`;
    }
    case 'scheduled':
      return 'Asked by a scheduled or mail-started task.';
    case 'subagent':
      return "Asked in a helper's task.";
    case 'background':
      return 'Asked in a background task.';
    case 'group':
      return 'Asked in a group chat of several bots.';
    case 'workflow':
      return 'Asked in a workflow.';
    default:
      return item.state === 'queued' ? 'Asked while nobody was at the app.' : null;
  }
}

/**
 * Whether a request was left for later by a turn that answers other people on a messaging platform. Such a
 * request is set in motion by somebody who is not the owner (an approved person the owner gave tools to), so
 * less can be done about it from a short form: see `fromOthersApprovable`.
 */
export function fromOthers(item: Pick<ApprovalItem, 'state' | 'sessionId'>): boolean {
  return item.state === 'queued' && isMessagingSession(item.sessionId);
}

/**
 * For a request other people set in motion: whether "Approve" exists for it on a messaging service at all. Only where the
 * message shows the action in full and approving it does nothing at once: a command, a statement, a file's
 * path, a web address, allowed for the next time it is asked for. Never a mail or a calendar entry, which an
 * approval sends or makes on the spot and whose text is not in the message, and never a kind that is only
 * named by its summary. Those are read and answered in the app, where the whole request is on the card.
 */
function fromOthersApprovable(item: Pick<ApprovalItem, 'kind'>, target: Target): boolean {
  return target.readable && target.full && !isDeferredKind(item.kind);
}

/**
 * Whether a request was left for later in a conversation of the owner's own, where the bot had carried on by
 * itself because a background job came back. It tries again when the owner writes there, or when another job
 * comes back; the yes is for whichever is first, once, and for exactly what the owner was shown.
 */
function inOwnersChat(item: Pick<ApprovalItem, 'sessionId' | 'state'>): boolean {
  return item.state === 'queued' && item.sessionId !== undefined && sessionKindOfId(item.sessionId) === 'chat';
}

/**
 * For a request that was left for later: that nothing was done, and what "Approve" does for this kind. The same
 * as answering it on the Approvals page, said before the button is pressed.
 */
function queuedLine(item: Pick<ApprovalItem, 'kind' | 'sessionId' | 'state'>, approvable: boolean): string {
  const nothing = 'Nobody was there to ask, so nothing was done.';
  if (fromOthers(item)) {
    // The permission is for exactly this action, not for the person who asked: whoever gets the bot to ask for it next uses it. It lasts an hour.
    return approvable ? `${nothing} "Approve" lets it do exactly this once, the next time it asks for exactly this, within the hour, whoever asked.` : nothing;
  }
  if (item.kind === 'mail-send') return `${nothing} "Approve" sends it, as shown in waivebot.`;
  if (isDeferredKind(item.kind)) return `${nothing} "Approve" has it carried out, as shown in waivebot.`;
  if (item.sessionId !== undefined && sessionKindOfId(item.sessionId) === 'background') return `${nothing} The task has stopped. "Approve" starts it again and lets it do exactly this, once.`;
  if (inOwnersChat(item)) return `${nothing} "Approve" lets it do exactly this, once, the next time it tries: when you write to it in that conversation in waivebot, or when it carries on by itself again.`;
  return `${nothing} "Approve" lets it do exactly this, once, the next time it runs.`;
}

/**
 * The line a message ends with after an allow from one of its buttons for a request that had been left for later.
 * `restarted` only for a background task. For a mail or a calendar entry it is plain "Approved": whether it
 * went out is said when it is known (`REQUEST_WORDS.approvedSent` and the two beside it).
 */
export function queuedApprovedWords(item: Pick<ApprovalItem, 'kind' | 'sessionId' | 'state'>, restarted?: 'started' | 'more-waiting' | 'failed'): string {
  if (isDeferredKind(item.kind)) return REQUEST_WORDS.approved;
  if (restarted === 'started') return REQUEST_WORDS.approvedTaskAgain;
  if (restarted === 'more-waiting') return REQUEST_WORDS.approvedTaskWaits;
  if (restarted === 'failed') return REQUEST_WORDS.approvedTaskManual;
  if (inOwnersChat(item)) return REQUEST_WORDS.approvedWriteAgain;
  return fromOthers(item) ? REQUEST_WORDS.approvedWithinHour : REQUEST_WORDS.approvedNextRun;
}

/** A bot's name is the owner's own text; it is still kept to one line and free of marks that are read as formatting. */
export function plainName(name: string): string {
  const flat = name.replace(/[`*_~|>\\[\]()<@#\r\n\t\p{Cs}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return flat === '' ? 'A bot' : clip(flat, 80);
}

export interface ApprovalMessage {
  /** The text without any line about how it ended. */
  content: string;
  /** The answers offered, in the order of the buttons. "Decline" is always among them. */
  answers: DiscordApprovalAnswer[];
}

/**
 * The message for one waiting request. `answers` is what the main process will honour for this request from
 * there, and nothing else is accepted later.
 */
export function approvalMessage(style: DmStyle, item: ApprovalItem, options: { carrierName?: string } = {}): ApprovalMessage {
  const target = targetOf(style, item);
  const lines: string[] = [`${style.bold(style.botName(item.botName))} wants to ${target.wants}.`];
  // `carrierName`: the bot that asks is not the bot this message arrives through. One line says who passes it
  // on, so that it is not read as the bot on that service wanting the action.
  if (options.carrierName !== undefined) lines.push(`Passed on by ${style.botName(options.carrierName)}, your bot on ${style.name}.`);
  const where = askedWhere(item);
  if (where !== null) lines.push(where);
  lines.push(...target.lines);
  if (item.delegated !== undefined) lines.push(`This is work on the goal ${inline(style, item.delegated.goalTitle, 100).text}.`);
  if (item.action === 'home-secure') lines.push(`This waits ${HOME_SECURE_WAIT_WORDS}, and then nothing is done.`);
  // What the main process's own look at the repository found, for a Git command outside the container: the
  // card's warning, in the card's words (shared/approvalCard.ts), and always among the warnings shown here. The
  // stored finding is a short code of the main process's own making. One that is not made of the plain
  // characters those codes are made of cannot be shown as what it is: then the message says where to read it,
  // and the request is declined here or answered in the app.
  const { repositoryConcern: concern, ...rest } = item;
  const concernPlain = concern === undefined || PLAIN_CONCERN.test(concern);
  if (concern !== undefined) lines.push(style.sentence(`Warning: ${concernPlain ? repositoryConcernLabel(concern) : `${REPOSITORY_CONCERN_LEAD}. ${REQUEST_WORDS.concernInApp}`}.`));
  const warnings = warningLabels(rest);
  const room = WARNINGS_MAX - (concern !== undefined ? 1 : 0);
  for (const label of warnings.slice(0, room)) lines.push(`Warning: ${label}.`);
  if (warnings.length > room) lines.push('There are more warnings; they are in waivebot.');

  const answers: DiscordApprovalAnswer[] = [];
  const readable = target.readable && concernPlain;
  // What is said last: where the whole request is, and whether it can only be answered there.
  let last: string = readable ? REQUEST_WORDS.whole : target.readable ? REQUEST_WORDS.readAndAnswer : REQUEST_WORDS.readAll;
  if (item.state === 'queued') {
    // Left for later by a run with nobody there. Here it is allowed as exactly what is shown, or dismissed:
    // never "always", never "for this task" (the task it was asked in is over). What other people set in
    // motion is approved here only where the message shows all of it and approving does nothing at once.
    const approvable = fromOthers(item) ? fromOthersApprovable(item, { ...target, readable }) : readable;
    lines.push(queuedLine(item, approvable));
    if (approvable) answers.push('once');
    else if (target.readable) last = REQUEST_WORDS.readAndAnswer;
  } else if (readable) {
    // Only what the app's card would offer, and of that only what `decide` gives the meaning its name promises.
    // A request that must always be asked about (a mail, a command with a warning sign or outside the container,
    // and the rest of `mustAlwaysAsk`) has no "always" and no "for this task": `decide` would turn either into
    // "once". A request the rule on risky combinations holds gets no "for this task" either: where "always" is
    // not offered for it, that permission is bound to this exact action and so covers nothing more than "once"
    // does, and a yes that reaches outside should not read as wider than it is.
    const everyTime = mustAlwaysAsk(item) !== null;
    answers.push('once');
    if (offersAlways(item) && !everyTime) {
      // What "Always" would allow from now on, in the words the Approvals page lists a standing permission with.
      // The words hold the rule's own key (a tool, the first words of a command, a site): if that cannot be shown
      // exactly, the answer is not offered.
      const covers = inline(style, grantWords(item.ruleKey), 300, true);
      if (covers.whole) {
        answers.push('always');
        lines.push(`"${BUTTON_LABELS.always}" gives ${style.botName(item.botName)} this standing permission: ${covers.text}. ${GRANT_ALWAYS_WORDS}.`);
      }
    }
    if (!askedEveryTime(item) && !everyTime && item.facts?.safetyGate !== true) answers.push('task');
  }
  answers.push('deny');
  lines.push(last);

  let content = lines.join('\n');
  // The parts are bounded so that this cannot happen; if it does, the message is cut and only "Decline" is left.
  if (content.length > style.maxChars - 60) {
    content = `${clip(content, style.maxChars - 200)}${CUT_MARK}\n${REQUEST_WORDS.readAll}`;
    return { content, answers: ['deny'] };
  }
  return { content, answers };
}

/** The message once the request has ended: the same text, and one line that says how. */
export function withOutcome(style: DmStyle, content: string, outcome: string): string {
  return clip(`${content}\n\n${style.bold(`${outcome}.`)}`, style.maxChars);
}
