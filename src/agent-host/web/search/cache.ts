import type { Timers } from '../../../providers/types';
import type { SearchResult } from '../../../shared/search';

export const CACHE_TTL_MS = 15 * 60 * 1000;
export const CACHE_MAX_ENTRIES = 200;
/** Failures in a row after which a service is left alone for a while. */
export const FAILURES_BEFORE_PAUSE = 5;
export const PAUSE_AFTER_FAILURES_MS = 5 * 60 * 1000;
export const DEFAULT_RATE_LIMIT_PAUSE_MS = 60 * 1000;
const MAX_RATE_LIMIT_PAUSE_MS = 60 * 60 * 1000;

/** The same search, however it was typed: case, and runs of spaces, do not make a new one. */
export function normaliseQuery(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, ' ');
}

export interface CachedSearch {
  results: SearchResult[];
  providers: string[];
}

export interface SearchCache {
  get(key: string): CachedSearch | undefined;
  set(key: string, value: CachedSearch): void;
  clear(): void;
  size(): number;
}

/**
 * Recent answers, so a bot that asks the same thing twice in one piece of
 * work does not spend the owner's quota twice. Bounded both ways: an answer
 * is forgotten after a quarter of an hour, and the oldest goes when there
 * are too many. Kept in memory only; nothing about what was searched for is
 * written to disk here.
 */
export function createSearchCache(timers: Timers, options: { ttlMs?: number; maxEntries?: number } = {}): SearchCache {
  const ttl = options.ttlMs ?? CACHE_TTL_MS;
  const max = options.maxEntries ?? CACHE_MAX_ENTRIES;
  // A Map keeps insertion order, so its first key is always the oldest entry.
  const entries = new Map<string, { at: number; value: CachedSearch }>();
  return {
    get(key) {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      if (timers.now() - entry.at >= ttl) {
        entries.delete(key);
        return undefined;
      }
      // A copy: a caller that trims its list must not trim the kept one.
      return { results: entry.value.results.map((result) => ({ ...result })), providers: [...entry.value.providers] };
    },
    set(key, value) {
      entries.delete(key);
      entries.set(key, { at: timers.now(), value: { results: value.results.map((result) => ({ ...result })), providers: [...value.providers] } });
      while (entries.size > max) {
        const oldest = entries.keys().next();
        if (oldest.done === true) break;
        entries.delete(oldest.value);
      }
    },
    clear: () => entries.clear(),
    size: () => entries.size,
  };
}

export interface Availability {
  /** Why a service is being left alone right now, or null when it may be asked. */
  paused(id: string): 'rate-limited' | 'failing' | null;
  success(id: string): void;
  failure(id: string): void;
  rateLimited(id: string, retryAfterS?: number): void;
  forget(id: string): void;
}

/**
 * Remembers which services are not answering, so a search does not wait on
 * one that just refused. The earlier project's version stopped asking a
 * service after five failures and never asked it again, because only a
 * success could clear the count and a service that is not asked cannot
 * succeed. Here every pause has an end, after which the service gets one
 * more try.
 */
export function createAvailability(timers: Timers): Availability {
  const states = new Map<string, { failures: number; pausedUntil: number; why: 'rate-limited' | 'failing' | null }>();
  const stateOf = (id: string) => {
    let state = states.get(id);
    if (state === undefined) {
      state = { failures: 0, pausedUntil: 0, why: null };
      states.set(id, state);
    }
    return state;
  };
  return {
    paused(id) {
      const state = states.get(id);
      if (state === undefined || state.why === null) return null;
      if (timers.now() >= state.pausedUntil) {
        // The pause is over. One failure from here pauses it again; one success clears it.
        state.why = null;
        state.failures = Math.max(0, FAILURES_BEFORE_PAUSE - 1);
        return null;
      }
      return state.why;
    },
    success(id) {
      const state = stateOf(id);
      state.failures = 0;
      state.why = null;
      state.pausedUntil = 0;
    },
    failure(id) {
      const state = stateOf(id);
      state.failures += 1;
      if (state.failures >= FAILURES_BEFORE_PAUSE) {
        state.why = 'failing';
        state.pausedUntil = timers.now() + PAUSE_AFTER_FAILURES_MS;
      }
    },
    rateLimited(id, retryAfterS) {
      const state = stateOf(id);
      const asked = retryAfterS !== undefined && retryAfterS > 0 ? retryAfterS * 1000 : DEFAULT_RATE_LIMIT_PAUSE_MS;
      state.why = 'rate-limited';
      state.pausedUntil = timers.now() + Math.min(MAX_RATE_LIMIT_PAUSE_MS, Math.max(1000, asked));
    },
    forget: (id) => void states.delete(id),
  };
}
