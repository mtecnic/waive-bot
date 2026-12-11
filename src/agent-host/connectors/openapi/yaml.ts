/**
 * A reader for the part of YAML that API descriptions are written in: block
 * maps and lists, plain and quoted scalars, flow collections (`[a, b]`,
 * `{a: b}`), and `|` and `>` text blocks. It builds plain data and nothing
 * else.
 *
 * It is deliberately not a full YAML reader. Anchors, aliases and tags are
 * refused, not ignored: an alias can make a small file expand without bound,
 * a tag asks the reader to build something other than data, and a reader
 * that skipped them would import a description that means something else
 * than its author wrote. The message tells the owner to save the file as
 * JSON, which every API tool can do.
 */

export class YamlError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(message);
    this.name = 'YamlError';
  }
}

const AS_JSON = 'Save the file as JSON and import that instead.';
const MAX_DEPTH = 64;
const MAX_NODES = 400_000;

interface Line {
  /** 1-based, for messages. */
  n: number;
  indent: number;
  /** Without the indentation. */
  text: string;
  /** The whole line as written, for text blocks. */
  raw: string;
}

type Yaml = null | boolean | number | string | Yaml[] | { [key: string]: Yaml };

/** Cuts a trailing comment: a `#` that follows white space, outside quotes. */
function stripComment(text: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== null) {
      if (quote === '"' && ch === '\\') i += 1;
      else if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    // A quote opens a quoted scalar only where a value can start.
    if ((ch === '"' || ch === "'") && (i === 0 || /[\s[{,:]/.test(text[i - 1] ?? ''))) quote = ch;
    else if (ch === '#' && (i === 0 || /\s/.test(text[i - 1] ?? ''))) return text.slice(0, i).trimEnd();
  }
  return text.trimEnd();
}

function plainScalar(text: string): Yaml {
  if (text === '' || text === '~' || /^(null|Null|NULL)$/.test(text)) return null;
  if (/^(true|True|TRUE)$/.test(text)) return true;
  if (/^(false|False|FALSE)$/.test(text)) return false;
  if (/^[-+]?(0|[1-9][0-9]*)$/.test(text)) {
    const n = Number(text);
    return Number.isSafeInteger(n) ? n : text;
  }
  if (/^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/.test(text)) {
    const n = Number(text);
    return Number.isFinite(n) ? n : text;
  }
  return text;
}

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0', '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', ' ': ' ', e: '\u001b', a: '\u0007', v: '\v' };

class Reader {
  private pos = 0;
  private nodes = 0;
  private readonly lines: Line[];

  constructor(text: string) {
    // A file saved by some editors starts with an invisible byte-order mark.
    const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    this.lines = body.split(/\r\n|\n|\r/).map((raw, index) => {
      const indent = raw.length - raw.trimStart().length;
      return { n: index + 1, indent, text: raw.slice(indent), raw };
    });
  }

  private fail(message: string, line?: Line): never {
    const at = line ?? this.lines[Math.min(this.pos, this.lines.length - 1)];
    throw new YamlError(`${message} (line ${at?.n ?? 1})`, at?.n ?? 1);
  }

  private count(line?: Line): void {
    this.nodes += 1;
    if (this.nodes > MAX_NODES) this.fail('The file is too large to read', line);
  }

  /** The next line that holds something, skipping blank lines and comments. */
  private peek(): Line | undefined {
    while (this.pos < this.lines.length) {
      const line = this.lines[this.pos];
      if (line === undefined) return undefined;
      if (line.text === '' || line.text.startsWith('#')) {
        this.pos += 1;
        continue;
      }
      // Indentation is spaces. A tab there means different things to different readers.
      if (line.raw.slice(0, line.indent).includes('\t')) this.fail('A line is indented with a tab; YAML is indented with spaces', line);
      return line;
    }
    return undefined;
  }

  document(): Yaml {
    let first = this.peek();
    if (first !== undefined && first.text.startsWith('%')) this.fail(`The file starts with a YAML directive, which is not read here. ${AS_JSON}`, first);
    if (first !== undefined && /^---(\s|$)/.test(first.text)) {
      const rest = stripComment(first.text.slice(3)).trim();
      if (rest !== '') this.fail(`Content on the "---" line is not read here. ${AS_JSON}`, first);
      this.pos += 1;
      first = this.peek();
    }
    if (first === undefined) return null;
    const value = this.node(first.indent, 0);
    const after = this.peek();
    if (after !== undefined) {
      if (/^(---|\.\.\.)(\s|$)/.test(after.text)) {
        if (after.text.startsWith('...')) {
          this.pos += 1;
          if (this.peek() === undefined) return value;
        }
        this.fail(`The file holds more than one document. ${AS_JSON}`, after);
      }
      this.fail('This line does not line up with the lines above it', after);
    }
    return value;
  }

  private node(indent: number, depth: number): Yaml {
    if (depth > MAX_DEPTH) this.fail('The file is nested too deeply to read');
    const line = this.peek();
    if (line === undefined) return null;
    this.count(line);
    if (line.indent !== indent) this.fail('This line does not line up with the lines above it', line);
    if (line.text === '-' || line.text.startsWith('- ')) return this.sequence(indent, depth);
    if (this.keyEnd(line.text) !== -1) return this.mapping(indent, depth);
    // A lone scalar where a structure could have been.
    this.pos += 1;
    return this.inlineValue(line.text, line, indent - 1, depth);
  }

  /**
   * Where a line's key ends: the index of the `:` that is followed by a
   * space or the end of the line. -1 when the line is not `key: value`.
   */
  private keyEnd(text: string): number {
    if (text.startsWith('? ') || text === '?') this.fail(`A key written with "?" is not read here. ${AS_JSON}`);
    const first = text[0];
    if (first === '"' || first === "'") {
      const close = this.quoteEnd(text, 0);
      if (close === -1) return -1;
      const rest = text.slice(close + 1);
      const match = /^\s*:(\s|$)/.exec(rest);
      return match === null ? -1 : close + 1 + rest.indexOf(':');
    }
    if (first === '[' || first === '{') return -1;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '#' && i > 0 && /\s/.test(text[i - 1] ?? '')) return -1;
      if (ch === ':' && (i === text.length - 1 || /\s/.test(text[i + 1] ?? ''))) return i;
    }
    return -1;
  }

  /** The index of the quote that closes the quoted scalar opening at `start`, or -1. */
  private quoteEnd(text: string, start: number): number {
    const quote = text[start];
    for (let i = start + 1; i < text.length; i += 1) {
      const ch = text[i];
      if (quote === '"' && ch === '\\') i += 1;
      else if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") i += 1;
        else return i;
      }
    }
    return -1;
  }

  private unquote(text: string, line: Line): string {
    const quote = text[0];
    const inner = text.slice(1, -1);
    if (quote === "'") return inner.replace(/''/g, "'");
    let out = '';
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i] ?? '';
      if (ch !== '\\') {
        out += ch;
        continue;
      }
      const next = inner[i + 1] ?? '';
      i += 1;
      const width = next === 'x' ? 2 : next === 'u' ? 4 : next === 'U' ? 8 : 0;
      if (width > 0) {
        const hex = inner.slice(i + 1, i + 1 + width);
        if (!new RegExp(`^[0-9a-fA-F]{${width}}$`).test(hex)) this.fail('A quoted text holds an escape that cannot be read', line);
        const code = Number.parseInt(hex, 16);
        if (code > 0x10ffff) this.fail('A quoted text holds an escape that cannot be read', line);
        out += String.fromCodePoint(code);
        i += width;
      } else if (Object.hasOwn(ESCAPES, next)) out += ESCAPES[next] ?? '';
      else this.fail('A quoted text holds an escape that cannot be read', line);
    }
    return out;
  }

  private keyOf(text: string, end: number, line: Line): string {
    const raw = text.slice(0, end).trim();
    if (raw === '') this.fail('A line has no name before its ":"', line);
    if (raw === '<<') this.fail(`The file uses a merge key ("<<"). ${AS_JSON}`, line);
    this.refuseSpecial(raw, line);
    if (raw.startsWith('"') || raw.startsWith("'")) return this.unquote(raw, line);
    return raw;
  }

  private refuseSpecial(text: string, line: Line): void {
    const first = text[0];
    if (first === '&') this.fail(`The file uses an anchor ("&"). ${AS_JSON}`, line);
    if (first === '*') this.fail(`The file uses an alias ("*"). ${AS_JSON}`, line);
    if (first === '!') this.fail(`The file uses a tag ("!"). ${AS_JSON}`, line);
    if (first === '@' || first === '`') this.fail('A value starts with a character YAML keeps for itself; put it in quotes', line);
  }

  private mapping(indent: number, depth: number): Yaml {
    const entries: [string, Yaml][] = [];
    const seen = new Set<string>();
    for (;;) {
      const line = this.peek();
      if (line === undefined || line.indent < indent || isMarker(line)) break;
      if (line.indent > indent) this.fail('This line is indented further than the lines it belongs with', line);
      if (line.text === '-' || line.text.startsWith('- ')) this.fail('A list item stands where a name was expected', line);
      const end = this.keyEnd(line.text);
      if (end === -1) this.fail('Expected a line of the form "name: value"', line);
      const key = this.keyOf(line.text, end, line);
      // A name written twice means two different things to two readers; neither is guessed.
      if (seen.has(key)) this.fail(`The name "${key.slice(0, 60)}" is used twice in the same place`, line);
      seen.add(key);
      this.count(line);
      this.pos += 1;
      const rest = line.text.slice(end + 1).trim();
      entries.push([key, this.valueAfter(rest, line, indent, depth, true)]);
    }
    return Object.fromEntries(entries);
  }

  /**
   * The value that follows `key:` or `- `. `rest` is what is left of the
   * line. `parentIndent` is the indentation the value must be deeper than.
   */
  private valueAfter(rest: string, line: Line, parentIndent: number, depth: number, afterKey: boolean): Yaml {
    const content = stripComment(rest);
    if (content !== '') return this.inlineValue(rest, line, parentIndent, depth);
    const next = this.peek();
    if (next === undefined) return null;
    if (next.indent > parentIndent) return this.node(next.indent, depth + 1);
    // A list may sit at the same indentation as the name it belongs to.
    if (afterKey && next.indent === parentIndent && (next.text === '-' || next.text.startsWith('- '))) return this.sequence(parentIndent, depth + 1);
    return null;
  }

  /** A value that starts on the current line: a text block, a flow collection, or a scalar. */
  private inlineValue(rest: string, line: Line, parentIndent: number, depth: number): Yaml {
    const text = rest.trim();
    this.refuseSpecial(text, line);
    const first = text[0];
    if (first === '|' || first === '>') {
      const header = stripComment(text);
      if (/^[|>]([+-]?[1-9]?|[1-9]?[+-]?)$/.test(header)) return this.block(header, parentIndent);
    }
    if (first === '[' || first === '{') return this.flow(text, line, depth);
    if (first === '"' || first === "'") return this.quoted(text, line, parentIndent);
    let value = stripComment(text);
    // A plain text may run on over further, deeper-indented lines.
    const parts = [value];
    for (;;) {
      const next = this.lines[this.pos];
      if (next === undefined) break;
      if (next.text === '') {
        // A blank line inside a running text ends it here; anything after it is checked by the caller.
        break;
      }
      if (next.indent <= parentIndent || next.text.startsWith('#')) break;
      const more = stripComment(next.text);
      if (this.keyEnd(more) !== -1 || more === '-' || more.startsWith('- ')) this.fail('This line is indented under a value; it is not clear what it belongs to', next);
      parts.push(more);
      this.pos += 1;
    }
    if (parts.length > 1) return parts.join(' ');
    value = parts[0] ?? '';
    return plainScalar(value);
  }

  private quoted(text: string, line: Line, parentIndent: number): Yaml {
    let whole = text;
    let close = this.quoteEnd(whole, 0);
    // A quoted text may run over several lines; a line break in it reads as a space.
    while (close === -1) {
      const next = this.lines[this.pos];
      if (next === undefined || (next.text !== '' && next.indent <= parentIndent)) this.fail('A quoted text is never closed', line);
      this.pos += 1;
      whole = `${whole.trimEnd()} ${next.text.trim()}`;
      if (whole.length > 1_000_000) this.fail('A quoted text is never closed', line);
      close = this.quoteEnd(whole, 0);
    }
    const after = stripComment(whole.slice(close + 1)).trim();
    if (after !== '') this.fail('There is text after the closing quote', line);
    return this.unquote(whole.slice(0, close + 1), line);
  }

  /** A `|` (line breaks kept) or `>` (line breaks folded into spaces) block of text. */
  private block(header: string, parentIndent: number): string {
    const literal = header[0] === '|';
    const chomp = header.includes('-') ? 'strip' : header.includes('+') ? 'keep' : 'clip';
    const explicit = /[1-9]/.exec(header)?.[0];
    let blockIndent = explicit !== undefined ? Math.max(parentIndent, 0) + Number.parseInt(explicit, 10) : -1;
    const taken: string[] = [];
    while (this.pos < this.lines.length) {
      const line = this.lines[this.pos];
      if (line === undefined) break;
      if (line.raw.trim() === '') {
        taken.push('');
        this.pos += 1;
        continue;
      }
      if (blockIndent === -1) {
        if (line.indent <= parentIndent) break;
        blockIndent = line.indent;
      }
      if (line.indent < blockIndent) break;
      taken.push(line.raw.slice(blockIndent));
      this.pos += 1;
    }
    let trailing = 0;
    while (taken.length > 0 && taken[taken.length - 1] === '') {
      taken.pop();
      trailing += 1;
    }
    let body: string;
    if (literal) body = taken.join('\n');
    else {
      // Folded: one line break between two ordinary lines is a space; blank lines and indented lines keep their breaks.
      body = '';
      for (let i = 0; i < taken.length; i += 1) {
        const current = taken[i] ?? '';
        if (i === 0) {
          body = current;
          continue;
        }
        const previous = taken[i - 1] ?? '';
        const plain = (value: string): boolean => value !== '' && !/^\s/.test(value);
        if (current === '') body += '\n';
        else if (previous === '') body += current;
        else if (plain(previous) && plain(current)) body += ` ${current}`;
        else body += `\n${current}`;
      }
    }
    if (taken.length === 0) return chomp === 'keep' ? '\n'.repeat(trailing) : '';
    if (chomp === 'strip') return body;
    if (chomp === 'keep') return `${body}\n${'\n'.repeat(trailing)}`;
    return `${body}\n`;
  }

  private sequence(indent: number, depth: number): Yaml {
    const items: Yaml[] = [];
    for (;;) {
      const line = this.peek();
      if (line === undefined || line.indent < indent || isMarker(line)) break;
      if (line.indent > indent) this.fail('This line is indented further than the lines it belongs with', line);
      if (!(line.text === '-' || line.text.startsWith('- '))) break;
      this.count(line);
      const after = line.text.slice(1);
      const content = after.trimStart();
      if (stripComment(content) === '') {
        this.pos += 1;
        items.push(this.valueAfter('', line, indent, depth, false));
        continue;
      }
      const column = indent + 1 + (after.length - content.length);
      if (this.keyEnd(content) !== -1 || content === '-' || content.startsWith('- ')) {
        // "- name: value": the item is a map (or a list) that starts on this line, at the column after the dash.
        this.lines[this.pos] = { n: line.n, indent: column, text: content, raw: `${' '.repeat(column)}${content}` };
        items.push(this.node(column, depth + 1));
      } else {
        this.pos += 1;
        items.push(this.inlineValue(content, line, indent, depth));
      }
    }
    return items;
  }

  /** `[a, b]` and `{a: b}`, which may run over several lines. */
  private flow(start: string, line: Line, depth: number): Yaml {
    let text = start;
    // Gather lines until the brackets close.
    for (;;) {
      const state = flowBalance(text);
      if (state === 'closed') break;
      if (state === 'broken') this.fail('The brackets on this line do not match', line);
      const next = this.lines[this.pos];
      if (next === undefined) this.fail('A bracket is never closed', line);
      this.pos += 1;
      text = `${text} ${stripComment(next.text)}`;
      if (text.length > 1_000_000) this.fail('A bracket is never closed', line);
    }
    const parser = new FlowParser(stripComment(text), (message) => this.fail(message, line), () => this.count(line), (value) => this.unquote(value, line));
    const value = parser.value(depth);
    parser.end();
    return value;
  }
}

