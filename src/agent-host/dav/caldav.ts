import { createHash, randomUUID } from 'node:crypto';
import type { CalendarEvent, CalendarEventInput, CalendarEventPatch, CalendarQuery } from '../../shared/calendar';
import type { DavCollection } from '../../shared/dav';
import { CalendarCannotError, CalendarChangedError } from '../calendar/types';
import type { CalendarChangeOptions, CalendarConnector } from '../calendar/types';
import { MailConnectorError } from '../mail/types';
import { CALDAV, DAV, DavElsewhereError, DavTooMuchError, propOf } from './client';
import type { DavClient, DavReply, DavResource } from './client';
import { occurrencesOf, readCalendarObject, readEvent, repeats } from './ical';
import type { CalendarObject, IcalEvent, Occurrence } from './ical';
import { newEntry, patchEntry, utcText } from './icalWrite';

/**
 * The calendars of a password mailbox, over the open standard CalDAV (RFC
 * 4791): iCloud, Fastmail, Nextcloud and other servers that speak it.
 *
 * NOT TESTED AGAINST A REAL SERVER: the requests follow the standards and
 * are exercised against a stand-in only.
 *
 * What it guarantees beyond the client underneath (client.ts):
 * - an entry is named by which of the owner's chosen calendars it is in and
 *   by the name of its file there. A request is made from the calendar the
 *   owner chose and that one name, so an id, whoever wrote it, reaches
 *   nothing outside the chosen calendars;
 * - an entry is changed or removed only with the version tag it had when
 *   the owner was shown it;
 * - an entry that repeats, and one with other people on it, is not touched.
 */

/** So many entries of one calendar are read for one question. */
const MAX_OBJECTS = 3000;
/** Working out repeats stops after this long. A real calendar takes a moment. */
const MAX_WORK_MS = 8000;
const AT_ONCE = 4;
/** One entry, with whatever other programs keep in it. */
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;

const REPEATS_TEXT = 'One of an entry that repeats. It cannot be changed or cancelled from here';
const NOT_WORKED_OUT_TEXT = 'This entry repeats in a way the app does not work out. Only its first time is shown; it may take place at other times too, also in this period';

export interface CaldavOptions {
  client: DavClient;
  /** The calendars the owner chose. */
  calendars: readonly DavCollection[];
  newEntriesIn?: string;
  /** The mailbox's address: what the owner is called on an entry. */
  address: string;
  /** Other names the owner signs in with there. */
  alsoOwner: readonly string[];
  now(): Date;
}

/** Short, the same every time, and says nothing: a calendar's address can hold an account number. */
export const calendarKey = (href: string): string => createHash('sha256').update(href, 'utf8').digest('hex').slice(0, 8);

/** One name in a folder: what an address may end in. Anything that would lead somewhere else is not one. */
function entryUrl(calendar: DavCollection, name: string): string | null {
  if (name === '' || name.length > 900 || !/^[\x21-\x7e]+$/.test(name) || /[/\\?#]/.test(name) || /%(2f|5c|00)/i.test(name)) return null;
  let url: URL;
  try {
    url = new URL(name.includes(':') ? `./${name}` : name, calendar.href);
  } catch {
    return null;
  }
  // "." and "..", in whichever way they are written, come out as another folder.
  return url.href === `${calendar.href}${name}` ? url.href : null;
}

function lastPart(href: string, base: string): string | null {
  try {
    return new URL(href, base).pathname.split('/').at(-1) ?? null;
  } catch {
    return null;
  }
}

const decodeStrict = (bytes: Uint8Array): string | null => {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
};

/** Runs over the items a few at a time and stops at the first failure. */
async function each<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += AT_ONCE) out.push(...(await Promise.all(items.slice(i, i + AT_ONCE).map(work))));
  return out;
}

