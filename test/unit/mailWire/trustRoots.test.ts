/**
 * Trusting the certificate authorities of this computer's own store, as
 * well as the ones that ship with the app.
 *
 * Proven here: against a real TLS server (the mock mail servers) whose
 * certificate is signed by a made-up authority, the connection is refused
 * with the shipped authorities alone and accepted once that authority is
 * given as "the system's"; and the connection then says that a system
 * authority was what made it trusted. NOT proven: that Windows hands over
 * its store. Both sources of the list are stand-ins here.
 */
import { readFileSync } from 'node:fs';
import tls from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createImapSmtpConnector } from '../../../src/agent-host/mail/connectors/imapSmtp';
import { MailTransport } from '../../../src/agent-host/mail/net/transport';
import { SmtpClient } from '../../../src/agent-host/mail/smtp/client';
import { MailConnectorError, saysPasswordSignInOff } from '../../../src/agent-host/mail/types';
import { clearSystemRoots, loadSystemRootsFromNode, MAX_SYSTEM_ROOTS, setSystemRoots, systemRootsInfo, trustedAuthorities } from '../../../src/agent-host/net/trustRoots';
import { forgetWindowsRoots, parseRootsOutput, powerShellPath, readWindowsRoots, ROOTS_MAX_OUTPUT_BYTES, ROOTS_SCRIPT, ROOTS_TIMEOUT_MS, windowsRootsOnce } from '../../../src/main/trust/systemRoots';
import { isMicrosoftMailHost } from '../../../src/shared/mail';
import { startMockMail } from '../../fixtures/mockImapSmtp';
import type { MockMail, MockMailOptions } from '../../fixtures/mockImapSmtp';
import type { TestCertificate } from '../../fixtures/mockWeb';
import { depsFor, failure, IMAP_HOST, kindOf, mailboxFor, never, SMTP_HOST, testCertificate, USER } from './helpers';

const WRONG = { kind: 'password' as const, username: USER, password: 'wrong' };

let cert: TestCertificate;
let authority: string;
let mock: MockMail | undefined;

beforeAll(() => {
  cert = testCertificate();
  authority = readFileSync(cert.caFile, 'utf8');
});
afterAll(() => cert.remove());
afterEach(async () => {
  clearSystemRoots();
  forgetWindowsRoots();
  await mock?.close();
  mock = undefined;
});

async function start(options: Partial<MockMailOptions> = {}): Promise<MockMail> {
  mock = await startMockMail({ certificate: cert, ...options });
  return mock;
}

const hosts = (m: MockMail): Record<string, string> => ({ [IMAP_HOST]: `127.0.0.1:${m.imapPort}`, [SMTP_HOST]: `127.0.0.1:${m.smtpPort}` });
const der = (pem: string): string => pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');

