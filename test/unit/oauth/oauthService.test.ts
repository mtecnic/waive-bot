import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { oauthClientBinding } from '../../../src/main/secretBinding';
import { featuresWiden, missingScopes, OAUTH_FAILURE_COPY, oauthClientSource, parseBuiltinOAuthClients, scopesFor } from '../../../src/shared/oauth';
import { MOCK_CLIENT_ID, startMockOAuth } from '../../fixtures/mockOAuth';
import type { MockOAuth } from '../../fixtures/mockOAuth';
import { READ_ONLY, rig, settingsWith } from './helpers';
import type { Rig } from './helpers';

let mock: MockOAuth;
let r: Rig;

beforeEach(async () => {
  mock = await startMockOAuth();
});
afterEach(async () => {
  await r?.cleanup();
  await mock.stop();
});

/** Every file the app wrote under its profile folder, as one string. */
async function everythingOnDisk(dir: string): Promise<string> {
  let out = '';
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) out += await readFile(join(entry.parentPath, entry.name), 'utf8');
  }
  return out;
}

describe('X-33 / E1 signing in: PKCE, a loopback redirect and a state of our own', () => {
  it('X-33: the authorize request carries an S256 challenge, a loopback redirect, a 32-byte state and offline access; the code is redeemed with the matching verifier', async () => {
    r = await rig(mock);
    const { result, mailbox, tokens } = await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    expect(result).toEqual({ ok: true, mailboxId: 'owner-shop-example', address: 'owner@shop.example' });
    expect(mailbox).toMatchObject({ id: 'owner-shop-example', provider: 'gmail', address: 'owner@shop.example', features: READ_ONLY, grants: [] });

    const [authorize] = mock.requestsTo('/authorize');
    expect(authorize?.query).toMatchObject({ client_id: MOCK_CLIENT_ID, response_type: 'code', code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent' });
    expect(authorize?.query.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
    expect(Buffer.from(authorize?.query.state ?? '', 'base64url')).toHaveLength(32);
    expect(authorize?.query.scope).toBe('openid email https://www.googleapis.com/auth/gmail.readonly');

    const [exchange] = mock.requestsTo('/token');
    expect(exchange?.status).toBe(200);
    expect(exchange?.form).toMatchObject({ grant_type: 'authorization_code', client_id: MOCK_CLIENT_ID, redirect_uri: authorize?.query.redirect_uri });
    // The verifier never travelled through the browser; only its hash did.
    expect(createHash('sha256').update(exchange?.form.code_verifier ?? '').digest('base64url')).toBe(authorize?.query.code_challenge);
    expect(JSON.stringify(authorize)).not.toContain(exchange?.form.code_verifier);
    // A public client: no secret was sent because none is configured.
    expect(exchange?.form.client_secret).toBeUndefined();
    expect(tokens?.refreshToken).toMatch(/^rt-/);
    expect(tokens?.scopes).toContain('https://www.googleapis.com/auth/gmail.readonly');
    // The browser was a test stand-in: the system browser was not opened.
    expect(r.opened).toEqual([]);
  });

  it('X-33: tokens exist only in what is handed to the caller for the vault: not in settings, the audit log or any file', async () => {
    r = await rig(mock);
    const { tokens } = await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    expect(tokens).toBeDefined();
    const secrets = [tokens?.accessToken ?? 'x', tokens?.refreshToken ?? 'x'];
    const written = JSON.stringify(r.settings) + JSON.stringify(r.audit) + (await everythingOnDisk(r.dir));
    for (const secret of secrets) expect(written).not.toContain(secret);
    // The service itself stored nothing at all; saving is the caller's step.
    expect(await r.vault.scopedSecretKeys('mailbox')).toEqual([]);
    expect(r.audit).toEqual([{ kind: 'credential', status: 'signed-in', resource: 'mailbox owner-shop-example', detail: 'gmail; read' }]);
  });

  it('X-33: an answer with a state the app never issued is refused, and no code is redeemed', async () => {
    r = await rig(mock);
    mock.mode = 'wrong-state';
    const out = await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    expect(out.result).toMatchObject({ ok: false, code: 'state-mismatch' });
    expect(out.mailbox).toBeUndefined();
    expect(out.tokens).toBeUndefined();
    expect(mock.requestsTo('/token')).toEqual([]);
  });

  it('X-33: a callback replayed after the sign-in finds the port closed, and a second sign-in gets a different port and state', async () => {
    r = await rig(mock);
    await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    const callback = r.fetched.find((url) => url.includes('/oauth/callback?'));
    expect(callback).toBeDefined();
    await expect(fetch(callback ?? '')).rejects.toThrow();

    await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    const [first, second] = mock.requestsTo('/authorize');
    expect(second?.query.state).not.toBe(first?.query.state);
    expect(second?.query.code_challenge).not.toBe(first?.query.code_challenge);
  });

  it('X-33: a state replayed into a later sign-in on its port is refused and ends that sign-in', async () => {
    r = await rig(mock);
    await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    const used = new URL(r.fetched.find((url) => url.includes('/oauth/callback?')) ?? '').searchParams;

    mock.mode = 'never-answer';
    const pending = r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    await expect.poll(() => mock.requestsTo('/authorize').length).toBe(2);
    const port = new URL(mock.requestsTo('/authorize')[1]?.query.redirect_uri ?? '').port;
    // An attacker who saw the first answer sends it to the new port.
    await fetch(`http://127.0.0.1:${port}/oauth/callback?code=${used.get('code')}&state=${used.get('state')}`);
    expect((await pending).result).toMatchObject({ ok: false, code: 'state-mismatch' });
    expect(mock.requestsTo('/token')).toHaveLength(1);
  });

  it('E1: a sign-in that was denied leaves no account: no mailbox, no token, nothing in the vault', async () => {
    r = await rig(mock);
    mock.mode = 'deny';
    const out = await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    expect(out).toEqual({ result: { ok: false, code: 'denied', message: OAUTH_FAILURE_COPY.denied } });
    expect(mock.requestsTo('/token')).toEqual([]);
    expect(await r.vault.scopedSecretKeys('mailbox')).toEqual([]);
    expect(r.settings.mail.mailboxes).toEqual([]);
    expect(r.audit).toEqual([{ kind: 'credential', status: 'sign-in-failed', resource: 'gmail mailbox', detail: 'denied' }]);
  });

  it('E1: with the system browser, the address is opened outside the app and the answer is taken on the loopback port', async () => {
    r = await rig(mock, { overrides: { endpoints: { google: mock.endpoints } } });
    const pending = r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    await expect.poll(() => r.opened.length).toBe(1);
    expect(r.opened[0]).toContain(`${mock.url}/authorize?`);
    // The test plays the browser: it follows the sign-in server's redirect back to the app.
    const res = await fetch(r.opened[0] ?? '');
    expect(await res.text()).toContain('You can close this tab');
    expect((await pending).result.ok).toBe(true);
  });

  it('E1: a build that is not a test build never contacts a plain-http address, even on this computer', async () => {
    r = await rig(mock, { overrides: null });
    const out = await r.service.runFlow({ authUrl: mock.endpoints.authUrl, tokenUrl: mock.endpoints.tokenUrl, clientId: MOCK_CLIENT_ID, scopes: ['a'] });
    expect(out).toEqual({ error: 'exchange-failed' });
    expect(await r.service.refresh({ authUrl: mock.endpoints.authUrl, tokenUrl: mock.endpoints.tokenUrl, clientId: MOCK_CLIENT_ID, scopes: [] }, 'rt')).toEqual({ error: 'other' });
    expect(r.opened).toEqual([]);
    expect(mock.requests).toEqual([]);
    // And its own configuration points at the real addresses.
    expect(r.service.configFor('google', READ_ONLY)?.tokenUrl).toBe('https://oauth2.googleapis.com/token');
  });

  it('E1: the code is sent only to the configured token address: an answer that redirects elsewhere ends the sign-in', async () => {
    r = await rig(mock);
    mock.tokenFaults.push('redirect');
    const out = await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    expect(out.result).toMatchObject({ ok: false, code: 'exchange-failed' });
    expect(r.fetched.filter((url) => url.includes('elsewhere'))).toEqual([]);
  });

  it('E1: a core parameter cannot be replaced through the extra parameters', async () => {
    r = await rig(mock);
    const tokens = await r.service.runFlow({
      authUrl: mock.endpoints.authUrl,
      tokenUrl: mock.endpoints.tokenUrl,
      clientId: MOCK_CLIENT_ID,
      scopes: ['one'],
      extraParams: { redirect_uri: 'https://evil.example/cb', state: 'chosen-by-someone-else-chosen-by-someone-else', code_challenge_method: 'plain', audience: 'kept' },
    });
    expect(tokens).toHaveProperty('accessToken');
    const [authorize] = mock.requestsTo('/authorize');
    expect(authorize?.query.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect(authorize?.query.code_challenge_method).toBe('S256');
    expect(authorize?.query.state).not.toContain('chosen');
    expect(authorize?.query.audience).toBe('kept');
  });

  it('E1: Google desktop registrations: the non-confidential client secret is read from the vault and sent to the token address only', async () => {
    await mock.stop();
    mock = await startMockOAuth({ clientSecret: 'GOCSPX-desktop-not-confidential' });
    r = await rig(mock);
    // Without it Google's token address refuses the exchange.
    expect((await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY })).result).toMatchObject({ ok: false, code: 'exchange-failed' });

    await r.vault.setScopedSecret('oauthclient', 'google', 'GOCSPX-desktop-not-confidential', oauthClientBinding('google'));
    expect((await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY })).result.ok).toBe(true);
    expect(JSON.stringify(mock.requestsTo('/authorize'))).not.toContain('GOCSPX');
    expect(JSON.stringify(r.settings)).not.toContain('GOCSPX');
  });
});

