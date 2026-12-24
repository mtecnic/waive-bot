import type { AuditInput } from '../../shared/audit';
import { DAV_PRESETS, davAddressBooks, davAddressFrom, davCalendars, DavCollection, davMayGo, davUrl, MailboxDav } from '../../shared/dav';
import type { DavCheckPart, DavCheckResult, DavFound } from '../../shared/dav';
import type { HostRpcCall, MailCheckDavReq, MailSaveDavReq, OkMessage } from '../../shared/ipc';
import type { MailboxConfig } from '../../shared/mail';
import { MAIL_PRESETS } from '../../shared/mailPresets';
import type { Settings } from '../../shared/settings';
import { davCheckDestination } from '../broker/credentialBroker';
import type { BrokerDestination } from '../broker/credentialBroker';
import type { MailboxSecrets } from '../mailboxSecrets';
import { mailboxBinding } from '../secretBinding';

/**
 * Setting up the calendar and contacts of a password mailbox: check the
 * addresses, let the owner choose from what was found, keep the choice.
 *
 * The page says which addresses to look at and never where a saved password
 * goes on its own: the mailbox's password is sent to an address it was not
 * sent to before only after the owner said so in a box drawn by the system,
 * which names the host and which nothing in the page can answer. Without
 * that, a page that was taken over could name an address of its own and
 * have the password delivered there.
 *
 * The agent host makes the requests and is given stand-ins (broker handles).
 * They can only ask what is there, and are worth nothing once the check is
 * over.
 *
 * A calendar or address book that is new here starts with nobody allowed to
 * use it, whatever a bot was allowed on this mailbox before there was one.
 */

export interface DavSetupDeps {
  settings(): Settings;
  updateSettings(change: (current: Settings) => Settings): Promise<Settings>;
  vaultAvailable(): Promise<boolean>;
  secrets: Pick<MailboxSecrets, 'mailPassword' | 'davPassword' | 'storeDav' | 'removeDav'>;
  /** The broker's `mint`: a stand-in for a secret, good only at its destination. */
  mint(secret: string, destination: BrokerDestination): string;
  /** The broker's `revoke`: the stand-in is worth nothing from here on. */
  revoke(handle: string): void;
  check(request: Omit<Extract<HostRpcCall, { method: 'mail.checkDav' }>, 'method'>): Promise<DavCheckResult>;
  audit: { append(entry: AuditInput): Promise<unknown> };
  now(): Date;
}

/** Asks the owner, outside the page, whether the mailbox's own password may go to these hosts. */
export type AskAboutHosts = (question: { address: string; hosts: string[] }) => Promise<boolean>;

export interface DavSetup {
  check(request: MailCheckDavReq, ask: AskAboutHosts): Promise<DavCheckResult>;
  save(request: MailSaveDavReq): Promise<OkMessage>;
  remove(mailboxId: string): Promise<void>;
}

/** How long the answer of a check can still be chosen from. */
export const CHECK_VALID_MS = 30 * 60_000;

const GONE = 'This mailbox is no longer connected.';
const NOT_FOR_IT = 'Calendar and contacts are set up here only for a mailbox connected with a password. A Google or Microsoft mailbox has its calendar already.';
const STILL_CHECKING = 'A check is still running. Wait until it is done, and answer the question if there is one on the screen.';
/** Only where a bot had been allowed something: the owner has to know that it no longer counts. */
const STARTS_ANEW = 'Saved. This is new to your bots, so what they were allowed here before does not count for it. Allow it under \u201cWho can do what\u201d.';
const VAULT_OFF = 'Secure storage is not available on this computer, so the password could not be saved. Nothing was stored.';

interface Checked {
  dav: MailboxDav;
  /** Only when it has a password of its own. Kept in memory until the choice is saved. */
  password?: string;
  /** The mail account and servers at the time of the check: a mailbox pointed elsewhere since is not the one that was checked. */
  mail: string;
  calendars: Map<string, DavCollection>;
  addressBooks: Map<string, DavCollection>;
  at: number;
}

