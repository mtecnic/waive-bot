import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createCaldavCalendar } from '../../../src/agent-host/dav/caldav';
import { createDavClient, DavElsewhereError } from '../../../src/agent-host/dav/client';
import type { DavClient } from '../../../src/agent-host/dav/client';
import { checkDav } from '../../../src/agent-host/dav/discover';
import { CalendarCannotError, CalendarChangedError } from '../../../src/agent-host/calendar/types';
import type { CalendarConnector } from '../../../src/agent-host/calendar/types';
import { davCheckDestination } from '../../../src/main/broker/credentialBroker';
import type { MailUse } from '../../../src/shared/mail';
import { icsOf } from '../../fixtures/mockDav';
import type { MockDavHabits } from '../../fixtures/mockDav';
import { BOOK, CALENDAR, HOLIDAYS, never, OWN, PASSWORD, removeCertificate, startDavRig, WORK } from './rig';
import type { DavRig } from './rig';

let rig: DavRig;
afterEach(() => rig.close());
afterAll(removeCertificate);

/** A check of one address, the way main hands it to the agent host. */
async function check(address: string, habits: Partial<MockDavHabits> = {}, password = PASSWORD) {
  rig = await startDavRig({ habits });
  const handle = (): string => {
    const destination = davCheckDestination(address, 'being checked');
    if (destination === null) throw new Error('no destination');
    return rig.broker.mint(password, destination);
  };
  return checkDav({ username: 'owner@shop.example', calendar: { url: address, handle: handle() }, contacts: { url: address, handle: handle() } }, { fetch: rig.deps.brokerFetch }, never());
}

describe('finding what an address leads to', () => {
  it('goes from the address to the account, its place and the calendars and address books in it', async () => {
    const found = await check(OWN);
    expect(found.ok).toBe(true);
    expect(found.calendars?.found).toEqual([
      { href: CALENDAR, name: 'Family', chosen: false },
      { href: WORK, name: 'Work', chosen: false },
      // Only to be looked at; and a list of tasks is no calendar.
      { href: HOLIDAYS, name: 'Holidays', readOnly: true, chosen: false },
    ]);
    expect(found.contacts?.found.map((entry) => entry.name)).toEqual(['People', 'Club']);
    expect(found.calendars?.message).toBe('The sign-in at dav.shop.example worked. 3 calendars found.');
    // The password itself never was in this process, and every request carried the stand-in.
    expect(JSON.stringify(rig.asked)).not.toContain(PASSWORD);
    expect(rig.asked.every((request) => ['PROPFIND', 'REPORT', 'GET'].includes(request.method))).toBe(true);
  });

  it('reads every way of writing the namespace, and tries the reserved place when the address itself says nothing', async () => {
    expect((await check(OWN, { prefix: '' })).calendars?.found).toHaveLength(3);
    await rig.close();
    expect((await check(OWN, { prefix: 'ns0', onlyWellKnown: true })).calendars?.found).toHaveLength(3);
    expect(rig.server.requests.map((request) => request.path)).toContain('/.well-known/caldav');
    await rig.close();
    // The address of one calendar does as well; the contacts are then found by the reserved place.
    const one = await check(CALENDAR);
    expect(one.calendars?.found.map((entry) => entry.name)).toEqual(['Family']);
    expect(one.contacts?.found).toHaveLength(2);
  });

  it('follows iCloud to the host the account is on, and only iCloud', async () => {
    const icloud = await check('https://caldav.icloud.com/', { partition: 'p07-caldav.icloud.com' });
    expect(icloud.calendars?.found.map((entry) => entry.href)).toContain('https://p07-caldav.icloud.com/dav/77/family/');
    expect(rig.reached().sort()).toEqual(['caldav.icloud.com', 'p07-caldav.icloud.com']);
    await rig.close();
    // The same answer from anybody else leads nowhere, however alike the names are.
    for (const [address, partition] of [
      ['https://caldav.fastmail.com/', 'p07-caldav.fastmail.com'],
      [OWN, 'p07-caldav.icloud.com'],
      ['https://caldav.icloud.com/', 'elsewhere.example'],
    ] as const) {
      const other = await check(address, { partition });
      expect(other.ok, address).toBe(false);
      expect(other.calendars?.message).toContain(`pointed to another address (${partition})`);
      expect(rig.reached(), address).toEqual([new URL(address).hostname]);
      await rig.close();
    }
    rig = await startDavRig();
  });

  it('sends nothing to a place a redirect names outside the rule, nor to plain http', async () => {
    for (const to of ['https://elsewhere.example', 'http://dav.shop.example', 'https://dav.shop.example:8443', 'https://dav.shop.example.elsewhere.example']) {
      for (const status of [301, 302, 307, 308]) {
        const found = await check(OWN, { redirect: { from: 'dav.shop.example', to, status } });
        expect(found.ok).toBe(false);
        expect(found.calendars?.message, to).toContain('nothing was sent there');
        expect(rig.reached()).toEqual(['dav.shop.example']);
        await rig.close();
      }
    }
    for (const over of [{ principalHref: 'https://elsewhere.example/principals/77/' }, { homeHref: '//elsewhere.example/dav/77/' }, { homeHref: 'https://dav.shop.example@elsewhere.example/' }]) {
      expect((await check(OWN, over)).ok).toBe(false);
      expect(rig.reached()).toEqual(['dav.shop.example']);
      await rig.close();
    }
    rig = await startDavRig();
  });

  it('says in plain words what went wrong', async () => {
    const words = async (habits: Partial<MockDavHabits>, password?: string): Promise<string> => {
      const found = await check(OWN, habits, password);
      await rig.close();
      expect(found.ok).toBe(false);
      return found.calendars?.message ?? '';
    };
    expect(await words({}, 'wrong')).toMatch(/did not accept the user name and password.*app password/);
    expect(await words({ challenge: 'Digest realm="x"' }, 'wrong')).toContain('does not take a user name and password in the way this app sends them');
    expect(await words({ instead: { status: 200, body: '<html><body>Sign in</body></html>' } })).toContain('no calendar service there');
    expect(await words({ instead: { status: 207, body: '<!DOCTYPE x [<!ENTITY a "b">]><x>&a;</x>' } })).toContain('no calendar service there');
    expect(await words({ instead: { status: 503 } })).toContain('having trouble right now');
    expect(await words({ instead: { status: 501 } })).toContain('no calendar service there');
    expect(await words({ instead: { status: 302, headers: { location: '/again/' } } })).toContain('no calendar service there');
    // An address that is not one leads nowhere, and is no failure of the app.
    expect(await words({ principalHref: 'https://' })).toContain('no calendar service there');
    expect(await words({ homeHref: 'https://[' })).toContain('no calendar service there');
    rig = await startDavRig();
  });
});

