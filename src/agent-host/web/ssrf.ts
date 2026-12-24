/**
 * Which network destinations a bot may be sent to.
 *
 * A bot fetches addresses that come from models, web pages and files, so the
 * destination is judged by the address the connection will really go to,
 * never by how the host is written. The earlier projects each got a part of
 * this wrong: one compared hostname prefixes without resolving anything, one
 * resolved the name, approved it, and then let the HTTP client resolve it a
 * second time (a name that answers differently the second time walks straight
 * through), and both covered only some private ranges and little of IPv6.
 *
 * Here a name is resolved once, every address it has is checked, and the
 * caller connects to the address that was checked (see fetch.ts).
 */

export type ParsedIp = { family: 4; bytes: number[] } | { family: 6; bytes: number[] };

/** One part of a dotted IPv4 address as C's inet_aton reads it: decimal, octal with a leading 0, or hex with 0x. */
function parseV4Part(part: string): number | null {
  if (part === '') return null;
  let digits = part;
  let radix = 10;
  if (/^0x/i.test(part)) {
    digits = part.slice(2);
    radix = 16;
    // "0x" alone is read as zero.
    if (digits === '') return 0;
  } else if (part.length > 1 && part.startsWith('0')) {
    digits = part.slice(1);
    radix = 8;
  }
  const valid = radix === 16 ? /^[0-9a-f]+$/i : radix === 8 ? /^[0-7]+$/ : /^[0-9]+$/;
  if (!valid.test(digits) || digits.length > 16) return null;
  const value = Number.parseInt(digits, radix);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * IPv4 in any form an operating system accepts: `127.0.0.1`, `2130706433`,
 * `0177.0.0.1`, `0x7f.1`, `127.1`. The last part fills whatever bytes the
 * earlier parts left. A filter that only knows the dotted form is walked past
 * with any of the others.
 */
function parseV4(host: string): number[] | null {
  const parts = host.split('.');
  // One trailing dot is allowed, as in a fully qualified name.
  if (parts.length > 1 && parts[parts.length - 1] === '') parts.pop();
  if (parts.length === 0 || parts.length > 4) return null;
  const values: number[] = [];
  for (const part of parts) {
    const value = parseV4Part(part);
    if (value === null) return null;
    values.push(value);
  }
  const last = values.pop();
  if (last === undefined) return null;
  if (values.some((value) => value > 255)) return null;
  const room = 4 - values.length;
  if (last >= 256 ** room) return null;
  const bytes = [...values];
  for (let i = room - 1; i >= 0; i -= 1) bytes.push(Math.floor(last / 256 ** i) % 256);
  return bytes;
}

function parseV6(text: string): number[] | null {
  let body = text;
  // A zone ("fe80::1%eth0") names an interface of this machine. Nothing a bot fetches needs one.
  if (body.includes('%')) return null;
  let tail: number[] = [];
  const lastColon = body.lastIndexOf(':');
  // The last 32 bits may be written as dotted IPv4 ("::ffff:10.0.0.1"). Only the plain dotted form counts here.
  if (body.slice(lastColon + 1).includes('.')) {
    const v4 = body.slice(lastColon + 1);
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) return null;
    const quad = v4.split('.').map((part) => Number.parseInt(part, 10));
    if (quad.some((value) => value > 255)) return null;
    tail = quad;
    body = body.slice(0, lastColon + 1);
    if (body.endsWith('::')) body = body.slice(0, -1) + ':';
    else if (body.endsWith(':')) body = body.slice(0, -1);
  }
  const wanted = tail.length > 0 ? 6 : 8;
  const halves = body.split('::');
  if (halves.length > 2) return null;
  const groupsOf = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const group of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
      out.push(Number.parseInt(group, 16));
    }
    return out;
  };
  const head = groupsOf(halves[0] ?? '');
  const rest = halves.length === 2 ? groupsOf(halves[1] ?? '') : [];
  if (head === null || rest === null) return null;
  let groups: number[];
  if (halves.length === 2) {
    const missing = wanted - head.length - rest.length;
    if (missing < 1) return null;
    groups = [...head, ...new Array<number>(missing).fill(0), ...rest];
  } else {
    if (head.length !== wanted) return null;
    groups = head;
  }
  const bytes: number[] = [];
  for (const group of groups) bytes.push(group >> 8, group & 0xff);
  return [...bytes, ...tail];
}

