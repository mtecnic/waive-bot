import { createHash, randomUUID } from 'node:crypto';
import type { CalendarEvent, CalendarEventInput, CalendarEventPatch, CalendarQuery } from '../../shared/calendar';
import type { DavCollection } from '../../shared/dav';
import { CalendarCannotError, CalendarChangedError } from '../calendar/types';
import type { CalendarChangeOptions, CalendarConnector } from '../calendar/types';
import { MailConnectorError } from '../mail/types';
import { CALDAV, DAV, DavElsewhereError, DavTooMuchError, MAX_DAV_BYTES, propOf } from './client';
import type { DavClient, DavReply } from './client';
import { occurrencesOf, readCalendarObject, readEvent, repeats } from './ical';
import type { CalendarObject, IcalEvent, Occurrence } from './ical';
import { newEntry, patchEntry, utcText } from './icalWrite';
import { Question, TooMuchWorkError } from './work';
import type { Work } from './work';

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
 * - no entry, however it is made, keeps the app busy for long or makes the
 *   rest of the calendar unreadable: one that takes too much to work out is
 *   left out, and the caller is told how many were;
 * - an entry is changed or removed only with the version tag it had when
 *   the owner was shown it;
 * - an entry that repeats, and one with other people on it, is not touched.
 */

/** So many entries of one calendar are read for one question. */
const MAX_OBJECTS = 3000;
const AT_ONCE = 4;
/** One entry, with whatever other programs keep in it. */
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
/** Where the answer for a period is too big to be read at once, so many entries are asked for one by one instead. */
const MAX_ONE_BY_ONE = 200;
/** All of those together. */
const MAX_ONE_BY_ONE_BYTES = 4 * MAX_DAV_BYTES;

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
  /** What the time spent on working entries out is measured with. A test hands in its own. */
  clock?: () => number;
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

/** One entry as the server gave it: the name of its file, and the file. Null for what did not come or cannot be used. */
interface Kept {
  name: string | null;
  text: string | null;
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