describe('the list of system authorities', () => {
  it('keeps what is an authority and not already shipped, and drops everything else', () => {
    const shipped = tls.rootCertificates[0] ?? '';
    const kept = setSystemRoots([authority, authority, shipped, 'not a certificate', cert.cert, der(authority)], 'node');
    // The made-up authority once (PEM and base64 are the same certificate); not the shipped one, not the rubbish,
    // and not the server's own certificate, which may sign nothing.
    expect(kept).toBe(1);
    expect(systemRootsInfo()).toEqual({ source: 'node', count: 1 });
    const list = trustedAuthorities() ?? [];
    expect(list.length).toBe(tls.rootCertificates.length + 1);
    expect(list.at(-1)).toContain('BEGIN CERTIFICATE');
    // A test build's extra authority is added after them.
    expect((trustedAuthorities(['extra']) ?? []).at(-1)).toBe('extra');
  });

  it('adds nothing to a connection when there is nothing to add, so the shipped list is used unchanged', () => {
    expect(trustedAuthorities()).toBeUndefined();
    expect(systemRootsInfo()).toEqual({ source: 'none', count: 0 });
  });

  it('drops an authority that has expired, and never takes more than a certificate store holds', () => {
    expect(setSystemRoots([authority], 'node', new Date('2099-01-01T00:00:00Z'))).toBe(0);
    expect(setSystemRoots(Array.from({ length: MAX_SYSTEM_ROOTS + 50 }, () => authority), 'powershell')).toBe(1);
  });

  it('reads the store through Node on Windows only, and says when Node has nothing so that main is asked instead', () => {
    // Not Windows: nothing is read and nothing is asked for.
    let asked = 0;
    const reader = (): string[] => {
      asked += 1;
      return [authority];
    };
    expect(loadSystemRootsFromNode('linux', reader)).toBe(0);
    expect(loadSystemRootsFromNode('darwin', reader)).toBe(0);
    expect(asked).toBe(0);
    expect(systemRootsInfo().count).toBe(0);
    // Windows, and Node has the store.
    expect(loadSystemRootsFromNode('win32', reader)).toBe(1);
    expect(systemRootsInfo()).toEqual({ source: 'node', count: 1 });
    clearSystemRoots();
    // Windows, and Node cannot say: an older Node, a failure, an empty answer.
    expect(loadSystemRootsFromNode('win32', null)).toBeNull();
    expect(
      loadSystemRootsFromNode('win32', () => {
        throw new Error('not supported');
      }),
    ).toBeNull();
    expect(loadSystemRootsFromNode('win32', () => [])).toBeNull();
    expect(systemRootsInfo().count).toBe(0);
  });

  it('the Node inside this project can be asked for the system store', () => {
    // The check the header of trustRoots.ts refers to. Electron's own Node (24.23 in Electron 45.6) was asked the
    // same question by hand; this pins it for the Node the tests run on.
    expect(typeof (tls as { getCACertificates?: unknown }).getCACertificates).toBe('function');
  });
});

describe('a mail server whose certificate is signed by an authority in this computer\'s store', () => {
  it('is refused with the shipped authorities alone, and trusted once the store\'s authority is known', async () => {
    const m = await start();
    const target = { host: IMAP_HOST, port: m.imapPort, security: 'tls' as const };
    const options = { testHosts: hosts(m) };
    const refused = await failure(MailTransport.connect(target, options, never));
    expect(kindOf(refused)).toBe('tls');
    expect((refused as MailConnectorError).certificate?.issuer).toContain('waivebot test authority');

    setSystemRoots([authority], 'node');
    const transport = await MailTransport.connect(target, options, never);
    expect(transport.secure).toBe(true);
    // The connection says why it was trusted, by the authority's own name.
    expect(transport.trust).toEqual({ by: 'system', authority: 'waivebot test authority' });
    transport.destroy();
  });

  it('still refuses a certificate for another name, and one signed by an authority nobody trusts', async () => {
    const otherName = testCertificate(['elsewhere.example.test']);
    const stranger = testCertificate();
    try {
      setSystemRoots([authority], 'powershell');
      const wrongName = await startMockMail({ certificate: otherName });
      // otherName is signed by its own made-up authority; give that one too, so only the name is wrong.
      setSystemRoots([authority, readFileSync(otherName.caFile, 'utf8')], 'powershell');
      expect(kindOf(await failure(MailTransport.connect({ host: IMAP_HOST, port: wrongName.imapPort, security: 'tls' }, { testHosts: hosts(wrongName) }, never)))).toBe('tls');
      await wrongName.close();
      setSystemRoots([authority], 'powershell');
      const unknown = await startMockMail({ certificate: stranger });
      expect(kindOf(await failure(MailTransport.connect({ host: IMAP_HOST, port: unknown.imapPort, security: 'tls' }, { testHosts: hosts(unknown) }, never)))).toBe('tls');
      await unknown.close();
    } finally {
      otherName.remove();
      stranger.remove();
    }
  });

  it('says nothing about trust for an ordinary authority, and names a pinned certificate as pinned', async () => {
    const m = await start();
    // The test build's own extra authority: trusted, and not worth a note.
    const plain = await MailTransport.connect({ host: IMAP_HOST, port: m.imapPort, security: 'tls' }, { testHosts: hosts(m), testCaFile: cert.caFile }, never);
    expect(plain.trust).toBeUndefined();
    plain.destroy();
    // No authority at all, but the owner pinned exactly this certificate.
    const refused = (await failure(MailTransport.connect({ host: IMAP_HOST, port: m.imapPort, security: 'tls' }, { testHosts: hosts(m) }, never))) as MailConnectorError;
    const pin = refused.certificate?.sha256 ?? '';
    const pinned = await MailTransport.connect({ host: IMAP_HOST, port: m.imapPort, security: 'tls', pinnedCertSha256: pin }, { testHosts: hosts(m) }, never);
    expect(pinned.trust).toEqual({ by: 'pinned' });
    pinned.destroy();
  });

  it('the connection check reports it for both servers, after STARTTLS as well', async () => {
    const m = await start({ imapMode: 'starttls', smtpMode: 'starttls' });
    setSystemRoots([authority], 'node');
    const deps = depsFor(m, cert.caFile);
    // Without the test build's own authority: only the "system" one can make this pass.
    const { testCaFile: _unused, ...withoutTestAuthority } = deps;
    const connector = createImapSmtpConnector(mailboxFor({ port: m.imapPort, smtpPort: m.smtpPort, security: 'starttls', smtpSecurity: 'starttls' }), withoutTestAuthority);
    const checked = await connector.check(never);
    expect(checked).toEqual({
      address: USER,
      trust: { incoming: { by: 'system', authority: 'waivebot test authority' }, outgoing: { by: 'system', authority: 'waivebot test authority' } },
    });
    await connector.close();
    // With the ordinary (test) authority there is nothing to report.
    clearSystemRoots();
    const ordinary = createImapSmtpConnector(mailboxFor({ port: m.imapPort, smtpPort: m.smtpPort, security: 'starttls', smtpSecurity: 'starttls' }), deps);
    expect(await ordinary.check(never)).toEqual({ address: USER });
    await ordinary.close();
  });
});

