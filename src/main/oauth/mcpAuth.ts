import { z } from 'zod';
import type { AuditInput } from '../../shared/audit';
import type { OkMessage } from '../../shared/ipc';
import type { McpAuthStatus, McpServerConfig } from '../../shared/mcp';
import type { OAuthFlowConfig, OAuthTokenSet } from '../../shared/oauth';
import type { Settings } from '../../shared/settings';
import { mcpOAuthBinding } from '../secretBinding';
import type { Vault } from '../vault';
import { discoverAuthServer, discoveryUrlAllowed, fetchFor, namedUrlAllowed, resourceCovers } from './discovery';
import type { AuthServerMetadata } from './discovery';
import type { OAuthService } from './oauthService';

/**
 * Signing in to an add-on server reached over the network (SEC13). The
 * owner signs in, in the system browser, at the sign-in service the server
 * itself names. The client is public (PKCE); its id is an id the owner
 * registered beforehand, or the address of the app's own Client ID Metadata
 * Document where the service accepts those. The app never registers itself
 * dynamically (X-47): a service that offers nothing else gets one plain
 * sentence and no request. The answer must come from the service that was
 * asked (`iss`, RFC 9207), and tokens are asked for, and good for, that one
 * server (`resource`, RFC 8707).
 *
 * Tokens stay in the vault of the main process (`mcpoauth:<serverId>`,
 * bound to the server's origin and the service they came from) together
 * with where they are renewed, so nothing the page can write decides where
 * a refresh token is sent. The agent host only ever gets a broker handle.
 *
 * NOT VERIFIED AGAINST A REAL SERVER: tested against the stand-in in
 * test/fixtures/mockMcpAuth.ts only.
 */
export interface McpAuthDeps {
  settings(): Settings;
  /** Main is the only writer of settings; the sign-in service a server was signed in at is recorded through this. */
  updateSettings(change: (current: Settings) => Settings): Promise<Settings>;
  vault: Pick<Vault, 'available' | 'setScopedSecret' | 'getScopedSecret' | 'hasScopedSecret' | 'deleteScopedSecret' | 'noteReleased'>;
  oauth: Pick<OAuthService, 'runFlow' | 'refresh' | 'cancel'>;
  fetch: typeof fetch;
  /** For addresses the server's documents named on another origin than its own; see guardedFetch.ts. Main always passes one. */
  strangerFetch?: typeof fetch;
  /** True in a test build (the sign-in test override): addresses on this computer are acceptable. */
  allowLoopback: boolean;
  audit: { append(entry: AuditInput): Promise<unknown> };
  now(): Date;
  log(message: string, err?: unknown): void;
}

export interface McpAuth {
  /** Opens the system browser. Resolves when the sign-in ends, however it ends. Never rejects. */
  signIn(serverId: string): Promise<OkMessage>;
  signOut(serverId: string): Promise<void>;
  /** Ends a sign-in that is waiting for the browser. */
  cancel(): void;
  status(serverId: string): Promise<McpAuthStatus>;
  /**
   * A current access token for the server, renewed when it is about to run out; null when the owner is not
   * signed in, the server's address or sign-in service changed since, or renewal was refused. For the
   * supervisor only, which wraps it in a broker handle: it never leaves the main process as itself.
   */
  accessToken(serverId: string): Promise<string | null>;
}

/** A token with less than this left is renewed before it is handed on. */
export const MCP_TOKEN_MIN_LIFE_MS = 120_000;
const REQUEST_TIMEOUT_MS = 10_000;

