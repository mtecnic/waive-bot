/**
 * A connector that signs in (C2), from the first sign-in to a call that the
 * service accepts, against the stand-in sign-in service: with a client
 * secret kept in the vault and presented in the form or in a header, with
 * renewal, and with signing in again after the sign-in lapsed. The steps of
 * the sign-in are the ones the main process's handler takes (ipc.ts,
 * `connectorsConnectOAuth`). Nothing here was run against a real service.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConnectorSecrets } from '../../../src/main/connectorSecrets';
import { connectorOAuthClientBinding } from '../../../src/main/secretBinding';
import type { ConnectorCredential } from '../../../src/shared/connectors';
import { Settings } from '../../../src/shared/settings';
import { MOCK_CLIENT_ID, startMockOAuth } from '../../fixtures/mockOAuth';
import type { MockOAuth } from '../../fixtures/mockOAuth';
import { createRig } from '../connectors/helpers';
import { rig as oauthRig } from '../oauth/helpers';
import type { Rig as OAuthRig } from '../oauth/helpers';
import { startRecorder } from './helpers';
import type { Recorder } from './helpers';

const CLIENT_SECRET = 'canary client/secret+with:odd=chars';

interface World {
  mock: MockOAuth;
  api: Recorder;
  r: OAuthRig;
  secrets: ConnectorSecrets;
  clock: { now: number };
  settings(): Settings;
  /** What main's handler does when the owner presses Sign in. */
  signIn(): Promise<{ ok: boolean; message?: string }>;
  /** One read through the real connector tool, with whatever main releases for the bot. */
  call(): Promise<{ ok: boolean; text: string; credential: ConnectorCredential | null }>;
}

const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) {
    await w.mock.stop();
    await w.api.close();
    await w.r.cleanup();
  }
});

async function world(clientAuth: 'none' | 'post' | 'basic'): Promise<World> {
  const mock = await startMockOAuth(clientAuth === 'none' ? {} : { clientSecret: CLIENT_SECRET, clientSecretIn: clientAuth });
  const api = await startRecorder();
  api.accept = (authorization) => mock.checkBearer(authorization) !== null;
  const clock = { now: Date.now() };
  const r = await oauthRig(null, { overrides: { browser: 'fetch' }, now: () => new Date(clock.now), timeouts: { callbackMs: 1500, requestMs: 3000 } });
  r.settings = Settings.parse({
    bots: [{ id: 'clerk', name: 'Clerk', tools: ['books__list'] }],
    connectors: [
      {
        kind: 'http-api',
        id: 'books',
        name: 'Books',
        baseUrl: `${api.origin}/api`,
        allowedHosts: [api.host],
        auth: { type: 'oauth2', authorizationUrl: mock.endpoints.authUrl, tokenUrl: mock.endpoints.tokenUrl, clientId: MOCK_CLIENT_ID, scopes: ['books.read'], clientAuth },
        operations: [{ name: 'list', description: 'List the books', method: 'GET', path: '/books', access: 'read' }],
      },
    ],
  });
  const secrets = new ConnectorSecrets(r.vault, { settings: () => r.settings, audit: r.deps.audit, oauth: r.service, now: () => new Date(clock.now) });
  const w: World = {
    mock,
    api,
    r,
    secrets,
    clock,
    settings: () => r.settings,
    async signIn() {
      const connector = r.settings.connectors[0];
      if (connector === undefined || connector.kind !== 'http-api' || connector.auth.type !== 'oauth2') return { ok: false, message: 'not set up' };
      const { authorizationUrl, tokenUrl, clientId, scopes } = connector.auth;
      let clientSecret: string | null = null;
      if (connector.auth.clientAuth !== 'none') {
        const binding = connectorOAuthClientBinding(r.settings, 'books');
        clientSecret = binding === null ? null : await r.vault.getScopedSecret('connectoroauth', 'books', binding);
        if (clientSecret === null) return { ok: false, message: 'needs the client secret' };
      }
      const tokens = await r.service.runFlow({ authUrl: authorizationUrl, tokenUrl, clientId, scopes, clientAuth: connector.auth.clientAuth, ...(clientSecret !== null ? { clientSecret } : {}) });
      if ('error' in tokens) return { ok: false, message: tokens.error };
      await secrets.storeOAuth('books', 'clerk', tokens);
      return { ok: true };
    },
    async call() {
      let released: ConnectorCredential | null = null;
      const host = createRig({ settings: r.settings as unknown as Record<string, unknown>, credential: () => released });
      released = (await secrets.resolve('books', 'clerk', r.settings)).value;
      const done = await host.execute('clerk', 'books__list', {});
      return { ok: done.ok, text: done.modelText, credential: released };
    },
  };
  worlds.push(w);
  return w;
}

const saveClientSecret = async (w: World): Promise<void> => {
  const binding = connectorOAuthClientBinding(w.settings(), 'books');
  if (binding === null) throw new Error('no binding');
  await w.r.vault.setScopedSecret('connectoroauth', 'books', CLIENT_SECRET, binding);
};
const vaultFile = (w: World): Promise<string> => readFile(join(w.r.dir, 'vault.json'), 'utf8').catch(() => '');