/** "---" and "..." at the left edge end a document; they are never content. */
function isMarker(line: Line): boolean {
  return line.indent === 0 && /^(---|\.\.\.)(\s|$)/.test(line.text);
}

function flowBalance(text: string): 'open' | 'closed' | 'broken' {
  const stack: string[] = [];
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (quote !== null) {
      if (quote === '"' && ch === '\\') i += 1;
      else if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#' && i > 0 && /\s/.test(text[i - 1] ?? '')) break;
    else if (ch === '[' || ch === '{') stack.push(ch);
    else if (ch === ']' || ch === '}') {
      const open = stack.pop();
      if ((ch === ']' && open !== '[') || (ch === '}' && open !== '{')) return 'broken';
      if (stack.length === 0) return 'closed';
    }
  }
  return 'open';
}

class FlowParser {
  private at = 0;

  constructor(
    private readonly text: string,
    private readonly fail: (message: string) => never,
    private readonly count: () => void,
    private readonly unquote: (text: string) => string,
  ) {}

  private space(): void {
    while (this.at < this.text.length && /\s/.test(this.text[this.at] ?? '')) this.at += 1;
  }

  end(): void {
    this.space();
    if (this.at < this.text.length) this.fail('There is text after the closing bracket');
  }

  value(depth: number): Yaml {
    if (depth > MAX_DEPTH) this.fail('The file is nested too deeply to read');
    this.count();
    this.space();
    const ch = this.text[this.at];
    if (ch === '[') return this.list(depth);
    if (ch === '{') return this.map(depth);
    if (ch === '"' || ch === "'") return this.quotedText();
    if (ch === '&') this.fail(`The file uses an anchor ("&"). ${AS_JSON}`);
    if (ch === '*') this.fail(`The file uses an alias ("*"). ${AS_JSON}`);
    if (ch === '!') this.fail(`The file uses a tag ("!"). ${AS_JSON}`);
    return plainScalar(this.plain(false));
  }

