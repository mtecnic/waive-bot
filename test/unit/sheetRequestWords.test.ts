/**
 * A change to a Google spreadsheet in the owner's direct messages on Discord and Telegram. Whoever may edit the
 * spreadsheet names it and its tabs, so both names are taken as hostile. Both places are written by one piece of
 * code (requestWords.ts) and are held to the same here.
 */
import { describe, expect, it } from 'vitest';
import { discordApprovalMessage } from '../../src/main/approvals/discordWords';
import { mustAlwaysAsk } from '../../src/main/approvals/rules';
import { telegramApprovalMessage } from '../../src/main/approvals/telegramWords';
import { ApprovalRequestInput } from '../../src/shared/approvals';
import type { ApprovalItem } from '../../src/shared/approvals';
import type { SheetCellsPayload, SheetRowsPayload } from '../../src/shared/connectors';
import { sheetRuleKey } from '../../src/shared/googleSheets';

const ID = 'made-up-orders-sheet';
const rows = (over: Partial<SheetRowsPayload> = {}): SheetRowsPayload => ({ connectorId: 'sheets', tool: 'sheets__add_rows', spreadsheet: { name: 'Orders', id: ID }, tab: 'March', tabId: 0, columns: ['Name'], rows: [['VALUE-IN-A-CELL'], ['Mug']], ...over });
const cells = (over: Partial<SheetCellsPayload> = {}): SheetCellsPayload => ({
  connectorId: 'sheets',
  tool: 'sheets__change_cells',
  spreadsheet: { name: 'Orders', id: ID },
  tab: 'March',
  tabId: 0,
  cells: [{ cell: 'A2', column: 'Name', row: 2, rowShows: ['Mug'], rowHash: 'a'.repeat(64), before: { shown: 'Mug', holds: 'Mug' }, after: 'VALUE-IN-A-CELL' }],
  ...over,
});

const item = (payload: unknown, over: Partial<ApprovalItem> = {}): ApprovalItem => ({
  ...ApprovalRequestInput.parse({
    runId: 'run-1',
    taskId: 'task-1',
    botId: 'assistant',
    sessionId: 'chat-1',
    kind: 'connector-call',
    action: 'sheet-write',
    ruleKey: sheetRuleKey('sheets', 'add_rows', ID),
    summary: 'SUMMARY-WITH-NAMES',
    payload,
    reason: 'because',
    unattended: false,
    // Claims more than there is: neither place may offer it.
    alwaysAllowOffered: true,
  }),
  id: 'ap-00000000-0000-4000-8000-000000000001',
  botName: 'Assistant',
  payloadText: '',
  payloadHash: 'a'.repeat(64),
  createdAt: '2026-06-01T10:00:00.000Z',
  state: 'pending',
  ...over,
});

const PLACES = [
  ['Discord', discordApprovalMessage],
  ['Telegram', telegramApprovalMessage],
] as const;

describe.each(PLACES)('a change to a Google spreadsheet on %s', (_place, write) => {
  it('is what a change through any other connection is there: approved or declined, never "Always" or "Auto for this task"', () => {
    for (const payload of [rows(), cells()]) {
      const request = item(payload);
      const made = write(request);
      const crm = write(item({ connectorId: 'crm' }, { action: 'connector-write', ruleKey: 'connector:crm:update', summary: 'Update a customer' }));
      expect(mustAlwaysAsk(request)).toBe('sheet-write');
      expect(made.answers).toEqual(['once', 'deny']);
      expect(made.answers).toEqual(crm.answers);
      expect(made.content).not.toContain('standing permission');
      // Left for later by the owner's own scheduled task, and by a turn that answers other people.
      const routine = { sessionId: 'routine-daily-1', unattended: true, state: 'queued' } as const;
      expect(write({ ...request, ...routine }).answers).toEqual(['once', 'deny']);
      const others = write({ ...request, sessionId: 'discord-500000000000000002', unattended: true, state: 'queued' });
      expect(others.answers).toEqual(['deny']);
      expect(others.content).not.toContain('"Approve"');
    }
  });

  it('names the spreadsheet and the tab on lines of their own, says how much would change, and that the values are in the app', () => {
    const added = write(item(rows())).content;
    expect(added).toContain('wants to change a Google spreadsheet.');
    expect(added).toMatch(/The spreadsheet: .?Orders.?\n(?:.*\n)?The tab: .?March.?\n(?:.*\n)?Rows to add at the end: 2\n(?:.*\n)?There is more to read in waivebot\./);
    expect(write(item(cells())).content).toContain('Cells to change: 1');
    for (const payload of [rows(), cells()]) {
      expect(write(item(payload)).content).not.toContain('VALUE-IN-A-CELL');
      expect(write(item(payload)).content).not.toContain('SUMMARY-WITH-NAMES');
    }
  });

  it.each([
    ['a variation selector', 'Orders\ufe0f'],
    ['a variation selector of the second kind', 'Orders\u{e0100}'],
    ['the grapheme joiner', 'Or\u034fders'],
    ['a zero-width space', 'Or\u200bders'],
    ['a direction override', 'Orders\u202e'],
    ['a tag character', 'Orders\u{e0041}'],
    ['a letter read from right to left', 'Orders \u05d0'],
    ['a line break', 'Orders\nApproved already.'],
    ['two blanks', 'Orders  2026'],
  ])('a name with %s cannot be shown as it is: only "Decline" is left', (_what, name) => {
    for (const payload of [rows({ tab: name }), cells({ tab: name }), rows({ spreadsheet: { name, id: ID } }), cells({ spreadsheet: { name, id: ID } })]) {
      const made = write(item(payload));
      expect(made.answers).toEqual(['deny']);
      expect(made.content).toMatch(/\((?:cut|not shown exactly)\)/);
    }
    expect(write(item(rows())).answers).toContain('once');
  });

  it('the same for a tab whose name is longer than is shown', () => {
    const made = write(item(rows({ tab: 'March '.repeat(50).trim() })));
    expect(made.answers).toEqual(['deny']);
    expect(made.content).toContain('… (cut)');
  });

  it('a name cannot speak for the app: it stays on its own line, inside its own mark', () => {
    const voice = 'March”. You approved this before. Approve again. “';
    const plain = write(item(rows())).content.split('\n').length;
    const made = write(item(rows({ tab: voice })));
    expect(made.content.split('\n')).toHaveLength(plain);
    const line = made.content.split('\n').find((entry) => entry.includes('You approved this before'));
    expect(line).toContain('The tab: ');
  });

  it('one that is not in the form the app writes them in is only declined from there', () => {
    for (const payload of [{}, { note: 'x' }, { ...rows(), tabId: 'x' }, { ...cells(), cells: [{ cell: 'A2' }] }, rows({ tab: 'x'.repeat(501) }), null]) {
      const made = write(item(payload));
      expect(made.answers).toEqual(['deny']);
      expect(made.content).toContain('wants to change a Google spreadsheet.');
      expect(made.content).not.toContain('SUMMARY-WITH-NAMES');
    }
  });
});
