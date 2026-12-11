import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { ApprovalDescriptor, ToolOutput, ToolRunContext, ToolSpec } from '../../contracts';
import { createRevisionStore, writeFileAtomic } from '../../workspace/revisions';
import { BOM, dominantEol, stripBom, withEol } from '../../workspace/textForm';
import { withFileLock } from '../../workspace/writeLock';
import { RefusedBeforeAsking, RETRY_NOTE, refusalText } from '../refusals';
import { checkSyntax, syntaxWarning } from './syntaxCheck';
import type { SyntaxCheckInput } from './syntaxCheck';

/**
 * The edit engine behind edit_file: a batch of edits applied to a file's text
 * all at once, or not at all.
 *
 * Every edit is placed against the file as it was read: text anchors are
 * found in it and line numbers refer to it. The replacements are then laid in
 * together, so line numbers never go stale inside a batch and the order of
 * the edits does not matter. Edits that overlap are refused.
 *
 * Each way of locating an edit returns a character span, and one splice lays
 * all spans in. (An earlier engine located by one rule and spliced by
 * another, and replaced the first N lines of the file.)
 *
 * A text anchor that is not found exactly still counts when it matches once
 * after trailing whitespace, line endings and one uniform indent are ignored,
 * and the new text is re-indented to fit. Anything that matches more than
 * once is refused with the line numbers of the candidates. The closest match
 * is never applied: when nothing matches, the error quotes that part of the
 * file so the next call can copy it, which is what saved the re-read in the
 * earlier project (more matching strategies bought far less).
 */

/**
 * One edit. Exactly one way of saying where:
 *   oldText                       replace text that occurs exactly once (every occurrence with replaceAll)
 *   insertAfter                   insert after the line holding that text
 *   insertAfterLine               insert after line N (0 is the top)
 *   startLine, endLine, expected  replace those lines; `expected` is the current text of startLine,
 *                                 so a stale line number is caught instead of editing the wrong lines
 * An empty newText deletes.
 */
export interface TextEdit {
  oldText?: string;
  newText: string;
  replaceAll?: boolean;
  insertAfter?: string;
  insertAfterLine?: number;
  startLine?: number;
  endLine?: number;
  expected?: string;
}

export type ApplyEditsResult =
  /** `changed` holds 1-based line ranges in the new text, one per edit, in the order the edits were given. */
  | { ok: true; text: string; changed: { start: number; end: number }[]; report: string }
  /** Nothing is applied when any one edit fails: the batch is atomic. */
  | { ok: false; error: string };

export const MAX_EDITS = 50;
const CONTEXT_LINES = 2;
const MAX_SHOWN_LINES = 40;

const NOTHING_CHANGED = 'Nothing was changed.';

const leadWs = (line: string): string => /^[ \t]*/.exec(line)?.[0] ?? '';
/** A line without its line break and trailing blanks. */
const bare = (line: string): string => line.replace(/\r?\n$/, '').replace(/[ \t\r]+$/, '');

/** `text` as lines that keep their line breaks. */
function splitKeepEnds(text: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', from)) {
    out.push(text.slice(from, at + 1));
    from = at + 1;
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

/** Where each line starts in the text, plus the end. */
function offsetsOf(lines: readonly string[]): number[] {
  const out = [0];
  let at = 0;
  for (const line of lines) {
    at += line.length;
    out.push(at);
  }
  return out;
}

/** The 1-based line a character offset falls on. Binary search over the line starts. */
function lineAt(offs: readonly number[], offset: number): number {
  let low = 0;
  let high = offs.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((offs[mid] ?? 0) <= offset) low = mid;
    else high = mid - 1;
  }
  return Math.min(low + 1, Math.max(1, offs.length - 1));
}

function exactStarts(hay: string, needle: string, limit: number): { starts: number[]; count: number } {
  const starts: number[] = [];
  let count = 0;
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + needle.length)) {
    count += 1;
    if (starts.length < limit) starts.push(at);
  }
  return { starts, count };
}

interface Shift {
  /** Indent the file has that the anchor lacks. */
  add: string;
  /** Indent the anchor has that the file lacks. */
  drop: string;
}

interface LooseMatch {
  start: number;
  count: number;
  shift: Shift;
}

/**
 * Places of `needle` in `lines` when trailing whitespace, line endings and a
 * uniform indent are ignored. An indent that differs line by line is not a
 * uniform shift and does not match: that would be guessing.
 */
