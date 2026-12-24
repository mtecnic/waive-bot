import { plainText, readLines } from './lines';
import type { TextLine } from './lines';
import { occurrences, readRule } from './recur';
import { ianaZone, localZone, namedZone, UTC, utcOf, wallOf } from './zones';
import type { Zone } from './zones';

/**
 * Calendar entries as calendar servers keep them (iCalendar, RFC 5545): one
 * file per entry, with a VEVENT for the entry, one more for each occurrence
 * that was moved, and the time zones it uses.
 *
 * Titles, places, notes and names in it are other people's words. They are
 * read as text and decide nothing here.
 */

export interface Component {
  name: string;
  lines: TextLine[];
  children: Component[];
  /** Where "BEGIN:" and "END:" of it stand in the text. */
  begin: TextLine;
  end: TextLine;
}

const MAX_DEPTH = 8;

/** The outermost parts of a file, or null when it is not one: a part that does not end, or ends out of turn. */
export function readComponents(text: string): Component[] | null {
  const lines = readLines(text);
  if (lines === null) return null;
  const top: Component[] = [];
  const stack: Omit<Component, 'end'>[] = [];
  for (const line of lines) {
    if (line.name === 'BEGIN') {
      if (stack.length >= MAX_DEPTH) return null;
      stack.push({ name: line.value.trim().toUpperCase(), lines: [], children: [], begin: line });
    } else if (line.name === 'END') {
      const open = stack.pop();
      if (open === undefined || open.name !== line.value.trim().toUpperCase()) return null;
      const done: Component = { ...open, end: line };
      const parent = stack.at(-1);
      if (parent === undefined) top.push(done);
      else parent.children.push(done);
    } else stack.at(-1)?.lines.push(line);
  }
  return stack.length === 0 && top.length > 0 ? top : null;
}

export const lineOf = (component: Component, name: string): TextLine | undefined => component.lines.find((line) => line.name === name);
export const linesOf = (component: Component, name: string): TextLine[] => component.lines.filter((line) => line.name === name);

const DAY = 86_400_000;

/** A moment in a file: a whole day, or a time on some zone's clock. */
export interface IcalTime {
  allDay: boolean;
  /** The day or time as written, in milliseconds as if it were UTC (see zones.ts). */
  wall: number;
  /** The instant. For a whole day, the wall time itself: a day has no instant. */
  utc: number;
  zone: Zone;
  /** The file's name for the zone, when it gives one. */
  tzid?: string;
}

/** The digits of a date or time as wall-clock milliseconds, or null when there is no such day or time. */
export function readWall(text: string): { wall: number; allDay: boolean; utc: boolean } | null {
  const found = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(text.trim().toUpperCase());
  if (found === null) return null;
  const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map((i) => Number(found[i] ?? '0')) as [number, number, number, number, number, number];
  if (year < 1 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 60) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCMonth() !== month - 1) return null;
  // A leap second is written as 60; no clock here has one.
  date.setUTCHours(hour, minute, Math.min(second, 59));
  return { wall: date.getTime(), allDay: found[4] === undefined, utc: found[7] === 'Z' };
}

/** "P1DT2H30M" as milliseconds. Null for anything else, a negative length among them. */
export function readDuration(text: string): number | null {
  const found = /^\+?P(?:(\d{1,4})W|(?:(\d{1,5})D)?(?:T(?:(\d{1,6})H)?(?:(\d{1,7})M)?(?:(\d{1,8})S)?)?)$/.exec(text.trim().toUpperCase());
  if (found === null || found.slice(1).every((part) => part === undefined)) return null;
  const n = (i: number): number => Number(found[i] ?? '0');
  return n(1) * 7 * DAY + n(2) * DAY + n(3) * 3_600_000 + n(4) * 60_000 + n(5) * 1000;
}

const offsetText = (text: string | undefined): number | null => {
  const found = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(text?.trim() ?? '');
  return found === null ? null : (found[1] === '-' ? -1 : 1) * (Number(found[2]) * 3600 + Number(found[3]) * 60 + Number(found[4] ?? '0')) * 1000;
};

