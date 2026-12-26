import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkDav } from '../../../src/agent-host/dav/discover';
import { rawReleasePolicy } from '../../../src/main/broker/credentialBroker';
import { createDavSetup, CHECK_VALID_MS } from '../../../src/main/mail/davSetup';
import type { DavSetup } from '../../../src/main/mail/davSetup';
import { MailboxSecrets } from '../../../src/main/mailboxSecrets';
import { davBinding } from '../../../src/main/secretBinding';
import { Vault } from '../../../src/main/vault';
import type { AuditInput } from '../../../src/shared/audit';
import { davAddressFrom, davMayGo } from '../../../src/shared/dav';
import type { SecretResolveRequest } from '../../../src/shared/ipc';
import { MailCheckDavReq } from '../../../src/shared/ipc';
import type { MailboxConfig, MailUse } from '../../../src/shared/mail';
import { mailAccessFor } from '../../../src/shared/mailAccess';
import { Settings } from '../../../src/shared/settings';
import { FakeCipher } from '../oauth/helpers';
import { WAIT } from '../../fixtures/waits';
import { BOOK, CALENDAR, HOLIDAYS, never, OWN, PASSWORD, removeCertificate, startDavRig, WORK } from './rig';
import type { DavRig } from './rig';

/** Setting up the calendar and contacts of a password mailbox: the real vault, the real broker, and the stand-in server. */

const OTHER = 'canary-second-password-77aa';
let dir: string;
let rig: DavRig;
let vault: Vault;
let secrets: MailboxSecrets;
let settings: Settings;
let setup: DavSetup;
let audit: AuditInput[];
let now: number;
let questions: { address: string; hosts: string[] }[];
let answer: boolean;

const mailbox = (): MailboxConfig => settings.mail.mailboxes[0] as MailboxConfig;
const ask = (question: { address: string; hosts: string[] }): Promise<boolean> => (questions.push(question), Promise.resolve(answer));
const both = { mailboxId: 'post', calendarUrl: OWN, contactsUrl: OWN };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waivebot-dav-'));
  rig = await startDavRig();
  const { dav: _dav, ...bare } = rig.settings.mail.mailboxes[0] as MailboxConfig;
  settings = Settings.parse({ ...rig.settings, mail: { mailboxes: [{ ...bare, features: { calendar: false } }] } });
  audit = [];
  questions = [];
  answer = true;
  now = Date.parse('2026-03-01T12:00:00Z');
  const record = { append: (entry: AuditInput) => (audit.push(entry), Promise.resolve(0)) };
  vault = new Vault(dir, new FakeCipher());
  secrets = new MailboxSecrets(vault, {} as never, { audit: record as never, now: () => new Date(now) });
  await secrets.store(mailbox(), { kind: 'password', username: 'owner@shop.example', password: PASSWORD });
  setup = createDavSetup({
    settings: () => settings,
    updateSettings: (change) => Promise.resolve((settings = Settings.parse(change(settings)))),
    vaultAvailable: () => Promise.resolve(true),
    secrets,
    mint: (secret, destination) => rig.broker.mint(secret, destination),
    revoke: (handle) => rig.broker.revoke(handle),
    check: (request) => checkDav(request, { fetch: rig.deps.brokerFetch }, never()),
    audit: record,
    now: () => new Date(now),
  });
});
afterEach(async () => {
  await rig.close();
  await rm(dir, { recursive: true, force: true });
});
afterAll(removeCertificate);

const choice = { mailboxId: 'post', calendars: [CALENDAR], newEntriesIn: CALENDAR, addressBooks: [BOOK] };
/** What the owner does under "Who can do what" once it is set up: nobody is allowed anything before that. */
const allow = (): void => {
  const grants = rig.settings.mail.mailboxes[0]?.grants;
  settings = Settings.parse({ ...settings, mail: { mailboxes: [{ ...mailbox(), grants }] } });
};
const access = (): (string | undefined)[][] => mailbox().grants.map((grant) => [grant.botId, grant.calendar, grant.contacts]);
const resolve = (use: MailUse, over = settings) => secrets.resolve({ mailboxId: 'post', botId: 'planner', use }, over);
const pointed = (change: Record<string, unknown>): Settings => Settings.parse({ ...settings, mail: { mailboxes: [{ ...mailbox(), dav: { ...mailbox().dav, ...change } }] } });

