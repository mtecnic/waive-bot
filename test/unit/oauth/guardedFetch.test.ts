/**
 * Addresses that came out of a stranger's document (SEC13, X-06): an add-on
 * server can name any host as its sign-in service, so such a host is
 * resolved, checked against the ranges of the owner's own network, and
 * contacted only at the address that was checked. Stand-ins on this computer
 * only.
 */
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverAuthServer, DISCOVERY_COPY, fetchFor, namedUrlAllowed } from '../../../src/main/oauth/discovery';
import { createGuardedFetch, guardDestination } from '../../../src/main/oauth/guardedFetch';

const servers: Server[] = [];

async function tiny(handler: (path: string, method: string, body: string, host: string) => { status: number; headers?: Record<string, string>; body?: string }): Promise<{ port: number; seen: string[] }> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      seen.push(`${req.method ?? ''} ${req.url ?? ''} host=${req.headers.host ?? ''} body=${body}`);
      const answer = handler(req.url ?? '/', req.method ?? '', body, req.headers.host ?? '');
      res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers });
      res.end(answer.body ?? '');
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, seen };
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const PRIVATE = ['https://10.0.0.5/x', 'https://192.168.1.10:8443/', 'https://172.16.0.1/', 'https://169.254.169.254/', 'https://100.64.0.1/', 'https://[fd00::1]/', 'https://[fe80::1]/', 'https://[::ffff:10.0.0.5]/', 'https://0.0.0.0/', 'https://167772165/'];
const LOOPBACK = ['https://localhost:8443/', 'https://127.0.0.1/', 'https://[::1]/', 'http://127.0.0.1:8080/'];

describe('which address a guarded request may connect to', () => {
  const never = (): Promise<never> => Promise.reject(new Error('no lookup for an address written out'));

  it('an address on the owner\'s own network is refused in every written form, with or without a test build', async () => {
    for (const url of PRIVATE) {
      expect(await guardDestination(new URL(url), { allowLoopback: false, lookup: never }), url).toEqual({ ok: false });
      expect(await guardDestination(new URL(url), { allowLoopback: true, lookup: never }), url).toEqual({ ok: false });
    }
  });

  it('this computer itself is refused, except in a test build', async () => {
    const local = (): Promise<{ address: string }[]> => Promise.resolve([{ address: '127.0.0.1' }]);
    for (const url of LOOPBACK) {
      expect(await guardDestination(new URL(url), { allowLoopback: false, lookup: local }), url).toEqual({ ok: false });
      expect((await guardDestination(new URL(url), { allowLoopback: true, lookup: local })).ok, url).toBe(true);
    }
  });

  it('a name is judged by every address it has, and one that cannot be looked up is refused', async () => {
    const open = await guardDestination(new URL('https://id.example/'), { allowLoopback: false, lookup: () => Promise.resolve([{ address: '93.184.216.34' }, { address: '2606:2800:220:1::1' }]) });
    expect(open).toEqual({ ok: true, address: '93.184.216.34', family: 4 });
    // A public answer first and a private one second: whoever owns the name chooses the order next time.
    expect(await guardDestination(new URL('https://id.example/'), { allowLoopback: false, lookup: () => Promise.resolve([{ address: '93.184.216.34' }, { address: '192.168.1.10' }]) })).toEqual({ ok: false });
    expect(await guardDestination(new URL('https://id.example/'), { allowLoopback: false, lookup: () => Promise.resolve([{ address: '10.1.2.3' }]) })).toEqual({ ok: false });
    expect(await guardDestination(new URL('https://id.example/'), { allowLoopback: false, lookup: () => Promise.resolve([]) })).toEqual({ ok: false });
    expect(await guardDestination(new URL('https://id.example/'), { allowLoopback: false, lookup: () => Promise.reject(new Error('ENOTFOUND')) })).toEqual({ ok: false });
    expect(await guardDestination(new URL('ftp://id.example/'), { allowLoopback: true, lookup: never })).toEqual({ ok: false });
    expect(await guardDestination(new URL('https://user:pw@id.example/'), { allowLoopback: true, lookup: never })).toEqual({ ok: false });
  });
});

