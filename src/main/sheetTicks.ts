import type { ApprovalRequestInput } from '../shared/approvals';
import type { AuditInput } from '../shared/audit';
import type { BotDefinition } from '../shared/bots';
import { canonicalJson } from '../shared/canonical';
import type { GoogleSheetsConnector } from '../shared/connectors';
import { SheetRowsPayload } from '../shared/connectors';
import { connectorToolName, SHEETS_TOOL_ADD_ROWS } from '../shared/connectorTools';
import { needsALook, sheetRuleKey } from '../shared/googleSheets';
import type { Settings } from '../shared/settings';

/**
 * The owner's tick "Bots may add rows here without asking", for one Google
 * spreadsheet (`addRowsUnasked` in shared/connectors.ts). Everything that
 * decides about it is in this file and runs in the main process:
 *
 * - `keepSheetTicks` holds every save of the settings to one rule: a save
 *   may leave a tick as it was or end it, and never set one. It is applied
 *   where all saves pass (settingsStore.ts), so it holds for the page, an
 *   import, an add-on package, a workflow and whatever is written next. The
 *   one way past it is `SettingsStore.tickSheet`, which is called for the
 *   owner's click on the connection's page and for nothing else.
 * - `sheetTickFor` says whether a request is what was ticked: rows added,
 *   and nothing else, to that spreadsheet, by a bot that may use that tool,
 *   with no value in them that the card would warn about. The inbox asks it
 *   (approvals/inbox.ts), when the request comes in and again when the yes
 *   is used; no other place answers by it. How many rows a day go through
 *   this way is counted there as well (approvals/sheetRowCount.ts).
 *
 * Nothing in a request, a cell, a file or a message takes part: a request is
 * compared with the settings, and what does not fit them exactly asks.
 */

export interface SheetTick {
  connectorId: string;
  spreadsheetId: string;
}

/** The tick that covers a request, and how many rows that request adds. */
export interface TickedRows extends SheetTick {
  rows: number;
}

const keyOf = (tick: SheetTick): string => `${tick.connectorId}:${tick.spreadsheetId}`;

const sheetsIn = (settings: Settings, connectorId: string): GoogleSheetsConnector | undefined =>
  settings.connectors.find((entry): entry is GoogleSheetsConnector => entry.id === connectorId && entry.kind === 'google-sheets');

/** The ticks in force. A tick of a connection where changes are off is none, whatever the file says. */
export function sheetTicks(settings: Settings): SheetTick[] {
  return settings.connectors.flatMap((connector) =>
    connector.kind === 'google-sheets' && connector.allowChanges
      ? connector.spreadsheets.flatMap((sheet) => (sheet.addRowsUnasked === true ? [{ connectorId: connector.id, spreadsheetId: sheet.id }] : []))
      : [],
  );
}

/** `wanted`, without every tick that was not in force before. `ticked` is the one the owner has just set on the page. */
export function keepSheetTicks(current: Settings, wanted: Settings, ticked?: SheetTick): Settings {
  const standing = new Set([...sheetTicks(current), ...(ticked !== undefined ? [ticked] : [])].map(keyOf));
  let ended = false;
  const connectors = wanted.connectors.map((connector) => {
    if (connector.kind !== 'google-sheets') return connector;
    const spreadsheets = connector.spreadsheets.map((sheet) => {
      if (sheet.addRowsUnasked === undefined || (sheet.addRowsUnasked && connector.allowChanges && standing.has(keyOf({ connectorId: connector.id, spreadsheetId: sheet.id })))) return sheet;
      const { addRowsUnasked: _ended, ...rest } = sheet;
      ended = true;
      return rest;
    });
    return { ...connector, spreadsheets };
  });
  return ended ? { ...wanted, connectors } : wanted;
}

/** The settings with one tick set, or null where there is nothing to tick: no such spreadsheet, or changes are off. */
export function withSheetTick(settings: Settings, tick: SheetTick): Settings | null {
  const connector = sheetsIn(settings, tick.connectorId);
  if (connector === undefined || !connector.allowChanges || !connector.spreadsheets.some((sheet) => sheet.id === tick.spreadsheetId)) return null;
  return onSheets(settings, tick.connectorId, (sheet) => (sheet.id === tick.spreadsheetId ? { ...sheet, addRowsUnasked: true } : sheet));
}

