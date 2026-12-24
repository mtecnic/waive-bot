import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ToolOutput, ToolRunContext } from '../../../src/agent-host/contracts';
import { columnLetters, dateSerial, isOwnWorkbook, sheetNames, writeWorkbook } from '../../../src/agent-host/documents/xlsxWriter';
import type { SheetInput } from '../../../src/agent-host/documents/xlsxWriter';
import { writeSpreadsheetTool } from '../../../src/agent-host/tools/builtin/writeSpreadsheet';
import { RefusedBeforeAsking } from '../../../src/agent-host/tools/refusals';
import { createWorkspaceAccess } from '../../../src/agent-host/workspace/paths';
import { createRevisionStore } from '../../../src/agent-host/workspace/revisions';
import { discordApprovalMessage } from '../../../src/main/approvals/discordWords';
import { runJob } from '../../../src/parser-child/run';
import { serialToDate } from '../../../src/parser-child/xlsx';
import { actionFields } from '../../../src/renderer/src/features/approvals/describe';
import type { ApprovalItem } from '../../../src/shared/approvals';
import { PARSER_LIMITS } from '../../../src/shared/attachments';
import type { SandboxPolicy } from '../../../src/shared/sandbox';
import { buildFixtures } from '../../fixtures/docs/make';
import { NO_SYMLINKS, removeTempDirAsync } from '../../fixtures/platform';

const LEDGER: SheetInput = {
  name: 'Invoices',
  columns: [
    { header: 'Date', type: 'date' },
    { header: 'From' },
    { header: 'Number', type: 'text' },
    { header: 'Net', type: 'money', total: true },
    { header: 'VAT', type: 'percent' },
    { header: 'Paid' },
  ],
  rows: [
    ['2026-03-14', 'Mill Lane & Sons <farm>', '000123', '238.00', 0.21, true],
    ['2026-03-15', 'Corner Books', '7', 0.1, 0.09, false],
    [null, 'line one\nline two', '', 0.2, null, null],
  ],
};

/** The workbook as the app's own reader (a separate piece of code) sees it. */
async function readBack(bytes: Uint8Array): Promise<string> {
  const { reply } = await runJob({ mode: 'extract', sha256: '0'.repeat(64), declaredName: 'x.xlsx' }, new Uint8Array(bytes), PARSER_LIMITS);
  if (!reply.ok || !('text' in reply)) throw new Error(JSON.stringify(reply));
  return reply.text;
}

/** The parts of a zip file the writer made, by name (its local headers state the sizes). */
function partsOf(bytes: Buffer): Map<string, string> {
  const parts = new Map<string, string>();
  for (let at = 0; bytes.readUInt32LE(at) === 0x04034b50; ) {
    const [method, packed, nameLength] = [bytes.readUInt16LE(at + 8), bytes.readUInt32LE(at + 18), bytes.readUInt16LE(at + 26)];
    const data = bytes.subarray(at + 30 + nameLength, at + 30 + nameLength + packed);
    parts.set(bytes.toString('utf8', at + 30, at + 30 + nameLength), (method === 8 ? inflateRawSync(data) : data).toString('utf8'));
    at += 30 + nameLength + packed;
  }
  return parts;
}

