import { DISCORD_CONTENT_MAX } from '../../shared/discordApprovals';
import { RESULT_MAX_MESSAGES, RESULT_MAX_PER_HOUR, RESULT_MAX_PER_HOUR_OUTSIDE } from '../../shared/discordResults';
import { MAX_REMINDER_CHARS } from '../../shared/routines';
import type { SessionItem } from '../../shared/sessions';
import { withoutHidden } from '../../shared/plainText';
import { inline, plainName } from '../approvals/discordWords';
import { ADDRESS_END, ADDRESS_START, withoutMarkedSecrets, withoutSecrets } from './secrets';

/**
 * A scheduled task's result as the owner reads it in a direct message on Discord. Written here, in the main
 * process; the agent host only carries the finished text.
 *
 * The result is the bot's answer, and the bot may have read a web page or a mail that told it what to write. So
 * the text is treated as hostile and shown as plain words, with nothing in it that Discord would act on or draw
 * as something else:
 *
 * - every line of it stands in a quote, under lines of the app's own that say whose words follow. A new line in
 *   the text cannot leave the quote, so nothing in it can pass for the app speaking or for a request to answer;
 * - headings, bold and the like are taken off, and every character Discord reads as formatting or as a mention
 *   is escaped. Only the app's own first line is bold;
 * - `[words](address)` becomes the words and then the address, so what is pressed is what is read. An address is
 *   written the way the URL parser writes it (an international name as `xn--…`, no sign-in part in front) and
 *   between angle brackets, which asks Discord for no preview; the host asks the same for the whole message;
 * - an address of Discord's own is shown with a gap and cannot be pressed: Discord draws a card with a "Join"
 *   button for an invitation, and a result has no buttons;
 * - hidden characters and those that turn the reading direction round are taken out (discordWords.ts);
 * - a secret of the vault's is replaced by a mark, in the text and in the names (secrets.ts).
 *
 * The order matters, because taking something off joins what stood on both sides of it. First every line is made
 * plain, as the owner will read it (`plainLine`); only then are addresses and secrets looked for, over the whole
 * of it; and what Discord would act on is broken up last of all (`escaped`).
 */

export const RESULT_WORDS = {
  title: '**Result of a scheduled task**',
  wrote: 'The bot wrote (its own words, not a message from waivebot):',
  readRest: 'Open waivebot to read the rest.',
  /** `outside`: some of them were from tasks that something from outside starts, which have a smaller share. */
  heldBack: (count: number, outside = false, reminders = false): string =>
    reminders
      ? `${count === 1 ? '1 more message was' : `${count} more messages were`} held back, reminders among them: there were too many in one hour. Open waivebot to read ${count === 1 ? 'it' : 'them'}.`
      : `${count === 1 ? '1 more result of a scheduled task was' : `${count} more results of scheduled tasks were`} held back: at most ${RESULT_MAX_PER_HOUR} an hour are sent here${outside ? `, and at most ${RESULT_MAX_PER_HOUR_OUTSIDE} of them from tasks that new mail, a webhook or a new file starts` : ''}. Open waivebot to read ${count === 1 ? 'it' : 'them'}.`,
} as const;

/** An address longer than this is not made pressable: a long one is mostly something other than an address. */
const ADDRESS_MAX = 400;
/** More text than this is not looked at: four messages hold less than 8,000 characters. */
const TEXT_MAX = 12_000;