/** The settings without the ticks of one connection, or without the one of `spreadsheetId`. */
export function withoutSheetTicks(settings: Settings, connectorId: string, spreadsheetId?: string): Settings {
  return onSheets(settings, connectorId, (sheet) => {
    if (sheet.addRowsUnasked === undefined || (spreadsheetId !== undefined && sheet.id !== spreadsheetId)) return sheet;
    const { addRowsUnasked: _ended, ...rest } = sheet;
    return rest;
  });
}

function onSheets(settings: Settings, connectorId: string, change: (sheet: GoogleSheetsConnector['spreadsheets'][number]) => GoogleSheetsConnector['spreadsheets'][number]): Settings {
  return {
    ...settings,
    connectors: settings.connectors.map((connector) => (connector.id === connectorId && connector.kind === 'google-sheets' ? { ...connector, spreadsheets: connector.spreadsheets.map(change) } : connector)),
  };
}

/**
 * The tick that covers this request, or null: then it is judged like any
 * other change. `askers` are the bot that asks and, for work on a goal, every
 * bot above it: each of them has to have the tool, so that no bot lends
 * another what it was not given. A row the card would warn about (what looks
 * like a formula, characters nobody can see, a cell of blanks) is not covered:
 * the owner is asked, and sees the warning.
 *
 * Whose request it is (a run of the owner's, or a turn that answers other
 * people) is not decided here: see the inbox.
 */
export function sheetTickFor(request: Pick<ApprovalRequestInput, 'kind' | 'action' | 'ruleKey' | 'payload'>, settings: Settings, askers: readonly Pick<BotDefinition, 'tools' | 'chatOnly'>[]): TickedRows | null {
  if (request.kind !== 'connector-call' || request.action !== 'sheet-write') return null;
  const parsed = SheetRowsPayload.safeParse(request.payload);
  // Rows and not a word more: a payload that holds anything else (changed cells, say) is not what was ticked.
  if (!parsed.success || canonicalJson(parsed.data) !== canonicalJson(request.payload)) return null;
  const { connectorId, tool, spreadsheet, rows } = parsed.data;
  const connector = sheetsIn(settings, connectorId);
  if (connector === undefined || !connector.enabled || rows.length === 0) return null;
  const addRows = connectorToolName(connectorId, SHEETS_TOOL_ADD_ROWS);
  if (tool !== addRows || request.ruleKey !== sheetRuleKey(connectorId, SHEETS_TOOL_ADD_ROWS, spreadsheet.id)) return null;
  const tick = sheetTicks(settings).find((entry) => entry.connectorId === connectorId && entry.spreadsheetId === spreadsheet.id);
  if (tick === undefined || askers.length === 0 || !askers.every((bot) => !bot.chatOnly && bot.tools.includes(addRows))) return null;
  if (rows.some((row) => row.some(needsALook))) return null;
  return { ...tick, rows: rows.length };
}

/** The activity-log lines for ticks that were set or ended by a change of the settings. Ids only. */
export function sheetTickChanges(before: Settings, after: Settings): AuditInput[] {
  const was = sheetTicks(before);
  const is = sheetTicks(after);
  const has = (list: readonly SheetTick[], tick: SheetTick): boolean => list.some((entry) => keyOf(entry) === keyOf(tick));
  const line = (tick: SheetTick, status: 'switched-on' | 'ended', detail: string): AuditInput => ({
    kind: 'grant',
    action: 'sheet-rows-unasked',
    status,
    resource: `connector ${tick.connectorId}`,
    detail: `spreadsheet ${tick.spreadsheetId}; ${detail}`,
  });
  const why = (tick: SheetTick): string => {
    const connector = sheetsIn(after, tick.connectorId);
    if (connector === undefined) return 'connection-removed';
    if (!connector.allowChanges) return 'changes-switched-off';
    return connector.spreadsheets.some((sheet) => sheet.id === tick.spreadsheetId) ? 'taken-back' : 'spreadsheet-off-the-list';
  };
  return [
    ...is.filter((tick) => !has(was, tick)).map((tick) => line(tick, 'switched-on', 'the owner ticked it on the connection\u2019s page')),
    ...was.filter((tick) => !has(is, tick)).map((tick) => line(tick, 'ended', why(tick))),
  ];
}
