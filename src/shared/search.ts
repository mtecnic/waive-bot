import { z } from 'zod';
import { ID_PATTERN } from './ids';

/**
 * Contract for web search. There is no built-in provider and no default:
 * search is offered to a bot only once the owner has added one. A key for a
 * provider lives in the vault. Results are text from strangers: data.
 */
export const SearchProviderKind = z.enum(['searxng', 'brave', 'tavily']);
export type SearchProviderKind = z.infer<typeof SearchProviderKind>;

export const SearchProviderConfig = z
  .object({
    id: z.string().regex(ID_PATTERN).max(24),
    kind: SearchProviderKind,
    label: z.string().min(1).max(80),
    enabled: z.boolean().default(true),
    /** The owner's own SearXNG server. The two hosted kinds have a fixed address. */
    baseUrl: z.string().url().max(2048).optional(),
  })
  .refine((provider) => provider.kind !== 'searxng' || provider.baseUrl !== undefined, { message: 'A SearXNG provider needs the address of the server.', path: ['baseUrl'] });
export type SearchProviderConfig = z.infer<typeof SearchProviderConfig>;

export const SearchSettings = z.object({
  providers: z.array(SearchProviderConfig).max(4).default([]),
});
export type SearchSettings = z.infer<typeof SearchSettings>;

export interface SearchResult {
  title: string;
  url: string;
  /** At most SNIPPET_MAX_CHARS characters. */
  snippet: string;
}

/** Where a hosted provider's key may be sent. Also the origin its vault entry is bound to. */
export const SEARCH_ORIGINS: Readonly<Record<Exclude<SearchProviderKind, 'searxng'>, string>> = {
  brave: 'https://api.search.brave.com',
  tavily: 'https://api.tavily.com',
};

export const SNIPPET_MAX_CHARS = 300;

/** The origin a provider is reached at, or null when its address cannot be read. */
export function searchOrigin(provider: Pick<SearchProviderConfig, 'kind' | 'baseUrl'>): string | null {
  if (provider.kind !== 'searxng') return SEARCH_ORIGINS[provider.kind];
  try {
    const origin = new URL(provider.baseUrl ?? '').origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

export interface SearchTestResult {
  ok: boolean;
  /** Plain words: what happened. */
  message: string;
  results?: number;
}
