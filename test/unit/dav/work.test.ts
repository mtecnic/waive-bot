import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createCaldavCalendar } from '../../../src/agent-host/dav/caldav';
import { searchContacts } from '../../../src/agent-host/dav/carddav';
import { createDavClient } from '../../../src/agent-host/dav/client';
import type { DavClient } from '../../../src/agent-host/dav/client';
import { occurrencesOf, readCalendarObject, readZone } from '../../../src/agent-host/dav/ical';
import { MAX_PARAMS, readLine, readLines } from '../../../src/agent-host/dav/lines';
import { occurrences, readRule } from '../../../src/agent-host/dav/recur';
import { readContacts } from '../../../src/agent-host/dav/vcard';
import { MAX_ENTRY_STEPS, MAX_QUESTION_MS, TooMuchWorkError, Work } from '../../../src/agent-host/dav/work';
import { MAX_XML_PREFIXES, parseXml, XmlError } from '../../../src/agent-host/dav/xml';
import type { CalendarEvent } from '../../../src/shared/calendar';
import { icsOf, vcfOf } from '../../fixtures/mockDav';
import { BOOK, CALENDAR, never, OWN, removeCertificate, startDavRig } from './rig';
import type { DavRig } from './rig';

/**
 * Entries and contacts made to keep the app busy. Nothing here measures how
 * long something took: steps are counted, which are the same on a slow
 * computer, and where time matters the clock is the test's own.
 */

const FROM = Date.parse('2026-03-02T00:00:00Z');
const TO = Date.parse('2026-03-09T00:00:00Z');
/** The steps an entry takes, whether or not it came to an end. */
function stepsOf(text: string): number {
  const work = new Work({ until: Number.POSITIVE_INFINITY });
  try {
    const object = readCalendarObject(text, work);
    if (object !== null) occurrencesOf(object, FROM, TO, 50);
  } catch (err) {
    if (!(err instanceof TooMuchWorkError)) throw err;
  }
  return work.done;
}
/** A clock on which so much time goes by between two looks at it. */
const clockOf = (perLook: number): (() => number) => {
  let now = 0;
  return () => (now += perLook);
};
/** One that is over at the tenth look. */
const short = (): Work => new Work({ steps: Number.POSITIVE_INFINITY, until: 9.5, clock: clockOf(1) });
const repeated = (what: string, times: number): string => Array.from({ length: times }, () => what).join(',');

const EVERY_DAY = Array.from({ length: 31 }, (_unused, i) => `${String(i + 1)},-${String(i + 1)}`).join(',');
/** Nothing in it is written twice, and it is still far too much: each day of each month of each year, against 124 conditions. */
const HEAVY = icsOf('UID:h', 'DTSTART:00010101T100000Z', 'SUMMARY:Heavy', `RRULE:FREQ=YEARLY;COUNT=999999;BYMONTH=1,2,3,4,5,6,7,8,9,10,11,12;BYDAY=MO,TU,WE,TH,FR,SA,SU;BYMONTHDAY=${EVERY_DAY}`);

describe('work that is counted', () => {
  it('stops at its number of steps, and at its time in the middle of them', () => {
    const work = new Work({ steps: 100, until: Number.POSITIVE_INFINITY });
    work.step(100);
    expect(() => work.step()).toThrow(TooMuchWorkError);
    const timed = short();
    expect(() => {
      for (let n = 0; n < 1000; n += 1) timed.step(100);
    }).toThrow(TooMuchWorkError);
    // Ten looks at the clock, one after every thousand steps.
    expect(timed.done).toBe(10_000);
  });

  it('is limited where nobody said anything about it', () => {
    expect(() => readCalendarObject(HEAVY) !== null && occurrencesOf(readCalendarObject(HEAVY)!, FROM, TO, 50)).toThrow(TooMuchWorkError);
    expect(stepsOf(HEAVY)).toBeLessThan(MAX_ENTRY_STEPS + 20_000);
  });
});

