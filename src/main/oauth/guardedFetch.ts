import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { addressBlocked, bareHost } from '../browser/addressRules';
import { isLocalNetworkAddress, parseIpLiteral } from '../../agent-host/web/ssrf';

/**
 * A fetch for addresses that came out of a stranger's document: the sign-in
 * service an add-on server names, and the token and sign-out addresses that
 * service names in turn. Such a document can point anywhere, including at
 * machines on the owner's own network that are not reachable from outside.
 *
 * So the name is resolved once here, every address it has is checked against
 * the same ranges the page fetcher and the bots' browser refuse (loopback,
 * private, link-local, carrier-grade NAT, the IPv6 equivalents), and the
 * connection then goes to the very address that was checked: the name is not
 * resolved a second time, so it cannot answer differently in between. The
 * request still carries the name, for the Host header and for the
 * certificate check.
 *
 * Deliberately small: no redirects are followed (a 3xx comes back as it is,
 * or fails with `redirect: 'error'`), no cookies, no connection reuse, and
 * only text bodies. The callers bound time and size themselves.
 */

export type GuardLookup = (hostname: string) => Promise<{ address: string; family?: number }[]>;

export interface GuardedFetchOptions {
  /** True in a test build: this computer's own loopback addresses are open, and nothing else that is closed. */
  allowLoopback: boolean;
  /**
   * For an address the owner listed by name and port for a connection of their own, and never for one out of a
   * document: loopback and private addresses are open then, link-local ones (where a cloud's own keys are handed
   * out) are not, and what is sent goes unencrypted to an address on the owner's network only.
   */
  ownNetwork?: boolean;
  /** Tests only. */
  lookup?: GuardLookup;
}

export type GuardVerdict = { ok: true; address: string; family: 4 | 6 } | { ok: false; unencrypted?: true };

/** Thrown with `ownNetwork` when the address would be reached over the internet without encryption. Nothing was sent. */
export class UnencryptedError extends TypeError {}

/** Which address a request to this URL may connect to, or that it may not be made at all. */
export async function guardDestination(url: URL, options: GuardedFetchOptions): Promise<GuardVerdict> {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false };
  if (url.username !== '' || url.password !== '') return { ok: false };
  const host = bareHost(url);
  if (host === '') return { ok: false };
  const own = (address: string): boolean => options.ownNetwork === true && isLocalNetworkAddress(address);
  const closed = (address: string): boolean => !own(address) && addressBlocked(address, options.allowLoopback);
  const unencrypted = (address: string): boolean => options.ownNetwork === true && url.protocol === 'http:' && !own(address);
  const literal = parseIpLiteral(host);
  if (literal !== null) return closed(host) ? { ok: false } : unencrypted(host) ? { ok: false, unencrypted: true } : { ok: true, address: host, family: literal.family };
  let addresses: { address: string; family?: number }[];
  try {
    addresses = await (options.lookup ?? ((hostname) => dnsLookup(hostname, { all: true, verbatim: true })))(host);
  } catch {
    return { ok: false };
  }
  // Every address, not only the first: a name that also answers with a private address belongs to
  // someone who can choose which answer comes first next time.
  if (addresses.length === 0 || addresses.some((entry) => closed(entry.address))) return { ok: false };
  if (addresses.some((entry) => unencrypted(entry.address))) return { ok: false, unencrypted: true };
  const chosen = addresses[0];
  const parsed = chosen === undefined ? null : parseIpLiteral(chosen.address);
  if (chosen === undefined || parsed === null) return { ok: false };
  return { ok: true, address: chosen.address, family: parsed.family };
}

type LookupCallback = (err: Error | null, address: string | { address: string; family: number }[], family?: number) => void;

function pinned(address: string, family: 4 | 6) {
  return (_hostname: string, options: unknown, callback?: LookupCallback): void => {
    const cb = typeof options === 'function' ? (options as LookupCallback) : callback;
    if (cb === undefined) return;
    const all = typeof options === 'object' && options !== null && (options as { all?: unknown }).all === true;
    if (all) cb(null, [{ address, family }]);
    else cb(null, address, family);
  };
}

/** Statuses whose answer has no body by definition; `Response` refuses one for them. */
const NO_BODY = new Set([101, 204, 205, 304]);

export function createGuardedFetch(options: GuardedFetchOptions): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const body = init?.body;
    if (body !== undefined && body !== null && typeof body !== 'string') throw new TypeError('guarded fetch: only a text body can be sent');
    const signal = init?.signal ?? undefined;
    const stopped = (): DOMException => new DOMException('The request was stopped.', 'AbortError');
    const isStopped = (): boolean => signal?.aborted === true;
    if (isStopped()) throw stopped();
    // Looking the name up counts towards the caller's time as well, and nothing is sent once that has run out.
    let whenStopped: (() => void) | undefined;
    const verdict = await Promise.race([
      guardDestination(url, options),
      new Promise<never>((_resolve, reject) => {
        whenStopped = () => reject(stopped());
        signal?.addEventListener('abort', whenStopped, { once: true });
      }),
    ]).finally(() => {
      if (whenStopped !== undefined) signal?.removeEventListener('abort', whenStopped);
    });
    if (isStopped()) throw stopped();
    if (!verdict.ok && verdict.unencrypted === true) throw new UnencryptedError('guarded fetch: this address is reached with encryption only');
    // The same kind of failure as a host that is not there: the caller learns nothing about the owner's network from it.
    if (!verdict.ok) throw new TypeError('guarded fetch: this address is not contacted');

    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : undefined;
    const tls = url.protocol === 'https:';

    return new Promise<Response>((resolve, reject) => {
      const outgoing = (tls ? https : http).request({
        method: init?.method ?? 'GET',
        // The name stays the name; the address comes from the one answer that was checked.
        hostname: bareHost(url),
        port: url.port !== '' ? Number.parseInt(url.port, 10) : tls ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        headers: { ...headers, host: url.host, 'accept-encoding': 'identity', ...(payload !== undefined ? { 'content-length': String(payload.byteLength) } : {}) },
        agent: false,
        lookup: pinned(verdict.address, verdict.family),
      });
      const onAbort = (): void => {
        outgoing.destroy();
        reject(stopped());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      outgoing.on('error', () => {
        signal?.removeEventListener('abort', onAbort);
        reject(new TypeError('guarded fetch: the connection failed'));
      });
      outgoing.on('response', (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && init?.redirect === 'error') {
          res.destroy();
          signal?.removeEventListener('abort', onAbort);
          reject(new TypeError('guarded fetch: the answer was a redirect'));
          return;
        }
        const answer = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          for (const one of Array.isArray(value) ? value : [value]) {
            try {
              answer.append(name, one);
            } catch {
              /* a header the platform will not carry is left out */
            }
          }
        }
        res.on('close', () => signal?.removeEventListener('abort', onAbort));
        if (status < 200 || status > 599) {
          res.destroy();
          reject(new TypeError('guarded fetch: the answer could not be used'));
          return;
        }
        if (NO_BODY.has(status)) {
          res.resume();
          resolve(new Response(null, { status, headers: answer }));
          return;
        }
        // Node's stream and the platform's are the same thing under two type names.
        resolve(new Response(Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>, { status, headers: answer }));
      });
      outgoing.end(payload);
    });
  };
}