describe('the check', () => {
  it('sends the mailbox’s password to a typed address only after a yes to exactly that host', async () => {
    answer = false;
    const refused = await setup.check(both, ask);
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining('Nothing was sent') as string });
    expect(questions).toEqual([{ address: 'owner@shop.example', hosts: ['dav.shop.example'] }]);
    expect(rig.server.requests).toEqual([]);
    expect(audit.at(-1)).toMatchObject({ kind: 'mail', action: 'dav-check', status: 'declined' });

    answer = true;
    const found = await setup.check(both, ask);
    expect(found.ok).toBe(true);
    expect(found.calendars?.found.map((entry) => entry.name)).toEqual(['Family', 'Work', 'Holidays']);
    // Agreed to for this host: not asked at every press of the button. Another host is another question.
    await setup.check(both, ask);
    expect(questions).toHaveLength(2);
    answer = false;
    await setup.check({ mailboxId: 'post', calendarUrl: OWN, contactsUrl: 'https://elsewhere.example/' }, ask);
    expect(questions.at(-1)?.hosts).toEqual(['elsewhere.example']);
    expect(rig.reached()).toEqual(['dav.shop.example']);
    // Nothing about any of it was saved, and the answers to the page hold no password.
    expect(mailbox().dav).toBeUndefined();
    expect(JSON.stringify([found, refused, audit])).not.toContain(PASSWORD);
  });

  it('does not ask where the mail’s own provider also gives out the address, and does for the same address with other mail', async () => {
    const icloud = { calendarUrl: 'https://caldav.icloud.com/', mailboxId: 'post' };
    answer = false;
    await setup.check(icloud, ask);
    expect(questions).toHaveLength(1);
    settings = Settings.parse({ ...settings, mail: { mailboxes: [{ ...mailbox(), imap: { ...mailbox().imap, host: 'imap.mail.me.com' } }] } });
    await secrets.store(mailbox(), { kind: 'password', username: 'owner@shop.example', password: PASSWORD });
    expect((await setup.check(icloud, ask)).ok).toBe(true);
    expect(questions).toHaveLength(1);
    // Fastmail's address is not iCloud's to give.
    await setup.check({ mailboxId: 'post', calendarUrl: 'https://caldav.fastmail.com/' }, ask);
    expect(questions).toHaveLength(2);
  });

  it('a password of its own goes where the owner typed it for, without a question about the mailbox’s', async () => {
    rig.server.habits.password = OTHER;
    expect((await setup.check({ ...both, password: OTHER }, ask)).ok).toBe(true);
    expect(questions).toEqual([]);
    expect((await setup.check({ ...both, password: 'wrong' }, ask)).ok).toBe(false);
    expect((await setup.check({ ...both, username: 'a:b' }, ask)).message).toContain('colon');
  });

  it('is one at a time: no second question while one is open', async () => {
    let say: (yes: boolean) => void = () => undefined;
    let opened = 0;
    const slow = (): Promise<boolean> => ((opened += 1), new Promise((resolve) => (say = resolve)));
    const first = setup.check(both, slow);
    await vi.waitFor(() => expect(opened).toBe(1), WAIT);
    for (const calendarUrl of [OWN, 'https://elsewhere.example/']) expect(await setup.check({ mailboxId: 'post', calendarUrl }, slow)).toMatchObject({ ok: false, message: expect.stringContaining('still running') as string });
    expect(opened).toBe(1);
    say(false);
    expect((await first).ok).toBe(false);
    // Over, whichever way it ended: the next one is asked again.
    expect((await setup.check(both, ask)).ok).toBe(true);
    await expect(setup.check({ mailboxId: 'post', calendarUrl: 'https://elsewhere.example/' }, () => Promise.reject(new Error('x')))).resolves.toMatchObject({ ok: false });
    expect((await setup.check(both, ask)).ok).toBe(true);
  });

  it('leaves no stand-in behind, whether it worked or not', async () => {
    await setup.check(both, ask);
    expect(rig.broker.stats().handles).toBe(0);
    rig.server.habits.password = OTHER;
    await setup.check(both, ask);
    expect(rig.broker.stats().handles).toBe(0);
  });

  it('is only for a mailbox with a password, and only for https', async () => {
    const google = settings;
    settings = Settings.parse({ mail: { mailboxes: [{ id: 'post', label: 'P', provider: 'gmail', address: 'a@shop.example' }] } });
    expect((await setup.check(both, ask)).message).toContain('has its calendar already');
    settings = google;
    expect((await setup.check({ ...both, mailboxId: 'gone' }, ask)).message).toContain('no longer connected');
    for (const url of ['http://dav.shop.example/', 'https://u:p@dav.shop.example/', 'https://dav.shop.example/?a=b', 'ftp://dav.shop.example/', 'javascript:alert(1)', 'https://dav.shop.example/#x']) {
      expect(MailCheckDavReq.safeParse({ ...both, calendarUrl: url }).success, url).toBe(false);
      expect(davAddressFrom(url), url).toBeNull();
    }
    expect(davAddressFrom(' cloud.shop.example/remote.php/dav ')).toBe('https://cloud.shop.example/remote.php/dav');
  });
});