export function createCaldavCalendar(options: CaldavOptions): CalendarConnector {
  const { client, calendars, address } = options;
  const own = new Set([address, ...options.alsoOwner].map((entry) => entry.trim().toLowerCase()));
  const ownAddress = address.trim().toLowerCase();

  const said = (event: IcalEvent, id: string, start: number, end: number): CalendarEvent => {
    const iso = (at: number): string => (event.start.allDay ? `${new Date(at).toISOString().slice(0, 10)}T00:00:00` : new Date(at).toISOString());
    // A day is a whole one even where a file says it ends within it.
    const until = event.start.allDay ? start + Math.max(1, Math.ceil((end - start) / 86_400_000)) * 86_400_000 : end;
    return {
      id,
      title: event.title,
      start: iso(start),
      end: iso(until),
      allDay: event.start.allDay,
      attendees: [...new Set(event.attendees.map((person) => (own.has(person) ? ownAddress : person)))],
      ...(event.location !== undefined ? { location: event.location } : {}),
      // As with the other calendars: left out when the owner set it up, so "someone else did" can be told from it.
      ...(event.organizer !== undefined && !own.has(event.organizer) ? { organizer: event.organizer } : {}),
      ...(event.description !== undefined ? { description: event.description } : {}),
    };
  };

  const query = (from: string, to: string, expand: boolean): string =>
    `<?xml version="1.0" encoding="utf-8"?>\n<c:calendar-query xmlns:d="DAV:" xmlns:c="${CALDAV}"><d:prop><c:calendar-data>${expand ? `<c:expand start="${from}" end="${to}"/>` : ''}</c:calendar-data></d:prop>` +
    `<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${from}" end="${to}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;

  const readCalendar = async (calendar: DavCollection, from: string, to: string, signal: AbortSignal): Promise<{ resources: DavResource[]; url: string }> => {
    const ask = (expand: boolean): Promise<{ resources: DavResource[]; url: string }> => client.multistatus({ method: 'REPORT', url: calendar.href, depth: '1', body: query(from, to, expand) }, signal);
    try {
      try {
        return await ask(true);
      } catch (err) {
        // A server that does not know how to work out repeats may refuse the whole question. Asked once more without that; the app does it.
        const refused = err instanceof MailConnectorError && !(err instanceof DavElsewhereError) && !(err instanceof DavTooMuchError) && (err.kind === 'protocol' || err.kind === 'auth' || err.kind === 'unavailable');
        if (!refused) throw err;
        return await ask(false);
      }
    } catch (err) {
      if (err instanceof DavTooMuchError) throw new MailConnectorError('protocol', 'There is more in that period than the app reads at once. Ask for a shorter period.');
      throw forOwner(err);
    }
  };

  const eventsOf = (calendar: DavCollection, id: string, text: string, from: number, to: number, words: readonly string[], limit: number): CalendarEvent[] => {
    const object = readCalendarObject(text);
    const found = object === null ? null : occurrencesOf(object, from, to, limit);
    if (found === null) return [];
    const fits = new Map<IcalEvent, boolean>();
    const mentions = (event: IcalEvent): boolean => {
      const known = fits.get(event);
      if (known !== undefined) return known;
      const all = [event.title, event.location, event.description, event.organizer, ...event.attendees].join('\n').toLowerCase();
      const fit = words.every((word) => all.includes(word));
      fits.set(event, fit);
      return fit;
    };
    return found
      .filter((entry) => mentions(entry.event))
      .sort((a, b) => a.start - b.start)
      .slice(0, limit)
      .map((entry: Occurrence) => ({
        ...said(entry.event, entry.instance === undefined ? id : `${id}#${utcText(entry.instance)}`, entry.start, entry.end),
        ...(calendars.length > 1 && calendar.name !== '' ? { calendar: calendar.name } : {}),
        ...(entry.notWorkedOut === true ? { repeats: NOT_WORKED_OUT_TEXT } : entry.instance !== undefined ? { repeats: REPEATS_TEXT } : {}),
      }));
  };

  /** The entry an id names, as the server holds it now. Null when there is none; an error when it is one that is not touched. */
  const read = async (eventId: string, signal: AbortSignal): Promise<{ url: string; object: CalendarObject; event: IcalEvent; etag: string } | null> => {
    const [path = '', instance] = eventId.split('#');
    const slash = path.indexOf('/');
    const calendar = slash === -1 ? undefined : calendars.find((entry) => calendarKey(entry.href) === path.slice(0, slash));
    const url = calendar === undefined ? null : entryUrl(calendar, path.slice(slash + 1));
    if (calendar === undefined || url === null) return null;
    if (instance !== undefined) throw repeating();
    if (calendar.readOnly === true) throw new CalendarCannotError('That calendar can only be looked at with this sign-in, not changed.', 'auth');

    const get = (): Promise<DavReply> => client.send({ method: 'GET', url, maxBytes: MAX_ENTRY_BYTES, headers: { accept: 'text/calendar' } }, signal);
    let reply: DavReply;
    let etag: string | undefined;
    try {
      reply = await get();
      etag = strongTag(reply.headers.etag);
      if (etag === undefined) {
        // Something between the server and the app may have weakened or dropped the tag of the file. The server says it
        // in another place too; the file is read again after that, so the tag is never newer than what was read.
        const at = await client.multistatus({ method: 'PROPFIND', url, depth: '0', body: '<?xml version="1.0" encoding="utf-8"?>\n<d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>' }, signal);
        etag = strongTag(propOf(at.resources[0], DAV, 'getetag')?.text.trim());
        reply = await get();
      }
    } catch (err) {
      if (err instanceof MailConnectorError && err.kind === 'not-found') return null;
      throw forOwner(err);
    }
    const text = decodeStrict(reply.body);
    const object = text === null ? null : readCalendarObject(text);
    if (object === null) throw new CalendarCannotError('The entry is kept in a form the app cannot read well enough to change it.');
    if (object.master === undefined || object.instances.length > 0 || repeats(object.master)) throw repeating();
    const event = readEvent(object.master, object);
    if (event === null) throw new CalendarCannotError('The entry is kept in a form the app cannot read well enough to change it.');
    if (event.cancelled) return null;
    if (etag === undefined) throw new CalendarCannotError('The calendar server does not say which version of an entry it holds, so the app cannot change it safely.');
    return { url, object, event, etag };
  };

  /** The entry once more, right before it is changed: it must be the version the owner was shown, and nobody else's business. */
  const readForChange = async (eventId: string, opts: CalendarChangeOptions, signal: AbortSignal): Promise<NonNullable<Awaited<ReturnType<typeof read>>>> => {
    const now = await read(eventId, signal);
    if (now === null || opts.etag === undefined || now.etag !== opts.etag) throw new CalendarChangedError();
    if (opts.notifyAttendees || now.event.attendees.some((person) => !own.has(person)) || (now.event.organizer !== undefined && !own.has(now.event.organizer))) throw withPeople();
    return now;
  };

  const write = async (request: Parameters<DavClient['send']>[0], signal: AbortSignal): Promise<DavReply> => {
    let reply: DavReply;
    try {
      reply = await client.send({ ...request, alsoAccept: [412], maxBytes: MAX_ENTRY_BYTES }, signal);
    } catch (err) {
      throw forOwner(err);
    }
    if (reply.status === 412) throw new CalendarChangedError();
    return reply;
  };

  return {
    async list(asked: CalendarQuery, signal: AbortSignal): Promise<CalendarEvent[]> {
      const from = Date.parse(asked.from);
      const to = Date.parse(asked.to);
      const words = (asked.text ?? '').toLowerCase().split(/\s+/).filter((word) => word !== '');
      const answers = await each(calendars, async (calendar) => ({ calendar, ...(await readCalendar(calendar, utcText(from), utcText(to), signal)) }));
      const found = new Map<string, CalendarEvent>();
      const begun = performance.now();
      for (const { calendar, resources, url } of answers) {
        if (resources.length > MAX_OBJECTS) throw new MailConnectorError('protocol', 'There is more in that period than the app reads at once. Ask for a shorter period.');
        resources.forEach((resource, i) => {
          const text = propOf(resource, CALDAV, 'calendar-data')?.text;
          if (text === undefined) return;
          if (performance.now() - begun > MAX_WORK_MS) throw new MailConnectorError('protocol', 'There is more in that period than the app can work out at once. Ask for a shorter period.');
          // Only the last part of the address is taken from the answer, as a name. One that cannot be used still shows
          // the entry (leaving it out would make the calendar look emptier than it is), under an id that finds nothing.
          const name = lastPart(resource.href, url);
          const id = `${calendarKey(calendar.href)}/${name !== null && entryUrl(calendar, name) !== null ? name : `?${String(i)}`}`;
          for (const event of eventsOf(calendar, id, text, from, to, words, asked.limit)) found.set(event.id, event);
        });
      }
      return [...found.values()].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.end < b.end ? -1 : a.end > b.end ? 1 : 0)).slice(0, asked.limit);
    },

    async get(eventId: string, signal: AbortSignal): Promise<(CalendarEvent & { etag?: string }) | null> {
      const now = await read(eventId, signal);
      return now === null ? null : { ...said(now.event, eventId, now.event.start.utc, now.event.start.utc + now.event.length), etag: now.etag };
    },

    async update(eventId: string, patch: CalendarEventPatch, opts: CalendarChangeOptions, signal: AbortSignal): Promise<{ etag?: string }> {
      if (patch.attendees !== undefined) throw withPeople();
      if ((patch.start === undefined) !== (patch.end === undefined)) throw new MailConnectorError('protocol', 'A new time needs both a start and an end, so the entry was not changed.');
      const { url, object, etag } = await readForChange(eventId, opts, signal);
      const text = patchEntry(object, patch, options.now());
      if (text === null) throw new CalendarCannotError('The entry is kept in a form the app cannot change without the risk of losing something in it.');
      const made = await write({ method: 'PUT', url, body: text, contentType: 'text/calendar; charset=utf-8', headers: { 'if-match': etag } }, signal);
      const next = strongTag(made.headers.etag);
      return next !== undefined ? { etag: next } : {};
    },

    async cancel(eventId: string, opts: CalendarChangeOptions, signal: AbortSignal): Promise<void> {
      const { url, etag } = await readForChange(eventId, opts, signal);
      // "Schedule-Reply: F" (RFC 6638): should the server think of telling anybody, it is not to.
      await write({ method: 'DELETE', url, headers: { 'if-match': etag, 'schedule-reply': 'F' } }, signal);
    },

    async create(input: CalendarEventInput, signal: AbortSignal): Promise<{ id: string }> {
      if (input.sendsInvitations || input.attendees.length > 0) throw withPeople();
      const calendar = calendarForNew(calendars, options.newEntriesIn);
      if (calendar === null) throw noCalendarForNew();
      const uid = randomUUID();
      const url = entryUrl(calendar, `${uid}.ics`);
      if (url === null) throw noCalendarForNew();
      // Only where nothing of that name exists: a new entry never replaces one.
      await write({ method: 'PUT', url, body: newEntry(input, uid, options.now()), contentType: 'text/calendar; charset=utf-8', headers: { 'if-none-match': '*' } }, signal);
      return { id: `${calendarKey(calendar.href)}/${uid}.ics` };
    },
  };
}