describe('rules of repeating entries', () => {
  const yearly = (months: string, days: string): string => icsOf('UID:r', 'DTSTART:19000101T100000Z', `RRULE:FREQ=YEARLY;COUNT=999999;BYMONTH=${months};BYDAY=${days}`);

  it('take no more work when something is written many times', () => {
    const once = stepsOf(yearly('3', '5MO'));
    expect(stepsOf(yearly(repeated('3', 100), repeated('5MO', 100))) - once).toBeLessThan(500);
    expect(readRule(`FREQ=MONTHLY;BYMONTHDAY=${repeated('5,+5,-1', 60)};BYDAY=${repeated('MO,1TU,+1TU', 30)};BYSETPOS=${repeated('1', 60)}`)).toMatchObject({ byMonthDay: [5, -1], byDay: [{ nth: 0, day: 1 }, { nth: 1, day: 2 }], bySetPos: [1] });
  });

  it('are not worked out when they are longer than any program writes them', () => {
    expect(readRule(`FREQ=YEARLY;BYMONTH=${repeated('3', 1500)}`)).toBeNull();
    const many = Array.from({ length: 63 }, (_unused, i) => String(i + 1)).join(',');
    expect(readRule(`FREQ=YEARLY;BYDAY=MO;BYSETPOS=${many}`)).toBeNull();
    expect(readRule(`FREQ=YEARLY;BYDAY=MO;BYSETPOS=${many.replace(/,63$/, '')}`)).not.toBeNull();
    const weekdays = ['MO', 'TU', 'WE'].flatMap((day) => Array.from({ length: 21 }, (_unused, i) => `${String(i + 1)}${day}`)).join(',');
    expect(readRule(`FREQ=YEARLY;BYDAY=${weekdays}`)).toBeNull();
  });

  it('stop in the middle when the time is over', () => {
    const rule = readRule(/RRULE:(.*)/.exec(HEAVY)?.[1] ?? '');
    if (rule === null) throw new Error('not read');
    const work = short();
    expect(() => occurrences({ rule, start: Date.UTC(1000, 0, 1), from: FROM, to: TO, withinUntil: () => true, work })).toThrow(TooMuchWorkError);
    expect(work.done).toBeLessThan(200_000);
  });

  it('count the looking up of time zones as well', () => {
    // Each day of fifty years is compared with an instant, on a clock of another place.
    const text = icsOf('UID:z', 'DTSTART;TZID=Europe/Berlin:19760101T100000', 'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU;INTERVAL=1;UNTIL=20991231T000000Z', ...Array.from({ length: 40 }, () => `EXDATE:${repeated('20260303T100000', 100)}`));
    expect(stepsOf(text)).toBeGreaterThan(4000 * 40);
  });
});

describe('lines and files', () => {
  it('hold only so many parameters, however they are written', () => {
    for (const [one, separator] of [[';A=1', ''], [';HOME', ''], [';B=2;A=1', '']] as const) expect(readLine(`EMAIL${Array.from({ length: MAX_PARAMS + 1 }, () => one).join(separator)}:a@b.example`)).toBeNull();
    expect(readLine(`EMAIL;TYPE=${repeated('x', MAX_PARAMS + 1)}:a@b.example`)).toBeNull();
    expect(readLine(`EMAIL;TYPE=${repeated('x', MAX_PARAMS)}:a@b.example`)?.params.get('TYPE')).toHaveLength(MAX_PARAMS);
    expect(readLine('EMAIL;HOME;TYPE=a,b;type=c:a@b.example')?.params.get('TYPE')).toEqual(['HOME', 'a', 'b', 'c']);
  });

  it('stop being read when the time is over', () => {
    const work = short();
    expect(() => readLines('A:1\r\n'.repeat(40_000), work)).toThrow(TooMuchWorkError);
    expect(work.done).toBeLessThan(12_000);
  });

  it('describe a time zone with one rule for each change of the clock', () => {
    const zone = (...rules: string[]) => {
      const object = readCalendarObject(['BEGIN:VCALENDAR', 'BEGIN:VTIMEZONE', 'TZID:Own', 'BEGIN:STANDARD', 'DTSTART:19000101T000000', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', ...rules, 'END:STANDARD', 'END:VTIMEZONE', 'BEGIN:VEVENT', 'DTSTART:20260303T080000Z', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n'));
      return readZone(object!.calendar.children[0]!);
    };
    const rule = 'RRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=10';
    expect(zone(rule)?.offsetAt(FROM)).toBe(3_600_000);
    expect(zone(rule, rule)).toBeNull();
    // Every day for two hundred years is no change of the clocks.
    expect(zone('RRULE:FREQ=YEARLY;BYDAY=MO,TU,WE,TH,FR,SA,SU')).toBeNull();
    expect(zone(`RDATE:${repeated('20260303T080000', 2100)}`)).toBeNull();
  });

  it('of contacts stop as well', () => {
    const work = short();
    expect(() => readContacts(vcfOf('FN:Ann', ...Array.from({ length: 20_000 }, () => 'EMAIL:not one')), work)).toThrow(TooMuchWorkError);
    expect(work.done).toBeLessThan(12_000);
    expect(readContacts(vcfOf('FN:Ann', `EMAIL${';HOME'.repeat(50_000)}:ann@shop.example`, 'EMAIL:ann@shop.example'))).toEqual([{ name: 'Ann', emails: [{ address: 'ann@shop.example' }], phones: [] }]);
  });
});

