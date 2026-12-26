import { z } from 'zod';
import type { MailFeatures } from './mail';

/**
 * Sign-in contracts for Gmail and Microsoft 365. The flow itself runs in the
 * main process (authorization code with PKCE, the system browser, a redirect
 * to 127.0.0.1 on a port chosen for that one sign-in); refresh tokens never
 * leave it.
 */

export const OAuthProviderId = z.enum(['google', 'microsoft']);
export type OAuthProviderId = z.infer<typeof OAuthProviderId>;

/** `{tenant}` is replaced by the configured tenant ("common" unless the owner set one). */
export const OAUTH_ENDPOINTS = {
  google: {
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    revokeUrl: 'https://oauth2.googleapis.com/revoke',
    userinfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
  },
  microsoft: {
    authUrl: 'https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token',
    userinfoUrl: 'https://graph.microsoft.com/v1.0/me',
  },
} as const;

const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/';
const GRAPH_SCOPE = 'https://graph.microsoft.com/';

/**
 * The permissions asked for at sign-in, for the features the owner switched
 * on. A feature that is off contributes nothing, so a mailbox connected for
 * reading holds a token that cannot change or send anything. Switching a
 * feature on later means a new sign-in with the wider list: a saved token is
 * never widened behind the owner's back.
 *
 * Three things the providers decide, not this table:
 * - Google has no permission for labels and read state that leaves sending
 *   out: gmail.modify also allows sending. Whether a message is sent is
 *   decided by the app's own approval gate, never by the scope.
 * - Saving a draft in the provider's Drafts folder needs the "organise"
 *   permission on both providers (gmail.modify, Mail.ReadWrite).
 * - Neither provider has a calendar permission for "add but never change".
 *   The app only reads entries and adds new ones, each with approval.
 */
export function scopesFor(provider: OAuthProviderId, features: MailFeatures): string[] {
  if (provider === 'google') {
    return [
      'openid',
      'email',
      `${GOOGLE_SCOPE}${features.organise ? 'gmail.modify' : 'gmail.readonly'}`,
      ...(features.send ? [`${GOOGLE_SCOPE}gmail.send`] : []),
      ...(features.calendar ? [`${GOOGLE_SCOPE}calendar.events`] : []),
    ];
  }
  return [
    'openid',
    'email',
    // Without this Microsoft issues no refresh token and the owner would sign in every hour.
    'offline_access',
    // Reading the signed-in account's own address from /me.
    `${GRAPH_SCOPE}User.Read`,
    `${GRAPH_SCOPE}${features.organise ? 'Mail.ReadWrite' : 'Mail.Read'}`,
    ...(features.send ? [`${GRAPH_SCOPE}Mail.Send`] : []),
    ...(features.calendar ? [`${GRAPH_SCOPE}Calendars.ReadWrite`] : []),
  ];
}

/** Sign-in plumbing every flow asks for; a provider may leave these out of the list of what it granted. */
const IDENTITY_SCOPES = new Set(['openid', 'email', 'profile', 'offline_access']);

/** Microsoft reports a granted permission with or without the resource prefix, in any letter case. */
function scopeKey(scope: string): string {
  const lower = scope.trim().toLowerCase();
  return lower.startsWith(GRAPH_SCOPE) ? lower.slice(GRAPH_SCOPE.length) : lower;
}

/**
 * The requested permissions the provider did not grant. Google lets the
 * person untick individual permissions on the consent page, so "signed in"
 * does not mean "everything asked for was allowed".
 */
export function missingScopes(requested: readonly string[], granted: readonly string[]): string[] {
  const have = new Set(granted.map(scopeKey));
  return requested.filter((scope) => !IDENTITY_SCOPES.has(scopeKey(scope)) && !have.has(scopeKey(scope)));
}

/** Whether `next` asks for anything `current` does not: only then is a new sign-in needed. */
export function featuresWiden(current: MailFeatures, next: MailFeatures): boolean {
  return (next.organise && !current.organise) || (next.send && !current.send) || (next.calendar && !current.calendar);
}

/**
 * The app registrations the owner made. Ids only: a client id is public by
 * design, and a client secret (Google issues one even to desktop apps) goes
 * to the vault.
 */
export const OAuthSettings = z.object({
  google: z.object({ clientId: z.string().min(1).max(256).optional() }).prefault({}),
  microsoft: z
    .object({
      clientId: z.string().min(1).max(256).optional(),
      /** "common", "organizations", "consumers" or a directory id. */
      tenant: z.string().regex(/^[A-Za-z0-9.-]{1,64}$/).default('common'),
    })
    .prefault({}),
});
export type OAuthSettings = z.infer<typeof OAuthSettings>;

/**
 * App registrations that come WITH a copy of the app, put there when it was
 * packaged (see docs/OAUTH_SETUP.md, "Shipping a registration with the
 * app"). The source code holds none: a build made from it alone has no
 * built-in registration, and the owner enters their own as before.
 *
 * A client id is public by design. Google also issues a "secret" to desktop
 * apps and refuses a sign-in without it, while saying itself that it cannot
 * be kept secret in an app people install; it may be shipped the same way.
 */
const GoogleClientId = z.string().regex(/^[A-Za-z0-9_-]{1,200}\.apps\.googleusercontent\.com$/);
const MicrosoftClientId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

export interface BuiltinOAuthClients {
  google?: { clientId: string; clientSecret?: string };
  microsoft?: { clientId: string };
}

