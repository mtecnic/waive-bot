/**
 * The readable text of an HTML page, without a browser and without a DOM
 * library. Nothing the page refers to is loaded and nothing in it runs: the
 * markup is read as characters, once, from the start to the end.
 *
 * The main part of the page is preferred (`<main>`, else `<article>`), so a
 * page's menus, cookie notices and footers do not use up the room the article
 * needs. Scripts and styles are dropped whole.
 */

/** Elements whose content is never text for a reader. */
const DROPPED = new Set(['script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object', 'embed', 'head', 'select', 'textarea', 'datalist']);
/** Page furniture, dropped when the whole body is used because no main part was found. */
const FURNITURE = new Set(['nav', 'footer', 'aside', 'form', 'dialog', 'menu']);
/** Elements that start on a new line. */
const BLOCKS = new Set([
  'address', 'article', 'blockquote', 'dd', 'details', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'header', 'hr', 'main', 'nav', 'ol', 'pre',
  'section', 'summary', 'table', 'tbody', 'thead', 'tfoot', 'tr', 'ul', 'body', 'html', 'aside', 'form',
]);
const PARAGRAPHS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', copy: '©', reg: '®', trade: '™',
  laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', euro: '€', pound: '£', yen: '¥', cent: '¢', deg: '°', middot: '·',
  bull: '•', times: '×', divide: '÷', sect: '§', para: '¶', frac12: '½', shy: '', zwnj: '', zwj: '', ensp: ' ', emsp: ' ', thinsp: ' ',
};

/** Named and numbered character references turned into the characters they stand for. Unknown names are left as written. */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,12});/gi, (whole, name: string) => {
    if (name.startsWith('#')) {
      const code = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '';
      // Control characters have no place in page text.
      if (code < 32 && code !== 9 && code !== 10 && code !== 13) return '';
      return String.fromCodePoint(code);
    }
    const known = ENTITIES[name] ?? ENTITIES[name.toLowerCase()];
    return known ?? whole;
  });
}

/** Upper-case ASCII letters lowered and nothing else, so every position still lines up with the original. */
function lowerAscii(text: string): string {
  return text.replace(/[A-Z]+/g, (run) => run.toLowerCase());
}

const isNameChar = (code: number): boolean => (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 45 || code === 58;

/** The end of the tag that starts at `from` (the index after its `>`), honouring quoted attribute values. */
function tagEnd(html: string, from: number): number {
  let quote = 0;
  for (let i = from; i < html.length; i += 1) {
    const code = html.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) quote = 0;
    } else if (code === 34 || code === 39) quote = code;
    else if (code === 62) return i + 1;
  }
  return html.length;
}

/** Where an element named `name` starts at or after `from`, or -1. `<mainframe>` is not `<main>`. */
function findOpen(lower: string, name: string, from: number): number {
  const needle = `<${name}`;
  for (let at = lower.indexOf(needle, from); at !== -1; at = lower.indexOf(needle, at + 1)) {
    const next = lower.charCodeAt(at + needle.length);
    if (Number.isNaN(next) || next === 62 || next === 47 || next <= 32) return at;
  }
  return -1;
}

/** The inside of the first `name` element, matching its own closing tag across nested ones of the same name. */
function innerOf(html: string, lower: string, name: string): string | null {
  const open = findOpen(lower, name, 0);
  if (open === -1) return null;
  const start = tagEnd(html, open);
  const close = `</${name}`;
  // Both searches only ever move forward, so a page with thousands of unclosed tags is still read once.
  let depth = 1;
  let nextClose = lower.indexOf(close, start);
  let nextOpen = findOpen(lower, name, start);
  while (nextClose !== -1) {
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth += 1;
      nextOpen = findOpen(lower, name, nextOpen + 1);
      continue;
    }
    depth -= 1;
    if (depth === 0) return html.slice(start, nextClose);
    nextClose = lower.indexOf(close, nextClose + close.length);
  }
  return html.slice(start);
}

/** Markup to text in one pass. Stops once `budget` characters of text have been gathered. */
function toText(html: string, dropFurniture: boolean, budget: number): string {
  const lower = lowerAscii(html);
  const out: string[] = [];
  let gathered = 0;
  const push = (piece: string): void => {
    out.push(piece);
    gathered += piece.length;
  };
  let i = 0;
  while (i < html.length && gathered < budget) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      push(html.slice(i));
      break;
    }
    if (lt > i) push(html.slice(i, lt));
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    let at = lt + 1;
    const closing = lower.charCodeAt(at) === 47;
    if (closing) at += 1;
    const nameStart = at;
    while (at < lower.length && isNameChar(lower.charCodeAt(at))) at += 1;
    const name = lower.slice(nameStart, at);
    const first = lower.charCodeAt(nameStart);
    if (name === '' || !(first >= 97 && first <= 122)) {
      if (lower.charCodeAt(lt + 1) === 33 || lower.charCodeAt(lt + 1) === 63) {
        // A doctype or processing instruction.
        i = tagEnd(html, lt);
        continue;
      }
      // A "<" that starts no tag is text ("a < b").
      push('<');
      i = lt + 1;
      continue;
    }
    const end = tagEnd(html, lt);
    if (!closing && (DROPPED.has(name) || (dropFurniture && FURNITURE.has(name)))) {
      // Skipped whole, to its closing tag. With no closing tag the rest of the page is inside it.
      const close = lower.indexOf(`</${name}`, end);
      i = close === -1 ? html.length : tagEnd(html, close);
      push('\n');
      continue;
    }
    if (name === 'br') push('\n');
    else if (name === 'li') push(closing ? '' : '\n- ');
    else if (name === 'td' || name === 'th') push(closing ? ' \t' : '');
    else if (PARAGRAPHS.has(name)) push('\n\n');
    else if (BLOCKS.has(name)) push('\n');
    i = end;
  }
  return tidy(decodeEntities(out.join('')));
}

function tidy(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v\u00a0\u200b]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** A main part shorter than this is taken to be a stub, and the whole body is used instead. */
const MIN_MAIN_CHARS = 200;

/** The readable text of an HTML page (scripts, styles and markup removed), cut to `capChars`. No remote content is loaded. */
export function extractText(html: string, capChars: number): { title?: string; text: string; truncated: boolean } {
  const lower = lowerAscii(html);
  let title: string | undefined;
  const titleOpen = findOpen(lower, 'title', 0);
  if (titleOpen !== -1) {
    const start = tagEnd(html, titleOpen);
    const close = lower.indexOf('</title', start);
    const raw = tidy(decodeEntities(html.slice(start, close === -1 ? Math.min(html.length, start + 300) : close))).replace(/\n+/g, ' ');
    if (raw !== '') title = raw.slice(0, 300);
  }

  // Enough to fill the cap after whitespace is squeezed, and no more: a huge page is not read to its end.
  const budget = capChars * 4 + 2000;
  let text = '';
  const main = innerOf(html, lower, 'main') ?? innerOf(html, lower, 'article');
  if (main !== null) text = toText(main, false, budget);
  if (text.length < MIN_MAIN_CHARS) {
    const body = innerOf(html, lower, 'body') ?? html;
    const whole = toText(body, true, budget);
    if (whole.length > text.length) text = whole;
  }

  let truncated = false;
  if (text.length > capChars) {
    let cut = capChars;
    // Never half of a two-unit character.
    const last = text.charCodeAt(cut - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
    text = text.slice(0, cut).trimEnd();
    truncated = true;
  }
  return { ...(title !== undefined ? { title } : {}), text, truncated };
}
