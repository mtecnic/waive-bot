import { DAV_PRESETS, davAddressBooks, davAddressFrom, davCalendars } from '../../../../shared/dav';
import type { DavCheckResult, DavFound, DavPreset } from '../../../../shared/dav';
import type { MailCheckDavReq, MailSaveDavReq } from '../../../../shared/ipc';
import type { MailboxConfig } from '../../../../shared/mail';
import { MAIL_PRESETS } from '../../../../shared/mailPresets';

/** Words and small decisions of "Calendar and contacts" on a password mailbox, apart from the drawing so they can be checked without a screen. */

export const DAV_COPY = {
  heading: 'Calendar and contacts',
  intro: 'If your provider keeps your calendar or your address book as well, enter where they are. Your bots can then be allowed to use them. Off until you set it up.',
  /** For those who look for it by its name. */
  standards: '(CalDAV and CardDAV)',
  calendarUrl: 'Address for the calendar',
  contactsUrl: 'Address for the contacts',
  where: 'Your provider lists these addresses in its help. One address may do for both: with Nextcloud it looks like https://cloud.your-name.example/remote.php/dav. Leave out what you do not need.',
  username: 'User name',
  usernameHelp: 'Leave empty to use the one the mailbox signs in with.',
  ownPassword: 'Use another password than the mailbox does',
  password: 'Password for calendar and contacts',
  passwordHelp: 'Many providers want an app password here too, made in your account there. It is kept in this computer\u2019s secure storage and never shown again.',
  passwordSaved: 'Saved. Type here only to replace it.',
  check: 'Check',
  checking: 'Checking\u2026',
  chooseCalendars: 'Calendars your bots may be allowed to use',
  chooseBooks: 'Address books your bots may be allowed to search',
  readOnly: 'can only be looked at',
  into: 'New entries go into',
  nowhere: 'Nowhere: bots cannot add entries',
  save: 'Save this choice',
  saved: 'Saved. No bot can use it yet: allow it under \u201cWho can do what\u201d.',
  savedAgain: 'Saved.',
  remove: 'Remove calendar and contacts',
  removed: 'Removed. The addresses, your choice and what bots were allowed are gone from this app. Nothing was changed at your provider.',
  removeAsk: 'Remove the calendar and contacts from this mailbox? Your bots can no longer use them. Nothing is changed at your provider.',
  failed: 'That did not work. Try again in a moment.',
  limits: 'Bots cannot invite people through these calendars, and cannot change an entry that repeats. Contacts can only be looked up, never changed.',
  untested: 'Checked against a stand-in server only, never against a real iCloud, Fastmail or Nextcloud. Watch the first few days closely.',
} as const;

export interface DavDraft {
  calendarUrl: string;
  contactsUrl: string;
  username: string;
  ownPassword: boolean;
  password: string;
}

/** The provider this mailbox's mail comes from, when there are ready-made addresses for it. */
export function davPresetOf(mailbox: Pick<MailboxConfig, 'imap'>): DavPreset | undefined {
  const host = mailbox.imap?.host.toLowerCase();
  return DAV_PRESETS.find((preset) => MAIL_PRESETS.some((mail) => mail.id === preset.id && mail.imap.host === host));
}

/** What the form starts with: what is saved, else the provider's own addresses, else nothing. Filled in is not saved. */
export function davDraftOf(mailbox: Pick<MailboxConfig, 'imap' | 'dav'>): DavDraft {
  const { dav } = mailbox;
  if (dav !== undefined) return { calendarUrl: dav.calendarUrl ?? '', contactsUrl: dav.contactsUrl ?? '', username: dav.username ?? '', ownPassword: dav.ownPassword, password: '' };
  const preset = davPresetOf(mailbox);
  return { calendarUrl: preset?.calendarUrl ?? '', contactsUrl: preset?.contactsUrl ?? '', username: '', ownPassword: false, password: '' };
}

