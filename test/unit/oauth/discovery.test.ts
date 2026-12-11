/**
 * Finding an add-on server's sign-in service (SEC13): RFC 9728 then RFC
 * 8414, over https only, never through a redirect, bounded in size and
 * time. Against stand-ins on this computer only.
 */
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { bearerChallengeParams, discoverAuthServer, DISCOVERY_COPY, DISCOVERY_MAX_BYTES, discoveryUrlAllowed, resourceCovers } from '../../../src/main/oauth/discovery';
import { startMockMcpAuth } from '../../fixtures/mockMcpAuth';
import type { MockMcpAuth } from '../../fixtures/mockMcpAuth';

type Route = (path: string) => { status: number; headers?: Record<string, string>; body?: string; hangMs?: number } | undefined;

const servers: Server[] = [];
const mocks: MockMcpAuth[] = [];

/** A server made of one function, for the answers the full stand-in does not give. */
async function tiny(route: Route): Promise<{ origin: string; paths: string[] }> {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    paths.push(`${req.method ?? ''} ${path}`);
    const answer = route(path) ?? { status: 404 };
    const finish = (): void => {
      res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers });
      res.end(answer.body ?? '');
    };
    if (answer.hangMs !== undefined) setTimeout(finish, answer.hangMs);
    else finish();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, paths };
}

const deps = { fetch: ((input, init) => fetch(input, init)) as typeof fetch, allowLoopback: true };

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const mock of mocks.splice(0)) await mock.stop();
});

describe('which addresses discovery will touch', () => {
  it('https only; http on this computer only in a test build; never one with a user name or a fragment', () => {
    expect(discoveryUrlAllowed('https://mcp.example/mcp', false)).toBe(true);
    expect(discoveryUrlAllowed('http://127.0.0.1:8080/mcp', true)).toBe(true);
    expect(discoveryUrlAllowed('http://127.0.0.1:8080/mcp', false)).toBe(false);
    expect(discoveryUrlAllowed('http://mcp.example/mcp', true)).toBe(false);
    expect(discoveryUrlAllowed('https://user:pw@mcp.example/mcp', false)).toBe(false);
    expect(discoveryUrlAllowed('https://mcp.example/mcp#x', false)).toBe(false);
    expect(discoveryUrlAllowed('file:///etc/passwd', true)).toBe(false);
    expect(discoveryUrlAllowed('not an address', true)).toBe(false);
  });

  it('outside a test build nothing is asked of a server on plain http', async () => {
    let asked = 0;
    const counting: typeof fetch = () => ((asked += 1), Promise.reject(new Error('must not fetch')));
    expect(await discoverAuthServer('http://127.0.0.1:1/mcp', { fetch: counting, allowLoopback: false })).toEqual({ ok: false, message: DISCOVERY_COPY.address });
    expect(asked).toBe(0);
  });

  it('reads the parameters of a Bearer challenge, quoted or not', () => {
    expect(bearerChallengeParams('Bearer resource_metadata="https://a.example/.well-known/x", scope="a b", error=invalid_token')).toEqual({
      resource_metadata: 'https://a.example/.well-known/x',
      scope: 'a b',
      error: 'invalid_token',
    });
    expect(bearerChallengeParams('Basic realm="x"')).toEqual({});
    expect(bearerChallengeParams(null)).toEqual({});
    expect(bearerChallengeParams(`Bearer x="${'a'.repeat(5000)}"`)).toEqual({});
  });

  it('a resource is the saved server only on the same origin, at or above its path', () => {
    expect(resourceCovers('https://mcp.example/mcp', 'https://mcp.example/mcp')).toBe(true);
    expect(resourceCovers('https://mcp.example', 'https://mcp.example/mcp')).toBe(true);
    expect(resourceCovers('https://mcp.example/', 'https://mcp.example/mcp')).toBe(true);
    expect(resourceCovers('https://mcp.example/mcp', 'https://mcp.example/mcp/v2')).toBe(true);
    expect(resourceCovers('https://mcp.example/mcp', 'https://mcp.example/mcp-other')).toBe(false);
    expect(resourceCovers('https://other.example/mcp', 'https://mcp.example/mcp')).toBe(false);
    expect(resourceCovers('https://mcp.example:8443/mcp', 'https://mcp.example/mcp')).toBe(false);
    expect(resourceCovers('https://mcp.example/mcp?x=1', 'https://mcp.example/mcp')).toBe(false);
  });
});