describe('E2 one sign-in at a time, and every way out leaves nothing behind', () => {
  it('E2: Cancel ends a sign-in that is waiting for the browser, and closes its port', async () => {
    r = await rig(mock);
    mock.mode = 'never-answer';
    const pending = r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    await expect.poll(() => mock.requestsTo('/authorize').length).toBe(1);
    const redirect = mock.requestsTo('/authorize')[0]?.query.redirect_uri ?? '';
    r.service.cancel();
    expect(await pending).toEqual({ result: { ok: false, code: 'cancelled', message: OAUTH_FAILURE_COPY.cancelled } });
    await expect(fetch(`${redirect}?state=x&code=y`)).rejects.toThrow();
    expect(await r.vault.scopedSecretKeys('mailbox')).toEqual([]);
    // Cancelling with nothing running is harmless, and the next sign-in works.
    r.service.cancel();
    mock.mode = 'approve';
    expect((await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY })).result.ok).toBe(true);
  });

  it('E2: a sign-in nobody finishes times out', async () => {
    r = await rig(mock, { timeouts: { callbackMs: 60 } });
    mock.mode = 'never-answer';
    expect((await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY })).result).toMatchObject({ ok: false, code: 'timeout' });
    expect(mock.requestsTo('/token')).toEqual([]);
  });

  it('E2: a second sign-in while one is waiting is refused as busy and does not disturb the first', async () => {
    r = await rig(mock);
    mock.mode = 'never-answer';
    const first = r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    await expect.poll(() => mock.requestsTo('/authorize').length).toBe(1);
    expect((await r.service.connectMailbox({ provider: 'microsoft', features: READ_ONLY })).result).toMatchObject({ ok: false, code: 'busy' });
    expect(await r.service.runFlow({ authUrl: mock.endpoints.authUrl, tokenUrl: mock.endpoints.tokenUrl, clientId: MOCK_CLIENT_ID, scopes: ['a'] })).toEqual({ error: 'busy' });
    expect(mock.requestsTo('/authorize')).toHaveLength(1);
    r.service.cancel();
    expect((await first).result).toMatchObject({ code: 'cancelled' });
  });

  it('E2: without an app registration nothing is opened or contacted', async () => {
    r = await rig(mock, { settings: settingsWith({ integrations: {} }) });
    expect((await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY })).result).toMatchObject({ ok: false, code: 'no-client-id' });
    expect((await r.service.connectMailbox({ provider: 'microsoft', features: READ_ONLY })).result).toMatchObject({ ok: false, code: 'no-client-id' });
    expect(mock.requests).toEqual([]);
    expect(r.opened).toEqual([]);
  });

  it('E2: when secure storage is not available the sign-in does not even start', async () => {
    r = await rig(mock);
    r.cipher.up = false;
    expect((await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY })).result).toMatchObject({ ok: false, code: 'vault-unavailable' });
    expect(mock.requests).toEqual([]);
  });

  it('E2: every failure has one sentence that says what to do next', () => {
    for (const [code, text] of Object.entries(OAUTH_FAILURE_COPY)) {
      expect(text.length, code).toBeGreaterThan(40);
      expect(text, code).not.toMatch(/OAuth|PKCE|token|scope|redirect/i);
    }
  });
});