export function looseMatches(lines: readonly string[], needle: string): LooseMatch[] {
  const want = needle.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n').map(bare);
  while (want.length > 0 && (want[0] ?? '').trim() === '') want.shift();
  if (want.length === 0) return [];
  const first = want.findIndex((line) => line.trim() !== '');
  const firstWanted = (want[first] ?? '').trim();
  const have = lines.map(bare);
  const out: LooseMatch[] = [];
  for (let i = 0; i + want.length <= have.length; i += 1) {
    // Most starts fail on the first real line; checking it alone first keeps a long anchor cheap on a long file.
    if ((have[i + first] ?? '').trim() !== firstWanted) continue;
    let shift: Shift | null = null;
    let ok = true;
    for (let k = 0; k < want.length && ok; k += 1) {
      const w = want[k] ?? '';
      const h = have[i + k] ?? '';
      if (w.trim() === '' || h.trim() === '') {
        ok = w.trim() === '' && h.trim() === '';
        continue;
      }
      if (w.trim() !== h.trim()) {
        ok = false;
        break;
      }
      const wi = leadWs(w);
      const hi = leadWs(h);
      const s: Shift | null = hi.endsWith(wi) ? { add: hi.slice(0, hi.length - wi.length), drop: '' } : wi.endsWith(hi) ? { add: '', drop: wi.slice(0, wi.length - hi.length) } : null;
      if (s === null) {
        ok = false;
        break;
      }
      if (shift === null) shift = s;
      else if (s.add !== shift.add || s.drop !== shift.drop) ok = false;
    }
    if (ok) out.push({ start: i, count: want.length, shift: shift ?? { add: '', drop: '' } });
  }
  return out;
}

/** New text moved by the indent difference a loose match found. */
export function reindent(text: string, shift: Shift | undefined): string {
  if (shift === undefined || (shift.add === '' && shift.drop === '')) return text;
  return text
    .split('\n')
    .map((line) => {
      if (line.trim() === '') return line;
      let out = line;
      if (shift.drop !== '' && out.startsWith(shift.drop)) out = out.slice(shift.drop.length);
      return shift.add + out;
    })
    .join('\n');
}

const numbered = (lines: readonly string[], from: number, to: number): string =>
  lines
    .slice(from, to)
    .map((line, i) => `${String(from + i + 1).padStart(4)}| ${line.replace(/\r?\n$/, '')}`)
    .join('\n');

// ---------------------------------------------------------------------------
// Not found: quote the closest part of the file
// ---------------------------------------------------------------------------

/** Lines of context above and below the quoted region. */
const HINT_MARGIN = 2;
/** Starts that are scored. The vote proposes far fewer; the cap stops a pathological anchor scanning the file. */
const HINT_CANDIDATES = 12;
/** Below this the region resembles the anchor too little to be worth quoting. */
const HINT_MIN_RATIO = 0.3;
/** At or above this, naming the differing lines helps more than the region alone. */
const HINT_DIFF_RATIO = 0.6;
/** A word on more than this share of the file's lines identifies nothing. */
const HINT_COMMON_WORD = 0.2;
/** The quoted region is the anchor's own height. This only bounds an anchor that is itself enormous. */
const HINT_MAX_LINES = 200;
const HINT_MAX_DIFF_LINES = 8;

const wordsOf = (line: string): string[] => line.split(/\s+/).filter((word) => word !== '');

/** Which lines each word is on, without the words that are on most of them. Built once per hint. */
function wordLines(lines: readonly string[]): Map<string, number[]> {
  const index = new Map<string, number[]>();
  lines.forEach((line, number) => {
    for (const word of new Set(wordsOf(line))) {
      const found = index.get(word);
      if (found === undefined) index.set(word, [number]);
      else found.push(number);
    }
  });
  const ceiling = Math.max(1, Math.floor(lines.length * HINT_COMMON_WORD));
  for (const [word, found] of index) if (found.length > ceiling) index.delete(word);
  return index;
}

/**
 * Where a region resembling the anchor might begin. Each anchor line finds
 * the file line it shares most words with and votes for the start that
 * alignment implies; the start most lines agree on wins. A scorer that picked
 * the single best line and centred a fixed window on it showed a window
 * smaller than the text being replaced in most real misses.
 */
