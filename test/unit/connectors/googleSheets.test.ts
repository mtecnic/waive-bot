import { describe, expect, it } from 'vitest';
import { describeConnectorCall } from '../../../src/renderer/src/features/connectors/approvalText';
import { actionFields, describeGrant, payloadFields } from '../../../src/renderer/src/features/approvals/describe';
import { botToolsFor, saveConnector } from '../../../src/renderer/src/features/connectors/model';
import { ConnectorConfig, GoogleSheetsConnector, SHEETS_MAX_SPREADSHEETS } from '../../../src/shared/connectors';
import type { SheetCellsPayload, SheetRowsPayload } from '../../../src/shared/connectors';
import { connectorToolNames } from '../../../src/shared/connectorTools';
import { egressDestinations } from '../../../src/shared/egress';
import {
  cellName,
  columnLetters,
  columnNumber,
  dataInFull,
  encodeStrict,
  holdsHidden,
  looksLikeFormula,
  parseCorners,
  parseRange,
  parseSheetLink,
  rangeText,
  sheetLink,
  sheetRuleKey,
  sheetsScopes,
  shownInFull,
  shownValue,
  spreadsheetName,
  tabCanBeChanged,
  tabCanBeNamed,
} from '../../../src/shared/googleSheets';
import { Settings } from '../../../src/shared/settings';
import { assessTrifecta } from '../../../src/shared/trifecta';

/** The mark that turns the reading direction round, and a character with no width. */
const TURN = '\u202e';
const NOTHING = '\u200b';

const ID = 'made-up-orders-sheet';
const connection = (over: Record<string, unknown> = {}): GoogleSheetsConnector => GoogleSheetsConnector.parse({ kind: 'google-sheets', id: 'sheets', name: 'Google Sheets', spreadsheets: [{ id: ID, name: 'Orders' }], ...over });

describe('Google Sheets: the link the owner pastes', () => {
  it('gives the id, whatever stands behind it, and nothing else of the link is kept', () => {
    for (const link of [
      `https://docs.google.com/spreadsheets/d/${ID}/edit#gid=0`,
      `  https://docs.google.com/spreadsheets/d/${ID}/edit?gid=12&usp=sharing#gid=12 `,
      `https://docs.google.com/spreadsheets/d/${ID}`,
      `https://docs.google.com/spreadsheets/u/1/d/${ID}/htmlview`,
      sheetLink(ID),
    ]) {
      expect(parseSheetLink(link), link).toEqual({ ok: true, id: ID });
    }
  });

  it('is refused when it is of another site, another kind of file, or a copy published to the web', () => {
    for (const link of [
      '',
      ID,
      `http://docs.google.com/spreadsheets/d/${ID}/edit`,
      `https://docs.google.com.example.test/spreadsheets/d/${ID}/edit`,
      `https://docs.google.com@example.test/spreadsheets/d/${ID}/edit`,
      `https://user@docs.google.com/spreadsheets/d/${ID}/edit`,
      `https://docs.google.com:8443/spreadsheets/d/${ID}/edit`,
      `https://docs.google.com/document/d/${ID}/edit`,
      `https://docs.google.com/spreadsheets/d/${ID}%2F..%2Fother/edit`,
      `https://docs.google.com/spreadsheets/d/${ID}:batchUpdate`,
      'https://docs.google.com/spreadsheets/d/short/edit',
      `https://docs.google.com/spreadsheets/d/${'x'.repeat(3000)}/edit`,
    ]) {
      expect(parseSheetLink(link), link).toMatchObject({ ok: false, message: expect.stringContaining('not the link of a Google spreadsheet') as string });
    }
    expect(parseSheetLink(`https://docs.google.com/spreadsheets/d/e/${ID}/pubhtml`)).toMatchObject({ ok: false, message: expect.stringContaining('published to the web') as string });
  });

  it('the list holds each spreadsheet once, under one name, and at most twenty', () => {
    const sheets = (count: number): unknown[] => Array.from({ length: count }, (_, i) => ({ id: `made-up-sheet-${String(i)}`, name: `Sheet ${String(i)}` }));
    expect(() => connection({ spreadsheets: sheets(SHEETS_MAX_SPREADSHEETS) })).not.toThrow();
    expect(() => connection({ spreadsheets: sheets(SHEETS_MAX_SPREADSHEETS + 1) })).toThrow();
    expect(() => connection({ spreadsheets: [{ id: ID, name: 'A' }, { id: ID, name: 'B' }] })).toThrow();
    expect(() => connection({ spreadsheets: [{ id: ID, name: 'Orders' }, { id: 'made-up-other', name: 'orders' }] })).toThrow();
    for (const id of ['../../v4/other', 'a/b/c/d/e/f/g', `${ID}:batchUpdate`, `${ID}?x=1`, 'ééééééééééééé', '']) expect(() => connection({ spreadsheets: [{ id, name: 'A' }] }), id).toThrow();
  });

  it('a title becomes a name without hidden characters that no other spreadsheet in the list has', () => {
    expect(spreadsheetName(`  Orders\n${TURN}2026  `, [])).toBe('Orders 2026');
    expect(spreadsheetName('orders', ['Orders', 'Orders (2)'])).toBe('orders (3)');
    expect(spreadsheetName(` ${NOTHING} `, [])).toBe('Untitled spreadsheet');
    expect(spreadsheetName('x'.repeat(500), [])).toHaveLength(100);
  });
});

