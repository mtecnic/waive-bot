import type { TableCaps } from './blocks';
import { TableBuilder } from './blocks';
import type { Budget } from './budget';

const CANDIDATES = [',', ';', '\t', '|'] as const;
const SAMPLE_LINES = 20;

/** How often `delimiter` appears in a line outside quotes. */
function countOutsideQuotes(line: string, delimiter: string): number {
  let count = 0;
  let quoted = false;
  for (const char of line) {
    if (char === '"') quoted = !quoted;
    else if (char === delimiter && !quoted) count += 1;
  }
  return count;
}

/**
 * The separator of a delimited file: the candidate that splits the most of
 * the first lines into the same number of fields. A file exported in much of
 * Europe uses ";" because "," is the decimal mark there.
 */
export function detectDelimiter(text: string): string {
  const lines = text.split('\n', SAMPLE_LINES + 1).slice(0, SAMPLE_LINES).filter((line) => line.trim() !== '');
  let best: { delimiter: string; agreeing: number; fields: number } = { delimiter: ',', agreeing: 0, fields: 0 };
  for (const delimiter of CANDIDATES) {
    const tally = new Map<number, number>();
    for (const line of lines) {
      const count = countOutsideQuotes(line, delimiter);
      if (count > 0) tally.set(count, (tally.get(count) ?? 0) + 1);
    }
    for (const [fields, agreeing] of tally) {
      if (agreeing > best.agreeing || (agreeing === best.agreeing && fields > best.fields)) best = { delimiter, agreeing, fields };
    }
  }
  return best.delimiter;
}

/** Reads delimited text with the usual quoting: a field in double quotes may hold the separator, line breaks and "" for a quote. */
export function readDelimited(text: string, delimiter: string, caps: TableCaps, budget: Budget): TableBuilder {
  const builder = new TableBuilder(caps);
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let rows = 0;
  const endRow = (): void => {
    row.push(field);
    field = '';
    builder.add(row);
    row = [];
    rows += 1;
    if (rows % 1000 === 0) budget.check();
  };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += char;
    } else if (char === '"' && field === '') quoted = true;
    else if (char === delimiter) {
      row.push(field);
      field = '';
    } else if (char === '\n') endRow();
    else field += char;
  }
  if (field !== '' || row.length > 0) endRow();
  return builder;
}