describe('P-324 an account is linked only when the provider vouches for the address', () => {
  it('P-324: a Google address that is not verified is not linked, and the sign-in just made is withdrawn', async () => {
    r = await rig(mock);
    mock.account.emailVerified = false;
    const out = await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    expect(out).toEqual({ result: { ok: false, code: 'unverified-address', message: OAUTH_FAILURE_COPY['unverified-address'] } });
    expect(mock.revoked).toHaveLength(1);
    expect(mock.liveRefreshTokens()).toEqual([]);
  });

  it('P-324: "verified" must be exactly true; the word "true" or a missing flag is not enough', async () => {
    r = await rig(mock);
    (mock.account as { emailVerified: unknown }).emailVerified = 'true';
    expect((await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY })).result).toMatchObject({ code: 'unverified-address' });
    (mock.account as { emailVerified: unknown }).emailVerified = undefined;
    expect((await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY })).result).toMatchObject({ code: 'unverified-address' });
  });

  it('P-324: the address comes from the provider, lower-cased, never from the page', async () => {
    r = await rig(mock);
    mock.account.email = 'Owner.Name@Shop.Example';
    const out = await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    expect(out.result).toMatchObject({ ok: true, address: 'owner.name@shop.example' });
  });

  it('P-324: Microsoft: the address is the directory\'s own record (mail, else the sign-in name); a guest sign-in name is not a mailbox', async () => {
    r = await rig(mock);
    const first = await r.service.connectMailbox({ provider: 'microsoft', features: READ_ONLY });
    expect(first.result).toMatchObject({ ok: true, address: 'owner@shop.example' });
    expect(first.mailbox?.provider).toBe('microsoft');
    const authorize = mock.requestsTo('/authorize')[0];
    expect(authorize?.query.scope?.split(' ')).toEqual(expect.arrayContaining(['offline_access', 'openid', 'email', 'https://graph.microsoft.com/Mail.Read']));
    expect(authorize?.query.access_type).toBeUndefined();

    mock.account.mail = null;
    mock.account.userPrincipalName = 'second@shop.example';
    expect((await r.service.connectMailbox({ provider: 'microsoft', features: READ_ONLY })).result).toMatchObject({ ok: true, address: 'second@shop.example' });

    mock.account.userPrincipalName = 'guest_other.example#EXT#@shop.onmicrosoft.example';
    expect((await r.service.connectMailbox({ provider: 'microsoft', features: READ_ONLY })).result).toMatchObject({ ok: false, code: 'unverified-address' });
    // Microsoft offers no address to withdraw a sign-in at.
    expect(mock.requestsTo('/revoke')).toEqual([]);
  });
});

