import { z } from 'zod';
import { ID_PATTERN } from './ids';
import { EmailAddress } from './mail';

/** One event as read from a calendar. Titles, places and descriptions are other people's words: untrusted. */
export interface CalendarEvent {
  id: string;
  title: string;
  /** ISO 8601. For an all-day event, the date at midnight in the calendar's zone. */
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  attendees: string[];
  organizer?: string;
  description?: string;
  /** Which calendar it is in, where a mailbox has more than one in use. The calendar's own name: untrusted. */
  calendar?: string;
  /** One plain sentence, in the app's words, about an entry that takes place more than once. */
  repeats?: string;
}

/**
 * Which of a mailbox's calendars an entry is in, or goes into. Only for a
 * password mailbox, where the owner chose the calendars: one of them can be
 * shared with others and the next one private, so a yes is for one of them.
 */
export const CalendarPlace = z.object({
  /** The calendar's address as it is kept in settings. This is what a yes is bound to. */
  address: z.string().min(1).max(1000),
  /** What the owner saw it called when they chose it. The server's own words. */
  name: z.string().max(200),
});
export type CalendarPlace = z.infer<typeof CalendarPlace>;

/**
 * An event a bot wants to add. This object is the approval payload: what the
 * owner reads in the inbox is exactly what is created. An event with
 * attendees sends invitations in the owner's name, so it is always asked.
 */
export const CalendarEventInput = z.object({
  mailboxId: z.string().regex(ID_PATTERN),
  calendar: CalendarPlace.optional(),
  title: z.string().min(1).max(300),
  /** ISO 8601. */
  start: z.string().min(1).max(64),
  end: z.string().min(1).max(64),
  /** IANA name; the calendar's own zone when absent. */
  timezone: z.string().max(64).optional(),
  location: z.string().max(500).optional(),
  description: z.string().max(4000).optional(),
  attendees: z.array(EmailAddress).max(50),
  sendsInvitations: z.boolean(),
});
export type CalendarEventInput = z.infer<typeof CalendarEventInput>;

export const CalendarQuery = z.object({
  mailboxId: z.string().regex(ID_PATTERN),
  /** ISO 8601. */
  from: z.string().min(1).max(64),
  to: z.string().min(1).max(64),
  text: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export type CalendarQuery = z.infer<typeof CalendarQuery>;

/** What may be changed on an existing entry. A field left out stays as it is. */
export const CalendarEventPatch = z.object({
  title: z.string().min(1).max(300).optional(),
  /** ISO 8601. */
  start: z.string().min(1).max(64).optional(),
  end: z.string().min(1).max(64).optional(),
  timezone: z.string().max(64).optional(),
  location: z.string().max(500).optional(),
  description: z.string().max(4000).optional(),
  attendees: z.array(EmailAddress).max(50).optional(),
});
export type CalendarEventPatch = z.infer<typeof CalendarEventPatch>;

/**
 * A change to, or the cancelling of, an entry that exists (requirement E19).
 * This object is the approval payload. `before` is the entry as the app read
 * it from the calendar itself just before asking, never as a model
 * described it, so the owner sees what is being changed; `etag` lets the
 * calendar refuse the change if the entry moved on meanwhile. A change that
 * notifies other people sends mail in the owner's name and always asks.
 */
export const CalendarChangeInput = z
  .object({
    op: z.enum(['update', 'cancel']),
    mailboxId: z.string().regex(ID_PATTERN),
    calendar: CalendarPlace.optional(),
    eventId: z.string().min(1).max(1024),
    before: z.object({
      title: z.string().max(300),
      start: z.string().min(1).max(64),
      end: z.string().min(1).max(64),
      attendees: z.array(z.string().max(320)).max(200),
      etag: z.string().max(512).optional(),
    }),
    patch: CalendarEventPatch.optional(),
    notifyAttendees: z.boolean(),
  })
  .refine((change) => (change.op === 'update') === (change.patch !== undefined), { message: 'An update names what changes; a cancellation names nothing.', path: ['patch'] });
export type CalendarChangeInput = z.infer<typeof CalendarChangeInput>;
