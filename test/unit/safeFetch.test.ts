import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NetworkPolicy } from '../../src/shared/sandbox';
import { FetchFailedError, FetchRefusedError, safeFetch } from '../../src/agent-host/web/fetch';
import type { SafeFetchOptions } from '../../src/agent-host/web/fetch';
import type { MockWeb } from '../fixtures/mockWeb';
import { startMockWeb } from '../fixtures/mockWeb';

let web: MockWeb;
let testHosts: Record<string, string>;
const never = new AbortController().signal;

beforeAll(async () => {
  web = await startMockWeb();
  // Made-up public sites, all served by the one mock on this machine.
  testHosts = { 'site.test': web.address, 'other.test': web.address, 'third.test': web.address };
  web.route('/page', { body: '<html><body><main>Hello</main></body></html>' });
});
afterAll(async () => {
  await web.close();
});
beforeEach(() => {
  web.requests.length = 0;
});

const noLookup: NonNullable<SafeFetchOptions['lookup']> = () => Promise.reject(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }));
const options = (over: Partial<SafeFetchOptions> = {}): SafeFetchOptions => ({
  network: { mode: 'unrestricted' },
  maxBytes: 100_000,
  timeoutMs: 5000,
  maxRedirects: 5,
  testHosts,
  lookup: noLookup,
  ...over,
});
const refusal = async (url: string, over: Partial<SafeFetchOptions> = {}): Promise<FetchRefusedError> => {
  const err = await safeFetch(url, options(over), never).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(FetchRefusedError);
  return err as FetchRefusedError;
};

describe('safeFetch: the bot network policy', () => {
  it('off refuses everything before anything is resolved or sent', async () => {
    let looked = 0;
    const err = await refusal('http://site.test/page', { network: { mode: 'off' }, lookup: () => ((looked += 1), Promise.resolve([])) });
    expect(err.refusal).toBe('networkOff');
    expect(looked).toBe(0);
    expect(web.requests).toHaveLength(0);
  });

  it('an allowlist lets through the hosts on it and no other', async () => {
    const network: NetworkPolicy = { mode: 'allowlist', hosts: ['site.test'] };
    expect((await safeFetch('http://site.test/page', options({ network }), never)).status).toBe(200);
    expect((await safeFetch('http://SITE.test/page', options({ network }), never)).status).toBe(200);
    expect((await refusal('http://other.test/page', { network })).refusal).toBe('hostNotAllowed');
    // A name that merely contains or ends with an allowed one is another host.
    expect((await refusal('http://site.test.other.test/page', { network })).refusal).toBe('hostNotAllowed');
    expect((await refusal('http://notsite.test/page', { network })).refusal).toBe('hostNotAllowed');
    expect(web.requests).toHaveLength(2);
  });

  it('a redirect off the allowlist is refused as a blocked redirect', async () => {
    web.redirect('/leave', 'http://other.test/page');
    const err = await refusal('http://site.test/leave', { network: { mode: 'allowlist', hosts: ['site.test'] } });
    expect(err.refusal).toBe('redirectBlocked');
    expect(web.requests.map((r) => r.host)).toEqual(['site.test']);
  });

  it('only http and https, no credentials in the address, standard ports unless the allowlist names the host', async () => {
    expect((await refusal('ftp://site.test/x')).refusal).toBe('unsupportedScheme');
    expect((await refusal('file:///etc/passwd')).refusal).toBe('unsupportedScheme');
    expect((await refusal('not an address')).refusal).toBe('unsupportedScheme');
    const withPassword = await refusal('http://user:secret@site.test/page');
    expect([withPassword.refusal, withPassword.detail]).toEqual(['unsupportedScheme', 'credentials']);
    const lookup: SafeFetchOptions['lookup'] = () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
    const oddPort = await refusal('http://example.com:8443/', { lookup, testHosts: {} });
    expect([oddPort.refusal, oddPort.detail]).toEqual(['hostNotAllowed', 'port']);
    expect(web.requests).toHaveLength(0);
  });
});