describe('scopes widen only by a new consent (E1, E2)', () => {
  const G = 'https://www.googleapis.com/auth/';
  const M = 'https://graph.microsoft.com/';

  it('asks for the least each feature needs', () => {
    expect(scopesFor('google', READ_ONLY)).toEqual(['openid', 'email', `${G}gmail.readonly`]);
    expect(scopesFor('google', { organise: true, send: false, calendar: false })).toEqual(['openid', 'email', `${G}gmail.modify`]);
    expect(scopesFor('google', { organise: false, send: true, calendar: false })).toEqual(['openid', 'email', `${G}gmail.readonly`, `${G}gmail.send`]);
    expect(scopesFor('google', { organise: false, send: false, calendar: true })).toEqual(['openid', 'email', `${G}gmail.readonly`, `${G}calendar.events`]);
    expect(scopesFor('microsoft', READ_ONLY)).toEqual(['openid', 'email', 'offline_access', `${M}User.Read`, `${M}Mail.Read`]);
    expect(scopesFor('microsoft', { organise: true, send: true, calendar: true })).toEqual(['openid', 'email', 'offline_access', `${M}User.Read`, `${M}Mail.ReadWrite`, `${M}Mail.Send`, `${M}Calendars.ReadWrite`]);
    // A read-only mailbox never holds a permission to send or to change anything.
    expect(scopesFor('google', READ_ONLY).join(' ')).not.toMatch(/send|modify|calendar/);
    expect(scopesFor('microsoft', READ_ONLY).join(' ')).not.toMatch(/Send|ReadWrite|Calendars/);
  });

  it('knows when a change of features needs a new sign-in, and which granted permissions are missing', () => {
    expect(featuresWiden(READ_ONLY, { ...READ_ONLY, send: true })).toBe(true);
    expect(featuresWiden({ organise: true, send: true, calendar: true }, READ_ONLY)).toBe(false);
    expect(featuresWiden(READ_ONLY, READ_ONLY)).toBe(false);
    expect(missingScopes(scopesFor('microsoft', READ_ONLY), ['Mail.Read', 'User.Read', 'openid'])).toEqual([]);
    expect(missingScopes(scopesFor('google', { ...READ_ONLY, send: true }), [`${G}gmail.readonly`, 'openid'])).toEqual([`${G}gmail.send`]);
  });

  it('switching a feature on for a connected mailbox is a new consent for the wider list, on the same account', async () => {
    r = await rig(mock);
    const first = await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    expect(first.mailbox).toBeDefined();
    const existing = { ...first.mailbox!, label: 'Shop inbox', grants: [{ botId: 'reader', read: true, draft: false, organise: false, send: false, calendar: 'none' as const }] };
    r.settings = settingsWith({ mail: { mailboxes: [existing] } });

    const wider = await r.service.connectMailbox({ provider: 'gmail', features: { organise: false, send: true, calendar: false }, mailboxId: existing.id });
    expect(wider.result).toMatchObject({ ok: true, mailboxId: existing.id });
    const second = mock.requestsTo('/authorize')[1];
    expect(second?.query.scope).toContain('gmail.send');
    expect(second?.query.login_hint).toBe('owner@shop.example');
    // The mailbox keeps its name and who may use it; only what it was connected for changes.
    expect(wider.mailbox).toMatchObject({ id: existing.id, label: 'Shop inbox', features: { send: true }, grants: existing.grants });
    expect(wider.tokens?.scopes).toContain(`${G}gmail.send`);
  });

  it('a new consent on a different account changes nothing, and that sign-in is withdrawn', async () => {
    r = await rig(mock);
    const first = await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    r.settings = settingsWith({ mail: { mailboxes: [first.mailbox] } });
    mock.account.email = 'someone-else@shop.example';
    const out = await r.service.connectMailbox({ provider: 'gmail', features: { ...READ_ONLY, send: true }, mailboxId: first.mailbox!.id });
    expect(out.result).toMatchObject({ ok: false, code: 'exchange-failed' });
    expect(out.result.ok === false && out.result.message).toContain('different account');
    expect(out.tokens).toBeUndefined();
    expect(mock.revoked).toHaveLength(1);
    // A mailbox that is not in the list cannot be "signed in again".
    expect((await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY, mailboxId: 'gone' })).result).toMatchObject({ ok: false, code: 'exchange-failed' });
  });

  it('a permission unticked on the consent page means no mailbox, not a half-working one', async () => {
    r = await rig(mock);
    mock.grantOnly = ['openid', 'email'];
    const out = await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    expect(out.result).toMatchObject({ ok: false, code: 'denied' });
    expect(out.tokens).toBeUndefined();
    expect(mock.liveRefreshTokens()).toEqual([]);
  });

  it('a sign-in that does not let the app stay signed in is not kept', async () => {
    r = await rig(mock);
    mock.omitRefreshToken = true;
    const out = await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    expect(out.result).toMatchObject({ ok: false, code: 'exchange-failed' });
    expect(out.tokens).toBeUndefined();
  });

  it('signing the same account in again reuses its mailbox id; another account gets its own', async () => {
    r = await rig(mock);
    const first = await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    r.settings = settingsWith({ mail: { mailboxes: [first.mailbox] } });
    expect((await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY })).result).toMatchObject({ mailboxId: first.mailbox!.id });
    mock.account.email = 'second@shop.example';
    expect((await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY })).result).toMatchObject({ mailboxId: 'second-shop-example' });
  });
});