export const MCP_AUTH_COPY = {
  notOAuth: 'This server is not set up to sign in. Choose "Sign in in the browser" for it and save first.',
  address: 'This server\'s address cannot be used for a sign-in. It has to start with https://.',
  vault: 'Secure storage is not available on this computer, so the sign-in could not be saved. Nothing was stored.',
  noPkce: 'The sign-in service of this server does not offer the protection this app requires for a sign-in (PKCE with S256), so the sign-in was not started.',
  // One sentence for a service that would only take an app that registers itself (X-47).
  noClientId:
    'This server only accepts apps that register themselves with it automatically, which this app never does. Ask whoever runs the server for a client id and enter it here, or use a key if the server offers one.',
  busy: 'Another sign-in is still waiting in the browser. Finish or cancel that one first.',
  cancelled: 'The sign-in was cancelled. Nothing was saved.',
  denied: 'Access was not allowed on the sign-in page, so nothing was saved.',
  timeout: 'Nobody finished the sign-in within five minutes. Nothing was saved.',
  state: 'The answer that came back did not belong to this sign-in, so it was thrown away. Close the browser tab and start again.',
  issuer: 'The answer came from a different sign-in service than the one this server names, so it was thrown away. Nothing was saved.',
  exchange: 'The sign-in could not be completed with the server\'s sign-in service. Nothing was saved.',
  notAccepted: 'The sign-in finished, but the server did not accept it: the sign-in service gave access that is not meant for this server. Nothing was saved.',
  notChecked: 'The sign-in finished, but the server could not be reached to confirm it. Nothing was saved. Try again.',
  notSaved: 'The sign-in worked, but it could not be saved on this computer. Nothing was stored.',
  lapsed: 'The sign-in for this server has ended. Sign in again.',
  moved: 'This server now names a different sign-in service than the one you signed in at, so the saved sign-in is not used. Sign in again if you trust the change.',
  changed: 'This server\'s address changed since you signed in, so the saved sign-in is not used. Sign in again.',
} as const;

const FLOW_COPY: Readonly<Record<string, string>> = {
  busy: MCP_AUTH_COPY.busy,
  cancelled: MCP_AUTH_COPY.cancelled,
  denied: MCP_AUTH_COPY.denied,
  timeout: MCP_AUTH_COPY.timeout,
  'state-mismatch': MCP_AUTH_COPY.state,
  'issuer-mismatch': MCP_AUTH_COPY.issuer,
};

/** What the vault holds for one server: the tokens, and everything needed to renew them without asking settings or the server. */
const StoredMcpTokens = z.object({
  accessToken: z.string().min(1).max(16_384),
  refreshToken: z.string().min(1).max(16_384).optional(),
  expiresAt: z.string().max(64),
  scopes: z.array(z.string().max(300)).max(50),
  issuer: z.string().min(1).max(2048),
  resource: z.string().min(1).max(2048),
  /** The server's address when the owner signed in. A different one now means a different server. */
  serverUrl: z.string().min(1).max(2048),
  clientId: z.string().min(1).max(2048),
  tokenEndpoint: z.string().min(1).max(2048),
  revocationEndpoint: z.string().min(1).max(2048).optional(),
});
type StoredMcpTokens = z.infer<typeof StoredMcpTokens>;

type OAuthServer = McpServerConfig & { transport: Extract<McpServerConfig['transport'], { kind: 'http' }> };

