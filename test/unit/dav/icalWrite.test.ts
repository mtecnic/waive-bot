import { describe, expect, it } from 'vitest';
import type { CalendarEventInput, CalendarEventPatch } from '../../../src/shared/calendar';
import { readCalendarObject, readEvent } from '../../../src/agent-host/dav/ical';
import { newEntry, patchEntry } from '../../../src/agent-host/dav/icalWrite';

const NOW = new Date('2026-03-01T12:00:00Z');
const input = (over: Partial<CalendarEventInput>): CalendarEventInput => ({ mailboxId: 'shop', title: 'Visit', start: '2026-07-05T10:00:00+02:00', end: '2026-07-05T11:00:00+02:00', attendees: [], sendsInvitations: false, ...over });

/** As a calendar program writes it, with things this app knows nothing about. */
const KEPT = [
  'BEGIN:VCALENDAR',
  'PRODID:-//Some Program//EN',
  'X-WR-CALNAME:Work',
  'BEGIN:VTIMEZONE',
  'TZID:Europe/Berlin',
  'BEGIN:STANDARD',
  'DTSTART:19701025T030000',
  'TZOFFSETFROM:+0200',
  'TZOFFSETTO:+0100',
  'END:STANDARD',
  'END:VTIMEZONE',
  'BEGIN:VEVENT',
  'UID:abc-1',
  'SUMMARY;LANGUAGE=de:Zahnarzt mit einem sehr langen Titel\\, der ueber die Zeile h',
  ' inaus geht',
  'DTSTART;TZID=Europe/Berlin:20260705T100000',
  'DTEND;TZID=Europe/Berlin:20260705T110000',
  'X-COLOUR;X-WHAT="a;b:c":#ff0000',
  'LOCATION:Haupt',
  ' strasse 1',
  'X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-TITLE=Hauptstrasse:geo:52.5\\,13.4',
  'SEQUENCE:4',
  'DTSTAMP:20260101T000000Z',
  'CATEGORIES:Arzt,Privat',
  'BEGIN:VALARM',
  'ACTION:DISPLAY',
  'DESCRIPTION:Reminder',
  'TRIGGER:-PT15M',
  'END:VALARM',
  'END:VEVENT',
  'END:VCALENDAR',
  '',
].join('\r\n');

const patched = (text: string, patch: CalendarEventPatch): string => {
  const object = readCalendarObject(text);
  const out = object === null ? null : patchEntry(object, patch, NOW);
  if (out === null) throw new Error('not patched');
  return out;
};
const eventIn = (text: string) => {
  const object = readCalendarObject(text);
  return object?.master === undefined ? null : readEvent(object.master, object);
};
/** Lines that are in one text and not in the other. */
const changes = (before: string, after: string): { gone: string[]; added: string[] } => {
  const a = before.split('\r\n');
  const b = after.split('\r\n');
  return { gone: a.filter((line) => !b.includes(line)), added: b.filter((line) => !a.includes(line)) };
};

describe('writing a new entry', () => {
  it('writes instants, whole days and escaped text', () => {
    const text = newEntry(input({ title: 'Lunch, then; talk', location: 'Room\\1', description: 'one\ntwo', start: '2026-07-05T10:00', end: '2026-07-05T11:00', timezone: 'Europe/Berlin' }), 'u-1', NOW);
    expect(text).toContain('DTSTART:20260705T080000Z\r\n');
    expect(text).toContain('DTEND:20260705T090000Z\r\n');
    expect(text).toContain('SUMMARY:Lunch\\, then\\; talk\r\n');
    expect(eventIn(text)).toMatchObject({ title: 'Lunch, then; talk', location: 'Room\\1', description: 'one\ntwo', attendees: [] });
    const day = newEntry(input({ start: '2026-07-05', end: '2026-07-07' }), 'u-2', NOW);
    expect(day).toContain('DTSTART;VALUE=DATE:20260705\r\nDTEND;VALUE=DATE:20260707\r\n');
    expect(text.split('\r\n').at(-1)).toBe('');
  });

  it('cannot be talked into more lines than it writes', () => {
    const text = newEntry(input({ title: 'x\r\nATTENDEE:mailto:a@b.example', description: 'y\nEND:VEVENT\nBEGIN:VEVENT\nRRULE:FREQ=DAILY' }), 'u-3', NOW);
    const object = readCalendarObject(text);
    expect(object?.calendar.children).toHaveLength(1);
    expect(object?.master?.lines.map((line) => line.name)).toEqual(['UID', 'DTSTAMP', 'DTSTART', 'DTEND', 'SUMMARY', 'DESCRIPTION']);
  });
});

