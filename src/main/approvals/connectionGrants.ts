import { calendarOfRuleKey, placeKey } from '../../agent-host/calendar/ruleKey';
import type { ConnectorConfig } from '../../shared/connectors';
import { dbTarget, SHEETS_CHANGE_TOOLS } from '../../shared/connectorTools';
import { davCalendars } from '../../shared/dav';
import { sheetRuleKey } from '../../shared/googleSheets';
import type { Settings } from '../../shared/settings';
import type { SettingsSource } from '../botSecrets';
import type { ApprovalInbox } from './inbox';
import type { ConnectionGone } from './rules';
import { connectionOfRuleKey } from './rules';

/**
 * Takes back what the owner allowed for a connection when that connection is removed or its address changes.
 *
 * A permission names a connection by its id, and an id is free again the moment its connection is removed: the
 * next one with the same name gets the same id. Without this, "Always" for the lights of one home would answer
 * for whatever is set up under that name afterwards. It is done here, where every saved change of the settings
 * passes, and not by the page that removes a connection: the page is only one of the ways a change comes about.
 */

/** Where a connection leads. A connection with another place is, for the owner's yes, another connection. */
function placeOf(connector: ConnectorConfig): string {
  // A shared folder is part of what each request shows, and adding one takes nothing away from the others.
  if (connector.kind === 'files') return 'files';
  // Its address is fixed. Which spreadsheets it reaches is part of each permission's own key; see `sheetKeys`.
  if (connector.kind === 'google-sheets') return 'google-sheets';
  if (connector.kind === 'quickbooks') return `quickbooks|${connector.books}`;
  // Behind a tunnel the same address is another machine when the tunnel ends somewhere else.
  const tunnel = connector.tunnel === undefined ? '' : `${connector.tunnel.host.toLowerCase()}:${connector.tunnel.port}`;
  return connector.kind === 'database' ? `database|${dbTarget(connector)}|${tunnel}` : `http-api|${connector.baseUrl}|${tunnel}`;
}

/** Every permission a Google Sheets connection can still carry: one per kind of change and spreadsheet, and none while changes are off. */
function sheetKeys(settings: Settings): Map<string, ReadonlySet<string>> {
  return new Map(
    settings.connectors.flatMap((connector) =>
      connector.kind !== 'google-sheets'
        ? []
        : [[connector.id, new Set(connector.allowChanges ? connector.spreadsheets.flatMap((sheet) => SHEETS_CHANGE_TOOLS.map((tool) => sheetRuleKey(connector.id, tool, sheet.id))) : [])] as const],
    ),
  );
}

const placesOf = (settings: Settings): Map<string, string> => new Map(settings.connectors.map((connector) => [connector.id, placeOf(connector)]));

/** Follows the settings from now on. Returns the way to stop. Call it once the inbox has read its files. */
export function forgetWithConnections(store: SettingsSource, inbox: Pick<ApprovalInbox, 'forgetConnection' | 'grants' | 'list'>): () => void {
  const forget = (id: string, why: ConnectionGone, only?: (ruleKey: string, scope?: string) => boolean): void => {
    inbox.forgetConnection(id, why, only).catch((err: unknown) => console.error('[approvals] could not withdraw the permissions of a connection', err instanceof Error ? err.name : typeof err));
  };
  let before = placesOf(store.get());
  // What an earlier version left behind for a connection that is long gone.
  const named = new Set([...inbox.grants(), ...inbox.list()].map((entry) => connectionOfRuleKey(entry.ruleKey)));
  for (const id of named) if (id !== null && !before.has(id)) forget(id, 'connection-removed');
  const forgetSheets = (settings: Settings): void => {
    const waiting = [...inbox.grants(), ...inbox.list()].map((entry) => entry.ruleKey);
    for (const [id, keys] of sheetKeys(settings)) {
      const left = (ruleKey: string): boolean => !keys.has(ruleKey);
      if (waiting.some((ruleKey) => connectionOfRuleKey(ruleKey) === id && left(ruleKey))) forget(id, 'connection-narrowed', left);
      // An early build offered "Always" for a change to a spreadsheet. None is given any more and none is honoured
      // (`mustAlwaysAsk`); one that is still in the file is taken out, so that the Approvals page lists nothing that means nothing.
      if (inbox.grants().some((grant) => connectionOfRuleKey(grant.ruleKey) === id && grant.scope === 'always-allow')) forget(id, 'not-given-any-more', (_ruleKey, scope) => scope === 'always-allow');
    }
  };
  forgetSheets(store.get());
  return store.onChange((settings) => {
    forgetSheets(settings);
    const now = placesOf(settings);
    for (const [id, place] of before) {
      const next = now.get(id);
      if (next === undefined) forget(id, 'connection-removed');
      else if (next !== place) forget(id, 'connection-moved');
    }
    before = now;
  });
}

/** Whether a rule key is about a calendar that bots cannot use any more: its mailbox is gone, or it is not among the chosen ones. */
export function calendarIsGone(settings: Settings, ruleKey: string): boolean {
  const about = calendarOfRuleKey(ruleKey);
  if (about === null) return false;
  const mailbox = settings.mail.mailboxes.find((entry) => entry.id === about.mailboxId);
  if (mailbox === undefined) return true;
  // The calendar of a signed-in mailbox is the one it has. A key without a calendar on a password mailbox names none.
  if (mailbox.provider !== 'imap') return about.place !== undefined;
  return !davCalendars(mailbox).some((calendar) => placeKey(calendar.href) === about.place);
}

/**
 * The same for calendars: an "Always" for adding entries goes when the owner takes the calendar away, chooses
 * others, or disconnects the mailbox. It does not come back with a mailbox or a calendar set up later.
 */
export function forgetWithCalendars(store: SettingsSource, inbox: Pick<ApprovalInbox, 'forgetCalendars' | 'grants' | 'list'>): () => void {
  const look = (settings: Settings): void => {
    if (![...inbox.grants(), ...inbox.list()].some((entry) => calendarIsGone(settings, entry.ruleKey))) return;
    inbox.forgetCalendars((ruleKey) => calendarIsGone(settings, ruleKey)).catch((err: unknown) => console.error('[approvals] could not withdraw the permissions of a calendar', err instanceof Error ? err.name : typeof err));
  };
  look(store.get());
  return store.onChange(look);
}
