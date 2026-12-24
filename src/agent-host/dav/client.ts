import { davMayGo, davPartitionsUnder, davUrl } from '../../shared/dav';
import { retryAfterMs } from '../calendar/restClient';
import { MailConnectorError } from '../mail/types';
import { FetchFailedError, FetchRefusedError, safeFetch } from '../web/fetch';
import type { SafeFetchOptions } from '../web/fetch';
import { ssrfTestHosts } from '../web/ssrf';
import { TooMuchWorkError } from './work';
import { parseXml, XmlError } from './xml';
import type { XmlElement } from './xml';

/**
 * The one way the app talks to a calendar or contacts server of the owner's.
 *
 * What it guarantees, whatever the caller or the server says:
 * - a request goes only where `davMayGo` allows: the address the owner
 *   entered, and for iCloud's own address the hosts under icloud.com. An
 *   address from a server's answer is asked under that rule or not at all;
 * - https only, with the usual certificate checks. A machine in the owner's
 *   own network is reached only where the owner typed exactly that host and
 *   port, and every address a name leads to is checked first (web/ssrf.ts);
 * - this process holds a stand-in for the password (a broker handle). The
 *   main process puts the password in, and holds a narrower rule about where
 *   to: only into the calendars or address books the owner chose
 *   (main/broker/credentialBroker.ts);
 * - a redirect is followed by hand, for reading only, within the same rule.
 *   A change is never sent anywhere but where it was meant to go;
 * - every answer is read up to a fixed size and in a fixed time;
 * - what went wrong is said in the app's own words. Nothing a server wrote
 *   reaches the owner or a model through an error.
 */

export const DAV = 'DAV:';
export const CALDAV = 'urn:ietf:params:xml:ns:caldav';
export const CARDDAV = 'urn:ietf:params:xml:ns:carddav';

export const MAX_DAV_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 4;
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 307, 308]);

export interface DavRequest {
  method: 'GET' | 'PUT' | 'DELETE' | 'PROPFIND' | 'REPORT';
  url: string;
  depth?: '0' | '1';
  body?: string;
  contentType?: string;
  headers?: Record<string, string>;
  maxBytes?: number;
  /** Answers besides 200 to 299 that the caller reads for itself. */
  alsoAccept?: readonly number[];
}

export interface DavReply {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
  /** Where the answer came from, after any redirect. Addresses in it are read relative to this. */
  url: string;
}

/** The server named a place the password may not go to. `host` is what it named, for the owner's eyes only. */
export class DavElsewhereError extends MailConnectorError {
  readonly host: string;

  constructor(host: string, message = 'The server pointed to another address. The password goes only to the address the owner entered, so nothing was sent there.') {
    super('protocol', message);
    this.name = 'DavElsewhereError';
    this.host = host.slice(0, 253);
  }
}

/** The address is within the rule, and main still sent nothing: a calendar that was moved, or one the owner has taken out since. */
const NOT_CHOSEN = 'This led to a place on the server that is not a calendar or address book the owner chose, so nothing was sent there. The owner has to press "Check" on the mailbox again.';

/** The answer is bigger than what is read at once. */
export class DavTooMuchError extends MailConnectorError {
  constructor() {
    super('protocol', 'The server answered with more than the app reads at once.');
    this.name = 'DavTooMuchError';
  }
}

export interface DavClientOptions {
  /** The address the owner entered. */
  address: string;
  username: string;
  /** A broker handle, never the password itself. */
  password: string;
  /** The broker fetch: the only one on which the handle means anything. */
  fetch: typeof fetch;
  /** Test seams of the checks underneath. */
  fetchOptions?: Partial<Pick<SafeFetchOptions, 'lookup' | 'testHosts'>>;
  timeoutMs?: number;
}

export interface DavClient {
  readonly address: string;
  send(request: DavRequest, signal: AbortSignal): Promise<DavReply>;
  /** Sends and reads the answer as the list of resources these servers give. */
  multistatus(request: DavRequest, signal: AbortSignal): Promise<{ resources: DavResource[]; url: string }>;
}

/** One entry of a "multistatus" answer: where it is and the properties that came with a good status. */
export interface DavResource {
  href: string;
  /** The status of the resource as a whole, when it has one instead of properties (404: gone; 507: cut short). */
  status?: number;
  props: XmlElement[];
}