describe('C2: a connector that signs in, start to finish', () => {
  for (const clientAuth of ['basic', 'post'] as const) {
    it(`with a client secret presented as "${clientAuth}": sign-in, a call the service accepts, renewal, a lapse, and signing in again`, async () => {
      const w = await world(clientAuth);
      // Before anything: the tool says somebody has to sign in, and nothing is sent.
      const before = await w.call();
      expect(before.ok).toBe(false);
      expect(before.text).toContain('Nobody is signed in to "Books"');
      expect(w.api.received).toHaveLength(0);
      // Without the client secret the sign-in is not even started.
      expect(await w.signIn()).toEqual({ ok: false, message: 'needs the client secret' });
      expect(w.mock.requests).toHaveLength(0);

      await saveClientSecret(w);
      expect(await w.signIn()).toEqual({ ok: true });
      const exchange = w.mock.requestsTo('/token')[0];
      expect(exchange?.status).toBe(200);
      if (clientAuth === 'basic') {
        expect(exchange?.authorization).toMatch(/^Basic /);
        expect(exchange?.form['client_secret']).toBeUndefined();
      } else {
        expect(exchange?.authorization).toBeUndefined();
        expect(exchange?.form['client_secret']).toBe(CLIENT_SECRET);
      }
      expect(exchange?.form['code_verifier']).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/);

      const first = await w.call();
      expect(first.ok).toBe(true);
      expect(first.credential?.oauth?.accessToken).toMatch(/^at-/);
      expect(w.api.received.at(-1)?.headers.authorization).toBe(`Bearer ${first.credential?.oauth?.accessToken ?? ''}`);
      // The refresh token and the client secret never leave the vault: not to the host, not into settings.
      const refresh = w.mock.liveRefreshTokens()[0] ?? 'none';
      expect(JSON.stringify([first.credential, w.settings(), w.r.audit])).not.toContain(refresh);
      expect(JSON.stringify([first.credential, w.settings(), w.r.audit])).not.toContain(CLIENT_SECRET);
      expect(await vaultFile(w)).not.toContain(CLIENT_SECRET);

      // An hour later the token has run out: it is renewed with the secret, presented the same way.
      w.clock.now += 3600 * 1000;
      w.mock.expireAccessTokens();
      const second = await w.call();
      expect(second.ok).toBe(true);
      expect(second.credential?.oauth?.accessToken).not.toBe(first.credential?.oauth?.accessToken);
      const renewal = w.mock.requestsTo('/token').at(-1);
      expect(renewal?.form['grant_type']).toBe('refresh_token');
      expect(renewal?.status).toBe(200);
      expect(renewal?.authorization === undefined).toBe(clientAuth === 'post');

      // The owner removes the app's access at the service: the sign-in has lapsed.
      w.clock.now += 3600 * 1000;
      w.mock.revokeEverything();
      const lapsed = await w.call();
      expect(lapsed.ok).toBe(false);
      expect(lapsed.credential).toBeNull();
      expect(lapsed.text).toContain('needs to sign in to "Books" again');
      expect((await w.secrets.resolve('books', 'clerk', w.settings())).reason).toBe('needs-sign-in');

      // Signing in again puts it right, without anything else being entered.
      expect(await w.signIn()).toEqual({ ok: true });
      expect((await w.call()).ok).toBe(true);
    });
  }

  it('a secret presented the wrong way is refused by the service, and nothing is saved', async () => {
    const w = await world('basic');
    await saveClientSecret(w);
    // The connector is switched to "in the form" after the secret was saved for "in a header": the saved secret no longer fits.
    const settings = JSON.parse(JSON.stringify(w.settings())) as { connectors: { auth: { clientAuth: string } }[] };
    (settings.connectors[0] as { auth: { clientAuth: string } }).auth.clientAuth = 'post';
    w.r.settings = Settings.parse(settings);
    expect(await w.signIn()).toEqual({ ok: false, message: 'needs the client secret' });
    // Entered again for the new way, it is sent in the form, which this service does not take.
    await saveClientSecret(w);
    expect(await w.signIn()).toEqual({ ok: false, message: 'exchange-failed' });
    expect(await w.secrets.has('books', 'clerk')).toBe(false);
  });

  it('a public client (no secret) signs in with PKCE alone and sends no secret at any step', async () => {
    const w = await world('none');
    expect(await w.signIn()).toEqual({ ok: true });
    expect((await w.call()).ok).toBe(true);
    w.clock.now += 3600 * 1000;
    w.mock.expireAccessTokens();
    expect((await w.call()).ok).toBe(true);
    for (const request of w.mock.requestsTo('/token')) {
      expect(request.form['client_secret']).toBeUndefined();
      expect(request.authorization).toBeUndefined();
    }
  });
});
