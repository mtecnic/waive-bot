import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AuditInput } from '../../shared/audit';
import { EmailAddress, MailboxConfig } from '../../shared/mail';
import type { MailFeatures } from '../../shared/mail';
import { newMailboxId } from '../../shared/mailAccess';
import { missingScopes, OAUTH_FAILURE_COPY, oauthClientSource, parseBuiltinOAuthClients, scopesFor } from '../../shared/oauth';
import type { OAuthClientSource, OAuthFailureCode, OAuthFlowConfig, OAuthFlowResult, OAuthProviderId, OAuthTokenSet, PastedFlowConfig } from '../../shared/oauth';
import type { Settings } from '../../shared/settings';
import { oauthClientBinding } from '../secretBinding';
import { builtinOAuthClientsRaw } from './builtinClients';
import type { TestOAuthOverrides } from '../testOverrides';
import type { Vault } from '../vault';
import { startLoopbackServer } from './loopbackServer';
import type { LoopbackServer } from './loopbackServer';
import { startPasteReceiver } from './pasteReceiver';
import type { PasteReceiver, PasteVerdict } from './pasteReceiver';
import { createPkcePair } from './pkce';
import { endpointAllowed, endpointsFor, isLoopbackHttp } from './providers';
import { OAuthStateStore } from './stateStore';

export interface OAuthDeps {
  settings(): Settings;
  vault: Vault;
  /** Opens the system browser. The sign-in page is never shown inside the app. */
  openExternal(url: string): Promise<void>;
  fetch: typeof fetch;
  /** For a token address a stranger's document named (`strangerTokenUrl`); see guardedFetch.ts. Main always passes one. */
  strangerFetch?: typeof fetch;
  now(): Date;
  /** Test builds only: mock sign-in servers on loopback. */
  overrides?: TestOAuthOverrides;
  /** What the build carries as built-in registrations, unparsed. Unit tests pass it; the app reads the build's own constant. */
  builtinClients?: unknown;
  audit: { append(entry: AuditInput): Promise<unknown> };
  /** Tests only: shorter waits. */
  timeouts?: { callbackMs?: number; requestMs?: number };
}

export interface ConnectMailboxRequest {
  provider: 'gmail' | 'microsoft';
  features: MailFeatures;
  /** Present to sign an existing mailbox in again. */
  mailboxId?: string;
}

export interface OAuthService {
  /**
   * Runs one sign-in for a mailbox and reports the verified address. It
   * stores nothing: the caller saves the tokens (MailboxSecrets) and the
   * mailbox (settings).
   */
  connectMailbox(req: ConnectMailboxRequest): Promise<{ result: OAuthFlowResult; mailbox?: MailboxConfig; tokens?: OAuthTokenSet }>;
  /** Ends a sign-in that is waiting for the browser. */
  cancel(): void;
  /** Authorization code with PKCE, a state check and a redirect to 127.0.0.1 on a port chosen for this one sign-in. */
  runFlow(config: OAuthFlowConfig, signal?: AbortSignal): Promise<OAuthTokenSet | { error: string }>;
  /**
   * The same for a service that sends nobody back to this computer: the answer is what the owner pastes (`paste`).
   * With the tokens come the other parts of that answer, such as which company the sign-in is for. `beforeExchange`
   * is waited for before the code in it is used. `signal`: Cancel still counts until whoever asked has saved the
   * sign-in, which can take another request.
   */
  runPastedFlow(config: PastedFlowConfig, beforeExchange?: () => Promise<void>): Promise<{ tokens: OAuthTokenSet; answer: URLSearchParams; signal: AbortSignal } | { error: string; unwanted?: OAuthTokenSet }>;
  /** Hands over a pasted address to the sign-in that waits for one. */
  paste(text: string): PasteVerdict;
  refresh(config: OAuthFlowConfig, refreshToken: string): Promise<OAuthTokenSet | { error: 'invalid_grant' | 'network' | 'other' }>;
  /** True when the provider confirmed the token is no longer valid. */
  revoke(provider: OAuthProviderId, token: string): Promise<boolean>;
  /** The same at a service that wants the client's own proof with it and the token as JSON. */
  revokeAt(url: string, config: OAuthFlowConfig, token: string): Promise<boolean>;
  /** Null when there is no app registration for this provider: none of the owner's own, and none that came with the app. */
  configFor(provider: OAuthProviderId, features: MailFeatures): OAuthFlowConfig | null;
  /**
   * What a sign-in with Google for something else than a mailbox needs: the same registration, its client secret
   * included, with the permissions named here. Null when there is no registration. For the main process alone.
   */
  googleConfig(scopes: readonly string[]): Promise<OAuthFlowConfig | null>;
  /** Whose registration a sign-in with this provider uses right now. */
  clientSource(provider: OAuthProviderId): OAuthClientSource;
  /** Which providers this copy of the app came with a registration for. Never the ids themselves. */
  builtinAvailable(): { google: boolean; microsoft: boolean };
  /**
   * The client secret that belongs to the registration in use: the owner's from the vault, or the one that came
   * with the app. Never one with the other's client id. Null when there is none.
   */
  clientSecretFor(provider: OAuthProviderId): Promise<string | null>;
}