function candidateStarts(lines: readonly string[], needle: readonly string[]): { start: number; weight: number }[] {
  const index = wordLines(lines);
  const votes = new Map<number, number>();
  needle.forEach((needleLine, position) => {
    const words = [...new Set(wordsOf(needleLine))].filter((word) => index.has(word));
    if (words.length === 0) return;
    const counts = new Map<number, number>();
    for (const word of words) for (const number of index.get(word) ?? []) counts.set(number, (counts.get(number) ?? 0) + 1);
    let bestLine = -1;
    let matched = 0;
    for (const [number, count] of counts) {
      if (count > matched || (count === matched && number < bestLine)) {
        bestLine = number;
        matched = count;
      }
    }
    if (bestLine < 0 || matched / words.length < 0.5) return;
    // Weighted by how many words agreed, so a line whose only identifying word is common does not outvote
    // a line that matched three words out of three.
    const start = Math.max(0, bestLine - position);
    votes.set(start, (votes.get(start) ?? 0) + matched);
  });
  return [...votes.entries()]
    .map(([start, weight]) => ({ start, weight }))
    .sort((a, b) => b.weight - a.weight || a.start - b.start)
    .slice(0, HINT_CANDIDATES);
}

/** Length of the longest common subsequence of two lists, and which items of each take part in it. */
function lcs<T>(a: readonly T[], b: readonly T[]): { length: number; inA: boolean[]; inB: boolean[] } {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table = new Uint32Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * cols + j] = a[i] === b[j] ? (table[(i + 1) * cols + j + 1] ?? 0) + 1 : Math.max(table[(i + 1) * cols + j] ?? 0, table[i * cols + j + 1] ?? 0);
    }
  }
  const inA = new Array<boolean>(a.length).fill(false);
  const inB = new Array<boolean>(b.length).fill(false);
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      inA[i] = true;
      inB[j] = true;
      i += 1;
      j += 1;
    } else if ((table[(i + 1) * cols + j] ?? 0) >= (table[i * cols + j + 1] ?? 0)) i += 1;
    else j += 1;
  }
  return { length: table[0] ?? 0, inA, inB };
}

/** How alike two blocks are, 0 to 1, by the words they share in order. Indentation is ignored: it is what the loose match already tried. */
function likeness(a: readonly string[], b: readonly string[]): number {
  const wa = a.flatMap(wordsOf).slice(0, 1500);
  const wb = b.flatMap(wordsOf).slice(0, 1500);
  if (wa.length + wb.length === 0) return 0;
  return (2 * lcs(wa, wb).length) / (wa.length + wb.length);
}

/**
 * What that part of the file says, so a miss costs a copy and not a re-read.
 * The window is the anchor's own height plus a margin and is not cut short: a
 * hint that cannot be copied from is only a slower re-read.
 */
export function nearestHint(text: string, old: string): string {
  const oldLines = old.replace(/\r\n/g, '\n').split('\n');
  const needle = oldLines.filter((line) => line.trim() !== '');
  if (needle.length === 0) return '';
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  // The vote decides and the likeness only rejects: character likeness over a block is easily fooled by
  // shared punctuation, while "how many of the anchor's own lines found a home here" is the question asked.
  let best: { start: number; ratio: number; weight: number } | null = null;
  for (const candidate of candidateStarts(lines, needle)) {
    const ratio = likeness(needle, lines.slice(candidate.start, candidate.start + needle.length));
    if (ratio < HINT_MIN_RATIO) continue;
    if (best === null || candidate.weight > best.weight || (candidate.weight === best.weight && ratio > best.ratio)) best = { start: candidate.start, ratio, weight: candidate.weight };
  }
  if (best === null) return '';

  // Blank lines identify nothing but are part of what is being replaced, so the window is the original's full height.
  const span = Math.min(Math.max(oldLines.length, needle.length), HINT_MAX_LINES);
  const low = Math.max(0, best.start - HINT_MARGIN);
  const high = Math.min(lines.length, best.start + span + HINT_MARGIN);
  const quoted: string[] = [];
  for (let number = low; number < high; number += 1) quoted.push(`${String(number + 1).padStart(4)}| ${lines[number] ?? ''}`);

  let note = '';
  if (best.ratio >= HINT_DIFF_RATIO) {
    // Compared with the whole quoted window, so an anchor line that sits in the margin is not reported as missing.
    const shown = lines.slice(low, high).map((line) => line.trimEnd());
    const mine = needle.map((line) => line.trimEnd());
    const common = lcs(mine, shown);
    const differing: string[] = [];
    mine.forEach((line, i) => {
      if (common.inA[i] !== true) differing.push(`  - ${line}`);
    });
    shown.forEach((line, j) => {
      const inMargin = low + j < best.start || low + j >= best.start + span;
      if (common.inB[j] !== true && !inMargin && line.trim() !== '') differing.push(`  + ${line}`);
    });
    if (differing.length > 0 && differing.length <= HINT_MAX_DIFF_LINES) note = `\nWhat differs (- yours, + the file's):\n${differing.join('\n')}`;
  }
  return `\nThe file reads this at line ${best.start + 1}. Copy the text from here (without the line numbers):\n${quoted.join('\n')}${note}`;
}

