/**
 * Turns a message into what the app keeps and shows: plain text and a list
 * of links with their real destinations (E12).
 *
 * Mail is never rendered as HTML anywhere in the app. Everything that would
 * make a mail client talk to a server (images, stylesheets, fonts, frames,
 * forms, scripts) is dropped here, and nothing in this file can make a
 * request: it is string handling only, with no import that reaches a
 * network.
 */

export interface MailLink {
  /** What the message shows for the link. */
  text: string;
  /** Where it really goes. Only http, https and mailto destinations are listed. */
  href: string;
  /** True when the shown text looks like an address that is not where the link goes. */
  mismatch: boolean;
}

export interface SanitisedMail {
  /** What is stored, shown, indexed and handed to the reader. */
  text: string;
  links: MailLink[];
  /** Every piece of text the message carries, for the security filter: the plain part and the text of the HTML part. */
  filterText: string;
}

export const SANITISE_LIMITS = { textChars: 400_000, links: 200, linkTextChars: 200, hrefChars: 2000, htmlChars: 2_000_000 } as const;

/** Elements whose whole content is dropped: code, styling, embedded documents, and anything the reader could type into. */
const DROPPED = new Set(['script', 'style', 'head', 'title', 'noscript', 'template', 'svg', 'math', 'object', 'embed', 'applet', 'iframe', 'frame', 'frameset', 'form', 'select', 'textarea', 'button', 'audio', 'video', 'canvas', 'map']);
/** Elements with no content. A dropped or hidden one of these must not swallow what follows. */
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr', 'frame']);
const BLOCK = new Set(['p', 'div', 'section', 'article', 'header', 'footer', 'aside', 'main', 'nav', 'table', 'tr', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'address', 'center', 'figure', 'figcaption', 'hr', 'tbody', 'thead', 'tfoot', 'caption']);

const NAMED: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', copy: '\u00a9', reg: '\u00ae', trade: '\u2122',
  hellip: '\u2026', mdash: '\u2014', ndash: '\u2013', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', laquo: '\u00ab', raquo: '\u00bb',
  euro: '\u20ac', pound: '\u00a3', yen: '\u00a5', cent: '\u00a2', deg: '\u00b0', middot: '\u00b7', bull: '\u2022', times: '\u00d7', shy: '', zwnj: '', zwj: '',
  auml: '\u00e4', ouml: '\u00f6', uuml: '\u00fc', Auml: '\u00c4', Ouml: '\u00d6', Uuml: '\u00dc', szlig: '\u00df', eacute: '\u00e9', egrave: '\u00e8', ecirc: '\u00ea',
  agrave: '\u00e0', acirc: '\u00e2', ccedil: '\u00e7', ugrave: '\u00f9', ucirc: '\u00fb', ocirc: '\u00f4', icirc: '\u00ee', iuml: '\u00ef', euml: '\u00eb',
  aacute: '\u00e1', iacute: '\u00ed', oacute: '\u00f3', uacute: '\u00fa', ntilde: '\u00f1', Ntilde: '\u00d1', iquest: '\u00bf', iexcl: '\u00a1', Eacute: '\u00c9',
};

/** Decodes character references. An unknown name is left as written. */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,10});?/g, (whole, body: string) => {
    if (body.startsWith('#')) {
      const code = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '';
      return String.fromCodePoint(code);
    }
    const named = NAMED[body];
    return named !== undefined ? named : whole;
  });
}

/**
 * Characters that cannot be seen but change what is read: zero-width marks,
 * direction overrides and the invisible "tag" block. A message can hide an
 * instruction in them; none has a place in text the owner is shown.
 */
// eslint-disable-next-line no-misleading-character-class -- each of these is removed one by one; none is meant as a pair
const INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufeff\uffa0]|\udb40[\udc00-\udc7f]/g;
// eslint-disable-next-line no-control-regex -- control characters are exactly what is being removed
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE, '').replace(CONTROL, '');
}