describe('safeFetch: redirects are followed by hand (P-363)', () => {
  it('follows relative and absolute redirects and reports every hop', async () => {
    web.redirect('/r1', '/r2', 301);
    web.redirect('/r2', 'http://other.test/page', 307);
    const result = await safeFetch('http://site.test/r1', options(), never);
    expect(result.status).toBe(200);
    expect(result.finalUrl).toBe('http://other.test/page');
    expect(result.hops).toEqual(['http://site.test/r1', 'http://site.test/r2', 'http://other.test/page']);
    expect(web.requests.map((r) => `${r.host}${r.path}`)).toEqual(['site.test/r1', 'site.test/r2', 'other.test/page']);
  });

  it('stops after the allowed number of redirects', async () => {
    web.redirect('/loop', '/loop');
    const err = await refusal('http://site.test/loop', { maxRedirects: 5 });
    expect([err.refusal, err.detail]).toEqual(['redirectBlocked', 'too-many-redirects']);
    // The first request and five redirects.
    expect(web.requests).toHaveLength(6);
  });

  it('a redirect to another scheme is refused', async () => {
    web.redirect('/tofile', 'file:///etc/passwd');
    expect((await refusal('http://site.test/tofile')).refusal).toBe('redirectBlocked');
    web.redirect('/tojs', 'javascript:alert(1)');
    expect((await refusal('http://site.test/tojs')).refusal).toBe('redirectBlocked');
  });

  it('a redirect status without a Location is the answer, not a loop', async () => {
    web.route('/odd', { status: 302, body: 'moved, somewhere' });
    const result = await safeFetch('http://site.test/odd', options(), never);
    expect(result.status).toBe(302);
  });
});

describe('safeFetch: what is sent', () => {
  it('sends no cookies and no ambient headers, and never stores a cookie a site sets', async () => {
    web.route('/set', { headers: { 'set-cookie': 'session=abc; Path=/' }, body: 'ok' });
    await safeFetch('http://site.test/set', options(), never);
    await safeFetch('http://site.test/page', options(), never);
    for (const request of web.requests) {
      expect(request.method).toBe('GET');
      expect(request.headers.cookie).toBeUndefined();
      expect(request.headers.authorization).toBeUndefined();
      expect(request.headers.referer).toBeUndefined();
      expect(Object.keys(request.headers).sort()).toEqual(['accept', 'accept-encoding', 'connection', 'host', 'user-agent']);
      expect(request.host).toBe('site.test');
    }
  });

  it('a header meant for one site is asked for again at every hop and does not follow a redirect elsewhere', async () => {
    web.redirect('/start', '/middle');
    web.redirect('/middle', 'http://other.test/end');
    web.route('/end', { body: 'done' });
    const asked: string[] = [];
    await safeFetch(
      'http://site.test/start',
      options({
        headersFor: (url, hop): Record<string, string> => {
          asked.push(`${hop}:${url.origin}`);
          return url.origin === 'http://site.test' ? { 'X-Key': 'only-for-site' } : {};
        },
      }),
      never,
    );
    expect(asked).toEqual(['0:http://site.test', '1:http://site.test', '2:http://other.test']);
    expect(web.requests.map((r) => [r.host, r.headers['x-key']])).toEqual([
      ['site.test', 'only-for-site'],
      ['site.test', 'only-for-site'],
      ['other.test', undefined],
    ]);
  });
});