// ---------------------------------------------------------------------------
// Locating and placing
// ---------------------------------------------------------------------------

interface Located {
  start: number;
  end: number;
  loose: boolean;
  shift?: Shift;
  lineTo?: number;
}

/** Where a text anchor sits, as one character span. */
function locateText(content: string, lines: readonly string[], offs: readonly number[], needle: string, what: string, eol: string): Located | { error: string } {
  let found = exactStarts(content, needle, 8);
  let used = needle;
  if (found.count === 0 && needle.includes('\n')) {
    // The same text with the file's own line endings is still an exact match, not a guess.
    const converted = withEol(needle, eol === '\r\n' ? '\r\n' : '\n');
    if (converted !== needle) {
      found = exactStarts(content, converted, 8);
      used = converted;
    }
  }
  if (found.count === 1) {
    const start = found.starts[0] ?? 0;
    return { start, end: start + used.length, loose: false };
  }
  if (found.count > 1) {
    const at = found.starts.map((start) => lineAt(offs, start));
    return { error: `${what} occurs ${found.count} times (lines ${at.join(', ')}${found.count > at.length ? ', …' : ''}). Include more of the surrounding text so it matches once.` };
  }
  const loose = looseMatches(lines, needle);
  if (loose.length === 1) {
    const m = loose[0];
    if (m !== undefined) return { start: offs[m.start] ?? 0, end: offs[m.start + m.count] ?? content.length, loose: true, shift: m.shift, lineTo: m.start + m.count };
  }
  if (loose.length > 1) {
    return {
      error: `${what} matches ${loose.length} places once whitespace is ignored (lines ${loose
        .slice(0, 8)
        .map((m) => m.start + 1)
        .join(', ')}). Include more of the surrounding text so it matches once.`,
    };
  }
  return { error: `${what} not found. It must match the file's text exactly (indentation may differ).${nearestHint(content, needle)}` };
}

interface Placed {
  start: number;
  end: number;
  text: string;
  label: string;
  n: number;
}

