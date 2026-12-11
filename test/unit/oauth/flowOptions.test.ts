/**
 * What phase 3 added to the sign-in flow: the answer must come from the
 * service that was asked (RFC 9207), a client secret can be presented in a
 * header, in the form or not at all, and extra parameters ride along to the
 * token address without ever replacing one the flow sets itself.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OAuthFlowConfig } from '../../../src/shared/oauth';
import { OAUTH_FAILURE_COPY } from '../../../src/shared/oauth';
import { rig } from './helpers';
import type { Rig } from './helpers';

interface TokenCall {
  form: Record<string, string>;
  authorization: string | undefined;
}

/** A sign-in service small enough to read in one look: it sends the browser straight back, and records what the token address was sent. */
class MiniIssuer {
  url = '';
  /** What is put into the answer as `iss`; null leaves it out. */
  iss: string | null = null;
  tokenCalls: TokenCall[] = [];
  private server: Server | null = null;

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      void this.handle(req).then(
        (answer) => {
          res.writeHead(answer.status, answer.headers);
          res.end(answer.body);
        },
        () => {
          res.writeHead(500);
          res.end();
        },
      );
    });
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', () => resolve()));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  private async handle(req: IncomingMessage): Promise<{ status: number; headers: Record<string, string>; body: string }> {
    const url = new URL(req.url ?? '/', this.url);
    if (url.pathname === '/authorize') {
      const back = new URL(url.searchParams.get('redirect_uri') ?? '');
      back.searchParams.set('code', 'code-1');
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      if (this.iss !== null) back.searchParams.set('iss', this.iss);
      return { status: 302, headers: { location: back.toString() }, body: '' };
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
      this.tokenCalls.push({ form, authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined });
      return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ access_token: `access-${this.tokenCalls.length}`, refresh_token: 'refresh-1', token_type: 'Bearer', expires_in: 3600 }) };
    }
    return { status: 404, headers: {}, body: '' };
  }
}

let issuer: MiniIssuer;
let r: Rig;
beforeEach(async () => {
  issuer = new MiniIssuer();
  await issuer.start();
  // A test build: loopback addresses are acceptable, and the "browser" is a fetch the service drives itself.
  r = await rig(null, { overrides: { browser: 'fetch' }, timeouts: { callbackMs: 3000, requestMs: 3000 } });
});
afterEach(async () => {
  await issuer.stop();
  await r.cleanup();
});

const config = (over: Partial<OAuthFlowConfig> = {}): OAuthFlowConfig => ({ authUrl: `${issuer.url}/authorize`, tokenUrl: `${issuer.url}/token`, clientId: 'client-1', scopes: ['read'], ...over });

describe('SEC13: the answer must come from the sign-in service that was asked', () => {
  it('accepts an answer that names the expected service, and one that names nobody when nothing was promised', async () => {
    issuer.iss = 'https://id.example';
    expect(await r.service.runFlow(config({ expectedIssuer: 'https://id.example' }))).toMatchObject({ accessToken: 'access-1' });
    issuer.iss = null;
    expect(await r.service.runFlow(config({ expectedIssuer: 'https://id.example' }))).toMatchObject({ accessToken: 'access-2' });
    // Without an expected service the parameter is not judged at all, as before.
    issuer.iss = 'https://whoever.example';
    expect(await r.service.runFlow(config())).toMatchObject({ accessToken: 'access-3' });
  });

  it('throws away an answer that names another service, before the code is sent anywhere', async () => {
    for (const iss of ['https://evil.example', 'https://id.example/', 'https://ID.example', 'https://id.example.evil.test']) {
      issuer.iss = iss;
      expect(await r.service.runFlow(config({ expectedIssuer: 'https://id.example' })), iss).toEqual({ error: 'issuer-mismatch' });
    }
    expect(issuer.tokenCalls).toEqual([]);
    expect(OAUTH_FAILURE_COPY['issuer-mismatch']).toMatch(/different sign-in service/);
  });

  it('where the service promised to name itself, an answer that does not is refused too', async () => {
    issuer.iss = null;
    expect(await r.service.runFlow(config({ expectedIssuer: 'https://id.example', requireIssParam: true }))).toEqual({ error: 'issuer-mismatch' });
    // Required, with nothing to compare against: there is no way to pass.
    issuer.iss = 'https://id.example';
    expect(await r.service.runFlow(config({ requireIssParam: true }))).toEqual({ error: 'issuer-mismatch' });
    expect(issuer.tokenCalls).toEqual([]);
    expect(await r.service.runFlow(config({ expectedIssuer: 'https://id.example', requireIssParam: true }))).toMatchObject({ accessToken: 'access-1' });
  });
});

