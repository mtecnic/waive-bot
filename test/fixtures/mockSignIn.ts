import { createServer, request as httpRequest } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MockOAuth } from './mockOAuth';

/**
 * Stand-in for a model provider's sign-in programme: the sign-in service
 * (the same strict one the mailbox tests use) and, on another port, the API
 * that takes the token. Two origins, because the token is released for the
 * API's origin only and tests have to be able to tell the two apart.
 *
 * This is NOT OpenAI's programme and copies nothing of it: no client id, no
 * address and no parameter of the real one appears here. It only plays the
 * standard authorization-code flow a programme of that kind is built on.
 */
export const MOCK_SIGNIN_CLIENT_ID = 'owner-enrolled-client-id';

export interface MockSignIn {
  /** The sign-in service. Its modes and faults are the tests' to set. */
  oauth: MockOAuth;
  /** The API the token is for. */
  apiOrigin: string;
  /** Authorization headers the API was sent, in order. */
  apiCalls: { path: string; authorization: string | undefined; accepted: boolean }[];
  /** What the owner would type into the four fields. */
  routeSettings(extra?: Record<string, unknown>): Record<string, unknown>;
  /**
   * From now on a request that carries a live token is passed on to this origin (a mock model server), without
   * the Authorization header: the API "is" that model server once it has accepted the token.
   */
  setUpstream(origin: string): void;
  stop(): Promise<void>;
}

export async function startMockSignIn(): Promise<MockSignIn> {
  const oauth = await new MockOAuth({ clientId: MOCK_SIGNIN_CLIENT_ID }).start();
  const apiCalls: MockSignIn['apiCalls'] = [];
  let upstream: URL | null = null;
  const api: Server = createServer((req, res) => {
    const accepted = oauth.checkBearer(req.headers.authorization) !== null;
    apiCalls.push({ path: (req.url ?? '/').split('?')[0] ?? '/', authorization: req.headers.authorization, accepted });
    if (accepted && upstream !== null) {
      const headers = { ...req.headers, host: upstream.host };
      delete headers.authorization;
      // A connection of its own for each request: the caller says `connection: close`, and a pooled one is not kept.
      const onward = httpRequest({ hostname: upstream.hostname, port: upstream.port, path: req.url, method: req.method ?? 'GET', headers, agent: false }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      });
      onward.on('error', () => res.destroy());
      res.on('close', () => onward.destroy());
      req.pipe(onward);
      return;
    }
    req.resume();
    if (!accepted) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not signed in' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'stand-in-model', object: 'model' }] }));
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const apiOrigin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  return {
    oauth,
    apiOrigin,
    apiCalls,
    routeSettings: (extra = {}) => ({
      enabled: true,
      clientId: MOCK_SIGNIN_CLIENT_ID,
      authUrl: oauth.endpoints.authUrl,
      tokenUrl: oauth.endpoints.tokenUrl,
      revokeUrl: oauth.endpoints.revokeUrl,
      apiBaseUrl: `${apiOrigin}/v1`,
      scopes: ['model.use'],
      ...extra,
    }),
    setUpstream(origin) {
      upstream = new URL(origin);
    },
    async stop() {
      await oauth.stop();
      api.closeAllConnections();
      await new Promise<void>((resolve) => api.close(() => resolve()));
    },
  };
}
