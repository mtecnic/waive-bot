import { createHash } from 'node:crypto';
import { indexableLines } from './invertedIndex';
import type { IndexedFile } from './invertedIndex';

/** The longest text sent for one line. A longer line is found by meaning through its beginning, and by its words in full. */
export const MAX_LINE_CHARS = 2000;

export interface MeaningLine {
  /** 1-based, as in the word index. */
  line: number;
  /** The line as it stands in the file: what a search shows. */
  shown: string;
  /** What is turned into a vector: the line, with the heading it stands under in front. */
  text: string;
  /** Fingerprint of `text`. */
  hash: string;
}

const HEADING = /^#{1,6}\s+(\S.*)$/;
const BULLET = /^[-*+]\s+(?=\S)/;
const WORDS = /[\p{L}\p{N}]/u;

/** Cut to the longest that is sent, never in the middle of a character. */
export function clipText(text: string): string {
  return text.length <= MAX_LINE_CHARS ? text : text.slice(0, MAX_LINE_CHARS).replace(/[\uD800-\uDBFF]$/, '');
}

/**
 * The lines of a file as they are embedded: exactly those the word index holds, less the ones without a letter or a
 * digit (a rule, a fence), which mean nothing. A short note says little by itself ("prefers mornings"); under
 * "Mrs. Keller" it says who.
 */
export function meaningLines(content: string): MeaningLine[] {
  const out: MeaningLine[] = [];
  let heading = '';
  for (const { line, text: shown } of indexableLines(content)) {
    if (!WORDS.test(shown)) continue;
    const head = HEADING.exec(shown)?.[1]?.replace(/\s+#+$/, '');
    if (head !== undefined) heading = head;
    const body = head ?? shown.replace(BULLET, '');
    const text = clipText(head !== undefined || heading === '' ? body : `${heading}: ${body}`);
    out.push({ line, shown, text, hash: createHash('sha256').update(text, 'utf8').digest('hex') });
  }
  return out;
}

const isDaily = (path: string): boolean => path.startsWith('daily/');

/** The files in the order their lines count towards the maximum: the lasting notes of every memory, then the daily logs, newest first. */
export function inOrderOfWorth(files: readonly IndexedFile[]): IndexedFile[] {
  return [...files].sort((a, b) => {
    if (isDaily(a.path) !== isDaily(b.path)) return isDaily(a.path) ? 1 : -1;
    if (isDaily(a.path) && a.path !== b.path) return a.path < b.path ? 1 : -1;
    const byScope = a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0;
    return byScope !== 0 ? byScope : a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
}