describe('the Excel writer', () => {
  it('writes what the app\'s own reader reads back: types, line breaks, special characters and a total with its value', async () => {
    const made = writeWorkbook([LEDGER, { name: 'Empty', columns: [{ header: 'Nothing yet' }], rows: [] }]);
    const text = await readBack(made.bytes);
    expect(text).toContain('## Sheet: Invoices');
    expect(text).toContain('| Date | From | Number | Net | VAT | Paid |');
    expect(text).toContain('| 2026-03-14 | Mill Lane & Sons <farm> | 000123 | 238 | 0.21 | TRUE |');
    expect(text).toMatch(/\| Total \|.*\| 238\.3 \|/);
    expect(text).toContain('## Sheet: Empty');
    expect(made.keptAsText).toEqual([]);
    // The same input gives the same bytes: what was approved is what is written.
    expect(writeWorkbook([LEDGER, { name: 'Empty', columns: [{ header: 'Nothing yet' }], rows: [] }]).bytes.equals(made.bytes)).toBe(true);
  });

  it('never writes a formula that came from outside: such text is text, and marked as text', () => {
    const traps = ['=HYPERLINK("http://a.example.test","x")', '=WEBSERVICE("http://a.example.test")', "=cmd|'/c calc'!A1", '+1+1', '-2+3', '@SUM(A1)', ' =1+1'];
    const parts = partsOf(writeWorkbook([{ name: 'S', columns: [{ header: '=A1' }, { header: 'Net', type: 'money', total: true }], rows: traps.map((trap) => [trap, trap]) }]).bytes);
    const sheet = parts.get('xl/worksheets/sheet1.xml') ?? '';
    // One formula in the file, the app's own sum.
    expect(sheet.match(/<f[ >]/g)).toHaveLength(1);
    expect(sheet).toContain(`<f>SUM(B2:B${String(traps.length + 1)})</f><v>0</v>`);
    expect(sheet.match(/<c r="A\d+" s="8" t="s">/g)).toHaveLength(traps.length);
    expect([...parts.keys()].filter((name) => /externalLink|vba|connections|hyperlink/i.test(name))).toEqual([]);
    expect([...parts.values()].join('')).not.toMatch(/TargetMode="External"|<hyperlink/);
  });

  it('keeps a value that does not fit its column as the text it is, and says which', () => {
    const made = writeWorkbook([{ name: 'S', columns: [{ header: 'When', type: 'date' }, { header: 'Net', type: 'number' }], rows: [['14.3.2026', '1,234.50'], ['2026-02-30', 'n/a'], ['2026-02-28', '-4.5']] }]);
    expect(made.keptAsText).toEqual([
      { sheet: 'S', column: 'When', row: 2, value: '14.3.2026' },
      { sheet: 'S', column: 'Net', row: 2, value: '1,234.50' },
      { sheet: 'S', column: 'When', row: 3, value: '2026-02-30' },
      { sheet: 'S', column: 'Net', row: 3, value: 'n/a' },
    ]);
  });

  it('counts days as Excel does, and leaves dates Excel miscounts alone', () => {
    for (const day of ['1900-03-01', '1999-12-31', '2024-02-29', '2026-12-24']) expect(serialToDate(dateSerial(day) as number, false)).toBe(day);
    expect([dateSerial('1900-02-28'), dateSerial('2025-02-29'), dateSerial('2026-3-1'), dateSerial('today')]).toEqual([null, null, null, null]);
    expect([0, 25, 26, 701, 702].map(columnLetters)).toEqual(['A', 'Z', 'AA', 'ZZ', 'AAA']);
  });

  it('gives sheets names Excel takes, no two alike', () => {
    expect(sheetNames(['Q1/Q2: [x]', 'q1 q2 x', '', 'History', "'a'", 'x'.repeat(40), 'x'.repeat(40)])).toEqual(['Q1 Q2 x', 'q1 q2 x 2', 'Sheet3', 'Sheet4', 'a', 'x'.repeat(31), `${'x'.repeat(29)} 2`]);
  });

  it('drops characters XML cannot hold, and text that looks like a coded character comes back as typed', () => {
    const parts = partsOf(writeWorkbook([{ name: 'S', columns: [{ header: 'H' }], rows: [['a\u0000b\u0008c\ud800d _x0041_ \u{1F600}']] }]).bytes);
    expect(parts.get('xl/sharedStrings.xml')).toContain('>abcd _x005F_x0041_ \u{1F600}</t>');
  });

  it('knows its own files from everybody else\'s', () => {
    expect(isOwnWorkbook(writeWorkbook([LEDGER]).bytes)).toBe(true);
    expect(isOwnWorkbook(buildFixtures()['sample.xlsx'] as Uint8Array)).toBe(false);
    expect(isOwnWorkbook(Buffer.from('<Application>waivebot</Application>'))).toBe(false);
    expect(isOwnWorkbook(new Uint8Array())).toBe(false);
  });
});

