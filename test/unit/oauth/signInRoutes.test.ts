/**
 * Sign in with ChatGPT (S8), against a stand-in programme on this computer.
 * Nothing here was run against OpenAI. X-37: one route, no built-in client
 * id or address, no other vendor. X-33: PKCE, a state kept in main, a
 * loopback redirect, tokens only in the vault.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createElement } from 'react';
import type { FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSignInRoutes, SIGNIN_COPY, withoutSignInProvider, withSignInProvider } from '../../../src/main/oauth/signInRoutes';
import type { SignInRoutes } from '../../../src/main/oauth/signInRoutes';
import * as page from '../../../src/renderer/src/features/signin/model';
import type { SecretResolveRequest } from '../../../src/shared/ipc';
import { Settings } from '../../../src/shared/settings';
import { isForbiddenSignInHost, SIGNIN_FORBIDDEN_HOSTS, SignInRouteId, SignInRouteSettings, SignInSettings } from '../../../src/shared/signin';
import { isBrokerHandle } from '../../../src/shared/broker';
import { startMockSignIn } from '../../fixtures/mockSignIn';
import type { MockSignIn } from '../../fixtures/mockSignIn';
import { ask, makeBroker } from '../broker/helpers';
import { rig } from './helpers';
import type { Rig } from './helpers';
import { until } from '../../fixtures/waits';

/** The components are .tsx files, which the type check of the tests does not compile; they are loaded by path at run time. */
const FEATURE = '../../../src/renderer/src/features/signin';

const SRC = join(__dirname, '..', '..', '..', 'src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx|json|html|css|mjs)$/.test(name) ? [full] : [];
  });
}

describe('which subscription sign-ins exist at all (S8, X-37)', () => {
  it('there is exactly one route, and it has nothing built in: no client id, no address, off', () => {
    expect(SignInRouteId.options).toEqual(['chatgpt']);
    expect(Object.keys(SignInSettings.parse({}))).toEqual(['chatgpt']);
    expect(SignInRouteSettings.parse({})).toEqual({ enabled: false, adapter: 'openai-responses', scopes: [] });
    expect(Settings.parse({}).providers.some((provider) => provider.signIn !== undefined)).toBe(false);
  });

  it('no other product\'s client id and no sign-in address of any vendor is anywhere in the source', () => {
    // The shapes client ids of well-known sign-in programmes take. A UUID covers the ids of several coding tools.
    const shapes: [string, RegExp][] = [
      ['a UUID', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
      ['an "app_" client id', /\bapp_[A-Za-z0-9]{16,}\b/],
      ['a Google client id', /\b\d{6,}-[a-z0-9]+\.apps\.googleusercontent\.com\b/],
      ['a GitHub app client id', /\b(Iv1\.[0-9a-f]{16}|Iv23[A-Za-z0-9]{16}|Ov23[A-Za-z0-9]{16})\b/],
      ['a ChatGPT sign-in address', /auth\.openai\.com|auth0\.openai\.com|chatgpt\.com\/backend-api/i],
      ['a Claude sign-in address', /claude\.ai\/oauth|console\.anthropic\.com\/(v1\/)?oauth|platform\.claude\.com\/oauth/i],
      ['a Gemini sign-in address', /cloudcode-pa\.googleapis\.com|codeassist\.google\.com/i],
    ];
    const found: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, 'utf8');
      for (const [what, shape] of shapes) if (shape.test(text)) found.push(`${file.slice(SRC.length + 1)}: ${what}`);
    }
    expect(found).toEqual([]);
  });

  it('a sign-in may never point at Anthropic, Google, xAI or any name under them, in any field', () => {
    expect(SIGNIN_FORBIDDEN_HOSTS).toEqual(expect.arrayContaining(['anthropic.com', 'claude.ai', 'claude.com', 'accounts.google.com', 'gemini.google.com', 'x.ai']));
    for (const host of ['anthropic.com', 'console.anthropic.com', 'CLAUDE.AI', 'api.claude.com.', 'accounts.google.com', 'gemini.google.com', 'api.x.ai']) expect(isForbiddenSignInHost(host)).toBe(true);
    for (const host of ['notanthropic.com', 'x.ai.example.com', 'example.com']) expect(isForbiddenSignInHost(host)).toBe(false);
    const good = { enabled: true, clientId: 'c', authUrl: 'https://id.example/authorize', tokenUrl: 'https://id.example/token', apiBaseUrl: 'https://api.example/v1' };
    expect(SignInRouteSettings.safeParse(good).success).toBe(true);
    for (const field of ['authUrl', 'tokenUrl', 'revokeUrl', 'apiBaseUrl']) {
      for (const bad of ['https://claude.ai/oauth/authorize', 'https://console.anthropic.com/x', 'https://accounts.google.com/o/oauth2/v2/auth', 'https://api.x.ai/v1', 'http://id.example/authorize']) {
        expect(SignInRouteSettings.safeParse({ ...good, [field]: bad }).success, `${field} ${bad}`).toBe(false);
      }
    }
  });
});

