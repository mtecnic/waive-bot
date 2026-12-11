/** Decoding of files that are text. Shared by the type check and the text readers. */

export type TextEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'windows-1252' | 'windows-1250' | 'windows-1251' | 'koi8-r';

export interface DetectedEncoding {
  encoding: TextEncoding;
  /**
   * True when the file says what it is (a byte-order mark) or cannot be
   * anything else (valid UTF-8). False when the encoding was worked out from
   * what the bytes look like: the reader is then told which one was assumed.
   */
  certain: boolean;
}

export interface DecodedText {
  text: string;
  encoding: TextEncoding;
}

const CHECK_BYTES = 64 * 1024;

/** What an encoding is called when the owner is told about it. */
export const ENCODING_NAMES: Readonly<Record<TextEncoding, string>> = {
  'utf-8': 'UTF-8',
  'utf-16le': 'UTF-16',
  'utf-16be': 'UTF-16',
  'windows-1252': 'Windows-1252 (Western European)',
  'windows-1250': 'Windows-1250 (Central European)',
  'windows-1251': 'Windows-1251 (Cyrillic)',
  'koi8-r': 'KOI8-R (Cyrillic)',
};

/** UTF-16 without a byte-order mark: text in a Western alphabet has a zero in every other byte. */
function utf16WithoutMark(head: Uint8Array): 'utf-16le' | 'utf-16be' | null {
  const pairs = Math.floor(head.length / 2);
  if (pairs < 2) return null;
  let evenZeros = 0;
  let oddZeros = 0;
  for (let i = 0; i < pairs; i += 1) {
    if (head[i * 2] === 0) evenZeros += 1;
    if (head[i * 2 + 1] === 0) oddZeros += 1;
  }
  // "Almost none" on one side, "many" on the other. A file of zeros, or one with zeros on both sides, is not text.
  if (oddZeros >= pairs * 0.4 && evenZeros <= pairs * 0.02) return 'utf-16le';
  if (evenZeros >= pairs * 0.4 && oddZeros <= pairs * 0.02) return 'utf-16be';
  return null;
}

const isAsciiLetter = (byte: number | undefined): boolean => byte !== undefined && ((byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a));

/**
 * Bytes that are a letter of Polish, Czech, Slovak or Hungarian in
 * Windows-1250 and a sign that does not stand inside a word in Windows-1252
 * (a superscript, a fraction, an inverted question mark, or nothing at all).
 * The letters that are the same byte in both tables (š, ž) say nothing and are not here.
 */
const CENTRAL_EUROPEAN_MARKS: ReadonlySet<number> = new Set([0x8c, 0x8d, 0x8f, 0x9c, 0x9d, 0x9f, 0xa5, 0xaf, 0xb3, 0xb9, 0xbc, 0xbe, 0xbf]);

/**
 * Which single-byte encoding a file that is not UTF-8 is most likely in.
 * This is a guess from what the bytes look like, and it is cheap on purpose:
 *
 * - Cyrillic text is made of words in which every letter is above 127, so
 *   those bytes come in runs; Western and Central European text has single
 *   accented letters between plain ones. Among the Cyrillic encodings,
 *   Windows-1251 keeps its small letters in the top 32 values and KOI8-R its
 *   capitals, and ordinary text is mostly small letters.
 * - Central European text is told from Western by letters that would be a
 *   sign in the middle of a word in the Western table.
 * - Everything else is read as Windows-1252, the code page of Windows in
 *   Western Europe and the Americas, which also covers ISO-8859-1.
 *
 * Greek, Turkish, Baltic, Hebrew, Arabic and the East Asian code pages are
 * not told apart; a file in one of them is read as Windows-1252 and looks
 * wrong, and the note about the assumed encoding says what to do.
 */
export function guessSingleByte(head: Uint8Array): TextEncoding {
  let high = 0;
  let inRuns = 0;
  let top = 0;
  let upper = 0;
  let marks = 0;
  for (let i = 0; i < head.length; i += 1) {
    const byte = head[i] ?? 0;
    if (byte < 0x80) continue;
    high += 1;
    const before = head[i - 1] ?? 0;
    const after = head[i + 1] ?? 0;
    if (before >= 0xc0 || after >= 0xc0) inRuns += 1;
    if (byte >= 0xe0) top += 1;
    else if (byte >= 0xc0) upper += 1;
    // Inside a word only: a letter on both sides. An inverted question mark opens a word and a superscript closes one.
    if (CENTRAL_EUROPEAN_MARKS.has(byte) && (isAsciiLetter(before) || before >= 0x80) && (isAsciiLetter(after) || after >= 0x80)) marks += 1;
  }
  if (high === 0) return 'windows-1252';
  const letters = top + upper;
  if (high >= 8 && inRuns / high >= 0.7 && letters / high >= 0.85) return top >= upper ? 'windows-1251' : 'koi8-r';
  if (marks >= 2 && marks / high >= 0.08) return 'windows-1250';
  return 'windows-1252';
}

/**
 * Decides whether the bytes are text and in which encoding, or returns null.
 * Text here means: a byte-order mark, or UTF-16 that shows by its zeros, or
 * valid UTF-8, or a single-byte encoding with no NUL and almost no control
 * characters.
 */
export function detectEncoding(bytes: Uint8Array): DetectedEncoding | null {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { encoding: 'utf-8', certain: true };
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return { encoding: 'utf-16le', certain: true };
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return { encoding: 'utf-16be', certain: true };
  const head = bytes.subarray(0, CHECK_BYTES);
  let control = 0;
  let zeros = 0;
  for (const byte of head) {
    if (byte === 0) zeros += 1;
    else if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c && byte !== 0x1b) control += 1;
  }
  if (head.length > 0 && control / head.length > 0.02) return null;
  if (zeros > 0) {
    const wide = utf16WithoutMark(head);
    return wide === null ? null : { encoding: wide, certain: false };
  }
  try {
    // The whole file, not only its start: a long file of plain letters with one accented name near the end
    // is exactly the export that used to come out with broken characters.
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { encoding: 'utf-8', certain: true };
  } catch {
    return { encoding: guessSingleByte(firstHighBytes(bytes)), certain: false };
  }
}

/** The part of the file the guess looks at: 64 KB from a little before the first byte above 127. */
function firstHighBytes(bytes: Uint8Array): Uint8Array {
  let first = 0;
  while (first < bytes.length && (bytes[first] ?? 0) < 0x80) first += 1;
  const from = Math.max(0, first - 16);
  return bytes.subarray(from, from + CHECK_BYTES);
}

export function detectTextEncoding(bytes: Uint8Array): TextEncoding | null {
  return detectEncoding(bytes)?.encoding ?? null;
}

export function decodeText(bytes: Uint8Array, encoding: TextEncoding): string {
  const text = new TextDecoder(encoding).decode(bytes);
  // The decoder drops a byte-order mark; line endings are made uniform and stray control characters removed.
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000e-\u001a\u001c-\u001f]/g, '');
}

/** What the reader is told when the encoding of a file was assumed, not stated. */
export function assumedEncodingNote(encoding: TextEncoding): string {
  return `This file does not say which character set it uses and is not UTF-8. It was read as ${ENCODING_NAMES[encoding]}. If names or letters look wrong, save the file as UTF-8 and try again.`;
}
