import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { NetworkPolicy } from '../../shared/sandbox';
import { checkDestination, hostOf } from './ssrf';

export interface SafeFetchOptions {
  network: NetworkPolicy;
  maxBytes: number;
  timeoutMs: number;
  maxRedirects: number;
  headers?: Record<string, string>;
  /**
   * Headers for one hop, asked again for every redirect. A header that must
   * only reach one site (a credential) is returned for that site's address
   * and for no other, so a redirect elsewhere does not carry it along.
   */
  headersFor?(url: URL, hop: number): Record<string, string>;
  /** Test builds only; see checkDestination. */
  testHosts?: Record<string, string>;
  lookup?(hostname: string): Promise<{ address: string; family: 4 | 6 }[]>;
  /**
   * Test seam: makes the connection for a hop. It is handed the address that
   * was checked, which is the only address a hop ever connects to.
   */
  dial?(target: { address: string; family: 4 | 6; port: number; hostname: string; tls: boolean }): Duplex;

  // ----- For the owner's own connections (connectors). web_fetch sets none of these. -----

  /** Default GET. */
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'PROPFIND' | 'REPORT';
  /** Sent with the first hop only; a followed redirect is always a GET without a body. */
  body?: Uint8Array;
  /**
   * A second gate on every hop, beside the bot's network setting: the
   * connection's own list of places it may go, compared with scheme and
   * port. A hop it does not name is refused before anything is resolved.
   */
  allowUrl?(url: URL): boolean;
  /**
   * Whether the owner's list names this exact host and port, which is what
   * lets a hop reach a loopback or private-network address. Asked per hop.
   */
  privateHost?(url: URL): boolean;
  /**
   * Plain http is refused for every address that is not a listed private
   * one: what a connection sends (a key, the owner's data) may cross the
   * internet only encrypted.
   */
  httpsUnlessPrivate?: boolean;
  /** 'manual' returns a redirect answer instead of following it, so the caller decides hop by hop. Default 'follow'. */
  redirect?: 'follow' | 'manual';
  /**
   * The connection is made by `dial` from another machine (through a
   * tunnel), so the name is resolved there and not here. Only with `dial`
   * and `allowUrl`: the list of named hosts is then the whole check.
   */
  resolveRemotely?: boolean;
  /**
   * For a hop that carries a credential. The agent host does not hold the
   * credential, only a handle for it (D3), so that one hop is made by the
   * main process through `fetch` here (a broker fetch), which puts the real
   * value in at the last moment. Every check on the hop still runs in this
   * function first, exactly as for any other hop, and the address that was
   * checked is handed along so the connection goes there (for https; see
   * the broker). Every hop `carries` does not claim stays on the direct,
   * pinned path below. Never used together with `dial`.
   */
  credentialHop?: {
    fetch: typeof fetch;
    carries(url: URL, hop: number): boolean;
  };
}

export interface SafeFetchResult {
  finalUrl: string;
  status: number;
  contentType: string;
  body: Uint8Array;
  /** The body passed `maxBytes` and was cut. */
  truncated: boolean;
  /** Every URL visited, in order; each hop was checked before it was contacted. */
  hops: string[];
  /** The address and port each hop connected to, in order. */
  connected: string[];
  /** The last answer's headers, names in lower case. A header sent several times is joined with ", ". */
  headers: Record<string, string>;
}

export type FetchRefusal = 'privateAddress' | 'hostNotAllowed' | 'networkOff' | 'unsupportedScheme' | 'redirectBlocked';

/** Thrown for a destination that may not be fetched. `refusal` is a key of REFUSALS. */
export class FetchRefusedError extends Error {
  constructor(
    readonly refusal: FetchRefusal,
    message: string,
    /** The finer cause, as a fixed word. */
    readonly detail: 'policy' | 'scheme' | 'private-address' | 'port' | 'credentials' | 'too-many-redirects' | 'bad-redirect' | 'plaintext' = 'policy',
  ) {
    super(message);
    this.name = 'FetchRefusedError';
  }
}

/** A fetch that was allowed and did not work: no such host, no answer in time, a broken connection. */
export class FetchFailedError extends Error {
  constructor(
    readonly reason: 'no-address' | 'timeout' | 'connection' | 'cancelled',
    message: string,
  ) {
    super(message);
    this.name = 'FetchFailedError';
  }
}

const DNS_TIMEOUT_MS = 5000;

