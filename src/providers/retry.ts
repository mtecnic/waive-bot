import { DEFAULT_LIMITS } from '../shared/budgets';
import type { ProviderError, ProviderErrorKind } from '../shared/events';
import { REAL_TIMERS } from './types';
import type { Timers } from './types';

export interface RetryPolicy {
  /** Attempts against the same model and key after the first, before moving on. */
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Fraction of the delay added or removed at random. */
  jitter: number;
  /** A server-sent Retry-After longer than this means "give up on this candidate now". */
  maxRetryAfterMs: number;
  /** Test builds only: replaces the computed schedule, one delay per attempt. */
  fixedDelaysMs?: number[];
}

/** Each wait is this many times the one before: 2 s, 8 s, then the 30 s cap. */
const BACKOFF_FACTOR = 4;
/** A server asking for less than this is still given half a second: an immediate re-send only adds to its load. */
export const MIN_RETRY_AFTER_MS = 500;

export const DEFAULT_RETRY: RetryPolicy = {
  // The same default as the owner's limit, so there is one number for "how often".
  maxRetries: DEFAULT_LIMITS.maxRetries,
  baseDelayMs: 2_000,
  maxDelayMs: 30_000,
  jitter: 0.2,
  maxRetryAfterMs: 60_000,
};

const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set(['rate_limit', 'overloaded', 'server_error', 'timeout', 'network']);

/**
 * A fault the server names is asked about once more and no further: a crash
 * on one request can be chance, the same crash twice is the request or the
 * server, and the whole back-off schedule would only keep the person waiting
 * for an answer that is not coming.
 */
export const SERVER_ERROR_RETRIES = 1;

/** How many times this kind of failure is retried at most, whatever the policy allows. */
export function retryCap(kind: ProviderErrorKind, policy: Pick<RetryPolicy, 'maxRetries'>): number {
  return kind === 'server_error' ? Math.min(SERVER_ERROR_RETRIES, policy.maxRetries) : policy.maxRetries;
}

/** Worth trying the same model again: rate limits, overload, a server fault (once), timeouts and network trouble. Nothing else. */
export function isRetryable(kind: ProviderErrorKind): boolean {
  return RETRYABLE.has(kind);
}

/**
 * How long to wait before attempt `attempt` (1-based), honouring Retry-After, or 'give-up'.
 *
 * The server's own number is used as it is, without jitter, raised to half a
 * second when smaller. A server that asks for more than the policy allows is
 * not waited on: a minute of nothing is a wait, an hour is a failure the
 * user should see (or a reason to use another model).
 */
export function retryDelay(
  error: ProviderError,
  attempt: number,
  policy: RetryPolicy,
  random: () => number = Math.random,
): number | 'give-up' {
  if (attempt < 1 || attempt > retryCap(error.kind, policy) || !isRetryable(error.kind)) return 'give-up';
  if (error.retryAfterMs !== undefined) {
    if (error.retryAfterMs > policy.maxRetryAfterMs) return 'give-up';
    return Math.max(MIN_RETRY_AFTER_MS, Math.round(error.retryAfterMs));
  }
  const fixed = policy.fixedDelaysMs;
  if (fixed !== undefined && fixed.length > 0) return fixed[Math.min(attempt, fixed.length) - 1] ?? 0;
  const base = Math.min(policy.baseDelayMs * BACKOFF_FACTOR ** (attempt - 1), policy.maxDelayMs);
  // Spread callers that failed together so they do not all come back in the same instant.
  const spread = 1 + policy.jitter * (2 * random() - 1);
  return Math.max(0, Math.round(base * spread));
}

/** Resolves true after `ms`, or false as soon as `signal` fires. Never rejects. */
export function sleepCancellable(ms: number, signal: AbortSignal, timers: Timers = REAL_TIMERS): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = (): void => {
      timers.clearTimeout(handle);
      resolve(false);
    };
    const handle = timers.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, Math.max(0, ms));
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
