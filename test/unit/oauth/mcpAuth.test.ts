/**
 * Signing in to an add-on server over the network (SEC13), against the
 * stand-in in test/fixtures/mockMcpAuth.ts. No real server or sign-in
 * service was contacted. X-47: the app never registers itself with a
 * service. X-33: PKCE, a state kept in main, tokens only in the vault.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DISCOVERY_COPY } from '../../../src/main/oauth/discovery';
import { createMcpAuth, MCP_AUTH_COPY } from '../../../src/main/oauth/mcpAuth';
import type { McpAuth } from '../../../src/main/oauth/mcpAuth';
import { isBrokerHandle } from '../../../src/shared/broker';
import type { SecretResolveRequest } from '../../../src/shared/ipc';
import { Settings } from '../../../src/shared/settings';
import { MOCK_MCP_CLIENT_ID, startMockMcpAuth } from '../../fixtures/mockMcpAuth';
import type { McpAuthVariant, MockMcpAuth } from '../../fixtures/mockMcpAuth';
import { ask, makeBroker } from '../broker/helpers';
import { rig } from './helpers';
import type { Rig } from './helpers';
import { until } from '../../fixtures/waits';

interface World {
  mock: MockMcpAuth;
  r: Rig;
  auth: McpAuth;
  clock: { now: number };
  logs: string[];
  fetched: string[];
  vaultFile(): Promise<string>;
  issuerInSettings(): string | undefined;
}

const worlds: World[] = [];

const serverSettings = (mock: MockMcpAuth, transport: Record<string, unknown> = {}, mcp: Record<string, unknown> = {}): Settings =>
  Settings.parse({ mcp: { servers: [{ id: 'remote', label: 'Remote', transport: { kind: 'http', url: mock.url, auth: 'oauth', oauthClientId: MOCK_MCP_CLIENT_ID, ...transport } }], ...mcp } });

async function world(variant: McpAuthVariant = 'ok', options: { transport?: Record<string, unknown>; mcp?: Record<string, unknown>; allowLoopback?: boolean } = {}): Promise<World> {
  const mock = await startMockMcpAuth({ variant });
  const clock = { now: Date.now() };
  const logs: string[] = [];
  const fetched: string[] = [];
  const r = await rig(null, { overrides: { browser: 'fetch' }, now: () => new Date(clock.now), timeouts: { callbackMs: 1500, requestMs: 3000 } });
  r.settings = serverSettings(mock, options.transport, options.mcp);
  const auth = createMcpAuth({
    settings: () => r.settings,
    updateSettings: (change) => {
      r.settings = Settings.parse(change(r.settings));
      return Promise.resolve(r.settings);
    },
    vault: r.vault,
    oauth: r.service,
    fetch: (input, init) => (fetched.push(String(input)), fetch(input, init)),
    allowLoopback: options.allowLoopback ?? true,
    audit: r.deps.audit,
    now: () => new Date(clock.now),
    log: (message) => void logs.push(message),
  });
  const w: World = {
    mock,
    r,
    auth,
    clock,
    logs,
    fetched,
    vaultFile: () => readFile(join(r.dir, 'vault.json'), 'utf8').catch(() => ''),
    issuerInSettings: () => {
      const transport = r.settings.mcp.servers[0]?.transport;
      return transport?.kind === 'http' ? transport.oauthIssuer : undefined;
    },
  };
  worlds.push(w);
  return w;
}

afterEach(async () => {
  for (const w of worlds.splice(0)) {
    await w.mock.stop();
    await w.r.cleanup();
  }
});

const refreshes = (mock: MockMcpAuth): number => mock.requestsTo('issuer', '/token').filter((request) => request.form['grant_type'] === 'refresh_token').length;

describe('signing in to an add-on server (SEC13)', () => {
  it('signs in with the owner\'s own client id: PKCE, the resource on both steps, the service checked by name', async () => {
    const w = await world();
    expect(await w.auth.status('remote')).toEqual({ id: 'remote', needed: true, signedIn: false });
    expect(await w.auth.signIn('remote')).toEqual({ ok: true });

    const authorize = w.mock.requestsTo('issuer', '/authorize')[0];
    expect(authorize?.query).toMatchObject({ client_id: MOCK_MCP_CLIENT_ID, response_type: 'code', code_challenge_method: 'S256', resource: w.mock.url, scope: 'tools.read' });
    expect(authorize?.query['redirect_uri']).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
    expect(authorize?.query['state']?.length).toBeGreaterThanOrEqual(32);
    const exchange = w.mock.requestsTo('issuer', '/token')[0];
    expect(exchange?.form).toMatchObject({ grant_type: 'authorization_code', client_id: MOCK_MCP_CLIENT_ID, resource: w.mock.url });
    expect(exchange?.form['code_verifier']).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/);
    expect(exchange?.form['client_secret']).toBeUndefined();
    expect(exchange?.status).toBe(200);
    // Nothing was ever sent to a registration address (X-47).
    expect(w.mock.requestsTo('issuer', '/register')).toHaveLength(0);

    // The service the tokens came from is written into settings; the tokens are not.
    expect(w.issuerInSettings()).toBe(w.mock.issuer);
    const status = await w.auth.status('remote');
    expect(status).toMatchObject({ id: 'remote', needed: true, signedIn: true, issuer: w.mock.issuer });
    const token = (await w.auth.accessToken('remote')) ?? '';
    expect(w.mock.liveAccessTokens()).toContain(token);
    const everythingElse = JSON.stringify([w.r.settings, w.r.audit, w.logs, status]);
    expect(everythingElse).not.toContain(token);
    expect(everythingElse).not.toMatch(/\brt-\d+-[0-9a-f]{24}\b/);
    const file = await w.vaultFile();
    expect(file).toContain('mcpoauth:remote');
    expect(file).not.toContain(token);
    expect(w.r.vault.releasedValues()).toContain(token);
    expect(w.r.audit.some((entry) => entry.kind === 'mcp' && entry.status === 'signed-in')).toBe(true);
    // The token went to the server's own address and to the token address, and nowhere else.
    expect(w.mock.requests.filter((request) => request.authorization !== undefined).every((request) => request.at === 'server' && request.path === '/mcp')).toBe(true);
  });

  it('without an id of its own the app names its metadata document, where the service takes those', async () => {
    const w = await world('ok', { transport: { oauthClientId: undefined }, mcp: { clientMetadataUrl: 'https://app.example/waivebot-client.json' } });
    w.mock.acceptedMetadataUrl = 'https://app.example/waivebot-client.json';
    expect(await w.auth.signIn('remote')).toEqual({ ok: true });
    expect(w.mock.requestsTo('issuer', '/authorize')[0]?.query['client_id']).toBe('https://app.example/waivebot-client.json');
    expect(w.mock.requestsTo('issuer', '/register')).toHaveLength(0);
  });

  it('a service that offers only dynamic registration gets one plain sentence and no request (X-47)', async () => {
    for (const mcp of [{}, { clientMetadataUrl: 'https://app.example/waivebot-client.json' }]) {
      const w = await world('dcr-only', { transport: { oauthClientId: undefined }, mcp });
      expect(await w.auth.signIn('remote')).toEqual({ ok: false, message: MCP_AUTH_COPY.noClientId });
      expect(w.mock.requestsTo('issuer', '/register')).toHaveLength(0);
      expect(w.mock.requestsTo('issuer', '/authorize')).toHaveLength(0);
      expect(w.fetched.some((url) => /register/.test(url))).toBe(false);
      expect(await w.vaultFile()).toBe('');
      expect(w.issuerInSettings()).toBeUndefined();
      expect(await w.auth.status('remote')).toEqual({ id: 'remote', needed: true, signedIn: false, message: MCP_AUTH_COPY.noClientId });
    }
  });

  it('every faulty server or service ends with a plain message, no token stored and nothing written to settings', async () => {
    const cases: [McpAuthVariant, string, (w: World) => void][] = [
      ['wrong-iss', MCP_AUTH_COPY.issuer, (w) => expect(w.mock.requestsTo('issuer', '/token')).toHaveLength(0)],
      ['missing-iss', MCP_AUTH_COPY.issuer, (w) => expect(w.mock.requestsTo('issuer', '/token')).toHaveLength(0)],
      ['no-s256', MCP_AUTH_COPY.noPkce, (w) => expect(w.mock.requestsTo('issuer', '/authorize')).toHaveLength(0)],
      ['other-resource', DISCOVERY_COPY.otherResource, (w) => expect(w.mock.requests.filter((request) => request.at === 'issuer')).toHaveLength(0)],
      ['metadata-redirects', DISCOVERY_COPY.redirected, (w) => expect(w.fetched.every((url) => url.startsWith(w.mock.origin))).toBe(true)],
      [
        'other-audience',
        MCP_AUTH_COPY.notAccepted,
        (w) => {
          // The access that was handed out is withdrawn again, so nothing is left signed in at the service.
          expect(w.mock.revoked).toHaveLength(1);
          expect(w.mock.liveAccessTokens()).toHaveLength(0);
        },
      ],
    ];
    for (const [variant, message, also] of cases) {
      const w = await world(variant);
      expect(await w.auth.signIn('remote'), variant).toEqual({ ok: false, message });
      also(w);
      expect(await w.vaultFile(), variant).toBe('');
      expect(w.issuerInSettings(), variant).toBeUndefined();
      expect(await w.auth.accessToken('remote'), variant).toBeNull();
      expect(await w.auth.status('remote'), variant).toEqual({ id: 'remote', needed: true, signedIn: false, message });
      expect(w.mock.requestsTo('issuer', '/register'), variant).toHaveLength(0);
      expect(w.r.audit.some((entry) => entry.kind === 'mcp' && entry.status === 'failed'), variant).toBe(true);
    }
  });

  it('an answer with a state the app never issued is thrown away before any code is exchanged', async () => {
    const w = await world();
    w.mock.answerWithForeignState = true;
    expect(await w.auth.signIn('remote')).toEqual({ ok: false, message: MCP_AUTH_COPY.state });
    expect(w.mock.requestsTo('issuer', '/token')).toHaveLength(0);
    expect(await w.vaultFile()).toBe('');
    // The next sign-in starts clean.
    w.mock.answerWithForeignState = false;
    expect(await w.auth.signIn('remote')).toEqual({ ok: true });
  });

  it('refuses a server that is not set to sign in, an address on plain http outside a test build, and a missing vault', async () => {
    const w = await world();
    expect(await w.auth.signIn('nope')).toEqual({ ok: false, message: MCP_AUTH_COPY.notOAuth });
    expect(await w.auth.status('nope')).toEqual({ id: 'nope', needed: false, signedIn: false });
    w.r.settings = serverSettings(w.mock, { auth: 'bearer', oauthClientId: undefined });
    expect(await w.auth.signIn('remote')).toEqual({ ok: false, message: MCP_AUTH_COPY.notOAuth });
    expect(await w.auth.accessToken('remote')).toBeNull();

    const strict = await world('ok', { allowLoopback: false });
    expect(await strict.auth.signIn('remote')).toEqual({ ok: false, message: MCP_AUTH_COPY.address });
    expect(strict.mock.requests).toHaveLength(0);

    const noVault = await world();
    noVault.r.cipher.up = false;
    expect(await noVault.auth.signIn('remote')).toEqual({ ok: false, message: MCP_AUTH_COPY.vault });
    expect(noVault.mock.requests).toHaveLength(0);
  });

  it('renews when less than two minutes remain, once for callers at the same moment, with the resource, and keeps a rotated refresh token', async () => {
    const w = await world();
    w.mock.rotateRefreshTokens = true;
    await w.auth.signIn('remote');
    const first = await w.auth.accessToken('remote');

    w.clock.now += (3600 - 180) * 1000;
    expect(await w.auth.accessToken('remote')).toBe(first);
    expect(refreshes(w.mock)).toBe(0);

    w.clock.now += 90 * 1000;
    w.mock.tokenDelayMs = 80;
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => w.auth.accessToken('remote')));
    expect(new Set(results).size).toBe(1);
    expect(results[0]).not.toBe(first);
    expect(refreshes(w.mock)).toBe(1);
    expect(w.mock.requestsTo('issuer', '/token').at(-1)?.form).toMatchObject({ grant_type: 'refresh_token', resource: w.mock.url, client_id: MOCK_MCP_CLIENT_ID });
    expect(w.mock.liveAccessTokens()).toContain(results[0]);

    w.clock.now += 3600 * 1000;
    w.mock.tokenDelayMs = 0;
    const third = await w.auth.accessToken('remote');
    expect(third).not.toBeNull();
    expect(third).not.toBe(results[0]);
    expect(refreshes(w.mock)).toBe(2);
  });

  it('"invalid_grant" ends the sign-in: nothing is released, the status says to sign in again, and signing in again works', async () => {
    const w = await world();
    await w.auth.signIn('remote');
    w.clock.now += 3600 * 1000;
    w.mock.revokeEverything();
    expect(await w.auth.accessToken('remote')).toBeNull();
    expect(await w.auth.status('remote')).toEqual({ id: 'remote', needed: true, signedIn: false, message: MCP_AUTH_COPY.lapsed });
    expect(await w.vaultFile()).not.toContain('mcpoauth:remote');
    expect(await w.auth.signIn('remote')).toEqual({ ok: true });
    expect(await w.auth.accessToken('remote')).not.toBeNull();
  });

  it('when the server later names another sign-in service, the saved refresh token is not sent anywhere', async () => {
    const w = await world();
    await w.auth.signIn('remote');
    const other = await startMockMcpAuth();
    try {
      w.mock.nowNamesIssuer = other.issuer;
      w.clock.now += 3600 * 1000;
      expect(await w.auth.accessToken('remote')).toBeNull();
      expect(refreshes(w.mock)).toBe(0);
      expect(other.requestsTo('issuer', '/token')).toHaveLength(0);
      expect((await w.auth.status('remote')).signedIn).toBe(true);
      // The server goes back to naming its own service: the sign-in is used again.
      w.mock.nowNamesIssuer = null;
      expect(await w.auth.accessToken('remote')).not.toBeNull();
    } finally {
      await other.stop();
    }
  });

  it('tokens are bound to the server\'s address and the service: changing either in settings releases nothing', async () => {
    const w = await world();
    await w.auth.signIn('remote');
    const signedIn = w.r.settings;
    expect(await w.auth.accessToken('remote')).not.toBeNull();
    const changes: Record<string, unknown>[] = [
      { url: 'https://mcp.elsewhere.example/mcp' },
      // The same origin, another path: the binding alone would let this through; the saved address does not.
      { url: `${w.mock.origin}/other` },
      { oauthIssuer: 'https://id.elsewhere.example' },
      { oauthIssuer: undefined },
    ];
    for (const change of changes) {
      w.r.settings = serverSettings(w.mock, { oauthIssuer: w.mock.issuer, ...change });
      expect(await w.auth.accessToken('remote'), JSON.stringify(change)).toBeNull();
      expect((await w.auth.status('remote')).signedIn, JSON.stringify(change)).toBe(false);
    }
    expect(refreshes(w.mock)).toBe(0);
    w.r.settings = signedIn;
    expect(await w.auth.accessToken('remote')).not.toBeNull();
  });

  it('the token reaches the host only as a handle, good for the server\'s own origin and refused anywhere else', async () => {
    const w = await world();
    await w.auth.signIn('remote');
    const token = (await w.auth.accessToken('remote')) ?? '';
    const broker = makeBroker({ fetch: (input, init) => fetch(input, init) }).broker;
    const request = { type: 'secret.resolve', requestId: 'q', via: 'broker', scope: 'service', kind: 'mcp', id: 'remote' } as SecretResolveRequest;
    const handle = broker.wrap(request, token, w.r.settings) ?? '';
    expect(isBrokerHandle(handle)).toBe(true);
    expect(handle).not.toContain(token);

    const good = await ask(broker, { url: w.mock.url, headers: { authorization: `Bearer ${handle}` } });
    // GET is not offered by the stand-in (405), but it was let in: the real token arrived.
    expect(good.head).toMatchObject({ ok: true, status: 405 });
    expect(w.mock.requestsTo('server', '/mcp').at(-1)?.authorization).toBe(`Bearer ${token}`);

    const before = w.mock.requests.length;
    const bad = await ask(broker, { url: `${w.mock.issuer}/token`, method: 'POST', headers: { authorization: `Bearer ${handle}` } });
    expect(bad.head).toMatchObject({ ok: false, error: 'refused-destination' });
    expect(w.mock.requests).toHaveLength(before);
  });

  it('signing out withdraws the sign-in at the service, deletes the tokens and clears the recorded service', async () => {
    const w = await world();
    await w.auth.signIn('remote');
    await w.auth.signOut('remote');
    expect(w.mock.revoked).toHaveLength(1);
    expect(w.mock.liveAccessTokens()).toHaveLength(0);
    expect(await w.vaultFile()).not.toContain('mcpoauth:remote');
    expect(w.issuerInSettings()).toBeUndefined();
    expect(await w.auth.status('remote')).toEqual({ id: 'remote', needed: true, signedIn: false });
    expect(await w.auth.accessToken('remote')).toBeNull();
  });

  it('a sign-in page nobody answers ends by Cancel with nothing stored', async () => {
    const w = await world();
    // The service refuses the authorize request (a wrong client id), so no redirect ever comes back.
    w.r.settings = serverSettings(w.mock, { oauthClientId: 'unknown-client' });
    const asked = w.mock.requestsTo('issuer', '/authorize').length;
    const waiting = w.auth.signIn('remote');
    // Cancel means something once the page is open, which is when the service has been asked for it: wait for
    // that request, not for a fifth of a second.
    await until(() => w.mock.requestsTo('issuer', '/authorize').length > asked, 'the sign-in page to be asked for');
    w.auth.cancel();
    expect(await waiting).toEqual({ ok: false, message: MCP_AUTH_COPY.cancelled });
    expect(await w.vaultFile()).toBe('');
  });
});
