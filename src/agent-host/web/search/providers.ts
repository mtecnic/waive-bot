import { SEARCH_ORIGINS, SNIPPET_MAX_CHARS } from '../../../shared/search';
import type { SearchProviderKind, SearchResult } from '../../../shared/search';

/**
 * The search services a bot can be pointed at. Each one is a single request
 * and a reading of the answer; pacing, quota, merging and caching sit above
 * (index.ts) and are the same for all of them.
 *
 * None of these was run against the real service in this version: the wire
 * shapes below follow each service's public documentation and are tested
 * against test/fixtures/mockSearch.ts only.
 *
 * There is no provider here that works without the owner having set it up,
 * and nothing falls back to one (the earlier projects each queried a keyless
 * public engine when the configured ones came back empty, so a search could
 * leave the machine for a service nobody had chosen).
 */

export const TITLE_MAX_CHARS = 200;
const URL_MAX_CHARS = 2048;
/** No provider is asked for more than this, whatever a caller wants. */
export const MAX_RESULTS_PER_PROVIDER = 10;
const MAX_ANSWER_BYTES = 1024 * 1024;

export type SearchFailureKind = 'rate-limited' | 'auth' | 'http' | 'network' | 'bad-answer' | 'not-set-up' | 'cancelled';

export class SearchProviderError extends Error {
  constructor(
    readonly kind: SearchFailureKind,
    /** The HTTP status, where there was one. */
    readonly status?: number,
    /** Seconds the service asked to be left alone for, from Retry-After. */
    readonly retryAfterS?: number,
  ) {
    super(kind);
    this.name = 'SearchProviderError';
  }
}

export interface SearchProviderContext {
  /** Where the service is reached: the owner's own server for SearXNG, the fixed origin otherwise (or a mock in a test build). */
  baseUrl: string;
  /** The key, or a broker handle that stands for it. Null for a service that needs none. */
  key: string | null;
  /** The plain fetch, or the broker's when `key` is a handle. */
  fetch: typeof fetch;
  signal: AbortSignal;
  /** Called with the answer's headers, whatever the status, so quota can be learned from them. */
  onHeaders?(headers: Headers): void;
}

export interface SearchProvider {
  kind: SearchProviderKind;
  /** Whether a key must be saved before the service can be asked. */
  needsKey: boolean;
  search(query: string, limit: number, ctx: SearchProviderContext): Promise<SearchResult[]>;
}

/**
 * A title or snippet as plain text on one line. It is a stranger's text: any
 * markup is dropped (Brave marks matches with <strong>), control characters
 * go, and it is cut to size, so the frame around a result cannot be broken
 * from inside and one result cannot crowd out the others.
 */
export function plainLine(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const text = value
    // Cut first: a megabyte of text must not be scanned by the expressions below.
    .slice(0, max * 8)
    .replace(/<[^>]{0,200}>/g, ' ')
    .replace(/&(amp|lt|gt|quot|#39|#x27|nbsp);/g, (_, name: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'", nbsp: ' ' })[name] ?? ' ')
    // eslint-disable-next-line no-control-regex -- control characters are exactly what is being removed
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? text.slice(0, max) : text;
}

/** One result out of whatever the service sent, or null when it has no usable web address. */
export function toResult(title: unknown, url: unknown, snippet: unknown): SearchResult | null {
  if (typeof url !== 'string' || url.length > URL_MAX_CHARS) return null;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  // A result is something a bot may go on to fetch: only web addresses, and none that carries a login.
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  const cleanTitle = plainLine(title, TITLE_MAX_CHARS);
  return { title: cleanTitle === '' ? parsed.hostname : cleanTitle, url: parsed.href, snippet: plainLine(snippet, SNIPPET_MAX_CHARS) };
}

function collect(items: unknown, limit: number, pick: (item: Record<string, unknown>) => SearchResult | null): SearchResult[] {
  if (!Array.isArray(items)) throw new SearchProviderError('bad-answer');
  const out: SearchResult[] = [];
  for (const item of items) {
    if (out.length >= limit) break;
    if (typeof item !== 'object' || item === null) continue;
    const result = pick(item as Record<string, unknown>);
    if (result !== null) out.push(result);
  }
  return out;
}

function retryAfter(headers: Headers): number | undefined {
  const raw = headers.get('retry-after');
  if (raw === null || !/^\d{1,6}$/.test(raw.trim())) return undefined;
  return Number.parseInt(raw.trim(), 10);
}

async function readJson(response: Response): Promise<unknown> {
  // The body is read as bytes with a limit: a service, or whatever answers in its place, decides nothing about memory here.
  const reader = response.body?.getReader();
  if (reader === undefined) throw new SearchProviderError('bad-answer', response.status);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new SearchProviderError('bad-answer', response.status);
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new SearchProviderError('bad-answer', response.status);
  }
}

async function ask(url: URL, init: RequestInit, ctx: SearchProviderContext): Promise<unknown> {
  let response: Response;
  try {
    // A redirect is refused: the key was meant for this address and goes nowhere else.
    response = await ctx.fetch(url, { ...init, redirect: 'error', signal: ctx.signal });
  } catch {
    throw new SearchProviderError(ctx.signal.aborted ? 'cancelled' : 'network');
  }
  try {
    ctx.onHeaders?.(response.headers);
  } catch {
    // Learning from the headers is a convenience; it never fails a search.
  }
  if (response.status === 429) {
    await response.body?.cancel().catch(() => undefined);
    throw new SearchProviderError('rate-limited', 429, retryAfter(response.headers));
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => undefined);
    throw new SearchProviderError('auth', response.status);
  }
  if (response.status < 200 || response.status >= 300) {
    await response.body?.cancel().catch(() => undefined);
    throw new SearchProviderError('http', response.status);
  }
  try {
    return await readJson(response);
  } catch (err) {
    if (err instanceof SearchProviderError) throw err;
    throw new SearchProviderError(ctx.signal.aborted ? 'cancelled' : 'network');
  }
}

