/**
 * The host's side of an add-on server the owner signs in to (SEC13): the
 * sign-in's token is used like a key, but only ever as a broker handle; a
 * missing or refused sign-in is reported as `needsSignIn` and not retried;
 * and nothing in this process looks up or registers anything (X-47).
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createMcpClient, McpError } from '../../../src/agent-host/mcp/client';
import { createMcpService } from '../../../src/agent-host/mcp/service';
import type { McpHostStatus, McpServiceDeps } from '../../../src/agent-host/mcp/service';
import { createHttpTransport, MCP_NEEDS_SIGN_IN, MCP_SIGN_IN_AGAIN, MCP_SIGN_IN_FIRST, MCP_SIGN_IN_NOT_POSSIBLE } from '../../../src/agent-host/mcp/transport';
import { startStdioService } from '../../../src/agent-host/sandbox/stdioService';
import { createToolRegistry } from '../../../src/agent-host/tools/registry';
import { mcpToolName } from '../../../src/shared/mcp';
import { Settings } from '../../../src/shared/settings';
import { manualTimers } from '../../fixtures/loopHarness';
import { servicePolicyIn } from '../../fixtures/mcp/helpers';
import { startMockMcpHttp } from '../../fixtures/mcp/httpServer';
import { startMockMcpAuth } from '../../fixtures/mockMcpAuth';
import type { MockMcpAuth } from '../../fixtures/mockMcpAuth';
import { WAIT_MS, until } from '../../fixtures/waits';

const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wb-mcp-oauth-')));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const HANDLE = `wbh_${'h'.repeat(40)}`;
const stoppers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stoppers.splice(0)) await stop();
});

async function signedInMock(): Promise<{ mock: MockMcpAuth; token: string; brokerFetch: typeof fetch; brokered: string[] }> {
  const mock = await startMockMcpAuth();
  stoppers.push(() => mock.stop());
  // Access made out to this server, obtained the way main would: here it is conjured through the stand-in's own token address.
  const state = 's'.repeat(40);
  const verifier = 'v'.repeat(50);
  const { createHash } = await import('node:crypto');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const redirect = 'http://127.0.0.1:9/oauth/callback';
  const authorize = new URL(`${mock.issuer}/authorize`);
  for (const [name, value] of Object.entries({ client_id: mock.clientId, response_type: 'code', redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state, resource: mock.url })) authorize.searchParams.set(name, value);
  const back = await fetch(authorize, { redirect: 'manual' });
  const code = new URL(back.headers.get('location') ?? '').searchParams.get('code') ?? '';
  const reply = await fetch(`${mock.issuer}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: mock.clientId, code_verifier: verifier, resource: mock.url }).toString(),
  });
  const token = ((await reply.json()) as { access_token: string }).access_token;
  mock.requests.length = 0;
  const brokered: string[] = [];
  /** What the main process does: the handle is swapped for the token on a request to the server's own origin. */
  const brokerFetch: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    brokered.push(`${init?.method ?? 'GET'} ${String(input)} ${headers.get('authorization') ?? ''}`);
    if (headers.get('authorization') === `Bearer ${HANDLE}` && String(input).startsWith(mock.origin)) headers.set('authorization', `Bearer ${token}`);
    return fetch(input, { ...init, headers });
  };
  return { mock, token, brokerFetch, brokered };
}

function serviceFor(servers: unknown[], over: Partial<McpServiceDeps>): { service: ReturnType<typeof createMcpService>; registry: ReturnType<typeof createToolRegistry>; timers: ReturnType<typeof manualTimers>; status(): McpHostStatus[] } {
  const registry = createToolRegistry();
  const timers = manualTimers();
  const settings = Settings.parse({ mcp: { servers } });
  const service = createMcpService({
    settings: () => settings,
    registry,
    servicePolicy: (id) => Promise.resolve(servicePolicyIn(base, id)),
    startService: startStdioService,
    resolveToken: () => Promise.resolve(null),
    fetch,
    audit: () => undefined,
    onStatus: () => undefined,
    connectTimeoutMs: 10_000,
    timers,
    now: () => new Date('2026-06-01T00:00:00.000Z'),
    log: () => undefined,
    ...over,
  });
  stoppers.push(() => service.shutdown());
  service.start();
  service.sync(settings);
  return { service, registry, timers, status: () => service.status() as McpHostStatus[] };
}

async function settled(status: () => McpHostStatus[]): Promise<void> {
  await until(() => !status().some((s) => s.state === 'connecting'), 'every connection to be made or given up', Math.max(WAIT_MS, 10_000));
}

