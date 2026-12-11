import { createSocket } from 'node:dgram';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { DetectedRuntime, LocalRuntimeKind, ScanProgress } from '../../shared/models';
import { MIN_AGENT_CONTEXT } from '../../shared/settings';
import { DEFAULT_TARGETS } from './detect';
import { GENERIC_CONTEXT_FIX, getJson, isObject, lowContextWarning, probeGeneric, str, type ProbeEnv } from './generic';
import { LLAMACPP_CONTEXT_FIX, probeLlamaCpp } from './llamacpp';
import { LMSTUDIO_CONTEXT_FIX, probeLmStudio } from './lmstudio';
import { OLLAMA_CONTEXT_FIX, probeOllama } from './ollama';

/** Opens one TCP connection and reports whether it was accepted. Must never reject and must release its socket. */
export type Connector = (host: string, port: number, timeoutMs: number, signal: AbortSignal) => Promise<boolean>;

/** The shape of os.networkInterfaces(), reduced to the fields the scan reads. */
export type InterfaceMap = Record<
  string,
  Array<{ address: string; family: string | number; internal: boolean; netmask?: string }> | undefined
>;

export interface ScanOptions {
  /** Injectable for tests. Defaults to a private node:http client whose sockets are closed when the scan ends. */
  fetch?: typeof fetch;
  /**
   * Networks to sweep, as CIDR blocks (e.g. "192.168.1.0/24"). Defaults to the
   * private IPv4 networks of this machine's own interfaces; no outside address
   * is contacted to find them. Blocks outside the private ranges are ignored,
   * and a block wider than /24 is cut down to the /24 of the address given.
   */
  subnets?: string[];
  /** Hosts probed in addition to the subnets (test mocks, a server the user named). Private or loopback IPv4 only. */
  extraHosts?: string[];
  /** Ports tried on every host. Defaults to the known runtime ports. */
  ports?: number[];
  /** TCP connections in flight at once. */
  concurrency?: number;
  tcpTimeoutMs?: number;
  httpTimeoutMs?: number;
  onProgress?: (p: ScanProgress) => void;
  signal?: AbortSignal;
  /** Injectable for tests. Defaults to a node:net connection. */
  connect?: Connector;
  /** Injectable for tests. Defaults to os.networkInterfaces(). */
  interfaces?: InterfaceMap;
  /**
   * This machine's address on the network its traffic normally leaves by,
   * used to sweep the real LAN first. Defaults to asking the operating
   * system (no packet is sent); null means "unknown, do not ask".
   */
  defaultAddress?: string | null;
  /** Milliseconds clock, injectable for tests. Defaults to performance.now. */
  now?: () => number;
}

export interface ScanEndpoint {
  host: string;
  port: number;
}

/** Same defaults as the tool this was ported from: dead addresses must fall away in about a second. */
export const DEFAULT_SCAN_CONCURRENCY = 500;
export const DEFAULT_TCP_TIMEOUT_MS = 500;
export const DEFAULT_HTTP_TIMEOUT_MS = 2000;
/** A home or office machine rarely has more; the cap bounds the sweep on machines full of virtual adapters. */
export const MAX_SCAN_SUBNETS = 4;
/** Each live port answers up to nine small requests, so far fewer of these run at once than TCP connects. */
const PROBE_CONCURRENCY = 32;
/** At most about 20 progress calls a second, so a sweep of thousands of ports cannot flood the IPC channel. */
const PROGRESS_INTERVAL_MS = 50;

const LOOPBACK = '127.0.0.1';

/** The loopback detector's ports, plus two the original scanner covered (custom servers, llama.cpp's OpenAI server). */
export const SCAN_PORTS: readonly number[] = [...new Set([...DEFAULT_TARGETS.map((t) => t.port), 5000, 8001])];

type Octets = [number, number, number, number];

/** Strict dotted-quad parser: no hostnames, no shorthand, no leading zeros (which some resolvers read as octal). */
export function parseIPv4(text: string): Octets | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text.trim());
  if (!m) return undefined;
  const parts = m.slice(1).map((p) => (p.length > 1 && p.startsWith('0') ? NaN : Number(p)));
  const [a, b, c, d] = parts;
  if (a === undefined || b === undefined || c === undefined || d === undefined) return undefined;
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
  return [a, b, c, d];
}

/**
 * True only for 10/8, 172.16/12 and 192.168/16. Link-local (169.254/16),
 * carrier-grade NAT and everything public are refused: the scan must never
 * knock on a door outside the user's own network.
 */
