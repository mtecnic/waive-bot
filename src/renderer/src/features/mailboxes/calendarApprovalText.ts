import { CalendarChangeInput, CalendarEventInput } from '../../../../shared/calendar';
import type { CalendarPlace } from '../../../../shared/calendar';
import type { ApprovalDescription, DescribeContext } from '../approvals/describers';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const HAS_OFFSET = /(Z|[+-]\d{2}:\d{2})$/;

const TITLE = 'Add a calendar entry';

/**
 * One end of the entry as the owner would say it. A wall-clock time is shown
 * exactly as it will be written into the calendar; a time that carries an
 * offset is shown as written too, because turning it into this computer's
 * time could show a different hour than the one that was approved.
 */
function when(value: string, timezone: string | undefined): string {
  if (DATE_ONLY.test(value)) return value;
  if (!LOCAL_TIME.test(value)) return value;
  const day = value.slice(0, 10);
  const time = value.slice(11, 16);
  const rest = value.slice(16).replace(/^:\d{2}(\.\d{1,3})?/, '');
  if (HAS_OFFSET.test(value)) return `${day} at ${time} (${rest === 'Z' ? 'UTC' : `UTC${rest}`})`;
  return `${day} at ${time}${timezone !== undefined && timezone !== '' ? ` (${timezone})` : ''}`;
}

/** An all-day entry ends on the day after its last day; the owner is shown the last day. */
function lastDay(end: string): string {
  const ms = Date.parse(`${end}T00:00:00Z`);
  return Number.isFinite(ms) ? new Date(ms - 86_400_000).toISOString().slice(0, 10) : end;
}

/** Which calendar, where a mailbox can have several. One can be private and the next one shared, so the yes is for this one only. */
const placeLines = (place: CalendarPlace | undefined): ApprovalDescription['lines'] => (place === undefined ? [] : [{ label: 'Calendar', value: place.name === '' ? place.address : place.name }]);

/**
 * A calendar entry about to be created, in full and in the owner's words:
 * what, when, where, who would be invited, and the notes. Every word comes
 * from the entry the approval is bound to; nothing is shortened. A payload
 * that is not a calendar entry gets the title alone, so the page shows it
 * exactly as it is stored.
 */
export function describeCalendarEvent(payload: unknown, context?: DescribeContext): ApprovalDescription | null {
  // A change or a cancellation carries `op`; a new entry never does.
  if (typeof payload === 'object' && payload !== null && 'op' in payload) return describeCalendarChange(payload, context);
  const parsed = CalendarEventInput.safeParse(payload);
  if (!parsed.success) return { title: TITLE, lines: [] };
  const entry = parsed.data;
  const allDay = DATE_ONLY.test(entry.start) && DATE_ONLY.test(entry.end);
  const lines: ApprovalDescription['lines'] = [
    // By its address, as on the mailbox's own card. The internal id says nothing to the owner, and two ids can look alike.
    { label: 'Calendar of', value: context?.mailboxAddress?.(entry.mailboxId) ?? `a mailbox that is no longer connected (${entry.mailboxId})` },
    ...placeLines(entry.calendar),
    { label: 'Title', value: entry.title },
  ];
  if (allDay) {
    const last = lastDay(entry.end);
    lines.push({ label: 'When', value: last === entry.start ? `${entry.start}, all day` : `${entry.start} to ${last}, all day` });
  } else {
    lines.push({ label: 'Starts', value: when(entry.start, entry.timezone) });
    lines.push({ label: 'Ends', value: when(entry.end, entry.timezone) });
  }
  if (entry.location !== undefined && entry.location !== '') lines.push({ label: 'Where', value: entry.location });
  // Both the guest list and the flag are shown; they are checked against each other again when the entry is created.
  if (entry.attendees.length > 0 || entry.sendsInvitations) {
    lines.push({ label: 'Invites', value: entry.attendees.length > 0 ? entry.attendees.join(', ') : 'nobody listed' });
    lines.push({
      label: 'Invitations',
      value: entry.sendsInvitations
        ? `An invitation is sent in your name to ${entry.attendees.length === 1 ? 'this person' : `these ${entry.attendees.length} people`} as soon as you allow this.`
        : 'No invitation is sent.',
    });
  } else {
    lines.push({ label: 'Invites', value: 'Nobody. No invitation is sent.' });
  }
  return { title: entry.attendees.length > 0 ? 'Add a calendar entry and invite people' : TITLE, lines, ...(entry.description !== undefined && entry.description !== '' ? { body: entry.description } : {}) };
}

