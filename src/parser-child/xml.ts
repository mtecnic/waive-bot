import { ParseFailure } from './budget';

/**
 * A small XML tokenizer for the parts of Office files. It is not a general
 * XML parser on purpose:
 *
 * - a document type declaration is refused outright, so no entity can be
 *   defined and nothing can expand ("billion laughs") or point outside;
 * - only the five predefined entities and numeric references are expanded;
 * - nesting depth is bounded.
 */

export interface XmlHandler {
  open?(name: string, attrs: Record<string, string>, selfClosing: boolean): void;
  close?(name: string): void;
  text?(text: string): void;
}

const MAX_DEPTH = 256;
const TICK_EVERY = 2048;

const NAMED: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

const DOCTYPE_MESSAGE = 'This file defines its own text substitutions (a document type declaration), which is how some files are made to expand without end. It was not opened.';
const BROKEN_MESSAGE = 'This file is damaged or not what it claims to be, so it could not be read.';

const malformed = (): ParseFailure => new ParseFailure('malformed', BROKEN_MESSAGE);

/** Expands `&amp;`-style and numeric references. Anything else that looks like an entity stays as written. */
export function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,4});/g, (whole, body: string) => {
    if (body.startsWith('#')) {
      const code = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      // NUL and code points beyond Unicode are not characters; surrogates alone are not either.
      if (!Number.isFinite(code) || code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '';
      return String.fromCodePoint(code);
    }
    return NAMED[body] ?? whole;
  });
}

/** The part of a qualified name after its prefix: `w:p` is `p`. */
export function localName(name: string): string {
  const colon = name.indexOf(':');
  return colon < 0 ? name : name.slice(colon + 1);
}

function parseAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([^\s=/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const key = match[1];
    if (key === undefined) continue;
    attrs[key] = decodeXmlEntities(match[2] ?? match[3] ?? '');
  }
  return attrs;
}

/** An attribute by its local name: the unprefixed one when present, otherwise one with any prefix (`w:val`). */
export function attr(attrs: Record<string, string>, local: string): string | undefined {
  const plain = attrs[local];
  if (plain !== undefined) return plain;
  return prefixedAttr(attrs, local);
}

/** An attribute that carries a prefix (`r:id`), ignoring an unprefixed one of the same local name (`id`). */
export function prefixedAttr(attrs: Record<string, string>, local: string): string | undefined {
  const suffix = `:${local}`;
  for (const key of Object.keys(attrs)) if (key.endsWith(suffix)) return attrs[key];
  return undefined;
}

/**
 * Walks the document, calling the handler. Element names are given without
 * their prefix; attribute names as written (see `attr`). `tick` is called every few thousand tokens so
 * the caller's budget is checked inside a long part.
 */
export function parseXml(source: string, handler: XmlHandler, tick?: () => void): void {
  let at = 0;
  let depth = 0;
  let tokens = 0;
  const length = source.length;
  while (at < length) {
    const lt = source.indexOf('<', at);
    if (lt < 0) {
      if (handler.text !== undefined && depth > 0) handler.text(decodeXmlEntities(source.slice(at)));
      break;
    }
    if (lt > at && handler.text !== undefined && depth > 0) handler.text(decodeXmlEntities(source.slice(at, lt)));
    tokens += 1;
    if (tick !== undefined && tokens % TICK_EVERY === 0) tick();

    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      if (end < 0) throw malformed();
      at = end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9);
      if (end < 0) throw malformed();
      if (handler.text !== undefined && depth > 0) handler.text(source.slice(lt + 9, end));
      at = end + 3;
      continue;
    }
    if (source.startsWith('<?', lt)) {
      const end = source.indexOf('?>', lt + 2);
      if (end < 0) throw malformed();
      at = end + 2;
      continue;
    }
    if (source.startsWith('<!', lt)) {
      // DOCTYPE, ENTITY, ELEMENT, ATTLIST: none of them belongs in an Office part.
      throw new ParseFailure('malformed', DOCTYPE_MESSAGE);
    }

    // A ">" inside a quoted attribute value does not end the tag.
    let end = lt + 1;
    let quote = '';
    while (end < length) {
      const char = source[end];
      if (quote !== '') {
        if (char === quote) quote = '';
      } else if (char === '"' || char === "'") quote = char;
      else if (char === '>') break;
      end += 1;
    }
    if (end >= length) throw malformed();
    const body = source.slice(lt + 1, end);
    at = end + 1;

    if (body.startsWith('/')) {
      depth -= 1;
      if (depth < 0) throw malformed();
      handler.close?.(localName(body.slice(1).trim()));
      continue;
    }
    const selfClosing = body.endsWith('/');
    const inner = selfClosing ? body.slice(0, -1) : body;
    const space = inner.search(/\s/);
    const name = localName(space < 0 ? inner : inner.slice(0, space));
    if (name === '') throw malformed();
    const attrs = space < 0 ? {} : parseAttributes(inner.slice(space));
    // `close` is called for an end tag only; a handler sees an empty element through `selfClosing`.
    handler.open?.(name, attrs, selfClosing);
    if (!selfClosing) {
      depth += 1;
      if (depth > MAX_DEPTH) throw malformed();
    }
  }
  if (depth !== 0) throw malformed();
}

const utf8 = new TextDecoder('utf-8');

/** The text of an XML part. Office parts are UTF-8, or UTF-16 with a byte-order mark. */
export function decodeXmlBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  return utf8.decode(bytes);
}