describe('discovery against the stand-in', () => {
  it('follows the 401\'s pointer to the server\'s metadata, then reads the sign-in service\'s own', async () => {
    const mock = await startMockMcpAuth();
    mocks.push(mock);
    const found = await discoverAuthServer(mock.url, deps);
    expect(found).toEqual({
      ok: true,
      resource: mock.url,
      metadata: {
        issuer: mock.issuer,
        authorizationEndpoint: `${mock.issuer}/authorize`,
        tokenEndpoint: `${mock.issuer}/token`,
        revocationEndpoint: `${mock.issuer}/revoke`,
        issParameterSupported: true,
        clientIdMetadataDocumentSupported: true,
        codeChallengeMethods: ['S256'],
        // What the server's challenge asked for, not the service's whole catalogue (which lists "admin").
        scopesSupported: ['tools.read'],
      },
    });
    expect(mock.requests.map((request) => `${request.at} ${request.method} ${request.path}`)).toEqual([
      'server GET /mcp',
      'server GET /.well-known/oauth-protected-resource/mcp',
      'issuer GET /.well-known/oauth-authorization-server',
    ]);
    // No credential of any kind went along.
    expect(mock.requests.every((request) => request.authorization === undefined)).toBe(true);
  });

  it('without a pointer the well-known places are tried, and the OpenID place is the fallback for the service', async () => {
    const service = await tiny((path) => {
      if (path !== '/tenant/.well-known/openid-configuration') return undefined;
      return { status: 200, body: JSON.stringify({ issuer: `${service.origin}/tenant`, authorization_endpoint: `${service.origin}/tenant/authorize`, token_endpoint: `${service.origin}/tenant/token`, code_challenge_methods_supported: ['S256'] }) };
    });
    const server = await tiny((path) => {
      if (path === '/mcp') return { status: 401, headers: { 'www-authenticate': 'Bearer' } };
      if (path === '/.well-known/oauth-protected-resource') return { status: 200, body: JSON.stringify({ resource: server.origin, authorization_servers: [`${service.origin}/tenant`], scopes_supported: ['read', 'with space'] }) };
      return undefined;
    });
    const found = await discoverAuthServer(`${server.origin}/mcp`, deps);
    expect(found).toMatchObject({ ok: true, resource: server.origin, metadata: { issuer: `${service.origin}/tenant`, issParameterSupported: false, clientIdMetadataDocumentSupported: false, scopesSupported: ['read'] } });
    expect(server.paths).toEqual(['GET /mcp', 'GET /.well-known/oauth-protected-resource/mcp', 'GET /.well-known/oauth-protected-resource']);
    expect(service.paths).toEqual(['GET /.well-known/oauth-authorization-server/tenant', 'GET /.well-known/openid-configuration/tenant', 'GET /tenant/.well-known/openid-configuration']);
  });

  it('a pointer to another origin is not followed', async () => {
    const elsewhere = await tiny(() => ({ status: 200, body: '{}' }));
    const server = await tiny((path) => (path === '/mcp' ? { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="${elsewhere.origin}/meta"` } } : undefined));
    expect(await discoverAuthServer(`${server.origin}/mcp`, deps)).toEqual({ ok: false, message: DISCOVERY_COPY.noMetadata });
    expect(elsewhere.paths).toEqual([]);
  });

  it('metadata that redirects is refused, and the redirect is never followed', async () => {
    const mock = await startMockMcpAuth({ variant: 'metadata-redirects' });
    mocks.push(mock);
    const seen: string[] = [];
    const watching: typeof fetch = (input, init) => (seen.push(String(input)), fetch(input, init));
    expect(await discoverAuthServer(mock.url, { fetch: watching, allowLoopback: true })).toEqual({ ok: false, message: DISCOVERY_COPY.redirected });
    expect(seen.every((url) => url.startsWith(mock.origin))).toBe(true);
    expect(mock.requestsTo('issuer', '/.well-known/oauth-authorization-server')).toHaveLength(0);
  });

  it('metadata made out for another address is refused', async () => {
    const mock = await startMockMcpAuth({ variant: 'other-resource' });
    mocks.push(mock);
    expect(await discoverAuthServer(mock.url, deps)).toEqual({ ok: false, message: DISCOVERY_COPY.otherResource });
    expect(mock.requests.filter((request) => request.at === 'issuer')).toHaveLength(0);
  });

  it('a service that answers under another name, on plain http, or without its addresses is refused', async () => {
    const cases: [Record<string, unknown> | null, string[] | undefined, string][] = [
      [{ issuer: 'https://someone-else.example', authorization_endpoint: 'https://x.example/a', token_endpoint: 'https://x.example/t' }, undefined, DISCOVERY_COPY.serviceMismatch],
      [{ authorization_endpoint: 'http://plain.example/a', token_endpoint: 'https://x.example/t' }, undefined, DISCOVERY_COPY.serviceUnreadable],
      [{ authorization_endpoint: 'https://x.example/a' }, undefined, DISCOVERY_COPY.serviceUnreadable],
      [null, undefined, DISCOVERY_COPY.serviceUnreadable],
      [{}, ['http://plain.example'], DISCOVERY_COPY.noService],
      [{}, [], DISCOVERY_COPY.noService],
    ];
    for (const [doc, named, message] of cases) {
      const service = await tiny((path) => (path === '/.well-known/oauth-authorization-server' && doc !== null ? { status: 200, body: JSON.stringify({ issuer: service.origin, ...doc }) } : undefined));
      const server = await tiny((path) => (path === '/.well-known/oauth-protected-resource/mcp' ? { status: 200, body: JSON.stringify({ resource: `${server.origin}/mcp`, authorization_servers: named ?? [service.origin] }) } : path === '/mcp' ? { status: 401 } : undefined));
      expect(await discoverAuthServer(`${server.origin}/mcp`, deps), message).toEqual({ ok: false, message });
    }
  });

  it('an answer larger than 64 KB, one that is not JSON, and a server that does not answer in time all end plainly', async () => {
    const big = await tiny((path) => (path.startsWith('/.well-known/') ? { status: 200, body: JSON.stringify({ resource: 'x', pad: 'a'.repeat(DISCOVERY_MAX_BYTES + 10) }) } : { status: 401 }));
    expect(await discoverAuthServer(`${big.origin}/mcp`, deps)).toEqual({ ok: false, message: DISCOVERY_COPY.unreachable });
    const text = await tiny((path) => (path.startsWith('/.well-known/') ? { status: 200, body: '<html>hello</html>' } : { status: 401 }));
    expect(await discoverAuthServer(`${text.origin}/mcp`, deps)).toEqual({ ok: false, message: DISCOVERY_COPY.unreachable });
    const slow = await tiny(() => ({ status: 401, hangMs: 2000 }));
    const started = Date.now();
    expect(await discoverAuthServer(`${slow.origin}/mcp`, { ...deps, timeoutMs: 150 })).toEqual({ ok: false, message: DISCOVERY_COPY.unreachable });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(await discoverAuthServer('http://127.0.0.1:1/mcp', deps)).toEqual({ ok: false, message: DISCOVERY_COPY.unreachable });
  });

  it('a server with no metadata at all gets one plain sentence', async () => {
    const server = await tiny((path) => (path === '/mcp' ? { status: 200, body: '{}' } : undefined));
    expect(await discoverAuthServer(`${server.origin}/mcp`, deps)).toEqual({ ok: false, message: DISCOVERY_COPY.noMetadata });
  });
});