export function isPrivateIPv4(address: string): boolean {
  const ip = parseIPv4(address);
  if (!ip) return false;
  const [a, b] = ip;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function isLoopbackIPv4(address: string): boolean {
  const ip = parseIPv4(address);
  return ip !== undefined && ip[0] === 127;
}

/** A host the scan is allowed to contact, in canonical form, or undefined. */
export function allowedHost(host: string): string | undefined {
  const trimmed = host.trim().toLowerCase();
  // The one name accepted, because it cannot resolve anywhere else in practice and users type it.
  if (trimmed === 'localhost') return LOOPBACK;
  const ip = parseIPv4(trimmed);
  if (!ip) return undefined;
  const canonical = ip.join('.');
  return isPrivateIPv4(canonical) || isLoopbackIPv4(canonical) ? canonical : undefined;
}

function isIPv4Family(family: string | number): boolean {
  return family === 'IPv4' || family === 4;
}

/**
 * VPN and other point-to-point links. The far side is somebody else's
 * network (an employer's, a provider's), so these are never swept, even when
 * all traffic leaves through one.
 */
const TUNNEL_NAME = /^(tun|tap|utun|wg|ppp|ipsec|zt|tailscale|nordlynx|gpd)\d*|vpn|wireguard|tailscale|zerotier|anyconnect|fortinet|openvpn/i;
/**
 * Bridges that virtual machines and containers hang off. Usually empty of
 * anything the user would call "my network", so they are left out unless one
 * of them is where this machine's traffic really goes (a Hyper-V external
 * switch carries the real LAN address).
 */
const VIRTUAL_NAME = /^(docker|br-|veth|virbr|vboxnet|vmnet|lxc|lxd|cni|flannel|podman)|vethernet|virtualbox|vmware|hyper-v|wsl|default switch|host-only/i;

export type InterfaceRole = 'lan' | 'virtual' | 'tunnel';

/** What kind of network an interface most likely is, from its name, netmask and address. */
export function interfaceRole(name: string, entry: { address: string; netmask?: string }): InterfaceRole {
  if (TUNNEL_NAME.test(name)) return 'tunnel';
  // A /31 or /32 has no neighbours to look for: it is one end of a link.
  if (entry.netmask === '255.255.255.255' || entry.netmask === '255.255.255.254') return 'tunnel';
  if (VIRTUAL_NAME.test(name)) return 'virtual';
  // Docker's default bridge, whatever the adapter is called on this system.
  if (entry.address.startsWith('172.17.')) return 'virtual';
  return 'lan';
}

/**
 * The /24 networks worth sweeping, best first and without repeats: the one
 * this machine's traffic leaves by, then the other ordinary adapters in the
 * order the system lists them. Tunnels are never included; virtual bridges
 * only when one of them holds `defaultAddress`.
 */
export function subnetsFromInterfaces(
  interfaces: InterfaceMap,
  max = MAX_SCAN_SUBNETS,
  defaultAddress?: string,
): string[] {
  const preferred = defaultAddress === undefined ? undefined : parseIPv4(defaultAddress)?.join('.');
  const first: string[] = [];
  const rest: string[] = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (!isIPv4Family(entry.family) || entry.internal || !isPrivateIPv4(entry.address)) continue;
      const ip = parseIPv4(entry.address);
      if (!ip) continue;
      const role = interfaceRole(name, entry);
      if (role === 'tunnel') continue;
      const isDefault = preferred !== undefined && ip.join('.') === preferred;
      if (role === 'virtual' && !isDefault) continue;
      // Always the /24, even when the netmask says the network is larger: a /16 would be 65,000 hosts.
      const cidr = `${String(ip[0])}.${String(ip[1])}.${String(ip[2])}.0/24`;
      (isDefault ? first : rest).push(cidr);
    }
  }
  return [...new Set([...first, ...rest])].slice(0, Math.max(0, max));
}

const ROUTE_LOOKUP_TIMEOUT_MS = 300;

/**
 * The local address the operating system would send from to reach the
 * internet, which identifies the adapter holding the default route. A UDP
 * socket is only "connected" (the route is chosen); nothing is sent, and the
 * target is an address reserved for documentation that no machine has.
 * Never rejects; undefined when there is no default route.
 */
