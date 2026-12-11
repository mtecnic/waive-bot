/** A CSV or TSV file as rows of cells, bounded, for the table view. Cells are text and stay text. */
export interface CsvTable {
  rows: string[][];
  moreRows: number;
  moreCols: number;
}

export const CSV_MAX_ROWS = 500;
export const CSV_MAX_COLS = 50;
const CSV_MAX_CELL_CHARS = 2000;

/** The separator a file uses: a tab for .tsv; otherwise whichever of comma and semicolon its first line has more of. */
export function delimiterFor(path: string, text: string): string {
  if (path.toLowerCase().endsWith('.tsv')) return '\t';
  const first = text.slice(0, text.search(/\r?\n/) === -1 ? text.length : text.search(/\r?\n/));
  return (first.match(/;/g) ?? []).length > (first.match(/,/g) ?? []).length ? ';' : ',';
}

/**
 * Reads quoted and unquoted cells (a quote inside a quoted cell is written
 * twice; a quoted cell may hold line breaks). One pass over the text; it
 * stops reading once the row bound is passed and only counts the rest.
 */
export function parseCsv(text: string, delimiter = ','): CsvTable {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let moreRows = 0;
  let moreCols = 0;
  let any = false;
  /** Cells the current row has had, shown or not. */
  let count = 0;
  const endCell = (): void => {
    count += 1;
    if (row.length < CSV_MAX_COLS) row.push(cell.length > CSV_MAX_CELL_CHARS ? `${cell.slice(0, CSV_MAX_CELL_CHARS)}…` : cell);
    cell = '';
  };
  const endRow = (): void => {
    endCell();
    if (rows.length < CSV_MAX_ROWS) {
      rows.push(row);
      moreCols = Math.max(moreCols, count - row.length);
    } else moreRows += 1;
    row = [];
    count = 0;
    any = false;
  };
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quoted) {
      if (ch === '"') {
        if (body[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && cell === '') {
      quoted = true;
      any = true;
    } else if (ch === delimiter) {
      endCell();
      any = true;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && body[i + 1] === '\n') i += 1;
      endRow();
    } else {
      cell += ch;
      any = true;
    }
  }
  if (any || cell !== '' || row.length > 0) endRow();
  return { rows, moreRows, moreCols };
}