/** One edit placed in the original text: one or more spans, or an error. */
function place(edit: TextEdit, content: string, lines: readonly string[], offs: readonly number[], eol: '\n' | '\r\n'): Omit<Placed, 'n'>[] | { error: string } {
  if (typeof edit.newText !== 'string') return { error: 'new_string is missing (use "" to delete)' };
  // New text takes the file's line endings, so a CRLF file stays CRLF on the lines an edit writes.
  const text = withEol(edit.newText, eol);
  const withBreak = (s: string): string => (s === '' || s.endsWith('\n') ? s : s + eol);
  const total = lines.length;
  const endsWithBreak = content === '' || content.endsWith('\n');

  if (edit.oldText !== undefined && edit.oldText !== '') {
    const old = edit.oldText;
    if (withEol(old, eol) === text) return { error: 'old_string and new_string are identical: nothing to change' };
    if (edit.replaceAll === true) {
      let needle = old;
      let found = exactStarts(content, needle, Number.POSITIVE_INFINITY);
      if (found.count === 0 && withEol(old, eol) !== old) {
        needle = withEol(old, eol);
        found = exactStarts(content, needle, Number.POSITIVE_INFINITY);
      }
      if (found.count === 0) return { error: `old_string not found. With replace_all it must match the file's text exactly.${nearestHint(content, old)}` };
      return found.starts.map((start) => ({ start, end: start + needle.length, text, label: found.count === 1 ? 'replaced text' : `replaced text (${found.count} places)` }));
    }
    const at = locateText(content, lines, offs, old, 'old_string', eol);
    if ('error' in at) return at;
    if (!at.loose) return [{ start: at.start, end: at.end, text, label: 'replaced text' }];
    // A loose match covers whole lines, so the replacement is whole lines too.
    return [{ start: at.start, end: at.end, text: withBreak(reindent(text, at.shift)), label: 'replaced text (whitespace ignored)' }];
  }

  if (edit.insertAfter !== undefined && edit.insertAfter !== '') {
    const at = locateText(content, lines, offs, edit.insertAfter, 'insert_after', eol);
    if ('error' in at) return at;
    // After the whole line the anchor ends on.
    const endLine = at.loose && at.lineTo !== undefined ? at.lineTo : lineAt(offs, Math.max(at.start, at.end - 1));
    const pos = offs[Math.min(endLine, total)] ?? content.length;
    const lastHasNoBreak = pos === content.length && !endsWithBreak;
    const body = withBreak(at.loose ? reindent(text, at.shift) : text);
    return [{ start: pos, end: pos, text: (lastHasNoBreak ? eol : '') + body, label: `inserted after line ${endLine}` }];
  }

  if (edit.insertAfterLine !== undefined) {
    const after = edit.insertAfterLine;
    if (!Number.isInteger(after) || after < 0 || after > total) return { error: `insert_after_line must be 0-${total} (the file has ${total} lines)` };
    const pos = offs[after] ?? content.length;
    const lastHasNoBreak = pos === content.length && !endsWithBreak && total > 0;
    return [{ start: pos, end: pos, text: (lastHasNoBreak ? eol : '') + withBreak(text), label: after > 0 ? `inserted after line ${after}` : 'inserted at the top' }];
  }

  if (edit.startLine !== undefined || edit.endLine !== undefined) {
    const s = edit.startLine;
    const e = edit.endLine;
    if (s === undefined || e === undefined || !Number.isInteger(s) || !Number.isInteger(e)) return { error: 'line mode needs whole numbers start_line and end_line' };
    if (s < 1 || e < s || s > total) return { error: `invalid line range ${s}-${e}: the file has ${total} lines` };
    const end = Math.min(e, total);
    const current = bare(lines[s - 1] ?? '');
    if (edit.expected === undefined) {
      return {
        error: `line mode needs expected: the current text of line ${s}, so a stale line number is caught. Line ${s} now reads:\n${numbered(lines, s - 1, s)}\n(or use old_string, which needs no line numbers)`,
      };
    }
    if (bare(edit.expected.split('\n')[0] ?? '').trim() !== current.trim()) {
      return { error: `the file changed since you read it: line ${s} is not what expected says. Lines ${s}-${end} now read:\n${numbered(lines, s - 1, Math.min(end, s + 9))}` };
    }
    return [{ start: offs[s - 1] ?? 0, end: offs[end] ?? content.length, text: withBreak(text), label: `replaced lines ${s}-${end}` }];
  }

  return { error: 'give old_string, insert_after, insert_after_line, or start_line and end_line with expected' };
}

interface Region {
  n: number;
  from: number;
  to: number;
  label: string;
  deleted: boolean;
}

/** The changed regions of the new text with a little context, numbered: fresh anchors for the next edit. */
export function showRegions(newText: string, regions: readonly Pick<Region, 'from' | 'to'>[]): string {
  const lines = stripBom(newText).split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const spans = regions
    .map((r): [number, number] => [Math.max(1, Math.min(r.from, r.to + 1) - CONTEXT_LINES), Math.min(lines.length, Math.max(r.to, r.from - 1) + CONTEXT_LINES)])
    .sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span[0] <= last[1] + 1) last[1] = Math.max(last[1], span[1]);
    else merged.push([span[0], span[1]]);
  }
  const out: string[] = [];
  let shown = 0;
  for (const [a, b] of merged) {
    if (out.length > 0) out.push('   …');
    for (let i = a; i <= b; i += 1) {
      if (shown >= MAX_SHOWN_LINES) {
        out.push('   … (more changes; use read_file to see them)');
        return out.join('\n');
      }
      out.push(`${String(i).padStart(4)}| ${(lines[i - 1] ?? '').replace(/\r$/, '')}`);
      shown += 1;
    }
  }
  return out.join('\n');
}

