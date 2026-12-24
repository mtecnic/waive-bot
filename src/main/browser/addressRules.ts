import { isBlockedAddress, parseIpLiteral } from '../../agent-host/web/ssrf';

/**
 * Which addresses a bot's browser window may talk to. The ranges are the
 * page fetcher's own (`src/agent-host/web/ssrf.ts`): loopback, private,
 * link-local, carrier-grade NAT, multicast, reserved, in IPv4 and IPv6 and
 * in every written form.
 *
 * What does NOT carry over from the page fetcher: there, the name is
 * resolved once and the connection goes to the very address that was
 * checked. A browser window cannot be made to do that. Chromium resolves
 * every name itself, so a name checked here can answer differently a moment
 * later when Chromium asks (DNS rebinding). The checks in this file are
 * therefore a filter before the request and, in browserService.ts, a second
 * look at the address a response really came from, which closes the window.
 * That narrows the gap; it does not close it the way a pinned connection
 * does. A page that must not be able to reach the owner's network at all
 * has to be read with web_fetch, not opened here.
 */

export type Lookup = (hostname: string) => Promise<{ address: string }[]>;

/** The host of a URL without IPv6 brackets or a trailing dot, in lower case. */
export function bareHost(url: URL): string {
  const host = url.hostname.toLowerCase();
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return bare.endsWith('.') ? bare.slice(0, -1) : bare;
}

/**
 * What a site is called in the owner's list, in an approval and in the
 * activity log: the host name, with the port only when it is not the usual
 * one for the scheme. Never a path or a query. The tool in the agent host
 * computes the same key (`browserHostKey` in tools/builtin/browser.ts); a
 * test holds the two together.
 */
export function hostKey(url: URL): string {
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  return url.port === '' ? host : `${host}:${url.port}`;
}

/** Whether an address is this computer's own, in any written form. */
export function isLoopbackAddress(address: string): boolean {
  const parsed = parseIpLiteral(address);
  if (parsed === null) return false;
  if (parsed.family === 4) return parsed.bytes[0] === 127;
  const bytes = parsed.bytes;
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return true;
  // ::ffff:127.x.x.x is that IPv4 address.
  return bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff && bytes[12] === 127;
}

/** Names that mean "this computer" without any lookup. */
export function isLocalhostName(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost');
}

/**
 * Whether one address is closed to the browser. `allowLoopback` (test builds
 * only) opens this computer's own loopback addresses and nothing else: a
 * private-network or link-local address stays closed even then.
 */
export function addressBlocked(address: string, allowLoopback: boolean): boolean {
  if (allowLoopback && isLoopbackAddress(address)) return false;
  return isBlockedAddress(address);
}

/**
 * The part that needs no lookup: true or false for a host written as an
 * address (or as "localhost"), null for a name that has to be resolved.
 */
export function literalHostBlocked(host: string, allowLoopback: boolean): boolean | null {
  if (host === '') return true;
  if (isLocalhostName(host)) return !allowLoopback;
  const literal = parseIpLiteral(host);
  if (literal === null) return null;
  return addressBlocked(host, allowLoopback);
}

const NAME_CACHE_MS = 30_000;
const NAME_CACHE_MAX = 500;

export interface HostChecker {
  /** True when the host is, or resolves to, an address that is closed. A name that cannot be resolved is closed too. */
  blocked(host: string): Promise<boolean>;
}

/**
 * Checks hosts for a window's requests. Every address a name has is looked
 * at, not only the first: a name that also answers with a private address
 * belongs to someone who can choose which answer comes first next time.
 * Answers are kept for half a minute, because a page asks for the same few
 * hosts hundreds of times.
 */
export function createHostChecker(lookup: Lookup, allowLoopback: boolean, now: () => number = Date.now): HostChecker {
  const cache = new Map<string, { at: number; blocked: Promise<boolean> }>();
  return {
    blocked(host) {
      const literal = literalHostBlocked(host, allowLoopback);
      if (literal !== null) return Promise.resolve(literal);
      const kept = cache.get(host);
      if (kept !== undefined && now() - kept.at < NAME_CACHE_MS) return kept.blocked;
      const answer = lookup(host).then(
        (addresses) => addresses.length === 0 || addresses.some((entry) => addressBlocked(entry.address, allowLoopback)),
        // Fails closed. Chromium will fail on the same name by itself anyway.
        () => true,
      );
      if (cache.size >= NAME_CACHE_MAX) cache.clear();
      cache.set(host, { at: now(), blocked: answer });
      return answer;
    },
  };
}

export type SchemeClass = 'web' | 'inline' | 'refused';

/**
 * http and https (and the sockets pages open over them) are the web. `data:`,
 * `blob:` and `about:` never leave the page. Everything else (files, the
 * app's own schemes, browser-internal pages) is refused outright.
 */
export function schemeClass(protocol: string): SchemeClass {
  switch (protocol) {
    case 'http:':
    case 'https:':
    case 'ws:':
    case 'wss:':
      return 'web';
    case 'data:':
    case 'blob:':
    case 'about:':
      return 'inline';
    default:
      return 'refused';
  }
}
