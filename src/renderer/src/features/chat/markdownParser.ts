/**
 * A small Markdown reader for what a model writes: paragraphs, headings,
 * lists, quotes, tables, fenced code, and inside a line bold, italic, struck
 * text, code and links.
 *
 * It turns text into a tree of plain data; `Markdown.tsx` draws that tree
 * with React elements. HTML in the text is never interpreted: a `<script>`
 * or an `<img onerror=…>` a model writes stays the characters it is, because
 * nothing here produces markup from the text and nothing is set as inner
 * HTML. Anything this reader does not recognise is shown as it was written.
 *
 * Model replies arrive a few characters at a time, so every construct has to
 * read sensibly while it is still open: an unclosed fence is code to the end
 * of what has arrived, an unclosed `**` is just two asterisks.
 */

export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong'; children: Inline[] }
  | { kind: 'em'; children: Inline[] }
  | { kind: 'del'; children: Inline[] }
  | { kind: 'link'; href: string; children: Inline[] }
  | { kind: 'break' };

export interface ListItem {
  children: Block[];
}

export type Block =
  | { kind: 'paragraph'; children: Inline[] }
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; children: Inline[] }
  | { kind: 'code'; language: string; text: string }
  | { kind: 'list'; ordered: boolean; start: number; items: ListItem[] }
  | { kind: 'quote'; children: Block[] }
  | { kind: 'table'; header: Inline[][]; rows: Inline[][][] }
  | { kind: 'rule' };

/** Nested lists and quotes deeper than this are read as plain paragraphs: a reply cannot make the reader recurse without end. */
const MARKDOWN_MAX_NESTING = 6;
/** A reply longer than this is shown as written. Reading it is linear, but a page-long wall of marks is not worth styling. */
const MARKDOWN_MAX_CHARS = 400_000;

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const RULE = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const BULLET = /^(\s*)([-*+])\s+(.*)$/;
const NUMBERED = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/;

