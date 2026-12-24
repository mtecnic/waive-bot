/**
 * Characters that cannot be shown as what they are, by what Unicode says they are and not by a list of known
 * tricks: every control character (Cc; a line break and a tab are let through where a text is shown as a
 * block), every format character (Cf: the marks that turn the reading direction round, the joiners and other
 * characters with no width, the soft hyphen, the Arabic letter mark, the Mongolian vowel separator, the tag
 * characters), everything else a program is told to draw as nothing (Default_Ignorable_Code_Point: the variation
 * selectors, the combining grapheme joiner, the Hangul fillers), the line and paragraph separators (Zl, Zp),
 * private-use characters and lone surrogates, every space that is not the plain one (Zs), and the Braille blank.
 * For use inside the brackets of a regular expression with the `u` flag.
 *
 * Any of them means that a value was not shown exactly. For words that are only read there is one exception,
 * `UNLESS_EMOJI`.
 */
export const HIDDEN = '\\p{Cc}\\p{Cf}\\p{Default_Ignorable_Code_Point}\\p{Zl}\\p{Zp}\\p{Co}\\p{Cs}\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000\\u2800';

/**
 * Stands before the brackets with `HIDDEN` where a text is only read: the one character that asks for the coloured
 * form of the emoji right before it is part of ordinary writing (a heart, a sun, a warning sign, a number on a key).
 * One, and only there.
 */
export const UNLESS_EMOJI = '(?!(?<=\\p{Extended_Pictographic})\\ufe0f|(?<=[0-9#*])\\ufe0f\\u20e3)';

/** The kinds of line break there are, and the spaces that are not the plain one: for a longer text, where each has a plain form. */
const BREAKS = /\r\n?|[\v\f\u0085\u2028\u2029]/gu;
const SPACES = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/gu;
const HIDDEN_IN_TEXT = new RegExp(`(?![\\n\\t])${UNLESS_EMOJI}[${HIDDEN}]`, 'gu');

/**
 * A longer text without the characters that cannot be shown as what they are (`HIDDEN`): every line break and
 * every space in its plain form, and the rest taken out. For a text that is only read and that nobody says yes
 * to; what a yes is aimed at goes through `exact` and `inline` (main/approvals/requestWords.ts), which mark
 * what they could not show.
 */
export function withoutHidden(text: string): string {
  return text.replace(BREAKS, '\n').replace(SPACES, ' ').replace(HIDDEN_IN_TEXT, '');
}

/**
 * Where a text may be cut that should end at `end`: there, or one before it when that would leave half a character
 * (an emoji is two units long, and half of one is no text any more: a service refuses the whole message).
 */
export function wholeEnd(text: string, end: number): number {
  return end > 0 && end < text.length && /^[\ud800-\udbff][\udc00-\udfff]$/.test(text.slice(end - 1, end + 1)) ? end - 1 : end;
}

/** The first `max` units of a text, or one less (`wholeEnd`). */
export const clip = (text: string, max: number): string => text.slice(0, wholeEnd(text, max));
