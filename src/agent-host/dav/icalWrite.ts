import type { CalendarEventInput, CalendarEventPatch } from '../../shared/calendar';
import { withoutHidden } from '../../shared/plainText';
import { eventTimes } from '../calendar/times';
import { lineOf, linesOf, readCalendarObject, readEvent, timeOf } from './ical';
import type { CalendarObject, Component } from './ical';
import { escapeText, foldLine } from './lines';
import { ianaZone, UTC, utcOf, wallOf } from './zones';

/**
 * Calendar files this app writes: a new entry, and an entry it changes. A
 * change touches the lines it is about and nothing else, so what another
 * program keeps in the entry (its alarms, its colours, its own notes) is
 * still there afterwards, byte for byte.
 */

const DAY = 86_400_000;

const pad = (n: number, size = 2): string => String(n).padStart(size, '0');
const dateText = (wall: number): string => {
  const at = new Date(wall);
  return `${pad(at.getUTCFullYear(), 4)}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}`;
};
const timeText = (wall: number): string => {
  const at = new Date(wall);
  return `${dateText(wall)}T${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}${pad(at.getUTCSeconds())}`;
};
export const utcText = (utc: number): string => `${timeText(utc)}Z`;

/** The two ends of an entry as instants, or as days. The caller has had the times checked (calendar/times.ts). */
function moments(input: Pick<CalendarEventInput, 'start' | 'end' | 'timezone'>): { allDay: boolean; start: number; end: number } {
  const times = eventTimes(input);
  // A calendar file has no parts of a second.
  const whole = (value: string): number => Math.floor(Date.parse(value) / 1000) * 1000;
  if (times.allDay || times.zoned) return { allDay: times.allDay, start: whole(times.start), end: whole(times.end) };
  const zone = ianaZone(input.timezone ?? '') ?? UTC;
  return { allDay: false, start: utcOf(zone, whole(`${times.start}Z`)), end: utcOf(zone, whole(`${times.end}Z`)) };
}

/**
 * A new entry as a file. Times are written as instants, so no description of
 * a time zone has to travel with it and no program can read it differently.
 */
export function newEntry(input: CalendarEventInput, uid: string, now: Date): string {
  const at = moments(input);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//waivebot//calendar//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${utcText(now.getTime())}`,
    at.allDay ? `DTSTART;VALUE=DATE:${dateText(at.start)}` : `DTSTART:${utcText(at.start)}`,
    at.allDay ? `DTEND;VALUE=DATE:${dateText(at.end)}` : `DTEND:${utcText(at.end)}`,
    `SUMMARY:${escapeText(input.title)}`,
    ...(input.location !== undefined && input.location !== '' ? [`LOCATION:${escapeText(input.location)}`] : []),
    ...(input.description !== undefined && input.description !== '' ? [`DESCRIPTION:${escapeText(input.description)}`] : []),
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return lines.map((line) => foldLine(line)).join('');
}

/** A time in the zone the entry already names, where that zone gives the same instant back; otherwise as an instant. */
function timeLine(name: string, utc: number, component: Component, object: CalendarObject): string {
  const was = timeOf(lineOf(component, name) ?? lineOf(component, 'DTSTART'), object.zoneFor);
  if (was?.tzid !== undefined && !/["\n\r]/.test(was.tzid)) {
    const wall = wallOf(was.zone, utc);
    if (utcOf(was.zone, wall) === utc) return `${name};TZID=${/[:;,]/.test(was.tzid) ? `"${was.tzid}"` : was.tzid}:${timeText(wall)}`;
  }
  return `${name}:${utcText(utc)}`;
}

/**
 * The file with exactly the fields of `patch` changed in its one entry. Null
 * when the result would not read back as what was asked for: then nothing is
 * written, rather than something the owner did not say yes to.
 */
export function patchEntry(object: CalendarObject, patch: CalendarEventPatch, now: Date): string | null {
  const component = object.master;
  if (component === undefined) return null;
  const { text } = object;
  const lineEnd = text.slice(component.begin.start, component.begin.end).endsWith('\r\n') ? '\r\n' : '\n';
  const edits: { start: number; end: number; text: string }[] = [];
  // New lines go in front of the first part inside the entry (an alarm), where the entry's own lines end.
  const room = component.children[0]?.begin.start ?? component.end.start;
  /** One line in the place of every line with that name; null takes them out. */
  const set = (name: string, line: string | null): void => {
    const now = linesOf(component, name);
    now.forEach((entry, i) => edits.push({ start: entry.start, end: entry.end, text: i === 0 && line !== null ? foldLine(line, lineEnd) : '' }));
    if (now.length === 0 && line !== null) edits.push({ start: room, end: room, text: foldLine(line, lineEnd) });
  };
  const setText = (name: string, value: string): void => set(name, value === '' ? null : `${name}:${escapeText(value)}`);

  if (patch.title !== undefined) setText('SUMMARY', patch.title);
  if (patch.location !== undefined) {
    setText('LOCATION', patch.location);
    // The same place said another way, which would now be a different one.
    set('X-APPLE-STRUCTURED-LOCATION', null);
    set('GEO', null);
  }
  if (patch.description !== undefined) {
    setText('DESCRIPTION', patch.description);
    set('X-ALT-DESC', null);
  }
  let times: ReturnType<typeof moments> | undefined;
  if (patch.start !== undefined && patch.end !== undefined) {
    times = moments({ start: patch.start, end: patch.end, ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}) });
    set('DTSTART', times.allDay ? `DTSTART;VALUE=DATE:${dateText(times.start)}` : timeLine('DTSTART', times.start, component, object));
    set('DTEND', times.allDay ? `DTEND;VALUE=DATE:${dateText(times.end)}` : timeLine('DTEND', times.end, component, object));
    set('DURATION', null);
    // Outlook's own mark for a whole day, which would now contradict the times.
    set('X-MICROSOFT-CDO-ALLDAYEVENT', null);
    const sequence = lineOf(component, 'SEQUENCE');
    if (sequence !== undefined && /^\d{1,9}$/.test(sequence.value.trim())) set('SEQUENCE', `SEQUENCE:${String(Number(sequence.value) + 1)}`);
  }
  set('DTSTAMP', `DTSTAMP:${utcText(now.getTime())}`);
  if (lineOf(component, 'LAST-MODIFIED') !== undefined) set('LAST-MODIFIED', `LAST-MODIFIED:${utcText(now.getTime())}`);

  let out = '';
  let at = 0;
  for (const edit of edits.map((entry, i) => ({ ...entry, i })).sort((a, b) => a.start - b.start || a.i - b.i)) {
    out += text.slice(at, edit.start) + edit.text;
    at = edit.end;
  }
  out += text.slice(at);

  const again = readCalendarObject(out);
  const event = again?.master === undefined ? null : readEvent(again.master, again);
  if (event === null) return null;
  const same = (written: string | undefined, read: string | undefined): boolean => written === undefined || flat(written) === flat(read ?? '');
  if (!same(patch.title, event.title) || !same(patch.location, event.location) || !same(patch.description, event.description)) return null;
  if (times !== undefined) {
    const length = times.end - times.start;
    if (event.start.allDay !== times.allDay || event.start.utc !== times.start || event.length !== (times.allDay ? Math.max(length, DAY) : length)) return null;
  }
  return out;
}

/** Text compared by what can be read in it: how it was broken into lines and spaces does not matter. */
// eslint-disable-next-line no-control-regex -- the characters escapeText leaves out
const flat = (text: string): string => withoutHidden(text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ')).trim();
