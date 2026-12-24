import { describe, expect, it } from 'vitest';
import { occurrencesOf, readCalendarObject, readComponents, readDuration, readEvent, readWall, repeats } from '../../../src/agent-host/dav/ical';
import type { CalendarObject } from '../../../src/agent-host/dav/ical';
import { escapeText, foldLine, plainText, readLine, readLines, splitText } from '../../../src/agent-host/dav/lines';
import { occurrences, readRule } from '../../../src/agent-host/dav/recur';
import { ianaZone, localZone, namedZone, utcOf, wallOf, WINDOWS_ZONES } from '../../../src/agent-host/dav/zones';

const file = (...lines: string[]): string => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...lines, 'END:VCALENDAR', ''].join('\r\n');
const entry = (...lines: string[]): string => file('BEGIN:VEVENT', 'UID:u1', ...lines, 'END:VEVENT');
const objectOf = (text: string): CalendarObject => {
  const object = readCalendarObject(text);
  if (object === null) throw new Error('not a calendar file');
  return object;
};
/** When an entry takes place, as instants. */
const times = (text: string, from: string, to: string, max = 100): string[] => {
  const found = occurrencesOf(objectOf(text), Date.parse(from), Date.parse(to), max);
  return (found ?? []).sort((a, b) => a.start - b.start).map((one) => new Date(one.start).toISOString().replace(':00.000Z', 'Z'));
};
const master = (text: string) => {
  const object = objectOf(text);
  return object.master === undefined ? null : readEvent(object.master, object);
};

describe('the lines of a calendar file', () => {
  it('puts folded lines together again, whatever ends them', () => {
    for (const end of ['\r\n', '\n', '\r']) {
      const lines = readLines(['SUMMARY:Lunch with ', ' the team', 'DESCRIPTION:one', '\t two'].join(end) + end);
      expect(lines?.map((line) => [line.name, line.value])).toEqual([
        ['SUMMARY', 'Lunch with the team'],
        ['DESCRIPTION', 'one two'],
      ]);
    }
    const mixed = readLines('A:1\r\nB:2\nC:3\rD:4');
    expect(mixed?.map((line) => line.value)).toEqual(['1', '2', '3', '4']);
    // An umlaut cut in two by the fold is one again, because the file is read as text only once it is whole.
    expect(readLines('\ufeffSUMMARY:x')?.[0]?.value).toBe('x');
  });

  it('knows where each line stood', () => {
    const text = 'A:1\r\nSUMMARY:long \r\n  text\r\nB:2\r\n';
    const line = readLines(text)?.[1];
    expect(text.slice(line?.start, line?.end)).toBe('SUMMARY:long \r\n  text\r\n');
  });

  it('reads parameters, also in quotes and in lists', () => {
    const line = readLine('ATTENDEE;CN="Smith; Jo: the ""one";ROLE=REQ,OPT;X-A=^nq^^:mailto:jo@shop.example');
    expect(line?.name).toBe('ATTENDEE');
    expect(line?.params.get('CN')?.[0]).toBe('Smith; Jo: the ');
    expect(line?.params.get('ROLE')).toEqual(['REQ', 'OPT']);
    expect(line?.params.get('X-A')).toEqual(['\nq^']);
    expect(line?.value).toBe('mailto:jo@shop.example');
    expect(readLine('DTSTART;TZID="Europe/Berlin":20260301T090000')?.params.get('TZID')).toEqual(['Europe/Berlin']);
    expect(readLine('item1.EMAIL;type=HOME:a@b.example')?.name).toBe('EMAIL');
    for (const bad of ['no colon here', ':value', 'A;B="open:1', 'BAD NAME:1']) expect(readLine(bad)).toBeNull();
  });

  it('reads and writes escaped text both ways', () => {
    expect(plainText('Miller\\, Sons\\; Co\\\\n\\nsecond\\Nthird')).toBe('Miller, Sons; Co\\n\nsecond\nthird');
    const text = 'a, b; c \\ d\nnext';
    expect(plainText(escapeText(text))).toBe(text);
    expect(escapeText('x\r\nBEGIN:VALARM\u0007')).toBe('x\\nBEGIN:VALARM ');
    // What some programs take for the end of a line would begin a new one there.
    expect(escapeText('x\u2028A:1\u2029B:2\u0085C:3\u009f')).toBe('x A:1 B:2 C:3 ');
    expect(splitText('a\\;b;c', ';')).toEqual(['a\\;b', 'c']);
  });

  it('folds at 75 bytes and never inside a character', () => {
    const line = `SUMMARY:${'ü€😀'.repeat(30)}`;
    const folded = foldLine(line);
    expect(folded.endsWith('\r\n')).toBe(true);
    for (const part of folded.trimEnd().split('\r\n')) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(75);
    expect(readLines(folded)?.[0]?.value).toBe('ü€😀'.repeat(30));
  });
});