async function systemLookup(hostname: string): Promise<{ address: string; family: 4 | 6 }[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('dns timeout')), DNS_TIMEOUT_MS);
  });
  try {
    const found = await Promise.race([dnsLookup(hostname, { all: true, verbatim: true }), late]);
    return found.map((entry) => ({ address: entry.address, family: entry.family === 6 ? 6 : 4 }));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

type LookupCallback = (err: Error | null, address: string | { address: string; family: number }[], family?: number) => void;

/**
 * A stand-in for the system resolver that knows one answer: the address that
 * was checked. Node calls this instead of resolving the host again, so the
 * connection cannot go anywhere else, while the request still carries the
 * real host name for the Host header and the TLS certificate check.
 */
export function pinnedLookup(address: string, family: 4 | 6) {
  return (_hostname: string, options: unknown, callback?: LookupCallback): void => {
    const cb = typeof options === 'function' ? (options as LookupCallback) : callback;
    if (cb === undefined) return;
    const all = typeof options === 'object' && options !== null && (options as { all?: unknown }).all === true;
    if (all) cb(null, [{ address, family }]);
    else cb(null, address, family);
  };
}

function hostAllowed(network: NetworkPolicy, hostname: string): boolean {
  if (network.mode === 'unrestricted') return true;
  if (network.mode === 'off') return false;
  return network.hosts.some((host) => host.trim().toLowerCase() === hostname);
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

interface HopResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Uint8Array;
  truncated: boolean;
  remote: string;
}

/**
 * GET with the address pinned: the host is resolved once, every address is
 * checked, and the connection goes to the checked address. Redirects are
 * followed by hand and each hop is checked again, exactly like the first.
 * No cookies are kept or sent, no credentials are taken from the URL, and
 * nothing is sent that the caller did not pass. For a page read only GET is
 * spoken; one of the owner's own connections may name another method and a
 * body for the first hop, and may open a listed private address (see the
 * options). A redirect that is followed is always fetched with GET.
 *
 * Uses node:http and node:https directly: the built-in fetch resolves names
 * itself and follows redirects itself, which are the two things that have to
 * stay in this function's hands.
 *
 * Not verified in this build's tests: resolution of real names through the
 * system resolver, and TLS to a real site.
 */
export async function safeFetch(url: string, opts: SafeFetchOptions, signal: AbortSignal): Promise<SafeFetchResult> {
  const lookup = opts.lookup ?? systemLookup;
  const deadline = Date.now() + opts.timeoutMs;
  const hops: string[] = [];
  const connected: string[] = [];

  let current: URL;
  try {
    current = new URL(url);
  } catch {
    throw new FetchRefusedError('unsupportedScheme', 'not an address', 'scheme');
  }

  for (let hop = 0; ; hop += 1) {
    if (signal.aborted) throw new FetchFailedError('cancelled', 'stopped');
    // A redirect that may not be followed is reported as that, whatever the reason the next address is closed.
    const refuse = (refusal: FetchRefusal, cause: FetchRefusedError['detail']): FetchRefusedError =>
      new FetchRefusedError(hop === 0 ? refusal : 'redirectBlocked', hop === 0 ? `refused: ${cause}` : `redirect refused: ${cause}`, cause);

    if (current.protocol !== 'http:' && current.protocol !== 'https:') throw refuse('unsupportedScheme', 'scheme');
    if (opts.network.mode === 'off') throw new FetchRefusedError('networkOff', 'network is off', 'policy');
    const hostname = hostOf(current);
    const named = hostAllowed(opts.network, hostname);
    if (!named) throw refuse('hostNotAllowed', 'policy');
    if (opts.allowUrl !== undefined && !opts.allowUrl(current)) throw refuse('hostNotAllowed', 'policy');

    let checked: Awaited<ReturnType<typeof checkDestination>>;
    if (opts.resolveRemotely === true) {
      // Fails closed: without the caller's own connection and its own list there is nothing that checked this hop.
      if (opts.dial === undefined || opts.allowUrl === undefined) throw refuse('hostNotAllowed', 'policy');
      if (current.username !== '' || current.password !== '') throw refuse('unsupportedScheme', 'credentials');
      const port = current.port === '' ? (current.protocol === 'https:' ? 443 : 80) : Number.parseInt(current.port, 10);
      checked = { ok: true, address: hostname, family: 4, port, hostname, private: true };
    } else {
      checked = await checkDestination(current, {
        lookup,
        ...(opts.testHosts !== undefined ? { testHosts: opts.testHosts } : {}),
        // Only a host the user's own list names may be reached on an unusual port.
        anyPort: opts.network.mode === 'allowlist' || opts.allowUrl !== undefined,
        allowPrivate: opts.privateHost?.(current) === true,
      });
    }
    if (checked.ok && opts.httpsUnlessPrivate === true && current.protocol !== 'https:' && checked.private !== true) throw refuse('unsupportedScheme', 'plaintext');
    if (!checked.ok) {
      if (checked.reason === 'no-address') throw new FetchFailedError('no-address', 'the address could not be found');
      if (checked.reason === 'scheme') throw refuse('unsupportedScheme', 'scheme');
      if (checked.reason === 'credentials') throw refuse('unsupportedScheme', 'credentials');
      if (checked.reason === 'port') throw refuse('hostNotAllowed', 'port');
      throw refuse('privateAddress', 'private-address');
    }

    hops.push(current.href);
    const headers: Record<string, string> = {
      // Nothing ambient: these few fixed headers, then only what the caller passed for this hop.
      'user-agent': 'waivebot/1 (page reader)',
      accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
      'accept-encoding': 'identity',
      ...lower(opts.headers),
      ...lower(opts.headersFor?.(current, hop)),
    };
    // Only the first hop carries the caller's method and body. A redirect that is followed is read, never re-sent.
    const first = hop === 0;
    const hopMethod = first ? (opts.method ?? 'GET') : 'GET';
    const hopBody = first ? opts.body : undefined;
    const viaBroker = opts.credentialHop !== undefined && opts.dial === undefined && opts.credentialHop.carries(current, hop) ? opts.credentialHop.fetch : undefined;
    const response =
      viaBroker !== undefined
        ? await brokeredOnce(viaBroker, current, checked, headers, opts, deadline, signal, hopMethod, hopBody)
        : await requestOnce(current, checked, headers, opts, deadline, signal, hopMethod, hopBody);
    connected.push(response.remote);

    const location = response.headers.location;
    if (opts.redirect !== 'manual' && REDIRECTS.has(response.status) && typeof location === 'string' && location !== '') {
      if (hop >= opts.maxRedirects) throw new FetchRefusedError('redirectBlocked', 'too many redirects', 'too-many-redirects');
      try {
        current = new URL(location, current);
      } catch {
        throw new FetchRefusedError('redirectBlocked', 'the redirect was not an address', 'bad-redirect');
      }
      continue;
    }
    const contentType = typeof response.headers['content-type'] === 'string' ? response.headers['content-type'] : '';
    return { finalUrl: current.href, status: response.status, contentType, body: response.body, truncated: response.truncated, hops, connected, headers: flatHeaders(response.headers) };
  }
}

function flatHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

function lower(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) out[name.toLowerCase()] = value;
  return out;
}