function connectionProblem(err: unknown): MailConnectorError {
  const code = err instanceof Error ? (/\(([A-Z0-9_]{2,40})\)/.exec(err.message)?.[1] ?? '') : '';
  if (/^(CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_|ERR_TLS_|HOSTNAME_MISMATCH|INVALID_CA)/.test(code)) {
    return new MailConnectorError('tls', 'The server\u2019s certificate is not one this computer trusts, so nothing was sent. A server of your own needs a certificate from a recognised authority for this.');
  }
  return new MailConnectorError('unavailable', 'The server could not be reached.');
}

function failureFor(reply: DavReply): MailConnectorError {
  const { status } = reply;
  const headers = new Headers();
  if (reply.headers['retry-after'] !== undefined) headers.set('retry-after', reply.headers['retry-after']);
  const wait = retryAfterMs(headers);
  const extra = wait !== undefined ? { retryAfterMs: wait } : {};
  if (status === 401) {
    const offered = reply.headers['www-authenticate'] ?? '';
    if (offered !== '' && !/\bbasic\b/i.test(offered)) return new MailConnectorError('auth', 'The server does not take a user name and password in the way this app sends them ("Basic").');
    return new MailConnectorError('needs-sign-in', 'The server did not accept the user name and password.');
  }
  if (status === 403) return new MailConnectorError('auth', 'The server did not allow this with this sign-in.');
  if (status === 404 || status === 410) return new MailConnectorError('not-found', 'The server has nothing at this address.');
  if (status === 429) return new MailConnectorError('rate-limit', 'The server asked the app to slow down.', extra);
  if (status === 507) return new MailConnectorError('protocol', 'The server has no room left for this.');
  // 501 is "I do not know this kind of request": a plain web server, not one in trouble.
  if (status >= 500 && status !== 501) return new MailConnectorError('unavailable', 'The server is having trouble right now.', extra);
  if (status >= 300 && status < 400) return new MailConnectorError('protocol', 'The server moved this to another address. The owner has to press "Check" on the mailbox again.');
  return new MailConnectorError('protocol', `The server did not accept the request (answer ${String(status)}).`);
}

