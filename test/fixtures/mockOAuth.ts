import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * In-process stand-in for a sign-in server (Google's or Microsoft's), built
 * on node built-ins only so vitest and Playwright can both import it.
 *
 * It is strict where the real ones are strict: the authorize address refuses
 * a request without a client id it knows, a loopback redirect, an S256
 * challenge and a state; the token address checks the PKCE verifier against
 * the challenge, the redirect address against the one the code was issued
 * for, and gives each code out once.
 */

export type AuthorizeMode =
  /** Redirects back with a code and the state it was given. */
  | 'approve'
  /** Redirects back with error=access_denied. */
  | 'deny'
  /** Redirects back with a code and a state the app never issued. */
  | 'wrong-state'
  /** Shows a page and never redirects, like a person who walked away. */
  | 'never-answer';

export interface MockOAuthOptions {
  clientId?: string;
  /** When set, the token address refuses a request without exactly this secret (Google's desktop clients). */
  clientSecret?: string;
  /**
   * Where the secret must be: 'post' (in the form, the default) or 'basic' (an Authorization header, both
   * parts form-encoded first, RFC 6749 section 2.3.1). A secret in the other place is refused, as a strict service does.
   */
  clientSecretIn?: 'post' | 'basic';
}

export interface RecordedOAuthRequest {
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
  scope: string;
  used: boolean;
}

interface IssuedAccess {
  scopes: string[];
  expiresAtMs: number;
  revoked: boolean;
  refreshToken?: string;
}

const LOOPBACK_REDIRECT = /^http:\/\/127\.0\.0\.1:\d{1,5}\/oauth\/callback$/;

// Shaped like a real Google client ID, because the registration form checks the shape before it saves one.
export const MOCK_CLIENT_ID = '1234567890-mockclientid.apps.googleusercontent.com';

export class MockOAuth {
  url = '';
  mode: AuthorizeMode = 'approve';
  /** The account that "signs in". */
  account = { email: 'owner@shop.example', emailVerified: true, mail: 'owner@shop.example' as string | null, userPrincipalName: 'owner@shop.example' };
  /** Seconds an access token lasts. */
  accessTokenLife = 3600;
  /** Granted instead of what was asked for, to play a person who unticked a permission. */
  grantOnly: string[] | null = null;
  /** Leaves the refresh token out of the code exchange. */
  omitRefreshToken = false;
  /** Hands out a new refresh token on every refresh and retires the old one (Microsoft does). */
  rotateRefreshTokens = false;
  /** The next answers of the token address, instead of the real ones: a status, or 'redirect'. */
  tokenFaults: (number | 'redirect')[] = [];
  /** Milliseconds the token address waits before answering, to let two refreshes overlap. */
  tokenDelayMs = 0;
  readonly requests: RecordedOAuthRequest[] = [];
  readonly revoked: string[] = [];

  private readonly clientId: string;
  private readonly clientSecret: string | undefined;
  private readonly clientSecretIn: 'post' | 'basic';
  private readonly codes = new Map<string, IssuedCode>();
  private readonly access = new Map<string, IssuedAccess>();
  private readonly refresh = new Map<string, { scopes: string[]; revoked: boolean }>();
  private server: Server | null = null;
  private counter = 0;

  constructor(options: MockOAuthOptions = {}) {
    this.clientId = options.clientId ?? MOCK_CLIENT_ID;
    this.clientSecret = options.clientSecret;
    this.clientSecretIn = options.clientSecretIn ?? 'post';
  }

  get endpoints(): { authUrl: string; tokenUrl: string; revokeUrl: string; userinfoUrl: string } {
    return { authUrl: `${this.url}/authorize`, tokenUrl: `${this.url}/token`, revokeUrl: `${this.url}/revoke`, userinfoUrl: `${this.url}/userinfo` };
  }

  /** The same, shaped for Microsoft: no revoke address, and the account read from /me. */
  get microsoftEndpoints(): { authUrl: string; tokenUrl: string; userinfoUrl: string } {
    return { authUrl: `${this.url}/authorize`, tokenUrl: `${this.url}/token`, userinfoUrl: `${this.url}/me` };
  }

  requestsTo(path: string): RecordedOAuthRequest[] {
    return this.requests.filter((request) => request.path === path);
  }

