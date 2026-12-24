import { Work } from './work';

/**
 * The XML of calendar and contacts servers, and nothing more of XML than
 * they use.
 *
 * A reader of its own, not the one for Office files: that one runs in the
 * parser's process and leaves name prefixes out, and here the namespace is
 * what tells `<D:prop>` from somebody's own `<x:prop>`. Strict on purpose. A
 * document type, an entity declaration and an entity it does not know are
 * errors, so nothing is ever expanded or fetched; a document that is not
 * well formed is an error as a whole, never "what could be read of it".
 * Nesting, the number of elements and their attributes are bounded.
 */

export interface XmlElement {
  /** The namespace's address, '' for none. */
  ns: string;
  /** The name without its prefix. */
  name: string;
  /** Attributes without a prefix, by name. Those with one say nothing this app reads. */
  attributes: ReadonlyMap<string, string>;
  children: XmlElement[];
  /** The text directly inside this element, in one piece. */
  text: string;
}

/** Holds a fixed sentence about what was wrong, never a piece of the document. */
export class XmlError extends Error {
  constructor(what: string) {
    super(what);
    this.name = 'XmlError';
  }
}

export const MAX_XML_DEPTH = 32;
export const MAX_XML_ELEMENTS = 200_000;
const MAX_ATTRIBUTES = 32;
/** Prefixes that stand for something inside one element, counted with those from around it. Servers use a handful. */
export const MAX_XML_PREFIXES = 64;
/** So long one document may take. It is read in one go, so everything else in the process waits for it. */
const MAX_XML_MS = 4000;
const MAX_NAME_CHARS = 200;

const NAMED: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
// Names as servers write them; anything else is refused, not guessed at.
const NAME = /^[A-Za-z_][A-Za-z0-9_.-]*(?::[A-Za-z_][A-Za-z0-9_.-]*)?$/;

function decode(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&([^;&]{0,12});?|&/g, (whole, body: string | undefined) => {
    if (body === undefined || !whole.endsWith(';')) throw new XmlError('an "&" that begins nothing');
    if (body.startsWith('#')) {
      const hex = body[1] === 'x';
      const digits = body.slice(hex ? 2 : 1);
      if (!(hex ? /^[0-9A-Fa-f]{1,6}$/ : /^[0-9]{1,7}$/).test(digits)) throw new XmlError('a character number that is not one');
      const code = Number.parseInt(digits, hex ? 16 : 10);
      const allowed = code === 9 || code === 10 || code === 13 || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x1_0000 && code <= 0x10_ffff);
      if (!allowed) throw new XmlError('a character that may not stand in a document');
      return String.fromCodePoint(code);
    }
    const known = Object.hasOwn(NAMED, body) ? NAMED[body] : undefined;
    if (known === undefined) throw new XmlError('an entity that is not one of the five');
    return known;
  });
}

const isSpace = (char: string | undefined): boolean => char === ' ' || char === '\n' || char === '\t' || char === '\r';

/** Prefix to namespace, as declared on one element; what is not there is looked for in the element around it. */
interface Scope {
  own: Map<string, string>;
  above: Scope | undefined;
  /** How many there are, down to here. */
  size: number;
}

interface Open {
  element: XmlElement;
  raw: string;
  scope: Scope | undefined;
  text: string[];
}

function namespaceOf(scope: Scope | undefined, prefix: string): string | undefined {
  for (let at = scope; at !== undefined; at = at.above) {
    const ns = at.own.get(prefix);
    if (ns !== undefined) return ns;
  }
  return prefix === 'xml' ? 'xml' : undefined;
}

/**
 * Reads one document and returns its outermost element. Throws an XmlError for anything that is not one, and a
 * TooMuchWorkError when it takes more than `work` allows.
 */
