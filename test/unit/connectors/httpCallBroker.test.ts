import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createBrokerFetch } from '../../../src/agent-host/broker/brokerFetch';
import { CALL_TIMEOUT_MS, executeCall } from '../../../src/agent-host/connectors/http/call';
import type { CallOptions } from '../../../src/agent-host/connectors/http/call';
import { attachCredential, credentialIsHandle } from '../../../src/agent-host/connectors/http/request';
import type { PlannedRequest } from '../../../src/agent-host/connectors/http/request';
import type { SafeFetchOptions, SafeFetchResult } from '../../../src/agent-host/web/fetch';
import type { ConnectorCredential } from '../../../src/shared/connectors';
import { HttpApiConnector } from '../../../src/shared/connectors';
import { isBrokerHandle } from '../../../src/shared/broker';
import type { SecretResolveRequest } from '../../../src/shared/ipc';
import { Settings } from '../../../src/shared/settings';
import type { Upstream } from '../broker/helpers';
import { linkOver, makeBroker, startUpstream } from '../broker/helpers';
import { noTunnel } from './helpers';

/**
 * A connector reached directly, with the credential broker on (D3): the
 * host holds handles, the hop to the connector's own address is made by the
 * main process, and the service gets the real sign-in details. Run with the
 * real fetch path, the real broker fetch and the real broker; only the far
 * side is a local server.
 */

let up: Upstream;
let other: Upstream;
beforeAll(async () => {
  up = await startUpstream();
  other = await startUpstream();
});
afterAll(async () => {
  await up.close();
  await other.close();
});
beforeEach(() => {
  up.seen.length = 0;
  other.seen.length = 0;
});

const never = new AbortController().signal;
const host = (upstream: Upstream): string => `127.0.0.1:${upstream.port}`;

function world(auth: HttpApiConnector['auth'], raw: ConnectorCredential) {
  const connector = HttpApiConnector.parse({ kind: 'http-api', id: 'shop', name: 'Shop', baseUrl: `${up.origin}/api`, allowedHosts: [host(up), host(other)], auth });
  const settings = Settings.parse({ connectors: [connector] });
  const made = makeBroker();
  const link = linkOver(made.broker);
  const request: SecretResolveRequest = { type: 'secret.resolve', requestId: 'q', scope: 'connector', connectorId: 'shop', botId: 'assistant', via: 'broker' };
  // What main answers when the host asks `via: 'broker'`: the same shape, a handle in each secret field.
  const credential = JSON.parse(made.broker.wrap(request, JSON.stringify(raw), settings) ?? 'null') as ConnectorCredential;
  const noted: string[] = [];
  const options = (over: Partial<CallOptions> = {}): CallOptions => ({ credential, tunnel: noTunnel, signal: never, noteSecret: (value) => void noted.push(value), brokerFetch: createBrokerFetch(link), fetchOptions: { timeoutMs: 3000 }, ...over });
  return { connector, credential, link, noted, options, ...made };
}

const get = (path: string): PlannedRequest => ({ method: 'GET', url: `${up.origin}/api${path}`, headers: { accept: 'application/json' } });

