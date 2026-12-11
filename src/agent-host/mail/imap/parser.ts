/**
 * Reads what an IMAP server says. A response is a line that may be broken
 * by literals ("{42}" followed by exactly 42 raw bytes); the wire reader
 * hands them over as an ordered list of text and byte pieces, and this file
 * turns the pieces into atoms, strings, lists and NIL.
 *
 * Everything parsed here was written by a server we do not control, so
 * nesting and sizes are capped and nothing is ever evaluated.
 */
import { MailConnectorError } from '../types';

export type WirePart = { text: string } | { literal: Buffer };

export type ImapNode =
  | { kind: 'atom'; value: string }
  | { kind: 'quoted'; value: string }
  | { kind: 'literal'; value: Buffer }
  | { kind: 'list'; items: ImapNode[] }
  | { kind: 'nil' };

export type ImapStatus = 'OK' | 'NO' | 'BAD' | 'BYE' | 'PREAUTH';

export interface ImapResponse {
  /** '*' for untagged, '+' for a continuation request, otherwise the command's tag. */
  tag: string;
  status?: ImapStatus;
  /** The response code in square brackets, upper case, e.g. "UIDVALIDITY" or "THROTTLED". */
  code?: string;
  codeArgs?: string;
  /** The human-readable text of a status response or a continuation. */
  text: string;
  /** For untagged data ("* 3 FETCH (...)", "* SEARCH 1 2"): the parsed items after the star. */
  nodes: ImapNode[];
}

const MAX_DEPTH = 32;
const MAX_NODES = 200_000;

function malformed(): MailConnectorError {
  return new MailConnectorError('protocol', 'The mail server sent a reply this app could not read.');
}

export function parseImapNodes(parts: readonly WirePart[]): ImapNode[] {
  const root: ImapNode[] = [];
  const stack: ImapNode[][] = [root];
  let count = 0;
  const push = (node: ImapNode): void => {
    count += 1;
    if (count > MAX_NODES) throw malformed();
    (stack[stack.length - 1] ?? root).push(node);
  };
  for (const part of parts) {
    if ('literal' in part) {
      push({ kind: 'literal', value: part.literal });
      continue;
    }
    const s = part.text;
    let i = 0;
    while (i < s.length) {
      const ch = s.charAt(i);
      if (ch === ' ') {
        i += 1;
      } else if (ch === '(') {
        if (stack.length >= MAX_DEPTH) throw malformed();
        const items: ImapNode[] = [];
        push({ kind: 'list', items });
        stack.push(items);
        i += 1;
      } else if (ch === ')') {
        if (stack.length === 1) throw malformed();
        stack.pop();
        i += 1;
      } else if (ch === '"') {
        let value = '';
        let j = i + 1;
        let closed = false;
        while (j < s.length) {
          const c = s.charAt(j);
          if (c === '\\' && j + 1 < s.length) {
            value += s.charAt(j + 1);
            j += 2;
          } else if (c === '"') {
            closed = true;
            j += 1;
            break;
          } else {
            value += c;
            j += 1;
          }
        }
        if (!closed) throw malformed();
        push({ kind: 'quoted', value });
        i = j;
      } else {
        // An atom. Square brackets hold a section such as BODY[HEADER.FIELDS (FROM TO)],
        // in which spaces and parentheses belong to the atom.
        let j = i;
        let bracket = 0;
        while (j < s.length) {
          const c = s.charAt(j);
          if (c === '[') bracket += 1;
          else if (c === ']') bracket = Math.max(0, bracket - 1);
          else if (bracket === 0 && (c === ' ' || c === '(' || c === ')')) break;
          j += 1;
        }
        const value = s.slice(i, j);
        push(value.toUpperCase() === 'NIL' ? { kind: 'nil' } : { kind: 'atom', value });
        i = j;
      }
    }
  }
  if (stack.length !== 1) throw malformed();
  return root;
}

const STATUS_LINE = /^(OK|NO|BAD|BYE|PREAUTH)(?: |$)/i;