describe('the choice', () => {
  it('keeps only what the check found, and switches on nothing for any bot', async () => {
    settings = Settings.parse({ ...settings, mail: { mailboxes: [{ ...mailbox(), grants: [] }] } });
    expect(await setup.save(choice)).toMatchObject({ ok: false, message: expect.stringContaining('Press "Check" first') as string });
    await setup.check(both, ask);
    for (const wrong of [
      { ...choice, calendars: [CALENDAR, 'https://dav.shop.example/dav/77/made-up/'] },
      { ...choice, addressBooks: ['https://elsewhere.example/book/'] },
      { ...choice, newEntriesIn: WORK },
      { ...choice, calendars: [HOLIDAYS], newEntriesIn: HOLIDAYS },
      { ...choice, calendars: [], addressBooks: [], newEntriesIn: undefined },
    ])
      expect((await setup.save(wrong)).ok).toBe(false);
    expect(mailbox().dav).toBeUndefined();
    expect(await vault.scopedSecretKeys('maildav')).toEqual([]);

    expect(await setup.save(choice)).toEqual({ ok: true });
    expect(mailbox()).toMatchObject({ features: { calendar: true }, grants: [], dav: { calendarUrl: OWN, contactsUrl: OWN, ownPassword: false, calendars: [{ href: CALENDAR, name: 'Family' }], newEntriesIn: CALENDAR, addressBooks: [{ href: BOOK, name: 'People' }] } });
    // One check, one choice.
    expect((await setup.save(choice)).ok).toBe(false);
  });

  it('starts with nobody, also where a bot was allowed the calendar while there was none', async () => {
    // As the ready-made briefing kept it in earlier versions, on any mailbox.
    settings = Settings.parse({ ...settings, mail: { mailboxes: [{ ...mailbox(), grants: [{ botId: 'planner', read: true, calendar: 'read', contacts: 'read' }] }] } });
    expect(mailAccessFor(settings, 'planner').calendar).toBe('none');
    await setup.check(both, ask);
    expect(await setup.save(choice)).toEqual({ ok: true });
    expect(mailbox().grants).toMatchObject([{ botId: 'planner', read: true, calendar: 'none', contacts: 'none' }]);
    expect(await resolve('calendar-read')).toEqual({ value: null, reason: 'not-granted' });
  });

  it('keeps what bots were allowed when only the choice changes, and nothing for another server or account', async () => {
    const again = async (over: Record<string, unknown> = {}, pick = choice): Promise<unknown> => {
      await setup.check({ ...both, ...over }, ask);
      return setup.save(pick);
    };
    await again({}, { ...choice, addressBooks: [] });
    allow();
    // The address book is new, the calendar is not.
    expect(await again()).toMatchObject({ ok: true, message: expect.stringContaining('new to your bots') as string });
    expect(access()).toEqual([['planner', 'write', 'none'], ['looker', 'read', 'none']]);
    allow();
    expect(await again({}, { ...choice, calendars: [CALENDAR, WORK] })).toEqual({ ok: true });
    expect(access()).toEqual([['planner', 'write', 'read'], ['looker', 'read', 'none']]);

    // The same address, signed in as somebody else.
    rig.server.habits.username = 'somebody';
    expect(await again({ username: 'somebody', password: PASSWORD })).toMatchObject({ ok: true, message: expect.stringContaining('new to your bots') as string });
    expect(access()).toEqual([['planner', 'none', 'none'], ['looker', 'none', 'none']]);
    allow();
    // Another server for the calendar; the contacts stay where they are.
    const at = 'https://elsewhere.example/dav/77/family/';
    expect(await again({ username: 'somebody', password: PASSWORD, calendarUrl: 'https://elsewhere.example/' }, { ...choice, calendars: [at], newEntriesIn: at })).toMatchObject({ ok: true });
    expect(access()).toEqual([['planner', 'none', 'read'], ['looker', 'none', 'none']]);
  });

  it('is no longer good half an hour later, nor for a mailbox that was pointed elsewhere since', async () => {
    await setup.check(both, ask);
    now += CHECK_VALID_MS + 1;
    expect((await setup.save(choice)).ok).toBe(false);
    await setup.check(both, ask);
    settings = Settings.parse({ ...settings, mail: { mailboxes: [{ ...mailbox(), imap: { ...mailbox().imap, host: 'imap.elsewhere.example' } }] } });
    expect((await setup.save(choice)).ok).toBe(false);
    expect(mailbox().dav).toBeUndefined();
  });

  it('forgets everything when it is taken out, what bots were allowed included', async () => {
    await setup.check({ ...both, password: PASSWORD }, ask);
    await setup.save(choice);
    allow();
    expect(await vault.scopedSecretKeys('maildav')).toEqual(['post']);
    await setup.remove('post');
    expect(mailbox().dav).toBeUndefined();
    expect(mailbox().features.calendar).toBe(false);
    expect(mailbox().grants.map((grant) => [grant.calendar, grant.contacts])).toEqual([['none', 'none'], ['none', 'none']]);
    expect(await vault.scopedSecretKeys('maildav')).toEqual([]);
    // The mailbox itself still signs in.
    expect(await secrets.mailPassword(mailbox())).toBe(PASSWORD);
  });
});

