/**
 * Characters that cannot be shown as what they are, by what Unicode says they are and not by a list of known
 * tricks: every control character (Cc; a line break and a tab are let through where a text is shown as a
 * block), every format character (Cf: the marks that turn the reading direction round, the joiners and other
 * characters with no width, the soft hyphen, the Arabic letter mark, the Mongolian vowel separator, the tag
 * characters), the line and paragraph separators (Zl, Zp), private-use characters and lone surrogates, every
 * space that is not the plain one (Zs), and the letters that are drawn as nothing: the Hangul fillers and the
 * Braille blank. For use inside the brackets of a regular expression with the `u` flag.
 */
export const HIDDEN = '\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Co}\\p{Cs}\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000\\u115f\\u1160\\u3164\\uffa0\\u2800';

/** The kinds of line break there are, and the spaces that are not the plain one: for a longer text, where each has a plain form. */
const BREAKS = /\r\n?|[\v\f\u0085\u2028\u2029]/gu;
const SPACES = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/gu;
const HIDDEN_IN_TEXT = new RegExp(`(?![\\n\\t])[${HIDDEN}]`, 'gu');

/**
 * A longer text without the characters that cannot be shown as what they are (`HIDDEN`): every line break and
 * every space in its plain form, and the rest taken out. For a text that is only read and that nobody says yes
 * to; what a yes is aimed at goes through `exact` and `inline` (main/approvals/requestWords.ts), which mark
 * what they could not show.
 */
export function withoutHidden(text: string): string {
  return text.replace(BREAKS, '\n').replace(SPACES, ' ').replace(HIDDEN_IN_TEXT, '');
}
