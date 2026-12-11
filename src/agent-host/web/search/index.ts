import { isBrokerHandle } from '../../../shared/broker';
import type { HostTestOverrides } from '../../../shared/ipc';
import { searchOrigin, SNIPPET_MAX_CHARS } from '../../../shared/search';
import type { SearchProviderConfig, SearchResult, SearchTestResult } from '../../../shared/search';
import type { Settings } from '../../../shared/settings';
import type { Timers } from '../../../providers/types';
import type { Log, SearchService } from '../../contracts';
import { createAvailability, createSearchCache, normaliseQuery } from './cache';
import { createPacer, createQuota } from './pacing';
import { MAX_RESULTS_PER_PROVIDER, PROVIDER_NAMES, SEARCH_PROVIDERS, SearchProviderError } from './providers';
import type { SearchFailureKind, SearchProvider } from './providers';

export interface SearchServiceDeps {
  settings(): Settings;
  /** A provider's key, or a broker handle for it. Null when none is saved. */
  resolveKey(providerId: string, via?: 'broker'): Promise<string | null>;
  fetch: typeof fetch;
  /** Requests made by the main process, which swaps a handle for the key. Absent until the broker is switched on. */
  brokerFetch?: typeof fetch;
  /** Test builds only: mock servers per provider kind. */
  apiBases?: HostTestOverrides['searchApiBases'];
  audit(entry: { botId?: string; action: string; status: string; resource?: string; detail?: string }): void;
  timers: Timers;
  now(): Date;
  log: Log;
  /** Tests only: other providers than the built-in three. */
  providers?: Readonly<Record<string, SearchProvider>>;
}

/** How long one service gets to answer one search. */
const PROVIDER_TIMEOUT_MS = 10_000;
/** What is asked of every service and kept, whatever one caller wanted, so the kept answer serves the next caller too. */
const MERGED_MAX = MAX_RESULTS_PER_PROVIDER;
const QUERY_MAX_CHARS = 400;
/** One fixed, harmless query for "try it". Nothing of the owner's is in it. */
export const TEST_QUERY = 'weather today';

/** Parameters that say where a visitor came from and nothing about which page it is. */
const TRACKING_PARAM = /^(utm_|fbclid$|gclid$|mc_|ref$|ref_src$)/i;

/**
 * What makes two results the same page. Services disagree about one page in
 * small ways (http or https, a leading "www.", a slash at the end, a
 * fragment), and compared as plain text one page would take two places in a
 * short list.
 *
 * The query string is kept on purpose: on many sites it is what names the
 * page ("?id=", "?v=", "?page="), and dropping it would fold different pages
 * into one. Only parameters that track where a visitor came from are left
 * out.
 */