/** A host written as an IP literal in any accepted form (dotted, decimal, octal, hex, bracketed IPv6), or null for a name. */
export function parseIpLiteral(host: string): ParsedIp | null {
  const text = host.trim();
  if (text === '') return null;
  if (text.startsWith('[') && text.endsWith(']')) {
    const bytes = parseV6(text.slice(1, -1));
    return bytes === null ? null : { family: 6, bytes };
  }
  if (text.includes(':')) {
    const bytes = parseV6(text);
    return bytes === null ? null : { family: 6, bytes };
  }
  const v4 = parseV4(text);
  return v4 === null ? null : { family: 4, bytes: v4 };
}

/** The usual text form of a parsed address, for handing to the network stack. */
export function formatIp(ip: ParsedIp): string {
  if (ip.family === 4) return ip.bytes.join('.');
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((((ip.bytes[i] ?? 0) << 8) | (ip.bytes[i + 1] ?? 0)).toString(16));
  return groups.join(':');
}

const inRange = (bytes: readonly number[], prefix: readonly number[], bits: number): boolean => {
  for (let i = 0; i * 8 < bits; i += 1) {
    const take = Math.min(8, bits - i * 8);
    const mask = (0xff << (8 - take)) & 0xff;
    if (((bytes[i] ?? 0) & mask) !== ((prefix[i] ?? 0) & mask)) return false;
  }
  return true;
};

/** IPv4 ranges no bot may reach: [first bytes, prefix length]. */
const BLOCKED_V4: readonly (readonly [readonly number[], number])[] = [
  [[0], 8], // "this network"; 0.0.0.0 reaches the local machine on many systems
  [[10], 8], // private
  [[100, 64], 10], // carrier-grade NAT, also used by overlay networks
  [[127], 8], // loopback
  [[169, 254], 16], // link-local, where cloud metadata services live
  [[172, 16], 12], // private, the whole of 172.16 to 172.31
  [[192, 0, 0], 24], // protocol assignments
  [[192, 0, 2], 24], // documentation
  [[192, 88, 99], 24], // 6to4 relay
  [[192, 168], 16], // private
  [[198, 18], 15], // benchmarking
  [[198, 51, 100], 24], // documentation
  [[203, 0, 113], 24], // documentation
  [[224], 4], // multicast
  [[240], 4], // reserved, including the broadcast address
];

function blockedV4(bytes: readonly number[]): boolean {
  return bytes.length !== 4 || BLOCKED_V4.some(([prefix, bits]) => inRange(bytes, prefix, bits));
}

function blockedV6(bytes: readonly number[]): boolean {
  if (bytes.length !== 16) return true;
  const zeroThrough = (count: number): boolean => bytes.slice(0, count).every((byte) => byte === 0);
  const embedded = bytes.slice(12);
  // :: (unspecified) and ::1 (loopback), and the old "IPv4-compatible" form ::a.b.c.d, which nothing public uses.
  if (zeroThrough(12)) return true;
  // IPv4-mapped (::ffff:a.b.c.d): it is that IPv4 address, so it is judged as one.
  if (zeroThrough(10) && bytes[10] === 0xff && bytes[11] === 0xff) return blockedV4(embedded);
  // NAT64 (64:ff9b::/96) carries an IPv4 address in its last 32 bits; a gateway delivers to that address.
  if (inRange(bytes, [0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0], 96)) return blockedV4(embedded);
  // Local-use NAT64 (64:ff9b:1::/48) only has meaning inside one network.
  if (inRange(bytes, [0x00, 0x64, 0xff, 0x9b, 0x00, 0x01], 48)) return true;
  // 6to4 (2002::/16) carries an IPv4 address in bits 16 to 48.
  if (inRange(bytes, [0x20, 0x02], 16)) return blockedV4(bytes.slice(2, 6));
  // Teredo (2001::/32) tunnels to an IPv4 address hidden in the rest; none of it is a public web site.
  if (inRange(bytes, [0x20, 0x01, 0x00, 0x00], 32)) return true;
  if (inRange(bytes, [0x20, 0x01, 0x0d, 0xb8], 32)) return true; // documentation
  if (inRange(bytes, [0x01, 0x00, 0, 0, 0, 0, 0, 0], 64)) return true; // discard-only
  if (inRange(bytes, [0xfc], 7)) return true; // unique-local, the private range of IPv6
  if (inRange(bytes, [0xfe, 0x80], 10)) return true; // link-local
  if (inRange(bytes, [0xfe, 0xc0], 10)) return true; // site-local (retired, still routed inside some networks)
  if (inRange(bytes, [0xff], 8)) return true; // multicast
  return false;
}

