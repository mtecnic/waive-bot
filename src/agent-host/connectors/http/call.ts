import type { Duplex } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';
import { trustedAuthorities } from '../../net/trustRoots';
import type { ConnectorCredential, HttpApiConnector } from '../../../shared/connectors';
import type { SafeFetchOptions, SafeFetchResult } from '../../web/fetch';
import { FetchFailedError, FetchRefusedError, safeFetch } from '../../web/fetch';
import { ssrfTestHosts } from '../../web/ssrf';
import { maskSecrets } from '../framing';
import type { TunnelHandle, TunnelOpener } from '../types';
import { TunnelError } from '../types';
import type { PlannedRequest } from './request';
import { attachCredential, credentialIsHandle, hopAllowed, isOwnOrigin, listedExactly } from './request';

/**
 * Makes one connector call: at most three redirects, each hop checked
 * against the connector's own list before anything is resolved, the
 * credential attached only to hops that go to the connector's own address,
 * and the answer cleaned of anything that repeats the credential.
 */

export const MAX_REDIRECTS = 3;
export const MAX_RESPONSE_BYTES = 1024 * 1024;
export const CALL_TIMEOUT_MS = 30_000;

export type CallOutcome =
  | {
      kind: 'response';
      status: number;
      /** Without Set-Cookie and without any header that repeated the credential. */
      headers: Record<string, string>;
      contentType: string;
      /** Decoded, secrets masked. Empty for an answer without text. */
      text: string;
      /** `text` is JSON that was laid out to be read. */
      isJson: boolean;
      /** The answer was not text (a picture, a download). `text` is then empty. */
      binary: boolean;
      bytes: number;
      truncated: boolean;
      finalUrl: string;
      /** Set when the answer is a redirect that was not followed, with why. */
      redirect?: 'write-not-resent' | 'no-location';
      /** An answer that arrived but holds nothing the action can take its parts from; set by the handler, for actions that name their parts. */
      unusable?: 'too-large' | 'not-data';
      /** What a service that says "200 OK" to everything said in the answer itself (./graphql); set by the handler. */
      meant?: 400 | 403 | 404 | 429 | 500;
      /** Why the service could not do it, in its own words; set by the handler where an answer is known to hold that. */
      reason?: string;
      retryAfterSeconds?: number;
      durationMs: number;
    }
  /** Not sent, or stopped at a redirect, by the connector's own network rules. `at` is the host and port only. */
  | { kind: 'refused'; why: 'host' | 'plaintext' | 'private-address' | 'too-many-redirects' | 'bad-address'; at: string; hop: number; durationMs: number }
  /** Sent, or tried, and no answer came. */
  | { kind: 'unavailable'; why: 'timeout' | 'connection' | 'no-address' | 'tunnel' | 'tunnel-identity' | 'tunnel-sign-in' | 'sign-in'; detail: string; sent: boolean; durationMs: number }
  /** The connector needs sign-in details and none were released for this bot. */
  | { kind: 'no-credential'; durationMs: number }
  | { kind: 'cancelled'; durationMs: number };