  /** What a resource server asks: is this Authorization header a live access token, and for what? */
  checkBearer(header: string | undefined): { scopes: string[] } | null {
    const token = header !== undefined && /^Bearer /i.test(header) ? header.slice(7).trim() : '';
    const entry = this.access.get(token);
    if (entry === undefined || entry.revoked || Date.now() >= entry.expiresAtMs) return null;
    return { scopes: entry.scopes };
  }

  /** An access token made out of thin air, for tests that do not sign in first. */
  mintAccessToken(scopes: string[] = [], lifeSeconds = 3600): string {
    const token = this.newToken('at');
    this.access.set(token, { scopes, expiresAtMs: Date.now() + lifeSeconds * 1000, revoked: false });
    return token;
  }

  /** Makes every access token handed out so far stop working, as if an hour had passed. */
  expireAccessTokens(): void {
    for (const entry of this.access.values()) entry.expiresAtMs = 0;
  }

  /** The account owner removed the app's access: every refresh from now on is answered invalid_grant. */
  revokeEverything(): void {
    for (const entry of this.refresh.values()) entry.revoked = true;
    for (const entry of this.access.values()) entry.revoked = true;
  }

  liveRefreshTokens(): string[] {
    return [...this.refresh.entries()].filter(([, entry]) => !entry.revoked).map(([token]) => token);
  }