/**
 * True for every address a bot must not reach: loopback, private, link-local,
 * carrier-grade NAT, multicast, reserved and unspecified ranges, in IPv4 and
 * IPv6, including IPv4-mapped and NAT64 forms. Fails closed: an address that
 * cannot be parsed is blocked.
 */
export function isBlockedAddress(ip: string): boolean {
  const parsed = parseIpLiteral(ip);
  if (parsed === null) return true;
  return parsed.family === 4 ? blockedV4(parsed.bytes) : blockedV6(parsed.bytes);
}

/** IPv4 ranges on the owner's own machine or network, which the owner may name for one of their own connections. */
const LOCAL_V4: readonly (readonly [readonly number[], number])[] = [
  [[10], 8],
  [[100, 64], 10], // also what overlay networks between an owner's own machines use
  [[127], 8],
  [[172, 16], 12],
  [[192, 168], 16],
];

/**
 * Where a rented server is told its own secrets, for the clouds that put that service inside a private range and
 * not among the link-local addresses: one address of Alibaba's, the range Amazon keeps for such services over
 * IPv6 (fd00:ec2::254 among them), and Google's over IPv6. They are named one by one because nothing about the
 * range they lie in tells them from a machine of the owner's.
 */
const METADATA_V4: readonly (readonly [readonly number[], number])[] = [[[100, 100, 100, 200], 32]];
const METADATA_V6: readonly (readonly [readonly number[], number])[] = [
  [[0xfd, 0x00, 0x0e, 0xc2], 32],
  [[0xfd, 0x20, 0x00, 0xce, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x02, 0x54], 128],
];

const localV4 = (bytes: readonly number[]): boolean => LOCAL_V4.some(([prefix, bits]) => inRange(bytes, prefix, bits)) && !METADATA_V4.some(([prefix, bits]) => inRange(bytes, prefix, bits));

/**
 * True for loopback and private-network addresses: the only blocked
 * addresses an owner can open, and only for a connection of their own that
 * names the exact host and port (see `allowPrivate`). Link-local addresses
 * (where cloud metadata services live), the metadata services that sit in a
 * private range, multicast, reserved and unspecified addresses are not in
 * this set and stay closed whatever a list says.
 */
export function isLocalNetworkAddress(ip: string): boolean {
  const parsed = parseIpLiteral(ip);
  if (parsed === null) return false;
  if (parsed.family === 4) return localV4(parsed.bytes);
  const bytes = parsed.bytes;
  if (bytes.length !== 16) return false;
  // ::1
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return true;
  // IPv4-mapped: it is that IPv4 address.
  if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return localV4(bytes.slice(12));
  }
  return inRange(bytes, [0xfc], 7) && !METADATA_V6.some(([prefix, bits]) => inRange(bytes, prefix, bits)); // unique-local
}

export type DestinationCheck =
  /**
   * `address` is the one that was checked; the connection must go to it and nowhere else.
   * `private` is set when the address is a loopback or private one that was let through by `allowPrivate`.
   */
  | { ok: true; address: string; family: 4 | 6; port: number; hostname: string; private?: boolean }
  | { ok: false; reason: 'scheme' | 'private-address' | 'no-address' | 'port' | 'credentials' };

export interface CheckDestinationOptions {
  lookup(hostname: string): Promise<{ address: string; family: 4 | 6 }[]>;
  testHosts?: Record<string, string>;
  /** The user's allowlist names this host, so a port other than 80 and 443 is theirs to allow. */
  anyPort?: boolean;
  /**
   * The owner's own list names this exact host and port for one of their
   * own connections, so a loopback or private-network address is theirs to
   * open. Never set for an address a model, a page or a file chose.
   */
  allowPrivate?: boolean;
}

/** The host of a URL without the brackets a URL puts around IPv6, lower case, without a trailing dot. */
export function hostOf(url: URL): string {
  const host = url.hostname.toLowerCase();
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return bare.endsWith('.') ? bare.slice(0, -1) : bare;
}