function tidy(text: string): string {
  return stripInvisible(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function attribute(tag: string, name: string): string | undefined {
  const match = new RegExp(`[\\s"'/]${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  if (match === null) return undefined;
  return decodeEntities(match[1] ?? match[2] ?? match[3] ?? '');
}

const HIDDEN_STYLE = /display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?:\.0+)?(?:px|pt|em|rem|%)?\s*(?:;|!|$)|opacity\s*:\s*0(?:\.0+)?\s*(?:;|!|$)|mso-hide\s*:\s*all|max-height\s*:\s*0(?:px)?\s*(?:;|!|$)|(?:^|;)\s*(?:width|height)\s*:\s*0(?:px)?\s*(?:;|!|$)/i;

/** Text a mail client would not show the reader. It is not shown here either, and not handed to anything. */
function isHidden(tag: string): boolean {
  if (/[\s"']hidden(?:[\s=>/]|$)/i.test(tag)) return true;
  const style = attribute(tag, 'style');
  return style !== undefined && HIDDEN_STYLE.test(style);
}

/** The destination of a link when it is one the app would ever open; undefined otherwise (scripts, data, files, relative). */
export function safeHref(raw: string): string | undefined {
  const cleaned = stripInvisible(raw).replace(/\s+/g, '').slice(0, SANITISE_LIMITS.hrefChars);
  if (/^mailto:/i.test(cleaned)) return cleaned.length > 7 ? cleaned : undefined;
  if (!/^https?:\/\//i.test(cleaned)) return undefined;
  try {
    const url = new URL(cleaned);
    return url.hostname === '' ? undefined : url.href;
  } catch {
    return undefined;
  }
}

function hostOf(value: string): string | undefined {
  const trimmed = value.trim().replace(/[\s\u200b]+/g, '');
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  // Only text that is an address by itself counts: "see example.com for details" is a sentence, not a destination.
  if (!/^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^\s/@]+@)?[a-z0-9\u00a1-\uffff-]+(?:\.[a-z0-9\u00a1-\uffff-]+)+(?::\d+)?(?:[/?#]\S*)?$/i.test(trimmed)) return undefined;
  try {
    return new URL(candidate).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return undefined;
  }
}

/** True when a link shows one address and goes to another. */
export function linkMismatch(text: string, href: string): boolean {
  if (/^mailto:/i.test(href)) {
    const shown = /[^\s<>@"]+@[^\s<>@"]+/.exec(text)?.[0]?.toLowerCase();
    const real = href.slice(7).split('?')[0]?.toLowerCase() ?? '';
    return shown !== undefined && shown !== real;
  }
  const shown = hostOf(text);
  if (shown === undefined) return false;
  let real: string;
  try {
    real = new URL(href).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return true;
  }
  return shown !== real;
}

/**
 * HTML to text and links. A small tolerant scanner, not a browser: it never
 * builds a document, never resolves a reference and never keeps a tag.
 */
export function htmlToText(input: string): { text: string; links: MailLink[] } {
  const html = input.slice(0, SANITISE_LIMITS.htmlChars).replace(/<!--[\s\S]*?(?:-->|$)/g, '').replace(/<!\[CDATA\[[\s\S]*?(?:\]\]>|$)/g, '');
  const out: string[] = [];
  const links: MailLink[] = [];
  /** Open elements whose content is being skipped (dropped kinds and hidden ones), innermost last. */
  const skipping: string[] = [];
  let link: { href: string | undefined; from: number } | null = null;
  let pre = 0;
  let at = 0;

  const pushText = (raw: string): void => {
    if (skipping.length > 0 || raw === '') return;
    const decoded = decodeEntities(raw);
    out.push(pre > 0 ? decoded : decoded.replace(/\s+/g, ' '));
  };
  const closeLink = (): void => {
    if (link === null) return;
    const shown = tidy(out.slice(link.from).join('')).replace(/\n+/g, ' ').slice(0, SANITISE_LIMITS.linkTextChars);
    if (link.href !== undefined && links.length < SANITISE_LIMITS.links) {
      links.push({ text: shown === '' ? link.href : shown, href: link.href, mismatch: linkMismatch(shown, link.href) });
    }
    link = null;
  };

  while (at < html.length) {
    const open = html.indexOf('<', at);
    if (open < 0) {
      pushText(html.slice(at));
      break;
    }
    pushText(html.slice(at, open));
    const next = html[open + 1] ?? '';
    if (!/[A-Za-z/!?]/.test(next)) {
      // A bare "<" in running text.
      pushText('<');
      at = open + 1;
      continue;
    }
    const close = html.indexOf('>', open + 1);
    const tag = close < 0 ? html.slice(open) : html.slice(open, close + 1);
    at = close < 0 ? html.length : close + 1;
    const name = /^<\/?\s*([A-Za-z][A-Za-z0-9:-]*)/.exec(tag)?.[1]?.toLowerCase();
    if (name === undefined) continue;
    const closing = tag[1] === '/';

    if (skipping.length > 0) {
      const top = skipping[skipping.length - 1];
      if (closing) {
        if (name === top) skipping.pop();
      } else if (name === top && !VOID.has(name) && !tag.endsWith('/>')) {
        // The same element nested in itself: its end tag must not end the outer one.
        skipping.push(name);
      }
      continue;
    }
    if (!closing && !VOID.has(name) && !tag.endsWith('/>') && (DROPPED.has(name) || isHidden(tag))) {
      skipping.push(name);
      continue;
    }
    if (DROPPED.has(name) || (!closing && isHidden(tag))) continue;

    if (name === 'br') out.push('\n');
    else if (name === 'pre') pre = Math.max(0, pre + (closing ? -1 : 1));
    else if (name === 'td' || name === 'th') out.push(closing ? ' ' : '');
    if (name === 'li' && !closing) out.push('\n- ');
    else if (BLOCK.has(name)) out.push('\n');
    if (/^h[1-6]$/.test(name) || name === 'p') out.push('\n');

    if (name === 'a') {
      closeLink();
      if (!closing) {
        const href = attribute(tag, 'href');
        link = { href: href === undefined ? undefined : safeHref(href), from: out.length };
      }
    } else if (name === 'img' && !closing) {
      // The picture itself is never fetched. What it was meant to say is kept as words.
      const alt = attribute(tag, 'alt')?.trim() ?? '';
      if (alt !== '' && !isHidden(tag)) out.push(` [image: ${alt.slice(0, 120)}] `);
    }
  }
  closeLink();
  return { text: tidy(out.join('')), links };
}

const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"'`)\]}]+/gi;