  async start(): Promise<this> {
    const server = createServer((req, res) => void this.handle(req, res).catch(() => res.destroy()));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private newToken(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${this.counter}-${randomBytes(12).toString('hex')}`;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.url);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
    const record: RecordedOAuthRequest = {
      method: req.method ?? 'GET',
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      form,
      ...(req.headers.authorization !== undefined ? { authorization: req.headers.authorization } : {}),
      status: 0,
    };
    this.requests.push(record);
    const send = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
      record.status = status;
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/html' : 'application/json', ...headers });
      res.end(text);
    };

    if (url.pathname === '/authorize' && req.method === 'GET') return this.authorize(url, send);
    if (url.pathname === '/token' && req.method === 'POST') {
      if (this.tokenDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.tokenDelayMs));
      return this.token(form, send, req.headers.authorization);
    }
    if (url.pathname === '/revoke' && req.method === 'POST') {
      const token = form.token ?? '';
      const refresh = this.refresh.get(token);
      const access = this.access.get(token);
      if (refresh === undefined && access === undefined) return send(400, { error: 'invalid_token' });
      if (refresh !== undefined) {
        refresh.revoked = true;
        for (const entry of this.access.values()) if (entry.refreshToken === token) entry.revoked = true;
      }
      if (access !== undefined) access.revoked = true;
      this.revoked.push(token);
      return send(200, {});
    }
    if ((url.pathname === '/userinfo' || url.pathname === '/me') && req.method === 'GET') {
      if (this.checkBearer(req.headers.authorization) === null) return send(401, { error: { code: 'InvalidAuthenticationToken' } });
      if (url.pathname === '/userinfo') return send(200, { sub: '1234567890', email: this.account.email, email_verified: this.account.emailVerified });
      return send(200, { id: 'user-1', mail: this.account.mail, userPrincipalName: this.account.userPrincipalName });
    }
    send(404, { error: 'not_found' });
  }

  private authorize(url: URL, send: (status: number, body: unknown, headers?: Record<string, string>) => void): void {
    const q = url.searchParams;
    const redirectUri = q.get('redirect_uri') ?? '';
    const state = q.get('state') ?? '';
    const challenge = q.get('code_challenge') ?? '';
    const problems: string[] = [];
    if (q.get('client_id') !== this.clientId) problems.push('client_id');
    if (q.get('response_type') !== 'code') problems.push('response_type');
    if (!LOOPBACK_REDIRECT.test(redirectUri)) problems.push('redirect_uri');
    if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) problems.push('code_challenge');
    if (q.get('code_challenge_method') !== 'S256') problems.push('code_challenge_method');
    if (state.length < 32) problems.push('state');
    if ((q.get('scope') ?? '').trim() === '') problems.push('scope');
    // Like the real ones: a request that is wrong is shown an error page and never redirected anywhere.
    if (problems.length > 0) return send(400, { error: 'invalid_request', problems });
    if (this.mode === 'never-answer') return send(200, '<html><body>Sign in</body></html>');

    const back = new URL(redirectUri);
    if (this.mode === 'deny') {
      back.searchParams.set('error', 'access_denied');
      back.searchParams.set('state', state);
      return send(302, '', { location: back.toString() });
    }
    const code = this.newToken('code');
    this.codes.set(code, { challenge, redirectUri, scope: q.get('scope') ?? '', used: false });
    back.searchParams.set('code', code);
    back.searchParams.set('state', this.mode === 'wrong-state' ? randomBytes(32).toString('base64url') : state);
    send(302, '', { location: back.toString() });
  }

  private secretOk(form: Record<string, string>, authorization: string | undefined): boolean {
    if (this.clientSecret === undefined) return true;
    if (this.clientSecretIn === 'post') return form.client_secret === this.clientSecret && authorization === undefined;
    const encode = (text: string): string => encodeURIComponent(text).replace(/%20/g, '+');
    const expected = `Basic ${Buffer.from(`${encode(this.clientId)}:${encode(this.clientSecret)}`, 'utf8').toString('base64')}`;
    return authorization === expected && form.client_secret === undefined;
  }

  private token(form: Record<string, string>, send: (status: number, body: unknown, headers?: Record<string, string>) => void, authorization?: string): void {
    const fault = this.tokenFaults.shift();
    if (fault === 'redirect') return send(307, '', { location: 'http://127.0.0.1:9/elsewhere' });
    if (fault !== undefined) return send(fault, { error: fault >= 500 ? 'server_error' : 'invalid_request' });
    if (form.client_id !== this.clientId) return send(401, { error: 'invalid_client' });
    if (!this.secretOk(form, authorization)) return send(401, { error: 'invalid_client' });

    if (form.grant_type === 'authorization_code') {
      const issued = this.codes.get(form.code ?? '');
      if (issued === undefined) return send(400, { error: 'invalid_grant' });
      if (issued.used) return send(400, { error: 'invalid_grant', error_description: 'code already used' });
      issued.used = true;
      if (form.redirect_uri !== issued.redirectUri) return send(400, { error: 'invalid_grant', error_description: 'redirect_uri' });
      const verifier = form.code_verifier ?? '';
      if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier) || createHash('sha256').update(verifier).digest('base64url') !== issued.challenge) {
        return send(400, { error: 'invalid_grant', error_description: 'code_verifier' });
      }
      const scopes = this.grantOnly ?? issued.scope.split(' ').filter((scope) => scope !== '');
      const refreshToken = this.omitRefreshToken ? undefined : this.newToken('rt');
      if (refreshToken !== undefined) this.refresh.set(refreshToken, { scopes, revoked: false });
      const accessToken = this.newToken('at');
      this.access.set(accessToken, { scopes, expiresAtMs: Date.now() + this.accessTokenLife * 1000, revoked: false, ...(refreshToken !== undefined ? { refreshToken } : {}) });
      return send(200, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: this.accessTokenLife,
        scope: scopes.join(' '),
        ...(refreshToken !== undefined ? { refresh_token: refreshToken } : {}),
      });
    }

    if (form.grant_type === 'refresh_token') {
      const presented = form.refresh_token ?? '';
      const entry = this.refresh.get(presented);
      if (entry === undefined || entry.revoked) return send(400, { error: 'invalid_grant' });
      let next: string | undefined;
      if (this.rotateRefreshTokens) {
        entry.revoked = true;
        next = this.newToken('rt');
        this.refresh.set(next, { scopes: entry.scopes, revoked: false });
      }
      const accessToken = this.newToken('at');
      this.access.set(accessToken, { scopes: entry.scopes, expiresAtMs: Date.now() + this.accessTokenLife * 1000, revoked: false, refreshToken: next ?? presented });
      return send(200, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: this.accessTokenLife,
        scope: entry.scopes.join(' '),
        ...(next !== undefined ? { refresh_token: next } : {}),
      });
    }
    send(400, { error: 'unsupported_grant_type' });
  }
}

export async function startMockOAuth(options: MockOAuthOptions = {}): Promise<MockOAuth> {
  return new MockOAuth(options).start();
}
