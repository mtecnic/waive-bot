import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MailConnectorError } from '../../../src/agent-host/mail/types';
import type { MailConnectorDeps } from '../../../src/agent-host/mail/types';
import { mimeCodec } from '../../../src/agent-host/mail/mime/index';
import { MailboxConfig } from '../../../src/shared/mail';
import type { ImapSettings, MailboxCredential, MailUse } from '../../../src/shared/mail';
import type { MockMail } from '../../fixtures/mockImapSmtp';
import { makeTestCertificate } from '../../fixtures/mockWeb';
import type { TestCertificate } from '../../fixtures/mockWeb';

/** Made-up names; the mock servers answer for them on loopback. */
export const IMAP_HOST = 'imap.example.test';
export const SMTP_HOST = 'smtp.example.test';
export const USER = 'shop@example.test';
export const PASSWORD: MailboxCredential = { kind: 'password', username: USER, password: 'app-password' };

export function mailboxFor(imap: Partial<ImapSettings> = {}): MailboxConfig {
  return MailboxConfig.parse({
    id: 'shop',
    label: 'Shop',
    provider: 'imap',
    address: USER,
    imap: { host: IMAP_HOST, port: 993, security: 'tls', smtpHost: SMTP_HOST, smtpPort: 465, smtpSecurity: 'tls', username: USER, ...imap },
  });
}

export interface TestDeps extends MailConnectorDeps {
  /** Every use a credential was asked for, in order. */
  asked: MailUse[];
  logged: string[];
}

export function depsFor(mock: MockMail, caFile: string, credential: MailboxCredential | ((use: MailUse) => Promise<MailboxCredential>) = PASSWORD): TestDeps {
  const asked: MailUse[] = [];
  const logged: string[] = [];
  return {
    asked,
    logged,
    credentials: {
      get: (use) => {
        asked.push(use);
        return typeof credential === 'function' ? credential(use) : Promise.resolve(credential);
      },
    },
    mime: mimeCodec,
    testHosts: mock.hosts(IMAP_HOST, SMTP_HOST),
    testCaFile: caFile,
    now: () => new Date('2026-12-04T12:00:00Z'),
    log: (message, err) => void logged.push(`${message} ${String(err ?? '')}`),
  };
}

export function fixture(name: string): Buffer {
  return readFileSync(join(__dirname, '..', '..', 'fixtures', 'mail', 'mime', name));
}

export function plainMessage(n: number, extra = ''): string {
  return `From: Customer ${n} <customer${n}@example.test>\r\nTo: ${USER}\r\nSubject: Order ${n}\r\nMessage-ID: <order-${n}@example.test>\r\nDate: Fri, 4 Dec 2026 09:00:00 +0000\r\n\r\nPlease confirm order ${n}.\r\n${extra}`;
}

export async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    (value) => {
      throw new Error(`expected a rejection, got ${JSON.stringify(value)}`);
    },
    (err: unknown) => err,
  );
}

export const never = new AbortController().signal;

/** The made-up authority and server certificate every wire test uses. Fails loudly where openssl is missing: these tests must not pass by not running. */
export function testCertificate(names: string[] = [IMAP_HOST, SMTP_HOST]): TestCertificate {
  const made = makeTestCertificate(names);
  if (made === null) throw new Error('The mail wire tests need the openssl program to make a throwaway certificate.');
  return made;
}

export function kindOf(err: unknown): string {
  return err instanceof MailConnectorError ? err.kind : `not a MailConnectorError: ${String(err)}`;
}