/** Zones in files begin in 1601 and say "every year"; they are worked out for these years. */
const ZONE_FROM = Date.UTC(1900, 0, 1);
const ZONE_TO = Date.UTC(2100, 0, 1);
/** A zone with its whole history has some dozens of these. */
const MAX_ZONE_PARTS = 200;

/** The zone a file describes itself: when its clock changes, and by how much. Null when the description cannot be used. */
export function readZone(component: Component): Zone | null {
  const changes: { utc: number; to: number }[] = [];
  let before: number | null = null;
  let earliest = Number.POSITIVE_INFINITY;
  const parts = component.children.filter((part) => part.name === 'STANDARD' || part.name === 'DAYLIGHT');
  if (parts.length > MAX_ZONE_PARTS) return null;
  for (const part of parts) {
    const start = readWall(lineOf(part, 'DTSTART')?.value ?? '');
    const from = offsetText(lineOf(part, 'TZOFFSETFROM')?.value);
    const to = offsetText(lineOf(part, 'TZOFFSETTO')?.value);
    if (start === null || from === null || to === null) return null;
    if (start.wall < earliest) {
      earliest = start.wall;
      before = from;
    }
    const walls = [start.wall];
    for (const line of linesOf(part, 'RRULE')) {
      const rule = readRule(line.value);
      if (rule === null) return null;
      const until = rule.until === undefined ? null : readWall(rule.until);
      const found = occurrences({ rule, start: start.wall, from: Math.max(start.wall, ZONE_FROM), to: ZONE_TO, withinUntil: (wall) => until === null || wall - (until.utc ? from : 0) <= until.wall });
      if (found === null) return null;
      walls.push(...found);
    }
    for (const line of linesOf(part, 'RDATE')) for (const value of line.value.split(',')) {
      const at = readWall(value);
      if (at !== null) walls.push(at.wall);
    }
    for (const wall of walls) changes.push({ utc: wall - from, to });
  }
  if (changes.length === 0) return null;
  changes.sort((a, b) => a.utc - b.utc);
  const first = before ?? 0;
  return {
    offsetAt(utc) {
      let low = 0;
      let high = changes.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if ((changes[middle]?.utc ?? 0) <= utc) low = middle + 1;
        else high = middle;
      }
      return low === 0 ? first : (changes[low - 1]?.to ?? first);
    },
  };
}

/** One file, read: its entry, the occurrences that were changed, and its zones. */
export interface CalendarObject {
  text: string;
  calendar: Component;
  /** The entry itself. Absent where a file holds only changed occurrences (somebody was invited to one of many). */
  master: Component | undefined;
  /** Changed occurrences, and the worked-out ones of a server that did that. */
  instances: Component[];
  zoneFor(tzid: string): Zone;
}

export function readCalendarObject(text: string): CalendarObject | null {
  const calendar = readComponents(text)?.find((entry) => entry.name === 'VCALENDAR');
  if (calendar === undefined) return null;
  const events = calendar.children.filter((entry) => entry.name === 'VEVENT');
  if (events.length === 0) return null;
  const described = new Map(calendar.children.filter((entry) => entry.name === 'VTIMEZONE').map((entry) => [lineOf(entry, 'TZID')?.value.trim() ?? '', entry]));
  const zones = new Map<string, Zone>();
  const zoneFor = (tzid: string): Zone => {
    const have = zones.get(tzid);
    if (have !== undefined) return have;
    // The world's table first: it is kept up to date, and the copy in a file is as old as the file.
    const own = described.get(tzid.trim());
    const zone = namedZone(tzid) ?? (own === undefined ? null : readZone(own)) ?? ianaZone(tzid.trim()) ?? localZone();
    zones.set(tzid, zone);
    return zone;
  };
  const alone = events.filter((entry) => lineOf(entry, 'RECURRENCE-ID') === undefined);
  return { text, calendar, master: alone[0], instances: events.filter((entry) => entry !== alone[0]), zoneFor };
}

/** The moment one line names, or null when it names none. */
export function timeOf(line: TextLine | undefined, zoneFor: (tzid: string) => Zone): IcalTime | null {
  return line === undefined ? null : timeFrom(line.value, line.params.get('TZID')?.[0], zoneFor);
}

