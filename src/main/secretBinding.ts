import { DISCORD_ORIGIN } from '../shared/discord';
import { SLACK_ORIGIN, TELEGRAM_ORIGIN } from '../shared/gateway';
import type { IntegrationId, ServiceSecretKind } from '../shared/ipc';
import { searchOrigin } from '../shared/search';
import type { ConnectorConfig } from '../shared/connectors';
import { dbTarget } from '../shared/connectorTools';
import type { MailboxConfig } from '../shared/mail';
import { imapEndpoints } from '../shared/mailAccess';
import type { OAuthProviderId } from '../shared/oauth';
import { authHeaderOf, signInEntryValid } from '../shared/settings';
import type { ProviderConfig, Settings } from '../shared/settings';
import { QUICKBOOKS_SIGN_IN } from '../shared/quickbooks';
import { signInConfigured } from '../shared/signin';
import type { SignInRouteId } from '../shared/signin';

/**
 * Where a provider's secret may be sent: the wire protocol, the header it
 * travels in and the origin of the endpoint. A secret is stored together with
 * this string and released only while the provider still matches it, so
 * pointing an existing provider id at another host (settings are writable by
 * the page) yields "no key" instead of the key.
 */
export function secretBinding(provider: Pick<ProviderConfig, 'adapter' | 'auth' | 'baseUrl'> & Partial<Pick<ProviderConfig, 'authHeader'>>): string | null {
  let origin: string;
  try {
    origin = new URL(provider.baseUrl).origin;
  } catch {
    return null;
  }
  // Non-hierarchical schemes have the origin "null"; nothing should be sent there.
  if (origin === 'null') return null;
  if (provider.auth === 'custom-header') {
    // A key sent in a header the owner named is bound to that name too: a provider edited to send it in another
    // header, or in none that can be used, gets "no key" instead of the key.
    const header = authHeaderOf(provider);
    return header === null ? null : `${provider.adapter}|${provider.auth}:${header.toLowerCase()}|${origin}`;
  }
  return `${provider.adapter}|${provider.auth}|${origin}`;
}

/** Binding for a secret saved under a key no provider uses. Never equal to a real binding. */
export const NO_DESTINATION = '';

/** The provider a vault key belongs to: the one with that id, else the one listing it as an extra key. */
export function providerForKey(settings: Settings, key: string): ProviderConfig | undefined {
  return (
    settings.providers.find((p) => p.id === key) ?? settings.providers.find((p) => p.extraKeyIds.includes(key))
  );
}

/**
 * The binding of the provider that `key` belongs to (its own key, or one of
 * its extra keys for rotation), or null when there is none to send a secret
 * to. A provider's own id always wins, so listing another provider's id as an
 * extra key cannot redirect that provider's secret.
 */
export function bindingForKey(settings: Settings, key: string): string | null {
  if (isIntegrationKey(key)) return null;
  const provider = providerForKey(settings, key);
  return provider === undefined ? null : secretBinding(provider);
}

/** Whether `keyId` is one of this provider's credentials. */
export function isProviderKey(provider: Pick<ProviderConfig, 'id' | 'extraKeyIds'>, keyId: string): boolean {
  return keyId === provider.id || provider.extraKeyIds.includes(keyId);
}

/**
 * Integration secrets (the Discord bot token) live in the same vault file but
 * in their own namespace. The prefix contains a colon, which the provider id
 * alphabet does not allow, so no provider id and no key the page can name
 * ever collides with one.
 */
export const INTEGRATION_KEY_PREFIX = 'integration:';

/** The fixed origin each integration's secret may be sent to. */
export const INTEGRATION_ORIGINS: Readonly<Record<IntegrationId, string>> = {
  discord: DISCORD_ORIGIN,
  telegram: TELEGRAM_ORIGIN,
  // Slack's two tokens go to the same service: the bot token to its Web API, the app token to open the socket.
  'slack-bot': SLACK_ORIGIN,
  'slack-app': SLACK_ORIGIN,
};

export function isIntegrationKey(key: string): boolean {
  return key.startsWith(INTEGRATION_KEY_PREFIX);
}

export function integrationSecretKey(id: IntegrationId): string {
  return `${INTEGRATION_KEY_PREFIX}${id}`;
}

/**
 * Unlike a provider binding this does not depend on settings: the destination
 * is a constant, so nothing the page writes can change where the token goes.
 * The leading "integration|" keeps it from ever equalling a provider binding,
 * which starts with an adapter name.
 */
export function integrationBinding(id: IntegrationId): string {
  return `integration|${id}|${INTEGRATION_ORIGINS[id]}`;
}

/**
 * Where a mailbox's credential may be used: this mailbox, this provider,
 * this account. For a password mailbox that includes both servers and any
 * certificate the owner accepted, so pointing a saved mailbox at another
 * server (settings are writable by the page) yields no password. The leading
 * "mailbox|" keeps it from ever equalling any other kind of binding.
 */
