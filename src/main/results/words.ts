import { DISCORD_CONTENT_MAX } from '../../shared/discordApprovals';
import { RESULT_MAX_MESSAGES, RESULT_MAX_PER_HOUR } from '../../shared/discordResults';
import type { SessionItem } from '../../shared/sessions';
import { inline, plainName, withoutHidden } from '../approvals/discordWords';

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
 * - hidden characters and those that turn the reading direction round are taken out (discordWords.ts).
 */

export const RESULT_WORDS = {
  title: '**Result of a scheduled task**',
  wrote: 'The bot wrote (its own words, not a message from waivebot):',
  readRest: 'Open waivebot to read the rest.',
  heldBack: (count: number): string =>
    `${count === 1 ? '1 more result of a scheduled task was' : `${count} more results of scheduled tasks were`} held back: at most ${RESULT_MAX_PER_HOUR} an hour are sent here. Open waivebot to read ${count === 1 ? 'it' : 'them'}.`,
} as const;

/** An address longer than this is not made pressable: a long one is mostly something other than an address. */
const ADDRESS_MAX = 400;
/** More text than this is not looked at: four messages hold less than 8,000 characters. */
const TEXT_MAX = 12_000;

const MASKED_LINK = /!?\[([^[\]\n]{0,300})\]\(\s*<?([^\s<>()]+(?:\([^\s()]*\)[^\s()<>]*)*)>?(?:\s+["'][^"'\n]{0,300}["'])?\s*\)/g;
const ADDRESS = /https?:\/\/[^\s<>"'`\ue000\ue001]+/giu;
/** Stands for a finished piece of the line while the rest is worked on. Private-use characters, which `withoutHidden` has taken out of the text itself. */
const KEPT = /\ue000(\d+)\ue001/gu;
const DISCORD_HOST = /(?:^|\.)discord(?:app)?\.[a-z]+\.?$/i;

/** Every character Discord gives a meaning, with a backslash before it. */
function escaped(text: string): string {
  return (
    text
      .replace(/[\\*_~`|>#[\]<@]/g, '\\$&')
      // Other kinds of address (steam://, discord://) are not made pressable.
      .replace(/:(?=\/\/)/g, '\\:')
      .replace(/\b(discord(?:app)?)\.(?=(?:gg|com|gifts?|new)\b)/gi, '$1 . ')
      // A pile of accents on one letter would be drawn over the lines above and below it.
      .replace(/(\p{M}{4})\p{M}+/gu, '$1')
  );
}

/** An address as it is shown: whole and pressable, or not pressable at all. */
function shownAddress(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return escaped(raw);
  }
  url.username = '';
  url.password = '';
  if (DISCORD_HOST.test(url.hostname)) return escaped(`${url.host}${url.pathname}${url.search}`.slice(0, ADDRESS_MAX));
  if (url.href.length > ADDRESS_MAX) return `${escaped(`${url.host}${url.pathname}`.slice(0, 120))} … (a very long address, not shown whole)`;
  return `<${url.href}>`;
}

/** Punctuation that ends a sentence, or closes a bracket opened before the address, is not part of the address. */
function endOfAddress(found: string): number {
  let end = found.length;
  for (; end > 0; end -= 1) {
    const last = found[end - 1] as string;
    if (last === ')' && found.slice(0, end).split('(').length > found.slice(0, end - 1).split(')').length) break;
    if (!/[.,;:!?*_~|)\]}]/.test(last)) break;
  }
  return end;
}

/** One line of the bot's text as pieces that are safe to post and are not cut in two (words, spaces, addresses). */
function piecesOf(raw: string): string[] {
  const kept: string[] = [];
  const keep = (safe: string): string => `\ue000${kept.push(safe) - 1}\ue001`;
  const restored = (text: string): string => text.replace(KEPT, (_all, index: string) => restored(kept[Number(index)] ?? ''));

  let line = raw.replace(/\t/g, '  ').trimEnd();
  line = line.replace(MASKED_LINK, (_all, label: string, target: string) => (label.trim() === '' || label.trim() === target ? target : `${label.trim()} (${target})`));
  line = line.replace(ADDRESS, (found) => {
    const end = endOfAddress(found);
    return `${keep(shownAddress(found.slice(0, end)))}${found.slice(end)}`;
  });
  line = line
    .replace(/`{1,2}([^`]+)`{1,2}/g, (_all, code: string) => keep(escaped(code)))
    .replace(/^(\s*)(?:#{1,6}|-#)\s+/, '$1')
    .replace(/^(\s*)[*+•]\s+/, '$1- ')
    .replace(/(\*{2,3})(?=\S)(.*?\S)\1/g, '$2')
    .replace(/(?<!\w)__(?=\S)(.*?\S)__(?![\w.])/g, '$1')
    .replace(/(?<![\w*])\*(?=[^\s*])([^*]*[^\s*])\*(?![\w*])/g, '$1')
    .replace(/(?<!\w)_(?=[^\s_])([^_]*[^\s_])_(?!\w)/g, '$1');
  return line
    .split(/( +|\ue000\d+\ue001)/u)
    .filter((piece) => piece !== '')
    .map((piece) => (piece.startsWith('\ue000') ? restored(piece) : escaped(piece)));
}

/** The bot's text as lines of such pieces: no code fences, no rules across the page, at most one empty line in a row. */
function linesOf(text: string): string[][] {
  const lines: string[][] = [];
  for (const raw of text.split('\n')) {
    if (/^\s*(?:`{3}|~{3})[^`~]*$/.test(raw)) continue;
    const pieces = /^\s*([-*_])(?:\s*\1){2,}\s*$/.test(raw) ? [] : piecesOf(raw);
    if (pieces.length === 0 && (lines.length === 0 || lines.at(-1)?.length === 0)) continue;
    lines.push(pieces);
  }
  while (lines.at(-1)?.length === 0) lines.pop();
  return lines;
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
}

/**
 * The messages for a run's own text, in order. Empty when there is nothing in the text to show. `finished` is
 * false for a run that stopped before it was done; `more` is true when the text given is already only a part.
 */
export function resultMessages(input: ResultWords & { text: string; finished: boolean; more?: boolean }): { messages: string[]; characters: number; cut: boolean } {
  const clean = withoutHidden(input.text).trim();
  const lines = linesOf(clean.slice(0, TEXT_MAX));
  if (lines.length === 0) return { messages: [], characters: 0, cut: false };
  const task = `Task: ${inline(input.task, 80).text}`;
  const about = `${task}\nBot: ${plainName(input.bot)}, ${whenWords(input.at)}${input.finished ? '' : '\nIt stopped before it was finished.'}`;
  const first = `${RESULT_WORDS.title}\n${about}\n${RESULT_WORDS.wrote}\n`;
  const next = (part: number, of: number): string => `${RESULT_WORDS.title}, part ${part} of ${of}\n${task}\n${RESULT_WORDS.wrote}\n`;
  const last = `\n${RESULT_WORDS.readRest}`;
  // The same room in each, so where a text is cut does not depend on how many messages it takes.
  const room = DISCORD_CONTENT_MAX - Math.max(first.length, next(RESULT_MAX_MESSAGES, RESULT_MAX_MESSAGES).length) - last.length;
  const { parts, cut: long } = layOut(lines, room, RESULT_MAX_MESSAGES);
  const cut = long || input.more === true || clean.length > TEXT_MAX;
  const messages = parts.map((part, index) => `${index === 0 ? first : next(index + 1, parts.length)}${part}${cut && index === parts.length - 1 ? last : ''}`);
  return { messages, characters: clean.length, cut };
}

export type ResultLine = 'failed' | 'budget' | 'paused' | 'missed' | 'stopped';

/** The one line for a run that has no result: fixed words of the app's, never anything the bot or a model server said. */
export function resultLine(input: ResultWords & { line: ResultLine }): string {
  const task = `The scheduled task ${inline(input.task, 80).text} (bot: ${plainName(input.bot)})`;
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
