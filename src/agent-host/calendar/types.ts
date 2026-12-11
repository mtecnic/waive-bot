/** The seams of the calendar subsystem. Types only. Event titles, places and descriptions are other people's words: untrusted. */
import type { CalendarEvent, CalendarEventInput, CalendarEventPatch, CalendarQuery } from '../../shared/calendar';
import type { Settings } from '../../shared/settings';
import type { AnyToolSpec } from '../contracts';

export interface CalendarConnector {
  list(query: CalendarQuery, signal: AbortSignal): Promise<CalendarEvent[]>;
  /** Creates exactly the event given. Whether it may be created was settled before this is called. */
  create(input: CalendarEventInput, signal: AbortSignal): Promise<{ id: string }>;
  /**
   * One entry as the calendar itself holds it now, with its version tag where the service gives one. Null
   * when there is no such entry. This, never a model's account of it, is what the owner is shown before a change.
   */
  get(eventId: string, signal: AbortSignal): Promise<(CalendarEvent & { etag?: string }) | null>;
  /**
   * Changes exactly the fields in `patch`. With `etag` the service refuses when the entry moved on since it
   * was read (a `CalendarChangedError`). Whether it may be changed was settled before this is called.
   */
  update(eventId: string, patch: CalendarEventPatch, opts: CalendarChangeOptions, signal: AbortSignal): Promise<{ etag?: string }>;
  /** Removes the entry (for a meeting: cancels it). The same `etag` rule as `update`. */
  cancel(eventId: string, opts: CalendarChangeOptions, signal: AbortSignal): Promise<void>;
}

export interface CalendarChangeOptions {
  /** The version the owner was shown. */
  etag?: string;
  /** Whether the service tells the other people. False changes the owner's own calendar only, where the service can do that. */
  notifyAttendees: boolean;
}

/** The entry is no longer what the owner was shown; nothing was changed. */
export class CalendarChangedError extends Error {
  constructor() {
    super('The calendar entry changed since it was read.');
    this.name = 'CalendarChangedError';
  }
}

export interface CalendarService {
  /** `calendar_events` and `calendar_create`; once built, `calendar_update` and `calendar_cancel` as well. */
  tools(): AnyToolSpec[];
  onSettingsChanged(settings: Settings): void;
}
