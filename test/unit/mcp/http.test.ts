import { afterEach, describe, expect, it } from 'vitest';
import { createMcpClient, McpError } from '../../../src/agent-host/mcp/client';
import { createHttpTransport, MCP_NEEDS_SIGN_IN } from '../../../src/agent-host/mcp/transport';
import type { McpClient } from '../../../src/agent-host/mcp/types';
import { startMockMcpHttp } from '../../fixtures/mcp/httpServer';
import type { MockMcpHttp, MockMcpHttpOptions } from '../../fixtures/mcp/httpServer';

const log = (): void => undefined;
const clientOptions = { clientName: 'waivebot', clientVersion: '1', requestTimeoutMs: 10_000, connectTimeoutMs: 10_000, maxResultBytes: 100_000, log };
const servers: MockMcpHttp[] = [];
const clients: McpClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const server of servers.splice(0)) await server.close();
});

async function mock(options: MockMcpHttpOptions = {}): Promise<MockMcpHttp> {
  const server = await startMockMcpHttp(options);
  servers.push(server);
  return server;
}

function clientFor(url: string, auth: 'none' | 'bearer' = 'none', token: string | null = null, fetchImpl: typeof fetch = fetch): McpClient {
  const client = createMcpClient(createHttpTransport({ kind: 'http', url, auth }, { fetch: fetchImpl, token: () => Promise.resolve(token), log }), clientOptions);
  clients.push(client);
  return client;
}

