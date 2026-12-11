import { decodeXmlEntities } from './xml';

const NAMED: Readonly<Record<string, string>> = {
  nbsp: ' ',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  bull: '•',
  middot: '·',
  deg: '°',
};

function decodeHtmlEntities(text: string): string {
  return decodeXmlEntities(text.replace(/&([a-zA-Z]{2,8});/g, (whole, name: string) => NAMED[name] ?? whole));
}

/** Elements whose content is code, styling or a second copy, never the page's text. */
const DROPPED = ['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'object', 'embed', 'head'];

export interface HtmlText {
  title?: string;
  text: string;
}

/**
 * The readable text of an HTML file: scripts and styles removed, headings
 * and list items marked, everything else flattened. Nothing in the file is
 * run, loaded or followed.
 */
export function htmlToText(html: string): HtmlText {
  const titleMatch = /<title\b[^>]*>([\s\S]{0,500}?)<\/title\s*>/i.exec(html);
  const title = titleMatch?.[1] !== undefined ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';

  let body = html.replace(/<!--[\s\S]*?(-->|$)/g, ' ');
  for (const tag of DROPPED) {
    // An element that is never closed swallows the rest of the file, as it would in a browser.
    body = body.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?(<\\/${tag}\\s*>|$)`, 'gi'), ' ');
  }
  body = body
    .replace(/<h([1-6])\b[^>]*>/gi, (_whole, level: string) => `\n\n${'#'.repeat(Number(level))} `)
    .replace(/<\/h[1-6]\s*>/gi, '\n\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<br\b[^>]*>/gi, '\n')
    .replace(/<\/(td|th)\s*>/gi, ' | ')
    .replace(/<\/?(p|div|tr|table|section|article|ul|ol|header|footer|blockquote|pre|main|aside|nav|form|hr)\b[^>]*>/gi, '\n\n')
    .replace(/<[^>]*>/g, '');
  const text = decodeHtmlEntities(body)
    .replace(/[ \t\f\v\xa0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/( \| )+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { ...(title !== '' ? { title } : {}), text };
}
