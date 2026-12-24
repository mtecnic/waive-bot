import { createHash } from 'node:crypto';
import { lstat, mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { ApprovalDescriptor, ToolOutput, ToolSpec } from '../../contracts';
import { COLUMN_TYPES, isOwnWorkbook, writeWorkbook } from '../../documents/xlsxWriter';
import type { Workbook } from '../../documents/xlsxWriter';
import { createRevisionStore, writeFileAtomic } from '../../workspace/revisions';
import { withFileLock } from '../../workspace/writeLock';
import { PERMANENT_NOTE, REFUSAL_PREFIX, RefusedBeforeAsking, refusalText } from '../refusals';
import { formatSize } from './files';

/**
 * write_spreadsheet: an Excel file from columns and rows the bot sends. The
 * app makes the workbook (documents/xlsxWriter.ts), so a bot cannot put a
 * formula, a link or a macro into one. The power is that of write_file:
 * files in the folders the bot may change, with the earlier version kept.
 */

const MAX_SHEETS = 20;
const MAX_COLUMNS = 100;
const MAX_ROWS = 20_000;

const Column = z.object({
  header: z.string().min(1).max(200).describe('The heading'),
  type: z.enum(COLUMN_TYPES).optional().describe('money: two decimals. date: values as 2026-03-14. percent: 0.21 shows as 21.0%. text: keeps leading zeros. Leave out for mixed values.'),
  total: z.boolean().optional().describe('Add the sum of a number or money column in a last row'),
});
const Sheet = z.object({
  name: z.string().min(1).max(100).describe('The name on the tab'),
  columns: z.array(Column).min(1).max(MAX_COLUMNS),
  rows: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(MAX_COLUMNS)).max(MAX_ROWS).describe('One list per row, in the order of the columns. Numbers without currency signs or thousands separators.'),
});
const SpreadsheetArgs = z.object({
  path: z.string().min(1).max(4096).describe('Where to write it, inside the workspace. Ends in .xlsx'),
  sheets: z.array(Sheet).min(1).max(MAX_SHEETS),
});
type SpreadsheetArgs = z.infer<typeof SpreadsheetArgs>;

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
const refused = (text: string, summary: string): ToolOutput => ({ ok: false, status: 'policy_refused', modelText: text, summary, meta: { spillExempt: true } });
const plural = (count: number, one: string): string => `${String(count)} ${one}${count === 1 ? '' : 's'}`;

/** What is wrong with the arguments that the schema cannot say, in words the model can act on; null when nothing is. */
function problemWith(args: SpreadsheetArgs): string | null {
  if (!/\.xlsx$/i.test(args.path)) return 'The path must end in .xlsx. For a CSV or text file use write_file.';
  for (const sheet of args.sheets) {
    const wide = sheet.rows.findIndex((row) => row.length > sheet.columns.length);
    if (wide !== -1) return `In sheet "${sheet.name}", row ${String(wide + 1)} has ${plural(sheet.rows[wide]?.length ?? 0, 'value')} for ${plural(sheet.columns.length, 'column')}. Send one value per column, in order, and null for an empty cell.`;
    const adds = sheet.columns.find((column) => column.total === true && column.type !== 'number' && column.type !== 'money');
    if (adds !== undefined) return `The column "${adds.header}" in sheet "${sheet.name}" asks for a total, so its type must be number or money.`;
  }
  return null;
}

const NOT_OURS =
  `${REFUSAL_PREFIX}There is already a workbook with this name that was last saved by another program. Writing it again would lose its formulas, formatting and charts, so it was left alone. ${PERMANENT_NOTE} ` +
  'Write to a new file name instead, and say so in your reply.';

