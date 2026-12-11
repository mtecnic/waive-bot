import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Stand-ins for an add-on (MCP) server that demands a sign-in, and for the
 * sign-in service it names. Node built-ins only, so vitest and Playwright
 * can both import it. Two servers on two ports, because the two are two
 * origins in real life and several checks are about telling them apart.
 *
 * Written from the public texts (RFC 9728, RFC 8414, RFC 8707, RFC 9207,
 * RFC 7636 and the Model Context Protocol's authorization chapter). Nothing
 * here was checked against a real server or a real sign-in service.
 *
 * `variant` plays one fault at a time:
 * - 'dcr-only': the service takes only apps that register themselves;
 * - 'wrong-iss': the browser's answer names another service;
 * - 'missing-iss': the service says it names itself, and then does not;
 * - 'no-s256': the service does not list S256;
 * - 'other-resource': the server's metadata is for another address;
 * - 'metadata-redirects': the server's metadata address sends the caller elsewhere;
 * - 'other-audience': the service hands out access meant for another server.
 */
export type McpAuthVariant = 'ok' | 'dcr-only' | 'wrong-iss' | 'missing-iss' | 'no-s256' | 'other-resource' | 'metadata-redirects' | 'other-audience';

export interface MockMcpAuthOptions {
  variant?: McpAuthVariant;
  /** A client id the "owner registered beforehand". */
  clientId?: string;
  /** Seconds an access token lasts. */
  accessTokenLife?: number;
}

export interface RecordedAuthRequest {
  /** Which of the two servers got it. */
  at: 'server' | 'issuer';
  method: string;
  path: string;
  query: Record<string, string>;
  form: Record<string, string>;
  authorization?: string;
  status: number;
}

interface IssuedCode {
  challenge: string;
  redirectUri: string;
  clientId: string;
  resource: string;
  scope: string;
  used: boolean;
}

interface IssuedAccess {
  audience: string;
  expiresAtMs: number;
  revoked: boolean;
}

export const MOCK_MCP_CLIENT_ID = 'preregistered-desktop-client';
const LOOPBACK_REDIRECT = /^http:\/\/127\.0\.0\.1:\d{1,5}\/oauth\/callback$/;

const TOOLS = [{ name: 'whoami', description: 'Says whether the request was signed in.', inputSchema: { type: 'object', properties: {} } }];

async function readAll(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export class MockMcpAuth {
  /** The add-on server. */
  origin = '';
  /** The sign-in service. */
  issuer = '';
  readonly variant: McpAuthVariant;
  readonly clientId: string;
  accessTokenLife: number;
  /** Hands out a new refresh token on every renewal and retires the old one. */
  rotateRefreshTokens = false;
  /** Milliseconds the token address waits before answering, to let two renewals overlap. */
  tokenDelayMs = 0;
  /** From now on the server's metadata names this sign-in service instead of its own. */
  nowNamesIssuer: string | null = null;
  /** The browser's answer carries a state the app never issued, as an answer meant for another sign-in would. */
  answerWithForeignState = false;
  /** A Client ID Metadata Document address the service accepts as a client id (it "fetched" it). */
  acceptedMetadataUrl: string | null = null;
  readonly requests: RecordedAuthRequest[] = [];
  readonly revoked: string[] = [];
  readonly sessions = new Set<string>();

  private readonly codes = new Map<string, IssuedCode>();
  private readonly access = new Map<string, IssuedAccess>();
  private readonly refresh = new Map<string, { audience: string; clientId: string; revoked: boolean }>();
  private resourceServer: Server | null = null;
  private issuerServer: Server | null = null;
  private counter = 0;

  constructor(options: MockMcpAuthOptions = {}) {
    this.variant = options.variant ?? 'ok';
    this.clientId = options.clientId ?? MOCK_MCP_CLIENT_ID;
    this.accessTokenLife = options.accessTokenLife ?? 3600;
  }

  /** The address the owner saves. */
  get url(): string {
    return `${this.origin}/mcp`;
  }

  /** What the tokens are for, as the server's metadata says it. */
  get resource(): string {
    return this.variant === 'other-resource' ? 'https://another-server.example/mcp' : this.url;
  }

  requestsTo(at: 'server' | 'issuer', path: string): RecordedAuthRequest[] {
    return this.requests.filter((request) => request.at === at && request.path === path);
  }

  /** Every access token handed out so far stops working, as if its time had passed. */
  expireAccessTokens(): void {
    for (const entry of this.access.values()) entry.expiresAtMs = 0;
  }

  /** The owner withdrew the app's access at the service: renewals are answered invalid_grant from now on. */
  revokeEverything(): void {
    for (const entry of this.refresh.values()) entry.revoked = true;
    for (const entry of this.access.values()) entry.revoked = true;
  }

  liveAccessTokens(): string[] {
    return [...this.access.entries()].filter(([, entry]) => !entry.revoked && Date.now() < entry.expiresAtMs).map(([token]) => token);
  }

  async start(): Promise<this> {
    const listen = async (at: 'server' | 'issuer'): Promise<Server> => {
      const server = createServer((req, res) => void this.handle(at, req, res).catch(() => res.destroy()));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      return server;
    };
    this.resourceServer = await listen('server');
    this.issuerServer = await listen('issuer');
    this.origin = `http://127.0.0.1:${(this.resourceServer.address() as AddressInfo).port}`;
    this.issuer = `http://127.0.0.1:${(this.issuerServer.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    for (const server of [this.resourceServer, this.issuerServer]) {
      if (server === null) continue;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    this.resourceServer = null;
    this.issuerServer = null;
  }

  private newToken(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${this.counter}-${randomBytes(12).toString('hex')}`;
  }

  private bearerOk(header: string | undefined): boolean {
    const token = header !== undefined && /^Bearer /i.test(header) ? header.slice(7).trim() : '';
    const entry = this.access.get(token);
    // A server takes only access that was made out to it: the audience is the point of asking with `resource`.
    return entry !== undefined && !entry.revoked && Date.now() < entry.expiresAtMs && entry.audience === this.url;
  }

  private async handle(at: 'server' | 'issuer', req: IncomingMessage, res: ServerResponse): Promise<void> {
    const base = at === 'server' ? this.origin : this.issuer;
    const url = new URL(req.url ?? '/', base);
    const raw = await readAll(req);
    const isForm = (req.headers['content-type'] ?? '').includes('application/x-www-form-urlencoded');
    const record: RecordedAuthRequest = {
      at,
      method: req.method ?? 'GET',
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      form: isForm ? Object.fromEntries(new URLSearchParams(raw)) : {},
      ...(req.headers.authorization !== undefined ? { authorization: req.headers.authorization } : {}),
      status: 0,
    };
    this.requests.push(record);
    const send = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
      record.status = status;
      const text = body === null ? '' : typeof body === 'string' ? body : JSON.stringify(body);
      res.writeHead(status, { ...(body !== null ? { 'content-type': typeof body === 'string' ? 'text/html' : 'application/json' } : {}), ...headers });
      res.end(text);
    };
    if (at === 'server') return this.handleServer(req, url, raw, send);
    return this.handleIssuer(req, url, record.form, send);
  }

  // ----- The add-on server ---------------------------------------------------

  private handleServer(req: IncomingMessage, url: URL, raw: string, send: (status: number, body: unknown, headers?: Record<string, string>) => void): void {
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp' || url.pathname === '/.well-known/oauth-protected-resource') {
      if (this.variant === 'metadata-redirects') return send(302, null, { location: 'http://127.0.0.1:9/.well-known/oauth-protected-resource' });
      return send(200, { resource: this.resource, authorization_servers: [this.nowNamesIssuer ?? this.issuer], scopes_supported: ['tools.read'], bearer_methods_supported: ['header'] });
    }
    if (url.pathname !== '/mcp') return send(404, null);
    if (!this.bearerOk(req.headers.authorization)) {
      return send(401, null, { 'www-authenticate': `Bearer resource_metadata="${this.origin}/.well-known/oauth-protected-resource/mcp", scope="tools.read"` });
    }
    const session = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : undefined;
    if (req.method === 'DELETE') {
      if (session !== undefined) this.sessions.delete(session);
      return send(200, null);
    }
    // The listening stream is not offered, as many servers do not offer it.
    if (req.method !== 'POST') return send(405, null);
    let message: { id?: number | string; method?: string; params?: Record<string, unknown> };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      return send(400, null);
    }
    if (message.method === 'initialize') {
      const id = randomUUID();
      this.sessions.add(id);
      const offered = typeof message.params?.['protocolVersion'] === 'string' ? message.params['protocolVersion'] : '';
      return send(200, { jsonrpc: '2.0', id: message.id, result: { protocolVersion: offered, capabilities: { tools: {} }, serverInfo: { name: 'stand-in-signed-in', version: '1.0.0' } } }, { 'mcp-session-id': id });
    }
    if (session === undefined || !this.sessions.has(session)) return send(session === undefined ? 400 : 404, null);
    if (message.id === undefined) return send(202, null);
    if (message.method === 'ping') return send(200, { jsonrpc: '2.0', id: message.id, result: {} });
    if (message.method === 'tools/list') return send(200, { jsonrpc: '2.0', id: message.id, result: { tools: TOOLS } });
    if (message.method === 'tools/call' && message.params?.['name'] === 'whoami') {
      return send(200, { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'signed-in=yes' }] } });
    }
    send(200, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
  }

  // ----- The sign-in service -------------------------------------------------

  private knownClient(clientId: string | undefined | null): boolean {
    if (clientId === undefined || clientId === null || clientId === '') return false;
    if (this.variant === 'dcr-only') return false;
    return clientId === this.clientId || (this.acceptedMetadataUrl !== null && clientId === this.acceptedMetadataUrl);
  }

  private async handleIssuer(req: IncomingMessage, url: URL, form: Record<string, string>, send: (status: number, body: unknown, headers?: Record<string, string>) => void): Promise<void> {
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return send(200, {
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/authorize`,
        token_endpoint: `${this.issuer}/token`,
        revocation_endpoint: `${this.issuer}/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: this.variant === 'no-s256' ? ['plain'] : ['S256'],
        authorization_response_iss_parameter_supported: true,
        scopes_supported: ['tools.read', 'tools.write', 'admin'],
        ...(this.variant === 'dcr-only' ? { registration_endpoint: `${this.issuer}/register` } : { client_id_metadata_document_supported: true }),
      });
    }
    // A request here is recorded; the tests fail on any. The answer is what a service that registers anyone would give.
    if (url.pathname === '/register') return send(201, { client_id: 'registered-on-the-spot', redirect_uris: [] });
    if (url.pathname === '/authorize' && req.method === 'GET') return this.authorize(url, send);
    if (url.pathname === '/token' && req.method === 'POST') {
      if (this.tokenDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.tokenDelayMs));
      return this.token(form, send);
    }
    if (url.pathname === '/revoke' && req.method === 'POST') {
      const token = form['token'] ?? '';
      const refresh = this.refresh.get(token);
      const access = this.access.get(token);
      if (refresh === undefined && access === undefined) return send(400, { error: 'invalid_token' });
      if (refresh !== undefined) {
        refresh.revoked = true;
        // Withdrawing the sign-in withdraws what it handed out.
        for (const entry of this.access.values()) entry.revoked = true;
      }
      if (access !== undefined) access.revoked = true;
      this.revoked.push(token);
      return send(200, {});
    }
    send(404, { error: 'not_found' });
  }

  private authorize(url: URL, send: (status: number, body: unknown, headers?: Record<string, string>) => void): void {
    const q = url.searchParams;
    const redirectUri = q.get('redirect_uri') ?? '';
    const state = q.get('state') ?? '';
    const challenge = q.get('code_challenge') ?? '';
    const resource = q.get('resource') ?? '';
    const problems: string[] = [];
    if (!this.knownClient(q.get('client_id'))) problems.push('client_id');
    if (q.get('response_type') !== 'code') problems.push('response_type');
    if (!LOOPBACK_REDIRECT.test(redirectUri)) problems.push('redirect_uri');
    if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) problems.push('code_challenge');
    if (q.get('code_challenge_method') !== 'S256') problems.push('code_challenge_method');
    if (state.length < 32) problems.push('state');
    if (resource !== this.resource) problems.push('resource');
    if (problems.length > 0) return send(400, { error: 'invalid_request', problems });

    const code = this.newToken('code');
    this.codes.set(code, { challenge, redirectUri, clientId: q.get('client_id') ?? '', resource, scope: q.get('scope') ?? '', used: false });
    const back = new URL(redirectUri);
    back.searchParams.set('code', code);
    back.searchParams.set('state', this.answerWithForeignState ? randomBytes(32).toString('base64url') : state);
    if (this.variant === 'wrong-iss') back.searchParams.set('iss', 'https://another-service.example');
    else if (this.variant !== 'missing-iss') back.searchParams.set('iss', this.issuer);
    send(302, null, { location: back.toString() });
  }

  private token(form: Record<string, string>, send: (status: number, body: unknown, headers?: Record<string, string>) => void): void {
    if (!this.knownClient(form['client_id'])) return send(401, { error: 'invalid_client' });
    // A public client: a secret here would mean the app sent something it should not have.
    if (form['client_secret'] !== undefined) return send(400, { error: 'invalid_request', error_description: 'client_secret' });
    const audience = this.variant === 'other-audience' ? 'https://another-server.example/mcp' : (form['resource'] ?? '');

    if (form['grant_type'] === 'authorization_code') {
      const issued = this.codes.get(form['code'] ?? '');
      if (issued === undefined || issued.used) return send(400, { error: 'invalid_grant' });
      issued.used = true;
      if (form['redirect_uri'] !== issued.redirectUri || form['client_id'] !== issued.clientId) return send(400, { error: 'invalid_grant' });
      if (form['resource'] !== issued.resource) return send(400, { error: 'invalid_target' });
      const verifier = form['code_verifier'] ?? '';
      if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) || createHash('sha256').update(verifier).digest('base64url') !== issued.challenge) {
        return send(400, { error: 'invalid_grant', error_description: 'code_verifier' });
      }
      const refreshToken = this.newToken('rt');
      this.refresh.set(refreshToken, { audience, clientId: issued.clientId, revoked: false });
      const accessToken = this.newToken('at');
      this.access.set(accessToken, { audience, expiresAtMs: Date.now() + this.accessTokenLife * 1000, revoked: false });
      return send(200, { access_token: accessToken, token_type: 'Bearer', expires_in: this.accessTokenLife, refresh_token: refreshToken, ...(issued.scope !== '' ? { scope: issued.scope } : {}) });
    }

    if (form['grant_type'] === 'refresh_token') {
      const presented = form['refresh_token'] ?? '';
      const entry = this.refresh.get(presented);
      if (entry === undefined || entry.revoked || entry.clientId !== form['client_id']) return send(400, { error: 'invalid_grant' });
      if (form['resource'] !== entry.audience && this.variant !== 'other-audience') return send(400, { error: 'invalid_target' });
      let next: string | undefined;
      if (this.rotateRefreshTokens) {
        entry.revoked = true;
        next = this.newToken('rt');
        this.refresh.set(next, { audience: entry.audience, clientId: entry.clientId, revoked: false });
      }
      const accessToken = this.newToken('at');
      this.access.set(accessToken, { audience: entry.audience, expiresAtMs: Date.now() + this.accessTokenLife * 1000, revoked: false });
      return send(200, { access_token: accessToken, token_type: 'Bearer', expires_in: this.accessTokenLife, ...(next !== undefined ? { refresh_token: next } : {}) });
    }
    send(400, { error: 'unsupported_grant_type' });
  }
}

export async function startMockMcpAuth(options: MockMcpAuthOptions = {}): Promise<MockMcpAuth> {
  return new MockMcpAuth(options).start();
}