describe('C2: how a client proves itself at the token address', () => {
  it('a public client sends no secret; a given secret goes in the form unless told otherwise', async () => {
    await r.service.runFlow(config());
    expect(issuer.tokenCalls[0]?.form).not.toHaveProperty('client_secret');
    expect(issuer.tokenCalls[0]?.authorization).toBeUndefined();
    await r.service.runFlow(config({ clientSecret: 'canary-client-secret' }));
    expect(issuer.tokenCalls[1]).toMatchObject({ form: { client_secret: 'canary-client-secret', client_id: 'client-1' }, authorization: undefined });
    await r.service.runFlow(config({ clientSecret: 'canary-client-secret', clientAuth: 'post' }));
    expect(issuer.tokenCalls[2]?.form.client_secret).toBe('canary-client-secret');
  });

  it('"basic" puts it in an Authorization header, form-encoded first, and leaves it out of the form', async () => {
    await r.service.runFlow(config({ clientId: 'client id+1', clientSecret: 'p@ss word/1', clientAuth: 'basic' }));
    const call = issuer.tokenCalls[0];
    expect(call?.form).not.toHaveProperty('client_secret');
    expect(Buffer.from((call?.authorization ?? '').replace(/^Basic /, ''), 'base64').toString('utf8')).toBe('client+id%2B1:p%40ss+word%2F1');
  });

  it('"none" sends no secret even when one was handed in', async () => {
    await r.service.runFlow(config({ clientSecret: 'canary-client-secret', clientAuth: 'none' }));
    expect(issuer.tokenCalls[0]?.form).not.toHaveProperty('client_secret');
    expect(issuer.tokenCalls[0]?.authorization).toBeUndefined();
  });

  it('a renewal proves itself the same way', async () => {
    const basic = config({ clientSecret: 'canary-client-secret', clientAuth: 'basic' });
    expect(await r.service.refresh(basic, 'refresh-1')).toMatchObject({ accessToken: 'access-1' });
    expect(issuer.tokenCalls[0]?.form).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'refresh-1' });
    expect(issuer.tokenCalls[0]?.form).not.toHaveProperty('client_secret');
    expect(issuer.tokenCalls[0]?.authorization).toMatch(/^Basic /);
    expect(await r.service.refresh(config({ clientSecret: 'canary-client-secret', clientAuth: 'none' }), 'refresh-2')).toMatchObject({ accessToken: 'access-2' });
    expect(issuer.tokenCalls[1]?.form).not.toHaveProperty('client_secret');
  });
});

describe('extra parameters for the token address', () => {
  it('ride along with the code exchange and with every renewal', async () => {
    const withResource = config({ extraTokenParams: { resource: 'https://mcp.example/mcp' } });
    await r.service.runFlow(withResource);
    expect(issuer.tokenCalls[0]?.form).toMatchObject({ grant_type: 'authorization_code', code: 'code-1', resource: 'https://mcp.example/mcp' });
    await r.service.refresh(withResource, 'refresh-1');
    expect(issuer.tokenCalls[1]?.form).toMatchObject({ grant_type: 'refresh_token', resource: 'https://mcp.example/mcp' });
  });

  it('can never replace a parameter the flow sets itself', async () => {
    await r.service.runFlow(config({ extraTokenParams: { grant_type: 'client_credentials', code: 'stolen', client_id: 'other', redirect_uri: 'https://evil.example/cb', code_verifier: 'known', client_secret: 'x', refresh_token: 'y', audience: 'kept' } }));
    const form = issuer.tokenCalls[0]?.form ?? {};
    expect(form).toMatchObject({ grant_type: 'authorization_code', code: 'code-1', client_id: 'client-1', audience: 'kept' });
    expect(form.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    expect(form.code_verifier).not.toBe('known');
    expect(form).not.toHaveProperty('client_secret');
    expect(form).not.toHaveProperty('refresh_token');
  });
});