  private quotedText(): string {
    const quote = this.text[this.at];
    let i = this.at + 1;
    for (; i < this.text.length; i += 1) {
      const ch = this.text[i];
      if (quote === '"' && ch === '\\') i += 1;
      else if (ch === quote) {
        if (quote === "'" && this.text[i + 1] === "'") i += 1;
        else break;
      }
    }
    if (i >= this.text.length) this.fail('A quoted text is never closed');
    const raw = this.text.slice(this.at, i + 1);
    this.at = i + 1;
    return this.unquote(raw);
  }

  /** Plain text up to the next `,` or closing bracket (and, for a key, up to its `:`). */
  private plain(asKey: boolean): string {
    const from = this.at;
    while (this.at < this.text.length) {
      const ch = this.text[this.at] ?? '';
      if (ch === ',' || ch === ']' || ch === '}' || ch === '[' || ch === '{') break;
      if (asKey && ch === ':' && (this.at + 1 >= this.text.length || /[\s,\]}]/.test(this.text[this.at + 1] ?? ''))) break;
      this.at += 1;
    }
    return this.text.slice(from, this.at).trim();
  }

  private list(depth: number): Yaml[] {
    this.at += 1;
    const items: Yaml[] = [];
    for (;;) {
      this.space();
      if (this.text[this.at] === ']') {
        this.at += 1;
        return items;
      }
      items.push(this.value(depth + 1));
      this.space();
      const ch = this.text[this.at];
      if (ch === ',') this.at += 1;
      else if (ch !== ']') this.fail('Expected "," or "]" in a list');
    }
  }

  private map(depth: number): Yaml {
    this.at += 1;
    const entries: [string, Yaml][] = [];
    const seen = new Set<string>();
    for (;;) {
      this.space();
      if (this.text[this.at] === '}') {
        this.at += 1;
        return Object.fromEntries(entries);
      }
      const ch = this.text[this.at];
      if (ch === '&' || ch === '*' || ch === '!') this.fail(`The file uses an anchor, an alias or a tag. ${AS_JSON}`);
      const key = ch === '"' || ch === "'" ? this.quotedText() : this.plain(true);
      if (key === '' && ch !== '"' && ch !== "'") this.fail('Expected a name in "{ }"');
      if (seen.has(key)) this.fail(`The name "${key.slice(0, 60)}" is used twice in the same place`);
      seen.add(key);
      this.space();
      let value: Yaml = null;
      if (this.text[this.at] === ':') {
        this.at += 1;
        this.space();
        const next = this.text[this.at];
        if (next !== ',' && next !== '}') value = this.value(depth + 1);
      }
      entries.push([key, value]);
      this.space();
      const after = this.text[this.at];
      if (after === ',') this.at += 1;
      else if (after !== '}') this.fail('Expected "," or "}" in "{ }"');
    }
  }
}

/** Reads one YAML document into plain data. Throws YamlError with a message that can be shown to the owner. */
export function parseYamlSubset(text: string): unknown {
  return new Reader(text).document();
}