/**
 * Resolves a URL's host once and checks every address it has. The caller
 * connects to the returned address, so a second resolution cannot differ.
 * `testHosts` (test builds only) maps a hostname to a loopback stand-in after
 * the checks have run on the name's pretend public address.
 */
export async function checkDestination(url: URL, options: CheckDestinationOptions): Promise<DestinationCheck> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: 'scheme' };
  // "https://user:pass@host/": a password in an address ends up in logs and in the page's own records.
  if (url.username !== '' || url.password !== '') return { ok: false, reason: 'credentials' };
  const hostname = hostOf(url);
  if (hostname === '') return { ok: false, reason: 'no-address' };
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number.parseInt(url.port, 10);

  // Test builds only. The mapping is the one way a loopback address is ever reached, and only for a name
  // that is not an address itself; the main process sends none in a packaged build.
  const stand = options.testHosts !== undefined && Object.hasOwn(options.testHosts, hostname) ? options.testHosts[hostname] : undefined;
  if (stand !== undefined && parseIpLiteral(hostname) === null) {
    const match = /^127\.0\.0\.1:(\d{1,5})$/.exec(stand);
    const standPort = match === null ? Number.NaN : Number.parseInt(match[1] ?? '', 10);
    if (match === null || standPort < 1 || standPort > 65535) return { ok: false, reason: 'no-address' };
    return { ok: true, address: '127.0.0.1', family: 4, port: standPort, hostname };
  }

  const portRefused = options.anyPort !== true && port !== 80 && port !== 443;
  const literal = parseIpLiteral(hostname);
  if (literal !== null) {
    const address = formatIp(literal);
    // A private address is refused as that, whatever port was named.
    if (isBlockedAddress(address)) {
      if (options.allowPrivate === true && isLocalNetworkAddress(address)) return { ok: true, address, family: literal.family, port, hostname, private: true };
      return { ok: false, reason: 'private-address' };
    }
    if (portRefused) return { ok: false, reason: 'port' };
    return { ok: true, address, family: literal.family, port, hostname };
  }
  // Before the name is resolved: nothing is looked up for a request that will not be made.
  if (portRefused) return { ok: false, reason: 'port' };

  let addresses: { address: string; family: 4 | 6 }[];
  try {
    addresses = await options.lookup(hostname);
  } catch {
    return { ok: false, reason: 'no-address' };
  }
  // A machine on the owner's network that answers for its own name (homeassistant.local) also gives its link-local
  // IPv6 address, which never leaves the cable it is on, and often a public one. The first is not used, nor the
  // second over plain http, which is for the owner's network only; neither says anything about the others.
  if (options.allowPrivate === true && addresses.some((entry) => isLocalNetworkAddress(entry.address))) {
    addresses = addresses.filter((entry) => !/^fe[89ab][0-9a-f]:/i.test(entry.address) && (url.protocol === 'https:' || isBlockedAddress(entry.address)));
  }
  if (addresses.length === 0) return { ok: false, reason: 'no-address' };
  // Every address, not only the one that will be used: a name that also resolves to a private address is one
  // whose owner can choose which answer comes first next time.
  const blocked = addresses.filter((entry) => isBlockedAddress(entry.address));
  // A listed name may point at the owner's own network, and at nothing else that is closed.
  if (blocked.length > 0 && !(options.allowPrivate === true && blocked.every((entry) => isLocalNetworkAddress(entry.address)))) {
    return { ok: false, reason: 'private-address' };
  }
  const chosen = addresses[0];
  if (chosen === undefined) return { ok: false, reason: 'no-address' };
  const parsed = parseIpLiteral(chosen.address);
  if (parsed === null) return { ok: false, reason: 'no-address' };
  const address = formatIp(parsed);
  return { ok: true, address, family: parsed.family, port, hostname, ...(isBlockedAddress(address) ? { private: true } : {}) };
}

let testHosts: Record<string, string> = {};

/**
 * Test builds only: hostnames that stand for a public site but are served by
 * a mock on this machine. The main process accepts only loopback targets and
 * sends nothing at all in a packaged build. Set once at start-up by the host.
 */
export function setSsrfTestHosts(hosts: Record<string, string>): void {
  testHosts = { ...hosts };
}

export function ssrfTestHosts(): Record<string, string> {
  return testHosts;
}
