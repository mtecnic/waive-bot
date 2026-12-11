import type { CalendarEvent, CalendarEventInput, CalendarEventPatch, CalendarQuery } from '../../shared/calendar';
import { MailConnectorError } from '../mail/types';
import { arrayField, field, RestPreconditionError, stringField } from './restClient';
import type { RestClient, RestReply, RestRequest } from './restClient';
import { eventTimes } from './times';
import { CalendarChangedError } from './types';
import type { CalendarChangeOptions, CalendarConnector } from './types';

/**
 * The owner's main Microsoft 365 or Outlook.com calendar, over Graph.
 *
 * NOT TESTED AGAINST MICROSOFT: the request shapes follow Microsoft's
 * published Graph reference and are exercised against a stand-in server only.
 */

/** Asked for in UTC, so a time read back names one instant whatever zone the calendar is kept in. */
const IN_UTC = { prefer: 'outlook.timezone="UTC"' };

function when(value: unknown): string | null {
  const dateTime = stringField(value, 'dateTime');
  if (dateTime === undefined) return null;
  // Graph writes the time without an offset and names the zone beside it; UTC was asked for.
  const ms = Date.parse(/(Z|[+-]\d{2}:\d{2})$/.test(dateTime) ? dateTime : `${dateTime}Z`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

const addressOf = (value: unknown): string | undefined => stringField(field(value, 'emailAddress'), 'address');

const SELECT = 'id,subject,start,end,isAllDay,location,attendees,organizer,bodyPreview,isCancelled';

/** The words sent with a cancellation. Fixed here: a notice in the owner's name carries nothing a model wrote. */
export const CANCEL_COMMENT = 'This meeting has been cancelled.';

/**
 * One entry as Graph wrote it, or null for something that is not a usable entry. With `own`, the organiser
 * is left out when the calendar's owner is the organiser (Graph's `isOrganizer`).
 */
function eventOf(item: unknown, own: boolean): CalendarEvent | null {
  const id = stringField(item, 'id');
  const start = when(field(item, 'start'));
  const end = when(field(item, 'end'));
  if (id === undefined || start === null || end === null || field(item, 'isCancelled') === true) return null;
  const location = stringField(field(item, 'location'), 'displayName');
  const description = stringField(item, 'bodyPreview');
  const organizer = own && field(item, 'isOrganizer') === true ? undefined : addressOf(field(item, 'organizer'));
  const allDay = field(item, 'isAllDay') === true;
  return {
    id,
    title: stringField(item, 'subject') ?? '',
    start: allDay ? start.slice(0, 19) : start,
    end: allDay ? end.slice(0, 19) : end,
    allDay,
    attendees: arrayField(item, 'attendees')
      .map(addressOf)
      .filter((address): address is string => address !== undefined),
    ...(location !== undefined && location !== '' ? { location } : {}),
    ...(organizer !== undefined ? { organizer } : {}),
    ...(description !== undefined && description !== '' ? { description } : {}),
  };
}

const eventPath = (eventId: string): string => `/me/events/${encodeURIComponent(eventId)}`;
const ifMatch = (opts: CalendarChangeOptions): Record<string, string> => (opts.etag !== undefined && opts.etag !== '' ? { 'if-match': opts.etag } : {});

export function createMicrosoftCalendar(client: RestClient): CalendarConnector {
  const change = async (req: RestRequest, signal: AbortSignal): Promise<RestReply> => {
    try {
      return await client.request(req, signal);
    } catch (err) {
      if (err instanceof RestPreconditionError) throw new CalendarChangedError();
      throw err;
    }
  };
  /** The entry as Graph holds it now, with its version tag; null when there is none. */
  const read = async (eventId: string, signal: AbortSignal): Promise<{ item: unknown; etag?: string } | null> => {
    let item: unknown;
    try {
      item = (await client.request({ path: eventPath(eventId), query: { $select: `${SELECT},isOrganizer` }, headers: IN_UTC }, signal)).json();
    } catch (err) {
      if (err instanceof MailConnectorError && err.kind === 'not-found') return null;
      throw err;
    }
    const etag = stringField(item, '@odata.etag');
    return { item, ...(etag !== undefined && etag !== '' ? { etag } : {}) };
  };

  return {
    async list(query: CalendarQuery, signal: AbortSignal): Promise<CalendarEvent[]> {
      const needle = query.text?.trim().toLowerCase() ?? '';
      const page = (
        await client.request(
          {
            path: '/me/calendarView',
            query: {
              startDateTime: new Date(query.from).toISOString(),
              endDateTime: new Date(query.to).toISOString(),
              $orderby: 'start/dateTime',
              // This view cannot search, so when words were given more is read and matched here.
              $top: String(needle === '' ? query.limit : 200),
              $select: SELECT,
            },
            headers: IN_UTC,
          },
          signal,
        )
      ).json();
      const events: CalendarEvent[] = [];
      for (const item of arrayField(page, 'value')) {
        const event = eventOf(item, false);
        if (event === null) continue;
        if (needle !== '' && !`${event.title}\n${event.location ?? ''}\n${event.description ?? ''}`.toLowerCase().includes(needle)) continue;
        events.push(event);
        if (events.length >= query.limit) break;
      }
      return events;
    },

    async get(eventId: string, signal: AbortSignal): Promise<(CalendarEvent & { etag?: string }) | null> {
      const found = await read(eventId, signal);
      const event = found === null ? null : eventOf(found.item, true);
      if (found === null || event === null) return null;
      return { ...event, ...(found.etag !== undefined ? { etag: found.etag } : {}) };
    },

    async update(eventId: string, patch: CalendarEventPatch, opts: CalendarChangeOptions, signal: AbortSignal): Promise<{ etag?: string }> {
      const body: Record<string, unknown> = {};
      if (patch.title !== undefined) body.subject = patch.title;
      if (patch.location !== undefined) body.location = { displayName: patch.location };
      if (patch.description !== undefined) body.body = { contentType: 'text', content: patch.description };
      if (patch.start !== undefined || patch.end !== undefined) {
        if (patch.start === undefined || patch.end === undefined) throw new MailConnectorError('protocol', 'A new time needs both a start and an end, so the entry was not changed.');
        const times = eventTimes({ start: patch.start, end: patch.end, ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}) });
        const zone = patch.timezone !== undefined && patch.timezone !== '' ? patch.timezone : 'UTC';
        const point = (value: string): { dateTime: string; timeZone: string } =>
          times.allDay ? { dateTime: `${value}T00:00:00`, timeZone: zone } : times.zoned ? { dateTime: new Date(value).toISOString().slice(0, 19), timeZone: 'UTC' } : { dateTime: value, timeZone: zone };
        body.start = point(times.start);
        body.end = point(times.end);
        body.isAllDay = times.allDay;
      }
      if (patch.attendees !== undefined || !opts.notifyAttendees) {
        const now = await read(eventId, signal);
        if (now === null) throw new MailConnectorError('not-found', 'Microsoft no longer has that entry.');
        const held = new Map<string, unknown>();
        for (const attendee of arrayField(now.item, 'attendees')) {
          const address = addressOf(attendee);
          if (address !== undefined) held.set(address.toLowerCase(), attendee);
        }
        // Graph has no "do not tell the attendees" switch: a change to a meeting tells its guests. So a change
        // approved as one that tells nobody is only made to an entry that has nobody to tell.
        const after = patch.attendees ?? [...held.keys()];
        if (!opts.notifyAttendees && (held.size > 0 || after.length > 0)) {
          throw new MailConnectorError('protocol', 'The change was approved as one that tells nobody, but the entry has guests, so it was not changed.');
        }
        // Who already answered keeps their answer: their own record is sent back as it is.
        if (patch.attendees !== undefined) body.attendees = patch.attendees.map((address) => held.get(address.toLowerCase()) ?? { emailAddress: { address }, type: 'required' });
      }
      const made = (await change({ method: 'PATCH', path: eventPath(eventId), json: body, headers: { ...IN_UTC, ...ifMatch(opts) } }, signal)).json();
      const etag = stringField(made, '@odata.etag');
      return etag !== undefined && etag !== '' ? { etag } : {};
    },

    async cancel(eventId: string, opts: CalendarChangeOptions, signal: AbortSignal): Promise<void> {
      if (!opts.notifyAttendees) {
        // Graph tells the guests of a meeting when its organiser deletes it, whatever is asked. So an entry
        // approved as one that tells nobody is only removed when it has nobody to tell.
        const now = await read(eventId, signal);
        if (now === null) throw new MailConnectorError('not-found', 'Microsoft no longer has that entry.');
        if (arrayField(now.item, 'attendees').length > 0) {
          throw new MailConnectorError('protocol', 'The cancellation was approved as one that tells nobody, but the entry has guests, so it was not cancelled.');
        }
        // Removed only if it is still the version that was approved.
        await change({ method: 'DELETE', path: eventPath(eventId), headers: ifMatch(opts) }, signal);
        return;
      }
      // Graph's cancel call sends the notice but takes no version tag, so the version is checked by reading
      // the entry once more just before. A change in the instant between the two is not caught.
      if (opts.etag !== undefined && opts.etag !== '') {
        const now = await read(eventId, signal);
        if (now === null) throw new MailConnectorError('not-found', 'Microsoft no longer has that entry.');
        if (now.etag !== opts.etag) throw new CalendarChangedError();
      }
      await change({ method: 'POST', path: `${eventPath(eventId)}/cancel`, json: { comment: CANCEL_COMMENT } }, signal);
    },

    async create(input: CalendarEventInput, signal: AbortSignal): Promise<{ id: string }> {
      const times = eventTimes(input);
      // Graph wants a wall-clock time and a zone. A time that came with an offset is sent as the same instant in UTC.
      const point = (value: string): { dateTime: string; timeZone: string } =>
        times.allDay
          ? { dateTime: `${value}T00:00:00`, timeZone: input.timezone !== undefined && input.timezone !== '' ? input.timezone : 'UTC' }
          : times.zoned
            ? { dateTime: new Date(value).toISOString().slice(0, 19), timeZone: 'UTC' }
            : { dateTime: value, timeZone: input.timezone ?? 'UTC' };
      // Graph has no "do not tell the attendees" switch: an entry with attendees invites them. So the two must agree.
      if (input.sendsInvitations !== input.attendees.length > 0) {
        throw new MailConnectorError('protocol', 'The entry was approved with a different guest list than it now has, so it was not added.');
      }
      const made = (
        await client.request(
          {
            method: 'POST',
            path: '/me/events',
            json: {
              subject: input.title,
              start: point(times.start),
              end: point(times.end),
              ...(times.allDay ? { isAllDay: true } : {}),
              ...(input.location !== undefined && input.location !== '' ? { location: { displayName: input.location } } : {}),
              ...(input.description !== undefined && input.description !== '' ? { body: { contentType: 'text', content: input.description } } : {}),
              ...(input.attendees.length > 0 ? { attendees: input.attendees.map((address) => ({ emailAddress: { address }, type: 'required' })) } : {}),
            },
          },
          signal,
        )
      ).json();
      const id = stringField(made, 'id');
      if (id === undefined) throw new MailConnectorError('protocol', 'Microsoft did not confirm the new entry.');
      return { id };
    },
  };
}