/**
 * Reads what a packaging step put into the build. Anything that is not a
 * well-formed client id is ignored, entry by entry: an empty string (the
 * placeholder in the example file), a typo, or nothing at all leave that
 * provider without a built-in registration, and never break the app.
 */
export function parseBuiltinOAuthClients(raw: unknown): BuiltinOAuthClients {
  const out: BuiltinOAuthClients = {};
  if (typeof raw !== 'object' || raw === null) return out;
  const { google, microsoft } = raw as { google?: unknown; microsoft?: unknown };
  const field = (value: unknown, name: string): unknown => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined);
  const googleId = GoogleClientId.safeParse(field(google, 'clientId'));
  if (googleId.success) {
    const secret = field(google, 'clientSecret');
    out.google = { clientId: googleId.data, ...(typeof secret === 'string' && secret !== '' && secret.length <= 512 ? { clientSecret: secret } : {}) };
  }
  const microsoftId = MicrosoftClientId.safeParse(field(microsoft, 'clientId'));
  if (microsoftId.success) out.microsoft = { clientId: microsoftId.data };
  return out;
}

/** Whose registration a sign-in uses: the owner's own, the one that came with the app, or none yet. */
export type OAuthClientSource = 'own' | 'builtin' | 'none';

/** The owner's own registration always wins: entering one is how to stop using the built-in one. */
export function oauthClientSource(provider: OAuthProviderId, settings: OAuthSettings, builtin: { google: boolean; microsoft: boolean }): OAuthClientSource {
  const own = provider === 'google' ? settings.google.clientId : settings.microsoft.clientId;
  if (own !== undefined && own !== '') return 'own';
  return builtin[provider] ? 'builtin' : 'none';
}

export type OAuthFlowResult =
  | { ok: true; mailboxId: string; address: string }
  | {
      ok: false;
      code: 'cancelled' | 'denied' | 'timeout' | 'state-mismatch' | 'issuer-mismatch' | 'unverified-address' | 'no-client-id' | 'exchange-failed' | 'vault-unavailable' | 'busy';
      message: string;
    };

export interface OAuthFlowConfig {
  authUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  scopes: string[];
  extraParams?: Record<string, string>;
  /**
   * The sign-in service the answer must come from (RFC 9207). When the browser's answer carries `iss`, it
   * must equal this exactly, or the answer is thrown away: a code minted by another service is never sent on.
   */
  expectedIssuer?: string;
  /** The service said it always names itself in the answer: an answer without `iss` is then refused too. */
  requireIssParam?: boolean;
  /** Sent with the code exchange and with every renewal (for example `resource`). They can never replace a parameter the flow itself sets. */
  extraTokenParams?: Record<string, string>;
  /**
   * How `clientSecret` is presented at the token address. 'post': in the form (the default when a secret is
   * given). 'basic': in an Authorization header. 'none': no secret is sent, whatever was passed.
   */
  clientAuth?: 'none' | 'post' | 'basic';
  /**
   * The token address was named by somebody else's document (an add-on server's sign-in service) and is not
   * on the server's own origin: it is contacted only through the fetch that refuses addresses on the owner's
   * own network and connects to the address it checked.
   */
  strangerTokenUrl?: boolean;
  /** The client id already stands in the Basic header, and the service documents its token requests without it in the form. */
  clientIdInHeaderOnly?: boolean;
}

/**
 * A sign-in whose answer cannot come back to this computer: the service
 * sends the browser to a page of its own, and the owner copies the address
 * of that page and pastes it. Such a service does not document PKCE, so none
 * is sent: what the code is worth without the client secret is nothing.
 */
export interface PastedFlowConfig extends OAuthFlowConfig {
  returnTo: string;
}

export interface OAuthTokenSet {
  accessToken: string;
  refreshToken?: string;
  /** ISO 8601. */
  expiresAt: string;
  scopes: string[];
}

export type OAuthFailureCode = Extract<OAuthFlowResult, { ok: false }>['code'];

/** One sentence and a next step for every way a sign-in can end without a mailbox. */
export const OAUTH_FAILURE_COPY: Readonly<Record<OAuthFailureCode, string>> = {
  cancelled: 'The sign-in was cancelled. Nothing was saved. Start again whenever you like.',
  denied: 'Access was not allowed on the sign-in page, so the mailbox was not connected. Start again and choose Allow for every item.',
  timeout: 'Nobody finished the sign-in within five minutes. Nothing was saved. Start again and complete it in the browser.',
  'state-mismatch': 'The answer that came back did not belong to this sign-in, so it was thrown away. Close the browser tab and start again.',
  'issuer-mismatch': 'The answer came from a different sign-in service than the one that was asked, so it was thrown away. Nothing was saved.',
  'unverified-address':
    'The provider did not confirm that this email address belongs to the account, so the mailbox was not connected. Confirm the address with the provider, then sign in again.',
  'no-client-id': 'Signing in needs an app registration first, and this copy of the app came without one. Enter the client id of your own below; the setup steps show how to get one.',
  'exchange-failed': 'The sign-in could not be completed with the provider. Nothing was saved. Check the client id and your internet connection, then try again.',
  'vault-unavailable': 'Secure storage is not available on this computer, so the sign-in could not be saved. Nothing was stored.',
  busy: 'Another sign-in is still waiting in the browser. Finish or cancel that one first.',
};