describe('the XML around them', () => {
  const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

  it('has a limit for prefixes, counted with those around an element', () => {
    const prefixes = (from: number, count: number): string => Array.from({ length: count }, (_unused, i) => ` xmlns:p${String(from + i)}="u${String(from + i)}"`).join('');
    const half = MAX_XML_PREFIXES / 4;
    const nested = (levels: number): string => `${Array.from({ length: levels }, (_unused, n) => `<r${prefixes(n * half, half)}>`).join('')}<p1:x/>${'</r>'.repeat(levels)}`;
    expect(() => parseXml(bytes(nested(5)))).toThrow(XmlError);
    let at = parseXml(bytes(nested(4)));
    while (at.children[0] !== undefined) at = at.children[0];
    expect([at.ns, at.name]).toEqual(['u1', 'x']);
    // Those of one element are gone after it, so any number of elements may have some.
    const beside = parseXml(bytes(`<r>${`<e${prefixes(0, 30)}><p3:x/></e>`.repeat(50)}</r>`));
    expect(beside.children).toHaveLength(50);
    expect(() => parseXml(bytes(`<r><e${prefixes(0, 3)}/><p1:x/></r>`))).toThrow(XmlError);
    // The nearest meaning of a prefix holds.
    expect(parseXml(bytes('<a:r xmlns:a="one"><a:x xmlns:a="two"/><a:y/></a:r>')).children.map((entry) => entry.ns)).toEqual(['two', 'one']);
  });

  it('stops being read when the time is over', () => {
    const work = short();
    expect(() => parseXml(bytes(`<r>${'<a b="1"/>'.repeat(20_000)}</r>`), work)).toThrow(TooMuchWorkError);
    expect(work.done).toBeLessThan(12_000);
  });
});

// ----- Through a server ----------------------------------------------------------------------------------------

let rig: DavRig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});
afterAll(removeCertificate);

const PERIOD = { mailboxId: 'post', from: '2026-03-02T00:00:00Z', to: '2026-03-09T00:00:00Z', limit: 50 };
const started = (): DavRig => {
  if (rig === undefined) throw new Error('not started');
  return rig;
};
const clientFor = (use: 'calendar-read' | 'contacts-read'): DavClient => {
  const wrapped = JSON.parse(started().handle(use) ?? '{}') as { username: string; password: string };
  return createDavClient({ address: OWN, username: wrapped.username, password: wrapped.password, fetch: started().deps.brokerFetch });
};
async function listed(over: { clock?: () => number; signal?: AbortSignal } = {}): Promise<{ events: CalendarEvent[]; left: number }> {
  let left = 0;
  const calendar = createCaldavCalendar({ client: clientFor('calendar-read'), calendars: [{ href: CALENDAR, name: 'Family' }], address: 'owner@shop.example', alsoOwner: [], now: () => new Date('2026-03-01T12:00:00Z'), ...(over.clock !== undefined ? { clock: over.clock } : {}) });
  const events = await calendar.list(PERIOD, over.signal ?? never(), (entries) => (left = entries));
  return { events, left };
}
const plain = (n: number): string => icsOf(`UID:p${String(n)}`, `DTSTART:2026030${String(3 + (n % 5))}T080000Z`, `SUMMARY:Plain ${String(n)}`);

