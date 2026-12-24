import { SheetCellsPayload, SheetRowsPayload } from '../../../../shared/connectors';
import type { SheetValue } from '../../../../shared/connectors';
import { holdsHidden, looksEmpty, looksLikeFormula, nameInQuotes, shownInFull, shownValue } from '../../../../shared/googleSheets';
import { homeActionWords } from '../../../../shared/homeAssistant';
import type { ApprovalDescription } from '../approvals/describers';

/**
 * The words for a connector call in the approvals inbox. Everything shown is
 * copied from the payload the approval is bound to: the method, the whole
 * address, every header (the app has already put a mask where the sign-in
 * details go; there is no secret in the payload to hide) and the whole body.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const METHOD_WORDS: Record<string, string> = {
  GET: 'Read from',
  HEAD: 'Check',
  POST: 'Send new information to',
  PUT: 'Replace something in',
  PATCH: 'Change something in',
  DELETE: 'Delete something from',
};

/** The body as it will be sent: JSON laid out to be read, or the text itself. */
export function bodyText(body: unknown): string {
  if (typeof body === 'string') return body;
  try {
    return JSON.stringify(body, null, 2) ?? '';
  } catch {
    return String(body);
  }
}

/** Which places a warning is about: all of them, up to a handful by name. */
function places(names: readonly string[]): string {
  return names.length <= 8 ? names.join(', ') : `${names.slice(0, 8).join(', ')} and ${String(names.length - 8)} more`;
}

/** What is easily overlooked in values that will be written. Each line is the app's own; only cell names stand in it. */
function takeNote(cells: readonly { at: string; after: SheetValue | null; before?: SheetCellsPayload['cells'][number]['before'] }[]): string[] {
  const those = (holds: (cell: (typeof cells)[number]) => boolean): string[] => cells.filter(holds).map((cell) => cell.at);
  const notes: string[] = [];
  const say = (found: string[], text: string): void => {
    if (found.length > 0) notes.push(`${places(found)}: ${text}`);
  };
  // A cell is never cleared, but a blank or a character nobody can see does the same to the eye.
  say(those(({ before, after }) => looksEmpty(after) && before !== undefined && before.holds !== null), 'the new text is nothing but blanks or characters that cannot be seen. What stands here now is gone, and the cell will look empty.');
  say(those(({ before, after }) => looksEmpty(after) && (before === undefined || before.holds === null)), 'the new text is nothing but blanks or characters that cannot be seen. The cell will look empty, but it is not.');
  say(those(({ after }) => typeof after === 'string' && holdsHidden(after)), 'the new text holds characters that cannot be seen. They are shown here as codes such as [U+200B].');
  say(those(({ after }) => looksLikeFormula(after)), 'this looks like a formula, but it is written as plain text and works nothing out.');
  say(those(({ before }) => looksLikeFormula(before?.holds ?? null)), 'there is a formula here now. The change replaces it with a fixed value that no longer updates.');
  say(those(({ before, after }) => typeof before?.holds === 'number' && typeof after === 'string'), 'there is a number or a date here now, and it becomes text. Sums and sorting may leave it out.');
  return notes;
}

/** What the spreadsheet displays in a cell, and what is behind it where that is something else (a formula, a plain number). */
function nowWords({ shown, holds }: SheetCellsPayload['cells'][number]['before']): string {
  if (holds === null) return shownValue(shown);
  const formula = looksLikeFormula(holds);
  if (!formula && (typeof holds === 'boolean' ? shownValue(holds) : String(holds)) === shown) return shownValue(holds);
  return `${shown === '' ? '(shows nothing)' : shownInFull(shown)} (${formula ? 'worked out by' : 'held as'} ${typeof holds === 'boolean' ? shownValue(holds) : shownInFull(String(holds))})`;
}