describe('Sign in with ChatGPT against the stand-in (S8, X-33)', () => {
  let mock: MockSignIn;
  let r: Rig;
  let routes: SignInRoutes;
  let clock: { now: number };
  let revokedFile: string;
  let logs: string[];

  const settingsFor = (route: Record<string, unknown>, extra: Record<string, unknown> = {}): Settings => Settings.parse({ integrations: { signIn: { chatgpt: route } }, ...extra });

  const build = (over: { allowLoopback?: boolean; withSettingsWriter?: boolean } = {}): SignInRoutes =>
    createSignInRoutes({
      settings: () => r.settings,
      ...(over.withSettingsWriter === false
        ? {}
        : {
            updateSettings: (change) => {
              r.settings = Settings.parse(change(r.settings));
              return Promise.resolve(r.settings);
            },
          }),
      vault: r.vault,
      oauth: r.service,
      fetch: r.deps.fetch,
      allowLoopback: over.allowLoopback ?? true,
      revokedFile,
      audit: r.deps.audit,
      now: () => new Date(clock.now),
      log: (message) => void logs.push(message),
    });

  const vaultFile = async (): Promise<string> => readFile(join(r.dir, 'vault.json'), 'utf8').catch(() => '');

  beforeEach(async () => {
    mock = await startMockSignIn();
    clock = { now: Date.now() };
    logs = [];
    r = await rig(null, { overrides: { browser: 'fetch' }, now: () => new Date(clock.now), timeouts: { callbackMs: 1500, requestMs: 3000 } });
    r.settings = settingsFor(mock.routeSettings());
    revokedFile = join(r.dir, 'signin', 'revoked.json');
    routes = build();
  });
  afterEach(async () => {
    await mock.stop();
    await r.cleanup();
  });

  it('a route that is not filled in or not switched on cannot be used, and says what it needs', async () => {
    for (const route of [{}, { ...mock.routeSettings(), enabled: false }, { ...mock.routeSettings(), clientId: undefined }, { ...mock.routeSettings(), apiBaseUrl: undefined }]) {
      r.settings = settingsFor(route);
      expect(await routes.status('chatgpt')).toEqual({ route: 'chatgpt', configured: false, signedIn: false, disabledReason: SIGNIN_COPY.notConfigured });
      expect(await routes.start('chatgpt')).toEqual({ ok: false, code: 'not-configured', message: SIGNIN_COPY.notConfigured });
      expect(await routes.accessToken('chatgpt')).toBeNull();
    }
    expect(mock.oauth.requests).toHaveLength(0);
    expect(await vaultFile()).toBe('');
  });

  it('signs in with PKCE and a state, stores the tokens in the vault only, and adds one provider entry', async () => {
    expect(await routes.status('chatgpt')).toEqual({ route: 'chatgpt', configured: true, signedIn: false });
    expect(await routes.start('chatgpt')).toEqual({ ok: true });

    const authorize = mock.oauth.requestsTo('/authorize')[0];
    expect(authorize?.query).toMatchObject({ client_id: 'owner-enrolled-client-id', response_type: 'code', code_challenge_method: 'S256', scope: 'model.use' });
    expect(authorize?.query['redirect_uri']).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
    expect(authorize?.query['state']?.length).toBeGreaterThanOrEqual(32);
    const exchange = mock.oauth.requestsTo('/token')[0];
    expect(exchange?.form['code_verifier']).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/);
    // A public client: nothing but what the owner entered is sent.
    expect(exchange?.form['client_secret']).toBeUndefined();

    const status = await routes.status('chatgpt');
    expect(status).toMatchObject({ route: 'chatgpt', configured: true, signedIn: true });
    expect(Date.parse(status.expiresAt ?? '')).toBeGreaterThan(clock.now);

    const provider = r.settings.providers.find((entry) => entry.id === 'chatgpt');
    expect(provider).toMatchObject({ id: 'chatgpt', signIn: 'chatgpt', adapter: 'openai-responses', auth: 'bearer', baseUrl: `${mock.apiOrigin}/v1`, local: false, extraKeyIds: [] });
    expect(r.settings.providers.filter((entry) => entry.signIn === 'chatgpt')).toHaveLength(1);

    // Tokens exist in exactly one place: the vault file, enciphered. Not in settings, not in the audit log, not in a log line.
    const token = await routes.accessToken('chatgpt');
    const refresh = mock.oauth.liveRefreshTokens()[0] ?? 'none';
    expect(token).toMatch(/^at-/);
    const everythingElse = JSON.stringify([r.settings, r.audit, logs]);
    expect(everythingElse).not.toContain(token);
    expect(everythingElse).not.toContain(refresh);
    const file = await vaultFile();
    expect(file).toContain('signin:chatgpt');
    expect(file).not.toContain(token);
    expect(file).not.toContain(refresh);
    expect(r.vault.releasedValues()).toEqual(expect.arrayContaining([token, refresh]));
    expect(r.audit.some((entry) => entry.kind === 'signin' && entry.status === 'signed-in')).toBe(true);

    // Signing in a second time brings the one entry in line; it never adds another.
    r.settings = settingsFor(mock.routeSettings(), { providers: r.settings.providers });
    expect(await routes.start('chatgpt')).toEqual({ ok: true });
    expect(r.settings.providers.filter((entry) => entry.id === 'chatgpt')).toHaveLength(1);
  });

  it('a denied consent, a foreign state, a cancelled or unanswered page and a failed exchange each end with a plain message and nothing stored', async () => {
    const attempts: [() => void, string, string][] = [
      [() => void (mock.oauth.mode = 'deny'), 'refused', SIGNIN_COPY.denied],
      [() => void (mock.oauth.mode = 'wrong-state'), 'failed', SIGNIN_COPY.state],
      [() => void (mock.oauth.mode = 'never-answer'), 'failed', SIGNIN_COPY.timeout],
      [() => void ((mock.oauth.mode = 'approve'), (mock.oauth.tokenFaults = [400])), 'failed', SIGNIN_COPY.failed],
      [() => void ((mock.oauth.mode = 'approve'), (mock.oauth.tokenFaults = ['redirect'])), 'failed', SIGNIN_COPY.failed],
    ];
    for (const [arrange, code, message] of attempts) {
      arrange();
      expect(await routes.start('chatgpt')).toEqual({ ok: false, code, message });
      expect(await routes.status('chatgpt')).toMatchObject({ signedIn: false });
      expect(await vaultFile()).toBe('');
      expect(r.settings.providers).toHaveLength(0);
    }
    // Cancel while the page is open.
    mock.oauth.mode = 'never-answer';
    const asked = mock.oauth.requestsTo('/authorize').length;
    const waiting = routes.start('chatgpt');
    // Cancel means something once the page is open, which is when the service has been asked for it: wait for
    // that request, not for a tenth of a second (a Cancel that comes before it is not heard, and the page would
    // then run into its own time limit).
    await until(() => mock.oauth.requestsTo('/authorize').length > asked, 'the sign-in page to be asked for');
    routes.cancel();
    expect(await waiting).toEqual({ ok: false, code: 'cancelled', message: SIGNIN_COPY.cancelled });
    expect(await vaultFile()).toBe('');
  });

  it('a replayed answer is refused: the state is single use and the port is closed', async () => {
    let callback = '';
    const watching: typeof fetch = async (input, init) => {
      const url = String(input);
      if (/\/oauth\/callback\?/.test(url)) callback = url;
      return fetch(input, init);
    };
    const first = await rig(null, { overrides: { browser: 'fetch' }, settings: r.settings, timeouts: { callbackMs: 1500 } });
    try {
      first.deps.fetch = watching;
      // The rig built its service before the fetch was swapped; build one that sees the watcher.
      const { createOAuthService } = await import('../../../src/main/oauth/oauthService');
      const service = createOAuthService(first.deps);
      const own = createSignInRoutes({ settings: () => r.settings, vault: first.vault, oauth: service, fetch, allowLoopback: true, revokedFile, audit: first.deps.audit, now: () => new Date(), log: () => undefined });
      expect(await own.start('chatgpt')).toEqual({ ok: true });
      expect(callback).toMatch(/code=/);
      const exchanges = mock.oauth.requestsTo('/token').length;
      // The same answer, sent again: nobody is listening any more, and no second exchange happens.
      await expect(fetch(callback)).rejects.toThrow();
      expect(mock.oauth.requestsTo('/token')).toHaveLength(exchanges);
    } finally {
      await first.cleanup();
    }
  });

  it('refreshes when less than two minutes remain, once for callers at the same moment, and keeps a rotated refresh token', async () => {
    mock.oauth.rotateRefreshTokens = true;
    await routes.start('chatgpt');
    const first = await routes.accessToken('chatgpt');
    const tokenCalls = (): number => mock.oauth.requestsTo('/token').filter((request) => request.form['grant_type'] === 'refresh_token').length;

    // Three minutes left: used as it is.
    clock.now += (3600 - 180) * 1000;
    expect(await routes.accessToken('chatgpt')).toBe(first);
    expect(tokenCalls()).toBe(0);

    // Ninety seconds left: renewed, and five callers share one request.
    clock.now += 90 * 1000;
    mock.oauth.tokenDelayMs = 80;
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => routes.accessToken('chatgpt')));
    expect(new Set(results).size).toBe(1);
    expect(results[0]).not.toBe(first);
    expect(results[0]).toMatch(/^at-/);
    expect(tokenCalls()).toBe(1);
    expect(mock.oauth.requestsTo('/token').at(-1)?.form['client_secret']).toBeUndefined();

    // The rotated refresh token was saved: the next renewal works too.
    clock.now += 3600 * 1000;
    mock.oauth.tokenDelayMs = 0;
    const third = await routes.accessToken('chatgpt');
    expect(third).toMatch(/^at-/);
    expect(third).not.toBe(results[0]);
    expect(tokenCalls()).toBe(2);
  });

  it('a service that is down keeps the sign-in; "invalid_grant" ends it and the owner is not signed in', async () => {
    await routes.start('chatgpt');
    clock.now += 3600 * 1000;
    mock.oauth.tokenFaults = [503];
    expect(await routes.accessToken('chatgpt')).toBeNull();
    expect(await routes.status('chatgpt')).toMatchObject({ signedIn: true });

    mock.oauth.revokeEverything();
    expect(await routes.accessToken('chatgpt')).toBeNull();
    expect(await routes.status('chatgpt')).toMatchObject({ configured: true, signedIn: false });
    expect(await vaultFile()).not.toContain('signin:chatgpt');
    // Nothing is asked of the service again until the owner signs in.
    const calls = mock.oauth.requests.length;
    expect(await routes.accessToken('chatgpt')).toBeNull();
    expect(mock.oauth.requests).toHaveLength(calls);
  });

  it('tokens are bound to the client id and the addresses: changing any of them in settings releases nothing', async () => {
    await routes.start('chatgpt');
    const signedIn = r.settings;
    expect(await routes.accessToken('chatgpt')).toMatch(/^at-/);
    for (const change of [{ clientId: 'another-client' }, { apiBaseUrl: 'https://api.elsewhere.example/v1' }, { tokenUrl: 'https://id.elsewhere.example/token' }, { authUrl: 'https://id.elsewhere.example/authorize' }, { revokeUrl: 'https://id.elsewhere.example/revoke' }, { enabled: false }]) {
      r.settings = settingsFor({ ...mock.routeSettings(), ...change });
      expect(await routes.accessToken('chatgpt'), JSON.stringify(change)).toBeNull();
      expect((await routes.status('chatgpt')).signedIn).toBe(false);
    }
    r.settings = signedIn;
    expect(await routes.accessToken('chatgpt')).toMatch(/^at-/);
  });

  it('sign-in addresses on this computer are refused outside a test build', async () => {
    const strict = build({ allowLoopback: false });
    expect(await strict.start('chatgpt')).toEqual({ ok: false, code: 'refused', message: SIGNIN_COPY.address });
    expect(await strict.status('chatgpt')).toMatchObject({ configured: false, disabledReason: SIGNIN_COPY.address });
    expect(mock.oauth.requests).toHaveLength(0);
  });

  it('a forbidden host is refused by main as well, should settings ever hold one', async () => {
    // The schema refuses this; main does not rely on that.
    const parsed = settingsFor(mock.routeSettings());
    r.settings = { ...parsed, integrations: { ...parsed.integrations, signIn: { chatgpt: { ...parsed.integrations.signIn.chatgpt, authUrl: 'https://claude.ai/oauth/authorize' } } } };
    expect(await routes.start('chatgpt')).toEqual({ ok: false, code: 'refused', message: SIGNIN_COPY.forbidden });
    expect(await routes.accessToken('chatgpt')).toBeNull();
  });

  it('signin/revoked.json switches the route off whatever settings say, and a file that cannot be understood switches it off too', async () => {
    await routes.start('chatgpt');
    expect(await routes.accessToken('chatgpt')).toMatch(/^at-/);
    await mkdir(join(r.dir, 'signin'), { recursive: true });

    await writeFile(revokedFile, JSON.stringify(['chatgpt']));
    expect(await routes.status('chatgpt')).toEqual({ route: 'chatgpt', configured: false, signedIn: false, disabledReason: SIGNIN_COPY.switchedOff });
    expect(await routes.accessToken('chatgpt')).toBeNull();
    const before = mock.oauth.requests.length;
    expect(await routes.start('chatgpt')).toEqual({ ok: false, code: 'refused', message: SIGNIN_COPY.switchedOff });
    expect(mock.oauth.requests).toHaveLength(before);

    await writeFile(revokedFile, '{ not json');
    expect(await routes.accessToken('chatgpt')).toBeNull();
    expect((await routes.status('chatgpt')).disabledReason).toBe(SIGNIN_COPY.switchedOff);

    // A list that names other things leaves this route alone.
    await writeFile(revokedFile, JSON.stringify(['something-else']));
    expect(await routes.accessToken('chatgpt')).toMatch(/^at-/);
  });

  it('signing out withdraws the sign-in at the service, deletes the tokens and removes the provider entry and its roles', async () => {
    await routes.start('chatgpt');
    r.settings = Settings.parse({ ...r.settings, roles: { main: 'chatgpt/stand-in-model' } });
    const token = await routes.accessToken('chatgpt');
    await routes.signOut('chatgpt');
    expect(mock.oauth.revoked).toHaveLength(1);
    expect(mock.oauth.checkBearer(`Bearer ${token ?? ''}`)).toBeNull();
    expect(await vaultFile()).not.toContain('signin:chatgpt');
    expect(r.settings.providers).toHaveLength(0);
    expect(r.settings.roles.main).toBeUndefined();
    expect(await routes.status('chatgpt')).toEqual({ route: 'chatgpt', configured: true, signedIn: false });
    expect(await routes.accessToken('chatgpt')).toBeNull();
  });

  it('a sign-out address changed after signing in receives nothing: the tokens are forgotten here and posted nowhere', async () => {
    await routes.start('chatgpt');
    const token = await routes.accessToken('chatgpt');
    expect(token).toMatch(/^at-/);
    // Settings are page-writable; the address the owner signed in with is not what is there now.
    const other = await startMockSignIn();
    try {
      const posted: string[] = [];
      const watching: typeof fetch = async (input, init) => {
        posted.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        return r.deps.fetch(input, init);
      };
      const moved = other.routeSettings().revokeUrl;
      expect(moved).toBeDefined();
      r.settings = Settings.parse({ ...r.settings, integrations: { signIn: { chatgpt: { ...r.settings.integrations.signIn.chatgpt, revokeUrl: moved } } } });
      const own = createSignInRoutes({ settings: () => r.settings, vault: r.vault, oauth: r.service, fetch: watching, allowLoopback: true, revokedFile, audit: r.deps.audit, now: () => new Date(clock.now), log: () => undefined });
      await own.signOut('chatgpt');
      expect(posted).toEqual([]);
      expect(other.oauth.revoked).toHaveLength(0);
      expect(mock.oauth.revoked).toHaveLength(0);
      expect(await vaultFile()).not.toContain('signin:chatgpt');
    } finally {
      await other.stop();
    }
  });

  it('without a settings writer the routes still sign in and out, and the entry is the caller\'s to add', async () => {
    const bare = build({ withSettingsWriter: false });
    expect(await bare.start('chatgpt')).toEqual({ ok: true });
    expect(r.settings.providers).toHaveLength(0);
    expect(await bare.accessToken('chatgpt')).toMatch(/^at-/);
    await bare.signOut('chatgpt');
    expect(await bare.accessToken('chatgpt')).toBeNull();
  });

  it('a provider id that is already taken by something else is not overwritten', async () => {
    r.settings = settingsFor(mock.routeSettings(), { providers: [{ id: 'chatgpt', label: 'Mine', adapter: 'openai-chat', baseUrl: 'https://api.example/v1', auth: 'bearer', local: false }] });
    expect(await routes.start('chatgpt')).toEqual({ ok: false, code: 'refused', message: SIGNIN_COPY.taken });
    expect(mock.oauth.requests).toHaveLength(0);
    expect(withSignInProvider(r.settings, 'chatgpt')).toBeNull();
    expect(withoutSignInProvider(r.settings, 'chatgpt')).toBe(r.settings);
  });

  it('the token reaches the host only as a handle, good for the API\'s own origin and refused anywhere else', async () => {
    await routes.start('chatgpt');
    const token = (await routes.accessToken('chatgpt')) ?? '';
    const world = makeBroker({ fetch: (input, init) => fetch(input, init) });
    const request = { type: 'secret.resolve', requestId: 'q', via: 'broker', key: 'chatgpt' } as SecretResolveRequest;
    const handle = world.broker.wrap(request, token, r.settings) ?? '';
    expect(isBrokerHandle(handle)).toBe(true);
    expect(handle).not.toContain(token);

    const good = await ask(world.broker, { url: `${mock.apiOrigin}/v1/models`, headers: { authorization: `Bearer ${handle}` } });
    expect(good.head).toMatchObject({ ok: true, status: 200 });
    expect(mock.apiCalls.at(-1)).toMatchObject({ path: '/v1/models', authorization: `Bearer ${token}`, accepted: true });

    // The sign-in service itself is another origin: the handle is worth nothing there, and nothing is sent.
    const before = mock.oauth.requests.length;
    const bad = await ask(world.broker, { url: `${mock.oauth.url}/userinfo`, headers: { authorization: `Bearer ${handle}` } });
    expect(bad.head).toMatchObject({ ok: false, error: 'refused-destination' });
    expect(mock.oauth.requests).toHaveLength(before);
    expect(JSON.stringify(bad)).not.toContain(token);
  });
});

