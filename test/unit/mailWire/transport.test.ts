/**
 * E3: a mailbox password never crosses an open wire, and a server that
 * cannot prove who it is gets nothing. Every rule is tried against the mock
 * servers in test/fixtures/mockImapSmtp.ts, which record each byte they
 * receive unencrypted and each sign-in attempt.
 */
import { X509Certificate } from 'node:crypto';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createImapSmtpConnector, createTunedImapSmtpConnector } from '../../../src/agent-host/mail/connectors/imapSmtp';
import { ImapClient } from '../../../src/agent-host/mail/imap/client';
import { MailTransport } from '../../../src/agent-host/mail/net/transport';
import { SmtpClient } from '../../../src/agent-host/mail/smtp/client';
import { MailConnectorError } from '../../../src/agent-host/mail/types';
import { startMockMail } from '../../fixtures/mockImapSmtp';
import type { MockMail, MockMailOptions, MockTlsMode } from '../../fixtures/mockImapSmtp';
import type { TestCertificate } from '../../fixtures/mockWeb';
import { depsFor, failure, IMAP_HOST, kindOf, mailboxFor, never, PASSWORD, plainMessage, SMTP_HOST, testCertificate, USER } from './helpers';
import { WAIT } from '../../fixtures/waits';

let cert: TestCertificate;
/** Signed by a different made-up authority than the one the client is told to trust. */
let stranger: TestCertificate;
/** Signed by the trusted authority, but for another name. */
let otherName: TestCertificate;
let mock: MockMail | undefined;

beforeAll(() => {
  cert = testCertificate();
  stranger = testCertificate();
  otherName = testCertificate(['elsewhere.example.test']);
});
afterAll(() => {
  cert.remove();
  stranger.remove();
  otherName.remove();
});
afterEach(async () => {
  await mock?.close();
  mock = undefined;
});

async function start(options: Partial<MockMailOptions> = {}): Promise<MockMail> {
  mock = await startMockMail({ certificate: cert, ...options });
  return mock;
}

const SECRET = 'app-password';
/** Every form the password could take on the wire. */
function leaked(bytes: Buffer): boolean {
  const text = bytes.toString('latin1');
  return (
    text.includes(SECRET) ||
    text.includes(Buffer.from(SECRET).toString('base64')) ||
    text.includes(Buffer.from(`\0${USER}\0${SECRET}`).toString('base64')) ||
    /\b(LOGIN|AUTHENTICATE|AUTH) /i.test(text.replace(/AUTH[= ][A-Z0-9 ]+\r\n/g, ''))
  );
}

function expectNothingSecretSeen(m: MockMail): void {
  expect(m.credentials).toEqual([]);
  expect(leaked(m.plaintext.imap)).toBe(false);
  expect(leaked(m.plaintext.smtp)).toBe(false);
}

const net200 = { net: { connectTimeoutMs: 1500, greetingTimeoutMs: 300, commandTimeoutMs: 300 } };