describe('token refresh and withdrawal', () => {
  const config = (m: MockOAuth) => ({ authUrl: m.endpoints.authUrl, tokenUrl: m.endpoints.tokenUrl, clientId: MOCK_CLIENT_ID, scopes: ['ignored-on-refresh'] });

  it('refresh: a new access token for the old refresh token, with no scope sent', async () => {
    r = await rig(mock);
    const { tokens } = await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    const fresh = await r.service.refresh(config(mock), tokens?.refreshToken ?? '');
    expect(fresh).toMatchObject({ accessToken: expect.stringMatching(/^at-/) as string });
    expect('accessToken' in fresh && fresh.accessToken).not.toBe(tokens?.accessToken);
    const refresh = mock.requestsTo('/token')[1];
    expect(refresh?.form).toMatchObject({ grant_type: 'refresh_token', client_id: MOCK_CLIENT_ID });
    expect(refresh?.form.scope).toBeUndefined();
  });

  it('refresh: invalid_grant is told apart from a server fault and from any other refusal', async () => {
    r = await rig(mock);
    const { tokens } = await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    const refreshToken = tokens?.refreshToken ?? '';
    mock.tokenFaults.push(503);
    expect(await r.service.refresh(config(mock), refreshToken)).toEqual({ error: 'network' });
    mock.tokenFaults.push(400);
    expect(await r.service.refresh(config(mock), refreshToken)).toEqual({ error: 'other' });
    mock.tokenFaults.push('redirect');
    expect(await r.service.refresh(config(mock), refreshToken)).toEqual({ error: 'network' });
    mock.revokeEverything();
    expect(await r.service.refresh(config(mock), refreshToken)).toEqual({ error: 'invalid_grant' });
    await mock.stop();
    expect(await r.service.refresh(config(mock), refreshToken)).toEqual({ error: 'network' });
  });

  it('refresh: two callers at the same moment make one request and share its answer', async () => {
    r = await rig(mock);
    const { tokens } = await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    mock.tokenDelayMs = 40;
    mock.rotateRefreshTokens = true;
    const [a, b] = await Promise.all([r.service.refresh(config(mock), tokens?.refreshToken ?? ''), r.service.refresh(config(mock), tokens?.refreshToken ?? '')]);
    expect(a).toEqual(b);
    expect(a).toHaveProperty('refreshToken');
    expect(mock.requestsTo('/token')).toHaveLength(2);
  });

  it('revoke: Google has an address for it; Microsoft has none, so nothing is contacted and the answer is no', async () => {
    r = await rig(mock);
    const { tokens } = await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY });
    expect(await r.service.revoke('google', tokens?.refreshToken ?? '')).toBe(true);
    expect(mock.liveRefreshTokens()).toEqual([]);
    expect(await r.service.revoke('google', 'not-a-token')).toBe(false);
    const before = mock.requests.length;
    expect(await r.service.revoke('microsoft', 'anything')).toBe(false);
    expect(mock.requests).toHaveLength(before);
  });
});