function linksInText(text: string, have: MailLink[]): MailLink[] {
  const seen = new Set(have.map((entry) => entry.href));
  const found: MailLink[] = [];
  for (const match of text.matchAll(URL_IN_TEXT)) {
    if (have.length + found.length >= SANITISE_LIMITS.links) break;
    const href = safeHref(match[0].replace(/[.,;:!?]+$/, ''));
    if (href === undefined || seen.has(href)) continue;
    seen.add(href);
    found.push({ text: href, href, mismatch: false });
  }
  return found;
}

/**
 * The stored form of a message body. When the message has a plain part that
 * says something, that is the text; the HTML part then only contributes its
 * links. A message that is HTML only is turned into text.
 */
export function sanitizeMail(message: { text?: string; html?: string }): SanitisedMail {
  const plain = tidy((message.text ?? '').slice(0, SANITISE_LIMITS.htmlChars));
  const fromHtml = message.html !== undefined && message.html.trim() !== '' ? htmlToText(message.html) : { text: '', links: [] };
  // A plain part that is only a stub ("Please view this message in HTML") says less than the HTML does.
  const usePlain = plain !== '' && !(plain.length < 200 && fromHtml.text.length > plain.length * 4);
  const text = (usePlain ? plain : fromHtml.text).slice(0, SANITISE_LIMITS.textChars);
  const links = [...fromHtml.links];
  // Addresses written out in a plain part are links too. Text that came from the HTML part already had its links read,
  // with their real destinations; reading its shown text again would list a forged address as if it were one.
  if (usePlain) links.push(...linksInText(text, links));
  return { text, links, filterText: usePlain && fromHtml.text !== '' ? `${plain}\n${fromHtml.text}` : text };
}

/** One line, bounded: for a subject or a name that will sit next to other text. */
export function oneLine(value: string, max: number): string {
  return stripInvisible(value).replace(/\s+/g, ' ').trim().slice(0, max);
}
