import { describe, expect, it } from 'vitest';
import { mailAccessChanges } from '../../../src/main/audit/mailAccessChanges';
import { describeEntry } from '../../../src/renderer/src/features/activity/describe';
import { applyGrant, grantBlocked, grantFlagsFor } from '../../../src/renderer/src/features/mail/mailLogic';
import { davChoiceOf, davDraftOf, davDraftProblem, davPresetOf, davRequestOf, davSaveOf, davSummary, withDavTick } from '../../../src/renderer/src/features/mailboxes/davCopy';
import { AuditInput } from '../../../src/shared/audit';
import { DAV_PRESETS } from '../../../src/shared/dav';
import type { DavCheckResult } from '../../../src/shared/dav';
import { MailCheckDavReq, MailSaveDavReq } from '../../../src/shared/ipc';
import { MailboxConfig } from '../../../src/shared/mail';
import { mailAccessFor } from '../../../src/shared/mailAccess';
import { MAIL_PRESETS } from '../../../src/shared/mailPresets';
import { Settings } from '../../../src/shared/settings';

/** What the owner sees and decides on the page. The drawing itself is React and is run by test/e2e/dav.spec.ts. */

const OWN = 'https://dav.shop.example/';
const mailbox = (over: Record<string, unknown> = {}, host = 'imap.shop.example'): MailboxConfig =>
  MailboxConfig.parse({ id: 'post', label: 'Post', provider: 'imap', address: 'owner@shop.example', imap: { host, port: 993, security: 'tls', smtpHost: 'smtp.shop.example', smtpPort: 465, smtpSecurity: 'tls', username: 'owner@shop.example' }, ...over });
const set = { calendarUrl: OWN, contactsUrl: OWN, calendars: [{ href: `${OWN}a/`, name: 'Family' }], newEntriesIn: `${OWN}a/`, addressBooks: [{ href: `${OWN}p/`, name: 'People' }] };

describe('the form', () => {
  it('starts with the provider’s own addresses where there are any, and with nothing otherwise', () => {
    for (const preset of DAV_PRESETS) {
      const mail = MAIL_PRESETS.find((entry) => entry.id === preset.id);
      expect(mail, preset.id).toBeDefined();
      const from = mailbox({}, mail?.imap.host);
      expect(davPresetOf(from)?.id).toBe(preset.id);
      expect(davDraftOf(from)).toEqual({ calendarUrl: preset.calendarUrl, contactsUrl: preset.contactsUrl, username: '', ownPassword: false, password: '' });
      expect(davSummary(from)).toBe('Not set up');
    }
    expect(davDraftOf(mailbox())).toMatchObject({ calendarUrl: '', contactsUrl: '' });
    expect(davDraftOf(mailbox({ dav: { ...set, username: 'u', ownPassword: true } }))).toEqual({ calendarUrl: OWN, contactsUrl: OWN, username: 'u', ownPassword: true, password: '' });
  });

  it('says what is missing, and asks main only for what its contract takes', () => {
    const draft = { calendarUrl: 'dav.shop.example', contactsUrl: '', username: ' ', ownPassword: false, password: '' };
    expect(davDraftProblem(draft, false)).toBeNull();
    expect(davRequestOf('post', draft)).toEqual({ mailboxId: 'post', calendarUrl: OWN, useMailboxPassword: true });
    expect(MailCheckDavReq.safeParse(davRequestOf('post', draft)).success).toBe(true);
    expect(davDraftProblem({ ...draft, calendarUrl: '' }, false)).toContain('Enter an address');
    expect(davDraftProblem({ ...draft, calendarUrl: 'http://dav.shop.example' }, false)).toContain('https://');
    expect(davDraftProblem({ ...draft, contactsUrl: 'https://u:p@dav.shop.example' }, false)).toContain('no user name');
    expect(davDraftProblem({ ...draft, ownPassword: true }, false)).toContain('Enter the password');
    expect(davDraftProblem({ ...draft, ownPassword: true }, true)).toBeNull();
    // A saved password of its own is not typed again, and main is told so by leaving it out.
    expect(davRequestOf('post', { ...draft, ownPassword: true, username: 'u' })).toEqual({ mailboxId: 'post', calendarUrl: OWN, username: 'u' });
    expect(davRequestOf('post', { ...draft, ownPassword: true, password: 'x' })).toMatchObject({ password: 'x' });
  });

  it('ticks what was chosen before, or the only one there is, and guesses nothing else', () => {
    const a = { href: `${OWN}a/`, name: 'A', chosen: false };
    const b = { href: `${OWN}b/`, name: 'B', chosen: false, readOnly: true };
    const result = (found: (typeof a)[], books: (typeof a)[] = []): DavCheckResult => ({ ok: true, message: '', calendars: { ok: true, message: '', found }, contacts: { ok: true, message: '', found: books } });
    expect(davChoiceOf(result([a]), mailbox())).toEqual({ calendars: [a.href], addressBooks: [], newEntriesIn: a.href });
    expect(davChoiceOf(result([b]), mailbox())).toEqual({ calendars: [b.href], addressBooks: [], newEntriesIn: '' });
    expect(davChoiceOf(result([a, b]), mailbox())).toEqual({ calendars: [], addressBooks: [], newEntriesIn: '' });
    const kept = davChoiceOf(result([{ ...a, chosen: true }, b]), mailbox({ dav: set }));
    expect(kept).toEqual({ calendars: [a.href], addressBooks: [], newEntriesIn: a.href });
    // One that was not chosen before does not get chosen by being alone now.
    expect(davChoiceOf(result([a]), mailbox({ dav: { ...set, calendars: [{ href: b.href, name: 'B' }] } })).calendars).toEqual([]);
    const without = withDavTick(kept, 'calendars', a.href, false);
    expect(without).toEqual({ calendars: [], addressBooks: [], newEntriesIn: '' });
    expect(davSaveOf('post', without)).toEqual({ mailboxId: 'post', calendars: [], addressBooks: [] });
    expect(MailSaveDavReq.safeParse(davSaveOf('post', withDavTick(kept, 'addressBooks', `${OWN}p/`, true))).success).toBe(true);
  });

  it('says in one line what is in use', () => {
    expect(davSummary(mailbox({ dav: set }))).toBe('Calendar: Family. Address book: People');
    expect(davSummary(mailbox({ dav: { ...set, calendars: [...set.calendars, { href: `${OWN}b/`, name: '' }], addressBooks: [] } }))).toBe('Calendars: Family, without a name');
  });
});

