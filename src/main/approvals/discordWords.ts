import { askedEveryTime, offersAlways, warningLabels } from '../../shared/approvalCard';
import type { ApprovalItem } from '../../shared/approvals';
import { DISCORD_CONTENT_MAX } from '../../shared/discordApprovals';
import type { DiscordApprovalAnswer } from '../../shared/discordApprovals';
import { MailSendPayload } from '../../shared/mail';
import { mustAlwaysAsk } from './rules';

/**
 * A waiting request as the owner reads it in a direct message on Discord. Written here, in the main process,
 * from the request the inbox stored; the agent host only carries the finished text.
 *
 * It is a short form, not the request. It names the bot, says what kind of action this is and what it is aimed
 * at (the command line, the file, the recipients and subject, the host), and repeats the warnings of the app's
 * own card. It never holds the text of a mail, what would be written into a file, or anything a tool returned:
 * a direct message leaves this computer and stays on a service the app does not control. The bot's own reason
 * for asking is left out as well, because a model wrote it.
 *
 * Which answers it offers is worked out by the same code as the card's buttons (shared/approvalCard.ts), and
 * never more than the main process would honour. Where the thing an owner has to read to say yes did not fit,
 * or cannot be shown faithfully, only "Decline" is offered, and the message says where the whole of it is.
 */

/** How much room each part may take. Together with the fixed words they stay inside one message (2000 characters). */
const COMMAND_MAX = 800;
const PATH_MAX = 260;
const LINE_MAX = 200;
const RECIPIENTS_MAX = 400;
const WARNINGS_MAX = 4;
const CUT_MARK = ' … (cut)';

export const DISCORD_WORDS = {
  readAll: 'Open waivebot to read all of it.',
  whole: 'The whole request is in waivebot. You can answer there or here.',
  approved: 'Approved',
  approvedAlways: 'Approved, and allowed from now on',
  approvedTask: 'Approved for this task',
  declined: 'Declined',
  inApp: 'Answered in the app',
  gone: 'No longer needed',
  more: (count: number): string => (count === 1 ? '1 more is waiting in waivebot.' : `${count} more are waiting in waivebot.`),
  noMore: 'Nothing more is waiting in waivebot.',
} as const;

export const DISCORD_BUTTON_LABELS: Record<DiscordApprovalAnswer, string> = { once: 'Approve', always: 'Always', task: 'Auto for this task', deny: 'Decline' };

/**
 * Characters that would let a text look like something it is not once it is drawn: control characters other
 * than a line break and a tab, the marks that turn the reading direction round, and characters with no width.
 * A text that holds one is not shown as if it were exact.
 */
// eslint-disable-next-line no-control-regex
const UNFAITHFUL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;

interface Shown {
  text: string;
  /** False when the text was cut, or holds something that cannot be shown exactly as it is. */
  whole: boolean;
}

/** A text as a block of its own, character for character. A text that would end the block early, or is too long, is cut where that begins. */
function exact(text: string, limit: number): Shown {
  let end = text.length;
  const fence = text.indexOf('```');
  if (fence !== -1) end = Math.min(end, fence);
  const odd = UNFAITHFUL.exec(text);
  if (odd !== null) end = Math.min(end, odd.index);
  end = Math.min(end, limit);
  const whole = end === text.length;
  return { text: `\`\`\`\n${text.slice(0, end)}${whole ? '' : CUT_MARK}\n\`\`\``, whole };
}

/** A short value on one line: line breaks become spaces, and the marks Discord would read as formatting are taken out of play. */
function inline(text: string, limit: number = LINE_MAX): Shown {
  const flat = text.replace(/\s+/g, ' ').trim();
  const odd = UNFAITHFUL.exec(flat);
  const end = Math.min(flat.length, limit, odd === null ? flat.length : odd.index);
  const whole = end === flat.length;
  // A backtick would end the code span the value sits in; it is shown as an apostrophe.
  return { text: `\`${flat.slice(0, end).replace(/`/g, "'")}${whole ? '' : CUT_MARK}\``, whole };
}

const asRecord = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const asText = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/** The host of an address, or null when it is not a web address. Only the host is shown: a path or a query can hold anything. */
function hostOf(url: string | null): string | null {
  if (url === null) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.host : null;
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
}