/** The path of the owner's server is kept ("https://host/searx/" serves its search under it). */
function under(baseUrl: string, path: string): URL {
  const base = new URL(baseUrl);
  base.search = '';
  base.hash = '';
  base.pathname = `${base.pathname.replace(/\/+$/, '')}${path}`;
  return base;
}

const cap = (limit: number): number => Math.max(1, Math.min(MAX_RESULTS_PER_PROVIDER, Math.floor(limit)));

/** The owner's own SearXNG server. No key; its JSON output has to be switched on in the server's settings. */
export const searxngProvider: SearchProvider = {
  kind: 'searxng',
  needsKey: false,
  async search(query, limit, ctx) {
    const url = under(ctx.baseUrl, '/search');
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'json');
    const answer = await ask(url, { method: 'GET', headers: { accept: 'application/json' } }, ctx);
    const results = (answer as { results?: unknown } | null)?.results;
    return collect(results, cap(limit), (item) => toResult(item.title, item.url, item.content));
  },
};

export const braveProvider: SearchProvider = {
  kind: 'brave',
  needsKey: true,
  async search(query, limit, ctx) {
    if (ctx.key === null || ctx.key === '') throw new SearchProviderError('not-set-up');
    const url = under(ctx.baseUrl, '/res/v1/web/search');
    url.searchParams.set('q', query);
    url.searchParams.set('count', String(cap(limit)));
    const answer = await ask(url, { method: 'GET', headers: { accept: 'application/json', 'x-subscription-token': ctx.key } }, ctx);
    const results = (answer as { web?: { results?: unknown } } | null)?.web?.results;
    // No "web" part at all is how this service says "nothing found".
    if (results === undefined) return [];
    return collect(results, cap(limit), (item) => toResult(item.title, item.url, item.description));
  },
};

export const tavilyProvider: SearchProvider = {
  kind: 'tavily',
  needsKey: true,
  async search(query, limit, ctx) {
    if (ctx.key === null || ctx.key === '') throw new SearchProviderError('not-set-up');
    const url = under(ctx.baseUrl, '/search');
    const body = JSON.stringify({ query, max_results: cap(limit) });
    const answer = await ask(url, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${ctx.key}` }, body }, ctx);
    const results = (answer as { results?: unknown } | null)?.results;
    return collect(results, cap(limit), (item) => toResult(item.title, item.url, item.content));
  },
};

export const SEARCH_PROVIDERS: Readonly<Record<SearchProviderKind, SearchProvider>> = {
  searxng: searxngProvider,
  brave: braveProvider,
  tavily: tavilyProvider,
};

/** What a provider kind is called in a sentence for the owner. */
export const PROVIDER_NAMES: Readonly<Record<SearchProviderKind, string>> = {
  searxng: 'your SearXNG server',
  brave: 'Brave Search',
  tavily: 'Tavily',
};

export { SEARCH_ORIGINS };
