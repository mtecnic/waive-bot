import { AUDIT_REDACTED } from '../audit/auditLog';

/**
 * Looks for the vault's secrets in a text that is about to leave this computer, and puts a mark in their place.
 *
 * The bot that wrote the text may have been told to disguise a secret: with characters that have no width, with
 * bold marks or backticks in the middle of it, with letters that only look bold, with a line break. So neither
 * the text nor the secret is compared as it is written. Of most secrets only the letters and digits are compared,
 * in their plain form, so no sign or blank that stands between them helps. Of a short one, or a shorter one of
 * nothing but letters or nothing but digits, the marks that are formatting or are not seen are left out
 * (`PASSED_OVER`) and the rest counts: its few letters alone would turn up in ordinary words. What was found is
 * taken out of the text from its first character to its last.
 *
 * What this does not find: a secret with other letters or digits between its parts (two points of a numbered list,
 * a link), one written in another way altogether (backwards, letter by letter in words, encoded), and one the
 * vault has not handled since the app started (`Vault.releasedValues`).
 */

/** An address in a text that is looked at here stands between these two. Private-use characters, which `withoutHidden` has taken out of the text itself. */
export const ADDRESS_START = '\ue000';
export const ADDRESS_END = '\ue001';

/** Shorter values would turn ordinary words into the mark. The same limit as the activity log's. */
const MIN_CHARS = 6;
/** From this many letters and digits on a secret is long. A shorter one is not looked for across a blank either: "the rest" is not the password "therest". */
const LONG_CHARS = 12;
/** One that has both letters and digits counts as long from here on: words and numbers in a sentence seldom make one up by chance. */
const LONG_MIXED_CHARS = 8;
/** `letters` are the letters and digits of a secret, as `plainOf` writes them. */
const isLong = (letters: string): boolean => letters.length >= LONG_CHARS || (letters.length >= LONG_MIXED_CHARS && /\p{L}/u.test(letters) && /\p{N}/u.test(letters));
/** The Hangul fillers are letters to Unicode and nothing to the eye. */
const NOT_LETTERS = /[^\p{L}\p{N}]|\p{Default_Ignorable_Code_Point}/u;
/** Control, format and private-use characters, accents, blanks, letters drawn as nothing, and what Discord reads as formatting or `escaped` and the quote add. */
const PASSED_OVER = /[\s\p{C}\p{M}\p{Z}\p{Default_Ignorable_Code_Point}\u2800\\*_~|`>#[\]()<]/u;
const ADDRESSES = new RegExp(`${ADDRESS_START}([^${ADDRESS_END}]*)${ADDRESS_END}`, 'gu');

interface Plain {
  text: string;
  /** For each character of `text`, where the character it was made from begins and ends in the original. */
  from: number[];
  to: number[];
}

/** A text as it is compared: small letters in their plain form, plain dashes, and nothing of what `leftOut` names. */
function plainOf(original: string, leftOut: RegExp): Plain {
  const plain: Plain = { text: '', from: [], to: [] };
  let index = 0;
  for (const written of original) {
    const end = index + written.length;
    // A letter in a "bold" or full-width form of its own, or with an accent, becomes the letter.
    for (const char of (written < '\x80' ? written : written.normalize('NFKD')).toLowerCase()) {
      if (leftOut.test(char)) continue;
      const shown = char > '\x7f' && /\p{Pd}/u.test(char) ? '-' : char;
      plain.text += shown;
      for (let unit = 0; unit < shown.length; unit += 1) {
        plain.from.push(index);
        plain.to.push(end);
      }
    }
    index = end;
  }
  return plain;
}

/** So often are the %-signs of an address read: somebody may have written those of the first time in the same way again. */
const DECODED_TIMES = 4;

/** An address with its %-signs read, as somebody who wants what is in it would, once and again. What cannot be read is passed over, and spoils nothing else. */
function decoded(address: string): string[] {
  const read: string[] = [];
  for (let last = address; read.length < DECODED_TIMES; ) {
    const next = last.replace(/(?:%[0-9a-f]{2})+/gi, (signs) => Buffer.from(signs.replace(/%/g, ''), 'hex').toString('utf8').replace(/\ufffd/g, ''));
    if (next === last) break;
    read.push(next);
    last = next;
  }
  return read;
}

/**
 * `text` with a mark in place of every secret. An address that holds one is replaced whole, because the rest of
 * it is no address any more. `cut`: the text ends where it was cut off, so the first part of a secret at its very
 * end counts as well.
 */
export function withoutSecrets(text: string, secrets: readonly string[], cut = false): string {
  const values = secrets.filter((secret) => secret.length >= MIN_CHARS);
  if (values.length === 0 || text === '') return text;
  const addresses = [...text.matchAll(ADDRESSES)].map((found) => ({ from: found.index, to: found.index + found[0].length, inside: [found[1] ?? '', ...decoded(found[1] ?? '')] }));
  /** The text and each address in it, as they are compared with a long secret and with a short one. */
  const compared = (leftOut: RegExp): { leftOut: RegExp; all: Plain; inside: string[][] } => ({ leftOut, all: plainOf(text, leftOut), inside: addresses.map((address) => address.inside.map((read) => plainOf(read, leftOut).text)) });
  const long = compared(NOT_LETTERS);
  const short = compared(PASSED_OVER);
  const found: { from: number; to: number }[] = [];
  for (const secret of values) {
    const letters = plainOf(secret, NOT_LETTERS).text;
    const { leftOut, all, inside } = isLong(letters) ? long : short;
    const plain = leftOut === NOT_LETTERS ? letters : plainOf(secret, leftOut).text;
    if (plain.length < MIN_CHARS) {
      // Made of little but the characters that are passed over: only as it is written.
      for (let at = text.indexOf(secret); at !== -1; at = text.indexOf(secret, at + secret.length)) found.push({ from: at, to: at + secret.length });
      continue;
    }
    const add = (at: number, length: number): void => {
      const range = { from: all.from[at] as number, to: all.to[at + length - 1] as number };
      if (isLong(plain.slice(0, length)) || /\s/.test(secret) || !/\s/.test(text.slice(range.from, range.to))) found.push(range);
    };
    for (let at = all.text.indexOf(plain); at !== -1; at = all.text.indexOf(plain, at + 1)) add(at, plain.length);
    addresses.forEach((address, index) => {
      if (inside[index]?.some((read) => read.includes(plain)) === true) found.push({ from: address.from, to: address.to });
    });
    if (cut) {
      let part = Math.min(plain.length - 1, all.text.length);
      while (part >= MIN_CHARS && !all.text.endsWith(plain.slice(0, part))) part -= 1;
      if (part >= MIN_CHARS) add(all.text.length - part, part);
    }
  }
  if (found.length === 0) return text;
  for (const range of found) {
    for (const address of addresses) {
      if (address.from >= range.to || address.to <= range.from) continue;
      range.from = Math.min(range.from, address.from);
      range.to = Math.max(range.to, address.to);
    }
  }
  let out = '';
  let done = 0;
  for (const range of found.sort((a, b) => a.from - b.from)) {
    if (range.from >= done) out += `${text.slice(done, range.from)}${AUDIT_REDACTED}`;
    done = Math.max(done, range.to);
  }
  return out + text.slice(done);
}

/**
 * Only the secrets that `withoutSecrets` looks for as they are written, for a text whose formatting has not been
 * taken off yet: taking it off would change them past knowing.
 */
export function withoutMarkedSecrets(text: string, secrets: readonly string[]): string {
  return withoutSecrets(text, secrets.filter((secret) => plainOf(secret, PASSED_OVER).text.length < MIN_CHARS));
}
