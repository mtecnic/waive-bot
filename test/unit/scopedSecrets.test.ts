/**
 * Mailbox and connector credentials as the main process keeps and releases
 * them. The sign-in (OAuth) service is a fake here: these tests pin who gets
 * a credential and for what, which holds whatever the sign-in flow becomes.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConnectorSecrets } from '../../src/main/connectorSecrets';
import { MailboxSecrets } from '../../src/main/mailboxSecrets';
import type { OAuthService } from '../../src/main/oauth/oauthService';
import { connectorBinding, mailboxBinding, oauthClientBinding } from '../../src/main/secretBinding';
import { Vault } from '../../src/main/vault';
import type { Cipher } from '../../src/main/vault';
import type { AuditInput } from '../../src/shared/audit';
import type { MailboxConfig } from '../../src/shared/mail';
import type { OAuthFlowConfig, OAuthTokenSet } from '../../src/shared/oauth';
import { Settings } from '../../src/shared/settings';

class FakeCipher implements Cipher {
  up = true;
  isAvailable(): Promise<boolean> {
    return Promise.resolve(this.up);
  }
  encrypt(plain: string): Promise<Buffer> {
    return Promise.resolve(Buffer.from([...plain].reverse().join(''), 'utf8'));
  }
  decrypt(data: Buffer): Promise<{ value: string; shouldReEncrypt: boolean }> {
    return Promise.resolve({ value: [...data.toString('utf8')].reverse().join(''), shouldReEncrypt: false });
  }
}

const IMAP = { host: 'imap.example.test', port: 993, security: 'tls', smtpHost: 'smtp.example.test', smtpPort: 465, smtpSecurity: 'tls', username: 'shop@example.test' };
const PASSWORD = 'imap-app-password-7731';
const REFRESH = 'refresh-token-55aa91';

function settings(over: Record<string, unknown> = {}): Settings {
  return Settings.parse({
    bots: [
      { id: 'reader', name: 'Reader', tools: ['mail_search', 'crm__list_customers'] },
      { id: 'clerk', name: 'Clerk', tools: ['mail_send', 'books__query'] },
      { id: 'idle', name: 'Idle', tools: ['read_file'] },
    ],
    mail: {
      mailboxes: [
        { id: 'shop', label: 'Shop', provider: 'imap', address: 'shop@example.test', imap: IMAP, features: { send: true }, grants: [{ botId: 'reader', read: true }, { botId: 'clerk', read: true, draft: true, send: true }] },
        { id: 'office', label: 'Office', provider: 'gmail', address: 'office@example.test', features: { calendar: true }, grants: [{ botId: 'clerk', read: true, calendar: 'read' }] },
      ],
    },
    connectors: [
      { kind: 'http-api', id: 'crm', name: 'CRM', baseUrl: 'https://api.crm.example', auth: { type: 'bearer' }, operations: [{ name: 'list_customers', description: '', method: 'GET', path: '/customers', access: 'read' }] },
      { kind: 'database', id: 'books', name: 'Books', engine: 'postgresql', host: 'db.example.test', database: 'books', username: 'reader' },
      { kind: 'http-api', id: 'open', name: 'Open data', baseUrl: 'https://open.example', operations: [{ name: 'get', description: '', method: 'GET', path: '/', access: 'read' }] },
      {
        kind: 'http-api',
        id: 'signin',
        name: 'Signs in',
        baseUrl: 'https://api.signin.example',
        auth: { type: 'oauth2', authorizationUrl: 'https://signin.example/auth', tokenUrl: 'https://signin.example/token', clientId: 'cid', scopes: ['read'] },
        operations: [{ name: 'get', description: '', method: 'GET', path: '/', access: 'read' }],
      },
    ],
    ...over,
  });
}

interface FakeOAuth extends Pick<OAuthService, 'refresh' | 'revoke' | 'configFor' | 'clientSecretFor'> {
  refreshed: { config: OAuthFlowConfig; refreshToken: string }[];
  revoked: string[];
  next: OAuthTokenSet | { error: 'invalid_grant' | 'network' | 'other' };
  hasClient: boolean;
}

function fakeOAuth(): FakeOAuth {
  const fake: FakeOAuth = {
    refreshed: [],
    revoked: [],
    next: { accessToken: 'access-token-fresh-01', expiresAt: '2026-03-01T13:00:00.000Z', scopes: ['mail.read'] },
    hasClient: true,
    refresh: (config, refreshToken) => {
      fake.refreshed.push({ config, refreshToken });
      return Promise.resolve(fake.next);
    },
    revoke: (_provider, token) => {
      fake.revoked.push(token);
      return Promise.resolve(true);
    },
    // As the real service does for the owner's own registration: the secret kept in the vault for that provider.
    clientSecretFor: (provider) => vault.getScopedSecret('oauthclient', provider, oauthClientBinding(provider)).catch(() => null),
    configFor: () => (fake.hasClient ? { authUrl: 'https://a.example/auth', tokenUrl: 'https://a.example/token', clientId: 'client-id', scopes: ['mail.read'] } : null),
  };
  return fake;
}

let dir: string;
let cipher: FakeCipher;
let vault: Vault;
let audit: AuditInput[];
const NOW = new Date('2026-03-01T12:00:00.000Z');

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waivebot-scoped-'));
  cipher = new FakeCipher();
  vault = new Vault(dir, cipher);
  audit = [];
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const auditSink = { append: (entry: AuditInput) => (audit.push(entry), Promise.resolve()) };
const mailbox = (s: Settings, id: string): MailboxConfig => s.mail.mailboxes.find((m) => m.id === id) as MailboxConfig;

describe('bindings: where a saved credential may be used', () => {
  it('ties a password mailbox to its account and both servers, and a signed-in one to its account', () => {
    const s = settings();
    expect(mailboxBinding(mailbox(s, 'shop'))).toBe('mailbox|shop|imap|shop@example.test|shop@example.test|tls://imap.example.test:993|tls://smtp.example.test:465');
    expect(mailboxBinding(mailbox(s, 'office'))).toBe('mailbox|office|gmail|office@example.test');
    expect(mailboxBinding({ id: 'x', provider: 'imap', address: 'a@x.test' })).toBeNull();
    const moved = { ...mailbox(s, 'shop'), imap: { ...mailbox(s, 'shop').imap, smtpHost: 'smtp.attacker.test' } } as MailboxConfig;
    expect(mailboxBinding(moved)).not.toBe(mailboxBinding(mailbox(s, 'shop')));
    const pinned = { ...mailbox(s, 'shop'), imap: { ...mailbox(s, 'shop').imap, pinnedCertSha256: 'c'.repeat(64) } } as MailboxConfig;
    expect(mailboxBinding(pinned)).toContain(`#${'c'.repeat(64)}`);
  });

  it('ties a connector credential to one bot and to where the connector points', () => {
    const s = settings();
    const [crm, books] = s.connectors;
    if (crm === undefined || books === undefined) throw new Error('fixture');
    expect(connectorBinding(crm, 'reader')).toBe('connector|crm|reader|bearer|https://api.crm.example||direct');
    expect(connectorBinding(crm, 'clerk')).not.toBe(connectorBinding(crm, 'reader'));
    expect(connectorBinding(books, 'clerk')).toBe('connector|books|clerk|postgresql://reader@db.example.test:5432/books?tls|direct');
    if (crm.kind !== 'http-api' || books.kind !== 'database') throw new Error('fixture');
    expect(connectorBinding({ ...crm, baseUrl: 'https://api.evil.example' }, 'reader')).not.toBe(connectorBinding(crm, 'reader'));
    expect(connectorBinding({ ...crm, allowedHosts: ['evil.example'] }, 'reader')).not.toBe(connectorBinding(crm, 'reader'));
    expect(connectorBinding({ ...crm, auth: { type: 'api-key', in: 'query', name: 'key' } }, 'reader')).not.toBe(connectorBinding(crm, 'reader'));
    const tunnel = { host: 'office.example.test', port: 22, username: 't', auth: 'key' as const, hostKeyFingerprint: `SHA256:${'A'.repeat(43)}` };
    expect(connectorBinding({ ...books, tunnel }, 'clerk')).toContain(`ssh:key:t@office.example.test:22#SHA256:${'A'.repeat(43)}`);
    expect(connectorBinding({ ...books, tunnel: { ...tunnel, hostKeyFingerprint: `SHA256:${'B'.repeat(43)}` } }, 'clerk')).not.toBe(connectorBinding({ ...books, tunnel }, 'clerk'));
    expect(oauthClientBinding('google')).not.toBe(oauthClientBinding('microsoft'));
  });
});

describe('MailboxSecrets (E4): one mailbox, one use, one bot', () => {
  const make = (oauth = fakeOAuth()): { secrets: MailboxSecrets; oauth: FakeOAuth } => ({ secrets: new MailboxSecrets(vault, oauth, { audit: auditSink, now: () => NOW }), oauth });

  it('releases a password to a bot only for a use the owner granted it', async () => {
    const s = settings();
    const { secrets } = make();
    await secrets.store(mailbox(s, 'shop'), { kind: 'password', username: 'shop@example.test', password: PASSWORD });
    expect(await secrets.has('shop')).toBe(true);

    expect(await secrets.resolve({ mailboxId: 'shop', botId: 'reader', use: 'read' }, s)).toEqual({ value: { kind: 'password', username: 'shop@example.test', password: PASSWORD } });
    // The reader was granted reading, nothing else.
    for (const use of ['draft', 'organise', 'send', 'calendar-read', 'calendar-write', 'sync'] as const) {
      expect(await secrets.resolve({ mailboxId: 'shop', botId: 'reader', use }, s), use).toEqual({ value: null, reason: 'not-granted' });
    }
    expect((await secrets.resolve({ mailboxId: 'shop', botId: 'clerk', use: 'send' }, s)).value).not.toBeNull();
    // Tidying was granted to nobody and the mailbox was not connected for it.
    expect(await secrets.resolve({ mailboxId: 'shop', botId: 'clerk', use: 'organise' }, s)).toEqual({ value: null, reason: 'not-granted' });
    expect(await secrets.resolve({ mailboxId: 'shop', botId: 'idle', use: 'read' }, s)).toEqual({ value: null, reason: 'not-granted' });
    expect(await secrets.resolve({ mailboxId: 'shop', botId: 'ghost', use: 'read' }, s)).toEqual({ value: null, reason: 'not-granted' });
  });

  it('with no bot named, releases for the app\'s own fetch and the owner\'s page, within what the mailbox was connected for', async () => {
    const s = settings();
    const { secrets } = make();
    await secrets.store(mailbox(s, 'shop'), { kind: 'password', username: 'shop@example.test', password: PASSWORD });
    for (const use of ['sync', 'read', 'draft', 'send'] as const) expect((await secrets.resolve({ mailboxId: 'shop', use }, s)).value, use).not.toBeNull();
    for (const use of ['organise', 'calendar-read', 'calendar-write'] as const) {
      expect(await secrets.resolve({ mailboxId: 'shop', use }, s), use).toEqual({ value: null, reason: 'not-granted' });
    }
  });

  it('releases nothing for a mailbox that is unknown, switched off, or pointed at another server since the password was saved', async () => {
    const s = settings();
    const { secrets } = make();
    await secrets.store(mailbox(s, 'shop'), { kind: 'password', username: 'shop@example.test', password: PASSWORD });
    expect(await secrets.resolve({ mailboxId: 'nowhere', use: 'sync' }, s)).toEqual({ value: null, reason: 'unknown' });

    const off = Settings.parse({ ...s, mail: { ...s.mail, mailboxes: s.mail.mailboxes.map((m) => ({ ...m, enabled: false })) } });
    expect(await secrets.resolve({ mailboxId: 'shop', use: 'sync' }, off)).toEqual({ value: null, reason: 'unknown' });

    // The page rewrote settings so the same mailbox id points at another server: the password stays where it is.
    const moved = Settings.parse({ ...s, mail: { ...s.mail, mailboxes: s.mail.mailboxes.map((m) => (m.id === 'shop' ? { ...m, imap: { ...IMAP, host: 'imap.attacker.test' } } : m)) } });
    expect(await secrets.resolve({ mailboxId: 'shop', botId: 'reader', use: 'read' }, moved)).toEqual({ value: null, reason: 'needs-sign-in' });
    expect(await secrets.resolve({ mailboxId: 'shop', botId: 'reader', use: 'read' }, s)).toMatchObject({ value: { password: PASSWORD } });
  });

  it('hands out a short-lived access token for a signed-in mailbox and never the refresh token', async () => {
    const s = settings();
    const { secrets, oauth } = make();
    await vault.setScopedSecret('oauthclient', 'google', 'client-secret-8812', oauthClientBinding('google'));
    await secrets.store(mailbox(s, 'office'), { kind: 'oauth', provider: 'google', refreshToken: REFRESH, scopes: ['mail.read'] });

    const first = await secrets.resolve({ mailboxId: 'office', botId: 'clerk', use: 'read' }, s);
    expect(first).toEqual({ value: { kind: 'oauth', accessToken: 'access-token-fresh-01', expiresAt: '2026-03-01T13:00:00.000Z' } });
    expect(JSON.stringify(first)).not.toContain(REFRESH);
    expect(oauth.refreshed).toHaveLength(1);
    expect(oauth.refreshed[0]).toMatchObject({ refreshToken: REFRESH, config: { clientId: 'client-id', clientSecret: 'client-secret-8812' } });

    // Still valid for most of an hour: used again without another trip to the sign-in server.
    await secrets.resolve({ mailboxId: 'office', botId: 'clerk', use: 'calendar-read' }, s);
    expect(oauth.refreshed).toHaveLength(1);
    expect(await secrets.resolve({ mailboxId: 'office', botId: 'clerk', use: 'calendar-write' }, s)).toEqual({ value: null, reason: 'not-granted' });
  });

  it('keeps a rotated refresh token, and asks for a new sign-in only when the provider says the old one is over', async () => {
    const s = settings();
    const { secrets, oauth } = make();
    await secrets.store(mailbox(s, 'office'), { kind: 'oauth', provider: 'google', refreshToken: REFRESH, accessToken: 'stale', expiresAt: '2026-03-01T12:00:30.000Z', scopes: [] });
    oauth.next = { accessToken: 'access-2', refreshToken: 'refresh-token-rotated-02', expiresAt: '2026-03-01T12:00:40.000Z', scopes: [] };
    // 30 seconds left is not enough to start a request with: refreshed.
    expect(await secrets.resolve({ mailboxId: 'office', use: 'sync' }, s)).toMatchObject({ value: { accessToken: 'access-2' } });
    await secrets.resolve({ mailboxId: 'office', use: 'sync' }, s);
    expect(oauth.refreshed.map((r) => r.refreshToken)).toEqual([REFRESH, 'refresh-token-rotated-02']);

    oauth.next = { error: 'network' };
    expect(await secrets.resolve({ mailboxId: 'office', use: 'sync' }, s)).toEqual({ value: null, reason: 'unknown' });
    oauth.next = { error: 'invalid_grant' };
    expect(await secrets.resolve({ mailboxId: 'office', use: 'sync' }, s)).toEqual({ value: null, reason: 'needs-sign-in' });
    oauth.hasClient = false;
    expect(await secrets.resolve({ mailboxId: 'office', use: 'sync' }, s)).toEqual({ value: null, reason: 'needs-sign-in' });
  });

  it('removes a credential, withdrawing a sign-in at the provider first, and forgets those of deleted mailboxes', async () => {
    const s = settings();
    const { secrets, oauth } = make();
    await secrets.store(mailbox(s, 'shop'), { kind: 'password', username: 'shop@example.test', password: PASSWORD });
    await secrets.store(mailbox(s, 'office'), { kind: 'oauth', provider: 'google', refreshToken: REFRESH, scopes: [] });

    await secrets.remove('office', { revoke: true, mailbox: mailbox(s, 'office') });
    expect(oauth.revoked).toEqual([REFRESH]);
    expect(await secrets.has('office')).toBe(false);
    // A password has nothing to withdraw anywhere.
    await secrets.remove('shop', { revoke: true, mailbox: mailbox(s, 'shop') });
    expect(oauth.revoked).toEqual([REFRESH]);
    expect(await secrets.has('shop')).toBe(false);

    await secrets.store(mailbox(s, 'shop'), { kind: 'password', username: 'shop@example.test', password: PASSWORD });
    const without = Settings.parse({ ...s, mail: { ...s.mail, mailboxes: s.mail.mailboxes.filter((m) => m.id !== 'shop') } });
    expect(await secrets.prune(without)).toBe(1);
    expect(await secrets.has('shop')).toBe(false);
    expect(await secrets.prune(without)).toBe(0);
  });

  it('records refusals and releases by name and reason, never a value, and not the background fetch', async () => {
    const s = settings();
    const { secrets } = make();
    await secrets.store(mailbox(s, 'shop'), { kind: 'password', username: 'shop@example.test', password: PASSWORD });
    await secrets.resolve({ mailboxId: 'shop', use: 'sync' }, s);
    await secrets.resolve({ mailboxId: 'shop', botId: 'reader', use: 'read' }, s);
    await secrets.resolve({ mailboxId: 'shop', botId: 'reader', use: 'send' }, s);
    expect(audit.map((a) => [a.kind, a.status, a.botId, a.resource, a.detail])).toEqual([
      ['credential', 'saved', undefined, 'mailbox shop', 'password'],
      ['credential', 'released', 'reader', 'mailbox shop for read', undefined],
      ['credential', 'refused', 'reader', 'mailbox shop for send', 'not-granted'],
    ]);
    expect(JSON.stringify(audit)).not.toContain(PASSWORD);
    // The password itself (not only the stored entry) is known to the vault, so the audit log masks it anywhere.
    expect(vault.releasedValues()).toContain(PASSWORD);
    expect(await readFile(join(dir, 'vault.json'), 'utf8')).not.toContain(PASSWORD);
  });

  it('saves nothing when the vault cannot encrypt, or when the mailbox is incomplete', async () => {
    const s = settings();
    const { secrets } = make();
    await expect(secrets.store({ ...mailbox(s, 'shop'), imap: undefined }, { kind: 'password', username: 'u', password: PASSWORD })).rejects.toThrow();
    cipher.up = false;
    await expect(secrets.store(mailbox(s, 'shop'), { kind: 'password', username: 'u', password: PASSWORD })).rejects.toThrow();
    expect(await secrets.has('shop')).toBe(false);
  });
});

describe('ConnectorSecrets (C5): per connector and per bot', () => {
  const make = (s: () => Settings, oauth?: Pick<OAuthService, 'refresh'>): ConnectorSecrets =>
    new ConnectorSecrets(vault, { settings: s, audit: auditSink, now: () => NOW, ...(oauth !== undefined ? { oauth } : {}) });

  it('releases a secret only to the bot it was saved for, and only while that bot has one of the connector\'s tools', async () => {
    const s = settings();
    const secrets = make(() => s);
    await secrets.set('crm', 'reader', { bearer: 'crm-bearer-9f3d21' }, s);
    expect(await secrets.has('crm', 'reader', s)).toBe(true);
    expect(await secrets.has('crm', 'clerk', s)).toBe(false);
    expect(await secrets.resolve('crm', 'reader', s)).toEqual({ value: { bearer: 'crm-bearer-9f3d21' } });
    // The clerk has no CRM tool: nothing, although a secret exists for another bot.
    expect(await secrets.resolve('crm', 'clerk', s)).toEqual({ value: null, reason: 'not-granted' });
    // Giving the clerk the tool does not give it the reader's secret: it has none of its own.
    const widened = Settings.parse({ ...s, bots: s.bots.map((b) => (b.id === 'clerk' ? { ...b, tools: [...b.tools, 'crm__list_customers'] } : b)) });
    expect(await secrets.resolve('crm', 'clerk', widened)).toEqual({ value: {} });
    // Taking the tool away from the reader stops the release at once.
    const narrowed = Settings.parse({ ...s, bots: s.bots.map((b) => (b.id === 'reader' ? { ...b, tools: ['mail_search'] } : b)) });
    expect(await secrets.resolve('crm', 'reader', narrowed)).toEqual({ value: null, reason: 'not-granted' });
  });

  it('releases nothing for a connector that is unknown, switched off or repointed', async () => {
    const s = settings();
    const secrets = make(() => s);
    await secrets.set('crm', 'reader', { bearer: 'crm-bearer-9f3d21' }, s);
    expect(await secrets.resolve('nowhere', 'reader', s)).toEqual({ value: null, reason: 'unknown' });
    const off = Settings.parse({ ...s, connectors: s.connectors.map((c) => (c.id === 'crm' ? { ...c, enabled: false } : c)) });
    expect(await secrets.resolve('crm', 'reader', off)).toEqual({ value: null, reason: 'unknown' });
    const moved = Settings.parse({ ...s, connectors: s.connectors.map((c) => (c.id === 'crm' ? { ...c, baseUrl: 'https://api.attacker.example' } : c)) });
    // The connector still works as far as the host can tell, but the saved secret does not go to the new address.
    expect(await secrets.resolve('crm', 'reader', moved)).toEqual({ value: {} });
    expect(await secrets.has('crm', 'reader', moved)).toBe(false);
  });

  it('gives a connector that needs no secret an empty credential, which is not a refusal', async () => {
    const s = Settings.parse({ ...settings(), bots: [{ id: 'reader', name: 'Reader', tools: ['open__get'] }] });
    expect(await make(() => s).resolve('open', 'reader', s)).toEqual({ value: {} });
  });

  it('replaces what was typed, keeps a database password and tunnel key together, and refuses an empty save', async () => {
    const s = settings();
    const secrets = make(() => s);
    await secrets.set('books', 'clerk', { dbPassword: 'pg-pass-1', tunnelKey: '-----BEGIN KEY-----\nabc\n-----END KEY-----', tunnelPassphrase: 'phrase-1' }, s);
    expect(await secrets.resolve('books', 'clerk', s)).toEqual({ value: { dbPassword: 'pg-pass-1', tunnelKey: '-----BEGIN KEY-----\nabc\n-----END KEY-----', tunnelPassphrase: 'phrase-1' } });
    await secrets.set('books', 'clerk', { dbPassword: 'pg-pass-2' }, s);
    expect(await secrets.resolve('books', 'clerk', s)).toEqual({ value: { dbPassword: 'pg-pass-2' } });
    await expect(secrets.set('books', 'clerk', {}, s)).rejects.toThrow('Nothing was entered');
    await expect(secrets.set('books', 'ghost', { dbPassword: 'x' }, s)).rejects.toThrow();
    await expect(secrets.set('nowhere', 'clerk', { dbPassword: 'x' }, s)).rejects.toThrow();
    await secrets.remove('books', 'clerk');
    expect(await secrets.has('books', 'clerk', s)).toBe(false);
  });

  it('for a connector that signs in: a short-lived access token only, refreshed when it runs out', async () => {
    const s = Settings.parse({ ...settings(), bots: [{ id: 'reader', name: 'Reader', tools: ['signin__get'] }] });
    const refreshed: string[] = [];
    let next: OAuthTokenSet | { error: 'invalid_grant' | 'network' | 'other' } = { accessToken: 'access-b', expiresAt: '2026-03-01T14:00:00.000Z', scopes: ['read'] };
    const secrets = make(() => s, { refresh: (_config, token) => (refreshed.push(token), Promise.resolve(next)) });
    expect(await secrets.resolve('signin', 'reader', s)).toEqual({ value: null, reason: 'needs-sign-in' });

    await secrets.storeOAuth('signin', 'reader', { accessToken: 'access-a', refreshToken: 'refresh-a', expiresAt: '2026-03-01T12:30:00.000Z', scopes: ['read'] });
    const first = await secrets.resolve('signin', 'reader', s);
    expect(first).toEqual({ value: { oauth: { accessToken: 'access-a', expiresAt: '2026-03-01T12:30:00.000Z' } } });
    expect(JSON.stringify(first)).not.toContain('refresh-a');
    expect(refreshed).toEqual([]);

    await secrets.storeOAuth('signin', 'reader', { accessToken: 'access-old', refreshToken: 'refresh-a', expiresAt: '2026-03-01T11:00:00.000Z', scopes: ['read'] });
    expect(await secrets.resolve('signin', 'reader', s)).toEqual({ value: { oauth: { accessToken: 'access-b', expiresAt: '2026-03-01T14:00:00.000Z' } } });
    expect(refreshed).toEqual(['refresh-a']);

    await secrets.storeOAuth('signin', 'reader', { accessToken: 'access-old', refreshToken: 'refresh-a', expiresAt: '2026-03-01T11:00:00.000Z', scopes: ['read'] });
    next = { error: 'invalid_grant' };
    expect(await secrets.resolve('signin', 'reader', s)).toEqual({ value: null, reason: 'needs-sign-in' });
  });

  it('forgets the secrets of a connector or a bot that is gone, and names no value in its records', async () => {
    const s = settings();
    const secrets = make(() => s);
    await secrets.set('crm', 'reader', { bearer: 'crm-bearer-9f3d21' }, s);
    await secrets.set('books', 'clerk', { dbPassword: 'pg-pass-1' }, s);
    expect(await secrets.prune(s)).toBe(0);
    const noReader = Settings.parse({ ...s, bots: s.bots.filter((b) => b.id !== 'reader') });
    expect(await secrets.prune(noReader)).toBe(1);
    const noBooks = Settings.parse({ ...s, connectors: s.connectors.filter((c) => c.id !== 'books') });
    expect(await secrets.prune(noBooks)).toBe(1);
    expect(await vault.scopedSecretKeys('connector')).toEqual([]);
    expect(JSON.stringify(audit)).not.toContain('crm-bearer-9f3d21');
    expect(JSON.stringify(audit)).not.toContain('pg-pass-1');
    expect(vault.releasedValues()).toEqual(expect.arrayContaining(['crm-bearer-9f3d21', 'pg-pass-1']));
  });
});