/** Addresses a link may carry. Anything else (javascript:, data:, file:) is shown as text. */
const SAFE_LINK = /^(?:https?:\/\/|mailto:)[^\s<>"]+$/i;

function cells(line: string): string[] {
  let body = line.trim();
  if (body.startsWith('|')) body = body.slice(1);
  if (body.endsWith('|') && !body.endsWith('\\|')) body = body.slice(0, -1);
  const out: string[] = [];
  let current = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '\\' && body[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (ch === '|') {
      out.push(current.trim());
      current = '';
    } else current += ch;
  }
  out.push(current.trim());
  return out;
}

/** The inline marks of one stretch of text. One pass, no backtracking beyond a look-ahead for the closing mark. */
export function parseInline(text: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let plain = '';
  const flush = (): void => {
    if (plain !== '') out.push({ kind: 'text', text: plain });
    plain = '';
  };
  const wordChar = (ch: string | undefined): boolean => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;

    if (ch === '\\' && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|>]/.test(text[i + 1] as string)) {
      plain += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === '\n') {
      // Two spaces or a backslash before the line end is a line break the writer asked for; a bare one is too,
      // because a model that puts each item on its own line means them to be on their own lines.
      plain = plain.replace(/(?: {2,}|\\)$/, '');
      flush();
      out.push({ kind: 'break' });
      i += 1;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (text[i + ticks] === '`') ticks += 1;
      const fence = '`'.repeat(ticks);
      const end = text.indexOf(fence, i + ticks);
      if (end > i) {
        flush();
        out.push({ kind: 'code', text: text.slice(i + ticks, end).replace(/^ (.+) $/, '$1') });
        i = end + ticks;
        continue;
      }
      plain += fence;
      i += ticks;
      continue;
    }
    if (depth < MARKDOWN_MAX_NESTING && (ch === '*' || ch === '_' || ch === '~')) {
      let run = 1;
      while (text[i + run] === ch) run += 1;
      const want = ch === '~' ? 2 : Math.min(run, 2);
      const opens = run >= want && text[i + want] !== undefined && !/\s/.test(text[i + want] as string) && (ch !== '_' || !wordChar(text[i - 1]));
      if (opens && (ch !== '~' || run >= 2)) {
        const mark = ch.repeat(want);
        // The closing mark: the same run, not preceded by a space, and for "_" not in the middle of a word (snake_case).
        let close = -1;
        for (let at = text.indexOf(mark, i + want + 1); at !== -1; at = text.indexOf(mark, at + 1)) {
          if (/\s/.test(text[at - 1] as string)) continue;
          if (ch === '_' && wordChar(text[at + want])) continue;
          // A single mark must not be one half of a double one ("*a **b** c*" closes at the last).
          if (want === 1 && (text[at + 1] === ch || text[at - 1] === ch)) continue;
          if (text.slice(i + want, at).includes('\n\n')) break;
          close = at;
          break;
        }
        if (close !== -1) {
          flush();
          const children = parseInline(text.slice(i + want, close), depth + 1);
          out.push(ch === '~' ? { kind: 'del', children } : want === 2 ? { kind: 'strong', children } : { kind: 'em', children });
          i = close + want;
          continue;
        }
      }
      plain += ch.repeat(run);
      i += run;
      continue;
    }
    if (ch === '[' && depth < MARKDOWN_MAX_NESTING) {
      const close = text.indexOf('](', i + 1);
      const end = close === -1 ? -1 : text.indexOf(')', close + 2);
      if (close !== -1 && end !== -1 && !text.slice(i + 1, close).includes('\n\n')) {
        const label = text.slice(i + 1, close);
        const href = text
          .slice(close + 2, end)
          .trim()
          .replace(/\s+["'(].*$/, '');
        if (label !== '' && SAFE_LINK.test(href)) {
          flush();
          out.push({ kind: 'link', href, children: parseInline(label, depth + 1) });
          i = end + 1;
          continue;
        }
      }
    }
    if (ch === '<') {
      const end = text.indexOf('>', i + 1);
      const inside = end === -1 ? '' : text.slice(i + 1, end);
      if (inside !== '' && SAFE_LINK.test(inside)) {
        flush();
        out.push({ kind: 'link', href: inside, children: [{ kind: 'text', text: inside }] });
        i = end + 1;
        continue;
      }
    }
    if ((ch === 'h' || ch === 'H') && /^https?:\/\//i.test(text.slice(i, i + 8)) && !wordChar(text[i - 1])) {
      const match = /^https?:\/\/[^\s<>"'`]+/i.exec(text.slice(i));
      // Punctuation that ends the sentence is not part of the address.
      const href = (match?.[0] ?? '').replace(/[.,;:!?)\]}*_~]+$/, '');
      if (href.length > 10 && SAFE_LINK.test(href)) {
        flush();
        out.push({ kind: 'link', href, children: [{ kind: 'text', text: href }] });
        i += href.length;
        continue;
      }
    }
    plain += ch;
    i += 1;
  }
  flush();
  return out;
}

function indentOf(line: string): number {
  let n = 0;
  for (const ch of line) {
    if (ch === ' ') n += 1;
    else if (ch === '\t') n += 4;
    else break;
  }
  return n;
}

