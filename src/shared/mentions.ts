/**
 * Finds the bots a message names with an @. Pure text work: what it returns
 * decides only who is asked to answer in a group chat, never what anyone may
 * do.
 */
export const MAX_MENTIONS = 6;

interface Candidate {
  botId: string;
  /** Lower case. */
  needle: string;
}

/** True for a character that could be part of a name or a word: a mention must not start or end in the middle of one. */
function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);
}

/**
 * The stretches of `text` that are code: fenced blocks (three or more
 * backticks or tildes on their own line, to the matching line or the end)
 * and inline spans between equal runs of backticks. A mention inside code is
 * text about a bot, not a call to it.
 */
function codeRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  const fence = /^[ \t]{0,3}(`{3,}|~{3,})[^\n]*$/gm;
  let open: { at: number; mark: string } | null = null;
  for (let match = fence.exec(text); match !== null; match = fence.exec(text)) {
    const mark = match[1] ?? '';
    if (open === null) open = { at: match.index, mark };
    else if (mark[0] === open.mark[0] && mark.length >= open.mark.length) {
      ranges.push([open.at, match.index + match[0].length]);
      open = null;
    }
  }
  // A fence that is never closed runs to the end, as it does when shown.
  if (open !== null) ranges.push([open.at, text.length]);

  const inFence = (index: number): boolean => ranges.some(([from, to]) => index >= from && index < to);
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`' || inFence(i)) {
      i += 1;
      continue;
    }
    let run = 0;
    while (text[i + run] === '`') run += 1;
    const close = findRun(text, i + run, run);
    if (close === -1) {
      i += run;
      continue;
    }
    ranges.push([i, close + run]);
    i = close + run;
  }
  return ranges;
}

/** The start of the next run of exactly `length` backticks at or after `from`, or -1. */
function findRun(text: string, from: number, length: number): number {
  let i = from;
  while (i < text.length) {
    if (text[i] !== '`') {
      i += 1;
      continue;
    }
    let run = 0;
    while (text[i + run] === '`') run += 1;
    if (run === length) return i;
    i += run;
  }
  return -1;
}

/**
 * The bots named in `text` with `@Name` (or `@id`), in the order they are
 * first named, and the text without those mentions.
 *
 * - The @ must stand at a word boundary, so an e-mail address names nobody.
 * - Names are matched without regard to case, and the longest name that fits
 *   wins: with bots "Sales" and "Sales Helper", "@Sales Helper" names the
 *   second one only.
 * - The name must end at a word boundary: "@Salesman" does not name "Sales".
 * - Nothing inside a code span or a fenced block counts.
 * - At most six bots are named; a seventh mention is left in the text as it is.
 */
export function parseMentions(text: string, bots: readonly { id: string; name: string }[]): { botIds: string[]; stripped: string } {
  const candidates: Candidate[] = [];
  for (const bot of bots) {
    for (const needle of new Set([bot.name.trim().toLowerCase(), bot.id.toLowerCase()])) {
      if (needle !== '') candidates.push({ botId: bot.id, needle });
    }
  }
  // Longest first, so the first candidate that fits at a position is the longest that does.
  candidates.sort((a, b) => b.needle.length - a.needle.length);
  if (candidates.length === 0 || !text.includes('@')) return { botIds: [], stripped: text };

  const code = codeRanges(text);
  const inCode = (index: number): boolean => code.some(([from, to]) => index >= from && index < to);
  const lower = text.toLowerCase();
  const botIds: string[] = [];
  const cuts: [number, number][] = [];

  let i = text.indexOf('@');
  while (i !== -1) {
    let next = i + 1;
    if (!inCode(i) && !isWordChar(text[i - 1])) {
      const hit = candidates.find((candidate) => lower.startsWith(candidate.needle, i + 1) && !isWordChar(text[i + 1 + candidate.needle.length]));
      if (hit !== undefined && (botIds.includes(hit.botId) || botIds.length < MAX_MENTIONS)) {
        if (!botIds.includes(hit.botId)) botIds.push(hit.botId);
        next = i + 1 + hit.needle.length;
        cuts.push([i, next]);
      }
    }
    i = text.indexOf('@', next);
  }
  if (cuts.length === 0) return { botIds, stripped: text };

  let stripped = '';
  let at = 0;
  for (const [from, to] of cuts) {
    stripped += text.slice(at, from);
    at = to;
    // A mention followed by ", " or ": " takes that punctuation with it ("@Sales, what sold?").
    const tail = /^[,:]?[ \t]+/.exec(text.slice(at));
    const before = stripped[stripped.length - 1];
    if (tail !== null && (before === undefined || /\s/.test(before))) at += tail[0].length;
  }
  stripped += text.slice(at);
  return { botIds, stripped: stripped.replace(/[ \t]+$/gm, '').trim() };
}