export function oauthProviderOf(provider: 'gmail' | 'microsoft'): OAuthProviderId {
  return provider === 'gmail' ? 'google' : 'microsoft';
}

/** A token endpoint that does not answer in this time is treated as down. */
const REQUEST_TIMEOUT_MS = 20_000;
/** No honest answer from a sign-in server is anywhere near this size. */
const MAX_REPLY_BYTES = 64 * 1024;
/** The parameters that make the flow safe; nothing a caller passes as "extra" may replace one. */
const CORE_PARAMS = new Set(['client_id', 'response_type', 'redirect_uri', 'scope', 'state', 'code_challenge', 'code_challenge_method', 'client_secret', 'code_verifier']);
/** The same for the token request: what an `extraTokenParams` entry may never replace. */
const CORE_TOKEN_PARAMS = new Set(['grant_type', 'code', 'redirect_uri', 'client_id', 'client_secret', 'code_verifier', 'refresh_token']);

const TokenReply = z.object({
  access_token: z.string().min(1).max(8192),
  token_type: z.string().max(40).optional(),
  expires_in: z.coerce.number().int().min(1).max(31_536_000).optional(),
  refresh_token: z.string().min(1).max(8192).optional(),
  scope: z.string().max(8192).optional(),
});

type FlowFailure = Exclude<OAuthFailureCode, 'unverified-address' | 'no-client-id' | 'vault-unavailable'>;
/** `unwanted`: the service signed the owner in although they had pressed Cancel by then. Whoever asked for the sign-in ends it there. */
type FlowOutcome = { ok: true; tokens: OAuthTokenSet; answer: URLSearchParams; signal: AbortSignal } | { ok: false; code: FlowFailure; unwanted?: OAuthTokenSet };

