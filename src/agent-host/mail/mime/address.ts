/**
 * Address lists (RFC 5322 section 3.4): `Name <a@b>`, `"Last, First" <a@b>`,
 * bare `a@b`, `a@b (Name)`, groups (`Team: a@b, c@d;`) and comments.
 *
 * An address comes out exactly as it was written: not lower-cased, not
 * shortened, not "cleaned". Mail work depends on addresses being right, and
 * an address is not a secret to be redacted.
 */
import type { MailAddress } from '../../../shared/mail';
import { decodeWords } from './headers';

const MAX_ADDRESSES = 2000;
const MAX_NAME = 200;
const MAX_ADDRESS = 320;

interface Entry {
  /** Display-name words before an angle bracket, or everything when there is none. */
  phrase: string;
  /** What stood between angle brackets, when there were any. */
  angle: string | undefined;
  angleClosed?: boolean;
  broken?: boolean;
  /** The same text with quotes kept, for the bare `"odd local"@host` form. */
  bare: string;
  comments: string[];
}

function emptyEntry(): Entry {
  return { phrase: '', angle: undefined, bare: '', comments: [] };
}

export function parseAddressList(raw: string | undefined): MailAddress[] {
  if (raw === undefined) return [];
  const out: MailAddress[] = [];
  let entry = emptyEntry();
  const s = raw;

  const finish = (): void => {
    const done = entry;
    entry = emptyEntry();
    if (out.length >= MAX_ADDRESSES || done.broken === true) return;
    let address: string;
    let name: string;
    if (done.angle !== undefined) {
      address = done.angle.trim();
      // An obsolete source route ("@relay1,@relay2:user@host") names relays, not the mailbox.
      const route = /^@[^:]*:(.+)$/.exec(address);
      if (route !== null) address = (route[1] ?? '').trim();
      name = done.phrase;
    } else {
      address = done.bare;
      name = done.comments[done.comments.length - 1] ?? '';
      if (!address.includes('@')) return;
    }
    if (address === '' || address.length > MAX_ADDRESS) return;
    name = decodeWords(name.replace(/\s+/g, ' ').trim()).replace(/\p{Cc}/gu, ' ').trim().slice(0, MAX_NAME);
    out.push(name === '' ? { address } : { name, address });
  };

  let i = 0;
  while (i < s.length) {
    const ch = s.charAt(i);
    if (ch === '"') {
      // A quoted string: commas, colons and brackets inside it are just text.
      let text = '';
      let j = i + 1;
      while (j < s.length && s.charAt(j) !== '"') {
        if (s.charAt(j) === '\\' && j + 1 < s.length) j += 1;
        text += s.charAt(j);
        j += 1;
      }
      // A quote that never closes swallows the rest of the header; whatever looks like an address in there is a guess, and guesses are not returned.
      if (j >= s.length) entry.broken = true;
      const verbatim = s.slice(i, Math.min(j + 1, s.length));
      if (entry.angle !== undefined && !entry.angleClosed) entry.angle += verbatim;
      else {
        entry.phrase += text;
        entry.bare += verbatim;
      }
      i = j + 1;
    } else if (ch === '(') {
      let depth = 1;
      let text = '';
      let j = i + 1;
      while (j < s.length && depth > 0) {
        const c = s.charAt(j);
        if (c === '\\' && j + 1 < s.length) {
          text += s.charAt(j + 1);
          j += 2;
          continue;
        }
        if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
        if (depth > 0) text += c;
        j += 1;
      }
      entry.comments.push(text.trim());
      i = j;
    } else if (ch === '<' && entry.angle === undefined) {
      entry.angle = '';
      i += 1;
    } else if (ch === '>' && entry.angle !== undefined && !entry.angleClosed) {
      entry.angleClosed = true;
      i += 1;
    } else if (entry.angle !== undefined && !entry.angleClosed) {
      if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') entry.angle += ch;
      i += 1;
    } else if (ch === '[') {
      // A domain literal such as [IPv6:2001:db8::1]: its colons do not start a group.
      const end = s.indexOf(']', i);
      const text = s.slice(i, end === -1 ? s.length : end + 1);
      entry.phrase += text;
      entry.bare += text;
      i += text.length;
    } else if (ch === ',') {
      finish();
      i += 1;
    } else if (ch === ';') {
      finish();
      i += 1;
    } else if (ch === ':') {
      // "Group name:" introduces a list; the name itself is nobody's address.
      entry = emptyEntry();
      i += 1;
    } else {
      if (entry.angleClosed !== true) {
        entry.phrase += ch;
        // White space between the pieces of a bare address is folding, not part of it; inside quotes it was kept above.
        if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') entry.bare += ch;
      }
      i += 1;
    }
  }
  finish();
  return out;
}

/** The first address of a header, for From, Sender and Reply-To. */
export function parseFirstAddress(raw: string | undefined): MailAddress | undefined {
  return parseAddressList(raw)[0];
}
