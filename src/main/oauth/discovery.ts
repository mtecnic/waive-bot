import { isLoopbackUrl } from '../../shared/url';
import { literalHostBlocked, bareHost } from '../browser/addressRules';

/**
 * Finding the sign-in service of an add-on server (SEC13): the server's
 * protected-resource metadata (RFC 9728) names its authorization server,
 * whose own metadata (RFC 8414) names the addresses and what it supports.
 * Everything fetched here is a stranger's JSON: bounded in size and time,
 * never followed through a redirect, and every address in it is checked
 * (https, or http on this computer in a test build) before it is used.
 *
 * Nothing here registers the app anywhere. A registration address in the
 * metadata is not even read (X-47): the earlier project posted to
 * `/register` on whatever host a server named, which hands a stranger's
 * server the choice of who the app says it is.
 *
 * Tested against a stand-in on this computer only
 * A server on the internet can name any host as its sign-in service,
 * including one on the owner's own network. An address on another origin
 * than the server itself is therefore refused when it is written as a
 * private, loopback or link-local address, and fetched only through
 * `strangerFetch`, which checks what a name resolves to as well (X-06: a
 * check of the address's shape alone is not a check).
 *
 * Tested against a stand-in on this computer only
 * (test/fixtures/mockMcpAuth.ts). No real service was contacted.
 */
export interface AuthServerMetadata {
  /** Exactly as the service names itself; compared with the `iss` of the browser's answer. */
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  /** The service promises to put `iss` into the browser's answer (RFC 9207). */
  issParameterSupported: boolean;
  /** The service accepts a Client ID Metadata Document address as the client id. */
  clientIdMetadataDocumentSupported: boolean;
  codeChallengeMethods: string[];
  /**
   * What to ask permission for: what the server's challenge asked for, else what the server's own
   * metadata lists. Never the sign-in service's whole catalogue, which would ask for more than this
   * server needs.
   */
  scopesSupported: string[];
}

export interface DiscoveryDeps {
  fetch: typeof fetch;
  /**
   * For addresses a stranger's document named on another origin than the server the owner entered (the
   * sign-in service and what it names): a fetch that resolves the name, refuses addresses on the owner's
   * own network and connects only to the address it checked (guardedFetch.ts). The server's own origin is
   * the owner's choice and is fetched plainly. Main always passes one.
   */
  strangerFetch?: typeof fetch;
  /** True in a test build: http on this computer is acceptable. */
  allowLoopback: boolean;
  timeoutMs?: number;
}

export type DiscoveryResult = { ok: true; resource: string; metadata: AuthServerMetadata } | { ok: false; message: string };

/** No honest metadata document is anywhere near this size. */
export const DISCOVERY_MAX_BYTES = 64 * 1024;
export const DISCOVERY_TIMEOUT_MS = 10_000;

export const DISCOVERY_COPY = {
  address: 'This server\'s address cannot be used for a sign-in. It has to start with https://.',
  unreachable: 'The server could not be reached to find out where to sign in. Check the address and your connection, then try again.',
  noMetadata: 'This server does not say where to sign in, so the app cannot start a sign-in for it. If the server can give you a key instead, use the key.',
  redirected: 'The server tried to send the app on to a different address while it looked up where to sign in. That is not followed, so the sign-in was not started.',
  otherResource: 'The sign-in details this server published are for a different address than the one saved here, so the sign-in was not started. Check the server\'s address.',
  noService: 'This server does not name a sign-in service the app can use, so the sign-in was not started.',
  serviceUnreadable: 'The sign-in service this server names could not be read, so the sign-in was not started. Try again later.',
  serviceMismatch: 'The sign-in service answered under a different name than the one this server gave, so the sign-in was not started.',
} as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An address the app may contact or send the browser to: https, or http on this computer in a test build. No user name in it, no fragment. */
export function discoveryUrlAllowed(url: string, allowLoopback: boolean): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') return false;
  if (parsed.protocol === 'https:') return true;
  return allowLoopback && parsed.protocol === 'http:' && isLoopbackUrl(url);
}

/**
 * The same, for an address a stranger's document named. One on the server's own origin is the owner's
 * choice already. Any other must not be written as an address on the owner's network; what a name
 * resolves to is checked by the fetch that contacts it.
 */
export function namedUrlAllowed(url: string, serverUrl: string, allowLoopback: boolean): boolean {
  if (!discoveryUrlAllowed(url, allowLoopback)) return false;
  const parsed = new URL(url);
  let own: string;
  try {
    own = new URL(serverUrl).origin;
  } catch {
    return false;
  }
  if (parsed.origin === own) return true;
  return literalHostBlocked(bareHost(parsed), allowLoopback) !== true;
}