export function defaultRouteAddress(): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let socket: ReturnType<typeof createSocket> | undefined;
    const finish = (address: string | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket?.close();
      } catch {
        /* already closed */
      }
      resolve(address);
    };
    const timer = setTimeout(() => finish(undefined), ROUTE_LOOKUP_TIMEOUT_MS);
    try {
      socket = createSocket('udp4');
      socket.on('error', () => finish(undefined));
      socket.connect(9, '192.0.2.1', () => {
        try {
          finish(socket?.address().address);
        } catch {
          finish(undefined);
        }
      });
    } catch {
      finish(undefined);
    }
  });
}

/** Every IPv4 address this machine answers on, loopback included. */
export function ownAddresses(interfaces: InterfaceMap): Set<string> {
  const own = new Set<string>([LOOPBACK]);
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      const ip = isIPv4Family(entry.family) ? parseIPv4(entry.address) : undefined;
      if (ip) own.add(ip.join('.'));
    }
  }
  return own;
}

/**
 * Host addresses of a CIDR block, clamped to the /24 containing its address.
 * Network and broadcast addresses are left out. A block that is malformed or
 * not private yields nothing.
 */
export function hostsInSubnet(cidr: string): string[] {
  const [addressPart, prefixPart, ...rest] = cidr.trim().split('/');
  if (addressPart === undefined || rest.length > 0) return [];
  const ip = parseIPv4(addressPart);
  if (!ip || !isPrivateIPv4(ip.join('.'))) return [];
  let prefix = 24;
  if (prefixPart !== undefined) {
    if (!/^\d{1,2}$/.test(prefixPart)) return [];
    prefix = Number(prefixPart);
    if (prefix > 32) return [];
  }
  const base = `${String(ip[0])}.${String(ip[1])}.${String(ip[2])}`;
  if (prefix >= 31) {
    // Point-to-point and single-host blocks have no network or broadcast address to skip.
    const first = prefix === 32 ? ip[3] : ip[3] & ~1;
    const last = prefix === 32 ? ip[3] : first + 1;
    const hosts: string[] = [];
    for (let i = first; i <= last; i++) hosts.push(`${base}.${String(i)}`);
    return hosts;
  }
  const size = prefix <= 24 ? 256 : 2 ** (32 - prefix);
  const start = prefix <= 24 ? 0 : ip[3] - (ip[3] % size);
  const hosts: string[] = [];
  for (let i = start + 1; i < start + size - 1; i++) hosts.push(`${base}.${String(i)}`);
  return hosts;
}

function validPorts(ports: readonly number[]): number[] {
  return [...new Set(ports.filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535))];
}

/** Hosts in sweep order: this PC first, then named hosts, then each subnet. */
export function scanHosts(opts: Pick<ScanOptions, 'subnets' | 'extraHosts' | 'interfaces' | 'defaultAddress'>): string[] {
  const hosts = new Set<string>([LOOPBACK]);
  for (const extra of opts.extraHosts ?? []) {
    const host = allowedHost(extra);
    if (host !== undefined) hosts.add(host);
  }
  for (const cidr of scanSubnets(opts)) {
    for (const host of hostsInSubnet(cidr)) hosts.add(host);
  }
  return [...hosts];
}

/** The networks a scan with these options sweeps: the caller's list, else this machine's own, capped. */
export function scanSubnets(opts: Pick<ScanOptions, 'subnets' | 'interfaces' | 'defaultAddress'>): string[] {
  return (
    opts.subnets ??
    subnetsFromInterfaces(opts.interfaces ?? systemInterfaces(), MAX_SCAN_SUBNETS, opts.defaultAddress ?? undefined)
  ).slice(0, MAX_SCAN_SUBNETS);
}

export function systemInterfaces(): InterfaceMap {
  try {
    return networkInterfaces();
  } catch {
    return {};
  }
}

/**
 * A plain TCP connect with a deadline. The 'error' listener stays attached
 * for the socket's whole life: a reset that arrives after the answer is
 * known must not become an unhandled 'error' event.
 */
export const tcpConnect: Connector = (host, port, timeoutMs, signal) =>
  new Promise<boolean>((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    let settled = false;
    const socket = netConnect({ host, port });
    const finish = (open: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve(open);
    };
    const onAbort = (): void => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    socket.on('error', () => finish(false));
    socket.once('connect', () => finish(true));
  });

/** No model list is anywhere near this size; the cap keeps a hostile or broken device from filling memory. */
const MAX_PROBE_BODY_BYTES = 4 * 1024 * 1024;
/** Statuses for which a Response may not carry a body. */
const NULL_BODY_STATUS = new Set([204, 205, 304]);