describe('a calendar with an entry made to keep the app busy', () => {
  it('shows all the others, and says how many are missing', async () => {
    rig = await startDavRig({ habits: { expand: 'ignore' } });
    for (let n = 0; n < 5; n += 1) rig.server.put('/dav/77/family/', `${String(n)}.ics`, plain(n));
    expect((await listed({ clock: () => 0 })).left).toBe(0);
    rig.server.put('/dav/77/family/', '00.ics', HEAVY);
    rig.server.put('/dav/77/family/', '01.ics', icsOf('UID:l', 'DTSTART:20260303T080000Z', ...Array.from({ length: 50_001 }, () => 'X-A:1')));
    rig.server.put('/dav/77/family/', '02.ics', 'BEGIN:VCALENDAR\r\nDTSTART:20260303T080000Z\r\nnonsense');
    const { events, left } = await listed({ clock: () => 0 });
    expect(events.map((event) => event.title).sort()).toEqual(['Plain 0', 'Plain 1', 'Plain 2', 'Plain 3', 'Plain 4']);
    expect(left).toBe(3);
    // Something that is no entry at all is not missing.
    rig.server.put('/dav/77/family/', '03.ics', 'BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nDTSTART:20260303T080000Z\r\nSUMMARY:Task\r\nEND:VTODO\r\nEND:VCALENDAR\r\n');
    expect((await listed({ clock: () => 0 })).left).toBe(3);
  });

  it('gives what was read when the time for all of them is over', async () => {
    rig = await startDavRig();
    for (let n = 0; n < 40; n += 1) rig.server.put('/dav/77/family/', `${String(n)}.ics`, plain(n));
    const { events, left } = await listed({ clock: clockOf(MAX_QUESTION_MS / 20) });
    expect(events.length).toBeGreaterThan(0);
    expect(left).toBeGreaterThan(0);
    expect(events.length + left).toBe(40);
  });

  it('lets everything else in the process have its turn between two entries, and can be called off there', async () => {
    rig = await startDavRig();
    for (let n = 0; n < 40; n += 1) rig.server.put('/dav/77/family/', `${String(n)}.ics`, plain(n));
    const stop = new AbortController();
    let looks = 0;
    // From the first look at the clock on, the answer is here and entries are being worked out. Whatever is put in line
    // then can only run when the work lets go; here it calls the whole question off.
    const clock = (): number => {
      looks += 1;
      if (looks === 1) setImmediate(() => stop.abort());
      return looks * 30;
    };
    await expect(listed({ clock, signal: stop.signal })).rejects.toMatchObject({ kind: 'unavailable', message: 'The request was stopped.' });
    expect(looks).toBeLessThan(20);
  });

  it('is read one entry at a time where one is so big that the whole answer is', async () => {
    rig = await startDavRig();
    for (let n = 0; n < 5; n += 1) rig.server.put('/dav/77/family/', `${String(n)}.ics`, plain(n));
    rig.server.put('/dav/77/family/', 'big.ics', icsOf('UID:b', 'DTSTART:20260303T080000Z', 'SUMMARY:Big', `DESCRIPTION:${'x'.repeat(9 * 1024 * 1024)}`));
    const { events, left } = await listed();
    expect(events).toHaveLength(5);
    expect(left).toBe(1);
  });
});

describe('an address book with a contact made to keep the app busy', () => {
  const search = (query: string, clock?: () => number) => searchContacts(clientFor('contacts-read'), [{ href: BOOK, name: 'People' }], query, 20, never(), clock);

  it('finds the others, and says how many are missing', async () => {
    rig = await startDavRig({ habits: { wholeCards: true } });
    rig.server.put('/dav/77/people/', 'a.vcf', vcfOf('FN:Ann Lee', 'EMAIL:ann@shop.example'));
    rig.server.put('/dav/77/people/', 'g.vcf', vcfOf('FN:Lee group', 'X-ADDRESSBOOKSERVER-KIND:group'));
    expect(await search('lee')).toMatchObject({ contacts: [{ name: 'Ann Lee' }], leftOut: 0 });
    rig.server.put('/dav/77/people/', 'b.vcf', vcfOf('FN:Bo Lee', ...Array.from({ length: 50_001 }, () => 'X-A:1')));
    expect(await search('lee')).toMatchObject({ contacts: [{ name: 'Ann Lee' }], leftOut: 1 });
  });

  it('gives what was found when the time for all of them is over', async () => {
    rig = await startDavRig();
    for (let n = 0; n < 40; n += 1) rig.server.put('/dav/77/people/', `${String(n)}.vcf`, vcfOf(`FN:Ann ${String(n)}`));
    const { contacts, leftOut } = await search('ann', clockOf(MAX_QUESTION_MS / 20));
    expect(contacts.length).toBeGreaterThan(0);
    expect(leftOut).toBeGreaterThan(0);
    expect(contacts.length + leftOut).toBe(40);
  });
});