describe('the Sign in with ChatGPT panel (S8)', () => {
  const FILLED: page.SignInForm = { enabled: true, clientId: ' my-client ', authUrl: 'https://id.example/authorize', tokenUrl: 'https://id.example/token', apiBaseUrl: 'https://api.example/v1', revokeUrl: '', adapter: 'openai-responses', scopes: 'model.use, offline' };
  let SignInView: FunctionComponent<{ settings: Settings }>;
  let SignInPanel: FunctionComponent<{ settings: Settings }>;
  beforeAll(async () => {
    SignInView = ((await import(`${FEATURE}/SignInView`)) as { SignInView: typeof SignInView }).SignInView;
    SignInPanel = ((await import(`${FEATURE}/SignInPanel`)) as { SignInPanel: typeof SignInPanel }).SignInPanel;
  });

  it('shows the status line, the four fields, what it needs, and both buttons; nothing can be started until it is set up', () => {
    const html = renderToStaticMarkup(createElement(SignInView, { settings: Settings.parse({}) }));
    for (const id of ['signin-view', 'signin-status', 'signin-client-id', 'signin-auth-url', 'signin-token-url', 'signin-api-url', 'signin-start', 'signin-out', 'signin-needs', 'signin-untested', 'signin-others']) {
      expect(html).toContain(`data-testid="${id}"`);
    }
    expect(html).toMatch(/<button[^>]*data-testid="signin-start"[^>]*disabled=""/);
    expect(html).toMatch(/<button[^>]*data-testid="signin-out"[^>]*disabled=""/);
    expect(html).toContain('your own enrolment in OpenAI&#x27;s sign-in programme');
    expect(html).toContain('tested against a stand-in only');
    // No address and no client id is filled in for the owner.
    for (const id of ['signin-client-id', 'signin-auth-url', 'signin-token-url', 'signin-api-url']) expect(html).toMatch(new RegExp(`<input[^>]*data-testid="${id}"[^>]*value=""`));
    // The Power tools page mounts it under its old name, which wraps the same view.
    const panel = renderToStaticMarkup(createElement(SignInPanel, { settings: Settings.parse({}) }));
    expect(panel).toBe(`<div data-testid="signin-panel">${html}</div>`);
    expect(html).toMatch(/data-testid="signin-unavailable"[^>]*>[^<]*An API key works for every provider/);
  });

  it('checks what was typed in plain words, and refuses another vendor\'s address outright', () => {
    const built = page.routeFromForm(FILLED);
    expect(built).toEqual({ ok: true, route: { enabled: true, clientId: 'my-client', authUrl: 'https://id.example/authorize', tokenUrl: 'https://id.example/token', apiBaseUrl: 'https://api.example/v1', adapter: 'openai-responses', scopes: ['model.use', 'offline'] } });
    expect(page.routeFromForm({ ...FILLED, clientId: '' })).toEqual({ ok: false, message: 'To switch this on, fill in the client id, the sign-in page, the token address and the address for model requests.' });
    expect(page.routeFromForm({ ...FILLED, clientId: '', enabled: false }).ok).toBe(true);
    expect(page.routeFromForm({ ...FILLED, tokenUrl: 'http://id.example/token' })).toEqual({ ok: false, message: 'The token address cannot be used. It has to start with https://' });
    expect(page.routeFromForm({ ...FILLED, apiBaseUrl: 'api.example' })).toEqual({ ok: false, message: 'The address for model requests is not a complete address. It has to start with https://' });
    for (const bad of ['https://claude.ai/oauth/authorize', 'https://accounts.google.com/o/oauth2/v2/auth', 'https://api.x.ai/v1']) {
      expect(page.routeFromForm({ ...FILLED, authUrl: bad })).toEqual({ ok: false, message: 'Signing in with a subscription is not available for that service. Use an API key for it instead.' });
    }
  });

  it('saving changed details takes the provider entry out, so settings stay valid and the old sign-in is not used', () => {
    const built = page.routeFromForm(FILLED);
    if (!built.ok) throw new Error('fixture');
    const configured = page.withRoute(Settings.parse({}), built.route);
    expect(page.formFromSettings(configured)).toEqual({ ...FILLED, clientId: 'my-client', scopes: 'model.use offline' });
    const signedIn = Settings.parse({ ...page.withSignInProvider(configured), roles: { main: 'chatgpt/some-model' } });
    expect(signedIn.providers).toMatchObject([{ id: 'chatgpt', signIn: 'chatgpt', baseUrl: 'https://api.example/v1', auth: 'bearer', adapter: 'openai-responses' }]);
    // The entry is the same one main adds.
    expect(page.withSignInProvider(configured)).toEqual(withSignInProvider(configured, 'chatgpt'));
    // Another address for model requests: the entry would be refused as settings, so it goes, with its roles.
    const moved = page.withRoute(signedIn, { ...built.route, apiBaseUrl: 'https://api.other.example/v1' });
    expect(Settings.safeParse(moved).success).toBe(true);
    expect(moved.providers).toEqual([]);
    expect(moved.roles.main).toBeUndefined();
    // The sign-out address is where the tokens are posted on sign-out, so changing it ends the sign-in like any other address.
    const elsewhere = page.withRoute(signedIn, { ...built.route, revokeUrl: 'https://id.example/revoke' });
    expect(elsewhere.providers).toEqual([]);
    // A change the sign-in does not depend on (what is asked for next time) keeps it.
    const kept = page.withRoute(signedIn, { ...built.route, scopes: [...built.route.scopes, 'extra'] });
    expect(kept.providers).toHaveLength(1);
    expect(page.withoutSignInProvider(signedIn)).toEqual(withoutSignInProvider(signedIn, 'chatgpt'));
  });

  it('the status line', () => {
    expect(page.statusText(null)).toBe('Checking…');
    expect(page.statusText({ route: 'chatgpt', configured: false, signedIn: false, disabledReason: SIGNIN_COPY.switchedOff })).toBe(`Off. ${SIGNIN_COPY.switchedOff}`);
    expect(page.statusText({ route: 'chatgpt', configured: true, signedIn: false })).toBe('Ready. You are not signed in.');
    expect(page.statusText({ route: 'chatgpt', configured: true, signedIn: true })).toMatch(/^Signed in\./);
  });
});
