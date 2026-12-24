import { davCalendars } from '../../shared/dav';
import type { MailboxConfig, MailboxCredential, MailUse } from '../../shared/mail';
import { CalendarCannotError } from '../calendar/types';
import type { CalendarConnector } from '../calendar/types';
import type { ScopedSecret } from '../contracts';
import { MailConnectorError } from '../mail/types';
import { createCaldavCalendar } from './caldav';
import { createDavClient } from './client';
import type { DavClient, DavClientOptions } from './client';

/** What connecting to a mailbox's calendar or contacts server needs from the rest of the host. */
export interface DavConnectDeps {
  /** Gives a stand-in for the password (a broker handle), good only at the address the owner entered and only for the use named. */
  resolveCredential(mailboxId: string, botId: string | undefined, use: MailUse): Promise<ScopedSecret<MailboxCredential>>;
  brokerFetch: typeof fetch;
  fetchOptions?: DavClientOptions['fetchOptions'];
}

const SET_UP = 'under Mail, then Mailboxes, "Calendar and contacts"';

/** A client for one use of one mailbox, by one bot. The grant is looked at again in main, where the password is. */
export async function connectDav(deps: DavConnectDeps, mailbox: MailboxConfig, botId: string, use: 'calendar-read' | 'calendar-write' | 'contacts-read'): Promise<DavClient> {
  const address = use === 'contacts-read' ? mailbox.dav?.contactsUrl : mailbox.dav?.calendarUrl;
  if (address === undefined) throw new CalendarCannotError(`This mailbox has no address for that yet. The owner can enter one ${SET_UP}.`);
  const released = await deps.resolveCredential(mailbox.id, botId, use);
  if (!released.ok) {
    if (released.reason === 'needs-sign-in') throw new CalendarCannotError(`There is no saved password for the calendar and contacts of this mailbox. The owner has to check them ${SET_UP}.`, 'needs-sign-in');
    if (released.reason === 'not-granted') throw new CalendarCannotError('The owner has not allowed this bot to use that part of the mailbox.', 'auth');
    throw new MailConnectorError('unavailable', 'The sign-in for this mailbox could not be used just now.');
  }
  if (released.value.kind !== 'password') throw new MailConnectorError('protocol', 'The sign-in for this mailbox is not of the kind this needs.');
  return createDavClient({
    address,
    username: released.value.username,
    password: released.value.password,
    fetch: deps.brokerFetch,
    ...(deps.fetchOptions !== undefined ? { fetchOptions: deps.fetchOptions } : {}),
  });
}

/** The calendars the owner chose for a password mailbox, as the calendar tools use them. Signs in at the first request. */
export function davCalendarOf(deps: DavConnectDeps, mailbox: MailboxConfig, botId: string, use: 'calendar-read' | 'calendar-write', now: () => Date): CalendarConnector {
  const made = async (): Promise<CalendarConnector> =>
    createCaldavCalendar({
      client: await connectDav(deps, mailbox, botId, use),
      calendars: davCalendars(mailbox),
      ...(mailbox.dav?.newEntriesIn !== undefined ? { newEntriesIn: mailbox.dav.newEntriesIn } : {}),
      address: mailbox.address,
      alsoOwner: [mailbox.dav?.username, mailbox.imap?.username].filter((name) => name !== undefined && name.includes('@')) as string[],
      now,
    });
  return {
    list: async (query, signal, leftOut) => (await made()).list(query, signal, leftOut),
    get: async (id, signal) => (await made()).get(id, signal),
    create: async (input, signal) => (await made()).create(input, signal),
    update: async (id, patch, opts, signal) => (await made()).update(id, patch, opts, signal),
    cancel: async (id, opts, signal) => (await made()).cancel(id, opts, signal),
  };
}
