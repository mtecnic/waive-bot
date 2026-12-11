import type { DetectedRuntime, LocalRuntimeKind } from '../../shared/models';
import { allowedHost, isLoopbackIPv4, parseIPv4, scanEndpoints, type InterfaceMap, type ScanOptions } from './scan';

/**
 * What is remembered about a found server: enough to ask it again, and enough
 * to tell whether this PC is still on the network it was found on.
 */
export interface CachedServer {
  host: string;
  port: number;
  kind: LocalRuntimeKind;
  /**
   * This PC's own address on the server's network when it was found. Absent
   * for a server on this PC's loopback address. An address like 192.168.1.50
   * exists on countless other networks too, so a remembered server is only
   * asked again while this PC still holds the same address on the same /24.
   */
  self?: string;
  /** Epoch milliseconds of the scan that found it. */
  seenAt: number;
}

export type RevalidateOptions = Omit<ScanOptions, 'subnets' | 'extraHosts' | 'ports'>;

/** Where and when a list of servers was found or is being asked again. */
export interface NetworkContext {
  interfaces: InterfaceMap;
  /** Epoch milliseconds. */
  now: number;
}

const CACHE_VERSION = 2;
/** Bounds what a damaged or tampered cache file can make the app connect to. */
export const MAX_CACHED_SERVERS = 64;
/** A server nobody has looked for in this long is forgotten rather than knocked on forever. */
export const SCAN_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const KINDS: readonly LocalRuntimeKind[] = ['ollama', 'lmstudio', 'llamacpp', 'openai-compatible'];

function portOf(rootUrl: string): number | undefined {
  try {
    const url = new URL(rootUrl);
    const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
  } catch {
    return undefined;
  }
}

function sameSlash24(a: string, b: string): boolean {
  const x = parseIPv4(a);
  const y = parseIPv4(b);
  return x !== undefined && y !== undefined && x[0] === y[0] && x[1] === y[1] && x[2] === y[2];
}

/** Every non-internal IPv4 address this machine holds right now. */
function ownNetworkAddresses(interfaces: InterfaceMap): string[] {
  const out: string[] = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || (entry.family !== 'IPv4' && entry.family !== 4)) continue;
      const ip = parseIPv4(entry.address);
      if (ip) out.push(ip.join('.'));
    }
  }
  return out;
}

/**
 * The entries worth remembering from a scan. A server on another machine is
 * kept only when this PC has an address on its /24: without that there is no
 * way to tell later whether the PC is still on the same network.
 */
export function toCachedServers(runtimes: readonly DetectedRuntime[], ctx: NetworkContext): CachedServer[] {
  const own = ownNetworkAddresses(ctx.interfaces);
  const out: CachedServer[] = [];
  const seen = new Set<string>();
  for (const rt of runtimes) {
    const host = allowedHost(rt.host);
    const port = portOf(rt.rootUrl);
    if (host === undefined || port === undefined) continue;
    const key = `${host}:${String(port)}`;
    if (seen.has(key)) continue;
    let self: string | undefined;
    if (!isLoopbackIPv4(host)) {
      self = own.find((address) => sameSlash24(address, host));
      if (self === undefined) continue;
    }
    seen.add(key);
    out.push({ host, port, kind: rt.kind, ...(self !== undefined ? { self } : {}), seenAt: ctx.now });
    if (out.length >= MAX_CACHED_SERVERS) break;
  }
  return out;
}

/** JSON text for the caller to store wherever it keeps such things. */
export function serializeScanCache(runtimes: readonly DetectedRuntime[], ctx: NetworkContext): string {
  return JSON.stringify({ version: CACHE_VERSION, servers: toCachedServers(runtimes, ctx) });
}

/**
 * Reads back what serializeScanCache wrote. Anything unreadable, of another
 * version, or pointing outside the private and loopback ranges is dropped
 * rather than reported: a cache is a hint, and a bad one must not cost the
 * user anything or steer a probe to a public address. A network entry that
 * does not say which network it was found on is dropped for the same reason.
 */
export function parseScanCache(text: unknown): CachedServer[] {
  if (typeof text !== 'string') return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (typeof raw !== 'object' || raw === null) return [];
  const { version, servers } = raw as { version?: unknown; servers?: unknown };
  if (version !== CACHE_VERSION || !Array.isArray(servers)) return [];

  const out: CachedServer[] = [];
  const seen = new Set<string>();
  for (const entry of servers as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { host, port, kind, self, seenAt } = entry as Record<string, unknown>;
    if (typeof host !== 'string' || typeof port !== 'number') continue;
    if (typeof seenAt !== 'number' || !Number.isFinite(seenAt) || seenAt < 0) continue;
    const allowed = allowedHost(host);
    if (allowed === undefined || !Number.isInteger(port) || port < 1 || port > 65535) continue;
    const knownKind = KINDS.find((k) => k === kind);
    if (knownKind === undefined) continue;
    let ownAddress: string | undefined;
    if (!isLoopbackIPv4(allowed)) {
      ownAddress = typeof self === 'string' ? allowedHost(self) : undefined;
      if (ownAddress === undefined || isLoopbackIPv4(ownAddress) || !sameSlash24(ownAddress, allowed)) continue;
    }
    const key = `${allowed}:${String(port)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ host: allowed, port, kind: knownKind, ...(ownAddress !== undefined ? { self: ownAddress } : {}), seenAt });
    if (out.length >= MAX_CACHED_SERVERS) break;
  }
  return out;
}

/**
 * The remembered servers that may be asked again right now: not too old, and
 * for a server on another machine, only while this PC still has the address
 * it had on that network when the server was found. On any other network
 * (a hotel, a cafe, an office that happens to use the same numbers) the
 * entry stays untouched and nothing is contacted.
 */
export function eligibleServers(cached: readonly CachedServer[], ctx: NetworkContext): CachedServer[] {
  const own = new Set(ownNetworkAddresses(ctx.interfaces));
  return cached.filter((server) => {
    const age = ctx.now - server.seenAt;
    if (age > SCAN_CACHE_MAX_AGE_MS || age < -SCAN_CACHE_MAX_AGE_MS) return false;
    if (isLoopbackIPv4(server.host)) return true;
    return server.self !== undefined && own.has(server.self);
  });
}

/**
 * Asks only the given servers whether they are still there, all at once.
 * Servers that no longer answer are simply absent from the result; the ones
 * that do come back with fresh models, context and warnings (and their
 * current kind, should a different server now sit on that port). Never
 * rejects. Callers pass remembered servers through eligibleServers first.
 */
export async function revalidate(
  cached: readonly Pick<CachedServer, 'host' | 'port'>[],
  opts: RevalidateOptions = {},
): Promise<DetectedRuntime[]> {
  return scanEndpoints(
    cached.slice(0, MAX_CACHED_SERVERS).map(({ host, port }) => ({ host, port })),
    opts,
  );
}
