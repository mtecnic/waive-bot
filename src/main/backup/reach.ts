import type { AddressLine, DoAgain } from '../../shared/backup';
import type { ConnectorConfig } from '../../shared/connectors';
import { DAV_PRESETS } from '../../shared/dav';
import { GOOGLE_SHEETS_ORIGIN } from '../../shared/googleSheets';
import { QUICKBOOKS_ORIGINS } from '../../shared/quickbooks';
import type { MailboxConfig } from '../../shared/mail';
import { MAIL_PRESETS } from '../../shared/mailPresets';
import { PRESETS } from '../../shared/presets';
import { SEARCH_ORIGINS, searchOrigin } from '../../shared/search';
import type { SearchProviderConfig } from '../../shared/search';
import type { ProviderConfig, Settings } from '../../shared/settings';
import { plainAddress, shownLine, shownName } from './shown';

/**
 * What a backup keeps on that reaches out: mailboxes, model services,
 * connections and search services. One rule for all of them, and for the
 * tasks that are on (databases.ts): whatever stays on has every row it needs
 * on the page the owner reads before confirming, and whatever finds no room
 * there is switched off when the backup is opened. So nobody can push an
 * address out of sight by filling the list, and what is off takes no room.
 *
 * Add-on servers, coding programs, messaging bots, voice and traces are not
 * here, because every restore switches them off (switches.ts).
 */

/** How many rows there is room for. */
export const ROOM = 50;

/** Gives each entry, in the order they come, all the rows it needs, as long as there is room. `cut`: those that have none. */
export function withRoom<Entry, Row>(entries: readonly Entry[], rowsOf: (entry: Entry) => readonly Row[], room = ROOM): { rows: Row[]; cut: Set<Entry> } {
  const rows: Row[] = [];
  const cut = new Set<Entry>();
  for (const entry of entries) {
    const needs = rowsOf(entry);
    if (rows.length + needs.length > room) cut.add(entry);
    else rows.push(...needs);
  }
  return { rows, cut };
}

const originOf = (address: string): string | null => {
  try {
    return new URL(address).origin.toLowerCase();
  } catch {
    return null;
  }
};
const KNOWN_ORIGINS: ReadonlySet<string | null> = new Set([
  ...PRESETS.filter((preset) => preset.baseUrl !== '').map((preset) => originOf(preset.baseUrl)),
  ...DAV_PRESETS.flatMap((preset) => [originOf(preset.calendarUrl), originOf(preset.contactsUrl)]),
  ...Object.values(SEARCH_ORIGINS),
  GOOGLE_SHEETS_ORIGIN,
  ...Object.values(QUICKBOOKS_ORIGINS),
]);
const KNOWN_MAIL: ReadonlySet<string> = new Set(MAIL_PRESETS.flatMap((preset) => [preset.imap.host, preset.smtp.host]));

interface Address {
  text: string;
  known: boolean;
}

/** A web address, and a host by its name. Neither when there is none. */
const web = (address: string | undefined): Address[] => (address === undefined ? [] : [{ text: plainAddress(address), known: KNOWN_ORIGINS.has(originOf(address)) }]);
const host = (name: string | undefined, port?: number, known = false): Address[] => (name === undefined ? [] : [{ text: port === undefined ? name : `${name}:${port}`, known }]);
const mailHost = (name: string | undefined): Address[] => host(name, undefined, KNOWN_MAIL.has(name?.toLowerCase() ?? ''));

/** The rows of one entry: each of its addresses once. */
function rowsFor(what: AddressLine['what'], name: string, addresses: readonly Address[]): AddressLine[] {
  const once = new Map(addresses.map((address) => [address.text, address]));
  return [...once.values()].map(({ text, known }) => ({ what, name: shownName(name), address: shownLine(text), ...(known ? { known: true as const } : {}) }));
}