describe('E3: an encrypted connection, checked, before anything secret', () => {
  it('E3: with TLS from the first byte, both servers are signed in to and no byte travels unencrypted', async () => {
    const m = await start();
    const connector = createImapSmtpConnector(mailboxFor(), depsFor(m, cert.caFile));
    await expect(connector.check(never)).resolves.toEqual({ address: USER });
    expect(m.credentials.map((c) => [c.protocol, c.secure, c.ok])).toEqual([
      ['imap', true, true],
      ['smtp', true, true],
    ]);
    expect(m.plaintext.imap.length + m.plaintext.smtp.length).toBe(0);
    await connector.close();
  });

  it('E3: with STARTTLS, only the question and the upgrade are said in the open, and the password goes after the upgrade', async () => {
    const m = await start({ imapMode: 'starttls', smtpMode: 'starttls' });
    const connector = createImapSmtpConnector(mailboxFor({ security: 'starttls', smtpSecurity: 'starttls' }), depsFor(m, cert.caFile));
    await connector.check(never);
    expect(m.credentials.every((c) => c.secure && c.ok)).toBe(true);
    expect(m.credentials).toHaveLength(2);
    expect(leaked(m.plaintext.imap)).toBe(false);
    expect(leaked(m.plaintext.smtp)).toBe(false);
    const open = m.commands.filter((c) => !c.secure).map((c) => `${c.protocol} ${c.line.replace(/^W\d+ /, '')}`);
    expect(open).toEqual(['imap CAPABILITY', 'imap STARTTLS', 'smtp EHLO [127.0.0.1]', 'smtp STARTTLS']);
    await connector.close();
  });

  it.each<[string, 'tls' | 'starttls']>([
    ['asked for STARTTLS', 'starttls'],
    ['asked for TLS from the first byte', 'tls'],
  ])('E3: a plaintext-only server is refused before any credential byte is written (%s)', async (_label, security) => {
    const m = await start({ imapMode: 'plaintext', smtpMode: 'plaintext' });
    const mailbox = mailboxFor({ security, smtpSecurity: security });
    const imapErr = await failure(ImapClient.open({ host: IMAP_HOST, port: 993, security }, PASSWORD, USER, depsFor(m, cert.caFile), never));
    expect(kindOf(imapErr)).toBe('plaintext-refused');
    const smtpErr = await failure(SmtpClient.open({ host: SMTP_HOST, port: 465, security }, PASSWORD, USER, depsFor(m, cert.caFile), never));
    expect(kindOf(smtpErr)).toBe('plaintext-refused');
    const viaConnector = await failure(createImapSmtpConnector(mailbox, depsFor(m, cert.caFile)).check(never));
    expect(kindOf(viaConnector)).toBe('plaintext-refused');
    expectNothingSecretSeen(m);
  });

  it.each<[string, MockTlsMode]>([
    ['does not offer STARTTLS (stripped on the way)', 'starttls-stripped'],
    ['answers STARTTLS with an error', 'starttls-refused'],
  ])('E3: a server that %s is refused and never receives credentials', async (_label, mode) => {
    const m = await start({ imapMode: mode, smtpMode: mode });
    const imapErr = await failure(ImapClient.open({ host: IMAP_HOST, port: 143, security: 'starttls' }, PASSWORD, USER, depsFor(m, cert.caFile), never));
    expect(kindOf(imapErr)).toBe('plaintext-refused');
    const smtpErr = await failure(SmtpClient.open({ host: SMTP_HOST, port: 587, security: 'starttls' }, PASSWORD, USER, depsFor(m, cert.caFile), never));
    expect(kindOf(smtpErr)).toBe('plaintext-refused');
    expectNothingSecretSeen(m);
    // Refused means refused: there is no second attempt in the open.
    expect(m.commands.some((c) => /LOGIN|AUTH/i.test(c.line.replace(/^W\d+ /, '')))).toBe(false);
  });

  it('E3: bytes already buffered after the STARTTLS reply (response injection) end the connection without credentials', async () => {
    const m = await start({ imapMode: 'starttls-injected', smtpMode: 'starttls-injected' });
    const imapErr = await failure(ImapClient.open({ host: IMAP_HOST, port: 143, security: 'starttls' }, PASSWORD, USER, depsFor(m, cert.caFile), never));
    // 'protocol' when the injected bytes arrived with the reply; 'tls' if the network split them and they hit the handshake instead.
    expect(['protocol', 'tls']).toContain(kindOf(imapErr));
    const smtpErr = await failure(SmtpClient.open({ host: SMTP_HOST, port: 587, security: 'starttls' }, PASSWORD, USER, depsFor(m, cert.caFile), never));
    expect(['protocol', 'tls']).toContain(kindOf(smtpErr));
    expectNothingSecretSeen(m);
    expect(m.commands.filter((c) => c.secure)).toEqual([]);
  });

  it('E3: the transport itself refuses to upgrade with unread bytes waiting, and refuses to write a secret unencrypted', async () => {
    const server = net.createServer((socket) => {
      socket.on('error', () => undefined);
      socket.write('* OK ready\r\nINJECTED\r\n');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const seen: Buffer[] = [];
      let ended = 0;
      server.on('connection', (socket) => {
        socket.on('data', (chunk: Buffer) => seen.push(chunk));
        socket.on('close', () => (ended += 1));
      });
      const a = await MailTransport.connect({ host: '127.0.0.1', port, security: 'starttls' }, {}, never);
      expect((await a.readLine()).toString()).toBe('* OK ready');
      expect(kindOf(await failure(a.startTls()))).toBe('protocol');
      expect(a.closed).toBe(true);

      const b = await MailTransport.connect({ host: '127.0.0.1', port, security: 'starttls' }, {}, never);
      expect(b.secure).toBe(false);
      expect(kindOf(await failure(b.writeSecret('LOGIN shop app-password\r\n')))).toBe('plaintext-refused');
      expect(b.closed).toBe(true);
      // Not a length of time: the server has seen both connections end, and on a connection nothing arrives after its end.
      await vi.waitFor(() => expect(ended).toBe(2), WAIT);
      expect(Buffer.concat(seen).length).toBe(0);
    } finally {
      server.close();
    }
  });

  it('E3: what a server claimed before TLS is thrown away and asked again after it', async () => {
    // Before TLS the "server" (or someone on the path) claims AUTH=PLAIN for IMAP and PLAIN for SMTP; the real server has neither.
    const m = await start({
      imapMode: 'starttls',
      smtpMode: 'starttls',
      imap: { authPlain: false, plaintextExtraCapabilities: ['AUTH=PLAIN', 'LITERAL+'] },
      smtp: { auth: ['LOGIN'], plaintextAuth: ['PLAIN'] },
    });
    const connector = createImapSmtpConnector(mailboxFor({ security: 'starttls', smtpSecurity: 'starttls' }), depsFor(m, cert.caFile));
    await connector.check(never);
    expect(m.credentials.map((c) => [c.protocol, c.mechanism, c.secure, c.ok])).toEqual([
      ['imap', 'LOGIN', true, true],
      ['smtp', 'LOGIN', true, true],
    ]);
    const imap = m.commands.filter((c) => c.protocol === 'imap').map((c) => `${c.secure ? 'tls' : 'open'} ${c.line.replace(/^W\d+ /, '').split(' ')[0] ?? ''}`);
    expect(imap.slice(0, 4)).toEqual(['open CAPABILITY', 'open STARTTLS', 'tls CAPABILITY', 'tls LOGIN']);
    const smtp = m.commands.filter((c) => c.protocol === 'smtp').map((c) => `${c.secure ? 'tls' : 'open'} ${c.line.split(' ')[0] ?? ''}`);
    expect(smtp.slice(0, 4)).toEqual(['open EHLO', 'open STARTTLS', 'tls EHLO', 'tls AUTH']);
    await connector.close();
  });
});

describe('E3: certificates', () => {
  const fingerprint = (pem: string): string => new X509Certificate(pem).fingerprint256.replace(/:/g, '').toLowerCase();

  it.each<['tls' | 'starttls']>([['tls'], ['starttls']])('E3: a certificate from an unknown authority gives a "tls" error carrying what was presented, and no credentials are sent (%s)', async (security) => {
    const m = await start({ certificate: stranger, imapMode: security, smtpMode: security });
    const connector = createImapSmtpConnector(mailboxFor({ security, smtpSecurity: security }), depsFor(m, cert.caFile));
    const err = await failure(connector.check(never));
    expect(kindOf(err)).toBe('tls');
    const presented = (err as MailConnectorError).certificate;
    const x509 = new X509Certificate(stranger.cert);
    expect(presented).toEqual({
      sha256: fingerprint(stranger.cert),
      subject: `CN=${IMAP_HOST}`,
      issuer: 'CN=waivebot test authority',
      validTo: new Date(x509.validTo).toISOString(),
    });
    expect(presented?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect((err as MailConnectorError).message).not.toContain(SECRET);
    expectNothingSecretSeen(m);
    expect(m.commands.filter((c) => c.secure)).toEqual([]);
  });

  it('E3: a certificate from the trusted authority but for another name is refused the same way', async () => {
    const m = await start({ certificate: otherName });
    const err = await failure(createImapSmtpConnector(mailboxFor(), depsFor(m, otherName.caFile)).check(never));
    expect(kindOf(err)).toBe('tls');
    expect((err as MailConnectorError).certificate?.subject).toBe('CN=elsewhere.example.test');
    expectNothingSecretSeen(m);
  });

  it('E3: the connection proceeds only when the pinned fingerprint equals the presented one exactly, per server', async () => {
    const m = await start({ certificate: stranger });
    const pin = fingerprint(stranger.cert);

    const both = createImapSmtpConnector(mailboxFor({ pinnedCertSha256: pin, smtpPinnedCertSha256: pin }), depsFor(m, cert.caFile));
    // The check also says that it was the owner's pinned certificate, not an authority, that made each server trusted.
    await expect(both.check(never)).resolves.toEqual({ address: USER, trust: { incoming: { by: 'pinned' }, outgoing: { by: 'pinned' } } });
    expect(m.credentials.map((c) => c.ok)).toEqual([true, true]);
    await both.close();

    // A pin for the incoming server says nothing about the outgoing one.
    m.credentials.length = 0;
    const imapOnly = await failure(createImapSmtpConnector(mailboxFor({ pinnedCertSha256: pin }), depsFor(m, cert.caFile)).check(never));
    expect(kindOf(imapOnly)).toBe('tls');
    expect(m.credentials.map((c) => c.protocol)).toEqual(['imap']);

    // One character off, or the fingerprint of some other certificate: refused.
    m.credentials.length = 0;
    const off = `${pin.slice(0, 63)}${pin.endsWith('0') ? '1' : '0'}`;
    for (const wrong of [off, fingerprint(cert.cert)]) {
      const err = await failure(createImapSmtpConnector(mailboxFor({ pinnedCertSha256: wrong, smtpPinnedCertSha256: wrong }), depsFor(m, cert.caFile)).check(never));
      expect(kindOf(err)).toBe('tls');
      expect((err as MailConnectorError).certificate?.sha256).toBe(pin);
    }
    expectNothingSecretSeen(m);
  });

  it('E3: a pin does not loosen anything for a certificate that passes the check anyway', async () => {
    const m = await start();
    const connector = createImapSmtpConnector(mailboxFor({ pinnedCertSha256: 'a'.repeat(64), smtpPinnedCertSha256: 'a'.repeat(64) }), depsFor(m, cert.caFile));
    await expect(connector.check(never)).resolves.toEqual({ address: USER });
    await connector.close();
  });

  it('E3: test hosts and the extra authority come only through the factory deps: without them the made-up name is not reached', async () => {
    const m = await start();
    const { testHosts: _hosts, testCaFile: _ca, ...bare } = depsFor(m, cert.caFile);
    const connector = createTunedImapSmtpConnector(mailboxFor(), bare, net200);
    const err = await failure(connector.check(never));
    expect(['unavailable', 'timeout']).toContain(kindOf(err));
    expect(m.connections.imap).toBe(0);

    // Reached, but without the extra authority the certificate does not pass.
    const { testCaFile: _ca2, ...noCa } = depsFor(m, cert.caFile);
    expect(kindOf(await failure(createImapSmtpConnector(mailboxFor(), noCa).check(never)))).toBe('tls');
    expectNothingSecretSeen(m);
  });
});

describe('E3: limits on waiting and on size; everything can be stopped', () => {
  it('E3: a server that never greets gives "timeout"', async () => {
    const m = await start();
    m.fault.imap = 'hang-greeting';
    const connector = createTunedImapSmtpConnector(mailboxFor(), depsFor(m, cert.caFile), net200);
    const started = Date.now();
    expect(kindOf(await failure(connector.check(never)))).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(3000);

    m.fault = { smtp: 'hang-greeting' };
    expect(kindOf(await failure(SmtpClient.open({ host: SMTP_HOST, port: 465, security: 'tls' }, PASSWORD, USER, { ...depsFor(m, cert.caFile), ...net200.net }, never)))).toBe('timeout');
  });

  it('E3: a server that stops answering a command gives "timeout", never an empty result', async () => {
    const m = await start();
    m.addMessage('INBOX', plainMessage(1));
    m.fault.imap = 'hang';
    const connector = createTunedImapSmtpConnector(mailboxFor(), depsFor(m, cert.caFile), net200);
    expect(kindOf(await failure(connector.sync(null, { sinceIso: '2026-01-01T00:00:00Z', max: 10 }, never)))).toBe('timeout');
    await connector.close();
  });

  it('E3: a port nobody listens on gives "unavailable"', async () => {
    const m = await start();
    const deps = { ...depsFor(m, cert.caFile), testHosts: { [IMAP_HOST]: '127.0.0.1:1', [SMTP_HOST]: '127.0.0.1:1' } };
    expect(kindOf(await failure(createImapSmtpConnector(mailboxFor(), deps).check(never)))).toBe('unavailable');
  });

  it('E3: stopping the operation drops the connection at once, at the greeting and in the middle of a command', async () => {
    const m = await start();
    m.fault.imap = 'hang-greeting';
    const connector = createImapSmtpConnector(mailboxFor(), depsFor(m, cert.caFile));
    const first = new AbortController();
    const pending = failure(connector.check(first.signal));
    setTimeout(() => first.abort(), 50);
    const err = await pending;
    expect(err).not.toBeInstanceOf(MailConnectorError);
    expect((err as Error).name).toBe('AbortError');

    m.fault = { imap: 'hang' };
    const second = new AbortController();
    const started = Date.now();
    const syncing = failure(connector.sync(null, { sinceIso: '2026-01-01T00:00:00Z', max: 10 }, second.signal));
    setTimeout(() => second.abort(), 80);
    expect(((await syncing) as Error).name).toBe('AbortError');
    expect(Date.now() - started).toBeLessThan(3000);

    const already = new AbortController();
    already.abort();
    expect(((await failure(connector.check(already.signal))) as Error).name).toBe('AbortError');
    await connector.close();
  });

  it('E3: a line or a counted block larger than the cap ends the connection with "protocol"', async () => {
    const m = await start();
    m.addMessage('INBOX', plainMessage(1, 'x'.repeat(5000)));
    const smallBlocks = createTunedImapSmtpConnector(mailboxFor(), depsFor(m, cert.caFile), { net: { maxLiteralBytes: 1000 } });
    const synced = await smallBlocks.sync(null, { sinceIso: '2026-01-01T00:00:00Z', max: 10 }, never);
    const ref = synced.added[0];
    expect(ref).toBeDefined();
    if (ref === undefined) return;
    expect(kindOf(await failure(smallBlocks.fetchRaw(ref, never)))).toBe('protocol');
    await smallBlocks.close();

    // The folder list alone is longer than 20 bytes a line.
    const shortLines = createTunedImapSmtpConnector(mailboxFor(), depsFor(m, cert.caFile), { net: { maxLineBytes: 20 } });
    expect(kindOf(await failure(shortLines.check(never)))).toBe('protocol');
    await shortLines.close();
  });
});