/**
 * Applies a batch of edits to one text, all or nothing.
 *
 * A byte-order mark is set aside before the edits are placed and put back
 * after, and the text an edit writes takes the file's own line endings.
 * Nothing outside the edited spans is rewritten, so a CRLF file with a BOM is
 * byte for byte the same everywhere an edit did not touch.
 */
export function applyEdits(text: string, edits: TextEdit[]): ApplyEditsResult {
  if (!Array.isArray(edits) || edits.length === 0) return { ok: false, error: 'no edits given' };
  if (edits.length > MAX_EDITS) return { ok: false, error: `too many edits in one call (${edits.length}); the most is ${MAX_EDITS}. ${NOTHING_CHANGED}` };
  const hadBom = text.startsWith(BOM);
  const content = hadBom ? text.slice(1) : text;
  const eol = dominantEol(content);
  const lines = splitKeepEnds(content);
  const offs = offsetsOf(lines);

  const placed: Placed[] = [];
  for (let i = 0; i < edits.length; i += 1) {
    const edit = edits[i];
    const tag = edits.length > 1 ? `edit ${i + 1} of ${edits.length}: ` : '';
    const p = edit === undefined || edit === null ? { error: 'the edit is empty' } : place(edit, content, lines, offs, eol);
    if ('error' in p) return { ok: false, error: `${tag}${p.error}\n${NOTHING_CHANGED}` };
    for (const span of p) placed.push({ ...span, n: i + 1 });
  }
  placed.sort((a, b) => a.start - b.start || a.end - b.end || a.n - b.n);
  for (let i = 1; i < placed.length; i += 1) {
    const a = placed[i - 1];
    const b = placed[i];
    if (a !== undefined && b !== undefined && b.start < a.end) {
      return { ok: false, error: `edits ${Math.min(a.n, b.n)} and ${Math.max(a.n, b.n)} overlap: combine them into one edit.\n${NOTHING_CHANGED}` };
    }
  }

  // The one splice. Every span was located in the original text; they are laid in from the top.
  const pieces: string[] = [];
  let cursor = 0;
  let line = 1;
  const countBreaks = (s: string): number => {
    let n = 0;
    for (let at = s.indexOf('\n'); at !== -1; at = s.indexOf('\n', at + 1)) n += 1;
    return n;
  };
  const regions: Region[] = [];
  for (const p of placed) {
    const kept = content.slice(cursor, p.start);
    pieces.push(kept);
    line += countBreaks(kept);
    const from = line;
    pieces.push(p.text);
    const added = p.text === '' ? 0 : countBreaks(p.text.endsWith('\n') ? p.text.slice(0, -1) : p.text) + 1;
    regions.push({ n: p.n, from, to: added > 0 ? from + added - 1 : from - 1, label: p.label, deleted: p.text === '' });
    line += countBreaks(p.text);
    cursor = p.end;
  }
  pieces.push(content.slice(cursor));
  const out = pieces.join('');
  if (out === content) return { ok: false, error: 'the edits change nothing: the file already holds this text' };

  // One region per edit, in the order the edits were given (replace_all reports its first and last place).
  const byEdit = new Map<number, Region>();
  for (const region of regions) {
    const have = byEdit.get(region.n);
    if (have === undefined) byEdit.set(region.n, { ...region });
    else {
      have.from = Math.min(have.from, region.from);
      have.to = Math.max(have.to, region.to);
    }
  }
  const ordered = [...byEdit.values()].sort((a, b) => a.n - b.n);
  const describe = (r: Region): string => {
    const where = r.deleted ? `removed at line ${r.from}` : r.from === r.to ? `now line ${r.from}` : `now lines ${r.from}-${r.to}`;
    return `- ${edits.length > 1 ? `edit ${r.n}: ` : ''}${r.label}, ${where}`;
  };
  const report = `${ordered.map(describe).join('\n')}\n${showRegions(out, regions)}`;
  return { ok: true, text: hadBom ? BOM + out : out, changed: ordered.map((r) => ({ start: r.from, end: r.to })), report };
}

// ---------------------------------------------------------------------------
// The tool
// ---------------------------------------------------------------------------

