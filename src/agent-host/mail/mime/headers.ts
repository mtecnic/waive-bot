/**
 * The header-level pieces of a mail message: finding the header block,
 * unfolding it, decoding the encodings a header may carry (RFC 2047 encoded
 * words, RFC 2231 parameters) and turning bytes in a named character set
 * into text.
 *
 * All of it reads text written by a stranger. Every loop is linear in the
 * input and every list is capped; nothing here can throw on bad input.
 */

export interface RawHeader {
  name: string;
  /** Unfolded, not yet decoded. */
  value: string;
}

export const HEADER_LIMITS = {
  /** Header bytes read per message or part; the rest of an over-long block is ignored. */
  blockBytes: 1024 * 1024,
  count: 2000,
  valueChars: 256 * 1024,
  params: 100,
} as const;

/** Bytes to text. An unknown or wrong label falls back to UTF-8 when the bytes are valid UTF-8, else to Latin-1, which can represent any byte. */
export function decodeCharset(bytes: Uint8Array, charset: string | undefined): string {
  const label = (charset ?? '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/\*.*$/, '')
    .toLowerCase();
  const strictUtf8 = (): string | null => {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
  };
  const latin1 = (): string => new TextDecoder('windows-1252').decode(bytes);
  if (label === '' || label === 'utf-8' || label === 'utf8' || label === 'us-ascii' || label === 'ascii') return strictUtf8() ?? latin1();
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return strictUtf8() ?? latin1();
  }
}

/** Splits a message or a body part at its first empty line. */
export function splitEntity(buf: Buffer): { head: Buffer; body: Buffer } {
  if (buf.length === 0) return { head: buf, body: buf };
  // A part that starts with an empty line has no headers at all.
  if (buf[0] === 0x0a) return { head: buf.subarray(0, 0), body: buf.subarray(1) };
  if (buf[0] === 0x0d && buf[1] === 0x0a) return { head: buf.subarray(0, 0), body: buf.subarray(2) };
  let pos = 0;
  for (;;) {
    const lf = buf.indexOf(0x0a, pos);
    if (lf === -1) return { head: buf, body: buf.subarray(buf.length) };
    if (buf[lf + 1] === 0x0a) return { head: buf.subarray(0, lf + 1), body: buf.subarray(lf + 2) };
    if (buf[lf + 1] === 0x0d && buf[lf + 2] === 0x0a) return { head: buf.subarray(0, lf + 1), body: buf.subarray(lf + 3) };
    pos = lf + 1;
  }
}

export function parseHeaderBlock(head: Buffer): RawHeader[] {
  const text = decodeCharset(head.length > HEADER_LIMITS.blockBytes ? head.subarray(0, HEADER_LIMITS.blockBytes) : head, undefined);
  const headers: RawHeader[] = [];
  let current: RawHeader | undefined;
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    let line = text.slice(start, end);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    start = end + 1;
    const lead = line.charAt(0);
    if (lead === ' ' || lead === '\t') {
      // A folded line: the line break goes, the white space stays.
      if (current !== undefined && current.value.length < HEADER_LIMITS.valueChars) current.value += line.slice(0, HEADER_LIMITS.valueChars - current.value.length);
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) {
      current = undefined;
      continue;
    }
    const name = line.slice(0, colon).trim();
    if (name === '' || /[\s\p{Cc}]/u.test(name)) {
      current = undefined;
      continue;
    }
    if (headers.length >= HEADER_LIMITS.count) break;
    current = { name, value: line.slice(colon + 1, colon + 1 + HEADER_LIMITS.valueChars).replace(/^[ \t]+/, '') };
    headers.push(current);
  }
  return headers;
}

function decodeQ(text: string): Buffer {
  const out = Buffer.alloc(text.length);
  let n = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === '_') {
      out[n] = 0x20;
    } else if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))) {
      out[n] = parseInt(text.slice(i + 1, i + 3), 16);
      i += 2;
    } else {
      out[n] = text.charCodeAt(i) & 0xff;
    }
    n += 1;
  }
  return out.subarray(0, n);
}

const ENCODED_WORD = /=\?([^?\s]{1,60})\?([bBqQ])\?([^?\s]*)\?=/g;

/**
 * Decodes RFC 2047 encoded words ("=?utf-8?B?...?="). White space between
 * two encoded words is dropped, and neighbours in the same character set are
 * joined as bytes first, because mailers do split a multi-byte character
 * across two words.
 */
export function decodeWords(value: string): string {
  if (!value.includes('=?')) return value;
  let out = '';
  let last = 0;
  let pending: { charset: string; chunks: Buffer[] } | undefined;
  const flush = (): void => {
    if (pending === undefined) return;
    out += decodeCharset(Buffer.concat(pending.chunks), pending.charset);
    pending = undefined;
  };
  for (const match of value.matchAll(ENCODED_WORD)) {
    const at = match.index;
    const gap = value.slice(last, at);
    const charset = (match[1] ?? '').toLowerCase();
    const bytes = (match[2] ?? '').toLowerCase() === 'b' ? Buffer.from(match[3] ?? '', 'base64') : decodeQ(match[3] ?? '');
    const adjacent = pending !== undefined && /^[ \t\r\n]*$/.test(gap);
    if (!adjacent) {
      flush();
      out += gap;
    }
    if (pending !== undefined && pending.charset === charset) {
      pending.chunks.push(bytes);
    } else {
      flush();
      pending = { charset, chunks: [bytes] };
    }
    last = at + match[0].length;
  }
  flush();
  return out + value.slice(last);
}