export function mailboxBinding(mailbox: Pick<MailboxConfig, 'id' | 'provider' | 'address' | 'imap'>): string | null {
  const account = mailbox.address.trim().toLowerCase();
  if (mailbox.provider !== 'imap') return `mailbox|${mailbox.id}|${mailbox.provider}|${account}`;
  if (mailbox.imap === undefined) return null;
  const { incoming, outgoing, username } = imapEndpoints(mailbox.imap);
  const server = (e: typeof incoming): string => `${e.security}://${e.host}:${e.port}${e.pinnedCertSha256 !== undefined ? `#${e.pinnedCertSha256}` : ''}`;
  return `mailbox|${mailbox.id}|imap|${account}|${username}|${server(incoming)}|${server(outgoing)}`;
}

/**
 * Where the sign-in for a password mailbox's calendar and contacts may be
 * used: this mailbox, these two addresses, this user name. Where it is the
 * mailbox's own password that goes there, the mail account and its servers
 * are part of it too: the owner agreed to send THAT password there, not
 * whichever one the mailbox has after it was pointed at another provider.
 * Settings are writable by the page, so an address changed there yields no
 * password. Null while nothing is set up.
 */
export function davBinding(mailbox: Pick<MailboxConfig, 'id' | 'provider' | 'address' | 'imap' | 'dav'>): string | null {
  const dav = mailbox.dav;
  if (mailbox.provider !== 'imap' || dav === undefined) return null;
  const calendar = originOf(dav.calendarUrl);
  const contacts = originOf(dav.contactsUrl);
  if (calendar === null && contacts === null) return null;
  const mail = mailboxBinding(mailbox);
  if (!dav.ownPassword && mail === null) return null;
  return `maildav|${mailbox.id}|${calendar ?? '-'}|${contacts ?? '-'}|${dav.username ?? mailbox.imap?.username ?? ''}|${dav.ownPassword ? 'own' : mail}`;
}

/**
 * Where a connector's credential may be used, for one bot: the API's origin,
 * its other allowed hosts and how it signs in, or the database it connects
 * to (with the one certificate the owner chose to trust for it, if any),
 * plus the tunnel it goes through and that tunnel's pinned host key.
 * Changing any of them in settings means the saved credential is no longer
 * released and the owner enters it again.
 */
export function connectorBinding(connector: ConnectorConfig, botId: string): string | null {
  // Shared folders have no credential, so there is nowhere one could be released to.
  if (connector.kind === 'files') return null;
  // One sign-in for the connection, not one per bot. Reading and changing are two different permissions at Google, so
  // switching changes on or off asks for a new sign-in: a saved one is never widened, and never kept wider than needed.
  if (connector.kind === 'google-sheets') return `connector|${connector.id}|google-sheets|${connector.allowChanges ? 'change' : 'read'}`;
  // One sign-in for the connection here too. It was made with one app registration, for the test company or for real
  // books: with either of them changed it is another connection, and the owner signs in again.
  if (connector.kind === 'quickbooks') return `connector|${connector.id}|quickbooks|${connector.books}|${connector.clientId ?? ''}`;
  const tunnel =
    connector.tunnel === undefined
      ? 'direct'
      : `ssh:${connector.tunnel.auth}:${connector.tunnel.username}@${connector.tunnel.host.toLowerCase()}:${connector.tunnel.port}#${connector.tunnel.hostKeyFingerprint}`;
  // A trusted certificate is part of where the password may go: changing it (or adding one) asks for the password again.
  if (connector.kind === 'database') {
    return `connector|${connector.id}|${botId}|${dbTarget(connector)}${connector.tlsPinnedCertSha256 !== undefined ? `#${connector.tlsPinnedCertSha256}` : ''}|${tunnel}`;
  }
  let origin: string;
  try {
    origin = new URL(connector.baseUrl).origin;
  } catch {
    return null;
  }
  if (origin === 'null') return null;
  const auth = connector.auth;
  const how =
    auth.type === 'api-key'
      ? `api-key:${auth.in}:${auth.name}`
      : auth.type === 'oauth2'
        ? `oauth2:${auth.clientId}:${auth.authorizationUrl}:${auth.tokenUrl}`
        : auth.type === 'client-credentials'
          ? `client-credentials:${auth.tokenPath}:${auth.header}`
          : auth.type;
  const hosts = [...connector.allowedHosts].map((host) => host.toLowerCase()).sort().join(',');
  return `connector|${connector.id}|${botId}|${how}|${origin}|${hosts}|${tunnel}`;
}

/** The fixed place each sign-in client secret may be sent: that provider's own token endpoint. */
export function oauthClientBinding(provider: OAuthProviderId): string {
  return `oauthclient|${provider}`;
}

