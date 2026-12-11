import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * One server on this machine that stands in for each of the three search
 * services, told apart by the path each one is asked at:
 *
 *   SearXNG  GET  /search?q=&format=json           -> { results: [{ title, url, content }] }
 *   Brave    GET  /res/v1/web/search?q=&count=     -> { web: { results: [{ title, url, description }] } }
 *   Tavily   POST /search  { query, max_results }  -> { results: [{ title, url, content }] }
 *
 * The shapes follow each service's public documentation; no real service
 * was contacted to make this. Every request is recorded with its headers,
 * so a test can check where a key went and where it did not.
 */
export type MockSearchKind = 'searxng' | 'brave' | 'tavily';

export interface MockSearchRequest {
  kind: MockSearchKind | 'unknown';
  method: string;
  path: string;
  query: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  /** When the request arrived (epoch milliseconds), so a test can see how far apart two were. */
  at: number;
}

export interface MockSearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface MockSearch {
  port: number;
  /** "http://127.0.0.1:<port>": what a provider's address, or a test override, is set to. */
  origin: string;
  requests: MockSearchRequest[];
  /** What a service answers with from now on. */
  results(kind: MockSearchKind, hits: MockSearchHit[]): void;
  /** The next `times` requests to this service are answered 429, with these headers. */
  rateLimit(kind: MockSearchKind, options?: { times?: number; headers?: Record<string, string> }): void;
  /** Headers added to every ordinary answer of this service (quota headers, for one). */
  headers(kind: MockSearchKind, headers: Record<string, string>): void;
  /** The key this service accepts. Unset: any key. A request with another key is answered 401. */
  expectKey(kind: 'brave' | 'tavily', key: string): void;
  /** Answer the next `times` requests to this service with this status and body. */
  failNext(kind: MockSearchKind, status: number, body?: string, times?: number): void;
  /** SearXNG with its JSON output switched off answers 403, as a real server does. */
  jsonDisabled(on: boolean): void;
  close(): Promise<void>;
}

interface KindState {
  hits: MockSearchHit[];
  limited: number;
  limitHeaders: Record<string, string>;
  headers: Record<string, string>;
  key?: string;
  fail: { status: number; body: string }[];
}

const fresh = (): KindState => ({ hits: [], limited: 0, limitHeaders: {}, headers: {}, fail: [] });

export async function startMockSearch(): Promise<MockSearch> {
  const states: Record<MockSearchKind, KindState> = { searxng: fresh(), brave: fresh(), tavily: fresh() };
  const requests: MockSearchRequest[] = [];
  let jsonOff = false;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://mock.invalid');
      const body = Buffer.concat(chunks).toString('utf8');
      const method = req.method ?? 'GET';
      let kind: MockSearchKind | 'unknown' = 'unknown';
      let query = '';
      if (method === 'GET' && url.pathname === '/res/v1/web/search') {
        kind = 'brave';
        query = url.searchParams.get('q') ?? '';
      } else if (method === 'GET' && url.pathname.endsWith('/search')) {
        kind = 'searxng';
        query = url.searchParams.get('q') ?? '';
      } else if (method === 'POST' && url.pathname === '/search') {
        kind = 'tavily';
        try {
          query = String((JSON.parse(body) as { query?: unknown }).query ?? '');
        } catch {
          query = '';
        }
      }
      requests.push({ kind, method, path: url.pathname, query, headers: req.headers, body, at: Date.now() });
      const send = (status: number, payload: unknown, headers: Record<string, string> = {}): void => {
        const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(text);
      };
      if (kind === 'unknown') return send(404, { error: 'not found' });
      const state = states[kind];
      if (state.limited > 0) {
        state.limited -= 1;
        return send(429, { error: 'rate limited' }, state.limitHeaders);
      }
      const failure = state.fail.shift();
      if (failure !== undefined) return send(failure.status, failure.body);
      if (kind === 'searxng') {
        if (jsonOff || url.searchParams.get('format') !== 'json') return send(403, '<html>Forbidden</html>');
        return send(200, { query, results: state.hits.map((hit) => ({ title: hit.title, url: hit.url, content: hit.snippet, engine: 'mock' })) }, state.headers);
      }
      if (kind === 'brave') {
        const key = req.headers['x-subscription-token'];
        if (typeof key !== 'string' || key === '' || (state.key !== undefined && key !== state.key)) return send(401, { error: 'bad key' });
        const count = Number.parseInt(url.searchParams.get('count') ?? '20', 10);
        return send(200, { type: 'search', web: { results: state.hits.slice(0, count).map((hit) => ({ title: hit.title, url: hit.url, description: hit.snippet })) } }, state.headers);
      }
      const auth = req.headers.authorization;
      const key = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : '';
      if (key === '' || (state.key !== undefined && key !== state.key)) return send(401, { detail: { error: 'bad key' } });
      let max: number;
      try {
        max = Number((JSON.parse(body) as { max_results?: unknown }).max_results ?? 5);
      } catch {
        return send(400, { error: 'bad body' });
      }
      return send(200, { query, results: state.hits.slice(0, max).map((hit) => ({ title: hit.title, url: hit.url, content: hit.snippet, score: 0.5 })) }, state.headers);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    requests,
    results: (kind, hits) => {
      states[kind].hits = hits;
    },
    rateLimit: (kind, options = {}) => {
      states[kind].limited = options.times ?? 1;
      states[kind].limitHeaders = options.headers ?? {};
    },
    headers: (kind, headers) => {
      states[kind].headers = headers;
    },
    expectKey: (kind, key) => {
      states[kind].key = key;
    },
    failNext: (kind, status, body = '{"error":"failed"}', times = 1) => {
      for (let i = 0; i < times; i += 1) states[kind].fail.push({ status, body });
    },
    jsonDisabled: (on) => {
      jsonOff = on;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