/**
 * A minimal fetch over node:http for the fingerprint requests, with its own
 * connection pool. The built-in fetch keeps idle sockets in a global pool
 * for several seconds; here `close()` drops every socket the scan opened the
 * moment it ends. It also cannot follow a redirect or be routed through a
 * proxy from the environment, so a probe only ever talks to the address it
 * was pointed at.
 */
export function createScanFetch(): { fetch: typeof fetch; close(): void } {
  const agent = new HttpAgent({ keepAlive: true, maxSockets: 8 });
  const scanFetch = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> =>
    new Promise<Response>((resolve, reject) => {
      let url: URL;
      try {
        url = new URL(input instanceof Request ? input.url : String(input));
      } catch (err) {
        reject(err instanceof Error ? err : new TypeError('Invalid URL'));
        return;
      }
      if (url.protocol !== 'http:') {
        reject(new TypeError('Only plain HTTP is probed'));
        return;
      }
      const signal = init?.signal ?? undefined;
      // A probe that asks with a body (the window of a vLLM-style server is read with a small JSON POST) is sent
      // as asked: without the body the question went out empty and the window was lost (N2). Nothing else of the
      // caller's request is passed on: the headers are these two and no others, so no key or cookie can ever
      // travel to a machine found on the network, whatever a caller puts in `init.headers`.
      const body = typeof init?.body === 'string' ? init.body : undefined;
      const headers: Record<string, string> = { accept: 'application/json' };
      if (body !== undefined) {
        headers['content-type'] = 'application/json';
        headers['content-length'] = String(Buffer.byteLength(body));
      }
      const req = httpRequest(
        url,
        { method: init?.method ?? 'GET', headers, agent, ...(signal ? { signal } : {}) },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_PROBE_BODY_BYTES) {
              res.destroy(new Error('Response too large'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('error', reject);
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            try {
              const headers = new Headers();
              const type = res.headers['content-type'];
              if (typeof type === 'string') headers.set('content-type', type);
              resolve(new Response(NULL_BODY_STATUS.has(status) ? null : Buffer.concat(chunks), { status, headers }));
            } catch (err) {
              // Response refuses statuses outside 200-599.
              reject(err instanceof Error ? err : new TypeError('Bad response'));
            }
          });
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  return { fetch: scanFetch as typeof fetch, close: () => agent.destroy() };
}

/** Runs `task` over `items` with at most `limit` in flight; stops handing out work once aborted. */
async function pool<T>(items: readonly T[], limit: number, signal: AbortSignal, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (!signal.aborted) {
      const item = items[next++];
      if (item === undefined) return;
      await task(item);
    }
  };
  const workers = Math.max(1, Math.min(Math.floor(limit), items.length));
  await Promise.all(Array.from({ length: workers }, worker));
}

type SpecificKind = Exclude<LocalRuntimeKind, 'openai-compatible'>;

const SPECIFIC: Record<SpecificKind, (rootUrl: string, env: ProbeEnv) => Promise<DetectedRuntime | undefined>> = {
  ollama: probeOllama,
  lmstudio: probeLmStudio,
  llamacpp: probeLlamaCpp,
};
const SPECIFIC_KINDS: SpecificKind[] = ['ollama', 'lmstudio', 'llamacpp'];

// Same wording as the loopback detector, whose table is private to detect.ts.
const LABEL_AND_FIX: Record<LocalRuntimeKind, { label: string; fix: string }> = {
  ollama: { label: 'Ollama', fix: OLLAMA_CONTEXT_FIX },
  lmstudio: { label: 'LM Studio', fix: LMSTUDIO_CONTEXT_FIX },
  llamacpp: { label: 'llama-server', fix: LLAMACPP_CONTEXT_FIX },
  'openai-compatible': { label: 'The local server', fix: GENERIC_CONTEXT_FIX },
};

function withContextWarning(rt: DetectedRuntime): DetectedRuntime {
  if (rt.loadedContext === undefined || rt.loadedContext >= MIN_AGENT_CONTEXT) return rt;
  const { label, fix } = LABEL_AND_FIX[rt.kind];
  return { ...rt, warnings: [lowContextWarning(label, rt.loadedContext, fix), ...rt.warnings] };
}

/**
 * Ollama with nothing pulled on a build whose /api/tags did not answer:
 * /api/version still does. Without this the user is told "nothing found"
 * when the real next step is to download a model.
 */
async function probeOllamaVersion(rootUrl: string, env: ProbeEnv): Promise<DetectedRuntime | undefined> {
  const body = await getJson(env, `${rootUrl}/api/version`);
  if (!isObject(body) || str(body.version) === undefined) return undefined;
  return {
    kind: 'ollama',
    rootUrl,
    openaiBaseUrl: `${rootUrl}/v1`,
    host: '',
    location: 'network',
    models: [],
    loadedContext: undefined,
    contextSource: 'unknown',
    warnings: ['Ollama is running here but has no models yet. Download a model in Ollama, then look again.'],
  };
}

interface ProbeHit {
  rt: DetectedRuntime;
  ms: number;
}

/**
 * Fingerprints one live host:port. Every candidate runs at once under one
 * deadline and the most specific match wins, in the same order of preference
 * as the loopback detector, so a server looks the same whichever way it was
 * found.
 */
async function probeEndpoint(
  endpoint: ScanEndpoint,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  outer: AbortSignal,
  now: () => number,
): Promise<ProbeHit | undefined> {
  const rootUrl = `http://${endpoint.host}:${String(endpoint.port)}`;
  const env: ProbeEnv = { fetch: fetchImpl, signal: AbortSignal.any([outer, AbortSignal.timeout(timeoutMs)]) };
  const started = now();
  const timed = (p: Promise<DetectedRuntime | undefined>): Promise<ProbeHit | undefined> =>
    p.then(
      (rt) => (rt ? { rt, ms: Math.max(0, now() - started) } : undefined),
      () => undefined,
    );

  const targets = DEFAULT_TARGETS.filter((t) => t.port === endpoint.port);
  const listed = targets.flatMap((t) => (t.kind === 'openai-compatible' ? [] : [t.kind]));
  const kinds = [...new Set([...listed, ...SPECIFIC_KINDS])];
  // /v1 everywhere, plus the non-standard base path a known port is listed with.
  const basePaths = [...new Set(['/v1', ...targets.flatMap((t) => (t.basePath === undefined ? [] : [t.basePath]))])];

  const candidates = [
    ...kinds.map((kind) => timed(SPECIFIC[kind](rootUrl, env))),
    ...basePaths.map((basePath) => timed(probeGeneric(rootUrl, env, basePath))),
  ];
  for (const pending of candidates) {
    const hit = await pending;
    if (hit) return hit;
  }
  return timed(probeOllamaVersion(rootUrl, env));
}

function portOf(rt: DetectedRuntime): string {
  try {
    return new URL(rt.rootUrl).port;
  } catch {
    return '';
  }
}

/**
 * A server listening on every interface answers on 127.0.0.1 and on this
 * machine's LAN address alike. Only one entry is kept, the loopback one when
 * there is one, since that address keeps working when the network changes.
 */
function dedupeThisPc(runtimes: DetectedRuntime[]): DetectedRuntime[] {
  const kept = new Map<string, DetectedRuntime>();
  const out: DetectedRuntime[] = [];
  for (const rt of runtimes) {
    if (rt.location !== 'this-pc') {
      out.push(rt);
      continue;
    }
    const key = `${portOf(rt)}|${rt.kind}|${rt.models.map((m) => m.id).join(',')}`;
    const existing = kept.get(key);
    if (!existing || (!isLoopbackIPv4(existing.host) && isLoopbackIPv4(rt.host))) kept.set(key, rt);
  }
  return [...kept.values(), ...out];
}

function sortRuntimes(runtimes: DetectedRuntime[]): DetectedRuntime[] {
  const rank = (rt: DetectedRuntime): number => (rt.location === 'this-pc' ? 0 : 1);
  return [...runtimes].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (a.latencyMs ?? Number.POSITIVE_INFINITY) - (b.latencyMs ?? Number.POSITIVE_INFINITY) ||
      a.rootUrl.localeCompare(b.rootUrl),
  );
}

/**
 * The two-phase sweep over an explicit list of endpoints: a cheap TCP connect
 * to each, then HTTP fingerprints only where something accepted. Never
 * rejects. Endpoints that are not private or loopback IPv4 are dropped.
 */
export async function scanEndpoints(
  endpoints: readonly ScanEndpoint[],
  opts: Omit<ScanOptions, 'subnets' | 'extraHosts' | 'ports'> = {},
): Promise<DetectedRuntime[]> {
  const now = opts.now ?? (() => performance.now());
  let lastEmit = Number.NEGATIVE_INFINITY;
  const emit = (progress: ScanProgress, force: boolean): void => {
    if (!opts.onProgress) return;
    const t = now();
    if (!force && t - lastEmit < PROGRESS_INTERVAL_MS) return;
    lastEmit = t;
    try {
      opts.onProgress(progress);
    } catch {
      /* a broken listener must not stop the scan */
    }
  };

  const targets: ScanEndpoint[] = [];
  const ownFetch = opts.fetch ? undefined : createScanFetch();
  let found: DetectedRuntime[] = [];
  // Our own controller, so that in-flight sockets and requests are torn down on abort and on any early exit.
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  if (opts.signal?.aborted === true) controller.abort();

  try {
    const seen = new Set<string>();
    for (const endpoint of endpoints) {
      const host = allowedHost(endpoint.host);
      const [port] = validPorts([endpoint.port]);
      if (host === undefined || port === undefined) continue;
      const key = `${host}:${String(port)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ host, port });
    }

    const connect = opts.connect ?? tcpConnect;
    const tcpTimeoutMs = opts.tcpTimeoutMs ?? DEFAULT_TCP_TIMEOUT_MS;
    const httpTimeoutMs = opts.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_SCAN_CONCURRENCY);
    const fetchImpl = opts.fetch ?? ownFetch?.fetch ?? globalThis.fetch;
    const own = ownAddresses(opts.interfaces ?? systemInterfaces());

    // Phase 1: which ports accept a connection at all.
    const live: ScanEndpoint[] = [];
    let tcpDone = 0;
    emit({ phase: 'tcp', done: 0, total: targets.length, found: 0 }, true);
    await pool(targets, concurrency, controller.signal, async (endpoint) => {
      const open = await connect(endpoint.host, endpoint.port, tcpTimeoutMs, controller.signal).catch(() => false);
      if (controller.signal.aborted) return;
      if (open) live.push(endpoint);
      tcpDone++;
      emit({ phase: 'tcp', done: tcpDone, total: targets.length, found: 0 }, tcpDone === targets.length);
    });

    // Phase 2: ask only those ports what they are.
    if (!controller.signal.aborted) {
      let probeDone = 0;
      emit({ phase: 'probe', done: 0, total: live.length, found: 0 }, true);
      await pool(live, PROBE_CONCURRENCY, controller.signal, async (endpoint) => {
        const hit = await probeEndpoint(endpoint, fetchImpl, httpTimeoutMs, controller.signal, now).catch(
          () => undefined,
        );
        if (controller.signal.aborted) return;
        if (hit) {
          found.push(
            withContextWarning({
              ...hit.rt,
              host: endpoint.host,
              location: own.has(endpoint.host) || isLoopbackIPv4(endpoint.host) ? 'this-pc' : 'network',
              latencyMs: Math.round(hit.ms),
            }),
          );
        }
        probeDone++;
        emit({ phase: 'probe', done: probeDone, total: live.length, found: found.length }, probeDone === live.length);
      });
    }
    found = sortRuntimes(dedupeThisPc(found));
  } catch {
    /* nothing above is expected to throw; if it does, what was found so far is still a valid answer */
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    controller.abort();
    ownFetch?.close();
  }

  emit({ phase: 'done', done: targets.length, total: targets.length, found: found.length }, true);
  return found;
}

/**
 * Looks for model servers on this PC and the local network: open ports
 * first, then a fingerprint of each one that answered. Never rejects; a host
 * that is down or not a model server simply produces no entry. An aborted
 * scan resolves at once with what it had found.
 */
export async function scanNetwork(opts: ScanOptions = {}): Promise<DetectedRuntime[]> {
  let endpoints: ScanEndpoint[];
  let swept: string[] = [];
  try {
    // Only needed to rank this machine's own networks; skipped when the caller named them or the address.
    const defaultAddress =
      opts.subnets !== undefined || opts.defaultAddress !== undefined
        ? opts.defaultAddress
        : ((await defaultRouteAddress()) ?? null);
    const resolved = { ...opts, defaultAddress };
    swept = scanSubnets(resolved).filter((cidr) => hostsInSubnet(cidr).length > 0);
    const hosts = scanHosts(resolved);
    const ports = validPorts(opts.ports ?? SCAN_PORTS);
    // Port by port, so the first pass over every host is the likeliest port rather than one host's every port.
    endpoints = ports.flatMap((port) => hosts.map((host) => ({ host, port })));
  } catch {
    endpoints = [];
  }
  const { onProgress } = opts;
  return scanEndpoints(endpoints, {
    ...opts,
    // Every update says which networks are being looked at, so the user can see it is only their own.
    ...(onProgress !== undefined ? { onProgress: (p: ScanProgress) => onProgress({ ...p, subnets: swept }) } : {}),
  });
}