/** A version tag that can be sent back with a change. A weak one ("W/...") says "much the same", which is not enough. */
function strongTag(tag: string | undefined): string | undefined {
  const text = tag?.trim();
  // Bounded as the approval payload is, so what the owner approved always carries the whole of it.
  return text !== undefined && /^"[^"\r\n]{1,500}"$/.test(text) ? text : undefined;
}

const repeating = (): CalendarCannotError => new CalendarCannotError('That entry repeats. In this kind of calendar the app does not change or cancel an entry that repeats, not one time of it and not all of it. The owner can do it in their calendar program.');
export const withPeople = (): CalendarCannotError => new CalendarCannotError(PEOPLE_TEXT);
export const PEOPLE_TEXT = 'Other people cannot be invited, told or taken off through this calendar, so an entry with other people on it is not added, changed or cancelled from here. The owner can do it in their calendar program.';
const noCalendarForNew = (): CalendarCannotError => new CalendarCannotError(NO_CALENDAR_FOR_NEW_TEXT);
export const NO_CALENDAR_FOR_NEW_TEXT = 'The owner has not chosen a calendar that new entries go into. They can do that under Mail, then Mailboxes, "Calendar and contacts".';

/** The calendar new entries go into, or null when none was chosen that can take one. */
export function calendarForNew(calendars: readonly DavCollection[], chosen: string | undefined): DavCollection | null {
  return calendars.find((entry) => entry.href === chosen && entry.readOnly !== true) ?? null;
}

/** Failures the owner has to do something about, said so that they know where. */
export function forOwner(err: unknown): unknown {
  if (!(err instanceof MailConnectorError) || err instanceof CalendarCannotError) return err;
  const where = 'under Mail, then Mailboxes, "Calendar and contacts"';
  if (err.kind === 'needs-sign-in') return new CalendarCannotError(`The server no longer accepts the user name and password saved for calendar and contacts. The owner has to check them ${where}.`, 'needs-sign-in');
  if (err.kind === 'not-found') return new CalendarCannotError(`The server no longer has one of the places the owner chose. The owner has to press "Check" ${where} and choose again.`, 'not-found');
  if (err.kind === 'auth') return new CalendarCannotError(err.message, 'auth');
  return err;
}