describe('who may look into the contacts', () => {
  const settings = (dav?: unknown): Settings => Settings.parse({ bots: [{ id: 'planner', name: 'Planner', tools: ['read_file'] }], mail: { mailboxes: [mailbox(dav === undefined ? {} : { dav, features: { calendar: true } })] } });

  const toolsOf = (from: Settings): string[] => from.bots.find((bot) => bot.id === 'planner')?.tools ?? [];

  it('is a column of its own once there are contacts, and brings its one tool along', () => {
    expect(grantFlagsFor([mailbox()])).not.toContain('contacts');
    const start = settings(set);
    expect(grantFlagsFor(start.mail.mailboxes)).toContain('contacts');
    const on = applyGrant(start, 'planner', 'post', 'contacts', true);
    expect(mailAccessFor(on, 'planner')).toEqual({ read: false, draft: false, organise: false, send: false, calendar: 'none', contacts: 'read' });
    const before = toolsOf(start);
    // Never switched on by itself, for a bot that was there before.
    expect(before).toEqual(['read_file']);
    expect(toolsOf(on)).toEqual([...before, 'contacts_search']);
    const off = applyGrant(on, 'planner', 'post', 'contacts', false);
    expect(toolsOf(off)).toEqual(before);
    expect(mailAccessFor(off, 'planner').contacts).toBe('none');
    // The calendar's box does not tick this one, nor the other way round.
    expect(mailAccessFor(applyGrant(start, 'planner', 'post', 'calendar', 'write'), 'planner')).toMatchObject({ calendar: 'write', contacts: 'none' });
  });

  it('cannot be ticked where there are none, and says where to set them up', () => {
    const none = settings();
    const bot = none.bots.find((entry) => entry.id === 'planner') as Settings['bots'][number];
    expect(grantBlocked(none.mail.mailboxes[0] as MailboxConfig, bot, 'contacts')).toMatch(/Calendar and contacts/);
    expect(grantBlocked(none.mail.mailboxes[0] as MailboxConfig, bot, 'calendar')).toMatch(/Calendar and contacts/);
    expect(grantBlocked(settings(set).mail.mailboxes[0] as MailboxConfig, bot, 'contacts')).toBeNull();
  });

  it('is written down when it is given and taken away, and told in words', () => {
    const start = settings(set);
    const on = applyGrant(start, 'planner', 'post', 'contacts', true);
    const lines = [...mailAccessChanges(start.mail, on.mail), ...mailAccessChanges(on.mail, start.mail)];
    expect(lines).toEqual([
      { kind: 'grant', botId: 'planner', action: 'contacts', status: 'granted', resource: 'mailbox post' },
      { kind: 'grant', botId: 'planner', action: 'contacts', status: 'revoked', resource: 'mailbox post' },
    ]);
    for (const line of lines) expect(AuditInput.safeParse(line).success).toBe(true);
    const names = { mailboxes: { post: 'Post' } } as never;
    const says = (entry: Parameters<typeof describeEntry>[0], bot?: string): string => describeEntry(entry, bot, names);
    expect(says({ kind: 'mail', status: 'read', tool: 'contacts_search', resource: 'mailbox post' }, 'Planner')).toMatch(/^Planner looked somebody up in the contacts of /);
    expect(says({ kind: 'mail', status: 'failed', tool: 'contacts_search', resource: 'mailbox post' }, 'Planner')).toContain('it did not work');
    expect(says({ kind: 'mail', status: 'worked', action: 'dav-check', resource: 'mailbox post' })).toContain('the sign-in worked');
    expect(says({ kind: 'mail', status: 'declined', action: 'dav-check', resource: 'mailbox post' })).toContain('Nothing was sent');
    expect(says({ kind: 'credential', status: 'released', resource: 'mailbox post for contacts-read' }, 'Planner')).toMatch(/for the contacts, for Planner\.$/);
  });
});
