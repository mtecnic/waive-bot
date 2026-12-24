/**
 * The lines that calendar entries (iCalendar, RFC 5545) and contacts (vCard,
 * RFC 6350 and RFC 2426) are both made of: a name, parameters, a value, long
 * lines folded onto the next one.
 *
 * Each line remembers where it stood in the text it came from. A change to
 * an entry replaces the lines it is about, by position, and leaves every
 * other byte as it was: what another program keeps in an entry is not this
 * app's to lose.
 */

export interface TextLine {
  /** Upper case, without a group in front ("item1.EMAIL" is EMAIL). */
  name: string;
  params: ReadonlyMap<string, readonly string[]>;
  /** As it stands in the file: still with its backslashes. */
  value: string;
  /** Where the line begins, and where the one after it begins, in the text. */
  start: number;
  end: number;
}

/** A file with more lines than this is not an entry or a contact. */
export const MAX_LINES = 50_000;

const NAME = /^[A-Za-z0-9-]{1,100}$/;

/** RFC 6868: a caret stands for what a parameter cannot hold. */
const uncaret = (value: string): string => value.replace(/\^([n^'])/g, (_whole, what: string) => (what === 'n' ? '\n' : what === '^' ? '^' : '"'));

/** One unfolded line, or null for one that is not of this form. */
export function readLine(text: string, start = 0, end = text.length): TextLine | null {
  let at = 0;
  while (at < text.length && text[at] !== ';' && text[at] !== ':') at += 1;
  if (at >= text.length) return null;
  const full = text.slice(0, at).trim();
  const dot = full.lastIndexOf('.');
  const name = full.slice(dot + 1);
  if (!NAME.test(name)) return null;
  const params = new Map<string, string[]>();
  while (text[at] === ';') {
    at += 1;
    const begin = at;
    while (at < text.length && text[at] !== '=' && text[at] !== ';' && text[at] !== ':') at += 1;
    const key = text.slice(begin, at).trim().toUpperCase();
    const values: string[] = [];
    if (text[at] === '=') {
      do {
        at += 1;
        if (text[at] === '"') {
          const close = text.indexOf('"', at + 1);
          if (close === -1) return null;
          values.push(uncaret(text.slice(at + 1, close)));
          at = close + 1;
          // Nothing belongs between the closing quote and what comes next; if something is there it is left out.
          while (at < text.length && text[at] !== ',' && text[at] !== ';' && text[at] !== ':') at += 1;
        } else {
          const from = at;
          while (at < text.length && text[at] !== ',' && text[at] !== ';' && text[at] !== ':') at += 1;
          values.push(uncaret(text.slice(from, at)));
        }
      } while (text[at] === ',');
    } else if (key !== '') {
      // vCard 2.1 and some old programs: ";HOME" for ";TYPE=HOME".
      params.set('TYPE', [...(params.get('TYPE') ?? []), key]);
      continue;
    }
    if (NAME.test(key)) params.set(key, [...(params.get(key) ?? []), ...values]);
  }
  if (text[at] !== ':') return null;
  return { name: name.toUpperCase(), params, value: text.slice(at + 1), start, end };
}

/** Every line of a file, unfolded. Line ends may be of any kind, also mixed. Null when there are too many. */
export function readLines(text: string): TextLine[] | null {
  const out: TextLine[] = [];
  let count = 0;
  let at = 0;
  // A mark some programs put at the front of a file.
  if (text.startsWith('\ufeff')) at = 1;
  while (at < text.length) {
    const start = at;
    const parts: string[] = [];
    for (;;) {
      let end = at;
      while (end < text.length && text[end] !== '\n' && text[end] !== '\r') end += 1;
      parts.push(text.slice(at, end));
      at = text[end] === '\r' && text[end + 1] === '\n' ? end + 2 : Math.min(end + 1, text.length);
      count += 1;
      if (count > MAX_LINES) return null;
      if (text[at] !== ' ' && text[at] !== '\t') break;
      at += 1;
    }
    const line = readLine(parts.join(''), start, at);
    if (line !== null) out.push(line);
  }
  return out;
}

/** A text value as a person reads it. */
export function plainText(value: string): string {
  return value.replace(/\\([\\;,nN])/g, (_whole, what: string) => (what === 'n' || what === 'N' ? '\n' : what));
}

/** Splits at a separator that is not behind a backslash ("Miller\; Sons;Sales"). */
export function splitText(value: string, separator: ';' | ','): string[] {
  const out: string[] = [];
  let begin = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === '\\') i += 1;
    else if (value[i] === separator) {
      out.push(value.slice(begin, i));
      begin = i + 1;
    }
  }
  out.push(value.slice(begin));
  return out;
}

/** Text as it stands in a file. Control characters other than a line break have no place in one. */
export function escapeText(text: string): string {
  return (
    text
      .replace(/\r\n?/g, '\n')
      // eslint-disable-next-line no-control-regex -- exactly the characters a value may not hold
      .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ')
      .replace(/\\/g, '\\\\')
      .replace(/;/g, '\\;')
      .replace(/,/g, '\\,')
      .replace(/\n/g, '\\n')
  );
}

/** One line, folded so that no part is longer than 75 bytes and no character is cut in two, with its line end. */
export function foldLine(line: string, lineEnd = '\r\n'): string {
  const parts: string[] = [];
  let part = '';
  let size = 0;
  for (const char of line) {
    const bytes = Buffer.byteLength(char, 'utf8');
    if (size + bytes > 75) {
      parts.push(part);
      // The space that marks a continued line counts as well.
      part = ' ';
      size = 1;
    }
    part += char;
    size += bytes;
  }
  parts.push(part);
  return parts.join(lineEnd) + lineEnd;
}