/** Which fetch contacts an address: the plain one for the server's own origin, the guarded one for everything a document named elsewhere. */
export function fetchFor(url: string, serverUrl: string, deps: Pick<DiscoveryDeps, 'fetch' | 'strangerFetch'>): typeof fetch {
  try {
    if (new URL(url).origin === new URL(serverUrl).origin) return deps.fetch;
  } catch {
    /* an address that cannot be read is refused before it gets here */
  }
  return deps.strangerFetch ?? deps.fetch;
}

function strings(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string' && entry !== '' && entry.length <= 512).slice(0, max);
}

/** The parameters of a `Bearer` challenge. Only quoted or token values; anything else is ignored. */
export function bearerChallengeParams(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (header === null || header.length > 4096) return out;
  const at = header.search(/\bbearer\b/i);
  if (at < 0) return out;
  const rest = header.slice(at + 6);
  const pattern = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]+))/g;
  for (const match of rest.matchAll(pattern)) {
    const name = (match[1] ?? '').toLowerCase();
    if (name !== '' && !(name in out)) out[name] = (match[2] ?? match[3] ?? '').replace(/\\(.)/g, '$1');
  }
  return out;
}

type Fetched = { kind: 'json'; value: Record<string, unknown> } | { kind: 'redirect' } | { kind: 'missing' } | { kind: 'failed' };

/**
 * Whether `resource` (what the server's metadata says the tokens are for) is
 * the saved server itself: the same origin, and the saved address at or
 * under its path. A document that names another resource is the sign of a
 * server passing off somebody else's sign-in as its own.
 */
export function resourceCovers(resource: string, serverUrl: string): boolean {
  let named: URL;
  let saved: URL;
  try {
    named = new URL(resource);
    saved = new URL(serverUrl);
  } catch {
    return false;
  }
  if (named.origin !== saved.origin || named.search !== '' || named.hash !== '') return false;
  const base = named.pathname.replace(/\/+$/, '');
  return base === '' || saved.pathname === base || saved.pathname.startsWith(`${base}/`);
}