export interface CallOptions {
  credential: ConnectorCredential;
  tunnel: TunnelOpener;
  signal: AbortSignal;
  /** Told every secret form before it is used, so the caller can scrub its own output too. */
  noteSecret(value: string): void;
  fetch?(url: string, opts: SafeFetchOptions, signal: AbortSignal): Promise<SafeFetchResult>;
  /**
   * The fetch whose requests the main process makes (D3). For a connector
   * reached directly, a credential that arrived as broker handles is sent
   * through it: the hop to the connector's own address is made by the main
   * process, which puts the real value in. A tunnelled connector never uses
   * it: its connection is the SSH tunnel this process opens, so its
   * credential still arrives as itself.
   */
  brokerFetch?: typeof fetch;
  /** For the one kind of answer that is larger and is cut down before anyone reads it. Left out: `MAX_RESPONSE_BYTES`. */
  maxBytes?: number;
  /** The answer is read by the app and written out afresh, so its JSON is passed on as it came (see `readBody`). */
  asItCame?: boolean;
  /** Tests: a resolver, a shorter wait. */
  fetchOptions?: Partial<Pick<SafeFetchOptions, 'lookup' | 'testHosts' | 'timeoutMs' | 'maxBytes'>>;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function looksBinary(body: Uint8Array): boolean {
  const end = Math.min(body.length, 4096);
  for (let i = 0; i < end; i += 1) if (body[i] === 0) return true;
  return false;
}

function isTextType(contentType: string): boolean {
  const type = (contentType.split(';')[0] ?? '').trim().toLowerCase();
  return type === '' || type.startsWith('text/') || /(json|xml|javascript|csv|yaml|x-www-form-urlencoded)/.test(type);
}

/** Lists within lists beyond this are no service's data, and nobody reads them laid out. */
const MAX_LAID_OUT_LEVELS = 64;

/** Whether brackets stand within brackets more than `levels` deep. Those inside a text do not count. */
function deeperThan(text: string, levels: number): boolean {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '\\') i += 1;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '[' || char === '{') {
      depth += 1;
      if (depth > levels) return true;
    } else if (char === ']' || char === '}') depth -= 1;
  }
  return false;
}

/**
 * The answer's text, with JSON laid out so a reader (and a line-based cut) can follow it. Laying it out writes
 * the indent of every level in front of every line, so an answer of lists within lists by the thousand grows to
 * gigabytes on the way and holds up the whole agent host for minutes. Such an answer is left as it came, and so
 * is one the app only reads itself (`asItCame`).
 */
export function readBody(body: Uint8Array, contentType: string, truncated: boolean, asItCame = false): { text: string; isJson: boolean; binary: boolean } {
  if (body.byteLength === 0) return { text: '', isJson: false, binary: false };
  if (!isTextType(contentType) || looksBinary(body)) return { text: '', isJson: false, binary: true };
  const text = new TextDecoder('utf-8').decode(body);
  // Half a JSON document does not parse; it is then shown as the text it is.
  if (!asItCame && !truncated && (/json/i.test(contentType) || /^\s*[[{]/.test(text)) && !deeperThan(text, MAX_LAID_OUT_LEVELS)) {
    try {
      return { text: JSON.stringify(JSON.parse(text), null, 2), isJson: true, binary: false };
    } catch {
      /* not JSON after all */
    }
  }
  return { text: text.replace(/\r\n?/g, '\n'), isJson: false, binary: false };
}

/**
 * Headers safe to show: no cookies (a session the service tried to start is
 * not the bot's to hold), and none that repeat the credential, which some
 * services echo back.
 */
export function cleanHeaders(headers: Record<string, string>, secrets: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === 'set-cookie' || lower === 'set-cookie2') continue;
    if (secrets.some((secret) => secret.length >= 4 && value.includes(secret))) continue;
    out[lower] = value.slice(0, 2000);
  }
  return out;
}

function retryAfter(headers: Record<string, string>): number | undefined {
  const raw = headers['retry-after'];
  if (raw === undefined) return undefined;
  const seconds = Number.parseInt(raw, 10);
  return /^\d{1,6}$/.test(raw.trim()) && seconds >= 0 ? Math.min(seconds, 86_400) : undefined;
}

/** A URL as it may be shown: the query is dropped, since that is where a key sent as a parameter sits. */
function shown(url: URL): string {
  return `${url.origin}${url.pathname}`.slice(0, 500);
}

/** Only the host and port of a refused hop are recorded: the rest of a redirect target is whatever the far side wrote. */
function hostOnly(url: URL): string {
  return url.host.replace(/[^A-Za-z0-9.:[\]-]/g, '').slice(0, 260);
}