export function createMcpAuth(deps: McpAuthDeps): McpAuth {
  /** Why the last attempt for a server ended without a sign-in, for the page. Memory only. */
  const lastMessage = new Map<string, string>();
  /** One renewal per server at a time: two callers at the same moment share one request and one saved result. */
  const renewing = new Map<string, Promise<string | null>>();

  const record = (entry: Omit<AuditInput, 'kind'>): Promise<void> =>
    deps.audit
      .append({ kind: 'mcp', ...entry })
      .then(() => undefined)
      .catch(() => undefined);

  const find = (serverId: string): OAuthServer | null => {
    const server = deps.settings().mcp.servers.find((entry) => entry.id === serverId);
    if (server === undefined || server.transport.kind !== 'http' || server.transport.auth !== 'oauth') return null;
    return server as OAuthServer;
  };

  /** What is saved and may be used for the server as it is set up now, with the reason when it may not. */
  const read = async (server: OAuthServer): Promise<{ stored: StoredMcpTokens | null; why?: string }> => {
    const issuer = server.transport.oauthIssuer;
    if (issuer === undefined) return { stored: null };
    const binding = mcpOAuthBinding(deps.settings(), server.id, issuer);
    if (binding === null) return { stored: null };
    let raw: string | null;
    try {
      raw = await deps.vault.getScopedSecret('mcpoauth', server.id, binding);
    } catch {
      return { stored: null };
    }
    if (raw === null) return { stored: null };
    let parsed: StoredMcpTokens;
    try {
      parsed = StoredMcpTokens.parse(JSON.parse(raw));
    } catch {
      return { stored: null };
    }
    // The binding already ties the entry to the origin and the service. These two are checked again from the entry
    // itself, so a path moved inside the same origin, or a rewritten settings file, releases nothing either.
    if (parsed.issuer !== issuer) return { stored: null, why: MCP_AUTH_COPY.moved };
    if (parsed.serverUrl !== server.transport.url || !resourceCovers(parsed.resource, server.transport.url)) return { stored: null, why: MCP_AUTH_COPY.changed };
    deps.vault.noteReleased(parsed.accessToken);
    if (parsed.refreshToken !== undefined) deps.vault.noteReleased(parsed.refreshToken);
    return { stored: parsed };
  };

  const save = (serverId: string, tokens: StoredMcpTokens, binding: string): Promise<void> => deps.vault.setScopedSecret('mcpoauth', serverId, JSON.stringify(tokens), binding);

  /** A form POST that carries a token: never redirected, never left hanging. Null when no answer came. */
  const post = async (url: string, serverUrl: string, form: Record<string, string>): Promise<number | null> => {
    if (!namedUrlAllowed(url, serverUrl, deps.allowLoopback)) return null;
    try {
      const res = await fetchFor(url, serverUrl, deps)(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(form).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => undefined);
      return res.status;
    } catch {
      return null;
    }
  };

  /** Withdraws tokens that will not be kept, where the service has an address for that. Best effort. */
  const withdraw = async (endpoint: string | undefined, serverUrl: string, clientId: string, tokens: Pick<OAuthTokenSet, 'accessToken' | 'refreshToken'>): Promise<void> => {
    if (endpoint === undefined) return;
    await post(endpoint, serverUrl, { token: tokens.refreshToken ?? tokens.accessToken, client_id: clientId });
  };

  /**
   * Whether the server itself takes the token: one request to the saved address, to its own origin only. A
   * sign-in service can hand out access meant for another server; the only one who can tell is the server.
   */
  const acceptedByServer = async (serverUrl: string, accessToken: string): Promise<'yes' | 'no' | 'unknown'> => {
    try {
      const res = await deps.fetch(serverUrl, {
        method: 'GET',
        headers: { accept: 'application/json, text/event-stream', authorization: `Bearer ${accessToken}` },
        // A redirect is not followed: the token goes to the saved address and nowhere else.
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 401 || res.status === 403) return 'no';
      if (res.status >= 300 && res.status < 400) return 'unknown';
      return 'yes';
    } catch {
      return 'unknown';
    }
  };

  /** Whether an address is on another origin than the server the owner entered, and so goes through the guarded fetch. */
  const elsewhere = (url: string, serverUrl: string): boolean => {
    try {
      return new URL(url).origin !== new URL(serverUrl).origin;
    } catch {
      return true;
    }
  };

  const flowConfig = (metadata: AuthServerMetadata, clientId: string, resource: string, serverUrl: string): OAuthFlowConfig => ({
    authUrl: metadata.authorizationEndpoint,
    tokenUrl: metadata.tokenEndpoint,
    clientId,
    scopes: metadata.scopesSupported,
    // A public client: there is no secret, and none is ever sent.
    clientAuth: 'none',
    // The tokens are asked for this one server, at both steps (RFC 8707).
    extraParams: { resource },
    extraTokenParams: { resource },
    expectedIssuer: metadata.issuer,
    ...(metadata.issParameterSupported ? { requireIssParam: true } : {}),
    ...(elsewhere(metadata.tokenEndpoint, serverUrl) ? { strangerTokenUrl: true } : {}),
  });

  const signIn = async (serverId: string): Promise<OkMessage> => {
    const fail = async (message: string, detail: string): Promise<OkMessage> => {
      lastMessage.set(serverId, message);
      await record({ action: 'sign-in', status: 'failed', resource: `mcp:${serverId.slice(0, 64)}`, detail });
      return { ok: false, message };
    };
    const server = find(serverId);
    if (server === null) return fail(MCP_AUTH_COPY.notOAuth, 'not-oauth');
    const serverUrl = server.transport.url;
    if (!discoveryUrlAllowed(serverUrl, deps.allowLoopback)) return fail(MCP_AUTH_COPY.address, 'address');
    let available: boolean;
    try {
      available = await deps.vault.available();
    } catch {
      available = false;
    }
    if (!available) return fail(MCP_AUTH_COPY.vault, 'vault-unavailable');

    const found = await discoverAuthServer(serverUrl, { fetch: deps.fetch, ...(deps.strangerFetch !== undefined ? { strangerFetch: deps.strangerFetch } : {}), allowLoopback: deps.allowLoopback });
    if (!found.ok) return fail(found.message, 'discovery');
    const { metadata, resource } = found;
    // Without S256 the code could be used by whoever intercepts it. A service that does not list it is refused,
    // also when it lists nothing at all.
    if (!metadata.codeChallengeMethods.includes('S256')) return fail(MCP_AUTH_COPY.noPkce, 'no-s256');

    const settings = deps.settings();
    const metadataUrl = settings.mcp.clientMetadataUrl;
    const clientId = server.transport.oauthClientId ?? (metadata.clientIdMetadataDocumentSupported && metadataUrl !== undefined ? metadataUrl : undefined);
    // No id of its own and no metadata document the service would take: the only way left would be to register
    // on the spot, which is never done. Nothing is sent to any registration address.
    if (clientId === undefined) return fail(MCP_AUTH_COPY.noClientId, 'no-client-id');

    const binding = mcpOAuthBinding(settings, serverId, metadata.issuer);
    if (binding === null) return fail(MCP_AUTH_COPY.notOAuth, 'no-binding');

    const config = flowConfig(metadata, clientId, resource, serverUrl);
    let tokens: OAuthTokenSet | { error: string };
    try {
      tokens = await deps.oauth.runFlow(config);
    } catch (err) {
      deps.log('add-on sign-in: the flow failed', err);
      tokens = { error: 'exchange-failed' };
    }
    if ('error' in tokens) return fail(FLOW_COPY[tokens.error] ?? MCP_AUTH_COPY.exchange, tokens.error.slice(0, 40));

    const accepted = await acceptedByServer(serverUrl, tokens.accessToken);
    if (accepted !== 'yes') {
      await withdraw(metadata.revocationEndpoint, serverUrl, clientId, tokens);
      return fail(accepted === 'no' ? MCP_AUTH_COPY.notAccepted : MCP_AUTH_COPY.notChecked, accepted === 'no' ? 'not-accepted-by-server' : 'server-not-reached');
    }
    // The server must still be the one the sign-in was started for: settings may have changed while the browser was open.
    const now = find(serverId);
    if (now === null || now.transport.url !== serverUrl) {
      await withdraw(metadata.revocationEndpoint, serverUrl, clientId, tokens);
      return fail(MCP_AUTH_COPY.changed, 'changed-meanwhile');
    }

    const stored: StoredMcpTokens = {
      accessToken: tokens.accessToken,
      ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}),
      expiresAt: tokens.expiresAt,
      scopes: tokens.scopes,
      issuer: metadata.issuer,
      resource,
      serverUrl,
      clientId,
      tokenEndpoint: metadata.tokenEndpoint,
      ...(metadata.revocationEndpoint !== undefined ? { revocationEndpoint: metadata.revocationEndpoint } : {}),
    };
    try {
      await save(serverId, stored, binding);
      // Recorded last: the entry in the vault is only ever read for the service named here.
      await deps.updateSettings((current) => ({
        ...current,
        mcp: {
          ...current.mcp,
          servers: current.mcp.servers.map((entry) =>
            entry.id === serverId && entry.transport.kind === 'http' && entry.transport.auth === 'oauth' ? { ...entry, transport: { ...entry.transport, oauthIssuer: metadata.issuer } } : entry,
          ),
        },
      }));
    } catch (err) {
      deps.log('add-on sign-in: could not be saved', err);
      await deps.vault.deleteScopedSecret('mcpoauth', serverId).catch(() => undefined);
      await withdraw(metadata.revocationEndpoint, serverUrl, clientId, tokens);
      return fail(MCP_AUTH_COPY.notSaved, 'not-saved');
    }
    lastMessage.delete(serverId);
    await record({ action: 'sign-in', status: 'signed-in', resource: `mcp:${serverId}`, detail: `issuer=${metadata.issuer.slice(0, 200)}` });
    return { ok: true };
  };

  const renew = async (server: OAuthServer, stored: StoredMcpTokens): Promise<string | null> => {
    const forget = async (message: string, detail: string): Promise<null> => {
      lastMessage.set(server.id, message);
      await deps.vault.deleteScopedSecret('mcpoauth', server.id).catch(() => undefined);
      await record({ action: 'renew', status: 'ended', resource: `mcp:${server.id}`, detail });
      return null;
    };
    if (stored.refreshToken === undefined) return forget(MCP_AUTH_COPY.lapsed, 'no-refresh-token');
    // Before the refresh token is sent anywhere: does the server still name the service it came from? When the
    // look-up itself fails the saved service is used, since the saved token address belongs to it either way.
    const found = await discoverAuthServer(server.transport.url, { fetch: deps.fetch, ...(deps.strangerFetch !== undefined ? { strangerFetch: deps.strangerFetch } : {}), allowLoopback: deps.allowLoopback });
    if (found.ok && found.metadata.issuer !== stored.issuer) {
      lastMessage.set(server.id, MCP_AUTH_COPY.moved);
      await record({ action: 'renew', status: 'refused', resource: `mcp:${server.id}`, detail: 'server-names-another-issuer' });
      return null;
    }
    if (!namedUrlAllowed(stored.tokenEndpoint, server.transport.url, deps.allowLoopback)) return null;
    const fresh = await deps.oauth.refresh(
      { authUrl: stored.tokenEndpoint, tokenUrl: stored.tokenEndpoint, clientId: stored.clientId, scopes: stored.scopes, clientAuth: 'none', extraTokenParams: { resource: stored.resource }, ...(elsewhere(stored.tokenEndpoint, server.transport.url) ? { strangerTokenUrl: true } : {}) },
      stored.refreshToken,
    );
    if ('error' in fresh) {
      // Only this answer means the sign-in itself is over. Anything else may pass, and the sign-in is kept.
      if (fresh.error === 'invalid_grant') return forget(MCP_AUTH_COPY.lapsed, 'invalid_grant');
      return null;
    }
    const still = find(server.id);
    const binding = still?.transport.oauthIssuer === stored.issuer && still.transport.url === stored.serverUrl ? mcpOAuthBinding(deps.settings(), server.id, stored.issuer) : null;
    if (binding === null) return null;
    const next: StoredMcpTokens = { ...stored, accessToken: fresh.accessToken, refreshToken: fresh.refreshToken ?? stored.refreshToken, expiresAt: fresh.expiresAt, ...(fresh.scopes.length > 0 ? { scopes: fresh.scopes } : {}) };
    // A rotated refresh token that is not saved would end the sign-in at the next renewal; the token is still good now.
    await save(server.id, next, binding).catch((err: unknown) => deps.log('add-on sign-in: a renewed sign-in could not be saved', err));
    return fresh.accessToken;
  };

  return {
    async signIn(serverId) {
      try {
        return await signIn(serverId);
      } catch (err) {
        deps.log('add-on sign-in failed', err);
        return { ok: false, message: MCP_AUTH_COPY.exchange };
      }
    },

    async signOut(serverId) {
      const server = find(serverId);
      if (server !== null) {
        const { stored } = await read(server).catch(() => ({ stored: null }));
        if (stored !== null) await withdraw(stored.revocationEndpoint, stored.serverUrl, stored.clientId, stored);
      }
      await deps.vault.deleteScopedSecret('mcpoauth', serverId).catch(() => undefined);
      lastMessage.delete(serverId);
      if (server?.transport.oauthIssuer !== undefined) {
        await deps
          .updateSettings((current) => ({
            ...current,
            mcp: {
              ...current.mcp,
              servers: current.mcp.servers.map((entry) => {
                if (entry.id !== serverId || entry.transport.kind !== 'http') return entry;
                const { oauthIssuer: _gone, ...transport } = entry.transport;
                return { ...entry, transport };
              }),
            },
          }))
          .catch((err: unknown) => deps.log('add-on sign-out: settings could not be updated', err));
      }
      await record({ action: 'sign-out', status: 'signed-out', resource: `mcp:${serverId.slice(0, 64)}` });
    },

    cancel() {
      deps.oauth.cancel();
    },

    async status(serverId) {
      const server = find(serverId);
      if (server === null) return { id: serverId, needed: false, signedIn: false };
      const { stored, why } = await read(server);
      const message = stored !== null ? undefined : (why ?? lastMessage.get(serverId));
      if (stored === null) return { id: serverId, needed: true, signedIn: false, ...(message !== undefined ? { message } : {}) };
      return { id: serverId, needed: true, signedIn: true, issuer: stored.issuer, expiresAt: stored.expiresAt };
    },

    async accessToken(serverId) {
      try {
        const server = find(serverId);
        if (server === null) return null;
        const { stored } = await read(server);
        if (stored === null) return null;
        if (Date.parse(stored.expiresAt) - deps.now().getTime() > MCP_TOKEN_MIN_LIFE_MS) return stored.accessToken;
        const running = renewing.get(serverId);
        if (running !== undefined) return await running;
        const run = renew(server, stored)
          .catch((err: unknown) => {
            deps.log('add-on sign-in: renewal failed', err);
            return null;
          })
          .finally(() => renewing.delete(serverId));
        renewing.set(serverId, run);
        return await run;
      } catch (err) {
        deps.log('add-on sign-in: no token could be read', err);
        return null;
      }
    },
  };
}