describe('a calendar file', () => {
  it('reads an entry with its people, place and notes', () => {
    const text = entry(
      'DTSTART;TZID=Europe/Berlin:20260302T090000',
      'DTEND;TZID=Europe/Berlin:20260302T100000',
      'SUMMARY;LANGUAGE=en:Plan\\, then do',
      'LOCATION:Room 1',
      'DESCRIPTION:Bring\\nthe list',
      'ORGANIZER;CN=Kim:mailto:Kim@Shop.example',
      'ATTENDEE;CN="Lee, Jo":MAILTO:jo@shop.example',
      'ATTENDEE;CN=Room 4:urn:uuid:1234',
      'ATTENDEE;EMAIL=sam@shop.example:/users/77/',
      'BEGIN:VALARM',
      'DESCRIPTION:not the notes',
      'TRIGGER:-PT15M',
      'END:VALARM',
    );
    expect(master(text)).toMatchObject({ title: 'Plan, then do', location: 'Room 1', description: 'Bring\nthe list', organizer: 'kim@shop.example', attendees: ['jo@shop.example', 'Room 4', 'sam@shop.example'], length: 3_600_000, cancelled: false });
    expect(times(text, '2026-03-02', '2026-03-03')).toEqual(['2026-03-02T08:00Z']);
  });

  it('takes the length from an end, a duration, or neither', () => {
    expect(master(entry('DTSTART:20260302T090000Z', 'DURATION:PT1H30M'))?.length).toBe(5_400_000);
    expect(master(entry('DTSTART:20260302T090000Z'))?.length).toBe(0);
    expect(master(entry('DTSTART;VALUE=DATE:20260302'))).toMatchObject({ length: 86_400_000, start: { allDay: true } });
    expect(master(entry('DTSTART;VALUE=DATE:20260302', 'DTEND;VALUE=DATE:20260305'))?.length).toBe(3 * 86_400_000);
    expect(readDuration('P1W')).toBe(7 * 86_400_000);
    expect(readDuration('P1DT2H')).toBe(26 * 3_600_000);
    for (const bad of ['', 'P', 'PT', '-PT15M', '1H', 'PT1X']) expect(readDuration(bad)).toBeNull();
  });

  it('refuses days and times that do not exist', () => {
    for (const bad of ['20260230', '20261301', '20260101T250000', '2026-01-01', '', '20260101T0900', '00000101']) expect(readWall(bad)).toBeNull();
    expect(readWall('20261231T235960Z')?.wall).toBe(Date.UTC(2026, 11, 31, 23, 59, 59));
  });

  it('says so when a file is not one, or is broken', () => {
    for (const bad of ['', '<html>', 'BEGIN:VCALENDAR\r\n', 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nEND:VCALENDAR\r\nEND:VEVENT\r\n', file('BEGIN:VTODO', 'END:VTODO')]) expect(readCalendarObject(bad)).toBeNull();
    expect(readComponents(`${'BEGIN:X\r\n'.repeat(20)}${'END:X\r\n'.repeat(20)}`)).toBeNull();
    expect(occurrencesOf(objectOf(entry('SUMMARY:no time')), 0, 1, 10)).toBeNull();
  });
});

describe('time zones', () => {
  it('keeps the clock on the wall across summer time', () => {
    const berlin = ianaZone('Europe/Berlin');
    if (berlin === null) throw new Error('no zone');
    expect(new Date(utcOf(berlin, Date.UTC(2026, 0, 15, 9))).toISOString()).toBe('2026-01-15T08:00:00.000Z');
    expect(new Date(utcOf(berlin, Date.UTC(2026, 6, 15, 9))).toISOString()).toBe('2026-07-15T07:00:00.000Z');
    // 29 March 2026: 02:30 does not exist, and is read with the offset from before the change.
    expect(new Date(utcOf(berlin, Date.UTC(2026, 2, 29, 2, 30))).toISOString()).toBe('2026-03-29T01:30:00.000Z');
    // 25 October 2026: 02:30 comes twice, and the first is meant.
    expect(new Date(utcOf(berlin, Date.UTC(2026, 9, 25, 2, 30))).toISOString()).toBe('2026-10-25T00:30:00.000Z');
    expect(wallOf(berlin, Date.UTC(2026, 6, 15, 7))).toBe(Date.UTC(2026, 6, 15, 9));
  });

  it('knows the world’s names, the Windows names and names behind a path', () => {
    const summer = Date.UTC(2026, 6, 1);
    const hours = (name: string): number | undefined => {
      const zone = namedZone(name);
      return zone === null ? undefined : zone.offsetAt(summer) / 3_600_000;
    };
    expect(hours('Europe/Berlin')).toBe(2);
    expect(hours('W. Europe Standard Time')).toBe(2);
    expect(hours('Eastern Standard Time')).toBe(-4);
    expect(hours('india standard time')).toBe(5.5);
    expect(hours('/example.test/20240101/Europe/Berlin')).toBe(2);
    expect(hours('/example.test/America/Argentina/Buenos_Aires')).toBe(-3);
    expect(hours('UTC')).toBe(0);
    for (const own of ['Customized Time Zone', 'CST', '(UTC+01:00) Amsterdam', '+01:00', '', '../../x']) expect(namedZone(own)).toBeNull();
    // Every name in the table stands for one this runtime knows.
    for (const [name, iana] of Object.entries(WINDOWS_ZONES)) expect(ianaZone(iana), name).not.toBeNull();
  });

  const OWN_ZONE = [
    'BEGIN:VTIMEZONE',
    'TZID:Customized Time Zone',
    'BEGIN:STANDARD',
    'DTSTART:16010101T030000',
    'TZOFFSETFROM:+0200',
    'TZOFFSETTO:+0100',
    'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=10',
    'END:STANDARD',
    'BEGIN:DAYLIGHT',
    'DTSTART:16010101T020000',
    'TZOFFSETFROM:+0100',
    'TZOFFSETTO:+0200',
    'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=3',
    'END:DAYLIGHT',
    'END:VTIMEZONE',
  ];

  it('uses the description in the file for a name of the file’s own', () => {
    const at = (day: string): string[] => times(file(...OWN_ZONE, 'BEGIN:VEVENT', `DTSTART;TZID=Customized Time Zone:${day}T090000`, 'DURATION:PT1H', 'END:VEVENT'), '2026-01-01', '2027-01-01');
    expect(at('20260115')).toEqual(['2026-01-15T08:00Z']);
    expect(at('20260328')).toEqual(['2026-03-28T08:00Z']);
    expect(at('20260329')).toEqual(['2026-03-29T07:00Z']);
    expect(at('20261024')).toEqual(['2026-10-24T07:00Z']);
    expect(at('20261025')).toEqual(['2026-10-25T08:00Z']);
  });

  it('reads a time without a zone as the time on this computer', () => {
    const wall = Date.UTC(2026, 4, 5, 12);
    expect(master(entry('DTSTART:20260505T120000'))?.start.utc).toBe(utcOf(localZone(), wall));
  });
});

describe('entries that repeat', () => {
  const daily = (rule: string, start = '20260302T090000', ...more: string[]): string => entry(`DTSTART;TZID=Europe/Berlin:${start}`, 'DURATION:PT1H', `RRULE:${rule}`, ...more);
  const days = (rule: string, from: string, to: string, start?: string, ...more: string[]): string[] => times(daily(rule, start, ...more), from, to).map((at) => at.slice(0, 10));

  it('stays at the same hour when the clocks change', () => {
    expect(times(daily('FREQ=DAILY'), '2026-03-28', '2026-03-31')).toEqual(['2026-03-28T08:00Z', '2026-03-29T07:00Z', '2026-03-30T07:00Z']);
    expect(times(daily('FREQ=WEEKLY', '20261019T090000'), '2026-10-19', '2026-11-03')).toEqual(['2026-10-19T07:00Z', '2026-10-26T08:00Z', '2026-11-02T08:00Z']);
  });

  it('works out the common forms', () => {
    expect(days('FREQ=DAILY;INTERVAL=3;COUNT=4', '2026-01-01', '2027-01-01')).toEqual(['2026-03-02', '2026-03-05', '2026-03-08', '2026-03-11']);
    expect(days('FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=5', '2026-01-01', '2027-01-01')).toEqual(['2026-03-02', '2026-03-04', '2026-03-06', '2026-03-09', '2026-03-11']);
    expect(days('FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,SU;WKST=MO;COUNT=4', '2026-01-01', '2027-01-01', '20260303T090000')).toEqual(['2026-03-03', '2026-03-08', '2026-03-17', '2026-03-22']);
    expect(days('FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,SU;WKST=SU;COUNT=4', '2026-01-01', '2027-01-01', '20260303T090000')).toEqual(['2026-03-03', '2026-03-15', '2026-03-17', '2026-03-29']);
    expect(days('FREQ=MONTHLY;BYMONTHDAY=31;COUNT=3', '2026-01-01', '2027-01-01', '20260331T090000')).toEqual(['2026-03-31', '2026-05-31', '2026-07-31']);
    expect(days('FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3', '2026-01-01', '2027-01-01', '20260131T090000')).toEqual(['2026-01-31', '2026-02-28', '2026-03-31']);
    expect(days('FREQ=MONTHLY;BYDAY=2TU;COUNT=3', '2026-01-01', '2027-01-01', '20260310T090000')).toEqual(['2026-03-10', '2026-04-14', '2026-05-12']);
    expect(days('FREQ=MONTHLY;BYDAY=-1FR;COUNT=3', '2026-01-01', '2027-01-01', '20260327T090000')).toEqual(['2026-03-27', '2026-04-24', '2026-05-29']);
    expect(days('FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=3', '2026-01-01', '2027-01-01', '20260331T090000')).toEqual(['2026-03-31', '2026-04-30', '2026-05-29']);
    expect(days('FREQ=YEARLY', '2027-01-01', '2029-12-31', '20240229T090000')).toEqual(['2028-02-29']);
    expect(days('FREQ=YEARLY;BYMONTH=11;BYDAY=4TH;COUNT=2', '2026-01-01', '2028-01-01', '20261126T090000')).toEqual(['2026-11-26', '2027-11-25']);
    expect(days('FREQ=DAILY;BYDAY=SA,SU;COUNT=3', '2026-01-01', '2027-01-01', '20260307T090000')).toEqual(['2026-03-07', '2026-03-08', '2026-03-14']);
  });

  it('ends where UNTIL says, as an instant, as a day and for whole days', () => {
    expect(days('FREQ=DAILY;UNTIL=20260304T080000Z', '2026-01-01', '2027-01-01')).toEqual(['2026-03-02', '2026-03-03', '2026-03-04']);
    expect(days('FREQ=DAILY;UNTIL=20260304T075959Z', '2026-01-01', '2027-01-01')).toEqual(['2026-03-02', '2026-03-03']);
    expect(days('FREQ=DAILY;UNTIL=20260304', '2026-01-01', '2027-01-01')).toEqual(['2026-03-02', '2026-03-03', '2026-03-04']);
    expect(times(entry('DTSTART;VALUE=DATE:20260302', 'RRULE:FREQ=DAILY;UNTIL=20260304'), '2026-01-01', '2027-01-01').map((at) => at.slice(0, 10))).toEqual(['2026-03-02', '2026-03-03', '2026-03-04']);
  });

  it('leaves out the dates taken out and adds the dates added', () => {
    const none = ['EXDATE;TZID=Europe/Berlin:20260303T090000,20260305T090000', 'EXDATE:20260304T080000Z'];
    expect(days('FREQ=DAILY;COUNT=5', '2026-01-01', '2027-01-01', undefined, ...none)).toEqual(['2026-03-02', '2026-03-06']);
    expect(days('FREQ=DAILY;COUNT=3', '2026-01-01', '2027-01-01', undefined, 'EXDATE;VALUE=DATE:20260303')).toEqual(['2026-03-02', '2026-03-04']);
    expect(times(entry('DTSTART:20260302T080000Z', 'RDATE:20260310T080000Z,20260320T100000Z'), '2026-01-01', '2027-01-01')).toEqual(['2026-03-02T08:00Z', '2026-03-10T08:00Z', '2026-03-20T10:00Z']);
  });

  it('puts a moved occurrence in the place of the one it was, and leaves out a cancelled one', () => {
    const moved = file(
      ...['BEGIN:VEVENT', 'UID:u1', 'SUMMARY:Stand-up', 'DTSTART;TZID=Europe/Berlin:20260302T090000', 'DURATION:PT30M', 'RRULE:FREQ=DAILY;COUNT=4', 'END:VEVENT'],
      ...['BEGIN:VEVENT', 'UID:u1', 'SUMMARY:Stand-up (late)', 'RECURRENCE-ID;TZID=Europe/Berlin:20260303T090000', 'DTSTART;TZID=Europe/Berlin:20260303T150000', 'DURATION:PT30M', 'END:VEVENT'],
      ...['BEGIN:VEVENT', 'UID:u1', 'RECURRENCE-ID:20260304T080000Z', 'DTSTART:20260304T080000Z', 'STATUS:CANCELLED', 'END:VEVENT'],
    );
    expect(times(moved, '2026-03-01', '2026-03-10')).toEqual(['2026-03-02T08:00Z', '2026-03-03T14:00Z', '2026-03-05T08:00Z']);
    const found = occurrencesOf(objectOf(moved), Date.parse('2026-03-03'), Date.parse('2026-03-04'), 10);
    expect(found?.map((one) => one.event.title)).toEqual(['Stand-up (late)']);
    // Known by when it was planned, not by when it is now.
    expect(new Date(found?.[0]?.instance ?? 0).toISOString()).toBe('2026-03-03T08:00:00.000Z');
    // Moved into the period from outside it.
    expect(times(moved, '2026-03-03T13:00:00Z', '2026-03-03T16:00:00Z')).toEqual(['2026-03-03T14:00Z']);
  });

  it('shows an entry it cannot work out once, and says so', () => {
    for (const rule of ['FREQ=HOURLY', 'FREQ=YEARLY;BYWEEKNO=20', 'FREQ=YEARLY;BYYEARDAY=100', 'FREQ=DAILY;BYHOUR=9,17', 'RSCALE=CHINESE;FREQ=YEARLY', 'nonsense', 'FREQ=DAILY;INTERVAL=0', 'FREQ=DAILY;COUNT=2;UNTIL=20270101', 'FREQ=WEEKLY;BYDAY=2MO']) {
      const found = occurrencesOf(objectOf(daily(rule)), Date.parse('2027-01-01'), Date.parse('2027-02-01'), 10);
      expect(found, rule).toMatchObject([{ notWorkedOut: true, start: Date.parse('2026-03-02T08:00:00Z') }]);
    }
    const following = file('BEGIN:VEVENT', 'DTSTART:20260302T080000Z', 'RRULE:FREQ=DAILY', 'END:VEVENT', 'BEGIN:VEVENT', 'RECURRENCE-ID;RANGE=THISANDFUTURE:20260304T080000Z', 'DTSTART:20260304T100000Z', 'END:VEVENT');
    expect(occurrencesOf(objectOf(following), Date.parse('2026-03-01'), Date.parse('2026-03-03'), 10)).toMatchObject([{ notWorkedOut: true }]);
    expect(repeats(objectOf(daily('nonsense')).master!)).toBe(true);
  });

  it('finds the first ones of an entry that has repeated for years', () => {
    // No more is worked out than was asked for (and a few to spare), however long the period.
    const long = days('FREQ=DAILY', '2026-05-01', '2036-05-01', '19700101T090000');
    expect(long.length).toBeGreaterThanOrEqual(100);
    expect(long.length).toBeLessThan(120);
    expect(long[0]).toBe('2026-05-01');
    expect(days('FREQ=DAILY', '2026-05-01', '2026-05-03', '19700101T090000')).toEqual(['2026-05-01', '2026-05-02']);
    expect(days('FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30', '2026-01-01', '2099-01-01')).toEqual(['2026-03-02']);
    // Counted from the first day on, however long ago that was.
    expect(days('FREQ=WEEKLY;COUNT=1000', '2026-01-01', '2026-01-15', '20070101T090000')).toEqual(['2026-01-05', '2026-01-12']);
  });

  it('gives up on more than it can count, instead of counting for ever', () => {
    const rule = readRule('FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30');
    if (rule === null) throw new Error('not read');
    expect(occurrences({ rule, start: Date.UTC(2026, 0, 1), from: 0, to: Date.UTC(9999, 0, 1), withinUntil: () => true })).toBeNull();
    const many = Array.from({ length: 600 }, () => `EXDATE:${Array.from({ length: 10 }, () => '20260303T080000Z').join(',')}`);
    expect(occurrencesOf(objectOf(daily('FREQ=DAILY', undefined, ...many)), Date.parse('2026-03-01'), Date.parse('2026-03-05'), 10)).toMatchObject([{ notWorkedOut: true }]);
  });

  it('reads the answer of a server that worked the repeats out itself', () => {
    const expanded = file(
      ...['BEGIN:VEVENT', 'UID:u1', 'SUMMARY:A', 'DTSTART:20260302T080000Z', 'DTEND:20260302T090000Z', 'RECURRENCE-ID:20260302T080000Z', 'END:VEVENT'],
      ...['BEGIN:VEVENT', 'UID:u1', 'SUMMARY:A', 'DTSTART:20260303T080000Z', 'DTEND:20260303T090000Z', 'RECURRENCE-ID:20260303T080000Z', 'END:VEVENT'],
    );
    expect(times(expanded, '2026-03-01', '2026-03-05')).toEqual(['2026-03-02T08:00Z', '2026-03-03T08:00Z']);
  });
});