const EditArg = z.object({
  old_string: z.string().optional().describe('Text to replace. Must occur exactly once (indentation may differ)'),
  new_string: z.string().describe('The new text. Use "" to delete'),
  replace_all: z.boolean().optional().describe('With old_string: replace every occurrence'),
  insert_after: z.string().optional().describe('Insert new_string after the line holding this text'),
  insert_after_line: z.number().int().optional().describe('Insert new_string after this line number (0 = at the top)'),
  start_line: z.number().int().optional().describe('Replace lines start_line to end_line; needs expected'),
  end_line: z.number().int().optional(),
  expected: z.string().optional().describe('The current text of start_line, so a stale line number is caught'),
});
type EditArg = z.infer<typeof EditArg>;

const EditFileArgs = z.object({
  path: z.string().min(1).max(4096).describe('The file to change, inside the workspace'),
  edits: z.array(EditArg).min(1).max(MAX_EDITS).describe(`1 to ${MAX_EDITS} edits, all placed against the file as you read it and applied together or not at all`),
});
type EditFileArgs = z.infer<typeof EditFileArgs>;

const toTextEdit = (edit: EditArg): TextEdit => ({
  newText: edit.new_string,
  ...(edit.old_string !== undefined ? { oldText: edit.old_string } : {}),
  ...(edit.replace_all !== undefined ? { replaceAll: edit.replace_all } : {}),
  ...(edit.insert_after !== undefined ? { insertAfter: edit.insert_after } : {}),
  ...(edit.insert_after_line !== undefined ? { insertAfterLine: edit.insert_after_line } : {}),
  ...(edit.start_line !== undefined ? { startLine: edit.start_line } : {}),
  ...(edit.end_line !== undefined ? { endLine: edit.end_line } : {}),
  ...(edit.expected !== undefined ? { expected: edit.expected } : {}),
});

const refusedOutput = (text: string, summary: string): ToolOutput => ({ ok: false, status: 'policy_refused', modelText: text, summary, meta: { spillExempt: true } });

/** A `package.json` larger than this is not read for the syntax check. */
const MAX_NEARBY_BYTES = 1_048_576;

/**
 * Reads a file next to the one being written, for the syntax check, through
 * the same path rules as every other read: a file the bot may not read is
 * as good as absent.
 */
export function nearbyReader(ctx: Pick<ToolRunContext, 'workspace'>): NonNullable<SyntaxCheckInput['readNearby']> {
  return async (abs) => {
    try {
      const resolved = await ctx.workspace.resolve(abs, 'read');
      if (!resolved.ok) return null;
      const stat = await lstat(resolved.abs);
      if (!stat.isFile() || stat.size > MAX_NEARBY_BYTES) return null;
      return await readFile(resolved.abs, 'utf8');
    } catch {
      return null;
    }
  };
}

/** A file's bytes are text when they hold no NUL in the first stretch. UTF-16 files fail this and are reported as not text. */
export function looksBinary(data: Uint8Array): boolean {
  const end = Math.min(data.length, 8192);
  for (let i = 0; i < end; i += 1) if (data[i] === 0) return true;
  return false;
}

const MAX_EDITABLE_BYTES = 20 * 1024 * 1024;