describe('the rule about where the password goes, held in the main process as well', () => {
  it('refuses a request the agent host should never have made', async () => {
    rig = await startDavRig();
    const send = async (use: MailUse, url: string, method: string): Promise<number | string> => {
      const wrapped = JSON.parse(rig.handle(use) ?? '{}') as { username: string; password: string };
      const authorization = `Basic ${Buffer.from(`${wrapped.username}:${wrapped.password}`).toString('base64')}`;
      try {
        return (await rig.deps.brokerFetch(url, { method, headers: { authorization } })).status;
      } catch (err) {
        return (err as Error).name;
      }
    };
    expect(await send('calendar-read', CALENDAR, 'PROPFIND')).toBe(207);
    for (const [use, url, method] of [
      ['calendar-read', 'https://elsewhere.example/', 'PROPFIND'],
      ['calendar-read', 'https://p07-caldav.icloud.com/', 'PROPFIND'],
      ['calendar-read', `${CALENDAR}a.ics`, 'PUT'],
      ['calendar-read', `${CALENDAR}a.ics`, 'DELETE'],
      ['contacts-read', `${OWN}dav/77/people/a.vcf`, 'PUT'],
      ['contacts-read', `${OWN}dav/77/people/a.vcf`, 'DELETE'],
    ] as const)
      expect(typeof (await send(use, url, method)), `${use} ${method} ${url}`).toBe('string');
    expect(rig.reached()).toEqual(['dav.shop.example']);
    expect(rig.server.requests.map((request) => request.method)).toEqual(['PROPFIND']);
    // Only the mail servers get the mail's own use; there is no stand-in for it, and none for a mailbox without addresses.
    expect(rig.handle('read')).toBeNull();
  });

  /** Sends one request with a stand-in, as code that has taken over the agent host could. True when it reached the server. */
  const sent = async (password: string, method: string, url: string, more: { body?: string; headers?: Record<string, string> } = {}): Promise<boolean> => {
    const before = rig.server.requests.length;
    const authorization = `Basic ${Buffer.from(`owner@shop.example:${password}`).toString('base64')}`;
    await rig.deps.brokerFetch(url, { method, headers: { authorization, ...more.headers }, ...(more.body !== undefined ? { body: more.body } : {}) }).catch(() => undefined);
    return rig.server.requests.length > before;
  };
  const standIn = (use: MailUse): string => (JSON.parse(rig.handle(use) ?? '{"password":""}') as { password: string }).password;
  const search = (root: string): string => `<?xml version="1.0" encoding="utf-8"?>\n<c:${root} xmlns:c="urn:x" xmlns:d="DAV:"><d:href>/dav/77/work/s.ics</d:href></c:${root}>`;

  it('lets a stand-in into the chosen calendars or the chosen address books, and nowhere else on the server', async () => {
    rig = await startDavRig({ dav: { calendars: [{ href: CALENDAR, name: 'Family' }, { href: HOLIDAYS, name: 'Holidays', readOnly: true }] } });
    const query = { body: search('calendar-query') };
    const books = { body: search('addressbook-query') };
    const allowed: [MailUse, string, string, { body?: string }?][] = [
      ['calendar-read', 'REPORT', CALENDAR, query],
      ['calendar-read', 'GET', `${CALENDAR}a.ics`],
      ['calendar-read', 'PROPFIND', `${HOLIDAYS}a%20b.ics`],
      ['calendar-write', 'PUT', `${CALENDAR}new.ics`, { body: 'x' }],
      ['calendar-write', 'DELETE', `${CALENDAR}new.ics`],
      ['calendar-write', 'REPORT', HOLIDAYS, query],
      ['contacts-read', 'REPORT', BOOK, books],
    ];
    for (const [use, method, url, more] of allowed) expect(await sent(standIn(use), method, url, more), `${use} ${method} ${url}`).toBe(true);

    const refused: [MailUse, string, string, { body?: string }?][] = [
      // A calendar that was not chosen, the folder above, and what else the password opens there.
      ...(['calendar-read', 'calendar-write', 'contacts-read'] as const).flatMap((use): [MailUse, string, string][] => [
        [use, 'GET', `${WORK}s.ics`],
        [use, 'PROPFIND', WORK],
        [use, 'PROPFIND', `${OWN}dav/77/`],
        [use, 'PROPFIND', OWN],
        [use, 'PROPFIND', `${OWN}remote.php/dav/files/77/`],
        [use, 'GET', `${OWN}remote.php/dav/files/77/accounts.xlsx`],
      ]),
      ['calendar-write', 'PUT', `${WORK}s.ics`],
      ['calendar-write', 'DELETE', `${WORK}s.ics`],
      // Neither side reaches into the other, and a calendar that can only be looked at stays that way.
      ['calendar-write', 'PUT', `${BOOK}a.vcf`],
      ['calendar-write', 'GET', `${BOOK}a.vcf`],
      ['contacts-read', 'GET', `${CALENDAR}a.ics`],
      ['contacts-read', 'PUT', `${CALENDAR}a.ics`],
      ['calendar-write', 'PUT', `${HOLIDAYS}a.ics`],
      ['calendar-write', 'DELETE', `${HOLIDAYS}a.ics`],
      // The calendar as a whole is never replaced or deleted, nor anything deeper in it.
      ['calendar-write', 'DELETE', CALENDAR],
      ['calendar-write', 'PUT', CALENDAR],
      ['calendar-write', 'DELETE', CALENDAR.slice(0, -1)],
      ['calendar-write', 'PUT', `${CALENDAR}folder/a.ics`],
      ['calendar-write', 'POST', `${CALENDAR}a.ics`],
      ['calendar-write', 'PATCH', `${CALENDAR}a.ics`],
      // Ways of writing another place so that it looks like this one.
      ...['../work/s.ics', '%2e%2e/work/s.ics', '.%2E/work/s.ics', '..%2fwork%2fs.ics', '..%5Cwork%5Cs.ics', '..\\work\\s.ics', '..;/work/s.ics', '..;', '.;x', '/work/s.ics', 'a.ics%00', 'a.ics?x=1', '?export'].map((name): [MailUse, string, string] => ['calendar-write', 'DELETE', `${CALENDAR}${name}`]),
      ['calendar-read', 'PROPFIND', `${OWN}dav/77/family-of-somebody-else/`],
      // A search that names places of its own in what it asks, or hides what it is.
      ['calendar-read', 'REPORT', CALENDAR],
      ['calendar-read', 'REPORT', CALENDAR, books],
      ['contacts-read', 'REPORT', BOOK, query],
      ...[search('calendar-multiget'), search('expand-property'), `<!--${search('calendar-query')}-->${search('calendar-multiget')}`, `${search('calendar-multiget')}${search('calendar-query')}`, `<?xml version="1.0" encoding="utf-8"?><!DOCTYPE x>${search('calendar-query')}`, `<?xml version="1.0" encoding="utf-16"?>${search('calendar-query').slice(38)}`].map((body): [MailUse, string, string, { body: string }] => ['calendar-read', 'REPORT', CALENDAR, { body }]),
    ];
    for (const [use, method, url, more] of refused) expect(await sent(standIn(use), method, url, more), `${use} ${method} ${url} ${more?.body ?? ''}`).toBe(false);
    expect(rig.server.requests).toHaveLength(allowed.length);
    expect(rig.audit.at(-1)).toMatchObject({ kind: 'broker', status: 'refused', detail: 'refused destination; calendar of mailbox post (another place on the same server)' });
  });

  it('puts the password into the sign-in and nowhere a server would show it to others', async () => {
    rig = await startDavRig();
    const password = standIn('calendar-write');
    expect(await sent(password, 'PUT', `${CALENDAR}${password}`)).toBe(false);
    expect(await sent(password, 'PUT', `${CALENDAR}a.ics`, { headers: { 'user-agent': password } })).toBe(false);
    expect(rig.server.requests).toEqual([]);
  });

  it('gives no stand-in where nothing is chosen, whatever else the mailbox has', async () => {
    rig = await startDavRig({ dav: { calendars: [] } });
    expect([rig.handle('calendar-read'), rig.handle('calendar-write')]).toEqual([null, null]);
    expect(rig.handle('contacts-read')).not.toBeNull();
  });

  it('passes on no header that names another method or another place', async () => {
    rig = await startDavRig();
    const headers = { 'X-HTTP-Method-Override': 'DELETE', 'X-HTTP-Method': 'DELETE', 'X-Method-Override': 'DELETE', 'X-Original-URL': '/dav/77/work/s.ics', 'X-Rewrite-URL': '/dav/77/work/s.ics', destination: `${WORK}s.ics`, 'if-match': '"v1"', depth: '0' };
    for (const use of ['calendar-read', 'calendar-write'] as const) {
      expect(await sent(standIn(use), 'GET', `${CALENDAR}a.ics`, { headers })).toBe(true);
      const got = rig.server.requests.at(-1)?.headers ?? {};
      expect(Object.keys(got).filter((name) => name.startsWith('x-') || name === 'destination')).toEqual([]);
      expect(got).toMatchObject({ 'if-match': '"v1"', depth: '0' });
    }
  });

  it('while an address is being checked, only asks what is there', async () => {
    rig = await startDavRig();
    const destination = davCheckDestination(OWN, 'being checked');
    if (destination === null) throw new Error('no destination');
    const handle = rig.broker.mint(PASSWORD, destination);
    expect(await sent(handle, 'PROPFIND', `${OWN}dav/77/`)).toBe(true);
    for (const method of ['GET', 'HEAD', 'REPORT', 'PUT', 'DELETE', 'POST']) expect(await sent(handle, method, `${CALENDAR}a.ics`, method === 'REPORT' ? { body: search('calendar-query') } : {}), method).toBe(false);
    rig.broker.revoke(handle);
    expect(await sent(handle, 'PROPFIND', `${OWN}dav/77/`)).toBe(false);
  });

  it('tells the owner to check again when the server has moved a calendar', async () => {
    rig = await startDavRig({ habits: { instead: { status: 301, headers: { location: '/dav/77/moved/' } } } });
    await expect(calendarOf().list(PERIOD, never())).rejects.toThrow(/not a calendar or address book the owner chose.*press "Check"/);
    expect(rig.server.requests).toHaveLength(1);
  });
});

