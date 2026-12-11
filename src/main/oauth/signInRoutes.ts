import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { AuditInput } from '../../shared/audit';
import type { OAuthTokenSet } from '../../shared/oauth';
import { ProviderConfig } from '../../shared/settings';
import type { Settings } from '../../shared/settings';
import type { SignInResult, SignInRouteId, SignInRouteSettings, SignInStatus } from '../../shared/signin';
import { isForbiddenSignInHost, signInConfigured, SignInRouteId as SignInRouteIdSchema } from '../../shared/signin';
import { isLoopbackUrl } from '../../shared/url';
import { signInBinding } from '../secretBinding';
import type { Vault } from '../vault';
import type { OAuthService } from './oauthService';

/**
 * Signing in to a model provider with a subscription (requirement S8). One
 * route exists: OpenAI's own sign-in programme ("Sign in with ChatGPT").
 * It has no built-in client id and no built-in address (X-37): it works
 * only once the owner entered the details that programme gave them and
 * switched it on. There is no route for an Anthropic, Google or xAI
 * subscription; their hosts are refused by the settings schema and again
 * here, and no other product's client id exists anywhere in this app.
 *
 * Tokens are kept in the vault of the main process (`signin:<route>`, bound
 * to the client id and the addresses they were issued for) and reach the
 * agent host only as a broker handle for the provider's own address.
 *
 * Switching a route off from outside: `<userData>/signin/revoked.json`, a
 * JSON list of route ids, disables a route whatever settings say. Nothing
 * in this version fetches or writes that file. It is the place a later
 * version (or the owner, by hand) puts the switch.
 *
 * NOT VERIFIED AGAINST THE REAL PROGRAMME: no enrolment exists here. The
 * flow is tested against a mock on this computer only
 * (test/fixtures/mockSignIn.ts).
 */
export interface SignInRoutesDeps {
  settings(): Settings;
  /**
   * Main is the only writer of settings. With it, a sign-in adds the one provider entry that uses it and a
   * sign-out removes it again. Without it the routes still sign in and out, and the entry is left to the caller.
   */
  updateSettings?(change: (current: Settings) => Settings): Promise<Settings>;
  vault: Pick<Vault, 'available' | 'setScopedSecret' | 'getScopedSecret' | 'hasScopedSecret' | 'deleteScopedSecret' | 'noteReleased'>;
  oauth: Pick<OAuthService, 'runFlow' | 'refresh' | 'cancel'>;
  fetch: typeof fetch;
  /** True in a test build (the sign-in test override): sign-in addresses on this computer are acceptable. Otherwise they are refused. */
  allowLoopback: boolean;
  /** `<userData>/signin/revoked.json`: sign-ins the app must no longer use. Read only. */
  revokedFile: string;
  audit: { append(entry: AuditInput): Promise<unknown> };
  now(): Date;
  log(message: string, err?: unknown): void;
}

export interface SignInRoutes {
  status(route: SignInRouteId): Promise<SignInStatus>;
  /** Opens the system browser. Resolves when the sign-in ends, however it ends. Never rejects. */
  start(route: SignInRouteId): Promise<SignInResult>;
  cancel(): void;
  /** Forgets the tokens and, where the service has an address for it, withdraws them there. */
  signOut(route: SignInRouteId): Promise<void>;
  /**
   * A current access token, renewed when it is about to run out; null when the owner is not signed in, the
   * route's details changed since, or renewal was refused. For the supervisor only, which wraps it in a
   * broker handle: it never leaves the main process as itself.
   */
  accessToken(route: SignInRouteId): Promise<string | null>;
}

/** A token with less than this left is renewed before it is handed on. */
export const SIGNIN_TOKEN_MIN_LIFE_MS = 120_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_REVOKED_FILE_BYTES = 16 * 1024;

export const SIGNIN_COPY = {
  notConfigured: 'This sign-in is not set up. It needs the client id and the addresses from your own enrolment in OpenAI\'s sign-in programme, and it has to be switched on.',
  switchedOff: 'This sign-in has been switched off for this app and cannot be used. An API key still works.',
  forbidden: 'Signing in with a subscription is not available for this service. Use an API key instead.',
  address: 'One of the sign-in addresses cannot be used. Each has to start with https://.',
  taken: 'A provider called "chatgpt" already exists in Settings. Remove or rename it, then sign in.',
  vault: 'Secure storage is not available on this computer, so the sign-in could not be saved. Nothing was stored.',
  busy: 'Another sign-in is still waiting in the browser. Finish or cancel that one first.',
  cancelled: 'The sign-in was cancelled. Nothing was saved.',
  denied: 'Access was not allowed on the sign-in page, so nothing was saved.',
  timeout: 'Nobody finished the sign-in within five minutes. Nothing was saved.',
  state: 'The answer that came back did not belong to this sign-in, so it was thrown away. Close the browser tab and start again.',
  failed: 'The sign-in could not be completed. Nothing was saved. Check the client id and the addresses, then try again.',
  notSaved: 'The sign-in worked, but it could not be saved on this computer. Nothing was stored.',
} as const;