export function parseXml(bytes: Uint8Array, work = new Work({ steps: Number.POSITIVE_INFINITY, until: performance.now() + MAX_XML_MS })): XmlElement {
  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new XmlError('text in an encoding that is not UTF-8');
  }
  source = source.replace(/\r\n?/g, '\n');
  let at = 0;
  let elements = 0;
  let root: XmlElement | null = null;
  const stack: Open[] = [];

  const until = (mark: string, from: number, what: string): number => {
    const found = source.indexOf(mark, from);
    if (found === -1) throw new XmlError(`${what} that does not end`);
    return found;
  };
  const addText = (text: string): void => {
    const open = stack.at(-1);
    if (open !== undefined) open.text.push(text);
    else if (text.trim() !== '') throw new XmlError('text outside the document');
  };
  const close = (): void => {
    const open = stack.pop();
    if (open === undefined) throw new XmlError('an end without a beginning');
    open.element.text = open.text.join('');
  };

  while (at < source.length) {
    work.step(10);
    const next = source.indexOf('<', at);
    if (next === -1) {
      addText(decode(source.slice(at)));
      break;
    }
    if (next > at) addText(decode(source.slice(at, next)));

    if (source.startsWith('<!--', next)) {
      at = until('-->', next + 4, 'a comment') + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', next)) {
      const end = until(']]>', next + 9, 'a block of plain text');
      if (stack.length === 0) throw new XmlError('text outside the document');
      addText(source.slice(next + 9, end));
      at = end + 3;
      continue;
    }
    // A document type is where entities are declared and outside files are named. There is no use for one here.
    if (source.startsWith('<!', next)) throw new XmlError('a document type');
    if (source.startsWith('<?', next)) {
      const end = until('?>', next + 2, 'an instruction');
      const declared = /^xml\s[^]{0,200}?\bencoding\s*=\s*["']([A-Za-z0-9._-]{1,40})["']/.exec(source.slice(next + 2, Math.min(end, next + 300)));
      if (declared !== null && !/^(utf-?8|us-ascii|ascii)$/i.test(declared[1] ?? '')) throw new XmlError('text in an encoding that is not UTF-8');
      at = end + 2;
      continue;
    }
    if (source[next + 1] === '/') {
      const end = until('>', next + 2, 'an end');
      if (stack.at(-1)?.raw !== source.slice(next + 2, end).trimEnd()) throw new XmlError('an end that does not match its beginning');
      close();
      at = end + 1;
      continue;
    }

    // A beginning: the name, then attributes, each in quotes.
    if (root !== null && stack.length === 0) throw new XmlError('a second document after the first');
    elements += 1;
    if (elements > MAX_XML_ELEMENTS) throw new XmlError('more elements than are read');
    if (stack.length >= MAX_XML_DEPTH) throw new XmlError('elements nested too deeply');
    let i = next + 1;
    while (i < source.length && !isSpace(source[i]) && source[i] !== '>' && source[i] !== '/' && i - next <= MAX_NAME_CHARS) i += 1;
    const raw = source.slice(next + 1, i);
    if (!NAME.test(raw)) throw new XmlError('a name that is not one');
    const plain = new Map<string, string>();
    const around = stack.at(-1)?.scope;
    let scope = around;
    let count = 0;
    let selfClosing = false;
    for (;;) {
      while (isSpace(source[i])) i += 1;
      if (source[i] === '>') break;
      if (source[i] === '/' && source[i + 1] === '>') {
        selfClosing = true;
        i += 1;
        break;
      }
      const equals = source.indexOf('=', i);
      if (equals === -1 || equals - i > MAX_NAME_CHARS) throw new XmlError('an attribute without a value');
      const name = source.slice(i, equals).trim();
      let quoteAt = equals + 1;
      while (isSpace(source[quoteAt])) quoteAt += 1;
      const quote = source[quoteAt];
      if (!NAME.test(name) || (quote !== '"' && quote !== "'")) throw new XmlError('an attribute that is not one');
      const end = until(quote, quoteAt + 1, 'an attribute');
      const value = source.slice(quoteAt + 1, end);
      if (value.includes('<')) throw new XmlError('an attribute that is not one');
      count += 1;
      work.step(5);
      if (count > MAX_ATTRIBUTES) throw new XmlError('more attributes than are read');
      if (name === 'xmlns' || name.startsWith('xmlns:')) {
        if (scope === undefined || scope === around) scope = { own: new Map(), above: around, size: around?.size ?? 0 };
        scope.own.set(name === 'xmlns' ? '' : name.slice('xmlns:'.length), decode(value));
        scope.size += 1;
        if (scope.size > MAX_XML_PREFIXES) throw new XmlError('more prefixes than are read');
      } else if (!name.includes(':')) {
        if (plain.has(name)) throw new XmlError('the same attribute twice');
        plain.set(name, decode(value));
      }
      i = end + 1;
      if (!isSpace(source[i]) && source[i] !== '>' && source[i] !== '/') throw new XmlError('an attribute that is not one');
    }
    const colon = raw.indexOf(':');
    const prefix = colon === -1 ? '' : raw.slice(0, colon);
    const ns = namespaceOf(scope, prefix);
    if (ns === undefined && prefix !== '') throw new XmlError('a prefix that stands for nothing');
    const element: XmlElement = { ns: ns ?? '', name: raw.slice(colon + 1), attributes: plain, children: [], text: '' };
    const above = stack.at(-1);
    if (above !== undefined) above.element.children.push(element);
    else root = element;
    stack.push({ element, raw, scope, text: [] });
    if (selfClosing) close();
    at = i + 1;
  }
  if (stack.length > 0 || root === null) throw new XmlError('a document that does not end');
  return root;
}

export const childOf = (parent: XmlElement | undefined, ns: string, name: string): XmlElement | undefined => parent?.children.find((entry) => entry.ns === ns && entry.name === name);

export const childrenOf = (parent: XmlElement | undefined, ns: string, name: string): XmlElement[] => (parent?.children ?? []).filter((entry) => entry.ns === ns && entry.name === name);

/** Text for a place between two tags or inside quotes. Characters no document may hold are left out. */
export function escapeXml(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex -- exactly the characters XML has no way to write
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  );
}