const NOW = new Date('2026-03-01T12:00:00Z');
const PERIOD = { mailboxId: 'post', from: '2026-03-02T00:00:00Z', to: '2026-03-09T00:00:00Z', limit: 50 };

function clientFor(use: 'calendar-read' | 'calendar-write' = 'calendar-write'): DavClient {
  const wrapped = JSON.parse(rig.handle(use) ?? '{}') as { username: string; password: string };
  return createDavClient({ address: OWN, username: wrapped.username, password: wrapped.password, fetch: rig.deps.brokerFetch });
}

const calendarOf = (over: Partial<Parameters<typeof createCaldavCalendar>[0]> = {}): CalendarConnector =>
  createCaldavCalendar({ client: clientFor(), calendars: [{ href: CALENDAR, name: 'Family' }], newEntriesIn: CALENDAR, address: 'owner@shop.example', alsoOwner: [], now: () => NOW, ...over });

describe('reading a calendar', () => {
  it('lists the entries of a period in order, whole days and people included', async () => {
    rig = await startDavRig();
    rig.server.put('/dav/77/family/', 'b.ics', icsOf('UID:b', 'DTSTART;VALUE=DATE:20260304', 'DTEND;VALUE=DATE:20260306', 'SUMMARY:Fair & <more>'));
    rig.server.put('/dav/77/family/', 'a%20b.ics', icsOf('UID:a', 'DTSTART;TZID=Europe/Berlin:20260303T090000', 'DURATION:PT1H', 'SUMMARY:Dentist', 'LOCATION:Main St 1', 'ORGANIZER:mailto:OWNER@shop.example', 'ATTENDEE:mailto:owner@shop.example'));
    rig.server.put('/dav/77/family/', 'far.ics', icsOf('UID:far', 'DTSTART:20260703T090000Z', 'SUMMARY:Later'));
    rig.server.put('/dav/77/family/', 'broken.ics', 'BEGIN:VCALENDAR\r\nnonsense');
    const events = await calendarOf().list(PERIOD, never());
    expect(events).toMatchObject([
      { title: 'Dentist', start: '2026-03-03T08:00:00.000Z', end: '2026-03-03T09:00:00.000Z', allDay: false, location: 'Main St 1', attendees: ['owner@shop.example'] },
      { title: 'Fair & <more>', start: '2026-03-04T00:00:00', end: '2026-03-06T00:00:00', allDay: true, attendees: [] },
    ]);
    expect(events[0]).not.toHaveProperty('organizer');
    expect(events[0]).not.toHaveProperty('calendar');
    expect(events[0]?.id).toMatch(/^[0-9a-f]{8}\/a%20b\.ics$/);
    expect(await calendarOf().list({ ...PERIOD, text: 'main dentist' }, never())).toHaveLength(1);
    expect(await calendarOf().list({ ...PERIOD, text: 'main fair' }, never())).toHaveLength(0);
    expect(rig.server.requests.at(-1)?.headers.depth).toBe('1');
  });

  const REPEATING = icsOf('UID:r', 'DTSTART;TZID=Europe/Berlin:20260105T090000', 'DURATION:PT30M', 'SUMMARY:Stand-up', 'RRULE:FREQ=DAILY;COUNT=60');
  const WORKED_OUT = ['20260302', '20260303'].map((day) => ['BEGIN:VEVENT', 'UID:r', `DTSTART:${day}T080000Z`, `DTEND:${day}T083000Z`, `RECURRENCE-ID:${day}T080000Z`, 'SUMMARY:Stand-up', 'END:VEVENT'].join('\r\n')).join('\r\n');

  it('takes a server’s own working out of repeats, and does it itself where the server ignores or refuses the question', async () => {
    for (const expand of ['yes', 'ignore', 'refuse'] as const) {
      rig = await startDavRig({ habits: { expand } });
      rig.server.put('/dav/77/family/', 'r.ics', REPEATING, `BEGIN:VCALENDAR\r\n${WORKED_OUT}\r\nEND:VCALENDAR\r\n`);
      const events = await calendarOf().list({ ...PERIOD, to: '2026-03-04T00:00:00Z' }, never());
      expect(events.map((event) => event.start), expand).toEqual(['2026-03-02T08:00:00.000Z', '2026-03-03T08:00:00.000Z']);
      expect(events[0]?.id).toMatch(/\/r\.ics#20260302T080000Z$/);
      expect(events[0]?.repeats).toContain('cannot be changed');
      if (expand !== 'refuse') await rig.close();
    }
  });

  it('shows what it cannot work out once, with a note', async () => {
    rig = await startDavRig({ habits: { expand: 'ignore' } });
    rig.server.put('/dav/77/family/', 'odd.ics', icsOf('UID:o', 'DTSTART:20250105T090000Z', 'SUMMARY:Odd', 'RRULE:FREQ=YEARLY;BYWEEKNO=10'));
    expect(await calendarOf().list(PERIOD, never())).toMatchObject([{ title: 'Odd', start: '2025-01-05T09:00:00.000Z', repeats: expect.stringContaining('does not work out') as string }]);
  });

  it('puts several calendars together and says which one an entry is in', async () => {
    rig = await startDavRig({ dav: { calendars: [{ href: CALENDAR, name: 'Family' }, { href: WORK, name: 'Work' }] } });
    rig.server.put('/dav/77/family/', 'x.ics', icsOf('UID:x', 'DTSTART:20260304T090000Z', 'SUMMARY:F'));
    rig.server.put('/dav/77/work/', 'x.ics', icsOf('UID:x', 'DTSTART:20260303T090000Z', 'SUMMARY:W'));
    const both = calendarOf({ calendars: [{ href: CALENDAR, name: 'Family' }, { href: WORK, name: 'Work' }] });
    expect((await both.list(PERIOD, never())).map((event) => [event.title, event.calendar])).toEqual([['W', 'Work'], ['F', 'Family']]);
    expect(await both.list({ ...PERIOD, limit: 1 }, never())).toHaveLength(1);
  });

  it('never takes a failure for an empty calendar', async () => {
    const fails = async (habits: Partial<MockDavHabits>): Promise<unknown> => {
      rig = await startDavRig({ habits });
      const outcome = await calendarOf().list(PERIOD, never()).catch((err: unknown) => err);
      await rig.close();
      return outcome;
    };
    expect(await fails({ instead: { status: 207, body: '<not xml' } })).toMatchObject({ kind: 'protocol' });
    expect(await fails({ instead: { status: 200, body: 'hello' } })).toMatchObject({ kind: 'protocol' });
    expect(await fails({ instead: { status: 429, headers: { 'retry-after': '30' } } })).toMatchObject({ kind: 'rate-limit', retryAfterMs: 30_000 });
    expect(await fails({ password: 'changed-since' })).toMatchObject({ kind: 'needs-sign-in' });
    expect(await fails({ instead: { status: 404 } })).toBeInstanceOf(CalendarCannotError);
    expect(await fails({ instead: { status: 207, body: 'x'.repeat(9 * 1024 * 1024) } })).toMatchObject({ message: expect.stringContaining('shorter period') as string });
    expect(await fails({ redirect: { from: 'dav.shop.example', to: 'https://elsewhere.example', status: 307 } })).toBeInstanceOf(DavElsewhereError);
    rig = await startDavRig();
  });
});

describe('writing to a calendar', () => {
  const entry = { mailboxId: 'post', title: 'Dentist', start: '2026-03-03T09:00:00+01:00', end: '2026-03-03T10:00:00+01:00', attendees: [], sendsInvitations: false };
  const items = (): Map<string, { text: string; etag: string }> => rig.server.collections.get('/dav/77/family/')?.items ?? new Map();
  const writes = (): string[] => rig.server.requests.filter((request) => request.method === 'PUT' || request.method === 'DELETE').map((request) => request.method);

  it('adds an entry under a new name, only where nothing is', async () => {
    rig = await startDavRig();
    const made = await calendarOf().create(entry, never());
    const put = rig.server.requests.at(-1);
    expect(put?.headers['if-none-match']).toBe('*');
    expect(put?.headers['content-type']).toBe('text/calendar; charset=utf-8');
    expect(put?.path).toMatch(/^\/dav\/77\/family\/[0-9a-f-]{36}\.ics$/);
    expect([...items().values()][0]?.text).toContain('SUMMARY:Dentist');
    expect(await calendarOf().get(made.id, never())).toMatchObject({ title: 'Dentist', start: '2026-03-03T08:00:00.000Z' });
    await expect(calendarOf({ newEntriesIn: undefined as unknown as string }).create(entry, never())).rejects.toThrow(/not chosen a calendar/);
    await expect(calendarOf({ calendars: [{ href: HOLIDAYS, name: 'H', readOnly: true }], newEntriesIn: HOLIDAYS }).create(entry, never())).rejects.toBeInstanceOf(CalendarCannotError);
    await expect(calendarOf().create({ ...entry, attendees: ['jo@shop.example'], sendsInvitations: true }, never())).rejects.toBeInstanceOf(CalendarCannotError);
    expect(writes()).toEqual(['PUT']);
  });

  const KEPT = icsOf('UID:k', 'DTSTAMP:20260101T000000Z', 'X-OTHER;A="b:c":kept as it is', 'DTSTART:20260303T080000Z', 'DTEND:20260303T090000Z', 'SUMMARY:Dentist', 'BEGIN:VALARM', 'TRIGGER:-PT15M', 'ACTION:DISPLAY', 'END:VALARM');
  const idOf = async (name: string): Promise<string> => (await calendarOf().list(PERIOD, never())).find((event) => event.id.includes(name))?.id ?? '';

  it('changes only what was asked, and only the version that was shown', async () => {
    rig = await startDavRig();
    rig.server.put('/dav/77/family/', 'k.ics', KEPT);
    const id = await idOf('k.ics');
    const shown = await calendarOf().get(id, never());
    const done = await calendarOf().update(id, { title: 'Doctor' }, { etag: shown?.etag ?? '', notifyAttendees: false }, never());
    expect(items().get('k.ics')?.text).toBe(KEPT.replace('SUMMARY:Dentist', 'SUMMARY:Doctor').replace('DTSTAMP:20260101T000000Z', 'DTSTAMP:20260301T120000Z'));
    expect(done.etag).toBe(items().get('k.ics')?.etag);
    // The old version again: somebody (here, this test) changed it since.
    await expect(calendarOf().update(id, { title: 'x' }, { etag: shown?.etag ?? '', notifyAttendees: false }, never())).rejects.toBeInstanceOf(CalendarChangedError);
    await expect(calendarOf().cancel(id, { etag: shown?.etag ?? '', notifyAttendees: false }, never())).rejects.toBeInstanceOf(CalendarChangedError);
    await expect(calendarOf().cancel(id, { notifyAttendees: false }, never())).rejects.toBeInstanceOf(CalendarChangedError);
    expect(writes()).toEqual(['PUT']);
    await calendarOf().cancel(id, { etag: done.etag ?? '', notifyAttendees: false }, never());
    expect(items().size).toBe(0);
    expect(rig.server.requests.at(-1)?.headers).toMatchObject({ 'if-match': done.etag, 'schedule-reply': 'F' });
    expect(await calendarOf().get(id, never())).toBeNull();
  });

  it('is refused by the server when the entry moves on in the last moment', async () => {
    rig = await startDavRig();
    const item = rig.server.put('/dav/77/family/', 'k.ics', KEPT);
    const id = await idOf('k.ics');
    // Changed between this app's last look and its write: the look still sees the old tag.
    const real = clientFor();
    const racing: DavClient = {
      ...real,
      send: (request, signal) => {
        if (request.method === 'PUT' || request.method === 'DELETE') rig.server.put('/dav/77/family/', 'k.ics', KEPT.replace('Dentist', 'Moved'));
        return real.send(request, signal);
      },
    };
    await expect(calendarOf({ client: racing }).update(id, { title: 'x' }, { etag: item.etag, notifyAttendees: false }, never())).rejects.toBeInstanceOf(CalendarChangedError);
    expect(items().get('k.ics')?.text).toContain('SUMMARY:Moved');
    const now = items().get('k.ics')?.etag ?? '';
    await expect(calendarOf({ client: racing }).cancel(id, { etag: now, notifyAttendees: false }, never())).rejects.toBeInstanceOf(CalendarChangedError);
    expect(items().size).toBe(1);
  });

  it('finds the strong version tag where the first is weak, and changes nothing where there is none', async () => {
    rig = await startDavRig({ habits: { tags: 'weak' } });
    const item = rig.server.put('/dav/77/family/', 'k.ics', KEPT);
    const id = await idOf('k.ics');
    expect((await calendarOf().get(id, never()))?.etag).toBe(item.etag);
    await calendarOf().update(id, { title: 'Doctor' }, { etag: item.etag, notifyAttendees: false }, never());
    expect(items().get('k.ics')?.text).toContain('SUMMARY:Doctor');
    rig.server.habits.tags = 'none';
    await expect(calendarOf().get(id, never())).rejects.toThrow(/which version/);
  });

  it('leaves alone what repeats, what other people are on, and what can only be looked at', async () => {
    rig = await startDavRig({ dav: { calendars: [{ href: CALENDAR, name: 'Family' }, { href: HOLIDAYS, name: 'H', readOnly: true }] }, habits: { expand: 'ignore' } });
    rig.server.put('/dav/77/family/', 'r.ics', icsOf('UID:r', 'DTSTART:20260302T080000Z', 'SUMMARY:Daily', 'RRULE:FREQ=DAILY'));
    const people = rig.server.put('/dav/77/family/', 'p.ics', icsOf('UID:p', 'DTSTART:20260302T080000Z', 'SUMMARY:Meeting', 'ORGANIZER:mailto:owner@shop.example', 'ATTENDEE:mailto:jo@shop.example'));
    rig.server.put('/dav/77/holidays/', 'h.ics', icsOf('UID:h', 'DTSTART:20260302T080000Z', 'SUMMARY:Holiday'));
    const id = await idOf('r.ics');
    await expect(calendarOf().get(id, never())).rejects.toThrow(/repeats/);
    // Named without the one time it was: still the whole of a repeating entry.
    await expect(calendarOf().get(id.replace(/#.*$/, ''), never())).rejects.toThrow(/repeats/);
    const meeting = await idOf('p.ics');
    expect(await calendarOf().get(meeting, never())).toMatchObject({ attendees: ['jo@shop.example'] });
    for (const notifyAttendees of [false, true]) {
      await expect(calendarOf().update(meeting, { title: 'x' }, { etag: people.etag, notifyAttendees }, never())).rejects.toBeInstanceOf(CalendarCannotError);
      await expect(calendarOf().cancel(meeting, { etag: people.etag, notifyAttendees }, never())).rejects.toBeInstanceOf(CalendarCannotError);
    }
    await expect(calendarOf().update(meeting, { attendees: [] }, { etag: people.etag, notifyAttendees: false }, never())).rejects.toBeInstanceOf(CalendarCannotError);
    const looked = calendarOf({ calendars: [{ href: HOLIDAYS, name: 'H', readOnly: true }] });
    const holiday = (await looked.list(PERIOD, never()))[0]?.id ?? '';
    await expect(looked.get(holiday, never())).rejects.toThrow(/only be looked at/);
    expect(writes()).toEqual([]);
  });

  it('reaches nothing outside the chosen calendars, whatever an id says', async () => {
    rig = await startDavRig();
    rig.server.put('/dav/77/family/', 'k.ics', KEPT);
    rig.server.put('/dav/77/work/', 'secret.ics', icsOf('UID:s', 'DTSTART:20260302T080000Z', 'SUMMARY:Not chosen'));
    const key = (await idOf('k.ics')).slice(0, 8);
    const before = rig.server.requests.length;
    for (const name of ['../work/secret.ics', '..%2Fwork%2Fsecret.ics', '%2e%2e/work/secret.ics', '..', '.', '%2e%2e', '', 'https://elsewhere.example/x', '//elsewhere.example/x', '\\\\elsewhere.example\\x', 'k.ics?x=1', 'a b', 'k.ics\n', 'ü.ics'])
      expect(await calendarOf().get(`${key}/${name}`, never()), name).toBeNull();
    for (const id of ['', 'k.ics', '/k.ics', '00000000/k.ics', 'https://elsewhere.example/k.ics']) expect(await calendarOf().get(id, never()), id).toBeNull();
    expect(rig.server.requests).toHaveLength(before);
    expect(await calendarOf().get(`${key}/mailto:x.ics`, never())).toBeNull();
    expect(rig.server.requests.at(-1)?.path).toBe('/dav/77/family/mailto:x.ics');
  });

  it('shows an entry whose address leads elsewhere without ever going there', async () => {
    rig = await startDavRig();
    const body = (href: string): string => `<multistatus xmlns="DAV:"><response><href>${href}</href><propstat><prop><calendar-data xmlns="urn:ietf:params:xml:ns:caldav">${KEPT}</calendar-data></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`;
    for (const href of ['https://elsewhere.example/dav/k.ics', '/dav/77/work/', '..', 'javascript:x']) {
      rig.server.habits.instead = { status: 207, body: body(href) };
      const events = await calendarOf().list(PERIOD, never());
      expect(events, href).toHaveLength(1);
      delete rig.server.habits.instead;
      await calendarOf().get(events[0]?.id ?? '', never());
    }
    expect(rig.reached()).toEqual(['dav.shop.example']);
    expect(rig.server.requests.every((request) => request.path.startsWith('/dav/77/family/'))).toBe(true);
  });
});