/** True when the first line of a response is a status line, whose text is free text and can never introduce a literal. */
export function isStatusLine(firstLine: string): boolean {
  const space = firstLine.indexOf(' ');
  if (space === -1) return false;
  if (firstLine.startsWith('+')) return true;
  return STATUS_LINE.test(firstLine.slice(space + 1));
}

export function parseImapResponse(parts: readonly WirePart[]): ImapResponse {
  const first = parts[0];
  if (first === undefined || !('text' in first)) throw malformed();
  const line = first.text;
  if (line.startsWith('+')) return { tag: '+', text: line.slice(1).trimStart(), nodes: [] };
  const space = line.indexOf(' ');
  const tag = space === -1 ? line : line.slice(0, space);
  if (tag === '') throw malformed();
  const rest = space === -1 ? '' : line.slice(space + 1);
  const status = STATUS_LINE.exec(rest);
  if (status !== null) {
    let text = rest.slice(status[0].length);
    let code: string | undefined;
    let codeArgs: string | undefined;
    if (text.startsWith('[')) {
      const end = text.indexOf(']');
      if (end !== -1) {
        const inner = text.slice(1, end);
        const sp = inner.indexOf(' ');
        code = (sp === -1 ? inner : inner.slice(0, sp)).toUpperCase();
        codeArgs = sp === -1 ? '' : inner.slice(sp + 1);
        text = text.slice(end + 1).trimStart();
      }
    }
    return {
      tag,
      status: (status[1] ?? 'BAD').toUpperCase() as ImapStatus,
      ...(code !== undefined ? { code } : {}),
      ...(codeArgs !== undefined ? { codeArgs } : {}),
      text,
      nodes: [],
    };
  }
  return { tag, text: '', nodes: parseImapNodes([{ text: rest }, ...parts.slice(1)]) };
}

export function atomOf(node: ImapNode | undefined): string | undefined {
  return node !== undefined && node.kind === 'atom' ? node.value : undefined;
}

/** The text of an atom, quoted string or literal. */
export function stringOf(node: ImapNode | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (node.kind === 'atom' || node.kind === 'quoted') return node.value;
  if (node.kind === 'literal') return node.value.toString('utf8');
  return undefined;
}

export function numberOf(node: ImapNode | undefined): number | undefined {
  const text = atomOf(node);
  if (text === undefined || !/^\d{1,10}$/.test(text)) return undefined;
  return Number(text);
}

export function listOf(node: ImapNode | undefined): ImapNode[] | undefined {
  return node !== undefined && node.kind === 'list' ? node.items : undefined;
}

/** "17-Jul-2026 02:44:25 -0700" as ISO 8601, or null. */
export function parseInternalDate(text: string): string | null {
  const m = /^\s?(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$/.exec(text);
  if (m === null) return null;
  const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf((m[2] ?? '').toLowerCase());
  if (month === -1) return null;
  const offsetMinutes = (Number(m[8]) * 60 + Number(m[9])) * (m[7] === '-' ? -1 : 1);
  const ms = Date.UTC(Number(m[3]), month, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6])) - offsetMinutes * 60_000;
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The date form SEARCH SINCE takes: "4-Dec-2026" (a day, in UTC). */
export function imapSearchDate(date: Date): string {
  return `${date.getUTCDate()}-${MONTHS[date.getUTCMonth()] ?? 'Jan'}-${date.getUTCFullYear()}`;
}

/** Numbers as the shortest IMAP sequence set: [1,2,3,7] -> "1:3,7". */
export function sequenceSet(numbers: readonly number[]): string {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  const out: string[] = [];
  let start: number | undefined;
  let prev: number | undefined;
  for (const n of sorted) {
    if (start === undefined || prev === undefined) {
      start = n;
    } else if (n !== prev + 1) {
      out.push(start === prev ? String(start) : `${start}:${prev}`);
      start = n;
    }
    prev = n;
  }
  if (start !== undefined && prev !== undefined) out.push(start === prev ? String(start) : `${start}:${prev}`);
  return out.join(',');
}