function parseBlocks(lines: string[], depth: number): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  const blank = (line: string | undefined): boolean => line === undefined || line.trim() === '';

  while (i < lines.length) {
    const line = lines[i] as string;
    if (blank(line)) {
      i += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence !== null) {
      const mark = fence[1] as string;
      const body: string[] = [];
      i += 1;
      // Up to the closing fence; when it has not arrived yet, to the end of what there is.
      while (i < lines.length && !new RegExp(`^ {0,3}${mark[0] === '`' ? '`' : '~'}{${mark.length},}\\s*$`).test(lines[i] as string)) {
        body.push(lines[i] as string);
        i += 1;
      }
      i += 1;
      blocks.push({ kind: 'code', language: (fence[2] ?? '').slice(0, 24), text: body.join('\n') });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading !== null) {
      blocks.push({ kind: 'heading', level: (heading[1] as string).length as 1 | 2 | 3 | 4 | 5 | 6, children: parseInline(heading[2] as string) });
      i += 1;
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ kind: 'rule' });
      i += 1;
      continue;
    }

    if (depth < MARKDOWN_MAX_NESTING && QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] as string)) {
        inner.push((QUOTE.exec(lines[i] as string)?.[1] ?? '') as string);
        i += 1;
      }
      blocks.push({ kind: 'quote', children: parseBlocks(inner, depth + 1) });
      continue;
    }

    if (line.includes('|') && TABLE_DIVIDER.test(lines[i + 1] ?? '') && (lines[i + 1] ?? '').includes('-')) {
      const header = cells(line);
      const divider = cells(lines[i + 1] as string);
      if (header.length >= 2 && divider.length === header.length) {
        const rows: Inline[][][] = [];
        i += 2;
        while (i < lines.length && !blank(lines[i]) && (lines[i] as string).includes('|')) {
          const row = cells(lines[i] as string);
          rows.push(header.map((_, column) => parseInline(row[column] ?? '')));
          i += 1;
        }
        blocks.push({ kind: 'table', header: header.map((cell) => parseInline(cell)), rows });
        continue;
      }
    }

    const first = depth < MARKDOWN_MAX_NESTING ? (BULLET.exec(line) ?? NUMBERED.exec(line)) : null;
    if (first !== null) {
      const ordered = NUMBERED.test(line) && !BULLET.test(line);
      const base = indentOf(line);
      const items: ListItem[] = [];
      const start = ordered ? Number(first[2]) : 1;
      while (i < lines.length) {
        const current = lines[i] as string;
        const match = ordered ? NUMBERED.exec(current) : BULLET.exec(current);
        if (match === null || indentOf(current) !== base) break;
        // The item's own text, then everything indented under it (continuation lines and nested lists).
        const own: string[] = [match[3] as string];
        i += 1;
        while (i < lines.length) {
          const next = lines[i] as string;
          if (blank(next)) {
            // A blank line stays inside the item only when what follows is still indented under it.
            const after = lines[i + 1];
            if (after === undefined || blank(after) || indentOf(after) <= base) break;
            own.push('');
            i += 1;
            continue;
          }
          if (indentOf(next) <= base) break;
          own.push(next.slice(Math.min(indentOf(next), base + 2)));
          i += 1;
        }
        items.push({ children: parseBlocks(own, depth + 1) });
        // One blank line between items of the same list does not end it.
        if (blank(lines[i]) && i + 1 < lines.length) {
          const after = lines[i + 1] as string;
          const again = ordered ? NUMBERED.exec(after) : BULLET.exec(after);
          if (again !== null && indentOf(after) === base) i += 1;
        }
      }
      blocks.push({ kind: 'list', ordered, start: Number.isFinite(start) ? start : 1, items });
      continue;
    }

    // A paragraph: up to a blank line or the start of another kind of block.
    const text: string[] = [line.trim()];
    i += 1;
    while (i < lines.length) {
      const next = lines[i] as string;
      if (blank(next) || FENCE.test(next) || HEADING.test(next) || RULE.test(next) || QUOTE.test(next)) break;
      if (depth < MARKDOWN_MAX_NESTING && (BULLET.test(next) || NUMBERED.test(next))) break;
      text.push(next.trim());
      i += 1;
    }
    blocks.push({ kind: 'paragraph', children: parseInline(text.join('\n')) });
  }
  return blocks;
}

/** The whole reply as blocks. Never throws: text it cannot read comes back as one paragraph of plain text. */
export function parseMarkdown(source: string): Block[] {
  if (source.length > MARKDOWN_MAX_CHARS) return [{ kind: 'paragraph', children: [{ kind: 'text', text: source }] }];
  try {
    return parseBlocks(source.replace(/\r\n?/g, '\n').split('\n'), 0);
  } catch {
    return [{ kind: 'paragraph', children: [{ kind: 'text', text: source }] }];
  }
}
