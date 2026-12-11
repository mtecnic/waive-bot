/**
 * The plain structure every reader produces before it is written out as
 * text (for a model) or as preview blocks (for the page). It is data: no
 * reader produces markup.
 */
export type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; ordered: boolean; level: number; n: number; text: string }
  | { kind: 'table'; name?: string; rows: string[][]; moreRows: number; moreCols: number };

export interface TableCaps {
  rows: number;
  cols: number;
}

/** Rows and columns kept when a table is written out as text. What is beyond them is counted, not shown. */
export const EXTRACT_TABLE_CAPS: TableCaps = { rows: 1000, cols: 50 };
/** One cell of a table shows at most this much; a cell is not where a document's long text lives. */
export const CELL_CHARS = 500;

export function clipCell(text: string): string {
  const flat = text.replace(/\s*\n\s*/g, ' ').trim();
  return flat.length > CELL_CHARS ? `${flat.slice(0, CELL_CHARS - 1)}…` : flat;
}

const escapeCell = (text: string): string => clipCell(text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');

/** A table as Markdown, its first row as the header. */
export function markdownTable(rows: string[][]): string {
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  if (width === 0) return '';
  const line = (row: string[]): string => `| ${Array.from({ length: width }, (_, i) => escapeCell(row[i] ?? '')).join(' | ')} |`;
  const [head, ...rest] = rows;
  return [line(head ?? []), `| ${Array.from({ length: width }, () => '---').join(' | ')} |`, ...rest.map(line)].join('\n');
}

export function leftOutNote(moreRows: number, moreCols: number): string {
  const parts: string[] = [];
  if (moreRows > 0) parts.push(`${moreRows} more row${moreRows === 1 ? '' : 's'}`);
  if (moreCols > 0) parts.push(`${moreCols} more column${moreCols === 1 ? '' : 's'}`);
  if (parts.length === 0) return '';
  return `[${parts.join(' and ')} ${moreRows + moreCols === 1 ? 'was' : 'were'} left out.]`;
}

export function blocksToMarkdown(blocks: Block[]): string {
  const out: string[] = [];
  let listOpen = false;
  for (const block of blocks) {
    if (block.kind === 'list') {
      const line = `${'  '.repeat(Math.max(0, Math.min(8, block.level)))}${block.ordered ? `${block.n}.` : '-'} ${block.text}`;
      // Items of one list stay on adjacent lines.
      if (listOpen) out[out.length - 1] = `${out[out.length - 1] ?? ''}\n${line}`;
      else out.push(line);
      listOpen = true;
      continue;
    }
    listOpen = false;
    if (block.kind === 'heading') out.push(`${'#'.repeat(Math.max(1, Math.min(6, block.level)))} ${block.text}`);
    else if (block.kind === 'paragraph') out.push(block.text);
    else {
      const parts: string[] = [];
      if (block.name !== undefined) parts.push(`## Sheet: ${block.name}`);
      parts.push(block.rows.length === 0 ? '(empty)' : markdownTable(block.rows));
      const note = leftOutNote(block.moreRows, block.moreCols);
      if (note !== '') parts.push(note);
      out.push(parts.join('\n\n'));
    }
  }
  return out.join('\n\n');
}

/**
 * Collects rows under caps, counting what does not fit. A row is given as
 * sparse cells (column index to text) so a sheet with one value in column
 * 10,000 costs one cell, not ten thousand.
 */
export class TableBuilder {
  readonly rows: string[][] = [];
  moreRows = 0;
  private widest = 0;

  constructor(private readonly caps: TableCaps) {}

  add(cells: ReadonlyMap<number, string> | readonly string[]): void {
    const entries: [number, string][] = Array.isArray(cells) ? (cells as readonly string[]).map((text, i) => [i, text]) : [...(cells as ReadonlyMap<number, string>)];
    let last = -1;
    let lastShown = -1;
    for (const [col, text] of entries) {
      if (text === '') continue;
      if (col > last) last = col;
      if (col < this.caps.cols && col > lastShown) lastShown = col;
    }
    if (last < 0) return;
    this.widest = Math.max(this.widest, last + 1);
    if (this.rows.length >= this.caps.rows) {
      this.moreRows += 1;
      return;
    }
    // As wide as its last shown value, not as wide as the cap: one far-away cell does not pad a row with blanks.
    const row: string[] = Array.from({ length: lastShown + 1 }, () => '');
    for (const [col, text] of entries) if (col >= 0 && col < row.length) row[col] = clipCell(text);
    this.rows.push(row);
  }

  get moreCols(): number {
    return Math.max(0, this.widest - this.caps.cols);
  }
}
