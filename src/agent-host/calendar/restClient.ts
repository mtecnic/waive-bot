import type { MailboxCredential } from '../../shared/mail';
import { isLoopbackUrl } from '../../shared/url';
import { MailConnectorError } from '../mail/types';

/**
 * The one way the app talks to Gmail, Google Calendar and Microsoft Graph.
 * It lives beside the calendar code because both the calendars and the two
 * REST mail connectors use it.
 *
 * What it guarantees, whatever the caller does:
 * - a request goes only to the configured API address (or a test stand-in on
 *   this computer); an address that leads anywhere else is refused before
 *   the token is attached;
 * - redirects are never followed: the token would travel with them;
 * - an answer is read up to a fixed size and no further;
 * - "slow down" and "the service is down" are reported as exactly that
 *   (the lesson of the earlier project's search tool: a rate limit that
 *   looks like "nothing found" makes a bot conclude the mailbox is empty);
 * - a 401 is retried once with a newly released token, then reported as
 *   "sign in again".
 */

export const MAX_REST_BODY_BYTES = 30 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;
/** A server may ask for patience, but not for more than this. */
const MAX_RETRY_AFTER_MS = 60 * 60_000;

export interface RestRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** A path under the API address ("/users/me/profile"), or a complete address the API itself handed out (a next-page link). */
  path: string;
  query?: Record<string, string | undefined>;
  json?: unknown;
  body?: string | Uint8Array;
  contentType?: string;
  headers?: Record<string, string>;
  /**
   * Answers outside 200 to 299 that are part of the conversation and not a failure: an upload in pieces is
   * answered "308, go on" until its last piece. Such an answer is returned like a success, never followed.
   */
  alsoAccept?: readonly number[];
}

export interface RestReply {
  status: number;
  headers: Headers;
  bytes: Uint8Array;
  /** The body as JSON; undefined when it is not JSON. */
  json(): unknown;
}

export interface RestClientOptions {
  /** The API address every request must stay under. */
  base: string;
  /** How the service is named to the owner: "Gmail", "Google Calendar", "Microsoft 365". */
  service: string;
  /** Asks main for a credential for this one request. Rejects with a MailConnectorError when there is none. */
  /** `fresh` is asked for after the service refused the token it was just given. */
  credential(opts?: { fresh?: boolean }): Promise<MailboxCredential>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxBodyBytes?: number;
}

export interface RestClient {
  request(req: RestRequest, signal: AbortSignal): Promise<RestReply>;
  /** The complete address for a request, or a MailConnectorError when it would leave the API. */
  resolve(path: string, query?: Record<string, string | undefined>): URL;
}

/**
 * The API address to use: the real one, or a test build's stand-in, which is
 * accepted only as plain http on this computer.
 */
export function apiBaseOf(real: string, testBase: string | undefined): string {
  if (testBase === undefined || testBase === '') return real;
  if (/^http:\/\//i.test(testBase) && isLoopbackUrl(testBase)) return testBase.replace(/\/+$/, '');
  throw new MailConnectorError('protocol', 'The test address for this service is not on this computer, so it was not used.');
}

/**
 * The service refused a change because what it holds is no longer the version the request named
 * (an `If-Match` that did not match). Its own class, so a caller can tell "it moved on" from "it failed".
 */
export class RestPreconditionError extends MailConnectorError {
  constructor(service: string) {
    super('protocol', `${service} did not make the change: what it holds was changed by someone else in the meantime.`);
    this.name = 'RestPreconditionError';
  }
}

/** Retry-After as milliseconds: a number of seconds, or a date. */
export function retryAfterMs(headers: Headers, now: number = Date.now()): number | undefined {
  const raw = headers.get('retry-after');
  if (raw === null || raw.trim() === '') return undefined;
  const seconds = Number(raw);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - now;
  if (!Number.isFinite(ms)) return undefined;
  return Math.min(Math.max(0, Math.round(ms)), MAX_RETRY_AFTER_MS);
}

/** Google reports quota trouble as 403 with one of these reasons; Graph as an error code. */
const QUOTA_WORDS = /ratelimitexceeded|userratelimitexceeded|quotaexceeded|dailylimitexceeded|resource_exhausted|toomanyrequests|applicationthrottled|activitylimitreached|mailboxconcurrency/i;

function errorCodes(json: unknown): string {
  if (typeof json !== 'object' || json === null) return '';
  const error = (json as Record<string, unknown>).error;
  if (typeof error !== 'object' || error === null) return '';
  const e = error as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof e.code === 'string') parts.push(e.code);
  if (typeof e.status === 'string') parts.push(e.status);
  if (Array.isArray(e.errors)) {
    for (const item of e.errors as unknown[]) {
      if (typeof item === 'object' && item !== null && typeof (item as Record<string, unknown>).reason === 'string') parts.push((item as Record<string, unknown>).reason as string);
    }
  }
  return parts.join(' ').slice(0, 300);
}

/**
 * What a failed answer means. Only the status, the Retry-After header and
 * the service's own error codes are read: the message is ours, so nothing a
 * server wrote reaches the owner or a model through an error.
 */
