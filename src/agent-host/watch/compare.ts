import { createHash } from 'node:crypto';

/**
 * The pure part of the page watcher: what value is taken from a page, and
 * what differs between two looks. No network and no files here.
 */

/** The longest value kept for one watch. A price or a status line is far shorter. */
export const MAX_VALUE_CHARS = 200;
/** What a `*` in a pattern may stand for: a stretch of one line no longer than this. */
const STAR_MAX = 80;
const MAX_STARS = 4;
const MAX_TRIES = 2000;

/** Runs of spaces and tabs become one space; lines are trimmed; blank lines dropped. Makes layout noise invisible. */
export function normalisePageText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n');
}

export function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * The value on the page for what was asked to look for, or null when it is
 * not there.
 *
 * - With a `*` in it, `lookFor` is a simple pattern: everything else is
 *   literal text and each `*` stands for the part that changes, within one
 *   line. The value is the whole first match ("Price: * EUR" gives
 *   "Price: 12.50 EUR").
 * - Without one it is plain text: the value is the first line that contains
 *   it, from that text to the end of the line ("Price:" gives "Price: 12.50
 *   EUR"). When the text ends its line, the next line is taken with it, as
 *   pages often put a label and its figure in separate elements.
 *
 * Upper and lower case are not told apart. This is deliberately not a regular
 * expression: the pattern comes from a model, and a pattern language with
 * backtracking would let one bad pattern stall the look.
 */
export function findValue(pageText: string, lookFor: string): string | null {
  const wanted = lookFor.replace(/\s+/g, ' ').trim();
  if (wanted === '') return null;
  const text = normalisePageText(pageText);

  // A few letters change length when lower-cased; positions must stay those of the text itself.
  const lowered = text.toLowerCase();
  const lower = lowered.length === text.length ? lowered : text;
  if (wanted.includes('*')) {
    // Matched by hand, left to right, with no going back: each literal piece is
    // looked for once after the one before it, so a pattern costs no more than
    // a few plain searches however it is written.
    const pieces = wanted.toLowerCase().split('*');
    while (pieces.length > 0 && pieces[0] === '') pieces.shift();
    const first = pieces[0];
    if (first === undefined) return null;
    // A pattern with more changing parts than this is not a value to watch.
    if (pieces.length > MAX_STARS + 1) return null;
    const head = first.trimStart();
    for (let from = 0, tries = 0; ; tries += 1) {
      const start = lower.indexOf(head, from);
      // The value is the first match on the page; a page that repeats the opening words thousands of times has none worth waiting for.
      if (start === -1 || tries >= MAX_TRIES) return null;
      from = start + 1;
      let cursor = start + head.length;
      let matched = true;
      for (let i = 1; i < pieces.length && matched; i += 1) {
        const piece = pieces[i] ?? '';
        const lineEnd = lower.indexOf('\n', cursor);
        const limit = Math.min(lineEnd === -1 ? lower.length : lineEnd, cursor + STAR_MAX);
        if (piece === '') {
          // A star at the end takes the rest of the line; two stars in a row are one.
          if (i === pieces.length - 1) cursor = limit;
          continue;
        }
        // Only the stretch a star may cover is searched, so one try never reads the rest of the page.
        const within = lower.slice(cursor, limit + piece.length).indexOf(piece);
        if (within === -1) matched = false;
        else cursor += within + piece.length;
      }
      if (matched) return text.slice(start, cursor).trim().slice(0, MAX_VALUE_CHARS);
    }
  }

  const at = lower.indexOf(wanted.toLowerCase());
  if (at === -1) return null;
  const lineEnd = text.indexOf('\n', at);
  let value = text.slice(at, lineEnd === -1 ? text.length : lineEnd).trim();
  if (value.length === wanted.length && lineEnd !== -1) {
    const nextEnd = text.indexOf('\n', lineEnd + 1);
    const nextLine = text.slice(lineEnd + 1, nextEnd === -1 ? text.length : nextEnd).trim();
    if (nextLine !== '') value = `${value} ${nextLine}`;
  }
  return value.slice(0, MAX_VALUE_CHARS);
}

/** The first line that differs between two texts, from each side. For showing what changed on a page watched as a whole. */
export function firstDifference(before: string, after: string): { before: string; after: string } {
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  // Lines that only moved down because one was added above them are not the change.
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }
  const side = (lines: string[], from: number, to: number): string =>
    to < from ? '(nothing here)' : lines.slice(from, Math.min(to, from + 2) + 1).join(' / ').slice(0, MAX_VALUE_CHARS);
  return { before: side(a, start, endA), after: side(b, start, endB) };
}