describe('the password in the vault', () => {
  it('is given for a bot that may use it, and never without the name of one', async () => {
    await setup.check(both, ask);
    await setup.save(choice);
    for (const named of [true, false]) {
      if (named) allow();
      else settings = Settings.parse({ ...settings, mail: { mailboxes: [{ ...mailbox(), grants: [] }] } });
      for (const use of ['calendar-read', 'calendar-write', 'contacts-read'] as const) {
        expect((await resolve(use)).value !== null, use).toBe(named);
        expect(await secrets.resolve({ mailboxId: 'post', use }, settings), use).toEqual({ value: null, reason: 'not-granted' });
        expect(audit.at(-1)).toMatchObject({ kind: 'credential', status: 'refused', resource: `mailbox post for ${use}`, detail: 'no-bot-named' });
      }
    }
  });

  it('one of its own is for the user name it was typed for, also where that is the mailbox’s', async () => {
    await setup.check({ ...both, password: PASSWORD }, ask);
    await setup.save(choice);
    allow();
    expect(mailbox().dav?.username).toBeUndefined();
    expect((await resolve('calendar-read')).value).toMatchObject({ username: 'owner@shop.example' });
    const renamed = Settings.parse({ ...settings, mail: { mailboxes: [{ ...mailbox(), imap: { ...mailbox().imap, username: 'somebody@shop.example' } }] } });
    expect(await resolve('calendar-read', renamed)).toEqual({ value: null, reason: 'needs-sign-in' });
  });

  it('goes to the addresses it was agreed for: one changed in settings gets nothing', async () => {
    await setup.check(both, ask);
    await setup.save(choice);
    allow();
    expect((await resolve('calendar-write')).value).toEqual({ kind: 'password', username: 'owner@shop.example', password: PASSWORD });
    expect((await resolve('contacts-read')).value).toMatchObject({ password: PASSWORD });
    const at = 'https://elsewhere.example/';
    for (const moved of [
      pointed({ calendarUrl: at, calendars: [{ href: `${at}a/`, name: 'A' }], newEntriesIn: `${at}a/` }),
      pointed({ contactsUrl: at, addressBooks: [{ href: `${at}a/`, name: 'A' }] }),
      pointed({ contactsUrl: undefined }),
      pointed({ username: 'somebody' }),
      pointed({ ownPassword: true }),
    ])
      expect(await resolve('calendar-read', moved)).toEqual({ value: null, reason: 'needs-sign-in' });
    // Nor does the mail's own password go anywhere else after the mailbox moved to other servers.
    const mail = Settings.parse({ ...settings, mail: { mailboxes: [{ ...mailbox(), imap: { ...mailbox().imap, host: 'imap.elsewhere.example' } }] } });
    expect(await resolve('calendar-read', mail)).toEqual({ value: null, reason: 'needs-sign-in' });
    // Another path on the same server is the same place.
    expect((await resolve('calendar-read', pointed({ calendarUrl: `${OWN}remote.php/dav/` }))).value).not.toBeNull();
  });

  it('is one of its own or the mailbox’s, never one for the other', async () => {
    Object.assign(rig.server.habits, { username: 'dav-user', password: OTHER });
    await setup.check({ ...both, username: 'dav-user', password: OTHER }, ask);
    await setup.save(choice);
    allow();
    expect((await resolve('calendar-read')).value).toEqual({ kind: 'password', username: 'dav-user', password: OTHER });
    const mail = await secrets.resolve({ mailboxId: 'post', use: 'sync' }, settings);
    expect(mail.value).toEqual({ kind: 'password', username: 'owner@shop.example', password: PASSWORD });
    // The settings mark alone does not turn one into the other.
    expect((await resolve('calendar-read', pointed({ ownPassword: false }))).value).toBeNull();
    // Checked again without typing it: the saved one is used. At another address it has to be typed again.
    expect((await setup.check({ ...both, username: 'dav-user' }, ask)).ok).toBe(true);
    expect(await setup.check({ ...both, username: 'dav-user', contactsUrl: 'https://elsewhere.example/' }, ask)).toMatchObject({ ok: false, message: expect.stringContaining('Type the password') as string });
    expect(rig.reached()).toEqual(['dav.shop.example']);
    expect(questions).toEqual([]);
    // Neither is readable in the vault's file, and nothing about them is in settings or the activity log.
    for (const name of await readdir(dir, { recursive: true })) {
      const file = join(dir, name);
      if ((await stat(file)).isFile()) expect(await readFile(file, 'utf8')).not.toMatch(/canary-/);
    }
    expect(JSON.stringify([settings, audit])).not.toMatch(/canary-/);
  });

  it('a new password for the mail counts for the calendar as well, where the two are the same', async () => {
    await setup.check(both, ask);
    await setup.save(choice);
    allow();
    await secrets.store(mailbox(), { kind: 'password', username: 'owner@shop.example', password: 'canary-renewed' });
    expect((await resolve('calendar-read')).value).toMatchObject({ password: 'canary-renewed' });
  });

  it('is asked for by the use the bot was allowed, and leaves main only as a stand-in', async () => {
    await setup.check(both, ask);
    await setup.save(choice);
    allow();
    const looker = (use: MailUse) => secrets.resolve({ mailboxId: 'post', botId: 'looker', use }, settings);
    expect((await looker('calendar-read')).value).not.toBeNull();
    for (const use of ['calendar-write', 'contacts-read', 'read', 'send'] as const) expect(await looker(use), use).toEqual({ value: null, reason: 'not-granted' });
    const request = (use: MailUse): SecretResolveRequest => ({ type: 'secret.resolve', requestId: 'q', scope: 'mailbox', mailboxId: 'post', use });
    for (const use of ['calendar-read', 'calendar-write', 'contacts-read'] as const) {
      expect(rawReleasePolicy(request(use), settings), use).toBe(false);
      expect(rig.broker.rawReleaseAllowed(request(use), settings), use).toBe(false);
    }
    expect(rawReleasePolicy(request('read'), settings)).toBe(true);
  });

  it('goes with the mailbox, and an entry nobody has addresses for any more is cleared at the start', async () => {
    await setup.check(both, ask);
    await setup.save(choice);
    const without = Settings.parse({ ...settings, mail: { mailboxes: [{ ...mailbox(), dav: undefined }] } });
    // While running it stays (it may just have been saved, a moment before its addresses) and opens nothing.
    await secrets.prune(without);
    expect(await vault.scopedSecretKeys('maildav')).toEqual(['post']);
    expect(davBinding(without.mail.mailboxes[0] as MailboxConfig)).toBeNull();
    await secrets.prune(without, true);
    expect(await vault.scopedSecretKeys('maildav')).toEqual([]);
    expect(await vault.scopedSecretKeys('mailbox')).toEqual(['post']);

    await secrets.storeDav(mailbox(), { kind: 'mailbox' });
    await secrets.remove('post', { revoke: false });
    expect(await vault.scopedSecretKeys('maildav')).toEqual([]);
  });
});

