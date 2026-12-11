import type { CalendarEvent, CalendarEventInput, CalendarEventPatch, CalendarQuery } from '../../shared/calendar';
import { MailConnectorError } from '../mail/types';
import { arrayField, field, RestPreconditionError, stringField } from './restClient';
import type { RestClient, RestReply, RestRequest } from './restClient';
import { eventTimes } from './times';
import { CalendarChangedError } from './types';
import type { CalendarChangeOptions, CalendarConnector } from './types';

/**
 * The owner's main Google calendar.
 *
 * NOT TESTED AGAINST GOOGLE: the request shapes follow Google's published
 * Calendar API reference and are exercised against a stand-in server only.
 */
export const GOOGLE_CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3';
const EVENTS = '/calendars/primary/events';

function when(value: unknown): { iso: string; allDay: boolean } | null {
  const dateTime = stringField(value, 'dateTime');
  if (dateTime !== undefined) {
    const ms = Date.parse(dateTime);
    return Number.isFinite(ms) ? { iso: new Date(ms).toISOString(), allDay: false } : null;
  }
  const date = stringField(value, 'date');
  return date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(date) ? { iso: `${date}T00:00:00`, allDay: true } : null;
}

/**
 * One entry as Google wrote it, or null for something that is not a usable entry (no id, no times, called
 * off). With `own`, the organiser is left out when the calendar's owner is the organiser (Google marks that
 * with `organizer.self`), so "someone else set this up" can be told from the address alone.
 */
function eventOf(item: unknown, own: boolean): CalendarEvent | null {
  const id = stringField(item, 'id');
  const start = when(field(item, 'start'));
  const end = when(field(item, 'end'));
  if (id === undefined || start === null || end === null || stringField(item, 'status') === 'cancelled') return null;
  const location = stringField(item, 'location');
  const description = stringField(item, 'description');
  const organizer = own && field(field(item, 'organizer'), 'self') === true ? undefined : stringField(field(item, 'organizer'), 'email');
  return {
    id,
    title: stringField(item, 'summary') ?? '',
    start: start.iso,
    end: end.iso,
    allDay: start.allDay,
    attendees: arrayField(item, 'attendees')
      .map((attendee) => stringField(attendee, 'email'))
      .filter((address): address is string => address !== undefined),
    ...(location !== undefined && location !== '' ? { location } : {}),
    ...(organizer !== undefined ? { organizer } : {}),
    ...(description !== undefined && description !== '' ? { description } : {}),
  };
}

const eventPath = (eventId: string): string => `${EVENTS}/${encodeURIComponent(eventId)}`;

/** Whether the other people are told is exactly what was approved: said outright on every change. */
const telling = (opts: CalendarChangeOptions): { sendUpdates: string } => ({ sendUpdates: opts.notifyAttendees ? 'all' : 'none' });
const ifMatch = (opts: CalendarChangeOptions): { headers?: Record<string, string> } => (opts.etag !== undefined && opts.etag !== '' ? { headers: { 'if-match': opts.etag } } : {});