describe('changing an entry', () => {
  it('changes the title and leaves every other byte as it was', () => {
    const after = patched(KEPT, { title: 'Zahnarzt' });
    expect(changes(KEPT, after)).toEqual({
      gone: ['SUMMARY;LANGUAGE=de:Zahnarzt mit einem sehr langen Titel\\, der ueber die Zeile h', ' inaus geht', 'DTSTAMP:20260101T000000Z'],
      added: ['SUMMARY:Zahnarzt', 'DTSTAMP:20260301T120000Z'],
    });
    // Taken back, it is the same file again: nothing was moved around.
    expect(after.replace('SUMMARY:Zahnarzt\r\n', KEPT.slice(KEPT.indexOf('SUMMARY'), KEPT.indexOf('DTSTART;TZID'))).replace('20260301T120000Z', '20260101T000000Z')).toBe(KEPT);
  });

  it('moves it in the zone it already names, and counts the change', () => {
    const after = patched(KEPT, { start: '2026-07-06T08:00:00Z', end: '2026-07-06T09:30:00Z' });
    expect(changes(KEPT, after).added).toEqual(['DTSTART;TZID=Europe/Berlin:20260706T100000', 'DTEND;TZID=Europe/Berlin:20260706T113000', 'SEQUENCE:5', 'DTSTAMP:20260301T120000Z']);
    const day = patched(KEPT, { start: '2026-07-06', end: '2026-07-07' });
    expect(changes(KEPT, day).added).toContain('DTSTART;VALUE=DATE:20260706');
    expect(eventIn(day)).toMatchObject({ start: { allDay: true }, length: 86_400_000 });
    // An hour that comes twice is written as an instant where the zone alone would mean the other one.
    const twice = patched(KEPT, { start: '2026-10-25T01:30:00Z', end: '2026-10-25T03:00:00Z' });
    expect(changes(KEPT, twice).added).toContain('DTSTART:20261025T013000Z');
  });

  it('puts new lines in front of the alarm and takes out what would now be wrong', () => {
    const after = patched(KEPT, { location: 'Office', description: 'Bring the card' });
    expect(after).not.toContain('X-APPLE-STRUCTURED-LOCATION');
    expect(after).toContain('CATEGORIES:Arzt,Privat\r\nDESCRIPTION:Bring the card\r\nBEGIN:VALARM\r\n');
    expect(after).toContain('DESCRIPTION:Reminder\r\n');
    expect(eventIn(after)).toMatchObject({ location: 'Office', description: 'Bring the card' });
    expect(eventIn(patched(KEPT, { location: '' }))).not.toHaveProperty('location');
  });

  it('replaces a duration by an end, and keeps a file’s own line ends', () => {
    const text = 'BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20260705T080000Z\nDURATION:PT1H\nSUMMARY:a\nSUMMARY:b\nEND:VEVENT\nEND:VCALENDAR';
    const after = patched(text, { title: 'c', start: '2026-07-05T09:00:00Z', end: '2026-07-05T09:30:00Z' });
    expect(after).toBe('BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20260705T090000Z\nSUMMARY:c\nDTEND:20260705T093000Z\nDTSTAMP:20260301T120000Z\nEND:VEVENT\nEND:VCALENDAR');
  });

  it('writes a zone name that needs quotes in quotes', () => {
    const text = KEPT.replaceAll('TZID=Europe/Berlin:', 'TZID="/x.test;1/Europe/Berlin":');
    expect(patched(text, { start: '2026-07-06T08:00:00Z', end: '2026-07-06T09:00:00Z' })).toContain('DTSTART;TZID="/x.test;1/Europe/Berlin":20260706T100000\r\n');
  });

  it('cannot be talked into other lines by the new text', () => {
    const after = patched(KEPT, { title: 'x\r\nRRULE:FREQ=DAILY\nATTENDEE:mailto:a@b.example' });
    expect(readCalendarObject(after)?.master?.lines.map((line) => line.name).sort()).toEqual(readCalendarObject(KEPT)?.master?.lines.map((line) => line.name).sort());
  });
});