async function readCapped(res: Response): Promise<string | null> {
  const reader = res.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_REPLY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

const failure = (code: OAuthFailureCode, message?: string): OAuthFlowResult => ({ ok: false, code, message: message ?? OAUTH_FAILURE_COPY[code] });

/**
 * Sign-in for Gmail and Microsoft 365, and for connectors that sign in.
 *
 * The app is a public client. Each sign-in is an authorization-code flow
 * with PKCE (S256), in the system browser, with a redirect to 127.0.0.1 on a
 * port opened for that one sign-in and a single-use `state` kept in this
 * process. The code is exchanged from here, to the configured token address
 * only, without following redirects. This service stores nothing: tokens are
 * handed to the caller, which puts them in the vault.
 */
export function createOAuthService(deps: OAuthDeps): OAuthService {
  const testBuild = deps.overrides !== undefined;
  const states = new OAuthStateStore(() => deps.now().getTime());
  const requestMs = deps.timeouts?.requestMs ?? REQUEST_TIMEOUT_MS;
  /** The one sign-in in progress. A second one is refused: two browser tabs racing for two ports helps nobody. */
  let active: AbortController | null = null;
  /** The newest sign-in with a pasted address: Cancel counts for it somewhat longer (`runPastedFlow`). */
  let lastPasted: AbortController | null = null;
  /** Where a pasted address goes, while a sign-in waits for one. */
  let pasting: PasteReceiver | null = null;
  /** Refreshes under way, by token, so two callers at the same moment make one request and share its answer. */
  const refreshing = new Map<string, Promise<OAuthTokenSet | { error: 'invalid_grant' | 'network' | 'other' }>>();

  const record = (entry: AuditInput): Promise<void> =>
    deps.audit
      .append(entry)
      .then(() => undefined)
      .catch(() => undefined);

  // What a packaging step put into this build, if anything (a test build may stand in for it). Read once.
  const builtin = parseBuiltinOAuthClients(deps.overrides?.builtinClients ?? deps.builtinClients ?? builtinOAuthClientsRaw());
  const builtinAvailable = (): { google: boolean; microsoft: boolean } => ({ google: builtin.google !== undefined, microsoft: builtin.microsoft !== undefined });
  const clientSource = (provider: OAuthProviderId): OAuthClientSource => oauthClientSource(provider, deps.settings().integrations.oauth, builtinAvailable());

  const configWith = (provider: OAuthProviderId, scopes: string[]): OAuthFlowConfig | null => {
    const oauth = deps.settings().integrations.oauth;
    const source = clientSource(provider);
    // The owner's own registration first; the one that came with the app only when they have entered none.
    const clientId = source === 'own' ? (provider === 'google' ? oauth.google.clientId : oauth.microsoft.clientId) : source === 'builtin' ? builtin[provider]?.clientId : undefined;
    if (clientId === undefined || clientId === '') return null;
    const endpoints = endpointsFor(provider, oauth, deps.overrides);
    const base = { authUrl: endpoints.authUrl, tokenUrl: endpoints.tokenUrl, clientId, scopes };
    // Google hands back a refresh token only when asked for offline access with the consent page shown.
    return provider === 'google' ? { ...base, extraParams: { access_type: 'offline', prompt: 'consent' } } : base;
  };
  const configFor = (provider: OAuthProviderId, features: MailFeatures): OAuthFlowConfig | null => configWith(provider, scopesFor(provider, features));

  /** A form POST to a token or revoke address: never redirected, never left hanging. */
  const post = async (url: string, form: Record<string, string>, signal?: AbortSignal, basic?: string, stranger = false, asJson = false): Promise<{ status: number; json: unknown } | null> => {
    if (!endpointAllowed(url, testBuild)) return null;
    const timeout = AbortSignal.timeout(requestMs);
    try {
      const res = await (stranger ? (deps.strangerFetch ?? deps.fetch) : deps.fetch)(url, {
        method: 'POST',
        headers: { 'content-type': asJson ? 'application/json' : 'application/x-www-form-urlencoded', accept: 'application/json', ...(basic !== undefined ? { authorization: `Basic ${basic}` } : {}) },
        body: asJson ? JSON.stringify(form) : new URLSearchParams(form).toString(),
        // A token address that answers "go elsewhere" would be asking for the code and the secret to be sent elsewhere.
        redirect: 'error',
        signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
      });
      return { status: res.status, json: parseJson(await readCapped(res)) };
    } catch {
      return null;
    }
  };

  /**
   * How this client proves itself at the token address: the secret in the
   * form, in a Basic header (RFC 6749 section 2.3.1: both parts form-encoded
   * first), or not at all. Without `clientAuth` a given secret goes in the
   * form, as it always did.
   */
  const clientProof = (config: OAuthFlowConfig): { form: Record<string, string>; basic?: string } => {
    const secret = config.clientSecret;
    const how = config.clientAuth ?? 'post';
    if (secret === undefined || secret === '' || how === 'none') return { form: {} };
    if (how === 'basic') {
      const encode = (text: string): string => encodeURIComponent(text).replace(/%20/g, '+');
      return { form: {}, basic: Buffer.from(`${encode(config.clientId)}:${encode(secret)}`, 'utf8').toString('base64') };
    }
    return { form: { client_secret: secret } };
  };
  const clientId = (config: OAuthFlowConfig): Record<string, string> => (config.clientIdInHeaderOnly === true && config.clientAuth === 'basic' ? {} : { client_id: config.clientId });
  const extraToken = (config: OAuthFlowConfig): Record<string, string> => Object.fromEntries(Object.entries(config.extraTokenParams ?? {}).filter(([name]) => !CORE_TOKEN_PARAMS.has(name)));

  const tokenSet = (json: unknown, requested: readonly string[]): OAuthTokenSet | null => {
    const parsed = TokenReply.safeParse(json);
    if (!parsed.success) return null;
    const reply = parsed.data;
    if (reply.token_type !== undefined && reply.token_type.toLowerCase() !== 'bearer') return null;
    const granted = reply.scope === undefined ? [...requested] : reply.scope.split(/\s+/).filter((scope) => scope !== '');
    return {
      accessToken: reply.access_token,
      ...(reply.refresh_token !== undefined ? { refreshToken: reply.refresh_token } : {}),
      expiresAt: new Date(deps.now().getTime() + (reply.expires_in ?? 3600) * 1000).toISOString(),
      scopes: granted.slice(0, 50),
    };
  };

  /**
   * A test cannot click through a browser. It asks for the authorize address
   * itself and follows the one redirect by hand, and only ever to a stand-in
   * on this computer and back to the port just opened.
   */
  const browseByFetch = async (authorizeUrl: string, redirectUri: string, signal: AbortSignal): Promise<void> => {
    if (!isLoopbackHttp(authorizeUrl)) return;
    const res = await deps.fetch(authorizeUrl, { redirect: 'manual', signal });
    const location = res.headers.get('location');
    await res.body?.cancel().catch(() => undefined);
    if (res.status < 300 || res.status >= 400 || location === null) return;
    // An answer that is to be pasted leads to a page on the internet: a test takes it from its stand-in and pastes it itself.
    if (!isLoopbackHttp(redirectUri) || !location.startsWith(`${redirectUri}?`)) return;
    const back = await deps.fetch(location, { redirect: 'manual', signal });
    await back.body?.cancel().catch(() => undefined);
  };

  const flow = async (config: OAuthFlowConfig | PastedFlowConfig, outer?: AbortSignal, beforeExchange?: () => Promise<void>): Promise<FlowOutcome> => {
    if (active !== null) return { ok: false, code: 'busy' };
    if (!endpointAllowed(config.authUrl, testBuild) || !endpointAllowed(config.tokenUrl, testBuild) || config.clientId === '') return { ok: false, code: 'exchange-failed' };
    const controller = new AbortController();
    active = controller;
    if ('returnTo' in config) lastPasted = controller;
    const onOuterAbort = (): void => controller.abort();
    if (outer?.aborted === true) controller.abort();
    else outer?.addEventListener('abort', onOuterAbort, { once: true });

    let receiver: LoopbackServer | PasteReceiver | null = null;
    let state: string | null = null;
    try {
      const waits = { signal: controller.signal, ...(deps.timeouts?.callbackMs !== undefined ? { timeoutMs: deps.timeouts.callbackMs } : {}) };
      let port = 0;
      if ('returnTo' in config) {
        receiver = pasting = startPasteReceiver({ ...waits, returnTo: config.returnTo });
      } else {
        const server = await startLoopbackServer(waits);
        receiver = server;
        port = server.port;
      }
      const { redirectUri } = receiver;
      const binding = { provider: new URL(config.tokenUrl).origin, port };
      state = states.issue(binding);
      const pkce = 'returnTo' in config ? null : createPkcePair();

      const authorize = new URL(config.authUrl);
      for (const [name, value] of Object.entries(config.extraParams ?? {})) if (!CORE_PARAMS.has(name)) authorize.searchParams.set(name, value);
      authorize.searchParams.set('client_id', config.clientId);
      authorize.searchParams.set('response_type', 'code');
      authorize.searchParams.set('redirect_uri', redirectUri);
      // Optional in the standard (RFC 6749 section 3.3): with nothing to ask for, the parameter is left out, since some
      // services refuse an empty one.
      if (config.scopes.length > 0) authorize.searchParams.set('scope', config.scopes.join(' '));
      authorize.searchParams.set('state', state);
      if (pkce !== null) {
        authorize.searchParams.set('code_challenge', pkce.challenge);
        authorize.searchParams.set('code_challenge_method', pkce.method);
      }

      if (deps.overrides?.browser === 'fetch') {
        // Not awaited: a sign-in page nobody answers must end by the timeout or by Cancel, like a real one.
        void browseByFetch(authorize.toString(), redirectUri, controller.signal).catch(() => undefined);
      } else {
        try {
          await deps.openExternal(authorize.toString());
        } catch {
          return { ok: false, code: 'exchange-failed' };
        }
      }

      const outcome = await receiver.wait();
      if (outcome.kind === 'timeout') return { ok: false, code: 'timeout' };
      if (outcome.kind === 'aborted') return { ok: false, code: 'cancelled' };

      // The state is judged before anything else in the answer is believed, and is used up by being judged.
      const verdict = states.consume(outcome.params.get('state'), binding);
      if (verdict !== 'ok') return { ok: false, code: 'state-mismatch' };
      state = null;
      // Which service answered is judged next (RFC 9207): a code another service minted is never sent to this one's
      // token address, and where the service promised to name itself, silence is refused as well.
      const iss = outcome.params.get('iss');
      if (config.expectedIssuer !== undefined && iss !== null && iss !== config.expectedIssuer) return { ok: false, code: 'issuer-mismatch' };
      if (config.requireIssParam === true && (iss === null || config.expectedIssuer === undefined)) return { ok: false, code: 'issuer-mismatch' };
      const error = outcome.params.get('error');
      if (error !== null) return { ok: false, code: error === 'access_denied' || error === 'consent_required' ? 'denied' : 'exchange-failed' };
      const code = outcome.params.get('code');
      if (code === null || code === '' || code.length > 4096) return { ok: false, code: 'exchange-failed' };
      // It passed through the page and the clipboard: should it ever turn up in something that is written down, it is masked.
      if ('returnTo' in config) deps.vault.noteReleased(code);

      if (beforeExchange !== undefined) {
        await beforeExchange();
        if (controller.signal.aborted) return { ok: false, code: 'cancelled' };
      }
      const proof = clientProof(config);
      const reply = await post(
        config.tokenUrl,
        {
          ...extraToken(config),
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          ...clientId(config),
          ...(pkce !== null ? { code_verifier: pkce.verifier } : {}),
          ...proof.form,
        },
        // A pasted code is used up by being sent. Were the answer given up on now, a sign-in would be left at the service
        // that nobody knows of; so it is waited for, no longer than any request, and a Cancel counts right after it.
        'returnTo' in config ? undefined : controller.signal,
        proof.basic,
        config.strangerTokenUrl === true,
      );
      if (controller.signal.aborted) {
        const unwanted = 'returnTo' in config && reply?.status === 200 ? tokenSet(reply.json, config.scopes) : null;
        for (const token of [unwanted?.accessToken, unwanted?.refreshToken]) if (token !== undefined) deps.vault.noteReleased(token);
        return { ok: false, code: 'cancelled', ...(unwanted !== null ? { unwanted } : {}) };
      }
      if (reply === null || reply.status !== 200) return { ok: false, code: 'exchange-failed' };
      const tokens = tokenSet(reply.json, config.scopes);
      if (tokens === null) return { ok: false, code: 'exchange-failed' };
      // Registered at once, so the audit log masks them should anything ever try to write one down.
      deps.vault.noteReleased(tokens.accessToken);
      if (tokens.refreshToken !== undefined) deps.vault.noteReleased(tokens.refreshToken);
      return { ok: true, tokens, answer: outcome.params, signal: controller.signal };
    } catch {
      return { ok: false, code: controller.signal.aborted ? 'cancelled' : 'exchange-failed' };
    } finally {
      // Every way out: the port is closed, an unused state is withdrawn, and the next sign-in may start.
      if (state !== null) states.discard(state);
      await receiver?.close().catch(() => undefined);
      if (pasting === receiver) pasting = null;
      outer?.removeEventListener('abort', onOuterAbort);
      if (active === controller) active = null;
    }
  };

  const revoke = async (provider: OAuthProviderId, token: string): Promise<boolean> => {
    const url = endpointsFor(provider, deps.settings().integrations.oauth, deps.overrides).revokeUrl;
    // Microsoft has no address for this: the sign-in is forgotten here, and withdrawn by the owner on their account page.
    if (url === undefined || token === '') return false;
    const reply = await post(url, { token });
    return reply !== null && reply.status === 200;
  };

  /** The address of the account that just signed in, or null when the provider does not vouch for it. */
  const verifiedAddress = async (provider: OAuthProviderId, accessToken: string): Promise<string | null> => {
    const url = endpointsFor(provider, deps.settings().integrations.oauth, deps.overrides).userinfoUrl;
    if (!endpointAllowed(url, testBuild)) return null;
    let json: unknown;
    try {
      const res = await deps.fetch(url, { headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(requestMs) });
      if (res.status !== 200) return null;
      json = parseJson(await readCapped(res));
    } catch {
      return null;
    }
    if (typeof json !== 'object' || json === null) return null;
    const info = json as Record<string, unknown>;
    let address: unknown;
    if (provider === 'google') {
      // Anyone can open a Google account on an address they do not control; only a confirmed one is believed.
      if (info.email_verified !== true) return null;
      address = info.email;
    } else {
      // Microsoft has no separate "verified" flag: the address is the directory's own record of the account.
      address = typeof info.mail === 'string' && info.mail !== '' ? info.mail : info.userPrincipalName;
      // A guest account's sign-in name is the home address rewritten into the host directory, not a mailbox.
      if (typeof address === 'string' && address.includes('#')) return null;
    }
    const parsed = EmailAddress.safeParse(typeof address === 'string' ? address.trim().toLowerCase() : undefined);
    return parsed.success ? parsed.data : null;
  };

  const clientSecretFor = async (provider: OAuthProviderId): Promise<string | null> => {
    const source = clientSource(provider);
    // A secret is only ever used with the client id it was issued for.
    if (source === 'builtin') return provider === 'google' ? (builtin.google?.clientSecret ?? null) : null;
    if (source === 'none') return null;
    try {
      return await deps.vault.getScopedSecret('oauthclient', provider, oauthClientBinding(provider));
    } catch {
      return null;
    }
  };

  return {
    clientSource,
    builtinAvailable,
    clientSecretFor,
    async connectMailbox(req) {
      const provider = oauthProviderOf(req.provider);
      const settings = deps.settings();
      const fail = async (code: OAuthFailureCode, message?: string): Promise<{ result: OAuthFlowResult }> => {
        await record({ kind: 'credential', status: 'sign-in-failed', resource: `${req.provider} mailbox${req.mailboxId !== undefined ? ` ${req.mailboxId.slice(0, 64)}` : ''}`, detail: code });
        return { result: failure(code, message) };
      };

      const existing = req.mailboxId === undefined ? undefined : settings.mail.mailboxes.find((entry) => entry.id === req.mailboxId);
      if (req.mailboxId !== undefined && (existing === undefined || existing.provider !== req.provider)) {
        return fail('exchange-failed', 'That mailbox is no longer in the list, so it cannot be signed in again. Add it as a new mailbox instead.');
      }
      const config = configFor(provider, req.features);
      if (config === null) return fail('no-client-id');
      if (active !== null) return fail('busy');
      let available: boolean;
      try {
        available = await deps.vault.available();
      } catch {
        available = false;
      }
      if (!available) return fail('vault-unavailable');

      // Google's "Desktop app" registrations come with a client secret that Google itself says is not confidential,
      // and its token address refuses a request without it. It is read from the vault, never from settings.
      const clientSecret = await clientSecretFor(provider);
      const outcome = await flow({
        ...config,
        ...(clientSecret !== null && clientSecret !== '' ? { clientSecret } : {}),
        // Signing a known mailbox in again: the provider's page starts on that account.
        ...(existing !== undefined ? { extraParams: { ...config.extraParams, login_hint: existing.address } } : {}),
      });
      if (!outcome.ok) return fail(outcome.code);
      const tokens = outcome.tokens;
      /** A token that will not be kept is withdrawn where the provider allows it, so nothing is left signed in. */
      const abandon = (): Promise<boolean> => revoke(provider, tokens.refreshToken ?? tokens.accessToken).catch(() => false);

      const missing = missingScopes(config.scopes, tokens.scopes);
      if (missing.length > 0) {
        await abandon();
        return fail('denied', 'Not everything the app asked for was allowed on the sign-in page, so the mailbox was not connected. Start again and leave every item ticked.');
      }
      if (tokens.refreshToken === undefined) {
        await abandon();
        return fail('exchange-failed', 'The sign-in finished, but the provider did not let the app stay signed in. Nothing was saved. Try again and accept every step.');
      }
      const address = await verifiedAddress(provider, tokens.accessToken);
      if (address === null) {
        await abandon();
        return fail('unverified-address');
      }
      if (existing !== undefined && existing.address.toLowerCase() !== address) {
        await abandon();
        return fail('exchange-failed', `You signed in with a different account than this mailbox (${existing.address}). Nothing was changed. Sign in again and pick that account.`);
      }

      const mailboxes = deps.settings().mail.mailboxes;
      const same = existing ?? mailboxes.find((entry) => entry.provider === req.provider && entry.address.toLowerCase() === address);
      const id = same?.id ?? newMailboxId(mailboxes.map((entry) => entry.id), address);
      const mailbox = MailboxConfig.parse(
        same !== undefined ? { ...same, address, enabled: true, features: req.features } : { id, label: address, provider: req.provider, address, features: req.features },
      );
      await record({ kind: 'credential', status: 'signed-in', resource: `mailbox ${id}`, detail: `${req.provider}; ${featureWords(req.features)}` });
      return { result: { ok: true, mailboxId: id, address }, mailbox, tokens };
    },

    cancel() {
      active?.abort();
      // One whose code was exchanged is still on its way into the vault. When it has arrived there, nobody listens any more.
      lastPasted?.abort();
    },

    async runFlow(config, signal) {
      const outcome = await flow(config, signal);
      return outcome.ok ? outcome.tokens : { error: outcome.code };
    },

    async runPastedFlow(config, beforeExchange) {
      const outcome = await flow(config, undefined, beforeExchange);
      return outcome.ok ? { tokens: outcome.tokens, answer: outcome.answer, signal: outcome.signal } : { error: outcome.code, ...(outcome.unwanted !== undefined ? { unwanted: outcome.unwanted } : {}) };
    },
    paste: (text) => pasting?.take(text) ?? 'not-waiting',

    refresh(config, refreshToken) {
      const key = createHash('sha256').update(`${config.tokenUrl}\n${config.clientId}\n${refreshToken}`).digest('hex');
      const running = refreshing.get(key);
      if (running !== undefined) return running;
      const run = (async (): Promise<OAuthTokenSet | { error: 'invalid_grant' | 'network' | 'other' }> => {
        if (!endpointAllowed(config.tokenUrl, testBuild)) return { error: 'other' };
        // No scope is sent: a refresh returns what was consented to, never more, whatever settings say now.
        const proof = clientProof(config);
        const reply = await post(
          config.tokenUrl,
          {
            ...extraToken(config),
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            ...clientId(config),
            ...proof.form,
          },
          undefined,
          proof.basic,
          config.strangerTokenUrl === true,
        );
        if (reply === null || reply.status >= 500 || reply.status === 429) return { error: 'network' };
        if (reply.status !== 200) {
          const code = typeof reply.json === 'object' && reply.json !== null ? (reply.json as Record<string, unknown>).error : undefined;
          // Only this answer means the sign-in itself is over (withdrawn, expired, password changed).
          return { error: code === 'invalid_grant' ? 'invalid_grant' : 'other' };
        }
        const tokens = tokenSet(reply.json, []);
        if (tokens === null) return { error: 'other' };
        deps.vault.noteReleased(tokens.accessToken);
        if (tokens.refreshToken !== undefined) deps.vault.noteReleased(tokens.refreshToken);
        return tokens;
      })().finally(() => refreshing.delete(key));
      refreshing.set(key, run);
      return run;
    },

    revoke,
    async revokeAt(url, config, token) {
      if (token === '') return false;
      const reply = await post(url, { token }, undefined, clientProof(config).basic, false, true);
      return reply !== null && reply.status === 200;
    },
    configFor,
    async googleConfig(scopes) {
      const config = configWith('google', [...scopes]);
      if (config === null) return null;
      const clientSecret = await clientSecretFor('google');
      return { ...config, ...(clientSecret !== null && clientSecret !== '' ? { clientSecret } : {}) };
    },
  };
}

function featureWords(features: MailFeatures): string {
  return ['read', ...(features.organise ? ['organise'] : []), ...(features.send ? ['send'] : []), ...(features.calendar ? ['calendar'] : [])].join(', ');
}
