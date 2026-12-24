import { readFileSync } from 'node:fs';
import { createBrokerFetch } from '../../../src/agent-host/broker/brokerFetch';
import type { DavConnectDeps } from '../../../src/agent-host/dav/connect';
import { setSsrfTestHosts } from '../../../src/agent-host/web/ssrf';
import type { MailboxDav } from '../../../src/shared/dav';
import type { MailUse } from '../../../src/shared/mail';
import { accessCovers, grantFor } from '../../../src/shared/mailAccess';
import { Settings } from '../../../src/shared/settings';
import { startMockDav } from '../../fixtures/mockDav';
import type { MockDav, MockDavHabits } from '../../fixtures/mockDav';
import { makeTestCertificate } from '../../fixtures/mockWeb';
import type { TestCertificate } from '../../fixtures/mockWeb';
import { linkOver, makeBroker } from '../broker/helpers';
import type { World } from '../broker/helpers';

/**
 * The calendar and contacts code of the agent host, a real credential
 * broker, and a stand-in server over https: the way a request really goes,
 * without the processes around it.
 */

export const OWN = 'https://dav.shop.example/';
export const CALENDAR = `${OWN}dav/77/family/`;
export const WORK = `${OWN}dav/77/work/`;
export const HOLIDAYS = `${OWN}dav/77/holidays/`;
export const BOOK = `${OWN}dav/77/people/`;
export const SECOND_BOOK = `${OWN}dav/77/club/`;
export const PASSWORD = 'canary-dav-password-3f1c';
/** Every name the stand-in answers to. Its certificate is good for all of them, so only the app's own rule tells them apart. */
const NAMES = ['dav.shop.example', 'elsewhere.example', 'caldav.icloud.com', 'contacts.icloud.com', 'p07-caldav.icloud.com', 'caldav.fastmail.com', 'p07-caldav.fastmail.com'];

export interface DavRig extends World {
  server: MockDav;
  settings: Settings;
  deps: DavConnectDeps;
  /** What the agent host asked the main process for, handles and all. */
  asked: ReturnType<typeof linkOver>['asked'];
  uses: { botId: string | undefined; use: MailUse }[];
  /** Hosts that were really sent something. */
  reached(): string[];
  /** Makes a stand-in for the password the way main does. Null when it would not. */
  handle(use: MailUse): string | null;
  close(): Promise<void>;
}

let certificate: TestCertificate | null | undefined;

export function certificateFor(): TestCertificate {
  certificate ??= makeTestCertificate(NAMES);
  if (certificate === null) throw new Error('openssl is needed for these tests');
  return certificate;
}

export function removeCertificate(): void {
  certificate?.remove();
  certificate = undefined;
}

export const DEFAULT_DAV: Partial<MailboxDav> = {
  calendarUrl: OWN,
  contactsUrl: OWN,
  calendars: [{ href: CALENDAR, name: 'Family' }],
  newEntriesIn: CALENDAR,
  addressBooks: [{ href: BOOK, name: 'People' }],
};

export async function startDavRig(options: { dav?: Partial<MailboxDav>; habits?: Partial<MockDavHabits>; grants?: Record<string, unknown>[] } = {}): Promise<DavRig> {
  const { caFile, key, cert } = certificateFor();
  const server = await startMockDav({ password: PASSWORD, tls: { key, cert }, ...options.habits });
  const hosts = server.hosts(...NAMES);
  setSsrfTestHosts(hosts);
  const made = makeBroker({ hostOverrides: { ssrfTestHosts: hosts }, testCa: readFileSync(caFile, 'utf8') });
  const link = linkOver(made.broker);
  const settings = Settings.parse({
    bots: [
      { id: 'planner', name: 'Planner' },
      { id: 'looker', name: 'Looker' },
      { id: 'stranger', name: 'Stranger' },
    ],
    mail: {
      mailboxes: [
        {
          id: 'post',
          label: 'Post',
          provider: 'imap',
          address: 'owner@shop.example',
          imap: { host: 'imap.shop.example', port: 993, security: 'tls', smtpHost: 'smtp.shop.example', smtpPort: 465, smtpSecurity: 'tls', username: 'owner@shop.example' },
          features: { calendar: true },
          dav: { ...DEFAULT_DAV, ...options.dav },
          grants: options.grants ?? [
            { botId: 'planner', calendar: 'write', contacts: 'read' },
            { botId: 'looker', calendar: 'read' },
          ],
        },
      ],
    },
  });
  server.add('/dav/77/family/', { kind: 'calendar', name: 'Family' });
  server.add('/dav/77/work/', { kind: 'calendar', name: 'Work' });
  server.add('/dav/77/holidays/', { kind: 'calendar', name: 'Holidays', readOnly: true });
  server.add('/dav/77/todo/', { kind: 'tasks', name: 'To do' });
  server.add('/dav/77/inbox/', { kind: 'folder', name: 'Inbox' });
  server.add('/dav/77/people/', { kind: 'addressbook', name: 'People' });
  server.add('/dav/77/club/', { kind: 'addressbook', name: 'Club' });
  const uses: DavRig['uses'] = [];
  const handle = (use: MailUse): string | null => {
    const username = settings.mail.mailboxes[0]?.dav?.username ?? 'owner@shop.example';
    return made.broker.wrap({ type: 'secret.resolve', requestId: 'q', scope: 'mailbox', mailboxId: 'post', use, via: 'broker' }, JSON.stringify({ kind: 'password', username, password: PASSWORD }), settings);
  };
  const deps: DavConnectDeps = {
    brokerFetch: createBrokerFetch(link),
    resolveCredential(mailboxId, botId, use) {
      uses.push({ botId, use });
      if (botId === undefined || use === 'sync' || !accessCovers(grantFor(settings, botId, mailboxId), use)) return Promise.resolve({ ok: false, reason: 'not-granted' });
      const wrapped = handle(use);
      return Promise.resolve(wrapped === null ? { ok: false, reason: 'needs-sign-in' } : { ok: true, value: JSON.parse(wrapped) as { kind: 'password'; username: string; password: string } });
    },
  };
  return {
    ...made,
    server,
    settings,
    deps,
    asked: link.asked,
    uses,
    reached: () => [...new Set(server.requests.map((request) => request.host))],
    handle,
    async close() {
      setSsrfTestHosts({});
      await server.close();
    },
  };
}

export const never = (): AbortSignal => new AbortController().signal;
