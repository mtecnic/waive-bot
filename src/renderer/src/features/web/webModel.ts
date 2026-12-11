import type { SearchProviderConfig, SearchProviderKind } from '../../../../shared/search';
import type { Settings } from '../../../../shared/settings';

/**
 * What the "Search and browsing" section does to settings, as plain
 * functions: adding and removing an allowed site, adding and removing a
 * search service. No key ever passes through here: a key goes from the
 * form straight to the main process and is never part of settings.
 */

export const MAX_SEARCH_PROVIDERS = 4;
export const MAX_ALLOWED_SITES = 200;

/** Said wherever search is set up. These services were reached only as stand-ins on this machine while the app was built. */
export const SEARCH_UNTESTED_NOTE =
  'These search services were not tried for real in this version, only against stand-ins, so a service may behave differently from what is described here. Whatever a bot searches for is sent to the service you choose.';

export const KEEP_SIGNINS_NOTE =
  "When this is on, the cookies and site data of each bot's browser (which is what keeps it signed in to a site) are kept on this computer between runs of the app. When it is off, a bot's browser forgets everything when its window closes.";

export const KIND_LABELS: Readonly<Record<SearchProviderKind, string>> = {
  searxng: 'SearXNG (your own server)',
  brave: 'Brave Search',
  tavily: 'Tavily',
};

const HOST_SHAPE = /^[a-z0-9.-]+(:\d{1,5})?$/;

/**
 * A site as the owner typed it ("https://Shop.example/prices", "shop.example")
 * as it is kept: the name alone, lower case, with a port only when it is
 * not the usual one. Exactly this name is allowed; "www.shop.example" is
 * another site and has to be added by itself.
 */
export function parseSite(input: string): { ok: true; host: string } | { ok: false; message: string } {
  const typed = input.trim();
  if (typed === '') return { ok: false, message: 'Type the name of a website, for example shop.example.' };
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`);
  } catch {
    return { ok: false, message: 'That does not look like the name of a website.' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, message: 'Only ordinary websites (http or https) can be added.' };
  if (url.username !== '' || url.password !== '') return { ok: false, message: 'Leave the user name and password out; only the name of the site is kept.' };
  const name = url.hostname.toLowerCase().replace(/\.$/, '');
  const host = url.port === '' ? name : `${name}:${url.port}`;
  if (name === '' || !name.includes('.') || !HOST_SHAPE.test(host) || host.length > 253) return { ok: false, message: 'That does not look like the name of a website.' };
  return { ok: true, host };
}

export function addAllowedSite(settings: Settings, host: string): { ok: true; settings: Settings } | { ok: false; message: string } {
  const sites = settings.browser.allowedHosts;
  if (sites.includes(host)) return { ok: false, message: `${host} is already on the list.` };
  if (sites.length >= MAX_ALLOWED_SITES) return { ok: false, message: 'The list is full. Remove a site first.' };
  return { ok: true, settings: { ...settings, browser: { ...settings.browser, allowedHosts: [...sites, host] } } };
}

export function removeAllowedSite(settings: Settings, host: string): Settings {
  return { ...settings, browser: { ...settings.browser, allowedHosts: settings.browser.allowedHosts.filter((entry) => entry !== host) } };
}

export function setKeepSignIns(settings: Settings, on: boolean): Settings {
  return { ...settings, browser: { ...settings.browser, keepSignIns: on } };
}

/** An id nobody else has: the kind, then the kind with a number. Short, lower case, and never changed afterwards (a key is filed under it). */
export function newProviderId(kind: SearchProviderKind, existing: readonly SearchProviderConfig[]): string {
  const taken = new Set(existing.map((provider) => provider.id));
  if (!taken.has(kind)) return kind;
  for (let n = 2; n < 100; n += 1) if (!taken.has(`${kind}-${n}`)) return `${kind}-${n}`;
  return `${kind}-${Date.now().toString(36)}`.slice(0, 24);
}

export interface ProviderForm {
  kind: SearchProviderKind;
  /** The address of the owner's SearXNG server. Not used for the other kinds. */
  url: string;
  /** Held only until it is handed to the main process. Not used for SearXNG. */
  key: string;
}

export type ProviderCheck = { ok: true; provider: SearchProviderConfig } | { ok: false; message: string };

/** What the form holds, as a provider entry (without the key, which is never part of one), or what is wrong with it. */
export function buildProvider(form: ProviderForm, existing: readonly SearchProviderConfig[]): ProviderCheck {
  if (existing.length >= MAX_SEARCH_PROVIDERS) return { ok: false, message: `At most ${MAX_SEARCH_PROVIDERS} search services can be set up. Remove one first.` };
  const id = newProviderId(form.kind, existing);
  if (form.kind === 'searxng') {
    const typed = form.url.trim();
    if (typed === '') return { ok: false, message: 'Type the address of your SearXNG server, for example https://search.example.' };
    let url: URL;
    try {
      url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`);
    } catch {
      return { ok: false, message: 'That does not look like a web address.' };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, message: 'The address has to start with https:// or http://.' };
    if (url.username !== '' || url.password !== '') return { ok: false, message: 'Leave the user name and password out of the address.' };
    url.hash = '';
    url.search = '';
    return { ok: true, provider: { id, kind: 'searxng', label: `SearXNG at ${url.host}`.slice(0, 80), enabled: true, baseUrl: url.href } };
  }
  const key = form.key.trim();
  if (key === '') return { ok: false, message: 'Paste the key the service gave you.' };
  if (key.length > 512 || /\s/.test(key)) return { ok: false, message: 'That does not look like a key: it is too long or has spaces in it.' };
  return { ok: true, provider: { id, kind: form.kind, label: KIND_LABELS[form.kind], enabled: true } };
}

export function addProvider(settings: Settings, provider: SearchProviderConfig): Settings {
  return { ...settings, search: { ...settings.search, providers: [...settings.search.providers, provider] } };
}

export function removeProvider(settings: Settings, id: string): Settings {
  return { ...settings, search: { ...settings.search, providers: settings.search.providers.filter((provider) => provider.id !== id) } };
}

export function setProviderEnabled(settings: Settings, id: string, enabled: boolean): Settings {
  return { ...settings, search: { ...settings.search, providers: settings.search.providers.map((provider) => (provider.id === id ? { ...provider, enabled } : provider)) } };
}

/** Where a provider sends searches, in a few words for its row. */
export function providerWhere(provider: SearchProviderConfig): string {
  if (provider.kind !== 'searxng') return provider.kind === 'brave' ? 'api.search.brave.com' : 'api.tavily.com';
  try {
    return new URL(provider.baseUrl ?? '').host;
  } catch {
    return 'your server';
  }
}