const StoredSignIn = z.object({
  accessToken: z.string().min(1).max(16_384),
  refreshToken: z.string().min(1).max(16_384).optional(),
  expiresAt: z.string().max(64),
  scopes: z.array(z.string().max(300)).max(50),
});
type StoredSignIn = z.infer<typeof StoredSignIn>;

/** The id of the one provider entry a route owns. */
export function signInProviderId(route: SignInRouteId): string {
  return route;
}

const LABELS: Readonly<Record<SignInRouteId, string>> = { chatgpt: 'ChatGPT (signed in)' };

/** Settings with the route's provider entry added or brought in line with the route. Null when the id is taken by something else. */
export function withSignInProvider(settings: Settings, route: SignInRouteId): Settings | null {
  const entry = settings.integrations.signIn[route];
  if (entry.apiBaseUrl === undefined) return null;
  const id = signInProviderId(route);
  const existing = settings.providers.find((provider) => provider.id === id);
  if (existing !== undefined && existing.signIn !== route) return null;
  const provider = ProviderConfig.parse({
    ...(existing ?? { id, label: LABELS[route], local: false, location: 'online' }),
    adapter: entry.adapter,
    baseUrl: entry.apiBaseUrl,
    auth: 'bearer',
    extraKeyIds: [],
    signIn: route,
  });
  return { ...settings, providers: existing !== undefined ? settings.providers.map((p) => (p.id === id ? provider : p)) : [...settings.providers, provider] };
}

/** Settings without the route's provider entry, and without the roles that pointed at it. */
export function withoutSignInProvider(settings: Settings, route: SignInRouteId): Settings {
  const gone = settings.providers.filter((provider) => provider.signIn === route).map((provider) => provider.id);
  if (gone.length === 0) return settings;
  const roles = Object.fromEntries(Object.entries(settings.roles).filter(([, ref]) => ref === undefined || !gone.some((id) => ref.startsWith(`${id}/`)))) as Settings['roles'];
  return { ...settings, providers: settings.providers.filter((provider) => provider.signIn !== route), roles };
}