const failed = (message: string): DavCheckResult => ({ ok: false, message });

/** The provider whose mail servers this mailbox uses gives out the calendar and contacts addresses too: the password is already theirs. */
function sameProvider(mailbox: MailboxConfig, origin: string): boolean {
  const host = mailbox.imap?.host.toLowerCase();
  return DAV_PRESETS.some((preset) => [preset.calendarUrl, preset.contactsUrl].some((url) => new URL(url).origin === origin) && MAIL_PRESETS.some((mail) => mail.id === preset.id && mail.imap.host === host));
}

const originOf = (url: string | undefined): string | undefined => (url === undefined ? undefined : davUrl(url)?.origin);

/** Which of the two is new to the bots: there was none before, or it was at another server or in another account. */
function newToBots(before: MailboxConfig, dav: MailboxDav): { calendar: boolean; contacts: boolean } {
  const user = (of: MailboxDav | undefined): string | undefined => of?.username ?? before.imap?.username;
  const otherAccount = user(before.dav) !== user(dav);
  return {
    calendar: davCalendars(before).length === 0 || otherAccount || originOf(before.dav?.calendarUrl) !== originOf(dav.calendarUrl),
    contacts: davAddressBooks(before).length === 0 || otherAccount || originOf(before.dav?.contactsUrl) !== originOf(dav.contactsUrl),
  };
}

/** Only what the rule about addresses allows and what can be kept is offered; the name is the server's, cut to size. */
function usable(part: DavCheckPart | undefined, address: string | undefined, chosenBefore: readonly DavCollection[] | undefined): { part: DavCheckPart; found: Map<string, DavCollection> } | null {
  if (part === undefined || address === undefined) return null;
  const found = new Map<string, DavCollection>();
  for (const entry of part.found) {
    const parsed = DavCollection.safeParse({ href: entry.href, name: entry.name, ...(entry.readOnly === true ? { readOnly: true } : {}) });
    const url = parsed.success ? davUrl(parsed.data.href) : null;
    if (parsed.success && url !== null && davMayGo(address, url)) found.set(parsed.data.href, parsed.data);
  }
  const before = new Set((chosenBefore ?? []).map((entry) => entry.href));
  const list: DavFound[] = [...found.values()].map((entry) => ({ ...entry, chosen: before.has(entry.href) }));
  return { part: { ok: part.ok && list.length > 0, message: part.message, found: list }, found };
}