describe('the rule about addresses', () => {
  const goes = (address: string, target: string): boolean => davMayGo(address, new URL(target));
  it('is the owner’s own address, and iCloud’s own hosts for iCloud’s own address', () => {
    expect(goes(OWN, `${OWN}anything/at/all`)).toBe(true);
    for (const target of ['http://dav.shop.example/', 'https://dav.shop.example:8443/', 'https://shop.example/', 'https://a.dav.shop.example/', 'https://dav.shop.example.elsewhere.example/', 'https://x@dav.shop.example/']) expect(goes(OWN, target), target).toBe(false);
    const icloud = 'https://caldav.icloud.com/';
    expect(goes(icloud, 'https://p07-caldav.icloud.com/x')).toBe(true);
    expect(goes('https://contacts.icloud.com/', 'https://p07-contacts.icloud.com:443/x')).toBe(true);
    for (const target of ['https://icloud.com.elsewhere.example/', 'https://xicloud.com/', 'https://p07-caldav.icloud.com:8443/', 'http://p07-caldav.icloud.com/', 'https://elsewhere.example/.icloud.com/']) expect(goes(icloud, target), target).toBe(false);
    // A host of iCloud's typed by hand is an address like any other.
    expect(goes('https://p07-caldav.icloud.com/', 'https://p08-caldav.icloud.com/')).toBe(false);
    expect(goes('https://caldav.fastmail.com/', 'https://p07.fastmail.com/')).toBe(false);
    expect(goes('https://caldav.fastmail.com/', 'https://p07-caldav.icloud.com/')).toBe(false);
  });
});
