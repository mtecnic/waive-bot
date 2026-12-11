import { ProviderConfig } from '../../../../shared/settings';
import type { Settings } from '../../../../shared/settings';
import { isForbiddenSignInHost, signInConfigured, SignInRouteSettings } from '../../../../shared/signin';
import type { SignInStatus } from '../../../../shared/signin';

/**
 * What the "Sign in with ChatGPT" panel does to settings, as plain
 * functions. No token ever passes through here: the sign-in happens in the
 * system browser, started by the main process, and this page only learns
 * "signed in" or "not".
 */

export const SIGNIN_COPY = {
  title: 'Sign in with ChatGPT',
  intro:
    'Use a ChatGPT subscription in place of an API key. This works only through OpenAI\'s own sign-in programme for apps, and only with the details that programme gives you when you enrol. The app has none of its own built in.',
  needs:
    'What you need: your own enrolment in OpenAI\'s sign-in programme, and from it a client id, the address of the sign-in page, the token address and the address model requests go to. Without them this stays off.',
  off: 'This is off until you fill in the details below and switch it on. An API key works for every provider and needs none of this.',
  untested:
    'Not tried against the real programme: nobody building this app was enrolled, so the sign-in was tested against a stand-in only. Expect to adjust the details you enter.',
  others: 'There is no sign-in like this for Claude, Gemini or Grok subscriptions, and one cannot be set up here: their addresses are refused. Use an API key for those.',
  secrets: 'After signing in, the sign-in itself is kept in the app\'s protected store. It is never shown here, never written to settings and never given to a bot.',
  resign: 'Saving changed details ends the current sign-in. Sign in again afterwards.',
} as const;

export interface SignInForm {
  enabled: boolean;
  clientId: string;
  authUrl: string;
  tokenUrl: string;
  apiBaseUrl: string;
  revokeUrl: string;
  adapter: 'openai-responses' | 'openai-chat';
  scopes: string;
}

export function formFromSettings(settings: Settings): SignInForm {
  const route = settings.integrations.signIn.chatgpt;
  return {
    enabled: route.enabled,
    clientId: route.clientId ?? '',
    authUrl: route.authUrl ?? '',
    tokenUrl: route.tokenUrl ?? '',
    apiBaseUrl: route.apiBaseUrl ?? '',
    revokeUrl: route.revokeUrl ?? '',
    adapter: route.adapter,
    scopes: route.scopes.join(' '),
  };
}

const FIELD_NAMES: Record<string, string> = { authUrl: 'The sign-in page', tokenUrl: 'The token address', apiBaseUrl: 'The address for model requests', revokeUrl: 'The sign-out address' };

export type RouteResult = { ok: true; route: SignInRouteSettings } | { ok: false; message: string };

/** The route as typed, checked. An empty box means "not set"; a forbidden or unencrypted address gets its own sentence. */
export function routeFromForm(form: SignInForm): RouteResult {
  const text = (value: string): string | undefined => (value.trim() === '' ? undefined : value.trim());
  for (const field of ['authUrl', 'tokenUrl', 'apiBaseUrl', 'revokeUrl'] as const) {
    const value = text(form[field]);
    if (value === undefined) continue;
    let host: string;
    try {
      host = new URL(value).hostname;
    } catch {
      return { ok: false, message: `${FIELD_NAMES[field] ?? 'An address'} is not a complete address. It has to start with https://` };
    }
    if (isForbiddenSignInHost(host)) return { ok: false, message: 'Signing in with a subscription is not available for that service. Use an API key for it instead.' };
  }
  const scopes = form.scopes.split(/[\s,]+/).filter((scope) => scope !== '');
  if (scopes.length > 20) return { ok: false, message: 'That is too many permissions to ask for (20 at most).' };
  const parsed = SignInRouteSettings.safeParse({
    enabled: form.enabled,
    clientId: text(form.clientId),
    authUrl: text(form.authUrl),
    tokenUrl: text(form.tokenUrl),
    apiBaseUrl: text(form.apiBaseUrl),
    revokeUrl: text(form.revokeUrl),
    adapter: form.adapter,
    scopes,
  });
  if (!parsed.success) {
    const field = String(parsed.error.issues[0]?.path[0] ?? '');
    if (field === 'clientId') return { ok: false, message: 'That client id is too long.' };
    return { ok: false, message: `${FIELD_NAMES[field] ?? 'One of the addresses'} cannot be used. It has to start with https://` };
  }
  if (parsed.data.enabled && !signInConfigured(parsed.data)) {
    return { ok: false, message: 'To switch this on, fill in the client id, the sign-in page, the token address and the address for model requests.' };
  }
  return { ok: true, route: parsed.data };
}

/** Settings without the provider entry that uses the sign-in, and without the roles that pointed at it. */
export function withoutSignInProvider(settings: Settings): Settings {
  const gone = settings.providers.filter((provider) => provider.signIn === 'chatgpt').map((provider) => provider.id);
  if (gone.length === 0) return settings;
  const roles = Object.fromEntries(Object.entries(settings.roles).filter(([, ref]) => ref === undefined || !gone.some((id) => ref.startsWith(`${id}/`)))) as Settings['roles'];
  return { ...settings, providers: settings.providers.filter((provider) => provider.signIn !== 'chatgpt'), roles };
}

/**
 * Settings with the one provider entry that uses the sign-in. The main
 * process adds it itself after a sign-in; this is the same entry, for a
 * build in which it did not. Null when the id is taken by another provider
 * or the route has no address for model requests.
 */
export function withSignInProvider(settings: Settings): Settings | null {
  const route = settings.integrations.signIn.chatgpt;
  if (route.apiBaseUrl === undefined) return null;
  const existing = settings.providers.find((provider) => provider.id === 'chatgpt');
  if (existing !== undefined && existing.signIn !== 'chatgpt') return null;
  const provider = ProviderConfig.parse({
    ...(existing ?? { id: 'chatgpt', label: 'ChatGPT (signed in)', local: false, location: 'online' }),
    adapter: route.adapter,
    baseUrl: route.apiBaseUrl,
    auth: 'bearer',
    extraKeyIds: [],
    signIn: 'chatgpt',
  });
  return { ...settings, providers: existing !== undefined ? settings.providers.map((entry) => (entry.id === 'chatgpt' ? provider : entry)) : [...settings.providers, provider] };
}

/**
 * Settings with the route as typed. A provider entry that used the sign-in
 * is taken out whenever anything the sign-in depends on changed: the saved
 * sign-in is no longer released for the new details, and an entry pointing
 * at the old address would not be accepted as settings at all.
 */
export function withRoute(settings: Settings, route: SignInRouteSettings): Settings {
  const before = settings.integrations.signIn.chatgpt;
  const same =
    before.enabled === route.enabled && before.clientId === route.clientId && before.authUrl === route.authUrl && before.tokenUrl === route.tokenUrl && before.apiBaseUrl === route.apiBaseUrl && before.revokeUrl === route.revokeUrl && before.adapter === route.adapter;
  const base = same ? settings : withoutSignInProvider(settings);
  return { ...base, integrations: { ...base.integrations, signIn: { ...base.integrations.signIn, chatgpt: route } } };
}

/** The status line. `status` is null until main has answered. */
export function statusText(status: SignInStatus | null): string {
  if (status === null) return 'Checking…';
  if (!status.configured) return `Off. ${status.disabledReason ?? 'This sign-in is not set up.'}`;
  if (!status.signedIn) return 'Ready. You are not signed in.';
  return 'Signed in. Models from this sign-in can be chosen in Settings, under the provider "ChatGPT (signed in)".';
}