/** The first bytes of a file, enough to see who saved it. */
async function startOf(abs: string): Promise<Uint8Array> {
  const file = await open(abs, 'r');
  try {
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await file.read(buffer, 0, buffer.byteLength, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

const contentsOf = (args: SpreadsheetArgs, made: Workbook): string => args.sheets.map((sheet, i) => `${made.sheetNames[i] ?? sheet.name}: ${plural(sheet.rows.length, 'row')}`).join(', ');

export const writeSpreadsheetTool: ToolSpec<SpreadsheetArgs> = {
  name: 'write_spreadsheet',
  description:
    'Create an Excel file (.xlsx) from columns and rows, with headings, filters and optional totals. It replaces the whole file, so to add rows to one you made, read it with read_document first and send everything again. ' +
    'It cannot hold formulas: a value that starts with "=" is written as text. It never replaces a workbook that was saved by another program.',
  category: 'files',
  effect: 'write',
  schema: SpreadsheetArgs,
  timeoutMs: 60_000,
  maxInputBytes: 4_000_000,
  maxOutputBytes: 8_000,
  network: 'none',
  contentKind: 'other',
  sequenceKeys: (args) => [`file:${args.path.replace(/\\/g, '/').replace(/^\.\//, '')}`],

  async approval(args, ctx): Promise<ApprovalDescriptor | null> {
    const problem = problemWith(args);
    if (problem !== null) throw new RefusedBeforeAsking({ ok: false, status: 'invalid_args', modelText: problem, summary: 'Not written: the rows do not fit the columns', meta: { spillExempt: true } });
    const resolved = await ctx.workspace.resolve(args.path, 'write');
    if (!resolved.ok) throw new RefusedBeforeAsking(refused(resolved.refusal, 'Not written: that location cannot be used'));
    const rows = args.sheets.reduce((sum, sheet) => sum + sheet.rows.length, 0);
    return {
      kind: 'tool-call',
      action: 'write',
      ruleKey: 'tool:write_spreadsheet',
      summary: `Write the spreadsheet ${resolved.rel} (${args.sheets.length > 1 ? `${plural(args.sheets.length, 'sheet')}, ` : ''}${plural(rows, 'row')})`,
      // Every cell: the approval is for exactly these sheets in exactly this file.
      payload: { tool: 'write_spreadsheet', path: resolved.abs, sheets: args.sheets },
      reason: 'The bot wants to create or replace this Excel file. If the bot made one there before, that version is kept so the write can be undone.',
      alwaysAllowOffered: true,
    };
  },

  async run(args, ctx): Promise<ToolOutput> {
    const problem = problemWith(args);
    if (problem !== null) return { ok: false, status: 'invalid_args', modelText: problem, summary: 'Not written: the rows do not fit the columns' };
    const resolved = await ctx.workspace.resolve(args.path, 'write');
    if (!resolved.ok) return refused(resolved.refusal, 'Not written: that location cannot be used');
    const { abs, rel } = resolved;

    // The lock covers the whole operation: looking at what is there, keeping it for undo, and the write.
    return withFileLock(abs, async (): Promise<ToolOutput> => {
      const stat = await lstat(abs).catch(() => null);
      if (stat !== null && stat.isDirectory()) return { ok: false, modelText: refusalText('isDirectory'), summary: `Not written: ${rel} is a folder` };
      if (stat !== null && stat.size > 0 && !isOwnWorkbook(await startOf(abs))) return refused(NOT_OURS, `Not written: ${rel} was saved by another program`);

      const made = writeWorkbook(args.sheets);
      const revisions = createRevisionStore(ctx.policy.stateDir, { workspaceRoot: ctx.policy.workspaceRoot });
      try {
        await revisions.checkpoint(abs, ctx.taskId);
      } catch {
        return {
          ok: false,
          modelText: `${REFUSAL_PREFIX}The file that is there now could not be kept for undo, so it was not replaced. ${PERMANENT_NOTE} Write to a new file name instead, and say so in your reply.`,
          summary: `Not written: no undo copy could be kept for ${rel}`,
        };
      }
      await mkdir(dirname(abs), { recursive: true });
      await writeFileAtomic(abs, made.bytes, stat !== null ? stat.mode & 0o777 : undefined);

      const size = formatSize(made.bytes.byteLength);
      const lines = [`${stat === null ? 'Created' : 'Replaced'} ${rel} (${contentsOf(args, made)}; ${size}).`];
      if (made.keptAsText.length > 0) {
        // A total over a column with text in it leaves those cells out, so the bot has to know which they are.
        const shown = made.keptAsText.slice(0, 10).map((cell) => `${cell.sheet}, row ${String(cell.row)}, ${cell.column}: ${JSON.stringify(cell.value.slice(0, 60))}`);
        lines.push(
          `${plural(made.keptAsText.length, 'value')} did not fit the type of the column and ${made.keptAsText.length === 1 ? 'was' : 'were'} written as text, which a total leaves out:`,
          ...shown.map((line) => `- ${line}`),
          ...(made.keptAsText.length > shown.length ? [`- and ${String(made.keptAsText.length - shown.length)} more`] : []),
        );
      }
      return {
        ok: true,
        modelText: lines.join('\n'),
        summary: `${stat === null ? 'Created' : 'Replaced'} ${rel} (${size})`,
        ui: { kind: 'file', path: rel, change: stat === null ? 'created' : 'modified', bytes: made.bytes.byteLength },
        meta: { written: [abs], contentHash: sha256(made.bytes), spillExempt: true },
      };
    });
  },
};