export function createSignInRoutes(deps: SignInRoutesDeps): SignInRoutes {
  /** One renewal per route at a time. */
  const renewing = new Map<SignInRouteId, Promise<string | null>>();

  const record = (entry: Omit<AuditInput, 'kind'>): Promise<void> =>
    deps.audit
      .append({ kind: 'signin', ...entry })
      .then(() => undefined)
      .catch(() => undefined);

  /**
   * Routes switched off from outside. A file that is there but cannot be understood switches every route off:
   * a kill switch that fails open is not one.
   */
  const revoked = async (route: SignInRouteId): Promise<boolean> => {
    let text: string;
    try {
      text = await readFile(deps.revokedFile, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      deps.log('sign-in: the switch-off file could not be read', err);
      return true;
    }
    if (text.length > MAX_REVOKED_FILE_BYTES) return true;
    try {
      const parsed = z.array(z.string().max(64)).max(64).parse(JSON.parse(text));
      return parsed.includes(route);
    } catch {
      return true;
    }
  };

  const addressOk = (url: string): 'ok' | 'forbidden' | 'address' => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return 'address';
    }
    if (isForbiddenSignInHost(parsed.hostname)) return 'forbidden';
    if (parsed.username !== '' || parsed.password !== '') return 'address';
    if (parsed.protocol === 'https:') return 'ok';
    // The schema lets a loopback address through for the test build's mock. Outside a test build it is refused here.
    return deps.allowLoopback && parsed.protocol === 'http:' && isLoopbackUrl(url) ? 'ok' : 'address';
  };

  /** Why the route cannot be used as it is set up now, or null when it can. */
  const problem = async (route: SignInRouteId, entry: SignInRouteSettings): Promise<{ code: 'not-configured' | 'refused'; message: string } | null> => {
    if (!SignInRouteIdSchema.safeParse(route).success) return { code: 'refused', message: SIGNIN_COPY.forbidden };
    if (await revoked(route)) return { code: 'refused', message: SIGNIN_COPY.switchedOff };
    if (!signInConfigured(entry)) return { code: 'not-configured', message: SIGNIN_COPY.notConfigured };
    for (const url of [entry.authUrl, entry.tokenUrl, entry.apiBaseUrl, entry.revokeUrl]) {
      if (url === undefined) continue;
      const verdict = addressOk(url);
      if (verdict === 'forbidden') return { code: 'refused', message: SIGNIN_COPY.forbidden };
      if (verdict === 'address') return { code: 'refused', message: SIGNIN_COPY.address };
    }
    return null;
  };

  const read = async (route: SignInRouteId): Promise<StoredSignIn | null> => {
    const binding = signInBinding(deps.settings(), route);
    if (binding === null) return null;
    let raw: string | null;
    try {
      raw = await deps.vault.getScopedSecret('signin', route, binding);
    } catch {
      return null;
    }
    if (raw === null) return null;
    try {
      const parsed = StoredSignIn.parse(JSON.parse(raw));
      deps.vault.noteReleased(parsed.accessToken);
      if (parsed.refreshToken !== undefined) deps.vault.noteReleased(parsed.refreshToken);
      return parsed;
    } catch {
      return null;
    }
  };

  const store = (route: SignInRouteId, tokens: StoredSignIn, binding: string): Promise<void> => deps.vault.setScopedSecret('signin', route, JSON.stringify(tokens), binding);

  /** Withdraws a token at the service, where the owner entered an address for that. Best effort; never redirected. */
  const withdraw = async (entry: SignInRouteSettings, tokens: Pick<OAuthTokenSet, 'accessToken' | 'refreshToken'>): Promise<boolean> => {
    if (entry.revokeUrl === undefined || entry.clientId === undefined || addressOk(entry.revokeUrl) !== 'ok') return false;
    try {
      const res = await deps.fetch(entry.revokeUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ token: tokens.refreshToken ?? tokens.accessToken, client_id: entry.clientId }).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => undefined);
      return res.status === 200;
    } catch {
      return false;
    }
  };

  const start = async (route: SignInRouteId): Promise<SignInResult> => {
    const fail = async (code: Extract<SignInResult, { ok: false }>['code'], message: string, detail: string): Promise<SignInResult> => {
      await record({ action: 'sign-in', status: 'failed', resource: `sign-in ${route}`, detail });
      return { ok: false, code, message };
    };
    const settings = deps.settings();
    const entry = settings.integrations.signIn[route];
    const wrong = await problem(route, entry);
    if (wrong !== null) return fail(wrong.code, wrong.message, wrong.code);
    const { clientId, authUrl, tokenUrl } = entry;
    const binding = signInBinding(settings, route);
    if (clientId === undefined || authUrl === undefined || tokenUrl === undefined || binding === null) return fail('not-configured', SIGNIN_COPY.notConfigured, 'not-configured');
    if (withSignInProvider(settings, route) === null) return fail('refused', SIGNIN_COPY.taken, 'provider-id-taken');
    let available: boolean;
    try {
      available = await deps.vault.available();
    } catch {
      available = false;
    }
    if (!available) return fail('vault-unavailable', SIGNIN_COPY.vault, 'vault-unavailable');

    let tokens: OAuthTokenSet | { error: string };
    try {
      // The app is a public client here: PKCE, no secret. Only what the owner entered is sent, nothing else.
      tokens = await deps.oauth.runFlow({ authUrl, tokenUrl, clientId, scopes: entry.scopes, clientAuth: 'none' });
    } catch (err) {
      deps.log('sign-in: the flow failed', err);
      tokens = { error: 'exchange-failed' };
    }
    if ('error' in tokens) {
      const code = tokens.error;
      if (code === 'cancelled') return fail('cancelled', SIGNIN_COPY.cancelled, code);
      if (code === 'busy') return fail('refused', SIGNIN_COPY.busy, code);
      if (code === 'denied') return fail('refused', SIGNIN_COPY.denied, code);
      if (code === 'timeout') return fail('failed', SIGNIN_COPY.timeout, code);
      if (code === 'state-mismatch') return fail('failed', SIGNIN_COPY.state, code);
      return fail('failed', SIGNIN_COPY.failed, code.slice(0, 40));
    }

    // The details must still be the ones the sign-in was started with: settings may have changed while the browser was open.
    if (signInBinding(deps.settings(), route) !== binding || (await revoked(route))) {
      await withdraw(entry, tokens);
      return fail('failed', SIGNIN_COPY.failed, 'changed-meanwhile');
    }
    try {
      await store(route, { accessToken: tokens.accessToken, ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}), expiresAt: tokens.expiresAt, scopes: tokens.scopes }, binding);
      if (deps.updateSettings !== undefined) await deps.updateSettings((current) => withSignInProvider(current, route) ?? current);
    } catch (err) {
      deps.log('sign-in: could not be saved', err);
      await deps.vault.deleteScopedSecret('signin', route).catch(() => undefined);
      await withdraw(entry, tokens);
      return fail('failed', SIGNIN_COPY.notSaved, 'not-saved');
    }
    await record({ action: 'sign-in', status: 'signed-in', resource: `sign-in ${route}` });
    return { ok: true };
  };

  const renew = async (route: SignInRouteId, stored: StoredSignIn): Promise<string | null> => {
    const settings = deps.settings();
    const entry = settings.integrations.signIn[route];
    const binding = signInBinding(settings, route);
    if (stored.refreshToken === undefined || binding === null || entry.clientId === undefined || entry.tokenUrl === undefined || entry.authUrl === undefined) return null;
    const fresh = await deps.oauth.refresh({ authUrl: entry.authUrl, tokenUrl: entry.tokenUrl, clientId: entry.clientId, scopes: entry.scopes, clientAuth: 'none' }, stored.refreshToken);
    if ('error' in fresh) {
      if (fresh.error === 'invalid_grant') {
        // The service says the sign-in itself is over. What is saved is of no use any more: the owner is signed out.
        await deps.vault.deleteScopedSecret('signin', route).catch(() => undefined);
        await record({ action: 'renew', status: 'ended', resource: `sign-in ${route}`, detail: 'invalid_grant' });
      }
      return null;
    }
    if (signInBinding(deps.settings(), route) !== binding) return null;
    const next: StoredSignIn = { accessToken: fresh.accessToken, refreshToken: fresh.refreshToken ?? stored.refreshToken, expiresAt: fresh.expiresAt, scopes: fresh.scopes.length > 0 ? fresh.scopes : stored.scopes };
    // A rotated refresh token that is not saved would end the sign-in at the next renewal; the token is still good now.
    await store(route, next, binding).catch((err: unknown) => deps.log('sign-in: a renewed sign-in could not be saved', err));
    return fresh.accessToken;
  };

  return {
    async status(route) {
      const entry = deps.settings().integrations.signIn[route];
      const wrong = await problem(route, entry).catch(() => ({ code: 'refused' as const, message: SIGNIN_COPY.switchedOff }));
      if (wrong !== null) return { route, configured: false, signedIn: false, disabledReason: wrong.message };
      const stored = await read(route);
      return { route, configured: true, signedIn: stored !== null, ...(stored !== null ? { expiresAt: stored.expiresAt } : {}) };
    },

    async start(route) {
      try {
        return await start(route);
      } catch (err) {
        deps.log('sign-in failed', err);
        return { ok: false, code: 'failed', message: SIGNIN_COPY.failed };
      }
    },

    cancel() {
      deps.oauth.cancel();
    },

    async signOut(route) {
      const entry = deps.settings().integrations.signIn[route];
      const stored = await read(route).catch(() => null);
      const withdrawn = stored !== null ? await withdraw(entry, stored) : false;
      await deps.vault.deleteScopedSecret('signin', route).catch(() => undefined);
      if (deps.updateSettings !== undefined) {
        await deps.updateSettings((current) => withoutSignInProvider(current, route)).catch((err: unknown) => deps.log('sign-out: settings could not be updated', err));
      }
      await record({ action: 'sign-out', status: 'signed-out', resource: `sign-in ${route}`, detail: withdrawn ? 'withdrawn-at-service' : 'forgotten-here' });
    },

    async accessToken(route) {
      try {
        const entry = deps.settings().integrations.signIn[route];
        if ((await problem(route, entry)) !== null) return null;
        const stored = await read(route);
        if (stored === null) return null;
        if (Date.parse(stored.expiresAt) - deps.now().getTime() > SIGNIN_TOKEN_MIN_LIFE_MS) return stored.accessToken;
        const running = renewing.get(route);
        if (running !== undefined) return await running;
        const run = renew(route, stored)
          .catch((err: unknown) => {
            deps.log('sign-in: renewal failed', err);
            return null;
          })
          .finally(() => renewing.delete(route));
        renewing.set(route, run);
        return await run;
      } catch (err) {
        deps.log('sign-in: no token could be read', err);
        return null;
      }
    },
  };
}