const MASKED_LINK = /!?\[([^[\]\n]{0,300})\]\(\s*<?([^\s<>()]+(?:\([^\s()]*\)[^\s()<>]*)*)>?(?:\s+["'][^"'\n]{0,300}["'])?\s*\)/g;
/** Stands behind the address of a masked link, so that what follows its bracket is not read as part of it. A private-use character, as in secrets.ts. */
const TARGET_END = '\ue002';
const ADDRESS = /https?:\/\/[^\s<>"'`\ue002]+/giu;
const DISCORD_HOST = /(?:^|\.)discord(?:app)?\.[a-z]+\.?$/i;
/** The start of an address of Discord's own, wherever it stands: an invitation inside another address is one too. */
const DISCORD_ADDRESS = /(discord(?:app)?)\.(?=(?:gg|com|gifts?|new)(?![a-z0-9]))/giu;

/**
 * The marks that `plainLine` takes off as formatting, and what stands for them while they are to be kept: inside
 * an address or a piece of code they are part of what is written there. Private-use characters, as above.
 */
const MARKS = '*_#';
const setAside = (text: string): string => text.replace(/[*_#]/g, (mark) => String.fromCharCode(0xe010 + MARKS.indexOf(mark)));
const putBack = (text: string): string => text.replace(/[\ue010-\ue012]/g, (mark) => MARKS[mark.charCodeAt(0) - 0xe010] as string);

/**
 * Every character Discord gives a meaning, with a backslash before it, and a gap or a backslash in what it reads
 * as an address. For a whole stretch of a line between two addresses, never for a part of one: a word cut in two
 * would be put together again on the way.
 */
function escaped(text: string): string {
  return (
    text
      .replace(/[\\*_~`|>#[\]<@]/g, '\\$&')
      // Other kinds of address (steam://, discord://) are not made pressable.
      .replace(/:(?=\/\/)/g, '\\:')
      .replace(DISCORD_ADDRESS, '$1 . ')
      // A pile of accents on one letter would be drawn over the lines above and below it.
      .replace(/(\p{M}{4})\p{M}+/gu, '$1')
  );
}

/** An address the way it is reached, between `ADDRESS_START` and `ADDRESS_END`; the words as they stand when it is none. */
function markedAddress(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw;
  }
  url.username = '';
  url.password = '';
  // The parser leaves a backslash after the "?" as it is; here it could be read as one that escapes the closing bracket.
  return `${ADDRESS_START}${url.href.replace(/\\/g, '%5C')}${ADDRESS_END}`;
}

const MARKED = new RegExp(`${ADDRESS_START}([^${ADDRESS_END}]*)${ADDRESS_END}`, 'gu');

/** The line with every address that is not to be pressed turned into words like any others. The rest keep their marks. */
const withoutUnpressable = (line: string): string =>
  line.replace(MARKED, (marked, href: string) => {
    const url = new URL(href);
    if (DISCORD_HOST.test(url.hostname) || href.search(DISCORD_ADDRESS) !== -1) return `${url.host}${url.pathname}${url.search}`.slice(0, ADDRESS_MAX);
    return href.length > ADDRESS_MAX ? `${`${url.host}${url.pathname}`.slice(0, 120)} … (a very long address, not shown whole)` : marked;
  });

/** Punctuation that ends a sentence, or closes a bracket opened before the address, is not part of the address. */
function endOfAddress(found: string): number {
  // Counted once: a page can make a bot write thousands of brackets.
  const opened = found.split('(').length;
  let closed = found.split(')').length;
  let end = found.length;
  for (; end > 0; end -= 1) {
    const last = found[end - 1] as string;
    if (!/[.,;:!?*_~|)\]}]/.test(last) || (last === ')' && opened >= closed)) break;
    if (last === ')') closed -= 1;
  }
  return end;
}

/** The line with `change` made to every address in it. */
const eachAddress = (line: string, change: (address: string) => string): string =>
  line.replace(ADDRESS, (found) => {
    const end = endOfAddress(found);
    return `${change(found.slice(0, end))}${found.slice(end)}`;
  });

/** One line of the bot's text without its formatting, as the owner reads it. Addresses are looked for when nothing more is taken off. */
function plainLine(raw: string): string {
  const line = raw
    .replace(/\t/g, '  ')
    .trimEnd()
    // Backticks go before anything else is looked for: an address may be written half inside a piece of code.
    .replace(/`{1,2}([^`]+)`{1,2}/g, (_all, code: string) => setAside(code))
    .replace(/`/g, '')
    .replace(MASKED_LINK, (_all, label: string, target: string) => {
      const end = /^https?:\/\//i.test(target) ? TARGET_END : '';
      return label.trim() === '' || label.trim() === target ? `${target}${end}` : `${label.trim()} (${target}${end})`;
    });
  const plain = eachAddress(line, setAside)
    .replace(/^(\s*)(?:#{1,6}|-#)\s+/, '$1')
    .replace(/^(\s*)[*+•]\s+/, '$1- ')
    .replace(/(\*{2,3})(?=\S)(.*?\S)\1/g, '$2')
    .replace(/(?<!\w)__(?=\S)(.*?\S)__(?![\w.])/g, '$1')
    .replace(/(?<![\w*])\*(?=[^\s*])([^*]*[^\s*])\*(?![\w*])/g, '$1')
    .replace(/(?<!\w)_(?=[^\s_])([^_]*[^\s_])_(?!\w)/g, '$1');
  return eachAddress(putBack(plain), markedAddress).replaceAll(TARGET_END, '');
}

/** A plain line as pieces that are safe to post and are not cut in two (words, spaces, addresses). */
function piecesOf(line: string): string[] {
  return line
    .trimEnd()
    .split(new RegExp(`(${ADDRESS_START}[^${ADDRESS_END}]*${ADDRESS_END})`, 'u'))
    .flatMap((part) => (part.startsWith(ADDRESS_START) ? [`<${part.slice(ADDRESS_START.length, -ADDRESS_END.length)}>`] : escaped(part).split(/( +)/)))
    .filter((piece) => piece !== '');
}

/** A line that only opens or closes a block of code, with the name of a language at most. */
const FENCE = /^\s*(?:`{3,}|~{3,})\s*[\w+#.-]*\s*$/;

/** The bot's text as lines of such pieces: no code fences, no rules across the page, at most one empty line in a row, and no secret. */
function linesOf(text: string, secrets: readonly string[], cut: boolean, fences = false): string[][] {
  const plain = withoutMarkedSecrets(text, secrets)
    .split('\n')
    .filter((raw) => fences || !FENCE.test(raw))
    .map((raw) => (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(raw) ? '' : plainLine(raw)))
    .join('\n');
  // Secrets are looked for in the whole of an address, before any of it is left out, and again when something was:
  // that can bring two halves together.
  const whole = withoutSecrets(plain, secrets, cut);
  const shown = whole.split('\n').map(withoutUnpressable).join('\n');
  const lines: string[][] = [];
  for (const line of (shown === whole ? whole : withoutSecrets(shown, secrets, cut)).split('\n')) {
    const pieces = piecesOf(line);
    if (pieces.length === 0 && (lines.length === 0 || lines.at(-1)?.length === 0)) continue;
    lines.push(pieces);
  }
  while (lines.at(-1)?.length === 0) lines.pop();
  // One word behind an opening fence is the whole answer, and not the name of a language.
  return lines.length === 0 && !fences && /[\p{L}\p{N}]/u.test(text) ? linesOf(text, secrets, cut, true) : lines;
}

/** Where a piece longer than a whole message may be cut: never inside an emoji, never between a backslash and what it is for. */
function cutAt(piece: string, room: number): number {
  let end = Math.max(1, room);
  const code = piece.charCodeAt(end - 1);
  if (end > 1 && code >= 0xd800 && code <= 0xdbff) end -= 1;
  const slashes = /\\*$/.exec(piece.slice(0, end))?.[0].length ?? 0;
  return slashes % 2 === 1 && end > 1 ? end - 1 : end;
}

/**
 * Lays the lines out as quotes of at most `room` characters, `max` of them. A paragraph, then a line, is moved
 * to the next message rather than broken when it fits there and this one is at least half full.
 */
function layOut(lines: readonly string[][], room: number, max: number): { parts: string[]; cut: boolean } {
  const parts: string[] = [];
  let open: string[] = [];
  let used = 0;
  const cost = (length: number): number => length + 3;
  const width = (line: readonly string[]): number => line.reduce((sum, piece) => sum + piece.length, 0);
  const add = (text: string): void => {
    open.push(`> ${text}`);
    used += cost(text.length);
  };
  const close = (): void => {
    while (open.at(-1) === '> ') open.pop();
    if (open.length > 0) parts.push(open.join('\n'));
    open = [];
    used = 0;
  };
  const better = (size: number): boolean => used + size > room && size <= room && used >= room / 2;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string[];
    if (line.length === 0) {
      if (used > 0 && used + cost(0) <= room) add('');
      continue;
    }
    if (index === 0 || lines[index - 1]?.length === 0) {
      let paragraph = 0;
      for (let next = index; next < lines.length && lines[next]?.length !== 0; next += 1) paragraph += cost(width(lines[next] as string[]));
      if (better(paragraph)) close();
    }
    if (better(cost(width(line)))) close();
    let text = '';
    const queue = [...line];
    while (queue.length > 0) {
      if (parts.length >= max) return { parts, cut: true };
      const piece = queue.shift() as string;
      const left = room - used - cost(text.length);
      if (piece.length <= left) {
        text += piece;
        continue;
      }
      if (piece.trim() === '') continue;
      if (text.trim() === '' && used === 0) {
        // Longer than a message by itself.
        const end = cutAt(piece, left);
        add(piece.slice(0, end));
        queue.unshift(piece.slice(end));
      } else {
        if (text.trim() !== '') add(text.trimEnd());
        queue.unshift(piece);
      }
      text = '';
      close();
    }
    if (text.trim() !== '') add(text);
  }
  close();
  return { parts, cut: false };
}

/** The date and time on this computer's clock, as "24 Dec 2026, 08:02". */
export function whenWords(at: number): string {
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(at));
}

export interface ResultWords {
  /** The task's name, the owner's or a bot's. */
  task: string;
  /** The bot's name. */
  bot: string;
  /** Epoch milliseconds: when the run ended (or, for a missed one, was due). */
  at: number;
  /** Values that must not leave this computer (`Vault.releasedValues`). They are looked for in the names as well. */
  secrets?: readonly string[];
}

const taskName = (input: ResultWords): string => inline(withoutSecrets(input.task, input.secrets ?? []), 80).text;
const botName = (input: ResultWords): string => plainName(withoutSecrets(input.bot, input.secrets ?? []));

/**
 * The messages for a run's own text, in order. Empty when there is nothing in the text to show. `finished` is
 * false for a run that stopped before it was done; `more` is true when the text given is already only a part.
 */
export function resultMessages(input: ResultWords & { text: string; finished: boolean; more?: boolean }): { messages: string[]; characters: number; cut: boolean } {
  const clean = withoutHidden(input.text).trim();
  const partial = input.more === true || clean.length > TEXT_MAX;
  const lines = linesOf(clean.slice(0, TEXT_MAX), input.secrets ?? [], partial);
  if (lines.length === 0) return { messages: [], characters: 0, cut: false };
  const task = `Task: ${taskName(input)}`;
  const about = `${task}\nBot: ${botName(input)}, ${whenWords(input.at)}${input.finished ? '' : '\nIt stopped before it was finished.'}`;
  const first = `${RESULT_WORDS.title}\n${about}\n${RESULT_WORDS.wrote}\n`;
  const next = (part: number, of: number): string => `${RESULT_WORDS.title}, part ${part} of ${of}\n${task}\n${RESULT_WORDS.wrote}\n`;
  const last = `\n${RESULT_WORDS.readRest}`;
  // The same room in each, so where a text is cut does not depend on how many messages it takes.
  const room = DISCORD_CONTENT_MAX - Math.max(first.length, next(RESULT_MAX_MESSAGES, RESULT_MAX_MESSAGES).length) - last.length;
  const { parts, cut: long } = layOut(lines, room, RESULT_MAX_MESSAGES);
  const cut = long || partial;
  const messages = parts.map((part, index) => `${index === 0 ? first : next(index + 1, parts.length)}${part}${cut && index === parts.length - 1 ? last : ''}`);
  return { messages, characters: clean.length, cut };
}

/**
 * The message for a reminder that came due. The time it was set for is always in it, so one that arrives late says
 * so by itself. Words a bot wrote are marked as the bot's, like a result's: they are not a message from waivebot.
 */
export function reminderMessage(input: Omit<ResultWords, 'task'> & { text: string; by: 'owner' | 'bot'; late: boolean }): { message: string; characters: number } | null {
  const clean = withoutHidden(input.text).trim().slice(0, MAX_REMINDER_CHARS);
  const lines = linesOf(clean, input.secrets ?? [], false);
  if (lines.length === 0) return null;
  const head = [
    `**Reminder** for ${whenWords(input.at)}`,
    ...(input.late ? ['It comes late: waivebot was not running then, or your bots were paused.'] : []),
    input.by === 'bot' ? `Set by your bot ${botName({ ...input, task: '' })}, in its own words:` : 'You wrote:',
    '',
  ].join('\n');
  // Always all of it: `MAX_REMINDER_CHARS` characters fit into one message however many of them need marks or lines of their own.
  const { parts } = layOut(lines, DISCORD_CONTENT_MAX - head.length, 1);
  return parts[0] === undefined ? null : { message: `${head}${parts[0]}`, characters: clean.length };
}

export type ResultLine = 'failed' | 'budget' | 'paused' | 'missed' | 'stopped';

/** The one line for a run that has no result: fixed words of the app's, never anything the bot or a model server said. */
export function resultLine(input: ResultWords & { line: ResultLine }): string {
  const task = `The scheduled task ${taskName(input)} (bot: ${botName(input)})`;
  const when = whenWords(input.at);
  switch (input.line) {
    case 'missed':
      return `${task} was missed: waivebot was not running on ${when}.`;
    case 'budget':
      return `${task} was stopped at its spending limit before it was finished, on ${when}. Open waivebot to see how far it got.`;
    case 'paused':
      return `${task} was stopped before it was finished, on ${when}, because you paused all bots.`;
    case 'stopped':
      return `${task} did not finish: waivebot stopped unexpectedly while it was running.`;
    default:
      return `${task} did not finish, on ${when}. Open waivebot to see why.`;
  }
}

/**
 * The whole answer of a run, from the conversation it had. The run's row in the history holds the first part of
 * it (`summary`), and the answer is the message in the conversation that begins with it; null when there is none.
 */
export function wholeAnswer(items: readonly SessionItem[], summary: string): string | null {
  const start = summary.trim();
  if (start === '') return null;
  const found = items.findLast((item) => item.type === 'assistant' && item.text.trim().startsWith(start));
  return found?.type === 'assistant' ? found.text : null;
}