describe('a server over Streamable HTTP, against a local stand-in (M7)', () => {
  it('posts each message with both accept types and carries the session id and the agreed revision once issued', async () => {
    const server = await mock();
    const client = clientFor(server.url);
    await client.connect();
    expect(client.protocolVersion()).toBe('2025-06-18');
    expect((await client.listTools()).map((tool) => tool.name)).toEqual(['echo', 'whoami']);
    expect((await client.callTool('echo', { text: 'over http' })).content).toBe('over http');
    expect((await client.callTool('whoami', {})).content).toBe('authorization=none version=2025-06-18');

    const [first, ...later] = server.requests;
    expect(first).toMatchObject({ method: 'POST', path: '/mcp', body: { method: 'initialize' } });
    expect(first?.headers['accept']).toBe('application/json, text/event-stream');
    expect(first?.headers['content-type']).toBe('application/json');
    expect(first?.headers['mcp-session-id']).toBeUndefined();
    const [session] = [...server.sessions];
    expect(later.length).toBeGreaterThanOrEqual(4);
    for (const request of later) {
      expect(request.headers['mcp-session-id']).toBe(session);
      expect(request.headers['mcp-protocol-version']).toBe('2025-06-18');
      expect(request.headers['authorization']).toBeUndefined();
    }
    // The notice after the handshake was accepted with 202 and nothing was read for it.
    expect(later[0]?.body).toEqual({ jsonrpc: '2.0', method: 'notifications/initialized' });
  });

  it('repeats the older revision a server chose in the header', async () => {
    const server = await mock({ revision: '2025-03-26' });
    const client = clientFor(server.url);
    await client.connect();
    expect(client.protocolVersion()).toBe('2025-03-26');
    expect((await client.callTool('whoami', {})).content).toContain('version=2025-03-26');
  });

  it('reads answers sent as a stream of events, past notices, comments and events that are not JSON', async () => {
    const server = await mock({ sse: true });
    const client = clientFor(server.url);
    await client.connect();
    const results = await Promise.all([client.callTool('echo', { text: 'one' }), client.callTool('echo', { text: 'two' }), client.listTools()]);
    expect([results[0].content, results[1].content, results[2].length]).toEqual(['one', 'two', 2]);
    expect(client.stats().malformed).toBeGreaterThanOrEqual(4);
  });

  it('sends the key as a bearer token, asked for at every request and never kept by the transport', async () => {
    const server = await mock({ bearer: 'tok-123' });
    let asked = 0;
    const client = createMcpClient(
      createHttpTransport({ kind: 'http', url: server.url, auth: 'bearer' }, { fetch, token: () => ((asked += 1), Promise.resolve('tok-123')), log }),
      clientOptions,
    );
    clients.push(client);
    await client.connect();
    expect((await client.callTool('whoami', {})).content).toContain('authorization=Bearer tok-123');
    expect(asked).toBe(server.requests.length);
  });

  it('hands a broker handle to the fetch it was given instead of a key', async () => {
    const server = await mock({ bearer: 'the-real-key' });
    const handle = `wbh_${'a'.repeat(40)}`;
    const seen: string[] = [];
    // Stands in for the main process: it swaps the handle for the key, which this side never holds.
    const brokerFetch: typeof fetch = (input, init) => {
      const headers = new Headers(init?.headers);
      seen.push(headers.get('authorization') ?? '');
      headers.set('authorization', 'Bearer the-real-key');
      return fetch(input, { ...init, headers });
    };
    const client = clientFor(server.url, 'bearer', handle, brokerFetch);
    await client.connect();
    expect((await client.callTool('echo', { text: 'x' })).content).toBe('x');
    expect(new Set(seen)).toEqual(new Set([`Bearer ${handle}`]));
  });

  it('says so plainly when the key is missing or not accepted, and does not keep trying', async () => {
    const server = await mock({ bearer: 'tok-123' });
    const none: unknown = await clientFor(server.url, 'bearer', null).connect().catch((e: unknown) => e);
    expect(none).toMatchObject({ permanent: true, message: 'No key is saved for this server. Add its key, then reconnect.' });
    expect(server.requests).toHaveLength(0);
    const wrong: unknown = await clientFor(server.url, 'bearer', 'tok-wrong').connect().catch((e: unknown) => e);
    expect(wrong).toMatchObject({ permanent: true, message: 'The server did not accept the key saved for it. Check the key, then reconnect.' });
  });

  it('follows a redirect inside the saved origin and keeps using the new address', async () => {
    const server = await mock();
    const client = clientFor(`${server.origin}/moved`);
    await client.connect();
    expect((await client.callTool('echo', { text: 'x' })).content).toBe('x');
    expect(server.requests.filter((request) => request.path === '/moved')).toHaveLength(1);
  });

  it('refuses a redirect to another origin: nothing, and no key, is sent there (X-25)', async () => {
    const other = await mock();
    const server = await mock({ awayOrigin: other.origin });
    const calls: string[] = [];
    const watching: typeof fetch = (input, init) => {
      calls.push(String(input));
      return fetch(input, init);
    };
    const client = clientFor(`${server.origin}/away`, 'bearer', 'tok-123', watching);
    const err: unknown = await client.connect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).permanent).toBe(true);
    expect((err as McpError).message).toMatch(/different address/);
    expect(other.requests).toHaveLength(0);
    expect(calls.every((url) => url.startsWith(server.origin))).toBe(true);
  });

  it('a server that only takes an OAuth sign-in gets one request and a plain message: no look-up, no registration (X-47, SEC13)', async () => {
    const server = await mock({ oauthOnly: true });
    for (const [auth, token] of [['none', null], ['bearer', 'some-key']] as const) {
      server.requests.length = 0;
      const err: unknown = await clientFor(server.url, auth, token).connect().catch((e: unknown) => e);
      expect(err).toMatchObject({ permanent: true, message: MCP_NEEDS_SIGN_IN });
      // Exactly the one POST to the address the owner saved. Nothing went to /.well-known/..., /register or anywhere else.
      expect(server.requests.map((request) => `${request.method} ${request.path}`)).toEqual(['POST /mcp']);
      expect(JSON.stringify(server.requests)).not.toMatch(/client_name|redirect_uris|grant_types/);
    }
  });

  it('ends the connection when the server has forgotten the session, and tells the server when it closes one', async () => {
    const server = await mock();
    const client = clientFor(server.url);
    const reasons: string[] = [];
    client.onClose((reason) => reasons.push(reason));
    await client.connect();
    const second = clientFor(server.url);
    await second.connect();
    expect(server.sessions.size).toBe(2);
    await second.close();
    expect(server.sessions.size).toBe(1);
    expect(server.requests.at(-1)).toMatchObject({ method: 'DELETE', path: '/mcp' });

    server.forgetSessions();
    await expect(client.callTool('echo', { text: 'x' })).rejects.toMatchObject({ kind: 'closed' });
    expect(reasons).toEqual(['The add-on server ended the session.']);
  });

  it('reports a server that cannot be reached without leaking what was thrown', async () => {
    const server = await mock();
    await server.close();
    const err: unknown = await clientFor(server.url).connect().catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'closed', message: 'The add-on server could not be reached.' });
  });
});