describe('safeFetch: byte and time caps apply while streaming', () => {
  it('cuts the body at the byte cap and says so, without downloading the rest', async () => {
    web.route('/big', { body: 'x'.repeat(50_000), slowChunkMs: 20, chunks: 200 });
    const started = Date.now();
    const result = await safeFetch('http://site.test/big', options({ maxBytes: 120_000 }), never);
    expect(result.truncated).toBe(true);
    expect(result.body.byteLength).toBe(120_000);
    // 200 pieces at 20 ms would take four seconds; the cut came after three.
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('a body of exactly the cap, or under it, is whole', async () => {
    web.route('/exact', { body: 'y'.repeat(1000) });
    const result = await safeFetch('http://site.test/exact', options({ maxBytes: 1000 }), never);
    expect([result.truncated, result.body.byteLength]).toEqual([false, 1000]);
  });

  it('a slow body is stopped at the time limit', async () => {
    web.route('/slow', { body: 'drip ', slowChunkMs: 100, chunks: 100 });
    const started = Date.now();
    const err = await safeFetch('http://site.test/slow', options({ timeoutMs: 300 }), never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FetchFailedError);
    expect((err as FetchFailedError).reason).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('a site that never answers is stopped at the time limit, and the limit covers all hops together', async () => {
    web.route('/hang', { hang: true });
    const err = await safeFetch('http://site.test/hang', options({ timeoutMs: 200 }), never).catch((e: unknown) => e);
    expect((err as FetchFailedError).reason).toBe('timeout');
    web.redirect('/then-hang', '/hang');
    const started = Date.now();
    const chained = await safeFetch('http://site.test/then-hang', options({ timeoutMs: 250 }), never).catch((e: unknown) => e);
    expect((chained as FetchFailedError).reason).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(1200);
  });

  it('stops at once when the run is stopped', async () => {
    web.route('/slow2', { body: 'drip ', slowChunkMs: 100, chunks: 100 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const err = await safeFetch('http://site.test/slow2', options(), controller.signal).catch((e: unknown) => e);
    expect((err as FetchFailedError).reason).toBe('cancelled');
  });

  it('a compressed answer is decoded, and the cap counts decoded bytes', async () => {
    web.route('/gz', { body: 'hello '.repeat(100), gzip: true });
    const whole = await safeFetch('http://site.test/gz', options(), never);
    expect(Buffer.from(whole.body).toString('utf8')).toBe('hello '.repeat(100));
    // Highly compressible: tiny on the wire, large once decoded.
    web.route('/bomb', { body: 'A'.repeat(2_000_000), gzip: true });
    const cut = await safeFetch('http://site.test/bomb', options({ maxBytes: 10_000 }), never);
    expect([cut.truncated, cut.body.byteLength]).toEqual([true, 10_000]);
  });

  it('reports a site that is not there and a connection that fails as failures, not refusals', async () => {
    const missing = await safeFetch('http://nowhere.test/', options(), never).catch((e: unknown) => e);
    expect((missing as FetchFailedError).reason).toBe('no-address');
    // A mapped host whose port has nothing listening.
    const dead = await safeFetch('http://dead.test/', options({ testHosts: { 'dead.test': '127.0.0.1:1' } }), never).catch((e: unknown) => e);
    expect(dead).toBeInstanceOf(FetchFailedError);
    expect((dead as FetchFailedError).reason).toBe('connection');
    expect((dead as FetchFailedError).message).toBe('ECONNREFUSED');
  });

  it('hands back the status and content type of an error page instead of throwing', async () => {
    const result = await safeFetch('http://site.test/missing', options(), never);
    expect(result.status).toBe(404);
    expect(result.contentType).toBe('text/html');
  });
});

describe('safeFetch: options for an owner\'s own connection (X-06, C2); web_fetch sets none of them', () => {
  const direct = (path: string): string => `http://${web.address}${path}`;
  const own = (over: Partial<SafeFetchOptions> = {}): SafeFetchOptions =>
    options({ testHosts: {}, allowUrl: (url) => url.host === web.address, privateHost: (url) => url.host === web.address, httpsUnlessPrivate: true, ...over });

  it('without the options a loopback address is refused exactly as before', async () => {
    const err = await refusal(direct('/page'), { testHosts: {} });
    expect([err.refusal, err.detail]).toEqual(['privateAddress', 'private-address']);
    expect(web.requests).toHaveLength(0);
  });

  it('a listed private host and port is reached, at the address that was checked', async () => {
    const result = await safeFetch(direct('/page'), own(), never);
    expect(result.status).toBe(200);
    expect(result.connected).toEqual([web.address]);
    // The same machine on another port is another host: the list names host and port.
    const other = await refusal(`http://127.0.0.1:${web.port + 1}/page`, own());
    expect(other.refusal).toBe('hostNotAllowed');
    // On the list for names, but not for private reach: still refused as a private address.
    const noPrivate = await refusal(direct('/page'), own({ privateHost: () => false }));
    expect([noPrivate.refusal, noPrivate.detail]).toEqual(['privateAddress', 'private-address']);
  });

  it('a listed name that resolves to loopback connects to the checked address, and is resolved once', async () => {
    let asked = 0;
    const lookup: NonNullable<SafeFetchOptions['lookup']> = () => ((asked += 1), Promise.resolve([{ address: '127.0.0.1', family: 4 }]));
    const named = `http://erp.office.test:${web.port}/page`;
    const allow = (url: URL): boolean => url.host === `erp.office.test:${web.port}`;
    const result = await safeFetch(named, own({ lookup, allowUrl: allow, privateHost: allow }), never);
    expect(result.status).toBe(200);
    expect(result.connected).toEqual([web.address]);
    expect(asked).toBe(1);
    expect(web.requests[0]?.host).toBe(`erp.office.test:${web.port}`);
  });

  it('plain http to a public address is refused before anything is sent; https to it is the only way', async () => {
    const lookup: NonNullable<SafeFetchOptions['lookup']> = () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
    const allow = (url: URL): boolean => url.hostname === 'api.example.test';
    const err = await refusal('http://api.example.test/x', own({ lookup, allowUrl: allow, privateHost: allow }));
    expect([err.refusal, err.detail]).toEqual(['unsupportedScheme', 'plaintext']);
    expect(web.requests).toHaveLength(0);
  });

  it('the hop list is checked on every redirect, and a hop off the list is never contacted', async () => {
    web.redirect('/to-other', 'http://other.test/page');
    web.redirect('/to-port', `http://127.0.0.1:${web.port + 1}/page`);
    for (const path of ['/to-other', '/to-port']) {
      const err = await refusal(direct(path), own({ testHosts }));
      expect(err.refusal, path).toBe('redirectBlocked');
    }
    expect(web.requests.map((r) => r.path)).toEqual(['/to-other', '/to-port']);
  });

  it('manual redirects hand the redirect back with its headers instead of following it', async () => {
    web.redirect('/manual', '/page', 307);
    const result = await safeFetch(direct('/manual'), own({ redirect: 'manual' }), never);
    expect(result.status).toBe(307);
    expect(result.headers['location']).toBe('/page');
    expect(result.hops).toEqual([direct('/manual')]);
    expect(web.requests.map((r) => r.path)).toEqual(['/manual']);
  });

  it('a method and a body go with the first hop only; a followed redirect is a plain GET', async () => {
    web.route('/submit', { status: 201, body: 'made' });
    const posted = await safeFetch(direct('/submit'), own({ method: 'POST', body: new TextEncoder().encode('{"a":1}'), headers: { 'content-type': 'application/json' } }), never);
    expect(posted.status).toBe(201);
    expect(web.requests[0]).toMatchObject({ method: 'POST', path: '/submit' });
    expect(web.requests[0]?.headers).toMatchObject({ 'content-length': '7', 'content-type': 'application/json' });
    web.requests.length = 0;
    web.redirect('/submit-moved', '/page', 302);
    await safeFetch(direct('/submit-moved'), own({ method: 'POST', body: new TextEncoder().encode('{"a":1}') }), never);
    expect(web.requests.map((r) => `${r.method} ${r.path} ${r.headers['content-length'] ?? '-'}`)).toEqual(['POST /submit-moved 7', 'GET /page -']);
  });

  it('answer headers are returned in lower case, repeated ones joined', async () => {
    web.route('/headers', { body: 'x', headers: { 'X-Request-Id': 'abc' } });
    const result = await safeFetch(direct('/headers'), own(), never);
    expect(result.headers).toMatchObject({ 'x-request-id': 'abc' });
    expect(result.headers['content-type']).toBe(result.contentType);
  });

  it('resolving at the far end of a tunnel needs the caller\'s own connection and its own list, or it is refused', async () => {
    const net = await import('node:net');
    const allow = (url: URL): boolean => url.host === 'erp.internal:8080';
    for (const missing of [{ allowUrl: allow }, { dial: () => net.connect(web.port, '127.0.0.1') }]) {
      const err = await refusal('http://erp.internal:8080/page', options({ testHosts: {}, resolveRemotely: true, ...missing }));
      expect(err.refusal).toBe('hostNotAllowed');
    }
    let looked = 0;
    const result = await safeFetch(
      'http://erp.internal:8080/page',
      options({ testHosts: {}, resolveRemotely: true, allowUrl: allow, dial: () => net.connect(web.port, '127.0.0.1'), lookup: () => ((looked += 1), Promise.resolve([])) }),
      never,
    );
    expect(result.status).toBe(200);
    // The name was not resolved on this machine, and the request still carried it.
    expect(looked).toBe(0);
    expect(web.requests.at(-1)?.host).toBe('erp.internal:8080');
    // The list still decides: a redirect or an address it does not name is refused even through the tunnel.
    const off = await refusal('http://other.internal/page', options({ testHosts: {}, resolveRemotely: true, allowUrl: allow, dial: () => net.connect(web.port, '127.0.0.1') }));
    expect(off.refusal).toBe('hostNotAllowed');
  });
});

describe('safeFetch: the hop that carries a credential is made elsewhere (D3)', () => {
  /** Stands in for the broker fetch: records what it was asked and answers from a script. */
  function broker(answers: (() => Response | Promise<Response>)[]) {
    const asked: { url: string; method: string; headers: Record<string, string>; pinnedAddress?: string; timeoutMs?: number; redirect?: string; body?: unknown }[] = [];
    const fetchVia = ((input: string | URL | Request, init?: RequestInit & { pinnedAddress?: string; timeoutMs?: number }) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      asked.push({
        url,
        method: init?.method ?? 'GET',
        headers: init?.headers as Record<string, string>,
        ...(init?.pinnedAddress !== undefined ? { pinnedAddress: init.pinnedAddress } : {}),
        ...(init?.timeoutMs !== undefined ? { timeoutMs: init.timeoutMs } : {}),
        ...(init?.redirect !== undefined ? { redirect: init.redirect } : {}),
        ...(init?.body !== undefined && init.body !== null ? { body: init.body } : {}),
      });
      const next = answers.shift();
      if (next === undefined) return Promise.reject(new TypeError('nothing scripted'));
      return Promise.resolve(next());
    }) as typeof fetch;
    return { asked, fetch: fetchVia };
  }
  const HANDLE = `wbh_${'k'.repeat(43)}`;
  const forSite = (via: typeof fetch): Partial<SafeFetchOptions> => ({
    headersFor: (url): Record<string, string> => (url.origin === 'http://site.test' ? { authorization: `Bearer ${HANDLE}` } : {}),
    credentialHop: { fetch: via, carries: (url) => url.origin === 'http://site.test' },
  });

  it('only the hops that carry it go through the broker fetch; every other hop stays on the direct, pinned path', async () => {
    web.route('/end', { body: 'done' });
    const via = broker([
      () => new Response(null, { status: 302, headers: { location: '/middle' } }),
      () => new Response(null, { status: 302, headers: { location: 'http://other.test/end' } }),
    ]);
    const result = await safeFetch('http://site.test/start', options(forSite(via.fetch)), never);
    expect(result.hops).toEqual(['http://site.test/start', 'http://site.test/middle', 'http://other.test/end']);
    expect(new TextDecoder().decode(result.body)).toBe('done');
    // The two hops with the credential were handed over, with the checked address; nothing was followed for us.
    expect(via.asked.map((hop) => [hop.url, hop.headers['authorization'], hop.pinnedAddress, hop.redirect])).toEqual([
      ['http://site.test/start', `Bearer ${HANDLE}`, '127.0.0.1', 'manual'],
      ['http://site.test/middle', `Bearer ${HANDLE}`, '127.0.0.1', 'manual'],
    ]);
    // The hop elsewhere went direct, and without the header.
    expect(web.requests.map((r) => [r.host, r.path, r.headers.authorization])).toEqual([['other.test', '/end', undefined]]);
  });

  it('every check still runs before a brokered hop: a refused address is never handed over', async () => {
    const via = broker([]);
    const err = await refusal('http://127.0.0.1:9/x', { ...forSite(via.fetch), credentialHop: { fetch: via.fetch, carries: () => true } });
    expect(err.refusal).toBe('privateAddress');
    const off = await refusal('http://site.test/x', { ...forSite(via.fetch), network: { mode: 'allowlist', hosts: ['other.test'] } });
    expect(off.refusal).toBe('hostNotAllowed');
    expect(via.asked).toHaveLength(0);
  });

  it('a brokered answer has the same caps, headers and method rules as a direct one', async () => {
    const big = new Response('x'.repeat(5000), { status: 201, headers: { 'content-type': 'text/plain', 'X-Thing': 'a' } });
    const via = broker([() => big]);
    const result = await safeFetch('http://site.test/post', options({ ...forSite(via.fetch), method: 'POST', body: new TextEncoder().encode('{"a":1}'), maxBytes: 1000 }), never);
    expect([result.status, result.contentType, result.truncated, result.body.byteLength, result.headers['x-thing']]).toEqual([201, 'text/plain', true, 1000, 'a']);
    expect(result.connected).toEqual([web.address]);
    expect(via.asked[0]).toMatchObject({ method: 'POST' });
    expect(new TextDecoder().decode(via.asked[0]?.body as Uint8Array)).toBe('{"a":1}');
    expect(via.asked[0]?.timeoutMs).toBeLessThanOrEqual(5000);
  });

  it('a refusal by the broker is a place this request may not go; a failure is a failure; a stop is a stop', async () => {
    const refusedBy = (kind: string) => () => Promise.reject(Object.assign(new TypeError('no'), { brokerError: kind }));
    const refusedErr = await safeFetch('http://site.test/x', options(forSite(refusedBy('refused-destination') as never)), never).catch((e: unknown) => e);
    expect(refusedErr).toBeInstanceOf(FetchRefusedError);
    const failed = await safeFetch('http://site.test/x', options(forSite(refusedBy('network') as never)), never).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(FetchFailedError);
    expect((failed as FetchFailedError).reason).toBe('connection');
    const slow = await safeFetch('http://site.test/x', options(forSite(refusedBy('timeout') as never)), never).catch((e: unknown) => e);
    expect((slow as FetchFailedError).reason).toBe('timeout');

    const controller = new AbortController();
    const hanging = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError'))))) as typeof fetch;
    const pending = safeFetch('http://site.test/x', options(forSite(hanging)), controller.signal).catch((e: unknown) => e);
    setTimeout(() => controller.abort(), 20);
    expect(((await pending) as FetchFailedError).reason).toBe('cancelled');
    const late = await safeFetch('http://site.test/x', options({ ...forSite(hanging), timeoutMs: 60 }), never).catch((e: unknown) => e);
    expect((late as FetchFailedError).reason).toBe('timeout');
  });
});