describe('a direct connector call through the credential broker (D3)', () => {
  it('an API key in a header: the service gets the key, the host only ever held the handle', async () => {
    const w = world({ type: 'api-key', in: 'header', name: 'X-Api-Key' }, { apiKey: 'key-canary-1a2b3c4d' });
    expect(isBrokerHandle(w.credential.apiKey)).toBe(true);
    expect(credentialIsHandle(w.connector.auth, w.credential)).toBe(true);
    const outcome = await executeCall(w.connector, get('/orders'), w.options());
    expect(outcome).toMatchObject({ kind: 'response', status: 200, isJson: true });
    expect(up.seen[0]?.headers['x-api-key']).toBe('key-canary-1a2b3c4d');
    // What crossed to main, and what came back, never held the key: the echo of the header is masked.
    expect(JSON.stringify(w.link.asked)).not.toContain('key-canary');
    expect(JSON.stringify(outcome)).not.toContain('key-canary');
    expect(JSON.stringify(outcome)).not.toContain(w.credential.apiKey ?? 'no handle');
    expect(w.noted).toContain(w.credential.apiKey);
  });

  it('an API key in the query, a bearer token, Basic sign-in details and an OAuth access token all arrive as the real thing', async () => {
    const query = world({ type: 'api-key', in: 'query', name: 'api_key' }, { apiKey: 'key canary&1' });
    await executeCall(query.connector, get('/items?page=2'), query.options());
    expect(new URL(up.seen.at(-1)?.url ?? '', up.origin).searchParams.get('api_key')).toBe('key canary&1');
    expect(new URL(up.seen.at(-1)?.url ?? '', up.origin).searchParams.get('page')).toBe('2');

    const bearer = world({ type: 'bearer' }, { bearer: 'bearer-canary-77' });
    await executeCall(bearer.connector, get('/me'), bearer.options());
    expect(up.seen.at(-1)?.headers.authorization).toBe('Bearer bearer-canary-77');

    const basic = world({ type: 'basic' }, { basic: { username: 'owner', password: 'pass-canary:88' } });
    expect(basic.credential.basic?.username).toBe('owner');
    const outcome = await executeCall(basic.connector, get('/me'), basic.options());
    expect(Buffer.from((up.seen.at(-1)?.headers.authorization ?? '').replace('Basic ', ''), 'base64').toString('utf8')).toBe('owner:pass-canary:88');
    expect(JSON.stringify(outcome)).not.toContain(Buffer.from('owner:pass-canary:88').toString('base64'));

    const oauth = world({ type: 'oauth2', clientId: 'c', authorizationUrl: 'https://id.example.test/auth', tokenUrl: 'https://id.example.test/token', scopes: [], clientAuth: 'none' }, { oauth: { accessToken: 'access-canary-99', expiresAt: '2026-06-01T10:00:00Z' } });
    await executeCall(oauth.connector, get('/me'), oauth.options());
    expect(up.seen.at(-1)?.headers.authorization).toBe('Bearer access-canary-99');
  });

  it('a change is sent once, with its body untouched, through the main process', async () => {
    const w = world({ type: 'bearer' }, { bearer: 'bearer-canary-77' });
    const planned: PlannedRequest = { method: 'POST', url: `${up.origin}/api/orders`, headers: { 'content-type': 'application/json' }, body: { note: 'hi' }, bodyText: '{"note":"hi"}' };
    const outcome = await executeCall(w.connector, planned, w.options());
    expect(outcome).toMatchObject({ kind: 'response', status: 200 });
    expect(up.seen).toHaveLength(1);
    expect(up.seen[0]).toMatchObject({ method: 'POST', url: '/api/orders', body: '{"note":"hi"}' });
    expect(w.link.asked).toHaveLength(1);
  });

  it('a redirect to another listed host is followed by hand, directly and without the credential', async () => {
    const w = world({ type: 'bearer' }, { bearer: 'bearer-canary-77' });
    up.on('/api/moved', (_req, res) => {
      res.writeHead(302, { location: `${other.origin}/landing` });
      res.end();
    });
    const outcome = await executeCall(w.connector, get('/moved'), w.options());
    expect(outcome).toMatchObject({ kind: 'response', status: 200, finalUrl: `${other.origin}/landing` });
    // One hop through main (the connector's own address), one direct hop that carries nothing.
    expect(w.link.asked.map((init) => init.url)).toEqual([`${up.origin}/api/moved`]);
    expect(other.seen.map((seen) => [seen.url, seen.headers.authorization])).toEqual([['/landing', undefined]]);
  });

  it('handles without a way to the main process, or for a tunnelled connector, make no call at all', async () => {
    const w = world({ type: 'bearer' }, { bearer: 'bearer-canary-77' });
    const without = w.options();
    delete without.brokerFetch;
    expect(await executeCall(w.connector, get('/me'), without)).toMatchObject({ kind: 'no-credential' });
    const tunnelled = HttpApiConnector.parse({ ...w.connector, tunnel: { host: 'jump.example.test', port: 22, username: 'u', auth: 'password', hostKeyFingerprint: `SHA256:${'A'.repeat(43)}` } });
    expect(await executeCall(tunnelled, get('/me'), w.options())).toMatchObject({ kind: 'no-credential' });
    expect(up.seen).toHaveLength(0);
    expect(w.link.asked).toHaveLength(0);
  });

  it('a credential that arrived as itself keeps the present path: no broker fetch is used', async () => {
    const w = world({ type: 'bearer' }, { bearer: 'unused' });
    const seen: SafeFetchOptions[] = [];
    const fetchStub = (url: string, opts: SafeFetchOptions): Promise<SafeFetchResult> => {
      seen.push(opts);
      return Promise.resolve({ finalUrl: url, status: 200, contentType: 'text/plain', body: new TextEncoder().encode('ok'), truncated: false, hops: [url], connected: [], headers: {} });
    };
    await executeCall(w.connector, get('/me'), w.options({ credential: { bearer: 'a-real-token-value' }, fetch: fetchStub }));
    expect(seen[0]?.credentialHop).toBeUndefined();
    expect(seen[0]?.headers).toMatchObject({ authorization: 'Bearer a-real-token-value' });
    // With handles, the same call names the broker fetch for its one hop.
    await executeCall(w.connector, get('/me'), w.options({ fetch: fetchStub }));
    expect(seen[1]?.credentialHop?.carries(new URL(`${up.origin}/api/me`), 0)).toBe(true);
    expect(CALL_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it('whether a credential is a handle is judged on the field the connector signs in with', () => {
    const handle = `wbh_${'a'.repeat(43)}`;
    expect(credentialIsHandle({ type: 'none' }, { apiKey: handle })).toBe(false);
    expect(credentialIsHandle({ type: 'bearer' }, { apiKey: handle, bearer: 'plain' })).toBe(false);
    expect(credentialIsHandle({ type: 'basic' }, { basic: { username: handle, password: 'plain' } })).toBe(false);
    expect(credentialIsHandle({ type: 'basic' }, { basic: { username: 'owner', password: handle } })).toBe(true);
    // A handle is attached exactly where the secret would go.
    expect(attachCredential({ type: 'api-key', in: 'query', name: 'k' }, 'https://x.example.test/a', {}, { apiKey: handle })?.url).toBe(`https://x.example.test/a?k=${handle}`);
  });
});