function timeFrom(value: string, tzid: string | undefined, zoneFor: (tzid: string) => Zone): IcalTime | null {
  const read = readWall(value);
  if (read === null) return null;
  if (read.allDay) return { allDay: true, wall: read.wall, utc: read.wall, zone: UTC };
  if (read.utc) return { allDay: false, wall: read.wall, utc: read.wall, zone: UTC };
  // Without a zone it is "9 o'clock wherever you are", and that is here.
  const zone = tzid === undefined ? localZone() : zoneFor(tzid);
  return { allDay: false, wall: read.wall, utc: utcOf(zone, read.wall), zone, ...(tzid !== undefined ? { tzid } : {}) };
}

/** What one VEVENT says, in the app's terms. */
export interface IcalEvent {
  start: IcalTime;
  /** How long it lasts. */
  length: number;
  title: string;
  location?: string;
  description?: string;
  /** Addresses in lower case; for a person without one, the words the file has for them. */
  attendees: string[];
  organizer?: string;
  cancelled: boolean;
}

function personOf(line: TextLine): string {
  const value = line.value.trim();
  const address = /^mailto:(.+)$/i.exec(value)?.[1] ?? line.params.get('EMAIL')?.[0] ?? (value.includes('@') && !value.includes(':') ? value : undefined);
  const text = address !== undefined ? address.trim().toLowerCase() : (line.params.get('CN')?.[0]?.trim() || value || 'somebody without a name');
  return text.slice(0, 320);
}

export function readEvent(component: Component, object: Pick<CalendarObject, 'zoneFor'>): IcalEvent | null {
  const start = timeOf(lineOf(component, 'DTSTART'), object.zoneFor);
  if (start === null) return null;
  const end = timeOf(lineOf(component, 'DTEND'), object.zoneFor);
  const lasts = readDuration(lineOf(component, 'DURATION')?.value ?? '');
  // Neither given: a whole day lasts that day, a time no time at all.
  let length = end !== null && end.allDay === start.allDay ? end.utc - start.utc : lasts !== null ? lasts : start.allDay ? DAY : 0;
  if (length < 0 || (start.allDay && length === 0)) length = start.allDay ? DAY : 0;
  const text = (name: string): string | undefined => {
    const value = lineOf(component, name)?.value;
    const plain = value === undefined ? '' : plainText(value).trim();
    return plain === '' ? undefined : plain;
  };
  const location = text('LOCATION');
  const description = text('DESCRIPTION');
  const organizer = lineOf(component, 'ORGANIZER');
  return {
    start,
    length,
    title: text('SUMMARY') ?? '',
    ...(location !== undefined ? { location } : {}),
    ...(description !== undefined ? { description } : {}),
    attendees: [...new Set(linesOf(component, 'ATTENDEE').map(personOf))],
    ...(organizer !== undefined ? { organizer: personOf(organizer) } : {}),
    cancelled: lineOf(component, 'STATUS')?.value.trim().toUpperCase() === 'CANCELLED',
  };
}

/** One time an entry takes place. */
export interface Occurrence {
  event: IcalEvent;
  start: number;
  end: number;
  /** Set for one of a repeating entry: the moment it was planned for, which tells it from the others. */
  instance?: number;
  /** The entry repeats in a way that is not worked out here, so this one stands for all of them. */
  notWorkedOut?: boolean;
}

/** Whether an entry takes place more than once. */
export function repeats(component: Component): boolean {
  return component.lines.some((line) => line.name === 'RRULE' || line.name === 'RDATE' || line.name === 'EXRULE');
}

/** More dates than this added to or taken out of one entry are not worked out. */
const MAX_DATES = 5000;

/**
 * Every time a file's entry takes place between two instants, or at least the
 * first `max` of them. `null` when the entry has no time that can be read.
 *
 * A whole day is compared as that day in UTC: near midnight it can be a day
 * too many at an edge of the period, never one too few.
 */