/** The origin a search provider or a networked add-on server is reached at, or null when it has none to send a key to. */
export function serviceOrigin(settings: Settings, kind: ServiceSecretKind, id: string): string | null {
  if (kind === 'search') {
    const provider = settings.search.providers.find((entry) => entry.id === id);
    return provider === undefined ? null : searchOrigin(provider);
  }
  if (kind === 'voice') {
    // Only the two halves of voice, and only while that half has an address of its own.
    const endpoint = id === 'stt' ? settings.voice.stt : id === 'tts' ? settings.voice.tts : undefined;
    if (endpoint?.baseUrl === undefined) return null;
    try {
      const origin = new URL(endpoint.baseUrl).origin;
      return origin === 'null' ? null : origin;
    } catch {
      return null;
    }
  }
  const server = settings.mcp.servers.find((entry) => entry.id === id);
  // A server run on this computer talks over its own process's streams: there is nowhere to send a key.
  // One that signs in has an origin too: the token of that sign-in is sent there, and only there.
  if (server === undefined || server.transport.kind !== 'http' || server.transport.auth === 'none') return null;
  try {
    const origin = new URL(server.transport.url).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

/** Whether an add-on server is reached over the network and set to sign in. */
export function mcpSignsIn(settings: Settings, serverId: string): boolean {
  const server = settings.mcp.servers.find((entry) => entry.id === serverId);
  return server !== undefined && server.transport.kind === 'http' && server.transport.auth === 'oauth';
}

/**
 * The sign-in route a provider is used through, when its entry is still what
 * such an entry must be (see `signInEntryValid`): the route is set up and
 * the provider points at that route's own API address. Null otherwise, and
 * then no token is released for it.
 */
export function providerSignInRoute(settings: Settings, provider: ProviderConfig): SignInRouteId | null {
  if (provider.signIn === undefined) return null;
  return signInConfigured(settings.integrations.signIn[provider.signIn]) && signInEntryValid(provider, settings.integrations.signIn) ? provider.signIn : null;
}

/**
 * Where the key of a search provider or of an add-on server may be sent:
 * the origin it points at now. Repointing it in settings (which the page can
 * write) yields no key. The leading "search|", "mcp|" or "voice|" keeps it from ever
 * equalling any other kind of binding.
 */
export function serviceBinding(settings: Settings, kind: ServiceSecretKind, id: string): string | null {
  // A server the owner signs in to has no key of this kind at all: its tokens are kept under their own name
  // (`mcpOAuthBinding`), so nothing typed into a key box is ever stored or released for it.
  if (kind === 'mcp' && mcpSignsIn(settings, id)) return null;
  const origin = serviceOrigin(settings, kind, id);
  return origin === null ? null : `${kind}|${id}|${origin}`;
}

/** A webhook secret is used in one place only: to check requests for that one routine, inside the main process. */
export function webhookBinding(routineId: string): string {
  return `webhook|${routineId}`;
}

function originOf(url: string | undefined): string | null {
  if (url === undefined) return null;
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

/**
 * Where the tokens of a model sign-in may be used: this route, this client
 * registration, these sign-in addresses (the one for withdrawing a sign-in
 * included) and this API. Changing any of them in
 * settings (which the page can write) means the saved tokens are no longer
 * released and the owner signs in again. Null while the route is not set up.
 */
export function signInBinding(settings: Settings, route: SignInRouteId): string | null {
  const entry = settings.integrations.signIn[route];
  const api = originOf(entry.apiBaseUrl);
  if (!entry.enabled || entry.clientId === undefined || entry.authUrl === undefined || entry.tokenUrl === undefined || api === null) return null;
  // The withdrawal address is part of it: on sign-out the refresh token itself is posted there, so it is a place the tokens go like any other.
  return `signin|${route}|${entry.clientId}|${entry.authUrl}|${entry.tokenUrl}|${api}|${entry.revokeUrl ?? ''}`;
}

/**
 * Where the tokens of an add-on server the owner signed in to may be used:
 * that server's own origin, and only while they came from the sign-in service
 * recorded for it. `issuer` is the service the tokens were (or are about to
 * be) issued by. Null unless the server is reached over the network and set
 * to sign in.
 */
export function mcpOAuthBinding(settings: Settings, serverId: string, issuer: string): string | null {
  const server = settings.mcp.servers.find((entry) => entry.id === serverId);
  if (server === undefined || server.transport.kind !== 'http' || server.transport.auth !== 'oauth') return null;
  const origin = originOf(server.transport.url);
  const from = originOf(issuer);
  if (origin === null || from === null) return null;
  return `mcpoauth|${serverId}|${origin}|${issuer}`;
}

/** Relay secrets (the device key, a pairing key, the licence) are used in one place only: inside the main process. */
export function relayBinding(name: string): string {
  return `relay|${name}`;
}

/**
 * Where the client secret of a connector's own sign-in registration may be
 * sent: that registration's token address, with that client id, in that way.
 * Null unless the connector signs in with a client secret at all.
 */
export function connectorOAuthClientBinding(settings: Settings, connectorId: string): string | null {
  const connector = settings.connectors.find((entry) => entry.id === connectorId);
  if (connector?.kind === 'quickbooks') return connector.clientId === undefined ? null : `connectoroauth|${connectorId}|${connector.clientId}|${QUICKBOOKS_SIGN_IN.tokenUrl}|basic`;
  if (connector === undefined || connector.kind !== 'http-api' || connector.auth.type !== 'oauth2' || connector.auth.clientAuth === 'none') return null;
  return `connectoroauth|${connectorId}|${connector.auth.clientId}|${connector.auth.tokenUrl}|${connector.auth.clientAuth}`;
}
