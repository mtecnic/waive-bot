import { z } from 'zod';

/**
 * Calendars and contacts of a password mailbox, reached through the open
 * standards CalDAV and CardDAV: what is kept in settings, and the one rule
 * about where a request may go.
 *
 * This file imports nothing of the app, so the settings contract, the main
 * process (which holds the password and decides where it may be sent), the
 * agent host (which speaks the protocol) and the page all read the same rule.
 */

/** The address the owner entered, as it is kept: https, with no user name, password, query or fragment in it. */
export const DavAddress = z
  .string()
  .min(9)
  .max(500)
  .refine((value) => davUrl(value) !== null, 'An address that starts with https:// is needed.');

/** One calendar or address book the owner chose, as the server named it. The name is the server's own words. */
export const DavCollection = z.object({
  href: z
    .string()
    .min(9)
    .max(1000)
    .refine((value) => davUrl(value) !== null),
  name: z.string().max(200),
  /** The server said that nothing can be added or changed there. */
  readOnly: z.boolean().optional(),
});
export type DavCollection = z.infer<typeof DavCollection>;

export const MAX_DAV_COLLECTIONS = 20;

/**
 * "Calendar and contacts" of one password mailbox. The password is
 * deliberately not here: it lives in the vault, bound to these addresses.
 */
export const MailboxDav = z.object({
  calendarUrl: DavAddress.optional(),
  contactsUrl: DavAddress.optional(),
  /** The user name, when it is not the one the mailbox signs in with. */
  username: z.string().min(1).max(320).optional(),
  /** Signs in with a password of its own instead of the mailbox's. */
  ownPassword: z.boolean().default(false),
  /** The calendars bots may be allowed to use. None chosen means no calendar. */
  calendars: z.array(DavCollection).max(MAX_DAV_COLLECTIONS).default([]),
  /** The `href` of the chosen calendar new entries go into. Absent: nothing can be added. */
  newEntriesIn: z.string().max(1000).optional(),
  /** The address books bots may be allowed to search. None chosen means no contacts. */
  addressBooks: z.array(DavCollection).max(MAX_DAV_COLLECTIONS).default([]),
});
export type MailboxDav = z.infer<typeof MailboxDav>;

/** An address this app may use for calendars and contacts, or null: https only, and nothing hidden in it. */
export function davUrl(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || url.hostname === '') return null;
  return url;
}

/** What the owner typed, tidied: a missing "https://" is added, anything else that is not a usable address is null. */
export function davAddressFrom(typed: string): string | null {
  const text = typed.trim();
  if (text === '') return null;
  const url = davUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  return url === null || url.href.length > 500 ? null : url.href;
}

/** Ready-made addresses, offered for a mailbox of that provider. */
export interface DavPreset {
  /** The id of the mail preset it goes with (./mailPresets.ts). */
  id: 'icloud' | 'fastmail';
  name: string;
  calendarUrl: string;
  contactsUrl: string;
  /**
   * The provider hands each account to one of many hosts of its own and names it in its answers. Hosts under
   * this domain, and no others, may then be asked as well, with the same password.
   */
  partitionsUnder?: string;
  /** One plain sentence for the owner. */
  note: string;
}

/** Written from the providers' published settings. NOT VERIFIED against the providers' servers from this code. */
export const DAV_PRESETS: readonly DavPreset[] = [
  {
    id: 'icloud',
    name: 'iCloud',
    calendarUrl: 'https://caldav.icloud.com/',
    contactsUrl: 'https://contacts.icloud.com/',
    partitionsUnder: 'icloud.com',
    note: 'iCloud wants your whole Apple Account address as the user name, and an app-specific password, the same kind as for the mail.',
  },
  {
    id: 'fastmail',
    name: 'Fastmail',
    calendarUrl: 'https://caldav.fastmail.com/',
    contactsUrl: 'https://carddav.fastmail.com/',
    note: 'The app password has to be one that may use calendars and contacts as well as mail.',
  },
];

/**
 * The domain whose hosts may be asked besides the address itself. Taken from
 * the address alone, never from a mark in settings: only the provider's own
 * published address opens it, so no other address can be given the exception.
 */
export function davPartitionsUnder(address: string): string | null {
  const url = davUrl(address);
  if (url === null) return null;
  const preset = DAV_PRESETS.find((entry) => entry.partitionsUnder !== undefined && [entry.calendarUrl, entry.contactsUrl].some((known) => new URL(known).origin === url.origin));
  return preset?.partitionsUnder ?? null;
}

/**
 * The one rule about where a request with the owner's password may go: the
 * address the owner entered (same scheme, host and port), and for iCloud's
 * own address also a host under icloud.com, on the usual port. Whatever a
 * server names in an answer or a redirect is judged by this and nothing else.
 */
export function davMayGo(address: string, target: URL): boolean {
  const own = davUrl(address);
  if (own === null || target.protocol !== 'https:' || target.username !== '' || target.password !== '') return false;
  if (target.origin === own.origin) return true;
  const under = davPartitionsUnder(address);
  return under !== null && target.port === '' && target.hostname.toLowerCase().endsWith(`.${under}`);
}

type WithDav = { provider: string; dav?: MailboxDav | undefined };

/** The calendars of a password mailbox that can be used right now: chosen, and still under the address the owner entered. */
export function davCalendars(mailbox: WithDav): DavCollection[] {
  return mailbox.provider === 'imap' ? under(mailbox.dav?.calendarUrl, mailbox.dav?.calendars) : [];
}

export function davAddressBooks(mailbox: WithDav): DavCollection[] {
  return mailbox.provider === 'imap' ? under(mailbox.dav?.contactsUrl, mailbox.dav?.addressBooks) : [];
}

function under(address: string | undefined, collections: readonly DavCollection[] | undefined): DavCollection[] {
  if (address === undefined || collections === undefined) return [];
  return collections.filter((entry) => {
    const url = davUrl(entry.href);
    return url !== null && davMayGo(address, url);
  });
}

/** Whether a mailbox has a calendar at all: every signed-in one does, a password mailbox once one was chosen. */
export function hasCalendar(mailbox: WithDav): boolean {
  return mailbox.provider !== 'imap' || davCalendars(mailbox).length > 0;
}

/** Contacts are read from password mailboxes only, and only from the address books the owner chose. */
export function hasContacts(mailbox: WithDav): boolean {
  return davAddressBooks(mailbox).length > 0;
}

// ----- Setting it up ------------------------------------------------------------------------------------------

/** One thing found on the server, for the owner to choose from. */
export interface DavFound extends DavCollection {
  /** Chosen before: ticked when the list is shown again. */
  chosen: boolean;
}

/** What a check of one of the two addresses came to. `message` is the app's own words, never a server's. */
export interface DavCheckPart {
  ok: boolean;
  message: string;
  found: DavFound[];
}

export interface DavCheckResult {
  /** At least one address worked, so there is something to choose from. */
  ok: boolean;
  message: string;
  calendars?: DavCheckPart;
  contacts?: DavCheckPart;
}