describe('the guarded fetch', () => {
  it('connects to the address that was checked, under the name that was asked for, and resolves the name once', async () => {
    const mock = await tiny((path) => (path === '/doc' ? { status: 200, body: '{"ok":true}' } : { status: 404 }));
    let lookups = 0;
    const guarded = createGuardedFetch({
      allowLoopback: true,
      lookup: () => {
        lookups += 1;
        // A second question would get an address on the owner's network: it must never be asked.
        return Promise.resolve([{ address: lookups === 1 ? '127.0.0.1' : '192.168.1.10' }]);
      },
    });
    const res = await guarded(`http://sign-in.test:${mock.port}/doc`, { headers: { accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(lookups).toBe(1);
    expect(mock.seen).toEqual([`GET /doc host=sign-in.test:${mock.port} body=`]);
  });

  it('sends a form, reports a redirect without following it, and fails on one when asked to', async () => {
    const mock = await tiny((path) => (path === '/token' ? { status: 200, body: '{"access_token":"x"}' } : { status: 302, headers: { location: 'http://127.0.0.1:1/elsewhere' } }));
    const guarded = createGuardedFetch({ allowLoopback: true });
    const posted = await guarded(`http://127.0.0.1:${mock.port}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=1&b=2', redirect: 'error' });
    expect(posted.status).toBe(200);
    expect(await posted.text()).toBe('{"access_token":"x"}');
    const moved = await guarded(`http://127.0.0.1:${mock.port}/moved`, { redirect: 'manual' });
    expect(moved.status).toBe(302);
    await moved.body?.cancel();
    await expect(guarded(`http://127.0.0.1:${mock.port}/moved`, { method: 'POST', body: 'token=secret', redirect: 'error' })).rejects.toThrow(/redirect/);
    expect(mock.seen).toEqual(['POST /token host=127.0.0.1:' + String(mock.port) + ' body=a=1&b=2', `GET /moved host=127.0.0.1:${mock.port} body=`, `POST /moved host=127.0.0.1:${mock.port} body=token=secret`]);
  });

  it('never opens a connection to a refused address, and stops when told to', async () => {
    const mock = await tiny(() => ({ status: 200, body: '{}' }));
    const strict = createGuardedFetch({ allowLoopback: false });
    await expect(strict(`http://127.0.0.1:${mock.port}/x`)).rejects.toThrow(/not contacted/);
    const byName = createGuardedFetch({ allowLoopback: false, lookup: () => Promise.resolve([{ address: '127.0.0.1' }]) });
    await expect(byName(`http://sign-in.test:${mock.port}/x`)).rejects.toThrow(/not contacted/);
    expect(mock.seen).toEqual([]);
    const open = createGuardedFetch({ allowLoopback: true });
    await expect(open(`http://127.0.0.1:${mock.port}/x`, { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(mock.seen).toEqual([]);
  });

  it('the time spent on looking up a name counts: once it has run out nothing is sent', async () => {
    const mock = await tiny(() => ({ status: 200, body: '{}' }));
    let answer = (): void => undefined;
    const slow = createGuardedFetch({ allowLoopback: true, lookup: () => new Promise((resolve) => (answer = () => resolve([{ address: '127.0.0.1' }]))) });
    const stop = new AbortController();
    const asked = slow(`http://sign-in.test:${mock.port}/token`, { method: 'POST', body: 'secret=1', signal: stop.signal });
    stop.abort();
    // The caller is told at once, not when the lookup is over.
    await expect(asked).rejects.toThrow(/stopped/);
    answer();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mock.seen).toEqual([]);
  });

  it('for an address the owner listed: their own network is open, a cloud\'s key address is not, and http stays inside that network', async () => {
    const at = (url: string, address: string): ReturnType<typeof guardDestination> => guardDestination(new URL(url), { allowLoopback: false, ownNetwork: true, lookup: () => Promise.resolve([{ address }]) });
    expect(await at('http://nas.test:8080/', '192.168.1.10')).toEqual({ ok: true, address: '192.168.1.10', family: 4 });
    expect(await at('http://192.168.1.10:8080/', '')).toEqual({ ok: true, address: '192.168.1.10', family: 4 });
    expect(await at('https://shop.test/', '93.184.216.34')).toEqual({ ok: true, address: '93.184.216.34', family: 4 });
    expect(await at('http://shop.test/', '93.184.216.34')).toEqual({ ok: false, unencrypted: true });
    expect(await at('http://93.184.216.34/', '')).toEqual({ ok: false, unencrypted: true });
    for (const url of ['https://nas.test/', 'http://nas.test/']) expect(await at(url, '169.254.169.254'), url).toEqual({ ok: false });
    expect(await at('http://169.254.169.254/', '')).toEqual({ ok: false });
    // One address inside and one outside: the unencrypted request could end up on the internet.
    expect(await guardDestination(new URL('http://both.test/'), { allowLoopback: false, ownNetwork: true, lookup: () => Promise.resolve([{ address: '192.168.1.10' }, { address: '93.184.216.34' }]) })).toEqual({ ok: false, unencrypted: true });
  });
});

describe('discovery and addresses a server\'s documents name', () => {
  const SERVER = 'https://mcp.example/mcp';

  it('an address named on another origin may not be written as one on the owner\'s network; the server\'s own origin is the owner\'s choice', () => {
    for (const url of [...PRIVATE, 'https://localhost:8443/', 'https://127.0.0.1/', 'https://[::1]/']) expect(namedUrlAllowed(url, SERVER, false), url).toBe(false);
    expect(namedUrlAllowed('https://id.example/token', SERVER, false)).toBe(true);
    expect(namedUrlAllowed('http://id.example/token', SERVER, true)).toBe(false);
    // A server the owner runs on their own network, named by its address: its own origin stays usable.
    expect(namedUrlAllowed('https://192.168.1.20/token', 'https://192.168.1.20/mcp', false)).toBe(true);
    expect(namedUrlAllowed('https://192.168.1.21/token', 'https://192.168.1.20/mcp', false)).toBe(false);
    const plain = (() => Promise.reject(new Error('plain'))) as typeof fetch;
    const guarded = (() => Promise.reject(new Error('guarded'))) as typeof fetch;
    expect(fetchFor('https://mcp.example/.well-known/x', SERVER, { fetch: plain, strangerFetch: guarded })).toBe(plain);
    expect(fetchFor('https://id.example/.well-known/x', SERVER, { fetch: plain, strangerFetch: guarded })).toBe(guarded);
    expect(fetchFor('https://mcp.example:8443/x', SERVER, { fetch: plain, strangerFetch: guarded })).toBe(guarded);
  });

  /** A made-up internet: one function answers for every address, and notes which fetch was asked. */
  const world = (docs: Record<string, unknown>) => {
    const asked: string[] = [];
    const answer = (kind: string): typeof fetch =>
      ((input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        asked.push(`${kind} ${url}`);
        if (url === SERVER) return Promise.resolve(new Response('', { status: 401 }));
        const doc = docs[url];
        return Promise.resolve(doc === undefined ? new Response('', { status: 404 }) : new Response(JSON.stringify(doc), { status: 200 }));
      }) as typeof fetch;
    return { asked, deps: { fetch: answer('plain'), strangerFetch: answer('guarded'), allowLoopback: false } };
  };

  it('a sign-in service written as a private address is not contacted at all', async () => {
    for (const issuer of ['https://192.168.1.10:8443', 'https://169.254.169.254', 'https://localhost:8443', 'https://[::1]']) {
      const w = world({ 'https://mcp.example/.well-known/oauth-protected-resource/mcp': { resource: SERVER, authorization_servers: [issuer] } });
      expect(await discoverAuthServer(SERVER, w.deps), issuer).toEqual({ ok: false, message: DISCOVERY_COPY.noService });
      expect(w.asked.filter((line) => !line.includes('mcp.example')), issuer).toEqual([]);
    }
  });

  it('a sign-in service on another origin is read through the guarded fetch only, and a refusal there ends the sign-in plainly', async () => {
    const service = { issuer: 'https://id.example', authorization_endpoint: 'https://id.example/authorize', token_endpoint: 'https://id.example/token', revocation_endpoint: 'https://id.example/revoke', code_challenge_methods_supported: ['S256'] };
    const docs = { 'https://mcp.example/.well-known/oauth-protected-resource/mcp': { resource: SERVER, authorization_servers: ['https://id.example'] }, 'https://id.example/.well-known/oauth-authorization-server': service };
    const w = world(docs);
    const found = await discoverAuthServer(SERVER, w.deps);
    expect(found.ok).toBe(true);
    expect(w.asked).toEqual([`plain ${SERVER}`, 'plain https://mcp.example/.well-known/oauth-protected-resource/mcp', 'guarded https://id.example/.well-known/oauth-authorization-server']);

    // The name resolves to the owner's network: the guarded fetch refuses, as the real one does.
    const refused = world(docs);
    refused.deps.strangerFetch = (() => Promise.reject(new TypeError('guarded fetch: this address is not contacted'))) as typeof fetch;
    expect(await discoverAuthServer(SERVER, refused.deps)).toEqual({ ok: false, message: DISCOVERY_COPY.serviceUnreadable });
    expect(refused.asked.some((line) => line.includes('id.example'))).toBe(false);
  });

  it('a token or sign-in address on the owner\'s network ends the sign-in; such a sign-out address is left out', async () => {
    const base = { issuer: 'https://id.example', authorization_endpoint: 'https://id.example/authorize', token_endpoint: 'https://id.example/token', code_challenge_methods_supported: ['S256'] };
    const resource = { 'https://mcp.example/.well-known/oauth-protected-resource/mcp': { resource: SERVER, authorization_servers: ['https://id.example'] } };
    for (const change of [{ token_endpoint: 'https://10.0.0.5/token' }, { token_endpoint: 'https://localhost:8443/token' }, { authorization_endpoint: 'https://192.168.1.10/authorize' }]) {
      const w = world({ ...resource, 'https://id.example/.well-known/oauth-authorization-server': { ...base, ...change } });
      expect(await discoverAuthServer(SERVER, w.deps), JSON.stringify(change)).toEqual({ ok: false, message: DISCOVERY_COPY.serviceUnreadable });
    }
    const w = world({ ...resource, 'https://id.example/.well-known/oauth-authorization-server': { ...base, revocation_endpoint: 'https://169.254.169.254/revoke' } });
    const found = await discoverAuthServer(SERVER, w.deps);
    if (!found.ok) throw new Error(found.message);
    expect(found.metadata.revocationEndpoint).toBeUndefined();
  });
});