  /** Whether somebody on an entry is the owner. Only an address of their own shows that, never a remark beside one. */
  const isOwner = (event: IcalEvent, person: string): boolean => own.has(person) && !event.unproven.has(person);
  const shown = (event: IcalEvent, person: string): string => (isOwner(event, person) ? ownAddress : own.has(person) ? `somebody listed as ${person}` : person);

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
      attendees: [...new Set(event.attendees.map((person) => shown(event, person)))],
      ...(event.location !== undefined ? { location: event.location } : {}),
      // As with the other calendars: left out when the owner set it up, so "someone else did" can be told from it.
      ...(event.organizer !== undefined && !isOwner(event, event.organizer) ? { organizer: shown(event, event.organizer) } : {}),
      ...(event.description !== undefined ? { description: event.description } : {}),
    };
  };

  const query = (from: string, to: string, wanted: 'worked-out' | 'as-kept' | 'names'): string =>
    `<?xml version="1.0" encoding="utf-8"?>\n<c:calendar-query xmlns:d="DAV:" xmlns:c="${CALDAV}"><d:prop>${wanted === 'names' ? '<d:getetag/>' : `<c:calendar-data>${wanted === 'worked-out' ? `<c:expand start="${from}" end="${to}"/>` : ''}</c:calendar-data>`}</d:prop>` +
    `<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${from}" end="${to}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;

  const tooMuchAtOnce = (): MailConnectorError => new MailConnectorError('protocol', 'There is more in that period than the app reads at once. Ask for a shorter period.');

  const readCalendar = async (calendar: DavCollection, from: string, to: string, signal: AbortSignal): Promise<Kept[]> => {
    const ask = async (wanted: Parameters<typeof query>[2]): Promise<Kept[]> => {
      const { resources, url } = await client.multistatus({ method: 'REPORT', url: calendar.href, depth: '1', body: query(from, to, wanted) }, signal);
      // Only the last part of an address is taken from the answer, as a name.
      return resources.map((resource) => ({ name: lastPart(resource.href, url), text: propOf(resource, CALDAV, 'calendar-data')?.text ?? null })).filter((entry) => entry.name !== '' || entry.text !== null);
    };
    try {
      try {
        return await ask('worked-out');
      } catch (err) {
        // A server that does not know how to work out repeats may refuse the whole question. Asked once more without that; the app does it.
        const refused = err instanceof MailConnectorError && !(err instanceof DavElsewhereError) && !(err instanceof DavTooMuchError) && (err.kind === 'protocol' || err.kind === 'auth' || err.kind === 'unavailable');
        if (!refused) throw err;
        return await ask('as-kept');
      }
    } catch (err) {
      if (!(err instanceof DavTooMuchError)) throw forOwner(err);
    }
    // Too big an answer. That can be one huge entry, which somebody else may have written, and it must not hide the
    // others: so which entries there are is asked first, and then for each by itself.
    try {
      const names = await ask('names');
      if (names.length > MAX_ONE_BY_ONE) throw tooMuchAtOnce();
      let bytes = 0;
      return await each(names, async ({ name }) => {
        const url = name === null || bytes > MAX_ONE_BY_ONE_BYTES ? null : entryUrl(calendar, name);
        if (url === null) return { name, text: null };
        try {
          const { body } = await client.send({ method: 'GET', url, maxBytes: MAX_ENTRY_BYTES, headers: { accept: 'text/calendar' } }, signal);
          bytes += body.length;
          return { name, text: decodeStrict(body) };
        } catch (err) {
          if (err instanceof DavTooMuchError || (err instanceof MailConnectorError && err.kind === 'not-found')) return { name, text: null };
          throw err;
        }
      });
    } catch (err) {
      throw err instanceof DavTooMuchError ? tooMuchAtOnce() : forOwner(err);
    }
  };

  /** The times one file's entry takes place in a period. Null for one that cannot be read. */
  const eventsOf = (calendar: DavCollection, id: string, text: string, from: number, to: number, words: readonly string[], limit: number, work: Work): CalendarEvent[] | null => {
    const object = readCalendarObject(text, work);
    // A server that also gives what is no entry (a task, a note) has nothing left out by that.
    if (object === null) return /^BEGIN:V(TODO|JOURNAL|FREEBUSY|AVAILABILITY)\s*$/im.test(text) ? [] : null;
    const found = occurrencesOf(object, from, to, limit);
    if (found === null) return null;
    const fits = new Map<IcalEvent, boolean>();
    const mentions = (event: IcalEvent): boolean => {
      const known = fits.get(event);
      if (known !== undefined) return known;
      const all = [event.title, event.location, event.description, event.organizer, ...event.attendees].join('\n').toLowerCase();
      work.step((all.length * words.length) >> 3);
      const fit = words.every((word) => all.includes(word));
      fits.set(event, fit);
      return fit;
    };
    return found
      .filter((entry) => mentions(entry.event))
      .sort((a, b) => a.start - b.start)
      .slice(0, limit)
      .map((entry: Occurrence) => {
        work.step(20 + entry.event.attendees.length);
        return {
          ...said(entry.event, entry.instance === undefined ? id : `${id}#${utcText(entry.instance)}`, entry.start, entry.end),
          ...(calendars.length > 1 && calendar.name !== '' ? { calendar: calendar.name } : {}),
          ...(entry.notWorkedOut === true ? { repeats: NOT_WORKED_OUT_TEXT } : entry.instance !== undefined ? { repeats: REPEATS_TEXT } : {}),
        };
      });
  };

  /** The entry an id names, as the server holds it now. Null when there is none; an error when it is one that is not touched. */
  const read = async (eventId: string, signal: AbortSignal): Promise<{ url: string; object: CalendarObject; event: IcalEvent; etag: string } | null> => {
    const [path = '', instance] = eventId.split('#');
    const slash = path.indexOf('/');
    const calendar = calendarOfEntry(calendars, path);
    const url = calendar === null ? null : entryUrl(calendar, path.slice(slash + 1));
    if (calendar === null || url === null) return null;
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
    let object: CalendarObject | null = null;
    let event: IcalEvent | null = null;
    try {
      object = text === null ? null : readCalendarObject(text, new Question(options.clock).entry());
      if (object !== null) {
        if (object.master === undefined || object.instances.length > 0 || repeats(object.master)) throw repeating();
        event = readEvent(object.master, object);
      }
    } catch (err) {
      if (!(err instanceof TooMuchWorkError)) throw err;
    }
    if (object === null || event === null) throw notReadable();
    if (event.cancelled) return null;
    if (etag === undefined) throw new CalendarCannotError('The calendar server does not say which version of an entry it holds, so the app cannot change it safely.');
    return { url, object, event, etag };
  };

  /** The entry once more, right before it is changed: it must be the version the owner was shown, and nobody else's business. */
  const readForChange = async (eventId: string, opts: CalendarChangeOptions, signal: AbortSignal): Promise<NonNullable<Awaited<ReturnType<typeof read>>>> => {
    const now = await read(eventId, signal);
    if (now === null || opts.etag === undefined || now.etag !== opts.etag) throw new CalendarChangedError();
    if (opts.notifyAttendees || now.event.attendees.some((person) => !isOwner(now.event, person)) || (now.event.organizer !== undefined && !isOwner(now.event, now.event.organizer))) throw withPeople();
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
    async list(asked: CalendarQuery, signal: AbortSignal, leftOut?: (entries: number) => void): Promise<CalendarEvent[]> {
      const from = Date.parse(asked.from);
      const to = Date.parse(asked.to);
      const words = (asked.text ?? '').toLowerCase().split(/\s+/).filter((word) => word !== '');
      const answers = await each(calendars, async (calendar) => ({ calendar, entries: await readCalendar(calendar, utcText(from), utcText(to), signal) }));
      const found = new Map<string, CalendarEvent>();
      let left = 0;
      const question = new Question(options.clock);
      for (const { calendar, entries } of answers) {
        if (entries.length > MAX_OBJECTS) throw tooMuchAtOnce();
        for (const [i, { name, text }] of entries.entries()) {
          await question.pause(signal, () => new MailConnectorError('unavailable', 'The request was stopped.'));
          // An entry under a name that cannot be used is still shown (leaving it out would make the calendar look
          // emptier than it is), under an id that finds nothing.
          const id = `${calendarKey(calendar.href)}/${name !== null && entryUrl(calendar, name) !== null ? name : `?${String(i)}`}`;
          let events: CalendarEvent[] | null = null;
          try {
            if (text !== null) events = eventsOf(calendar, id, text, from, to, words, asked.limit, question.entry());
          } catch (err) {
            if (!(err instanceof TooMuchWorkError)) throw err;
          }
          if (events === null) left += 1;
          else for (const event of events) found.set(event.id, event);
        }
      }
      if (left > 0) leftOut?.(left);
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
      let text: string | null = null;
      try {
        text = patchEntry(object, patch, options.now());
      } catch (err) {
        if (!(err instanceof TooMuchWorkError)) throw err;
      }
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

const notReadable = (): CalendarCannotError => new CalendarCannotError('The entry is kept in a form the app cannot read well enough to change it.');
const repeating = (): CalendarCannotError => new CalendarCannotError('That entry repeats. In this kind of calendar the app does not change or cancel an entry that repeats, not one time of it and not all of it. The owner can do it in their calendar program.');
export const withPeople = (): CalendarCannotError => new CalendarCannotError(PEOPLE_TEXT);
export const PEOPLE_TEXT = 'Other people cannot be invited, told or taken off through this calendar, so an entry with other people on it is not added, changed or cancelled from here. The owner can do it in their calendar program.';
const noCalendarForNew = (): CalendarCannotError => new CalendarCannotError(NO_CALENDAR_FOR_NEW_TEXT);
export const NO_CALENDAR_FOR_NEW_TEXT = 'The owner has not chosen a calendar that new entries go into. They can do that under Mail, then Mailboxes, "Calendar and contacts".';

/** The calendar an entry's id says it is in, or null when it is none of these. */
export function calendarOfEntry(calendars: readonly DavCollection[], eventId: string): DavCollection | null {
  const slash = eventId.indexOf('/');
  return (slash === -1 ? undefined : calendars.find((entry) => calendarKey(entry.href) === eventId.slice(0, slash))) ?? null;
}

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