/**
 * One hop made by the main process, because it carries a credential this
 * process holds only a handle for. The same answer shape as `requestOnce`,
 * the same cap on the body and the same deadline. A redirect comes back as
 * a redirect: the broker never follows one, so the next hop is checked here
 * like every other.
 */
async function brokeredOnce(
  brokerFetch: typeof fetch,
  url: URL,
  target: { address: string; family: 4 | 6; port: number; hostname: string },
  headers: Record<string, string>,
  opts: SafeFetchOptions,
  deadline: number,
  signal: AbortSignal,
  method: NonNullable<SafeFetchOptions['method']>,
  body?: Uint8Array,
): Promise<HopResponse> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new FetchFailedError('timeout', 'took too long');
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, remaining);
  const onAbort = (): void => controller.abort();
  if (signal.aborted) controller.abort();
  else signal.addEventListener('abort', onAbort, { once: true });
  const failure = (err: unknown): FetchRefusedError | FetchFailedError => {
    if (timedOut) return new FetchFailedError('timeout', 'took too long');
    if (signal.aborted) return new FetchFailedError('cancelled', 'stopped');
    const kind = typeof err === 'object' && err !== null && 'brokerError' in err ? String((err as { brokerError: unknown }).brokerError) : '';
    if (kind === 'timeout') return new FetchFailedError('timeout', 'took too long');
    // The main process would not send the credential there. Reported as a place this request may not go.
    if (kind === 'refused-destination' || kind === 'no-handle') return new FetchRefusedError('hostNotAllowed', 'refused: policy', 'policy');
    return new FetchFailedError('connection', 'connection failed');
  };
  try {
    let response: Response;
    try {
      // The two extra fields are read by the broker fetch (agent-host/broker/brokerFetch.ts); a plain fetch ignores them.
      const init: RequestInit & { pinnedAddress: string; timeoutMs: number } = {
        method,
        headers,
        ...(body !== undefined ? { body: new Uint8Array(body) } : {}),
        signal: controller.signal,
        redirect: 'manual',
        pinnedAddress: target.address,
        timeoutMs: Math.max(100, Math.min(remaining, 3_600_000)),
      };
      response = await brokerFetch(url.href, init);
    } catch (err) {
      throw failure(err);
    }
    const responseHeaders: http.IncomingHttpHeaders = {};
    response.headers.forEach((value, name) => {
      responseHeaders[name.toLowerCase()] = value;
    });
    const remote = `${target.address}:${target.port}`;
    if (REDIRECTS.has(response.status) || response.body === null) {
      // The body of a redirect is never read.
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, headers: responseHeaders, body: new Uint8Array(0), truncated: false, remote };
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    let truncated = false;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        const room = opts.maxBytes - size;
        if (next.value.byteLength > room) {
          if (room > 0) chunks.push(next.value.subarray(0, room));
          size = opts.maxBytes;
          truncated = true;
          // Cut while it streams: the rest is never downloaded.
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(next.value);
        size += next.value.byteLength;
      }
    } catch (err) {
      // A body that broke off after some of it arrived is returned as cut, not thrown away.
      if (size === 0 || timedOut || signal.aborted) throw failure(err);
      truncated = true;
    }
    return { status: response.status, headers: responseHeaders, body: new Uint8Array(Buffer.concat(chunks)), truncated, remote };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