function mailRows(mailbox: MailboxConfig): AddressLine[] {
  const { provider, imap, dav } = mailbox;
  return rowsFor(
    'mail',
    mailbox.address,
    provider === 'imap' ? [...mailHost(imap?.host), ...mailHost(imap?.smtpHost), ...web(dav?.calendarUrl), ...web(dav?.contactsUrl)] : host(provider === 'gmail' ? 'gmail.googleapis.com' : 'graph.microsoft.com', undefined, true),
  );
}

/** Where a connection leads. A folder and a database file are places on the PC, and offered as such (places.ts). */
function connectorRows(connector: ConnectorConfig): AddressLine[] {
  switch (connector.kind) {
    case 'files':
      return [];
    case 'google-sheets':
      return rowsFor('connection', connector.name, web(GOOGLE_SHEETS_ORIGIN));
    case 'quickbooks':
      return rowsFor('connection', connector.name, web(QUICKBOOKS_ORIGINS[connector.books]));
    case 'database':
      return rowsFor('connection', connector.name, [...host(connector.tunnel?.host, connector.tunnel?.port), ...host(connector.host, connector.port)]);
    case 'http-api': {
      const { auth, tunnel } = connector;
      return rowsFor('connection', connector.name, [
        ...host(tunnel?.host, tunnel?.port),
        ...web(connector.baseUrl),
        ...connector.allowedHosts.flatMap((name) => host(name)),
        ...(auth.type === 'oauth2' ? [...web(auth.authorizationUrl), ...web(auth.tokenUrl)] : []),
      ]);
    }
  }
}

type Reaching =
  | { what: 'mail'; entry: MailboxConfig }
  | { what: 'model'; entry: ProviderConfig }
  | { what: 'connection'; entry: ConnectorConfig }
  | { what: 'search'; entry: SearchProviderConfig };

function rowsOf(reaching: Reaching): AddressLine[] {
  switch (reaching.what) {
    case 'mail':
      return mailRows(reaching.entry);
    case 'model':
      // The built-in model runner can only be on this PC (`managedEntryValid`).
      return rowsFor('model', reaching.entry.label, web(reaching.entry.baseUrl).map((address) => ({ ...address, known: address.known || reaching.entry.managed === true })));
    case 'connection':
      return connectorRows(reaching.entry);
    case 'search':
      return rowsFor('search', reaching.entry.label, web(searchOrigin(reaching.entry) ?? reaching.entry.baseUrl));
  }
}

/** The settings with everything off that has no room on the page, the rows of what stays on, and how many were switched off. */
export function fitAddresses(settings: Settings): { settings: Settings; addresses: AddressLine[]; again: DoAgain[] } {
  const on: Reaching[] = [
    ...settings.mail.mailboxes.map((entry): Reaching => ({ what: 'mail', entry })),
    ...settings.providers.map((entry): Reaching => ({ what: 'model', entry })),
    ...settings.connectors.map((entry): Reaching => ({ what: 'connection', entry })),
    ...settings.search.providers.map((entry): Reaching => ({ what: 'search', entry })),
  ].filter(({ entry }) => entry.enabled);
  const { rows, cut } = withRoom(on, rowsOf);
  const off = new Set<unknown>([...cut].map(({ entry }) => entry));
  const fit = <T extends { enabled: boolean }>(entry: T): T => (off.has(entry) ? { ...entry, enabled: false } : entry);
  const counted = (what: DoAgain['what'], ...kinds: Reaching['what'][]): DoAgain[] => {
    const count = [...cut].filter((entry) => kinds.includes(entry.what)).length;
    return count > 0 ? [{ what, count }] : [];
  };
  return {
    settings: {
      ...settings,
      mail: { ...settings.mail, mailboxes: settings.mail.mailboxes.map(fit) },
      providers: settings.providers.map(fit),
      connectors: settings.connectors.map(fit),
      search: { ...settings.search, providers: settings.search.providers.map(fit) },
    },
    addresses: rows,
    again: [...counted('mail-off', 'mail'), ...counted('models-off', 'model'), ...counted('connections-off', 'connection', 'search')],
  };
}