describe('an add-on server the owner signs in to, on the host (SEC13)', () => {
  it('uses the sign-in like a key, as a handle through the main process\'s fetch, and never fetches by itself', async () => {
    const { mock, token, brokerFetch, brokered } = await signedInMock();
    const asked: string[] = [];
    const w = serviceFor([{ id: 'remote', label: 'Remote', transport: { kind: 'http', url: mock.url, auth: 'oauth', oauthIssuer: mock.issuer }, toolAllowlist: ['whoami'], readOnlyTools: ['whoami'] }], {
      brokerFetch,
      fetch: () => Promise.reject(new Error('the host must not fetch by itself for a server that signs in')),
      resolveToken: (id, via) => (asked.push(`${id}:${via ?? 'raw'}`), Promise.resolve(HANDLE)),
    });
    await settled(w.status);
    // The turn boundary: this is where a connected server's tools reach the registry.
    await w.service.whenSettled(0);
    expect(w.status()).toMatchObject([{ id: 'remote', state: 'ready' }]);
    expect(w.status()[0]?.needsSignIn).toBeUndefined();
    // Always asked for as a handle, whatever else is switched on.
    expect(new Set(asked)).toEqual(new Set(['remote:broker']));
    const noted: string[] = [];
    const result = await w.registry.get(mcpToolName('remote', 'whoami'))?.run({}, { botId: 'assistant', runId: 'r', signal: new AbortController().signal, noteSecret: (value: string) => noted.push(value) } as never);
    expect(result?.modelText).toContain('signed-in=yes');
    // The host only ever held the handle: every request it built carried that, and nothing it noted is the token.
    expect(brokered.length).toBeGreaterThan(2);
    expect(brokered.every((line) => line.endsWith(`Bearer ${HANDLE}`))).toBe(true);
    expect(JSON.stringify([brokered, noted, w.status()])).not.toContain(token);
    // Only the server's own address was contacted: no metadata, no registration (X-47).
    expect(new Set(mock.requests.map((request) => `${request.at} ${request.path}`))).toEqual(new Set(['server /mcp']));
  }, 30_000);

  it('without a sign-in nothing is sent at all, the status says needsSignIn, and nothing is retried', async () => {
    const { mock, brokerFetch } = await signedInMock();
    const w = serviceFor([{ id: 'remote', label: 'Remote', transport: { kind: 'http', url: mock.url, auth: 'oauth' }, toolAllowlist: ['whoami'] }], { brokerFetch, resolveToken: () => Promise.resolve(null) });
    await settled(w.status);
    expect(w.status()).toMatchObject([{ id: 'remote', state: 'error', error: MCP_SIGN_IN_FIRST, needsSignIn: true }]);
    expect(w.timers.pending()).toBe(0);
    expect(mock.requests).toHaveLength(0);
  });

  it('a sign-in the server no longer accepts is reported as needsSignIn: one request, no look-up, no retry', async () => {
    const { mock, brokerFetch } = await signedInMock();
    mock.revokeEverything();
    const w = serviceFor([{ id: 'remote', label: 'Remote', transport: { kind: 'http', url: mock.url, auth: 'oauth' }, toolAllowlist: ['whoami'] }], { brokerFetch, resolveToken: () => Promise.resolve(HANDLE) });
    await settled(w.status);
    expect(w.status()).toMatchObject([{ id: 'remote', state: 'error', error: MCP_SIGN_IN_AGAIN, needsSignIn: true }]);
    expect(w.timers.pending()).toBe(0);
    expect(mock.requests.map((request) => `${request.at} ${request.method} ${request.path}`)).toEqual(['server POST /mcp']);
  });

  it('a token that is not a handle is never used, and without the main process\'s fetch no sign-in server is contacted', async () => {
    const { mock, brokerFetch } = await signedInMock();
    const raw = serviceFor([{ id: 'remote', label: 'Remote', transport: { kind: 'http', url: mock.url, auth: 'oauth' }, toolAllowlist: [] }], { brokerFetch, resolveToken: () => Promise.resolve('a-raw-token-that-should-never-arrive') });
    await settled(raw.status);
    expect(raw.status()).toMatchObject([{ state: 'error', error: MCP_SIGN_IN_FIRST, needsSignIn: true }]);
    expect(mock.requests).toHaveLength(0);

    const noBroker = serviceFor([{ id: 'remote', label: 'Remote', transport: { kind: 'http', url: mock.url, auth: 'oauth' }, toolAllowlist: [] }], { resolveToken: () => Promise.resolve(HANDLE) });
    await settled(noBroker.status);
    expect(noBroker.status()).toMatchObject([{ state: 'error', error: MCP_SIGN_IN_NOT_POSSIBLE }]);
    expect(noBroker.timers.pending()).toBe(0);
    expect(mock.requests).toHaveLength(0);
  });

  it('a server saved without a sign-in that wants one is still refused with one request, and now says how to set it up', async () => {
    const server = await startMockMcpHttp({ oauthOnly: true });
    stoppers.push(() => server.close());
    for (const [auth, token] of [['none', null], ['bearer', 'some-key']] as const) {
      server.requests.length = 0;
      const client = createMcpClient(createHttpTransport({ kind: 'http', url: server.url, auth }, { fetch, token: () => Promise.resolve(token), log: () => undefined }), {
        clientName: 'waivebot',
        clientVersion: '1',
        requestTimeoutMs: 5000,
        maxResultBytes: 1000,
        log: () => undefined,
      });
      const err: unknown = await client.connect().catch((e: unknown) => e);
      await client.close();
      expect(err).toBeInstanceOf(McpError);
      expect(err).toMatchObject({ permanent: true, needsSignIn: true, message: MCP_NEEDS_SIGN_IN });
      expect(server.requests.map((request) => `${request.method} ${request.path}`)).toEqual(['POST /mcp']);
    }
    expect(MCP_NEEDS_SIGN_IN).toMatch(/Sign in in the browser/);
    expect(MCP_NEEDS_SIGN_IN).not.toMatch(/does not offer/);
  });
});