export interface ParamHeader {
  /** The value before the first semicolon, lower case: "text/plain", "attachment". */
  value: string;
  /** Parameter names are lower case. */
  params: Map<string, string>;
}

function percentDecode(text: string): Buffer {
  const out = Buffer.alloc(Buffer.byteLength(text, 'utf8'));
  let n = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charAt(i) === '%' && /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))) {
      out[n] = parseInt(text.slice(i + 1, i + 3), 16);
      n += 1;
      i += 2;
    } else {
      n += out.write(text.charAt(i), n, 'utf8');
    }
  }
  return out.subarray(0, n);
}

/**
 * Parses a header of the form `value; name=value; name="quoted value"`,
 * including RFC 2231 parameters: `name*=utf-8''%E2%82%AC` and values
 * continued over `name*0*=`, `name*1*=`, ... A plain value holding encoded
 * words (not allowed, but very common for file names) is decoded too.
 */
export function parseParamHeader(raw: string | undefined): ParamHeader {
  const params = new Map<string, string>();
  if (raw === undefined) return { value: '', params };
  const s = raw;
  let i = 0;
  let value = '';
  while (i < s.length && s.charAt(i) !== ';') {
    value += s.charAt(i);
    i += 1;
  }
  value = value.replace(/\([^)]*\)/g, '').trim().toLowerCase();

  interface Section {
    n: number;
    encoded: boolean;
    text: string;
  }
  const plain = new Map<string, string>();
  const extended = new Map<string, Section[]>();
  let seen = 0;
  while (i < s.length && seen < HEADER_LIMITS.params) {
    while (i < s.length && /[;\s]/.test(s.charAt(i))) i += 1;
    let name = '';
    while (i < s.length && s.charAt(i) !== '=' && s.charAt(i) !== ';') {
      name += s.charAt(i);
      i += 1;
    }
    name = name.trim().toLowerCase();
    if (i >= s.length || s.charAt(i) === ';') continue;
    i += 1;
    while (i < s.length && (s.charAt(i) === ' ' || s.charAt(i) === '\t')) i += 1;
    let text = '';
    if (s.charAt(i) === '"') {
      i += 1;
      while (i < s.length && s.charAt(i) !== '"') {
        if (s.charAt(i) === '\\' && i + 1 < s.length) i += 1;
        text += s.charAt(i);
        i += 1;
      }
      i += 1;
    } else {
      while (i < s.length && s.charAt(i) !== ';') {
        text += s.charAt(i);
        i += 1;
      }
      text = text.trim();
    }
    if (name === '') continue;
    seen += 1;
    const star = /^([^*]+)(?:\*(\d{1,3}))?(\*)?$/.exec(name);
    if (star === null || (star[2] === undefined && star[3] === undefined)) {
      if (!plain.has(name)) plain.set(name, text);
      continue;
    }
    const base = star[1] ?? name;
    const list = extended.get(base) ?? [];
    list.push({ n: star[2] === undefined ? 0 : Number(star[2]), encoded: star[3] !== undefined, text });
    extended.set(base, list);
  }
  for (const [name, text] of plain) params.set(name, decodeWords(text));
  for (const [name, sections] of extended) {
    sections.sort((a, b) => a.n - b.n);
    let charset: string | undefined;
    const chunks: Buffer[] = [];
    // Neighbouring encoded sections are joined before decoding: senders do cut a "%E2" escape in two.
    let encodedRun = '';
    const flushRun = (): void => {
      if (encodedRun !== '') chunks.push(percentDecode(encodedRun));
      encodedRun = '';
    };
    sections.forEach((section, index) => {
      let text = section.text;
      if (section.encoded) {
        if (index === 0) {
          const m = /^([^']*)'[^']*'(.*)$/s.exec(text);
          if (m !== null) {
            charset = m[1];
            text = m[2] ?? '';
          }
        }
        encodedRun += text;
      } else {
        flushRun();
        chunks.push(Buffer.from(text, 'utf8'));
      }
    });
    flushRun();
    // The extended form is the one a careful sender means; it wins over a plain fallback of the same name.
    params.set(name, decodeCharset(Buffer.concat(chunks), charset));
  }
  return { value, params };
}

const ZONES: Readonly<Record<string, number>> = { UT: 0, UTC: 0, GMT: 0, Z: 0, EST: -300, EDT: -240, CST: -360, CDT: -300, MST: -420, MDT: -360, PST: -480, PDT: -420 };
const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** An RFC 5322 date as ISO 8601, or '' when it cannot be read. */
export function parseMailDate(raw: string | undefined): string {
  if (raw === undefined) return '';
  const m = /(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{2,4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([+-]\d{4}|[A-Za-z]{1,5})?/.exec(raw.slice(0, 200).replace(/\([^)]*\)/g, ' '));
  if (m === null) return '';
  const month = MONTH_NAMES.indexOf((m[2] ?? '').toLowerCase());
  if (month === -1) return '';
  let year = Number(m[3]);
  if ((m[3] ?? '').length <= 2) year += year < 50 ? 2000 : 1900;
  const zone = m[7] ?? '';
  let offset: number;
  if (/^[+-]\d{4}$/.test(zone)) offset = (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3, 5))) * (zone.startsWith('-') ? -1 : 1);
  else offset = ZONES[zone.toUpperCase()] ?? 0;
  const ms = Date.UTC(year, month, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6] ?? '0')) - offset * 60_000;
  if (Number.isNaN(ms) || Math.abs(ms) > 8.64e15) return '';
  return new Date(ms).toISOString();
}