export function dedupeKey(url: string): string {
  try {
    const u = new URL(url);
    for (const name of [...u.searchParams.keys()]) {
      if (TRACKING_PARAM.test(name)) u.searchParams.delete(name);
    }
    const query = u.searchParams.toString();
    const port = u.port === '' ? '' : `:${u.port}`;
    return `${u.hostname.toLowerCase().replace(/^www\./, '')}${port}${u.pathname.replace(/\/+$/, '')}${query === '' ? '' : `?${query}`}`.toLowerCase();
  } catch {
    return url
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .replace(/#.*$/, '')
      .replace(/\/+$/, '');
  }
}

/**
 * One ranked list from several services' lists.
 *
 * 1. Agreement leads. A page that more than one service returned on its own
 *    is the best sign of relevance there is for free, so those come first.
 * 2. The rest are taken in turn, one from each service, never all of one
 *    and then all of the next: otherwise whichever service was asked first
 *    fills every place.
 *
 * A page counts against every service that returned it, so a shared page
 * costs each of them a place and not only the first. Where two services
 * describe the same page the longer description is kept, because that is
 * what the model has to reason from.
 */
export function mergeResults(lists: readonly (readonly SearchResult[])[], limit: number): SearchResult[] {
  const seen = new Map<string, { result: SearchResult; foundBy: number }>();
  const order: string[][] = [];
  for (const list of lists) {
    const keys: string[] = [];
    const inThisList = new Set<string>();
    for (const item of list) {
      const key = dedupeKey(item.url);
      if (key === '') continue;
      keys.push(key);
      const existing = seen.get(key);
      if (existing === undefined) {
        seen.set(key, { result: { title: item.title, url: item.url, snippet: item.snippet }, foundBy: 1 });
        inThisList.add(key);
        continue;
      }
      // One service listing a page twice is not two services agreeing.
      if (!inThisList.has(key)) {
        existing.foundBy += 1;
        inThisList.add(key);
      }
      if (item.snippet.length > existing.result.snippet.length) existing.result.snippet = item.snippet;
    }
    order.push(keys);
  }
  const ranked: string[] = [];
  for (const [key, entry] of seen) if (entry.foundBy > 1) ranked.push(key);
  const taken = new Set(ranked);
  const depth = Math.max(0, ...order.map((keys) => keys.length));
  for (let i = 0; i < depth; i += 1) {
    for (const keys of order) {
      const key = keys[i];
      if (key === undefined || taken.has(key)) continue;
      taken.add(key);
      ranked.push(key);
    }
  }
  const out: SearchResult[] = [];
  for (const key of ranked) {
    if (out.length >= Math.max(0, limit)) break;
    const entry = seen.get(key);
    if (entry === undefined) continue;
    out.push({ title: entry.result.title, url: entry.result.url, snippet: entry.result.snippet.slice(0, SNIPPET_MAX_CHARS) });
  }
  return out;
}

type Skip = 'paused-rate-limited' | 'paused-failing' | 'quota' | 'busy';
type Attempt = { id: string; outcome: 'ok'; results: SearchResult[] } | { id: string; outcome: 'failed'; kind: SearchFailureKind; status?: number } | { id: string; outcome: 'skipped'; why: Skip };

const NOT_SET_UP = 'No search service is set up. Tell the user that web search has to be set up in the app first; do not try again.';
const RATE_LIMITED = 'The search service is asking to slow down. Wait a few seconds before searching again; this does not mean there is nothing to find.';
const ALL_FAILED = 'The search service could not be reached or did not answer properly. Try once more later, or say in your reply that the search could not be done.';

/**
 * Web search through the services the owner added (SearXNG, Brave, Tavily).
 * Nothing is asked by default: with no service switched on, `configured` is
 * false, the tool is not offered, and a search made anyway is refused
 * before any request. There is no built-in fallback.
 *
 * One instance serves the whole process, so the spacing, the learned quota,
 * the kept answers and the "leave it alone for a while" marks are shared by
 * every bot and conversation.
 *
 * Tested against stand-in servers only; no real search service was reached.
 */
export function createSearchService(deps: SearchServiceDeps): SearchService {
  const pacer = createPacer(deps.timers);
  const quota = createQuota(deps.timers);
  const cache = createSearchCache(deps.timers);
  const availability = createAvailability(deps.timers);
  const inFlight = new Map<string, Promise<{ attempts: Attempt[]; results: SearchResult[]; providers: string[] }>>();
  const providerOf = (kind: string): SearchProvider | undefined => deps.providers?.[kind] ?? SEARCH_PROVIDERS[kind as keyof typeof SEARCH_PROVIDERS];

  /** Where a provider is really reached: its own origin, or the mock that stands for it in a test build. */
  const baseOf = (provider: SearchProviderConfig): string | null => {
    const stand = deps.apiBases?.[provider.kind];
    if (stand !== undefined) return stand;
    if (provider.kind === 'searxng') return searchOrigin(provider) === null ? null : (provider.baseUrl ?? null);
    return searchOrigin(provider);
  };

  const enabled = (): SearchProviderConfig[] => {
    let providers: SearchProviderConfig[];
    try {
      providers = deps.settings().search.providers;
    } catch {
      return [];
    }
    return providers.filter((provider) => provider.enabled && baseOf(provider) !== null && providerOf(provider.kind) !== undefined);
  };

  /** One request to one service, with everything learned from it recorded. Never throws. */
  const askOne = async (config: SearchProviderConfig, query: string, signal: AbortSignal, options: { ignorePause: boolean }): Promise<Attempt> => {
    const provider = providerOf(config.kind);
    const base = baseOf(config);
    if (provider === undefined || base === null) return { id: config.id, outcome: 'failed', kind: 'not-set-up' };
    if (!options.ignorePause) {
      const paused = availability.paused(config.id);
      if (paused !== null) return { id: config.id, outcome: 'skipped', why: paused === 'rate-limited' ? 'paused-rate-limited' : 'paused-failing' };
    }
    // Spaced per service, not per entry: two entries for one service share its one-a-second allowance.
    let origin: string;
    try {
      origin = new URL(base).origin;
    } catch {
      return { id: config.id, outcome: 'failed', kind: 'not-set-up' };
    }
    if (!(await pacer.claim(`${config.kind}|${origin}`, signal))) {
      return signal.aborted ? { id: config.id, outcome: 'failed', kind: 'cancelled' } : { id: config.id, outcome: 'skipped', why: 'busy' };
    }
    if (!quota.allows(config.id)) return { id: config.id, outcome: 'skipped', why: 'quota' };

    let key: string | null = null;
    let doFetch = deps.fetch;
    if (provider.needsKey) {
      try {
        key = await deps.resolveKey(config.id, deps.brokerFetch !== undefined ? 'broker' : undefined);
      } catch {
        key = null;
      }
      if (key === null || key === '') return { id: config.id, outcome: 'failed', kind: 'not-set-up' };
      if (isBrokerHandle(key)) {
        // A handle is worth nothing on an ordinary request; without the broker's fetch there is no way to use it.
        if (deps.brokerFetch === undefined) return { id: config.id, outcome: 'failed', kind: 'not-set-up' };
        doFetch = deps.brokerFetch;
      }
    }
    const limit = AbortSignal.any([signal, AbortSignal.timeout(PROVIDER_TIMEOUT_MS)]);
    try {
      const results = await provider.search(query, MERGED_MAX, { baseUrl: base, key, fetch: doFetch, signal: limit, onHeaders: (headers) => quota.note(config.id, headers) });
      availability.success(config.id);
      return { id: config.id, outcome: 'ok', results };
    } catch (err) {
      const failure = err instanceof SearchProviderError ? err : new SearchProviderError('network');
      if (failure.kind === 'cancelled' && signal.aborted) return { id: config.id, outcome: 'failed', kind: 'cancelled' };
      if (failure.kind === 'rate-limited') availability.rateLimited(config.id, failure.retryAfterS);
      else availability.failure(config.id);
      if (!(err instanceof SearchProviderError)) deps.log('a search provider failed unexpectedly', err);
      return { id: config.id, outcome: 'failed', kind: failure.kind === 'cancelled' ? 'network' : failure.kind, ...(failure.status !== undefined ? { status: failure.status } : {}) };
    }
  };

  const audit = (entry: Parameters<SearchServiceDeps['audit']>[0]): void => {
    try {
      deps.audit(entry);
    } catch {
      // Recording must not break the work.
    }
  };

  return {
    configured: () => enabled().length > 0,

    async search(query, opts) {
      const providers = enabled();
      // Checked before anything else: with no service chosen by the owner, no request of any kind is made.
      if (providers.length === 0) return { ok: false, message: NOT_SET_UP };
      const asked = query.trim().slice(0, QUERY_MAX_CHARS);
      if (asked === '') return { ok: false, message: 'There was nothing to search for. Give a few words that describe what you are looking for.' };
      if (opts.signal.aborted) return { ok: false, message: 'Stopped.' };
      const limit = Math.max(1, Math.min(MERGED_MAX, Math.floor(opts.limit)));
      // Which services are switched on is part of the key, so adding or removing one is not answered from before.
      const cacheKey = `${providers.map((provider) => `${provider.id}:${baseOf(provider) ?? ''}`).join(',')}\n${normaliseQuery(asked)}`;
      const names = providers.map((provider) => provider.id).join(', ');

      const kept = cache.get(cacheKey);
      if (kept !== undefined) {
        audit({ botId: opts.botId, action: 'search', status: 'from-cache', resource: kept.providers.join(', '), detail: `${Math.min(limit, kept.results.length)} results` });
        return { ok: true, results: kept.results.slice(0, limit), providers: kept.providers };
      }

      // The same question asked twice at once (parallel tool calls) is one round of requests.
      let round = inFlight.get(cacheKey);
      if (round === undefined) {
        round = (async () => {
          // Side by side, so several services cost the slowest of them and not the sum.
          const attempts = await Promise.all(providers.map((provider) => askOne(provider, asked, opts.signal, { ignorePause: false })));
          const answered = attempts.filter((attempt): attempt is Extract<Attempt, { outcome: 'ok' }> => attempt.outcome === 'ok');
          const results = mergeResults(answered.map((attempt) => attempt.results), MERGED_MAX);
          const contributors = answered.filter((attempt) => attempt.results.length > 0).map((attempt) => attempt.id);
          // An empty answer is kept only when every service really answered: a skipped or failed one may know more next time.
          if (answered.length === attempts.length || results.length > 0) cache.set(cacheKey, { results, providers: contributors });
          return { attempts, results, providers: contributors };
        })().finally(() => inFlight.delete(cacheKey));
        inFlight.set(cacheKey, round);
      }
      const { attempts, results, providers: contributors } = await round;

      if (results.length > 0) {
        audit({ botId: opts.botId, action: 'search', status: 'ok', resource: contributors.join(', '), detail: `${Math.min(limit, results.length)} results` });
        return { ok: true, results: results.slice(0, limit), providers: contributors };
      }
      if (opts.signal.aborted) return { ok: false, message: 'Stopped.' };
      const limited = attempts.some((attempt) => (attempt.outcome === 'failed' && attempt.kind === 'rate-limited') || (attempt.outcome === 'skipped' && attempt.why !== 'paused-failing'));
      const answeredEmpty = attempts.some((attempt) => attempt.outcome === 'ok');
      if (answeredEmpty && !limited) {
        // Really nothing found, as far as the services that answered know.
        audit({ botId: opts.botId, action: 'search', status: 'ok', resource: names, detail: '0 results' });
        return { ok: true, results: [], providers: [] };
      }
      // "Slow down" is told apart from "nothing found", so the model waits instead of concluding the topic has no sources.
      if (limited) {
        audit({ botId: opts.botId, action: 'search', status: 'rate-limited', resource: names });
        return { ok: false, message: RATE_LIMITED };
      }
      const noKey = attempts.every((attempt) => attempt.outcome === 'failed' && (attempt.kind === 'not-set-up' || attempt.kind === 'auth'));
      audit({ botId: opts.botId, action: 'search', status: 'failed', resource: names, detail: attempts.map((attempt) => (attempt.outcome === 'failed' ? attempt.kind : attempt.outcome)).join(', ') });
      return { ok: false, message: noKey ? 'The search service refused the saved key, or no key is saved for it. Tell the user to check the search service in the app; do not try again.' : ALL_FAILED };
    },

    async test(providerId): Promise<SearchTestResult> {
      let config: SearchProviderConfig | undefined;
      try {
        config = deps.settings().search.providers.find((provider) => provider.id === providerId);
      } catch {
        config = undefined;
      }
      if (config === undefined) return { ok: false, message: 'That search service is no longer in the list.' };
      const name = PROVIDER_NAMES[config.kind];
      if (baseOf(config) === null) return { ok: false, message: 'The address of the server could not be read. Check that it starts with https:// or http://.' };
      // The owner asked, so a pause is not a reason to stay silent; the spacing still holds.
      const attempt = await askOne(config, TEST_QUERY, AbortSignal.timeout(PROVIDER_TIMEOUT_MS + 2000), { ignorePause: true });
      audit({ action: 'search-test', status: attempt.outcome === 'ok' ? 'ok' : 'failed', resource: config.id });
      if (attempt.outcome === 'ok') {
        const count = attempt.results.length;
        return count > 0
          ? { ok: true, message: `It works: ${name} answered with ${count} ${count === 1 ? 'result' : 'results'}.`, results: count }
          : { ok: true, message: `${name[0]?.toUpperCase() ?? ''}${name.slice(1)} answered, but found nothing for the test search.`, results: 0 };
      }
      if (attempt.outcome === 'skipped') {
        return { ok: false, message: attempt.why === 'quota' ? 'The allowance for this service is used up for now, so it was not asked.' : 'Another search is using this service right now. Try again in a few seconds.' };
      }
      switch (attempt.kind) {
        case 'not-set-up':
          return { ok: false, message: 'No key is saved for this service yet.' };
        case 'auth':
          return config.kind === 'searxng'
            ? { ok: false, message: 'Your server refused the request. On a SearXNG server the "json" format has to be switched on in its settings before an app can search through it.' }
            : { ok: false, message: 'The service did not accept the key. Check that it was copied whole and is still valid.' };
        case 'rate-limited':
          return { ok: false, message: 'The service answered, but says too many searches were made. The key works; try again later.' };
        case 'http':
          return { ok: false, message: `The service answered with an error${attempt.status !== undefined ? ` (${attempt.status})` : ''}. Check the address.` };
        case 'bad-answer':
          return config.kind === 'searxng'
            ? { ok: false, message: 'Something answered at that address, but not in the form a SearXNG server uses. Check the address, and that the "json" format is switched on in the server\'s settings.' }
            : { ok: false, message: 'The service answered in a form this app does not understand.' };
        default:
          return { ok: false, message: 'The service could not be reached. Check the address and your internet connection.' };
      }
    },
  };
}