export function createDavClient(options: DavClientOptions): DavClient {
  const own = davUrl(options.address);
  if (own === null) throw new MailConnectorError('protocol', 'The address is not one that can be used: it has to start with https://.');
  const authorization = `Basic ${Buffer.from(`${options.username}:${options.password}`, 'utf8').toString('base64')}`;
  // Hosts of a provider's own are on the internet; only what the owner typed may be in a private network.
  const mayBePrivate = davPartitionsUnder(options.address) === null;

  const once = async (request: DavRequest, url: URL, signal: AbortSignal): Promise<DavReply> => {
    let network: unknown;
    const maxBytes = request.maxBytes ?? MAX_DAV_BYTES;
    try {
      const answer = await safeFetch(
        url.href,
        {
          // The bot's web setting is about the public web. This connection's reach is the rule below, checked here and in main.
          network: { mode: 'unrestricted' },
          testHosts: ssrfTestHosts(),
          ...options.fetchOptions,
          maxBytes,
          maxRedirects: 0,
          redirect: 'manual',
          timeoutMs: options.timeoutMs ?? REQUEST_TIMEOUT_MS,
          method: request.method,
          ...(request.body !== undefined ? { body: new TextEncoder().encode(request.body) } : {}),
          headers: {
            'user-agent': 'waivebot/1',
            accept: '*/*',
            ...(request.body !== undefined ? { 'content-type': request.contentType ?? 'application/xml; charset=utf-8' } : {}),
            ...(request.depth !== undefined ? { depth: request.depth } : {}),
            ...request.headers,
            authorization,
          },
          allowUrl: (target) => davMayGo(options.address, target),
          privateHost: (target) => mayBePrivate && target.origin === own.origin,
          httpsUnlessPrivate: true,
          credentialHop: {
            fetch: async (input, init) => {
              try {
                return await options.fetch(input, init);
              } catch (err) {
                network = err;
                throw err;
              }
            },
            carries: () => true,
          },
        },
        signal,
      );
      if (answer.truncated) throw new DavTooMuchError();
      return { status: answer.status, headers: answer.headers, body: answer.body, url: url.href };
    } catch (err) {
      if (err instanceof FetchRefusedError) {
        if (err.detail === 'private-address') throw new MailConnectorError('protocol', 'The server\u2019s name leads to an address the app does not connect to.');
        throw davMayGo(options.address, url) ? new DavElsewhereError(url.host, NOT_CHOSEN) : new DavElsewhereError(url.host);
      }
      if (err instanceof FetchFailedError) {
        if (err.reason === 'timeout') throw new MailConnectorError('timeout', 'The server did not answer in time.');
        if (err.reason === 'no-address') throw new MailConnectorError('unavailable', 'There is no server under that name.');
        if (err.reason === 'cancelled') throw new MailConnectorError('unavailable', 'The request was stopped.');
        throw connectionProblem(network);
      }
      throw err;
    }
  };

  const send = async (request: DavRequest, signal: AbortSignal): Promise<DavReply> => {
    let url: URL;
    try {
      url = new URL(request.url, own);
    } catch {
      throw new MailConnectorError('protocol', 'The server named an address that is not one.');
    }
    for (let hop = 0; ; hop += 1) {
      if (!davMayGo(options.address, url)) throw new DavElsewhereError(url.host);
      const reply = await once(request, url, signal);
      if (reply.status >= 200 && reply.status < 300) return reply;
      const location = reply.headers.location;
      const reading = request.method === 'GET' || request.method === 'PROPFIND' || request.method === 'REPORT';
      if (reading && REDIRECTS.has(reply.status) && location !== undefined && location !== '') {
        if (hop >= MAX_REDIRECTS) throw new MailConnectorError('protocol', 'The server keeps pointing to another address.');
        try {
          url = new URL(location, url);
        } catch {
          throw new MailConnectorError('protocol', 'The server named an address that is not one.');
        }
        continue;
      }
      if (request.alsoAccept?.includes(reply.status) === true) return reply;
      throw failureFor(reply);
    }
  };

  return {
    address: options.address,
    send,
    async multistatus(request, signal) {
      const reply = await send(request, signal);
      if (reply.status !== 207) throw new MailConnectorError('protocol', 'The address answered, but not as a calendar or contacts server.');
      let root: XmlElement;
      try {
        root = parseXml(reply.body);
      } catch (err) {
        if (err instanceof TooMuchWorkError) throw new DavTooMuchError();
        if (err instanceof XmlError) throw new MailConnectorError('protocol', 'The server\u2019s answer could not be read.');
        throw err;
      }
      if (root.ns !== DAV || root.name !== 'multistatus') throw new MailConnectorError('protocol', 'The address answered, but not as a calendar or contacts server.');
      return { resources: resourcesOf(root), url: reply.url };
    },
  };
}

const statusOf = (element: XmlElement | undefined): number | undefined => {
  const found = /^\s*HTTP\/\d(?:\.\d)?\s+(\d{3})\b/.exec(element?.text ?? '');
  return found === null ? undefined : Number(found[1]);
};

function resourcesOf(root: XmlElement): DavResource[] {
  const out: DavResource[] = [];
  for (const response of root.children) {
    if (response.ns !== DAV || response.name !== 'response') continue;
    const own = (name: string): XmlElement[] => response.children.filter((entry) => entry.ns === DAV && entry.name === name);
    const href = own('href')[0]?.text.trim() ?? '';
    if (href === '') continue;
    const props: XmlElement[] = [];
    for (const propstat of own('propstat')) {
      const status = statusOf(propstat.children.find((entry) => entry.ns === DAV && entry.name === 'status'));
      // A property that was refused or is not there comes in a group of its own. One without a status is taken as given.
      if (status !== undefined && (status < 200 || status >= 300)) continue;
      for (const prop of propstat.children) if (prop.ns === DAV && prop.name === 'prop') for (const one of prop.children) props.push(one);
    }
    const status = statusOf(own('status')[0]);
    out.push({ href, ...(status !== undefined ? { status } : {}), props });
  }
  return out;
}

export function propOf(resource: DavResource | undefined, ns: string, name: string): XmlElement | undefined {
  return resource?.props.find((entry) => entry.ns === ns && entry.name === name);
}

/** An address from an answer, made whole. Null where it is not one or the rule does not let the app go there. */
export function hrefWithin(client: Pick<DavClient, 'address'>, base: string, href: string): string | null {
  let url: URL;
  try {
    url = new URL(href.trim(), base);
  } catch {
    return null;
  }
  return davMayGo(client.address, url) && url.search === '' && url.hash === '' ? url.href : null;
}