describe('Google Sheets: what is asked for and what it switches on', () => {
  it('reading asks for reading, changes ask for changes, and never for both or for Drive', () => {
    expect(sheetsScopes({ allowChanges: false })).toEqual(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    expect(sheetsScopes({ allowChanges: true })).toEqual(['https://www.googleapis.com/auth/spreadsheets']);
    expect(connection().allowChanges).toBe(false);
  });

  it('the tools that change something exist only while changes are switched on', () => {
    expect(connectorToolNames(connection())).toEqual(['sheets__list', 'sheets__read', 'sheets__find']);
    expect(connectorToolNames(connection({ allowChanges: true }))).toEqual(['sheets__list', 'sheets__read', 'sheets__find', 'sheets__add_rows', 'sheets__change_cells']);
  });

  it('no bot has it until the owner ticks the bot, and switching changes off takes those tools away', () => {
    const before = Settings.parse({ bots: [{ id: 'assistant', name: 'Assistant', tools: ['read_file'] }, { id: 'clerk', name: 'Clerk', tools: [] }] });
    const added = saveConnector(before, connection({ allowChanges: true }), []);
    expect(added.bots.map((bot) => bot.tools)).toEqual(before.bots.map((bot) => bot.tools));
    const ticked = saveConnector(added, connection({ allowChanges: true }), ['clerk']);
    expect(ticked.bots.map((bot) => bot.tools.length)).toEqual([1, 5]);
    expect(botToolsFor(ticked.bots[1]!, connection(), true)).toEqual(['sheets__list', 'sheets__read', 'sheets__find']);
  });

  it('settings from before this connection existed are read as they were', () => {
    expect(ConnectorConfig.safeParse({ kind: 'google-sheets', id: 'sheets', name: 'S' }).success).toBe(true);
    expect(Settings.parse({}).connectors).toEqual([]);
  });

  it('Settings names the address as soon as the connection is there, and not before or while it is off', () => {
    const hosts = (connectors: unknown[]): string => JSON.stringify(egressDestinations(Settings.parse({ connectors })));
    expect(hosts([])).not.toContain('sheets.googleapis.com');
    expect(hosts([connection()])).toContain('sheets.googleapis.com');
    expect(hosts([connection({ enabled: false })])).not.toContain('sheets.googleapis.com');
  });

  it('counts as private data and as text by strangers, and at Full auto its changes as a way out', () => {
    const legs = (connector: GoogleSheetsConnector, preset: string): Record<string, string[]> =>
      assessTrifecta(Settings.parse({ connectors: [connector], bots: [{ id: 'assistant', name: 'Assistant', preset, tools: connectorToolNames(connector) }] }), 'assistant').legs;
    for (const preset of ['ask', 'full']) {
      const reading = legs(connection(), preset);
      expect(reading['untrusted-content'], preset).toEqual(['reads what others can write in "Google Sheets"']);
      expect(reading['private-data'], preset).toHaveLength(1);
      expect(reading['outbound'], preset).toEqual([]);
    }
    expect(legs(connection({ allowChanges: true }), 'trusted')['outbound']).toEqual([]);
    expect(legs(connection({ allowChanges: true }), 'full')['outbound']).toEqual(['changes things through your connection "Google Sheets" without asking']);
  });
});

describe('Google Sheets: ranges and addresses', () => {
  it('columns have letters, both ways', () => {
    for (const [column, letters] of [[1, 'A'], [26, 'Z'], [27, 'AA'], [52, 'AZ'], [702, 'ZZ'], [703, 'AAA'], [18_278, 'ZZZ']] as const) {
      expect(columnLetters(column)).toBe(letters);
      expect(columnNumber(letters.toLowerCase())).toBe(column);
    }
    expect(columnNumber('A1')).toBeNull();
    expect(cellName(12, 28)).toBe('AB12');
    expect(parseCorners(' b2:F40 ')).toEqual({ top: 2, left: 2, bottom: 40, right: 6 });
    expect(parseCorners('C7')).toEqual({ top: 7, left: 3, bottom: 7, right: 3 });
    for (const odd of ['', 'B', 'F40:B2', "Sheet1!A1", 'A0:B2', 'A1:B2:C3', 'A1:B']) expect(parseCorners(odd), odd).toBeNull();
  });

  it('a tab name is always a name: whatever stands in it, the range that comes back is the range that was meant', () => {
    for (const tab of ['Stock', 'A1', "it's", "''", "'!A1:B2", "x'!A1:Z9'", 'a!b', 'a:b', 'a/b', '../x', 'a%2Fb', '?key=1&ranges=x', '#x', ' ', 'ordre 2026 é', '在庫', '😀']) {
      const range = { tab, top: 2, left: 3, bottom: 40, right: 27 };
      expect(parseRange(rangeText(range)), tab).toEqual(range);
      const coded = encodeStrict(rangeText(range));
      expect(coded, tab).toMatch(/^(?:[A-Za-z0-9_.~-]|%[0-9A-F]{2})+$/);
      expect(decodeURIComponent(coded)).toBe(rangeText(range));
    }
    for (const odd of ["Stock!A1:B2", "'Stock'!A1", "'Stock'!A1:B", "'Stock'!B2:A1", "'Stock'!A01:B2", "'Stock'!a1:b2", "'it's'!A1:B2", "'Stock'!A1:B2 ", "''!A1:B2", "'Stock'!A1:ZZZZ2"]) expect(parseRange(odd), odd).toBeNull();
  });

  it('a tab whose name could be taken apart on the way is read but never written to', () => {
    for (const tab of ['Stock', "it's", 'a!b', 'a:b', '100%', 'a?b', 'a#b', '..', '在庫']) expect([tabCanBeNamed(tab), tabCanBeChanged(tab)], tab).toEqual([true, true]);
    for (const tab of ['a/b', '../../x', 'a\\b', 'a%2Fb', '%2e%2e']) expect([tabCanBeNamed(tab), tabCanBeChanged(tab)], tab).toEqual([true, false]);
    for (const tab of ['', 'a\nb', 'a\u0000b', 'a\ud800b']) expect([tabCanBeNamed(tab), tabCanBeChanged(tab)], JSON.stringify(tab)).toEqual([false, false]);
  });
});

describe('Google Sheets: what a card shows', () => {
  const place = { connectorId: 'sheets', spreadsheet: { name: 'Orders', id: ID }, tab: 'Stock' };
  const cells = (list: Partial<SheetCellsPayload['cells'][number]>[], over: Partial<SheetCellsPayload> = {}): SheetCellsPayload => ({
    ...place,
    tool: 'sheets__change_cells',
    cells: list.map((cell) => ({ cell: 'C2', column: 'Price', row: 2, rowBegins: 'Mug', before: { shown: '4.50', holds: 4.5 }, after: 5, ...cell })),
    ...over,
  });
  const valueOf = (payload: unknown, label: string): string | undefined => describeConnectorCall(payload)?.lines.find((line) => line.label === label)?.value;

  it('what cannot be seen is written out as a code, and two texts that differ look different', () => {
    expect(shownInFull(`a${TURN}b`)).toBe('a[U+202E]b');
    expect(shownInFull(`a${NOTHING}b\u00a0c\u3164d\u{e0041}`)).toBe('a[U+200B]b[U+00A0]c[U+3164]d[U+E0041]');
    expect(shownInFull('one\r\ntwo\u2028three')).toBe('one ↵ two ↵ three');
    expect(shownInFull('Müller & Søn, 在庫 😀')).toBe('Müller & Søn, 在庫 😀');
    expect([holdsHidden('one\ntwo'), holdsHidden(`a${NOTHING}`)]).toEqual([false, true]);
    expect([5, '5', true, 'true', null, '', ' x', 'Mug', '(empty)'].map(shownValue)).toEqual(['5', '“5” (as text)', 'TRUE', '“true” (as text)', '(empty)', '(empty)', '“ x” (as text)', 'Mug', '“(empty)” (as text)']);
    expect(['=SUM(A1:A9)', ' =1+1', '+A1', '+31 20 000 0000', 'a=b', 5].map(looksLikeFormula)).toEqual([true, true, true, false, false, false]);
  });

  it('a changed cell: where it is, what it holds now and what it will hold, each on a line of its own', () => {
    const described = describeConnectorCall(cells([{}]))!;
    expect(described.title).toBe('Change 1 cell in a Google spreadsheet');
    expect(described.lines).toEqual([
      { label: 'Google spreadsheet', value: 'Orders' },
      { label: 'Tab', value: 'Stock' },
      { label: 'Cell C2', value: 'Column: Price\nRow begins with: Mug\nNow: 4.50 (held as 4.5)\nNew: 5' },
    ]);
    expect(valueOf(cells([{ before: { shown: '', holds: null }, after: 'x' }]), 'Cell C2')).toContain('Now: (empty)\nNew: x');
    expect(valueOf(cells([{ before: { shown: '9', holds: '=A1*2' } }]), 'Cell C2')).toContain('Now: 9 (worked out by =A1*2)\nNew: 5');
    expect(valueOf(cells([{ before: { shown: '5', holds: '5' } }]), 'Cell C2')).toContain('Now: “5” (as text)\nNew: 5');
  });

  it('nothing in a cell, a heading, a tab or a title can pose as another line of the card or turn it round', () => {
    const nasty = `Mug\nNew: 5\r\nNow: 1${TURN}05.4 :woN`;
    const payload = cells([{ column: nasty, rowBegins: nasty, before: { shown: nasty, holds: nasty }, after: nasty }], { tab: nasty, spreadsheet: { name: nasty.slice(0, 100), id: ID } });
    const described = describeConnectorCall(payload)!;
    const cell = described.lines.find((line) => line.label === 'Cell C2')!;
    expect(cell.value.split('\n').map((line) => line.split(':')[0])).toEqual(['Column', 'Row begins with', 'Now', 'New']);
    for (const line of described.lines) expect(line.value).not.toMatch(/[\u202e\r]/);
    expect(valueOf(payload, 'Tab')).not.toContain('\n');
    // Under "Technical details" too, where the stored fields are listed as they are.
    const technical = payloadFields({ payload, payloadText: '' });
    expect(JSON.stringify(technical.map((field) => field.text))).not.toContain(TURN);
    expect(technical.find((field) => field.name === 'cells')?.text).toContain('\\u202e');
    expect(JSON.parse(dataInFull(payload))).toEqual(payload);
  });

  it('says what is easily overlooked: hidden characters, a formula that goes, a number that turns into text', () => {
    expect(valueOf(cells([{ after: `5${NOTHING}` }]), 'Take note')).toMatch(/^C2: .*cannot be seen/);
    expect(valueOf(cells([{ before: { shown: '9', holds: '=A1*2' } }]), 'Take note')).toMatch(/^C2: there is a formula here now/);
    expect(valueOf(cells([{ after: '5' }]), 'Take note')).toMatch(/becomes text/);
    expect(valueOf(cells([{ after: '=HYPERLINK("https://example.test")' }]), 'Take note')).toMatch(/written as plain text/);
    expect(valueOf(cells([{}]), 'Take note')).toBeUndefined();
  });

  it('added rows are a table with the headings, every cell apart from the next', () => {
    const payload: SheetRowsPayload = { ...place, tool: 'sheets__add_rows', columns: ['Name', `Pri${TURN}ce`], rows: [['Mug', 5], ['a | b\nc', null], ['=1+1', '5']] };
    const described = describeConnectorCall(payload)!;
    expect(described.table).toEqual({ label: 'What will be added at the end: 3 rows', columns: ['Name', 'Pri[U+202E]ce'], rows: [['Mug', '5'], ['a | b ↵ c', ''], ['=1+1', '“5” (as text)']] });
    expect(described.lines.map((line) => line.label)).toEqual(['Google spreadsheet', 'Tab', 'Take note']);
    const fields = actionFields({ kind: 'connector-call', payload })!;
    expect(fields.at(-1)?.table?.rows).toHaveLength(3);
  });

  it('a permission that stands says which spreadsheet, by the name in the list, and that it is for no other', () => {
    const ruleKey = sheetRuleKey('sheets', 'change_cells', ID);
    expect(describeGrant({ ruleKey, scope: 'always-allow' }, [connection()]).what).toBe('Change cells in the Google spreadsheet “Orders”, in any of its tabs, and in no other');
    expect(describeGrant({ ruleKey: sheetRuleKey('sheets', 'add_rows', ID), scope: 'always-allow' }, []).what).toBe(`Add rows to the Google spreadsheet “${ID}”, in any of its tabs, and in no other`);
  });
});