/** Added rows and changed cells of a Google spreadsheet, or null when the payload is neither. */
function describeSheetChange(payload: unknown): ApprovalDescription | null {
  const cells = SheetCellsPayload.safeParse(payload);
  const rows = cells.success ? null : SheetRowsPayload.safeParse(payload);
  const found = cells.success ? cells.data : rows?.success === true ? rows.data : null;
  if (found === null) return null;
  const where: ApprovalDescription['lines'] = [
    { label: 'Google spreadsheet', value: shownInFull(found.spreadsheet.name) },
    { label: 'Tab', value: shownInFull(found.tab) },
  ];
  const noted = (notes: string[]): ApprovalDescription['lines'] => (notes.length > 0 ? [{ label: 'Take note', value: notes.join('\n') }] : []);

  if ('cells' in found) {
    return {
      title: `Change ${String(found.cells.length)} ${found.cells.length === 1 ? 'cell' : 'cells'} in a Google spreadsheet`,
      lines: [
        ...where,
        ...noted(takeNote(found.cells.map((cell) => ({ at: cell.cell, after: cell.after, before: cell.before })))),
        ...found.cells.map(({ cell, column, rowShows, before, after }) => ({
          label: `Cell ${cell}`,
          // One fact per line, each begun by the app's own word: a line break in a cell is shown as a sign and cannot start another.
          value: [`Column: ${shownInFull(column)}`, `Row begins with: ${rowShows.length === 0 ? '(an empty row)' : rowShows.map((text) => nameInQuotes(text, 200)).join(', ')}`, `Now: ${nowWords(before)}`, `New: ${shownValue(after)}`].join('\n'),
        })),
      ],
    };
  }
  const named = found.rows.flatMap((row, r) => row.map((after, c) => ({ at: `new row ${String(r + 1)}, column ${String(c + 1)}`, after })));
  return {
    title: `Add ${String(found.rows.length)} ${found.rows.length === 1 ? 'row' : 'rows'} to a Google spreadsheet`,
    lines: [...where, ...noted(takeNote(named))],
    table: { label: `What will be added at the end: ${String(found.rows.length)} ${found.rows.length === 1 ? 'row' : 'rows'}`, columns: found.columns.map(shownInFull), rows: found.rows.map((row) => row.map((value) => (value === null ? '' : shownValue(value)))) },
  };
}

/**
 * A call to one of the owner's own services that changes something. Null
 * when the payload is not a connector call, so the inbox lists it field by
 * field instead of guessing.
 */
export function describeConnectorCall(payload: unknown): ApprovalDescription | null {
  if (!isRecord(payload)) return null;
  const sheet = describeSheetChange(payload);
  if (sheet !== null) return sheet;
  const { connectorId, tool, method, url, headers } = payload;
  if (typeof connectorId !== 'string' || typeof tool !== 'string' || typeof method !== 'string' || typeof url !== 'string' || !isRecord(headers)) return null;
  if (!Object.values(headers).every((value): value is string => typeof value === 'string')) return null;

  let host = '';
  try {
    host = new URL(url).host;
  } catch {
    // An address that cannot be read is still shown in full below; only the title goes without a host.
  }
  const lines: ApprovalDescription['lines'] = [
    { label: 'Connection', value: connectorId },
    { label: 'Action', value: tool },
    { label: 'Method', value: method },
    { label: 'Address', value: url },
  ];
  const names = Object.keys(headers).sort();
  if (names.length === 0) lines.push({ label: 'Headers', value: 'None' });
  for (const name of names) lines.push({ label: `Header ${name}`, value: String(headers[name]) });
  if (!('body' in payload) || payload['body'] === undefined) lines.push({ label: 'Content sent', value: 'None' });
  const verb = METHOD_WORDS[method.toUpperCase()] ?? `Send a ${method} request to`;
  return {
    // Read from the address and the content below, never from a name the bot or the connection gave.
    title: homeActionWords(url, payload['body']) ?? `${verb} ${host !== '' ? host : 'a connected service'}`,
    lines,
    ...('body' in payload && payload['body'] !== undefined ? { body: bodyText(payload['body']) } : {}),
  };
}
