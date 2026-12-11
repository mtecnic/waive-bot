import type { CalendarEventInput } from '../../shared/calendar';
import { MailConnectorError } from '../mail/types';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/;
const WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Whether the calendar date at the front of a value exists. The runtime's
 * own date reading quietly turns 30 February into 2 March, which would put
 * an entry on a day nobody asked for.
 */
function realDate(value: string): boolean {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export interface EventTimes {
  /** As it is sent: a date, a wall-clock time (with `zoned` false), or a time with its offset. */
  start: string;
  end: string;
  allDay: boolean;
  /** The times carry their own offset, so they name one instant whatever the calendar's zone. */
  zoned: boolean;
}

/**
 * Reads the start and end of an entry about to be created, or says in plain
 * words why they cannot be used. Three forms are accepted, the same for
 * both ends: a date (an all-day entry), a time with its offset
 * ("2026-03-05T10:00:00+01:00"), or a wall-clock time together with a named
 * time zone. Anything else could land on the wrong hour, so it is refused.
 */
export function eventTimes(input: Pick<CalendarEventInput, 'start' | 'end' | 'timezone'>): EventTimes {
  const bad = (why: string): MailConnectorError => new MailConnectorError('protocol', why);
  const { start, end } = input;
  if (DATE_ONLY.test(start) && DATE_ONLY.test(end)) {
    if (!realDate(start) || !realDate(end) || !Number.isFinite(Date.parse(start)) || !Number.isFinite(Date.parse(end))) throw bad('The dates of the entry are not real dates.');
    // An all-day entry ends on the day after its last day; one day is the least it can last.
    if (Date.parse(end) <= Date.parse(start)) throw bad('An all-day entry must end on a later date than it starts (the end date is the day after the last day).');
    return { start, end, allDay: true, zoned: false };
  }
  if (WITH_OFFSET.test(start) && WITH_OFFSET.test(end)) {
    const a = Date.parse(start);
    const b = Date.parse(end);
    if (!realDate(start) || !realDate(end) || !Number.isFinite(a) || !Number.isFinite(b)) throw bad('The times of the entry are not real times.');
    if (b <= a) throw bad('The entry must end after it starts.');
    return { start, end, allDay: false, zoned: true };
  }
  if (LOCAL_TIME.test(start) && LOCAL_TIME.test(end)) {
    if (input.timezone === undefined || input.timezone === '') throw bad('A time without an offset needs a time zone (for example "Europe/Berlin").');
    try {
      new Intl.DateTimeFormat('en', { timeZone: input.timezone });
    } catch {
      throw bad('That time zone is not one the calendar knows. Use a name like "Europe/Berlin".');
    }
    const a = Date.parse(`${start}Z`);
    const b = Date.parse(`${end}Z`);
    if (!realDate(start) || !realDate(end) || !Number.isFinite(a) || !Number.isFinite(b)) throw bad('The times of the entry are not real times.');
    if (b <= a) throw bad('The entry must end after it starts.');
    return { start, end, allDay: false, zoned: false };
  }
  throw bad('Give the start and the end in the same form: both dates (all day), both times with an offset like +01:00, or both plain times together with a time zone.');
}