function requestOnce(
  url: URL,
  target: { address: string; family: 4 | 6; port: number; hostname: string },
  headers: Record<string, string>,
  opts: SafeFetchOptions,
  deadline: number,
  signal: AbortSignal,
  method: NonNullable<SafeFetchOptions['method']> = 'GET',
  body?: Uint8Array,
): Promise<HopResponse> {
  return new Promise<HopResponse>((resolve, reject) => {
    const tls = url.protocol === 'https:';
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      reject(new FetchFailedError('timeout', 'took too long'));
      return;
    }
    let settled = false;
    const dial = opts.dial;
    const request = (tls ? https : http).request({
      method,
      // The name stays the name (Host header, certificate check); the address comes from the pinned lookup.
      hostname: target.hostname,
      port: target.port,
      path: `${url.pathname}${url.search}`,
      headers: { ...headers, host: url.host, ...(body !== undefined ? { 'content-length': String(body.byteLength) } : {}) },
      lookup: pinnedLookup(target.address, target.family),
      // A fresh connection per request: nothing is shared with any other request of the app. (Node only honours
      // a request's own createConnection when no agent is involved at all, hence the two forms.)
      ...(dial !== undefined ? { createConnection: () => dial({ ...target, tls }) } : { agent: false }),
    });
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      fn();
    };
    const fail = (err: Error): void => {
      finish(() => reject(err));
      request.destroy();
    };
    const timer = setTimeout(() => fail(new FetchFailedError('timeout', 'took too long')), remaining);
    const onAbort = (): void => fail(new FetchFailedError('cancelled', 'stopped'));
    signal.addEventListener('abort', onAbort, { once: true });
    request.on('error', (err) => fail(new FetchFailedError('connection', codeWord(err))));

    request.on('response', (res) => {
      const socket = res.socket;
      const remote = `${socket.remoteAddress ?? target.address}:${socket.remotePort ?? target.port}`;
      const status = res.statusCode ?? 0;
      if (REDIRECTS.has(status)) {
        // The body of a redirect is never read.
        finish(() => resolve({ status, headers: res.headers, body: new Uint8Array(0), truncated: false, remote }));
        res.destroy();
        return;
      }
      const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
      // "identity" was asked for. A server that compresses anyway is decoded, and the cap counts decoded bytes,
      // so a small compressed answer cannot expand without bound.
      const decoder = encoding === 'gzip' || encoding === 'x-gzip' ? createGunzip() : encoding === 'deflate' ? createInflate() : encoding === 'br' ? createBrotliDecompress() : null;
      const stream = decoder === null ? res : res.pipe(decoder);
      const chunks: Buffer[] = [];
      let size = 0;
      const done = (truncated: boolean): void => {
        finish(() => resolve({ status, headers: res.headers, body: new Uint8Array(Buffer.concat(chunks)), truncated, remote }));
      };
      stream.on('data', (chunk: Buffer) => {
        if (settled) return;
        const room = opts.maxBytes - size;
        if (chunk.length > room) {
          if (room > 0) chunks.push(chunk.subarray(0, room));
          size = opts.maxBytes;
          // Cut while it streams: the rest is never downloaded.
          done(true);
          res.destroy();
          return;
        }
        chunks.push(chunk);
        size += chunk.length;
      });
      stream.on('end', () => done(false));
      stream.on('error', (err: Error) => {
        // A body that broke off after some of it arrived is returned as cut, not thrown away.
        if (size > 0) done(true);
        else fail(new FetchFailedError('connection', codeWord(err)));
      });
      res.on('error', (err: Error) => {
        if (size > 0) done(true);
        else fail(new FetchFailedError('connection', codeWord(err)));
      });
    });
    request.end(body);
  });
}

/** The short code of a network error (ECONNREFUSED, CERT_HAS_EXPIRED). Never the full message, which can quote the remote side. */
function codeWord(err: unknown): string {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : '';
  return /^[A-Z0-9_]{2,40}$/.test(code) ? code : 'connection failed';
}