describe('a registration that came with the app, and the owner\'s own', () => {
  const OTHER_ID = '9876543210-builtinclient.apps.googleusercontent.com';
  const noOwn = (): ReturnType<typeof settingsWith> => settingsWith({ integrations: { oauth: {} } });

  it('reads what a packaging step put into the build, entry by entry, and ignores what is not a client id', () => {
    expect(parseBuiltinOAuthClients(undefined)).toEqual({});
    expect(parseBuiltinOAuthClients('nonsense')).toEqual({});
    // The example file as it is committed: empty strings, which are nothing.
    expect(parseBuiltinOAuthClients({ google: { clientId: '', clientSecret: '' }, microsoft: { clientId: '' } })).toEqual({});
    expect(parseBuiltinOAuthClients({ google: { clientId: OTHER_ID, clientSecret: 'GOCSPX-shipped' }, microsoft: { clientId: 'not-a-guid' } })).toEqual({ google: { clientId: OTHER_ID, clientSecret: 'GOCSPX-shipped' } });
    expect(parseBuiltinOAuthClients({ google: { clientId: 'https://evil.example/x' }, microsoft: { clientId: '01234567-89ab-cdef-0123-456789abcdef' } })).toEqual({ microsoft: { clientId: '01234567-89ab-cdef-0123-456789abcdef' } });
    // A secret without a usable id is not kept.
    expect(parseBuiltinOAuthClients({ google: { clientSecret: 'GOCSPX-alone' } })).toEqual({});
    expect(oauthClientSource('google', noOwn().integrations.oauth, { google: true, microsoft: false })).toBe('builtin');
    expect(oauthClientSource('microsoft', noOwn().integrations.oauth, { google: true, microsoft: false })).toBe('none');
    expect(oauthClientSource('google', settingsWith().integrations.oauth, { google: true, microsoft: true })).toBe('own');
  });

  it('with no registration of the owner\'s own, signs in with the one that came with the app, secret included', async () => {
    await mock.stop();
    mock = await startMockOAuth({ clientSecret: 'GOCSPX-shipped-with-the-app' });
    r = await rig(mock, { settings: noOwn() });
    // This build came with nothing: the owner is asked for their own, as before.
    expect(r.service.builtinAvailable()).toEqual({ google: false, microsoft: false });
    expect(r.service.clientSource('google')).toBe('none');
    expect((await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY })).result).toMatchObject({ ok: false, code: 'no-client-id' });
    await r.cleanup();

    const { createOAuthService } = await import('../../../src/main/oauth/oauthService');
    r = await rig(mock, { settings: noOwn() });
    const shipped = createOAuthService({ ...r.deps, builtinClients: { google: { clientId: MOCK_CLIENT_ID, clientSecret: 'GOCSPX-shipped-with-the-app' } } });
    expect(shipped.builtinAvailable()).toEqual({ google: true, microsoft: false });
    expect(shipped.clientSource('google')).toBe('builtin');
    expect(shipped.clientSource('microsoft')).toBe('none');
    expect((await shipped.connectMailbox({ provider: 'gmail', features: READ_ONLY })).result.ok).toBe(true);
    expect(mock.requestsTo('/authorize').at(-1)?.query.client_id).toBe(MOCK_CLIENT_ID);
    expect(mock.requestsTo('/token').at(-1)?.form.client_secret).toBe('GOCSPX-shipped-with-the-app');
    // Nothing of it was written to settings or to the vault: it stays part of the build.
    expect(JSON.stringify(r.settings)).not.toContain('GOCSPX');
    expect(JSON.stringify(r.settings)).not.toContain(MOCK_CLIENT_ID);
    expect(await r.vault.hasScopedSecret('oauthclient', 'google', oauthClientBinding('google'))).toBe(false);
    expect(await shipped.clientSecretFor('google')).toBe('GOCSPX-shipped-with-the-app');
    expect(await shipped.clientSecretFor('microsoft')).toBeNull();
  });

  it('the owner\'s own registration wins, and each secret is only ever sent with the client id it belongs to', async () => {
    await mock.stop();
    mock = await startMockOAuth({ clientSecret: 'GOCSPX-the-owners-own' });
    r = await rig(mock);
    const { createOAuthService } = await import('../../../src/main/oauth/oauthService');
    const service = createOAuthService({ ...r.deps, builtinClients: { google: { clientId: OTHER_ID, clientSecret: 'GOCSPX-shipped-with-the-app' } } });
    await r.vault.setScopedSecret('oauthclient', 'google', 'GOCSPX-the-owners-own', oauthClientBinding('google'));
    expect(service.clientSource('google')).toBe('own');
    expect((await service.connectMailbox({ provider: 'gmail', features: READ_ONLY })).result.ok).toBe(true);
    expect(mock.requestsTo('/authorize').at(-1)?.query.client_id).toBe(MOCK_CLIENT_ID);
    expect(mock.requestsTo('/token').at(-1)?.form.client_secret).toBe('GOCSPX-the-owners-own');
    expect(JSON.stringify(mock.requests)).not.toContain('GOCSPX-shipped-with-the-app');
    expect(JSON.stringify(mock.requests)).not.toContain(OTHER_ID);

    // The owner removes their client id but an old secret is still in the vault: the built-in id goes with the
    // built-in secret, never with the leftover one.
    r.settings = noOwn();
    expect(service.clientSource('google')).toBe('builtin');
    expect(service.configFor('google', READ_ONLY)?.clientId).toBe(OTHER_ID);
    expect(await service.clientSecretFor('google')).toBe('GOCSPX-shipped-with-the-app');
  });

  it('a test build can stand in for the build\'s constant, through the same check', async () => {
    r = await rig(mock, { settings: noOwn(), overrides: { endpoints: { google: mock.endpoints, microsoft: mock.microsoftEndpoints }, browser: 'fetch', builtinClients: { google: { clientId: MOCK_CLIENT_ID }, microsoft: { clientId: 'x' } } } });
    expect(r.service.builtinAvailable()).toEqual({ google: true, microsoft: false });
    expect((await r.service.connectMailbox({ provider: 'gmail', features: READ_ONLY })).result.ok).toBe(true);
  });

  it('the repository holds no client id: only an example with empty places, and the real file is kept out of it', async () => {
    const root = join(__dirname, '../../..');
    const example = JSON.parse(await readFile(join(root, 'build/oauth-clients.example.json'), 'utf8')) as unknown;
    expect(example).toEqual({ google: { clientId: '', clientSecret: '' }, microsoft: { clientId: '' } });
    expect(parseBuiltinOAuthClients(example)).toEqual({});
    expect(await readFile(join(root, '.gitignore'), 'utf8')).toMatch(/^build\/oauth-clients\.json$/m);
    // The build writes the file's content into the main bundle under one name, and only there.
    const config = await readFile(join(root, 'electron.vite.config.ts'), 'utf8');
    expect(config).toContain('__BUILTIN_OAUTH_CLIENTS__');
    expect(config).toContain('build/oauth-clients.json');
    // Nothing under src/ or build/ looks like an issued Google client id or secret.
    for (const dir of ['src', 'build']) {
      for (const entry of await readdir(join(root, dir), { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || !/\.(ts|tsx|json|md|yml|html)$/.test(entry.name) || entry.name === 'pdfCmapData.ts') continue;
        const text = await readFile(join(entry.parentPath, entry.name), 'utf8');
        expect(/\d{6,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com/.test(text), entry.name).toBe(false);
        expect(/GOCSPX-[A-Za-z0-9_-]{20,}/.test(text), entry.name).toBe(false);
      }
    }
  });
});