export function restErrorFor(status: number, headers: Headers, json: unknown, service: string): MailConnectorError {
  const wait = retryAfterMs(headers);
  const extra = wait !== undefined ? { retryAfterMs: wait } : {};
  const codes = errorCodes(json);
  if (status === 429 || (status === 403 && QUOTA_WORDS.test(codes))) {
    return new MailConnectorError('rate-limit', `${service} asked the app to slow down. Nothing was lost; it will be tried again a little later.`, extra);
  }
  if (status === 401) return new MailConnectorError('needs-sign-in', `${service} no longer accepts the saved sign-in. Sign in to this mailbox again.`);
  if (status === 403) {
    return new MailConnectorError('auth', `${service} did not allow this. The mailbox may have been connected without the permission it needs; switch the feature on for this mailbox and sign in again.`);
  }
  if (status === 412) return new RestPreconditionError(service);
  if (status === 404 || status === 410) return new MailConnectorError('not-found', `${service} no longer has what was asked for.`);
  if (status >= 500) return new MailConnectorError('unavailable', `${service} is having trouble right now. It will be tried again.`, extra);
  return new MailConnectorError('protocol', `${service} did not accept the request (answer ${status}).`);
}

async function readCapped(res: Response, cap: number, service: string): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? '');
  const tooLarge = (): MailConnectorError => new MailConnectorError('protocol', `${service} sent more than the app accepts in one answer (${Math.round(cap / (1024 * 1024))} MB).`);
  if (Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  const reader = res.body?.getReader();
  if (reader === undefined) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function createRestClient(options: RestClientOptions): RestClient {
  const doFetch = options.fetch ?? fetch;
  const cap = options.maxBodyBytes ?? MAX_REST_BODY_BYTES;
  const base = new URL(options.base.replace(/\/+$/, ''));
  const basePath = base.pathname.replace(/\/+$/, '');
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && isLoopbackUrl(base.toString()))) {
    throw new MailConnectorError('protocol', `The address for ${options.service} is not a secure one, so it was not used.`);
  }

  const resolve = (path: string, query?: Record<string, string | undefined>): URL => {
    let url: URL;
    try {
      url = /^https?:\/\//i.test(path) ? new URL(path) : new URL(`${base.origin}${basePath}${path.startsWith('/') ? '' : '/'}${path}`);
    } catch {
      throw new MailConnectorError('protocol', `${options.service} gave an address the app could not read.`);
    }
    // The token goes with the request, so the request goes nowhere but the API: same origin, same path prefix, no credentials in the address.
    const inside = url.origin === base.origin && (url.pathname === basePath || url.pathname.startsWith(`${basePath}/`)) && url.username === '' && url.password === '';
    if (!inside || url.pathname.split('/').includes('..')) throw new MailConnectorError('protocol', `${options.service} pointed the app at another address. It was not followed.`);
    for (const [name, value] of Object.entries(query ?? {})) if (value !== undefined) url.searchParams.set(name, value);
    return url;
  };

  const once = async (url: URL, req: RestRequest, signal: AbortSignal, fresh = false): Promise<{ res: Response; bytes: Uint8Array }> => {
    const credential = await options.credential(fresh ? { fresh: true } : undefined);
    if (credential.kind !== 'oauth') throw new MailConnectorError('auth', `This mailbox is not signed in to ${options.service}.`);
    const body = req.json !== undefined ? JSON.stringify(req.json) : req.body;
    if (body !== undefined && (typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength) > cap) {
      throw new MailConnectorError('protocol', `That is larger than the app sends to ${options.service} in one go.`);
    }
    const timeout = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await doFetch(url, {
        method: req.method ?? 'GET',
        headers: {
          accept: 'application/json',
          ...req.headers,
          ...(body !== undefined ? { 'content-type': req.contentType ?? 'application/json' } : {}),
          authorization: `Bearer ${credential.accessToken}`,
        },
        ...(body !== undefined ? { body } : {}),
        // Never followed. Where a caller expects a 3xx as an ordinary answer (an upload's "308, go on"), the answer
        // is handed back as it is; everywhere else a redirect is an error before anything of it is read.
        redirect: req.alsoAccept?.some((status) => status >= 300 && status < 400) === true ? 'manual' : 'error',
        signal: AbortSignal.any([signal, timeout]),
      });
    } catch {
      if (signal.aborted || timeout.aborted) throw new MailConnectorError('timeout', `The request to ${options.service} was stopped or took too long.`);
      // A refused connection, a failed name lookup and a refused redirect all land here: not reachable, never "empty".
      throw new MailConnectorError('unavailable', `${options.service} could not be reached. Check the internet connection; it will be tried again.`);
    }
    try {
      return { res, bytes: await readCapped(res, cap, options.service) };
    } catch (err) {
      if (err instanceof MailConnectorError) throw err;
      if (signal.aborted || timeout.aborted) throw new MailConnectorError('timeout', `The request to ${options.service} was stopped or took too long.`);
      throw new MailConnectorError('unavailable', `The answer from ${options.service} broke off. It will be tried again.`);
    }
  };

  return {
    resolve,
    async request(req, signal) {
      const url = resolve(req.path, req.query);
      let { res, bytes } = await once(url, req, signal);
      // Once more, asking for a token that was newly fetched: the service has just refused the saved one, whatever its stated lifetime.
      if (res.status === 401) ({ res, bytes } = await once(url, req, signal, true));
      const json = (): unknown => {
        try {
          return JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown;
        } catch {
          return undefined;
        }
      };
      if ((res.status >= 200 && res.status < 300) || req.alsoAccept?.includes(res.status) === true) return { status: res.status, headers: res.headers, bytes, json };
      throw restErrorFor(res.status, res.headers, json(), options.service);
    },
  };
}

/** A field of an answer, read without trusting its shape. */
export function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined;
}

export function stringField(value: unknown, name: string): string | undefined {
  const found = field(value, name);
  return typeof found === 'string' ? found : undefined;
}

export function arrayField(value: unknown, name: string): unknown[] {
  const found = field(value, name);
  return Array.isArray(found) ? (found as unknown[]) : [];
}