export function createDavSetup(deps: DavSetupDeps): DavSetup {
  const checked = new Map<string, Checked>();
  /** Hosts the owner agreed to for a mail account, since the app started: asked once, not at every press of the button. */
  const agreed = new Set<string>();
  /** One at a time, whichever mailbox it is for: a page could otherwise cover the screen with questions. */
  let checking = false;

  const passwordMailbox = (mailboxId: string): MailboxConfig | string => {
    const mailbox = deps.settings().mail.mailboxes.find((entry) => entry.id === mailboxId);
    if (mailbox === undefined) return GONE;
    return mailbox.provider === 'imap' && mailbox.imap !== undefined ? mailbox : NOT_FOR_IT;
  };

  const note = (mailboxId: string, action: string, status: string, detail: string): Promise<unknown> =>
    deps.audit.append({ kind: 'mail', action, status, resource: `mailbox ${mailboxId}`, detail: detail.slice(0, 300) }).catch(() => undefined);

  const checkNow = async (request: MailCheckDavReq, ask: AskAboutHosts): Promise<DavCheckResult> => {
    const mailbox = passwordMailbox(request.mailboxId);
    if (typeof mailbox === 'string') return failed(mailbox);
    const mail = mailboxBinding(mailbox);
    const calendarUrl = davAddressFrom(request.calendarUrl ?? '') ?? undefined;
    const contactsUrl = davAddressFrom(request.contactsUrl ?? '') ?? undefined;
    if (mail === null || (calendarUrl === undefined && contactsUrl === undefined)) return failed('Enter an address for the calendar, for the contacts, or for both.');
    const username = request.username ?? mailbox.imap?.username ?? '';
    if (username.includes(':')) return failed('The user name cannot have a colon in it. Check it and try again.');

    const ownPassword = request.password !== undefined || (request.useMailboxPassword !== true && mailbox.dav?.ownPassword === true);
    const dav = MailboxDav.parse({
      ...(calendarUrl !== undefined ? { calendarUrl } : {}),
      ...(contactsUrl !== undefined ? { contactsUrl } : {}),
      ...(username !== mailbox.imap?.username ? { username } : {}),
      ownPassword,
    });
    const origins = [...new Set([calendarUrl, contactsUrl].filter((url) => url !== undefined).map((url) => new URL(url).origin))];
    let password: string | null;
    try {
      // What is saved already for exactly these addresses, this user name and this kind of password.
      password = request.password ?? (await deps.secrets.davPassword({ ...mailbox, dav }));
      if (password === null && ownPassword) {
        return failed('The saved password belongs to the addresses and the user name as they were. Type the password for calendar and contacts again.');
      }
      if (password === null) {
        password = await deps.secrets.mailPassword(mailbox);
        if (password === null) return failed('The password of this mailbox is not saved on this computer. Connect the mailbox again first, or enter a password for calendar and contacts.');
        const unknown = origins.filter((origin) => !sameProvider(mailbox, origin) && !agreed.has(`${mail}\n${origin}`));
        if (unknown.length > 0) {
          const hosts = unknown.map((origin) => new URL(origin).host);
          if (!(await ask({ address: mailbox.address, hosts }))) {
            await note(mailbox.id, 'dav-check', 'declined', hosts.join(', '));
            return failed('Nothing was sent. If that place should not get the password of the mailbox, enter a separate password for calendar and contacts.');
          }
          for (const origin of unknown) agreed.add(`${mail}\n${origin}`);
        }
      }
    } catch {
      return failed('The saved password could not be read from this computer\u2019s secure storage.');
    }

    const secret = password;
    const side = (url: string | undefined, what: string): { url: string; handle: string } | undefined => {
      const destination = url === undefined ? null : davCheckDestination(url, `${what} of mailbox ${mailbox.id} (being checked)`);
      return url === undefined || destination === null ? undefined : { url, handle: deps.mint(secret, destination) };
    };
    const calendar = side(calendarUrl, 'calendar');
    const contacts = side(contactsUrl, 'contacts');
    checked.delete(mailbox.id);
    let answer: DavCheckResult;
    try {
      answer = await deps.check({ username, ...(calendar !== undefined ? { calendar } : {}), ...(contacts !== undefined ? { contacts } : {}) });
    } catch {
      return failed('The check took too long or was cut off. Try again in a moment.');
    } finally {
      for (const part of [calendar, contacts]) if (part !== undefined) deps.revoke(part.handle);
    }

    const calendars = usable(answer.calendars, calendarUrl, mailbox.dav?.calendars);
    const addressBooks = usable(answer.contacts, contactsUrl, mailbox.dav?.addressBooks);
    const result: DavCheckResult = {
      ok: calendars?.part.ok === true || addressBooks?.part.ok === true,
      message: answer.message,
      ...(calendars !== null ? { calendars: calendars.part } : {}),
      ...(addressBooks !== null ? { contacts: addressBooks.part } : {}),
    };
    if (result.ok) {
      checked.set(mailbox.id, {
        dav,
        ...(ownPassword ? { password: secret } : {}),
        mail,
        calendars: calendars?.found ?? new Map(),
        addressBooks: addressBooks?.found ?? new Map(),
        at: deps.now().getTime(),
      });
    }
    await note(mailbox.id, 'dav-check', result.ok ? 'worked' : 'failed', `${origins.map((origin) => new URL(origin).host).join(', ')}; ${String(calendars?.found.size ?? 0)} calendars, ${String(addressBooks?.found.size ?? 0)} address books`);
    return result;
  };

  return {
    async check(request, ask) {
      if (checking) return failed(STILL_CHECKING);
      checking = true;
      try {
        return await checkNow(request, ask);
      } finally {
        checking = false;
      }
    },

    async save(request) {
      const mailbox = passwordMailbox(request.mailboxId);
      if (typeof mailbox === 'string') return { ok: false, message: mailbox };
      const last = checked.get(mailbox.id);
      if (last === undefined || deps.now().getTime() - last.at > CHECK_VALID_MS || last.mail !== mailboxBinding(mailbox)) {
        checked.delete(mailbox.id);
        return { ok: false, message: 'Press "Check" first, so that there is a list to choose from.' };
      }
      const calendars = [...new Set(request.calendars)].map((href) => last.calendars.get(href));
      const addressBooks = [...new Set(request.addressBooks)].map((href) => last.addressBooks.get(href));
      if ([...calendars, ...addressBooks].some((entry) => entry === undefined)) return { ok: false, message: 'Something was chosen that the check did not find. Press "Check" again.' };
      if (calendars.length + addressBooks.length === 0) return { ok: false, message: 'Choose at least one calendar or address book, or press "Remove" to leave them out.' };
      const into = calendars.find((entry) => entry?.href === request.newEntriesIn);
      if (request.newEntriesIn !== undefined && (into === undefined || into.readOnly === true)) return { ok: false, message: 'New entries can only go into a calendar that is chosen and that can be changed.' };
      if (!(await deps.vaultAvailable())) return { ok: false, message: VAULT_OFF };
      const dav = MailboxDav.parse({ ...last.dav, calendars, addressBooks, ...(into !== undefined ? { newEntriesIn: into.href } : {}) });
      try {
        // The password first, then settings, as for the mailbox itself. It is bound to the addresses it was checked at.
        await deps.secrets.storeDav({ ...mailbox, dav }, last.password !== undefined ? { kind: 'password', password: last.password } : { kind: 'mailbox' });
      } catch {
        return { ok: false, message: VAULT_OFF };
      }
      let tookAway = false;
      await deps.updateSettings((current) => ({
        ...current,
        mail: {
          ...current.mail,
          mailboxes: current.mail.mailboxes.map((entry) => {
            if (entry.id !== mailbox.id) return entry;
            const fresh = newToBots(entry, dav);
            const grants = entry.grants.map((grant) => ({ ...grant, ...(fresh.calendar ? { calendar: 'none' as const } : {}), ...(fresh.contacts ? { contacts: 'none' as const } : {}) }));
            tookAway = entry.dav !== undefined && grants.some((grant, i) => grant.calendar !== entry.grants[i]?.calendar || grant.contacts !== entry.grants[i]?.contacts);
            return { ...entry, dav, features: { ...entry.features, calendar: calendars.length > 0 }, grants };
          }),
        },
      }));
      checked.delete(mailbox.id);
      return { ok: true, ...(tookAway ? { message: STARTS_ANEW } : {}) };
    },

    async remove(mailboxId) {
      checked.delete(mailboxId);
      await deps.secrets.removeDav(mailboxId);
      await deps.updateSettings((current) => ({
        ...current,
        mail: {
          ...current.mail,
          mailboxes: current.mail.mailboxes.map((entry) => {
            if (entry.id !== mailboxId || entry.provider !== 'imap') return entry;
            const { dav: _gone, ...rest } = entry;
            // Who was allowed what goes with it: set up again, perhaps somewhere else, it starts with nobody.
            return { ...rest, features: { ...rest.features, calendar: false }, grants: rest.grants.map((grant) => ({ ...grant, calendar: 'none' as const, contacts: 'none' as const })) };
          }),
        },
      }));
    },
  };
}