/** How times are put into words. Tests fix both; the page uses this computer's own. */
export interface CalendarTextOptions {
  timeZone?: string;
  locale?: string;
}

interface Moment {
  /** "Tue 3 Mar" */
  day: string;
  year: string;
  /** "10:00"; absent for a whole day. */
  time?: string;
  /** Said after the time when it is not this computer's clock: "Europe/Berlin time". */
  zone?: string;
}

function parts(date: Date, timeZone: string | undefined, locale: string | undefined): Record<string, string> {
  const format = new Intl.DateTimeFormat(locale ?? 'en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(timeZone !== undefined ? { timeZone } : {}) });
  const out: Record<string, string> = {};
  for (const part of format.formatToParts(date)) out[part.type] = part.value;
  return out;
}

/**
 * One end of an entry in words. A moment that names one instant (it carries an offset) is shown on this
 * computer's clock, so "now" and "after" can be compared at a glance even when one was read from the
 * calendar in UTC and the other was written with an offset. A wall-clock time with a named zone is shown
 * as written, with the zone said. Null for something that is not a time.
 */
function moment(value: string, zone: string | undefined, options: CalendarTextOptions): Moment | null {
  const wall = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2})(?::\d{2}(?:\.\d{1,7})?)?)?$/.exec(value);
  if (wall !== null) {
    // Read as UTC and shown as UTC: the day and hour are the ones written, whatever this computer's zone.
    const at = new Date(`${wall[1] ?? ''}T${wall[2] ?? '00'}:${wall[3] ?? '00'}:00Z`);
    if (Number.isNaN(at.getTime())) return null;
    const p = parts(at, 'UTC', options.locale);
    const day = `${p['weekday'] ?? ''} ${p['day'] ?? ''} ${p['month'] ?? ''}`;
    // Midnight without an offset is how a whole-day entry is read back from a calendar.
    if (wall[2] === undefined || (zone === undefined && wall[2] === '00' && wall[3] === '00')) return { day, year: p['year'] ?? '' };
    return { day, year: p['year'] ?? '', time: `${wall[2]}:${wall[3] ?? '00'}`, ...(zone !== undefined && zone !== '' ? { zone: `${zone} time` } : {}) };
  }
  if (!HAS_OFFSET.test(value)) return null;
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return null;
  const p = parts(at, options.timeZone, options.locale);
  return { day: `${p['weekday'] ?? ''} ${p['day'] ?? ''} ${p['month'] ?? ''}`, year: p['year'] ?? '', time: `${p['hour'] ?? ''}:${p['minute'] ?? ''}` };
}

const short = (m: Moment): string => (m.time === undefined ? m.day : `${m.day} ${m.time}`);

/** "Tue 3 Mar 2026, 10:00 to 11:00", "Thu 5 Mar 2026, all day", or the raw values when they cannot be read. */
function span(start: string, end: string, zone: string | undefined, options: CalendarTextOptions): string {
  const a = moment(start, zone, options);
  const b = moment(end, zone, options);
  if (a === null || b === null) return `${start} to ${end}`;
  const suffix = a.zone !== undefined ? ` (${a.zone})` : '';
  if (a.time === undefined || b.time === undefined) {
    // A whole-day entry ends on the day after its last day; the owner is shown the last day.
    const last = moment(lastDay(end.slice(0, 10)), undefined, options);
    return last === null || last.day === a.day ? `${a.day} ${a.year}, all day` : `${a.day} ${a.year} to ${last.day} ${last.year}, all day`;
  }
  return a.day === b.day && a.year === b.year ? `${a.day} ${a.year}, ${a.time} to ${b.time}${suffix}` : `${a.day} ${a.year}, ${a.time} to ${b.day} ${b.year}, ${b.time}${suffix}`;
}

const people = (count: number): string => (count === 1 ? '1 person' : `${count} people`);

/**
 * A change to, or the cancelling of, an entry that exists: the entry as the calendar holds it now beside
 * what it would become, in plain words, and who would be told. "Now" is what the app read from the calendar
 * just before asking, never a bot's account of it. A payload that is not such a change gets a title alone,
 * so the page shows it exactly as it is stored.
 */