describe('asking Windows for its certificate store (the second way)', () => {
  const win = { SystemRoot: 'C:\\Windows' };

  it('runs one fixed PowerShell command by its full path, bounded in time and output, and parses what comes back', async () => {
    const calls: { file: string; args: readonly string[]; options: unknown }[] = [];
    const roots = await readWindowsRoots({
      platform: 'win32',
      env: win,
      run: (file, args, options) => {
        calls.push({ file, args, options });
        return Promise.resolve(`${der(authority)}\r\n\r\nnot base64 !!\r\nAAAA\r\n${der(authority)}\r\n`);
      },
    });
    // The authority once: the blank line, the rubbish, the base64 that is no certificate and the repeat are dropped.
    expect(roots).toEqual([der(authority)]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.file.replace(/\//g, '\\')).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(calls[0]?.args).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ROOTS_SCRIPT]);
    expect(calls[0]?.options).toEqual({ timeout: ROOTS_TIMEOUT_MS, maxBuffer: ROOTS_MAX_OUTPUT_BYTES, windowsHide: true });
    expect(ROOTS_TIMEOUT_MS).toBeLessThanOrEqual(15_000);
    // The command is fixed text about the two root stores and nothing else.
    expect(ROOTS_SCRIPT).toContain("'Cert:\\LocalMachine\\Root','Cert:\\CurrentUser\\Root'");
    expect(ROOTS_SCRIPT).not.toMatch(/Invoke-|iex|http|\$env:|Import-|Add-Type|Set-|Remove-/i);
    // What the host does with the answer: the same list it would have got from Node.
    expect(setSystemRoots(roots, 'powershell')).toBe(1);
    expect(systemRootsInfo()).toEqual({ source: 'powershell', count: 1 });
  });

  it('is never run on another system, without a Windows folder, or twice in one run', async () => {
    let runs = 0;
    const run = (): Promise<string> => {
      runs += 1;
      return Promise.resolve(der(authority));
    };
    expect(await readWindowsRoots({ platform: 'linux', env: win, run })).toEqual([]);
    expect(await readWindowsRoots({ platform: 'darwin', env: win, run })).toEqual([]);
    expect(await readWindowsRoots({ platform: 'win32', env: {}, run })).toEqual([]);
    expect(await readWindowsRoots({ platform: 'win32', env: { SystemRoot: 'relative\\path' }, run })).toEqual([]);
    expect(runs).toBe(0);
    expect(powerShellPath({})).toBeNull();
    expect(powerShellPath({ windir: 'D:\\WINNT' })?.replace(/\//g, '\\')).toBe('D:\\WINNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');

    expect(await windowsRootsOnce({ platform: 'win32', env: win, run })).toEqual([der(authority)]);
    expect(await windowsRootsOnce({ platform: 'win32', env: win, run })).toEqual([der(authority)]);
    expect(runs).toBe(1);
  });

  it('a PowerShell that fails, times out or is missing leaves the app with the authorities it ships with', async () => {
    expect(await readWindowsRoots({ platform: 'win32', env: win, run: () => Promise.reject(new Error('ETIMEDOUT')) })).toEqual([]);
    expect(await readWindowsRoots({ platform: 'win32', env: win, run: () => Promise.resolve('') })).toEqual([]);
    expect(parseRootsOutput(`${'A'.repeat(70_000)}\n`)).toEqual([]);
  });
});

describe('a password that Microsoft no longer accepts', () => {
  it('recognises the replies that say passwords are switched off, and not an ordinary wrong password', () => {
    for (const reply of [
      '535 5.7.139 Authentication unsuccessful, basic authentication is disabled. [AM0PR0102.eurprd01.prod.exchangelabs.example]',
      '535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled for the Tenant.',
      'NO AUTHENTICATE failed. BasicAuthBlocked',
      'NO LOGIN failed: basic auth is not allowed for this mailbox',
    ]) {
      expect(saysPasswordSignInOff(reply), reply).toBe(true);
    }
    for (const reply of ['535 5.7.8 Sign-in failed', 'NO [AUTHENTICATIONFAILED] Invalid credentials', '535 5.7.3 Authentication unsuccessful', 'NO LOGIN failed.', '']) {
      expect(saysPasswordSignInOff(reply), reply).toBe(false);
    }
  });

  it('knows Microsoft\'s mail servers by name and nobody else\'s', () => {
    for (const host of ['outlook.office365.com', 'smtp.office365.com', 'OUTLOOK.OFFICE365.COM.', 'imap-mail.outlook.com', 'smtp-mail.outlook.com']) expect(isMicrosoftMailHost(host), host).toBe(true);
    for (const host of ['imap.gmail.com', 'outlook.example.test', 'office365.com.example.test', 'notoutlook.com', '']) expect(isMicrosoftMailHost(host), host).toBe(false);
  });

  it('carries the fact, and none of the server\'s words, when sending is refused that way', async () => {
    const m = await start({ smtp: { authFailure: '535 5.7.139 Authentication unsuccessful, basic authentication is disabled. [SECRET-SERVER-NAME]' } });
    const target = { host: SMTP_HOST, port: m.smtpPort, security: 'tls' as const };
    const err = (await failure(SmtpClient.open(target, WRONG, USER, { testHosts: hosts(m), testCaFile: cert.caFile }, never))) as MailConnectorError;
    expect(err).toBeInstanceOf(MailConnectorError);
    expect(err.kind).toBe('auth');
    expect(err.passwordSignInOff).toBe(true);
    expect(err.message).not.toContain('SECRET-SERVER-NAME');
    expect(err.message).not.toContain('5.7.139');
  });

  it('carries the fact when reading is refused that way, and not for an ordinary refusal', async () => {
    const off = await start({ imap: { authFailure: 'AUTHENTICATE failed. BasicAuthBlocked [SECRET-SERVER-NAME]' } });
    const refused = createImapSmtpConnector(mailboxFor({ port: off.imapPort, smtpPort: off.smtpPort }), depsFor(off, cert.caFile, WRONG));
    const err = (await failure(refused.check(never))) as MailConnectorError;
    expect(err.kind).toBe('auth');
    expect(err.passwordSignInOff).toBe(true);
    expect(err.message).not.toContain('SECRET-SERVER-NAME');
    await refused.close();
    await off.close();
    const ordinary = await start();
    const wrong = createImapSmtpConnector(mailboxFor({ port: ordinary.imapPort, smtpPort: ordinary.smtpPort }), depsFor(ordinary, cert.caFile, WRONG));
    const plain = (await failure(wrong.check(never))) as MailConnectorError;
    expect(plain.kind).toBe('auth');
    expect(plain.passwordSignInOff).toBeUndefined();
    await wrong.close();
  });
});