export function occurrencesOf(object: CalendarObject, from: number, to: number, max: number): Occurrence[] | null {
  const out: Occurrence[] = [];
  const near = (start: number, end: number): boolean => start < to && (end > from || (end === start && start >= from));
  let unreadable = false;
  /** The moment each changed occurrence stands in for. */
  const replaced = new Set<number>();
  let following = false;
  const master = object.master === undefined ? null : readEvent(object.master, object);

  for (const component of object.instances) {
    const line = lineOf(component, 'RECURRENCE-ID');
    const event = readEvent(component, object);
    const planned = timeOf(line, object.zoneFor);
    if (line?.params.get('RANGE') !== undefined) following = true;
    if (planned !== null) replaced.add(planned.utc);
    if (event === null) {
      unreadable = true;
      continue;
    }
    const end = event.start.utc + event.length;
    if (!event.cancelled && near(event.start.utc, end)) out.push({ event, start: event.start.utc, end, ...(planned !== null ? { instance: planned.utc } : {}) });
  }

  if (object.master !== undefined) {
    if (master === null) return null;
    const { start, length } = master;
    if (!repeats(object.master)) {
      if (!master.cancelled && near(start.utc, start.utc + length)) out.push({ event: master, start: start.utc, end: start.utc + length });
    } else if (!master.cancelled) {
      const walls = following ? null : wallsOf(object.master, object, start, from - length - 2 * DAY, to + 2 * DAY, max + replaced.size + Math.ceil(length / DAY) + 8);
      if (walls === null) out.push({ event: master, start: start.utc, end: start.utc + length, notWorkedOut: true });
      else {
        for (const wall of walls) {
          const at = start.allDay ? wall : utcOf(start.zone, wall);
          if (!replaced.has(at) && near(at, at + length)) out.push({ event: master, start: at, end: at + length, instance: at });
        }
      }
    }
  }
  return unreadable && out.length === 0 ? null : out;
}

/** The wall-clock beginnings of a repeating entry in a stretch of time: its rule, more dates, less the ones taken out. */
function wallsOf(component: Component, object: CalendarObject, start: IcalTime, from: number, to: number, max: number): number[] | null {
  const rules = linesOf(component, 'RRULE');
  if (rules.length > 1 || lineOf(component, 'EXRULE') !== undefined) return null;
  const datesOf = (name: string): { value: string; tzid: string | undefined }[] => linesOf(component, name).flatMap((line) => line.value.split(',').map((value) => ({ value, tzid: line.params.get('TZID')?.[0] })));
  const more = datesOf('RDATE');
  const without = datesOf('EXDATE');
  // "This long from here" instead of a moment is not worked out either.
  if (more.length + without.length > MAX_DATES || more.some((date) => date.value.includes('/'))) return null;
  const walls = new Set<number>();
  // In the zone's own time: the stretch was widened by two days, more than any zone is away from UTC.
  if (rules[0] === undefined) walls.add(start.wall);
  else {
    const rule = readRule(rules[0].value);
    if (rule === null) return null;
    const until = rule.until === undefined ? null : readWall(rule.until);
    const found = occurrences({
      rule,
      start: start.wall,
      from,
      to,
      max: max + without.length,
      withinUntil: (wall) => {
        if (until === null) return true;
        // A day as the end means that whole day; an instant is compared as an instant.
        if (until.allDay) return wall < until.wall + DAY;
        return until.utc && !start.allDay ? utcOf(start.zone, wall) <= until.wall : wall <= until.wall;
      },
    });
    if (found === null) return null;
    for (const wall of found) walls.add(wall);
  }
  const inZone = (time: IcalTime): number => (start.allDay || time.allDay ? time.wall : wallOf(start.zone, time.utc));
  for (const date of more) {
    const time = timeFrom(date.value, date.tzid, object.zoneFor);
    if (time !== null) walls.add(inZone(time));
  }
  // Some programs take out a whole day where the entry has a time.
  const days = new Set<number>();
  for (const date of without) {
    const time = timeFrom(date.value, date.tzid, object.zoneFor);
    if (time !== null && time.allDay && !start.allDay) days.add(time.wall);
    else if (time !== null) walls.delete(inZone(time));
  }
  return [...walls].filter((wall) => !days.has(Math.floor(wall / DAY) * DAY)).sort((a, b) => a - b);
}