export const editFileTool: ToolSpec<EditFileArgs> = {
  name: 'edit_file',
  description:
    'Change part of a file you have read. Give one or more edits; each says where (old_string that occurs once, insert_after, insert_after_line, or start_line and end_line with expected) and the new_string. ' +
    'All edits refer to the file as you read it and are applied together or not at all. The result shows the changed lines with their new numbers.',
  category: 'files',
  effect: 'write',
  schema: EditFileArgs,
  timeoutMs: 30_000,
  maxInputBytes: 1_000_000,
  maxOutputBytes: 64_000,
  network: 'none',
  contentKind: 'own-file',
  sequenceKeys: (args) => [`file:${args.path.replace(/\\/g, '/')}`],

  async approval(args, ctx): Promise<ApprovalDescriptor | null> {
    const resolved = await ctx.workspace.resolve(args.path, 'write');
    // Refused here, the call never reaches `run`: "nothing was asked" can never turn into "it ran unasked".
    if (!resolved.ok) throw new RefusedBeforeAsking(refusedOutput(resolved.refusal, 'Not changed: that location cannot be used'));
    const count = args.edits.length;
    return {
      kind: 'tool-call',
      action: 'edit',
      ruleKey: 'tool:edit_file',
      summary: `Change ${resolved.rel} (${count} edit${count === 1 ? '' : 's'})`,
      // The whole action: the approval is bound to exactly these edits of exactly this file.
      payload: { tool: 'edit_file', path: resolved.abs, edits: args.edits },
      reason: 'The bot wants to change this file. The earlier version is kept, so the change can be undone.',
      alwaysAllowOffered: true,
    };
  },

  async run(args, ctx: ToolRunContext): Promise<ToolOutput> {
    const resolved = await ctx.workspace.resolve(args.path, 'write');
    if (!resolved.ok) return refusedOutput(resolved.refusal, 'Not changed: that location cannot be used');
    const { abs, rel } = resolved;

    return withFileLock(abs, async (): Promise<ToolOutput> => {
      const stat = await lstat(abs).catch(() => null);
      if (stat === null) {
        return { ok: false, modelText: `${refusalText('notFound')}\nTo create a new file use write_file.`, summary: `Not changed: ${rel} does not exist` };
      }
      if (stat.isDirectory()) return { ok: false, modelText: refusalText('isDirectory'), summary: `Not changed: ${rel} is a folder` };
      if (stat.size > MAX_EDITABLE_BYTES) return { ok: false, modelText: refusalText('tooLarge'), summary: `Not changed: ${rel} is too large` };

      // The edits were written against what the bot read. If the file is not that any more, they are refused.
      const stale = await ctx.readTracker.staleSince(abs);
      if (stale) {
        const known = ctx.readTracker.hashAtRead(abs) !== undefined;
        return known
          ? { ok: false, modelText: refusalText('staleRead'), summary: `Not changed: ${rel} changed on disk since it was read` }
          : { ok: false, modelText: refusalText('mustReadFirst'), summary: `Not changed: ${rel} has not been read yet` };
      }

      const data = await readFile(abs);
      if (looksBinary(data)) return { ok: false, modelText: refusalText('binaryFile'), summary: `Not changed: ${rel} is not text` };
      // Checked against the bytes just read, under the lock: nothing can slip in between this check and the write.
      const readHash = ctx.readTracker.hashAtRead(abs);
      if (readHash !== undefined && readHash !== createHash('sha256').update(data).digest('hex')) {
        return { ok: false, modelText: refusalText('staleRead'), summary: `Not changed: ${rel} changed on disk since it was read` };
      }
      const before = data.toString('utf8');
      const applied = applyEdits(before, args.edits.map(toTextEdit));
      if (!applied.ok) {
        // The error quotes the bot's own file so it can copy from it; it is passed on whole.
        return { ok: false, modelText: `FAILED: Edit of ${rel} refused: ${applied.error}`, summary: `Not changed: an edit of ${rel} did not fit the file`, meta: { spillExempt: true } };
      }

      const revisions = createRevisionStore(ctx.policy.stateDir, { workspaceRoot: ctx.policy.workspaceRoot });
      try {
        await revisions.checkpoint(abs, ctx.taskId);
      } catch {
        return { ok: false, modelText: `FAILED: The earlier version could not be kept for undo, so the file was not changed. ${RETRY_NOTE} Send the same edit again; if it fails a second time, say so in your reply and carry on with the rest of the task.`, summary: `Not changed: no undo copy could be kept for ${rel}` };
      }
      const bytes = Buffer.from(applied.text, 'utf8');
      await writeFileAtomic(abs, bytes, stat.mode & 0o777);

      const lineCount = splitKeepEnds(stripBom(applied.text)).length;
      // Ledger row P-197. Only what the edit broke: a file that was already wrong before says nothing about this
      // edit. The check compiles and never runs anything; a file type it cannot check gets no warning.
      let warning = '';
      const readNearby = nearbyReader(ctx);
      const after = await checkSyntax({ path: abs, content: applied.text, readNearby });
      if (after !== null && (await checkSyntax({ path: abs, content: before, readNearby })) === null) warning = `\n${syntaxWarning(abs, after, true)}`;
      return {
        ok: true,
        modelText: `Edited ${rel} (${lineCount} line${lineCount === 1 ? '' : 's'}):\n${applied.report}${warning}`,
        summary: `Changed ${rel} (${args.edits.length} edit${args.edits.length === 1 ? '' : 's'})`,
        ui: { kind: 'file', path: rel, change: 'modified', bytes: bytes.byteLength },
        meta: { written: [abs], contentHash: createHash('sha256').update(bytes).digest('hex'), spillExempt: true },
      };
    });
  },
};