/** `serverUrl` is the add-on server's own address. Never rejects. */
export async function discoverAuthServer(serverUrl: string, deps: DiscoveryDeps, signal?: AbortSignal): Promise<DiscoveryResult> {
  const fail = (message: string): DiscoveryResult => ({ ok: false, message });
  if (!discoveryUrlAllowed(serverUrl, deps.allowLoopback)) return fail(DISCOVERY_COPY.address);
  const server = new URL(serverUrl);
  // One time limit for the whole look-up, so a chain of slow answers cannot add up.
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? DISCOVERY_TIMEOUT_MS);
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);

  // Read through a function each time: the signal can change between two awaits.
  const stopped = (): boolean => signal?.aborted === true;

  const getJson = async (url: string): Promise<Fetched> => {
    if (!namedUrlAllowed(url, serverUrl, deps.allowLoopback)) return { kind: 'failed' };
    try {
      // 'manual': an answer that says "go elsewhere" is reported, never followed. No credential is ever sent from here.
      const res = await fetchFor(url, serverUrl, deps)(url, { method: 'GET', headers: { accept: 'application/json' }, redirect: 'manual', signal: combined });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        return { kind: 'redirect' };
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        return res.status === 404 || res.status === 410 ? { kind: 'missing' } : { kind: 'failed' };
      }
      const reader = res.body?.getReader();
      if (reader === undefined) return { kind: 'failed' };
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > DISCOVERY_MAX_BYTES) {
          await reader.cancel().catch(() => undefined);
          return { kind: 'failed' };
        }
        chunks.push(value);
      }
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return isObject(parsed) ? { kind: 'json', value: parsed } : { kind: 'failed' };
    } catch {
      return { kind: 'failed' };
    }
  };

  // 1. What the server itself answers to a request without a sign-in: a 401 may name its metadata and what to ask for.
  let challenge: Record<string, string> = {};
  try {
    const probe = await deps.fetch(server.toString(), { method: 'GET', headers: { accept: 'application/json, text/event-stream' }, redirect: 'manual', signal: combined });
    await probe.body?.cancel().catch(() => undefined);
    if (probe.status === 401) challenge = bearerChallengeParams(probe.headers.get('www-authenticate'));
  } catch {
    if (stopped()) return fail('The sign-in was cancelled.');
    return fail(DISCOVERY_COPY.unreachable);
  }

  // 2. The server's own metadata: where the challenge points (inside the server's origin only), else the well-known places.
  const candidates: string[] = [];
  const pointed = challenge['resource_metadata'];
  if (pointed !== undefined) {
    try {
      const at = new URL(pointed, server);
      if (at.origin === server.origin) candidates.push(at.toString());
    } catch {
      /* not an address: the well-known places are tried */
    }
  }
  const path = server.pathname.replace(/\/+$/, '');
  if (path !== '') candidates.push(`${server.origin}/.well-known/oauth-protected-resource${path}`);
  candidates.push(`${server.origin}/.well-known/oauth-protected-resource`);

  let resourceDoc: Record<string, unknown> | null = null;
  let sawRedirect = false;
  let sawFailure = false;
  for (const url of [...new Set(candidates)]) {
    const got = await getJson(url);
    if (got.kind === 'json') {
      resourceDoc = got.value;
      break;
    }
    if (got.kind === 'redirect') sawRedirect = true;
    if (got.kind === 'failed') sawFailure = true;
  }
  if (stopped()) return fail('The sign-in was cancelled.');
  if (resourceDoc === null) return fail(sawRedirect ? DISCOVERY_COPY.redirected : sawFailure ? DISCOVERY_COPY.unreachable : DISCOVERY_COPY.noMetadata);

  const resource = typeof resourceDoc['resource'] === 'string' ? resourceDoc['resource'] : '';
  if (resource === '' || resource.length > 2048 || !resourceCovers(resource, serverUrl)) return fail(DISCOVERY_COPY.otherResource);
  const issuer = strings(resourceDoc['authorization_servers'], 8).find((entry) => namedUrlAllowed(entry, serverUrl, deps.allowLoopback) && new URL(entry).search === '');
  if (issuer === undefined) return fail(DISCOVERY_COPY.noService);

  // 3. The sign-in service's metadata (RFC 8414), with the OpenID places as a fallback.
  const at = new URL(issuer);
  const issuerPath = at.pathname.replace(/\/+$/, '');
  const places = [`${at.origin}/.well-known/oauth-authorization-server${issuerPath}`, `${at.origin}/.well-known/openid-configuration${issuerPath}`];
  if (issuerPath !== '') places.push(`${at.origin}${issuerPath}/.well-known/openid-configuration`);
  let serviceDoc: Record<string, unknown> | null = null;
  sawRedirect = false;
  for (const url of places) {
    const got = await getJson(url);
    if (got.kind === 'json') {
      serviceDoc = got.value;
      break;
    }
    if (got.kind === 'redirect') sawRedirect = true;
  }
  if (stopped()) return fail('The sign-in was cancelled.');
  if (serviceDoc === null) return fail(sawRedirect ? DISCOVERY_COPY.redirected : DISCOVERY_COPY.serviceUnreadable);
  // The document must be the one for the service that was asked for (RFC 8414 section 3.3), character for character.
  if (serviceDoc['issuer'] !== issuer) return fail(DISCOVERY_COPY.serviceMismatch);

  const authorizationEndpoint = serviceDoc['authorization_endpoint'];
  const tokenEndpoint = serviceDoc['token_endpoint'];
  if (typeof authorizationEndpoint !== 'string' || typeof tokenEndpoint !== 'string') return fail(DISCOVERY_COPY.serviceUnreadable);
  if (!namedUrlAllowed(authorizationEndpoint, serverUrl, deps.allowLoopback) || !namedUrlAllowed(tokenEndpoint, serverUrl, deps.allowLoopback)) return fail(DISCOVERY_COPY.serviceUnreadable);
  const revocation = serviceDoc['revocation_endpoint'];

  const asked = (challenge['scope'] ?? '').split(/\s+/).filter((scope) => scope !== '' && scope.length <= 200);
  const scopes = asked.length > 0 ? asked.slice(0, 50) : strings(resourceDoc['scopes_supported'], 50).filter((scope) => !/\s/.test(scope) && scope.length <= 200);

  return {
    ok: true,
    resource,
    metadata: {
      issuer,
      authorizationEndpoint,
      tokenEndpoint,
      ...(typeof revocation === 'string' && namedUrlAllowed(revocation, serverUrl, deps.allowLoopback) ? { revocationEndpoint: revocation } : {}),
      issParameterSupported: serviceDoc['authorization_response_iss_parameter_supported'] === true,
      clientIdMetadataDocumentSupported: serviceDoc['client_id_metadata_document_supported'] === true,
      codeChallengeMethods: strings(serviceDoc['code_challenge_methods_supported'], 16),
      scopesSupported: scopes,
    },
  };
}