/** What is wrong with the form as it stands, or null. */
export function davDraftProblem(draft: DavDraft, savedOwnPassword: boolean): string | null {
  const typed = [draft.calendarUrl, draft.contactsUrl].filter((text) => text.trim() !== '');
  if (typed.length === 0) return 'Enter an address for the calendar, for the contacts, or for both.';
  if (typed.some((text) => /^http:\/\//i.test(text.trim()))) return 'The address has to start with https://. Over plain http the password would travel readable for others.';
  if (typed.some((text) => davAddressFrom(text) === null)) return 'That is not an address that can be used. It looks like https://calendar.your-provider.example and has no user name, password or question mark in it.';
  if (draft.ownPassword && draft.password === '' && !savedOwnPassword) return 'Enter the password for calendar and contacts, or use the one of the mailbox.';
  return null;
}

export function davRequestOf(mailboxId: string, draft: DavDraft): MailCheckDavReq {
  const calendarUrl = davAddressFrom(draft.calendarUrl);
  const contactsUrl = davAddressFrom(draft.contactsUrl);
  return {
    mailboxId,
    ...(calendarUrl !== null ? { calendarUrl } : {}),
    ...(contactsUrl !== null ? { contactsUrl } : {}),
    ...(draft.username.trim() !== '' ? { username: draft.username.trim() } : {}),
    ...(draft.ownPassword ? (draft.password !== '' ? { password: draft.password } : {}) : { useMailboxPassword: true }),
  };
}

export interface DavChoice {
  calendars: string[];
  addressBooks: string[];
  /** '' for nowhere. */
  newEntriesIn: string;
}

/** What is ticked when the list first shows: what was chosen before; the only one there is; otherwise nothing. */
export function davChoiceOf(result: DavCheckResult, mailbox: Pick<MailboxConfig, 'dav'>): DavChoice {
  const first = (found: readonly DavFound[] | undefined, before: number): string[] => {
    const chosen = (found ?? []).filter((entry) => entry.chosen).map((entry) => entry.href);
    return chosen.length === 0 && before === 0 && found?.length === 1 && found[0] !== undefined ? [found[0].href] : chosen;
  };
  const calendars = first(result.calendars?.found, mailbox.dav?.calendars.length ?? 0);
  const writable = (result.calendars?.found ?? []).filter((entry) => calendars.includes(entry.href) && entry.readOnly !== true).map((entry) => entry.href);
  const before = mailbox.dav?.newEntriesIn;
  const newEntriesIn = before !== undefined && writable.includes(before) ? before : mailbox.dav === undefined && writable.length === 1 ? (writable[0] ?? '') : '';
  return { calendars, addressBooks: first(result.contacts?.found, mailbox.dav?.addressBooks.length ?? 0), newEntriesIn };
}

/** The choice with one box changed. The place for new entries never points at a calendar that is not ticked. */
export function withDavTick(choice: DavChoice, kind: 'calendars' | 'addressBooks', href: string, on: boolean): DavChoice {
  const list = on ? [...choice[kind].filter((entry) => entry !== href), href] : choice[kind].filter((entry) => entry !== href);
  return { ...choice, [kind]: list, ...(kind === 'calendars' && !on && choice.newEntriesIn === href ? { newEntriesIn: '' } : {}) };
}

export function davSaveOf(mailboxId: string, choice: DavChoice): MailSaveDavReq {
  return { mailboxId, calendars: choice.calendars, addressBooks: choice.addressBooks, ...(choice.newEntriesIn !== '' ? { newEntriesIn: choice.newEntriesIn } : {}) };
}

/** One line on what is in use now. The names are the server's own words, cut short. */
export function davSummary(mailbox: Pick<MailboxConfig, 'provider' | 'dav'>): string {
  const names = (list: readonly { name: string }[]): string => list.map((entry) => entry.name.slice(0, 40) || 'without a name').join(', ');
  const calendars = davCalendars(mailbox);
  const books = davAddressBooks(mailbox);
  if (calendars.length === 0 && books.length === 0) return 'Not set up';
  const parts = [
    ...(calendars.length > 0 ? [`${calendars.length === 1 ? 'Calendar' : 'Calendars'}: ${names(calendars)}`] : []),
    ...(books.length > 0 ? [`${books.length === 1 ? 'Address book' : 'Address books'}: ${names(books)}`] : []),
  ];
  return parts.join('. ');
}