export async function executeCall(connector: HttpApiConnector, planned: PlannedRequest, options: CallOptions): Promise<CallOutcome> {
  const started = Date.now();
  const elapsed = (): number => Date.now() - started;
  const doFetch = options.fetch ?? safeFetch;
  const timeoutMs = options.fetchOptions?.timeoutMs ?? CALL_TIMEOUT_MS;
  const deadline = started + timeoutMs;
  const secrets: string[] = [];

  let current: URL;
  try {
    current = new URL(planned.url);
  } catch {
    return { kind: 'refused', why: 'bad-address', at: '', hop: 0, durationMs: elapsed() };
  }
  let method = planned.method;
  let body = planned.bodyText !== undefined ? new TextEncoder().encode(planned.bodyText) : undefined;
  let baseHeaders = planned.headers;
  let sent = false;

  for (let hop = 0; ; hop += 1) {
    if (options.signal.aborted) return { kind: 'cancelled', durationMs: elapsed() };
    // Checked here as well as inside the fetch: a hop off the list is refused before a tunnel is opened for it.
    const allowed = hopAllowed(connector, current);
    if (allowed !== 'ok') return { kind: 'refused', why: allowed, at: hostOnly(current), hop, durationMs: elapsed() };

    // The credential goes to the connector's own address and to no other, listed or not.
    let url = current.href;
    let headers = baseHeaders;
    let viaBroker: typeof fetch | undefined;
    if (isOwnOrigin(connector, current)) {
      const attached = attachCredential(connector.auth, url, headers, options.credential);
      if (attached === null) return { kind: 'no-credential', durationMs: elapsed() };
      if (credentialIsHandle(connector.auth, options.credential)) {
        // A handle is worth something only on a request the main process makes. Without that way (or through a
        // tunnel, which it cannot use) the call is not made at all: never sent with a handle where a key belongs.
        if (options.brokerFetch === undefined || connector.tunnel !== undefined) return { kind: 'no-credential', durationMs: elapsed() };
        viaBroker = options.brokerFetch;
      }
      for (const secret of attached.secrets) {
        if (!secrets.includes(secret)) secrets.push(secret);
        options.noteSecret(secret);
      }
      url = attached.url;
      headers = attached.headers;
    }

    let tunnel: TunnelHandle | undefined;
    try {
      let dial: SafeFetchOptions['dial'];
      if (connector.tunnel !== undefined) {
        const port = current.port !== '' ? Number.parseInt(current.port, 10) : current.protocol === 'https:' ? 443 : 80;
        const host = current.hostname.replace(/^\[|\]$/g, '');
        try {
          tunnel = await options.tunnel.open(
            connector.tunnel,
            {
              ...(options.credential.tunnelKey !== undefined ? { key: options.credential.tunnelKey } : {}),
              ...(options.credential.tunnelPassphrase !== undefined ? { passphrase: options.credential.tunnelPassphrase } : {}),
              ...(options.credential.tunnelPassword !== undefined ? { password: options.credential.tunnelPassword } : {}),
            },
            { host, port },
            options.signal,
          );
        } catch (err) {
          if (options.signal.aborted) return { kind: 'cancelled', durationMs: elapsed() };
          const kind = err instanceof TunnelError ? err.kind : 'unreachable';
          const why = kind === 'host-key-changed' ? 'tunnel-identity' : kind === 'auth' ? 'tunnel-sign-in' : kind === 'timeout' ? 'timeout' : 'tunnel';
          return { kind: 'unavailable', why, detail: kind, sent, durationMs: elapsed() };
        }
        const stream = tunnel.stream;
        // The tunnel carries bytes; for https the encryption to the service itself runs inside it, end to end.
        dial = (target): Duplex => {
          if (!target.tls) return stream;
          // The shipped authorities and, on Windows, this computer's own: a service behind a company's inspection is still checked.
          const ca = trustedAuthorities();
          return tlsConnect({ socket: stream, servername: target.hostname, ...(ca !== undefined ? { ca } : {}) });
        };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) return { kind: 'unavailable', why: 'timeout', detail: 'timeout', sent, durationMs: elapsed() };
      let answer: SafeFetchResult;
      try {
        answer = await doFetch(
          url,
          {
            // The bot's web setting is about the public web. A connector's reach is its own list, checked on every hop.
            network: { mode: 'unrestricted' },
            maxBytes: options.maxBytes ?? MAX_RESPONSE_BYTES,
            maxRedirects: 0,
            testHosts: ssrfTestHosts(),
            ...options.fetchOptions,
            timeoutMs: remaining,
            redirect: 'manual',
            method,
            ...(body !== undefined ? { body } : {}),
            headers,
            allowUrl: (hopUrl) => hopAllowed(connector, hopUrl) === 'ok',
            privateHost: (hopUrl) => listedExactly(connector, hopUrl),
            httpsUnlessPrivate: true,
            ...(dial !== undefined ? { dial, resolveRemotely: true } : {}),
            // One hop per fetch here (redirects are taken by hand above), and this hop is the one with the credential.
            ...(viaBroker !== undefined ? { credentialHop: { fetch: viaBroker, carries: () => true } } : {}),
          },
          options.signal,
        );
      } catch (err) {
        if (err instanceof FetchRefusedError) {
          const why = err.detail === 'plaintext' ? 'plaintext' : err.detail === 'private-address' ? 'private-address' : 'host';
          return { kind: 'refused', why, at: hostOnly(current), hop, durationMs: elapsed() };
        }
        if (err instanceof FetchFailedError) {
          if (err.reason === 'cancelled') return { kind: 'cancelled', durationMs: elapsed() };
          // A name that does not resolve was never sent anything; a timeout or a broken connection may have delivered the request.
          const reached = err.reason !== 'no-address';
          return { kind: 'unavailable', why: err.reason, detail: maskSecrets(err.message, secrets).slice(0, 80), sent: sent || reached, durationMs: elapsed() };
        }
        throw err;
      }
      sent = true;

      const headersOut = cleanHeaders(answer.headers, secrets);
      const respond = (redirect?: 'write-not-resent' | 'no-location'): CallOutcome => {
        const read = readBody(answer.body, answer.contentType, answer.truncated, options.asItCame);
        const wait = retryAfter(answer.headers);
        // The final address is shown without its query: that is where a key sent as a parameter sits.
        return {
          kind: 'response',
          status: answer.status,
          headers: headersOut,
          contentType: answer.contentType.slice(0, 200),
          text: maskSecrets(read.text, secrets),
          isJson: read.isJson,
          binary: read.binary,
          bytes: answer.body.byteLength,
          truncated: answer.truncated,
          finalUrl: shown(current),
          ...(redirect !== undefined ? { redirect } : {}),
          ...(wait !== undefined ? { retryAfterSeconds: wait } : {}),
          durationMs: elapsed(),
        };
      };

      if (!REDIRECTS.has(answer.status)) return respond();
      const location = answer.headers['location'];
      if (location === undefined || location === '') return respond('no-location');
      const reading = method === 'GET' || method === 'HEAD';
      // A change is sent once, to the address the owner approved. Only "see the result over there" (303) is followed, as a read.
      if (!reading && answer.status !== 303) return respond('write-not-resent');
      if (hop >= MAX_REDIRECTS) return { kind: 'refused', why: 'too-many-redirects', at: hostOnly(current), hop, durationMs: elapsed() };
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return { kind: 'refused', why: 'bad-address', at: hostOnly(current), hop: hop + 1, durationMs: elapsed() };
      }
      next.hash = '';
      current = next;
      if (!reading) {
        method = 'GET';
        body = undefined;
        baseHeaders = Object.fromEntries(Object.entries(baseHeaders).filter(([name]) => name !== 'content-type'));
      }
    } finally {
      await tunnel?.close().catch(() => undefined);
    }
  }
}