/** What the request is aimed at. Every branch reads the stored payload; none of them shows a body, a file's content or a result. */
function targetOf(item: Pick<ApprovalItem, 'kind' | 'payload' | 'summary' | 'ruleKey'>): Target {
  const payload = asRecord(item.payload);
  const tool = asText(payload?.['tool']);

  if (item.kind === 'mail-send') {
    const parsed = MailSendPayload.safeParse(item.payload);
    if (parsed.success) {
      const mail = parsed.data;
      const to = inline(mail.to.length > 0 ? mail.to.join(', ') : 'nobody', RECIPIENTS_MAX);
      const lines = [`From the mailbox: ${inline(mail.from).text}`, `To: ${to.text}`];
      let readable = to.whole;
      for (const [label, list] of [
        ['Copy to', mail.cc],
        ['Hidden copy to', mail.bcc],
      ] as const) {
        if (list.length === 0) continue;
        const shown = inline(list.join(', '), RECIPIENTS_MAX);
        lines.push(`${label}: ${shown.text}`);
        readable = readable && shown.whole;
      }
      lines.push(`Subject: ${inline(mail.subject === '' ? '(no subject)' : mail.subject).text}`);
      lines.push(mail.attachments.length === 0 ? 'Files attached: none' : `Files attached: ${mail.attachments.length}`);
      lines.push('The text of the message is not shown here.');
      return { wants: 'send a mail', lines, readable };
    }
  }

  if (item.kind === 'command' || tool === 'run_command') {
    const command = asText(payload?.['command']);
    if (command !== null) {
      const shown = exact(command, COMMAND_MAX);
      const lines = [shown.text];
      const cwd = asText(payload?.['cwd']);
      if (cwd !== null) lines.push(`In the folder: ${inline(cwd, PATH_MAX).text}`);
      // Something fed to the command is part of what runs, and it is not shown here.
      const fed = asText(payload?.['stdin']) !== null;
      if (fed) lines.push('The command is also given text to read, which is not shown here.');
      return { wants: 'run a command', lines, readable: shown.whole && !fed };
    }
  }

  if (item.kind === 'db-statement') {
    const sql = asText(payload?.['sql']);
    if (sql !== null) {
      const shown = exact(sql, COMMAND_MAX);
      const lines = [shown.text];
      const connection = asText(payload?.['connectorId']);
      if (connection !== null) lines.push(`Through the connection: ${inline(connection).text}`);
      return { wants: 'change data in a database', lines, readable: shown.whole };
    }
  }

  if (tool === 'write_file' || tool === 'edit_file' || tool === 'delete_file' || item.kind === 'delete') {
    const path = asText(payload?.['path']);
    if (path !== null) {
      const shown = exact(path, PATH_MAX);
      const wants = tool === 'write_file' ? 'write a file' : tool === 'edit_file' ? 'change a file' : payload?.['kind'] === 'directory' ? 'delete a folder' : 'delete a file';
      const lines = [shown.text];
      if (tool === 'write_file' || tool === 'edit_file') lines.push('What would be written is not shown here.');
      return { wants, lines, readable: true };
    }
  }

  if (item.kind === 'network-request' || tool === 'web_fetch') {
    const host = hostOf(asText(payload?.['url'])) ?? (item.ruleKey.startsWith('net:') ? item.ruleKey.slice(4) : null);
    if (host !== null) return { wants: 'open a web address', lines: [`On the site: ${inline(host).text}`], readable: true };
  }

  // Every other kind: its name in the app's own words, and the one line the app itself titles the request with.
  return { wants: KIND_WORDS[item.kind] ?? 'do something that needs your OK', lines: [inline(item.summary, 300).text], readable: true };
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

/** A bot's name is the owner's own text; it is still kept to one line and free of marks Discord would read as formatting. */
function plainName(name: string): string {
  const flat = name.replace(/[`*_~|>\\[\]()<@#\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim();
  return flat === '' ? 'A bot' : flat.slice(0, 80);
}

export interface DiscordApprovalMessage {
  /** The text without any line about how it ended. */
  content: string;
  /** The answers offered, in the order of the buttons. "Decline" is always among them. */
  answers: DiscordApprovalAnswer[];
}

/**
 * The message for one waiting request. `answers` is what the main process will honour for this request from
 * Discord, and nothing else is accepted later.
 */
export function discordApprovalMessage(item: ApprovalItem): DiscordApprovalMessage {
  const target = targetOf(item);
  const lines: string[] = [`**${plainName(item.botName)}** wants to ${target.wants}.`, ...target.lines];
  if (item.delegated !== undefined) lines.push(`This is work on the goal ${inline(item.delegated.goalTitle, 100).text}.`);
  const warnings = warningLabels(item);
  for (const label of warnings.slice(0, WARNINGS_MAX)) lines.push(`Warning: ${label}.`);
  if (warnings.length > WARNINGS_MAX) lines.push('There are more warnings; they are in waivebot.');
  lines.push(target.readable ? DISCORD_WORDS.whole : DISCORD_WORDS.readAll);

  const answers: DiscordApprovalAnswer[] = [];
  if (target.readable) {
    // What the card would offer, and never more than `decide` honours: an answer that would quietly be treated
    // as "once" is not offered here under another name.
    const everyTime = mustAlwaysAsk(item) !== null;
    answers.push('once');
    if (offersAlways(item) && !everyTime) answers.push('always');
    if (!askedEveryTime(item) && !everyTime) answers.push('task');
  }
  answers.push('deny');

  let content = lines.join('\n');
  // The parts are bounded so that this cannot happen; if it does, the message is cut and only "Decline" is left.
  if (content.length > DISCORD_CONTENT_MAX - 60) {
    content = `${content.slice(0, DISCORD_CONTENT_MAX - 200)}${CUT_MARK}\n${DISCORD_WORDS.readAll}`;
    return { content, answers: ['deny'] };
  }
  return { content, answers };
}

/** The message once the request has ended: the same text, and one line that says how. */
export function withOutcome(content: string, outcome: string): string {
  return `${content}\n\n**${outcome}.**`.slice(0, DISCORD_CONTENT_MAX);
}