export function describeCalendarChange(payload: unknown, context?: DescribeContext, options: CalendarTextOptions = {}): ApprovalDescription | null {
  const parsed = CalendarChangeInput.safeParse(payload);
  if (!parsed.success) return { title: 'Change a calendar entry', lines: [] };
  const { op, before, patch, notifyAttendees, mailboxId, calendar } = parsed.data;
  const address = context?.mailboxAddress?.(mailboxId);
  const name = before.title.trim() === '' ? '(no title)' : before.title;
  const own = address?.toLowerCase();
  const guestsNow = before.attendees.filter((guest) => guest !== own);
  const guestsAfter = (patch?.attendees ?? before.attendees).filter((guest) => guest !== own);
  const told = [...new Set([...guestsNow, ...guestsAfter])].sort();
  const telling = notifyAttendees ? `${people(told.length)} will be told` : 'nobody else is told';

  const lines: ApprovalDescription['lines'] = [{ label: 'Calendar of', value: address ?? `a mailbox that is no longer connected (${mailboxId})` }, ...placeLines(calendar)];
  const now = span(before.start, before.end, undefined, options);
  const from = moment(before.start, undefined, options);

  if (op === 'cancel') {
    lines.push({ label: 'In short', value: `Cancel '${name}' on ${from !== null ? short(from) : before.start}; ${telling}` });
    lines.push({ label: 'Entry', value: name });
    lines.push({ label: 'When', value: now });
    lines.push({ label: 'After', value: 'The entry is removed from the calendar.' });
  } else {
    const moves = patch?.start !== undefined && patch.end !== undefined;
    const to = moves ? moment(patch.start ?? '', patch.timezone, options) : null;
    const renamed = patch?.title !== undefined && patch.title !== before.title;
    const other = [
      ...(renamed ? ['the title'] : []),
      ...(patch?.location !== undefined ? ['the place'] : []),
      ...(patch?.description !== undefined ? ['the notes'] : []),
      ...(patch?.attendees !== undefined ? ['the guests'] : []),
    ];
    const moved = moves ? `Move '${name}' from ${from !== null ? short(from) : before.start} to ${to !== null ? `${short(to)}${to.zone !== undefined ? ` (${to.zone})` : ''}` : (patch.start ?? '')}` : `Change ${other.join(', ') || 'details'} of '${name}'`;
    lines.push({ label: 'In short', value: `${moved}${moves && other.length > 0 ? `, and change ${other.join(', ')}` : ''}; ${telling}` });
    lines.push({ label: 'Entry', value: name });
    if (renamed) lines.push({ label: 'New title', value: patch.title ?? '' });
    lines.push({ label: moves ? 'Now' : 'When', value: now });
    if (moves) lines.push({ label: 'After', value: span(patch.start ?? '', patch.end ?? '', patch.timezone, options) });
    if (patch?.location !== undefined) lines.push({ label: 'New place', value: patch.location === '' ? '(none)' : patch.location });
    if (patch?.attendees !== undefined) {
      const added = guestsAfter.filter((guest) => !guestsNow.includes(guest));
      const removed = guestsNow.filter((guest) => !guestsAfter.includes(guest));
      lines.push({ label: 'Guests now', value: guestsNow.length > 0 ? guestsNow.join(', ') : 'nobody' });
      lines.push({ label: 'Guests after', value: guestsAfter.length > 0 ? guestsAfter.join(', ') : 'nobody' });
      if (added.length > 0) lines.push({ label: 'Added', value: added.join(', ') });
      if (removed.length > 0) lines.push({ label: 'Removed', value: removed.join(', ') });
    }
  }
  // The flag and the names are both shown; they are checked against the entry again when the change is made.
  lines.push({
    label: 'Who is told',
    value: notifyAttendees
      ? `${told.length > 0 ? told.join(', ') : 'the people on the entry'}. ${op === 'cancel' ? 'A cancellation' : 'A notice of the change'} is sent in your name as soon as you allow this.`
      : 'Nobody. No notice is sent.',
  });
  if (from?.time !== undefined) lines.push({ label: 'Times', value: 'Shown on this computer\u2019s clock unless a time zone is named.' });
  const title = op === 'cancel' ? 'Cancel a calendar entry' : patch?.start !== undefined ? 'Move a calendar entry' : 'Change a calendar entry';
  return {
    title: notifyAttendees ? `${title} and tell people` : title,
    lines,
    ...(op === 'update' && patch?.description !== undefined && patch.description !== '' ? { body: patch.description } : {}),
  };
}