export function createGoogleCalendar(client: RestClient): CalendarConnector {
  /** A change that names the version it was approved for; "it moved on" comes back as its own error. */
  const change = async (req: RestRequest, signal: AbortSignal): Promise<RestReply> => {
    try {
      return await client.request(req, signal);
    } catch (err) {
      if (err instanceof RestPreconditionError) throw new CalendarChangedError();
      throw err;
    }
  };
  const read = async (eventId: string, signal: AbortSignal): Promise<unknown> => {
    try {
      return (await client.request({ path: eventPath(eventId) }, signal)).json();
    } catch (err) {
      if (err instanceof MailConnectorError && err.kind === 'not-found') return null;
      throw err;
    }
  };

  return {
    async list(query: CalendarQuery, signal: AbortSignal): Promise<CalendarEvent[]> {
      const page = (
        await client.request(
          {
            path: EVENTS,
            query: {
              timeMin: new Date(query.from).toISOString(),
              timeMax: new Date(query.to).toISOString(),
              // Each occurrence of a repeating entry on its own line, in time order.
              singleEvents: 'true',
              orderBy: 'startTime',
              // Said outright, so a called-off entry never uses up one of the places asked for.
              showDeleted: 'false',
              maxResults: String(query.limit),
              ...(query.text !== undefined && query.text !== '' ? { q: query.text } : {}),
            },
          },
          signal,
        )
      ).json();
      const events: CalendarEvent[] = [];
      for (const item of arrayField(page, 'items')) {
        const event = eventOf(item, false);
        if (event === null) continue;
        events.push(event);
        if (events.length >= query.limit) break;
      }
      return events;
    },

    async get(eventId: string, signal: AbortSignal): Promise<(CalendarEvent & { etag?: string }) | null> {
      const item = await read(eventId, signal);
      const event = eventOf(item, true);
      if (event === null) return null;
      const etag = stringField(item, 'etag');
      return { ...event, ...(etag !== undefined && etag !== '' ? { etag } : {}) };
    },

    async update(eventId: string, patch: CalendarEventPatch, opts: CalendarChangeOptions, signal: AbortSignal): Promise<{ etag?: string }> {
      const body: Record<string, unknown> = {};
      if (patch.title !== undefined) body.summary = patch.title;
      if (patch.location !== undefined) body.location = patch.location;
      if (patch.description !== undefined) body.description = patch.description;
      if (patch.start !== undefined || patch.end !== undefined) {
        // Both ends travel together: one end alone could leave an entry that ends before it starts.
        if (patch.start === undefined || patch.end === undefined) throw new MailConnectorError('protocol', 'A new time needs both a start and an end, so the entry was not changed.');
        const times = eventTimes({ start: patch.start, end: patch.end, ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}) });
        // The other form is cleared, so an all-day entry that becomes a timed one does not keep its old date.
        const point = (value: string): Record<string, string | null> =>
          times.allDay ? { date: value, dateTime: null, timeZone: null } : { dateTime: value, date: null, ...(patch.timezone !== undefined && patch.timezone !== '' ? { timeZone: patch.timezone } : {}) };
        body.start = point(times.start);
        body.end = point(times.end);
      }
      if (patch.attendees !== undefined) {
        // The guest list is sent whole. Who already answered keeps their answer: their own record is sent back as it is.
        const now = await read(eventId, signal);
        if (now === null) throw new MailConnectorError('not-found', 'Google Calendar no longer has that entry.');
        const held = new Map<string, unknown>();
        for (const attendee of arrayField(now, 'attendees')) {
          const email = stringField(attendee, 'email');
          if (email !== undefined) held.set(email.toLowerCase(), attendee);
        }
        body.attendees = patch.attendees.map((email) => held.get(email.toLowerCase()) ?? { email });
      }
      const made = (await change({ method: 'PATCH', path: eventPath(eventId), query: telling(opts), json: body, ...ifMatch(opts) }, signal)).json();
      const etag = stringField(made, 'etag');
      return etag !== undefined && etag !== '' ? { etag } : {};
    },

    async cancel(eventId: string, opts: CalendarChangeOptions, signal: AbortSignal): Promise<void> {
      await change({ method: 'DELETE', path: eventPath(eventId), query: telling(opts), ...ifMatch(opts) }, signal);
    },

    async create(input: CalendarEventInput, signal: AbortSignal): Promise<{ id: string }> {
      const times = eventTimes(input);
      const point = (value: string): Record<string, string> =>
        times.allDay ? { date: value } : { dateTime: value, ...(input.timezone !== undefined && input.timezone !== '' ? { timeZone: input.timezone } : {}) };
      const made = (
        await client.request(
          {
            method: 'POST',
            path: EVENTS,
            // Invitations go out only for an entry that was approved as one that sends them.
            query: { sendUpdates: input.sendsInvitations ? 'all' : 'none' },
            json: {
              summary: input.title,
              start: point(times.start),
              end: point(times.end),
              ...(input.location !== undefined && input.location !== '' ? { location: input.location } : {}),
              ...(input.description !== undefined && input.description !== '' ? { description: input.description } : {}),
              ...(input.attendees.length > 0 ? { attendees: input.attendees.map((email) => ({ email })) } : {}),
            },
          },
          signal,
        )
      ).json();
      const id = stringField(made, 'id');
      if (id === undefined) throw new MailConnectorError('protocol', 'Google Calendar did not confirm the new entry.');
      return { id };
    },
  };
}
