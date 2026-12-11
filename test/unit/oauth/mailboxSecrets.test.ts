import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MailboxSecrets } from '../../../src/main/mailboxSecrets';
import { oauthClientBinding } from '../../../src/main/secretBinding';
import { Settings } from '../../../src/shared/settings';
import type { MailboxConfig } from '../../../src/shared/mail';
import { startMockOAuth } from '../../fixtures/mockOAuth';
import type { MockOAuth } from '../../fixtures/mockOAuth';
import { READ_ONLY, rig, settingsWith } from './helpers';
import type { Rig } from './helpers';

/**
 * The credential store with the real sign-in service behind it, against the
 * stand-in sign-in server: what is saved after a sign-in, who is handed what,
 * and what happens when the provider ends the sign-in.
 */

let mock: MockOAuth;
let r: Rig;
let secrets: MailboxSecrets;
let now = Date.now();

const IMAP = { host: 'imap.example.test', port: 993, security: 'tls', smtpHost: 'smtp.example.test', smtpPort: 465, smtpSecurity: 'tls', username: 'shop@example.test' };

beforeEach(async () => {
  mock = await startMockOAuth();
  now = Date.now();
  r = await rig(mock, { now: () => new Date(now) });
  secrets = new MailboxSecrets(r.vault, r.service, { audit: r.deps.audit, now: () => new Date(now) });
});
afterEach(async () => {
  await r.cleanup();
  await mock.stop();
});

/** Signs in and saves, the way the main process does: the secret first, then the mailbox. */
async function connect(provider: 'gmail' | 'microsoft', grants: Record<string, unknown>[] = []): Promise<MailboxConfig> {
  const { result, mailbox, tokens } = await r.service.connectMailbox({ provider, features: READ_ONLY });
  if (!result.ok || mailbox === undefined || tokens?.refreshToken === undefined) throw new Error('sign-in failed');
  const saved = { ...mailbox, grants } as unknown as MailboxConfig;
  await secrets.store(saved, { kind: 'oauth', provider: provider === 'gmail' ? 'google' : 'microsoft', refreshToken: tokens.refreshToken, accessToken: tokens.accessToken, expiresAt: tokens.expiresAt, scopes: tokens.scopes });
  r.settings = Settings.parse({ ...r.settings, mail: { ...r.settings.mail, mailboxes: [...r.settings.mail.mailboxes.filter((m) => m.id !== saved.id), saved] } });
  return r.settings.mail.mailboxes.find((m) => m.id === saved.id) as MailboxConfig;
}