describe('write_spreadsheet', () => {
  let base: string;
  let root: string;
  let ctx: ToolRunContext;
  let policy: SandboxPolicy;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'wb-sheet-')));
    root = join(base, 'ws');
    await mkdir(root, { recursive: true });
    policy = {
      botId: 'assistant',
      workspaceRoot: root,
      readablePaths: [],
      writablePaths: [],
      deniedPaths: [join(base, 'appdata')],
      readOnlyPaths: [],
      scratchDir: join(base, 'appdata', 'scratch'),
      stateDir: join(base, 'appdata', 'state'),
      network: { mode: 'off' },
      envAllowlist: [],
      limits: { defaultTimeoutMs: 1000, shellTimeoutMs: 1000, maxTimeoutMs: 1000, maxStdoutBytes: 1000, maxStderrBytes: 1000 },
      preset: 'ask',
    };
    ctx = { botId: 'assistant', taskId: 'task-1', policy, workspace: createWorkspaceAccess(policy) } as unknown as ToolRunContext;
  });
  afterEach(() => removeTempDirAsync(base));

  const args = (path: string, sheets: unknown[] = [LEDGER]): never => writeSpreadsheetTool.schema.parse({ path, sheets }) as never;
  /** Asks, then runs, as the executor does; a refusal before asking is the result. */
  async function call(value: never): Promise<ToolOutput> {
    try {
      await writeSpreadsheetTool.approval?.(value, ctx);
    } catch (err) {
      if (err instanceof RefusedBeforeAsking) return err.output;
      throw err;
    }
    return writeSpreadsheetTool.run(value, ctx);
  }

  it('asks with every cell in the request, writes the file, and says in one line what is in it', async () => {
    const value = args('books/ledger.xlsx');
    const asked = await writeSpreadsheetTool.approval?.(value, ctx);
    expect(asked).toMatchObject({ kind: 'tool-call', action: 'write', ruleKey: 'tool:write_spreadsheet', summary: 'Write the spreadsheet books/ledger.xlsx (3 rows)', alwaysAllowOffered: true, payload: { path: join(root, 'books', 'ledger.xlsx') } });
    expect((asked?.payload as { sheets: unknown }).sheets).toEqual([LEDGER]);
    const out = await writeSpreadsheetTool.run(value, ctx);
    expect(out).toMatchObject({ ok: true, ui: { kind: 'file', path: 'books/ledger.xlsx', change: 'created' } });
    expect(out.modelText).toMatch(/^Created books\/ledger\.xlsx \(Invoices: 3 rows; [\d.]+ KB\)\.$/);
    expect(await readBack(await readFile(join(root, 'books', 'ledger.xlsx')))).toContain('Corner Books');
  });

  it('replaces a workbook it made, and the earlier one can be brought back', async () => {
    await call(args('a.xlsx'));
    const before = await readFile(join(root, 'a.xlsx'));
    const out = await call(args('a.xlsx', [{ name: 'New', columns: [{ header: 'H' }], rows: [['x']] }]));
    expect(out).toMatchObject({ ok: true, ui: { change: 'modified' } });
    expect((await readFile(join(root, 'a.xlsx'))).equals(before)).toBe(false);
    const kept = await createRevisionStore(policy.stateDir, { workspaceRoot: root }).list({});
    expect(kept.length).toBeGreaterThan(0);
  });

  it('never replaces a workbook that another program saved: its formulas and formatting would be gone', async () => {
    const theirs = buildFixtures()['sample.xlsx'] as Uint8Array;
    await writeFile(join(root, 'mine.xlsx'), theirs);
    const out = await call(args('mine.xlsx'));
    expect(out).toMatchObject({ ok: false, status: 'policy_refused' });
    expect(out.modelText).toContain('last saved by another program');
    expect(out.modelText).toContain('new file name');
    expect((await readFile(join(root, 'mine.xlsx'))).equals(Buffer.from(theirs))).toBe(true);
    // Not a workbook at all, whatever its name says: left alone too.
    await writeFile(join(root, 'notes.xlsx'), 'hello');
    expect(await call(args('notes.xlsx'))).toMatchObject({ ok: false });
  });

  it('stays in the folders the bot may change', async () => {
    for (const path of ['../out.xlsx', join(base, 'out.xlsx')]) expect(await call(args(path)), path).toMatchObject({ ok: false, status: 'policy_refused' });
  });

  it.skipIf(NO_SYMLINKS)('does not follow a link out of the folder', async () => {
    await mkdir(join(base, 'elsewhere'));
    await symlink(join(base, 'elsewhere'), join(root, 'link'));
    expect(await call(args('link/out.xlsx'))).toMatchObject({ ok: false, status: 'policy_refused' });
  });

  it('says what is wrong before anybody is asked: another ending, a row too wide, a total of text', async () => {
    expect((await call(args('a.csv'))).modelText).toContain('must end in .xlsx');
    const wide = await call(args('a.xlsx', [{ name: 'S', columns: [{ header: 'A' }], rows: [['1'], ['1', '2']] }]));
    expect(wide).toMatchObject({ ok: false, status: 'invalid_args' });
    expect(wide.modelText).toContain('row 2 has 2 values for 1 column');
    expect((await call(args('a.xlsx', [{ name: 'S', columns: [{ header: 'A', type: 'date', total: true }], rows: [] }]))).modelText).toContain('its type must be number or money');
  });

  it('tells the bot which values a total leaves out', async () => {
    const out = await call(args('a.xlsx', [{ name: 'S', columns: [{ header: 'Net', type: 'money', total: true }], rows: [['1.50'], ['EUR 7'], ['2']] }]));
    expect(out.ok).toBe(true);
    expect(out.modelText).toContain('1 value did not fit the type of the column and was written as text, which a total leaves out:\n- S, row 3, Net: "EUR 7"');
  });

  it('shows the owner the whole table, and on Discord only the path', () => {
    const item = { id: 'a1', kind: 'tool-call', action: 'write', tool: 'write_spreadsheet', botId: 'assistant', botName: 'Office helper', summary: 'Write the spreadsheet ledger.xlsx (3 rows)', ruleKey: 'tool:write_spreadsheet', alwaysAllowOffered: true, payload: { tool: 'write_spreadsheet', path: '/shop/ledger.xlsx', sheets: [LEDGER] }, sessionId: 's1' } as unknown as ApprovalItem;
    const fields = actionFields(item, {});
    expect(fields?.map((field) => field.label)).toEqual(['File', 'What will be written: \u201cInvoices\u201d, 3 rows']);
    const table = fields?.[1]?.text ?? '';
    for (const value of ['Mill Lane & Sons <farm>', '000123', '238.00', '0.21', 'line one \u21b5 line two', 'Below it, a total of: Net']) expect(table).toContain(value);
    const message = discordApprovalMessage(item).content;
    expect(message).toContain('write an Excel file');
    expect(message).toContain('/shop/ledger.xlsx');
    expect(message).toContain('What would be written is not shown here.');
    expect(message).not.toContain('Corner Books');
  });
});
