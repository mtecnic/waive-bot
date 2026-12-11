/**
 * The parts of a text file that are not its words: a byte-order mark and the
 * line-ending style. Windows files are usually CRLF and often start with a
 * BOM; a tool that drops either rewrites every line as far as other programs
 * (and version control) can tell. Both are captured before a file is changed
 * and put back after.
 */
export interface TextForm {
  bom: boolean;
  eol: '\n' | '\r\n';
}

export const BOM = '﻿';

/** The line ending most lines use. A file with no line break at all counts as LF. */
export function dominantEol(text: string): '\n' | '\r\n' {
  let crlf = 0;
  let lf = 0;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) {
    if (at > 0 && text.charCodeAt(at - 1) === 13) crlf += 1;
    else lf += 1;
  }
  return crlf > lf ? '\r\n' : '\n';
}

export function captureForm(text: string): TextForm {
  return { bom: text.startsWith(BOM), eol: dominantEol(text) };
}

export function stripBom(text: string): string {
  return text.startsWith(BOM) ? text.slice(1) : text;
}

/** `text` with every line break written the given way. */
export function withEol(text: string, eol: '\n' | '\r\n'): string {
  const unix = text.includes('\r') ? text.replace(/\r\n/g, '\n') : text;
  return eol === '\n' ? unix : unix.replace(/\n/g, '\r\n');
}

/** New content for a file that had `form`: same line endings, same byte-order mark. */
export function applyForm(text: string, form: TextForm): string {
  const body = withEol(stripBom(text), form.eol);
  return form.bom ? BOM + body : body;
}