describe('E4 the credential store: released per mailbox, per bot, per use', () => {
  it('E4: a bot without a grant gets nothing, with the reason "not-granted"; a bot with one gets an access token and never the refresh token', async () => {
    const mailbox = await connect('gmail', [{ botId: 'reader', read: true }]);
    const refreshToken = mock.liveRefreshTokens()[0] ?? '';
    expect(refreshToken).not.toBe('');

    expect(await secrets.resolve({ mailboxId: mailbox.id, botId: 'clerk', use: 'read' }, r.settings)).toEqual({ value: null, reason: 'not-granted' });
    expect(await secrets.resolve({ mailboxId: mailbox.id, botId: 'reader', use: 'send' }, r.settings)).toEqual({ value: null, reason: 'not-granted' });
    expect(await secrets.resolve({ mailboxId: mailbox.id, botId: 'reader', use: 'calendar-read' }, r.settings)).toEqual({ value: null, reason: 'not-granted' });
    // The app's own fetch belongs to no bot.
    expect(await secrets.resolve({ mailboxId: mailbox.id, botId: 'reader', use: 'sync' }, r.settings)).toEqual({ value: null, reason: 'not-granted' });

    const released = await secrets.resolve({ mailboxId: mailbox.id, botId: 'reader', use: 'read' }, r.settings);
    expect(released.value).toMatchObject({ kind: 'oauth', accessToken: expect.stringMatching(/^at-/) as string });
    expect(Object.keys(released.value ?? {}).sort()).toEqual(['accessToken', 'expiresAt', 'kind']);
    expect(JSON.stringify(released)).not.toContain(refreshToken);
    expect(mock.checkBearer(`Bearer ${released.value?.kind === 'oauth' ? released.value.accessToken : ''}`)).not.toBeNull();
    // With no bot named, `sync` is the app's own cache fetch.
    expect((await secrets.resolve({ mailboxId: mailbox.id, use: 'sync' }, r.settings)).value).not.toBeNull();
  });

  it('E2: a token the service has just refused is replaced on request, although its stated lifetime has not run out', async () => {
    const mailbox = await connect('microsoft');
    const first = await secrets.resolve({ mailboxId: mailbox.id, use: 'sync' }, r.settings);
    const firstToken = first.value?.kind === 'oauth' ? first.value.accessToken : '';
    // Asked again without the flag: the saved token, no call to the sign-in server.
    const before = mock.requestsTo('/token').length;
    const again = await secrets.resolve({ mailboxId: mailbox.id, use: 'sync' }, r.settings);
    expect(again.value).toMatchObject({ accessToken: firstToken });
    expect(mock.requestsTo('/token')).toHaveLength(before);
    // The service refused it (the owner changed a password, say): a new one is fetched with the refresh token.
    mock.expireAccessTokens();
    const renewed = await secrets.resolve({ mailboxId: mailbox.id, use: 'sync', fresh: true }, r.settings);
    const renewedToken = renewed.value?.kind === 'oauth' ? renewed.value.accessToken : '';
    expect(renewedToken).not.toBe('');
    expect(renewedToken).not.toBe(firstToken);
    expect(mock.checkBearer(`Bearer ${renewedToken}`)).not.toBeNull();
    // And when the sign-in itself is gone, the answer is "sign in again", not an endless retry.
    mock.revokeEverything();
    expect(await secrets.resolve({ mailboxId: mailbox.id, use: 'sync', fresh: true }, r.settings)).toEqual({ value: null, reason: 'needs-sign-in' });
  });

  it('E4: changing the mail server of a password mailbox in settings yields no credential', async () => {
    const shop = { id: 'shop', label: 'Shop', provider: 'imap', address: 'shop@example.test', imap: IMAP, grants: [{ botId: 'reader', read: true }] };
    r.settings = settingsWith({ mail: { mailboxes: [shop] } });
    await secrets.store(r.settings.mail.mailboxes[0] as MailboxConfig, { kind: 'password', username: 'shop@example.test', password: 'app-password-4471' });
    expect((await secrets.resolve({ mailboxId: 'shop', botId: 'reader', use: 'read' }, r.settings)).value).toMatchObject({ password: 'app-password-4471' });

    for (const change of [{ host: 'imap.evil.example' }, { smtpHost: 'smtp.evil.example' }, { port: 143, security: 'starttls' }, { pinnedCertSha256: 'a'.repeat(64) }]) {
      const moved = settingsWith({ mail: { mailboxes: [{ ...shop, imap: { ...IMAP, ...change } }] } });
      expect(await secrets.resolve({ mailboxId: 'shop', botId: 'reader', use: 'read' }, moved), JSON.stringify(change)).toEqual({ value: null, reason: 'needs-sign-in' });
    }
  });

  it('E4: a signed-in mailbox re-pointed at another account in settings yields no credential', async () => {
    const mailbox = await connect('gmail', [{ botId: 'reader', read: true }]);
    const moved = Settings.parse({ ...r.settings, mail: { ...r.settings.mail, mailboxes: [{ ...mailbox, address: 'someone-else@shop.example' }] } });
    expect(await secrets.resolve({ mailboxId: mailbox.id, botId: 'reader', use: 'read' }, moved)).toEqual({ value: null, reason: 'needs-sign-in' });
    const asMicrosoft = Settings.parse({ ...r.settings, mail: { ...r.settings.mail, mailboxes: [{ ...mailbox, provider: 'microsoft' }] } });
    expect(await secrets.resolve({ mailboxId: mailbox.id, botId: 'reader', use: 'read' }, asMicrosoft)).toEqual({ value: null, reason: 'needs-sign-in' });
  });

  it('E4: every save, release, refusal and removal is recorded by name only', async () => {
    const mailbox = await connect('gmail', [{ botId: 'reader', read: true }]);
    const released = await secrets.resolve({ mailboxId: mailbox.id, botId: 'reader', use: 'read' }, r.settings);
    await secrets.resolve({ mailboxId: mailbox.id, botId: 'clerk', use: 'read' }, r.settings);
    await secrets.remove(mailbox.id, { revoke: true, mailbox });
    expect(r.audit.map((entry) => `${entry.kind}:${entry.status}`)).toEqual(['credential:signed-in', 'credential:saved', 'credential:released', 'credential:refused', 'credential:removed']);
    const log = JSON.stringify(r.audit);
    expect(log).not.toMatch(/at-\d|rt-\d/);
    expect(log).not.toContain(released.value?.kind === 'oauth' ? released.value.accessToken : 'x');
  });
});

describe('X-04 mailbox credentials stay in the main process and its vault', () => {
  it('X-04: seeded canary secrets are in no settings, no audit row and no file as plain text; a bot is handed the short-lived token only', async () => {
    const CLIENT_SECRET = 'canary-client-secret-7731';
    const PASSWORD = 'canary-app-password-5520';
    await r.vault.setScopedSecret('oauthclient', 'google', CLIENT_SECRET, oauthClientBinding('google'));
    const gmail = await connect('gmail', [{ botId: 'reader', read: true }]);
    const refreshToken = mock.liveRefreshTokens()[0] ?? 'missing';
    const shop = { id: 'shop', label: 'Shop', provider: 'imap', address: 'shop@example.test', imap: IMAP, grants: [{ botId: 'reader', read: true }] };
    r.settings = Settings.parse({ ...r.settings, mail: { ...r.settings.mail, mailboxes: [...r.settings.mail.mailboxes, shop] } });
    await secrets.store(r.settings.mail.mailboxes.find((m) => m.id === 'shop') as MailboxConfig, { kind: 'password', username: 'shop@example.test', password: PASSWORD });

    // A release, a forced refresh (which sends the client secret to the token address), refusals, and a removal.
    const first = await secrets.resolve({ mailboxId: gmail.id, botId: 'reader', use: 'read' }, r.settings);
    now += 2 * 3600_000;
    const second = await secrets.resolve({ mailboxId: gmail.id, botId: 'reader', use: 'read' }, r.settings);
    await secrets.resolve({ mailboxId: gmail.id, botId: 'clerk', use: 'send' }, r.settings);
    await secrets.resolve({ mailboxId: 'shop', botId: 'clerk', use: 'read' }, r.settings);
    expect(mock.requestsTo('/token').some((request) => request.form.client_secret === CLIENT_SECRET)).toBe(true);

    // What crosses to the agent host for a signed-in mailbox: nothing but a token that expires.
    const handed = JSON.stringify([first, second]);
    for (const canary of [CLIENT_SECRET, refreshToken, ...mock.liveRefreshTokens()]) expect(handed).not.toContain(canary);

    const names: string[] = [];
    let onDisk = '';
    for (const name of await readdir(r.dir, { recursive: true })) {
      const file = join(r.dir, name);
      if (!(await stat(file)).isFile()) continue;
      names.push(name);
      onDisk += await readFile(file, 'latin1');
    }
    expect(names.length).toBeGreaterThan(0);
    const written = JSON.stringify(r.settings) + JSON.stringify(r.audit) + names.join('\n') + onDisk;
    const accessTokens = [first, second].map((entry) => (entry.value?.kind === 'oauth' ? entry.value.accessToken : 'missing'));
    for (const canary of [CLIENT_SECRET, PASSWORD, refreshToken, ...mock.liveRefreshTokens(), ...accessTokens]) {
      expect(canary).not.toBe('missing');
      expect(written, canary.slice(0, 12)).not.toContain(canary);
    }
    await secrets.remove(gmail.id, { revoke: true, mailbox: gmail });
    expect(JSON.stringify(r.audit)).not.toMatch(/canary|at-\d|rt-\d/);
  });
});

describe('token refresh and invalid_grant, through the store', () => {
  it('refreshes when under a minute is left, keeps what the provider rotated, and uses a live token as it is', async () => {
    mock.rotateRefreshTokens = true;
    const mailbox = await connect('microsoft', [{ botId: 'reader', read: true }]);
    const first = await secrets.resolve({ mailboxId: mailbox.id, use: 'sync' }, r.settings);
    expect(mock.requestsTo('/token')).toHaveLength(1);

    now += 3_600_000 - 30_000;
    const second = await secrets.resolve({ mailboxId: mailbox.id, use: 'sync' }, r.settings);
    expect(mock.requestsTo('/token')).toHaveLength(2);
    expect(second.value).not.toEqual(first.value);
    // Microsoft retired the old refresh token; the next refresh must use the new one, and does.
    now += 3_600_000;
    expect((await secrets.resolve({ mailboxId: mailbox.id, use: 'sync' }, r.settings)).value).not.toBeNull();
    expect(mock.requestsTo('/token').map((request) => request.status)).toEqual([200, 200, 200]);
    expect(mock.liveRefreshTokens()).toHaveLength(1);
  });

  it('single flight: bots asking at the same moment cause one refresh, so a rotating refresh token is never spent twice', async () => {
    mock.rotateRefreshTokens = true;
    mock.tokenDelayMs = 40;
    const mailbox = await connect('microsoft', [{ botId: 'reader', read: true }, { botId: 'clerk', read: true }]);
    now += 3_600_000;
    const all = await Promise.all([
      secrets.resolve({ mailboxId: mailbox.id, botId: 'reader', use: 'read' }, r.settings),
      secrets.resolve({ mailboxId: mailbox.id, botId: 'clerk', use: 'read' }, r.settings),
      secrets.resolve({ mailboxId: mailbox.id, use: 'sync' }, r.settings),
    ]);
    expect(mock.requestsTo('/token').filter((request) => request.form.grant_type === 'refresh_token')).toHaveLength(1);
    expect(new Set(all.map((entry) => (entry.value?.kind === 'oauth' ? entry.value.accessToken : 'none'))).size).toBe(1);
    expect(all.every((entry) => entry.value !== null)).toBe(true);
    // And the sign-in still works afterwards.
    now += 3_600_000;
    expect((await secrets.resolve({ mailboxId: mailbox.id, use: 'sync' }, r.settings)).value).not.toBeNull();
  });

  it('invalid_grant marks the mailbox as needing sign-in; a server fault does not', async () => {
    const mailbox = await connect('gmail');
    now += 3_600_000;
    mock.tokenFaults.push(503);
    expect(await secrets.resolve({ mailboxId: mailbox.id, use: 'sync' }, r.settings)).toEqual({ value: null, reason: 'unknown' });
    mock.revokeEverything();
    expect(await secrets.resolve({ mailboxId: mailbox.id, use: 'sync' }, r.settings)).toEqual({ value: null, reason: 'needs-sign-in' });
    expect(r.audit.at(-1)).toMatchObject({ kind: 'credential', status: 'refused', detail: 'sign-in-lapsed' });
  });

  it('disconnecting withdraws a Google sign-in at Google; a Microsoft one is only deleted here', async () => {
    const google = await connect('gmail');
    await secrets.remove(google.id, { revoke: true, mailbox: google });
    expect(mock.revoked).toHaveLength(1);
    expect(await secrets.has(google.id)).toBe(false);

    mock.account.email = 'second@shop.example';
    mock.account.mail = 'second@shop.example';
    const microsoft = await connect('microsoft');
    const live = mock.liveRefreshTokens();
    await secrets.remove(microsoft.id, { revoke: true, mailbox: microsoft });
    expect(await secrets.has(microsoft.id)).toBe(false);
    // Still valid at the provider: the owner removes the app's access on their Microsoft account page.
    expect(mock.liveRefreshTokens()).toEqual(live);
  });

  it('a removed mailbox takes its saved sign-in with it', async () => {
    const mailbox = await connect('gmail');
    expect(await secrets.has(mailbox.id)).toBe(true);
    expect(await secrets.prune(settingsWith())).toBe(1);
    expect(await secrets.has(mailbox.id)).toBe(false);
  });
});
