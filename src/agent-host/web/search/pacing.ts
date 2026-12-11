import type { Timers } from '../../../providers/types';

/**
 * Spacing and quota for calls to one search service.
 *
 * The agent loop runs tool calls side by side, so a turn that searches three
 * things used to reach the service three times in the same second and be
 * refused (a free plan allows about one request a second). Calls to one
 * service are therefore spaced out for the whole process, across every bot
 * and conversation. A caller that would wait too long does not queue: it
 * leaves that service out of this one search, because a narrower answer now
 * is better than a complete one several seconds later.
 */
export const MIN_INTERVAL_MS = 1100;
export const MAX_WAIT_MS = 1500;
/** Calls that may be made straight away after a quiet spell, before the learned pace applies. */
export const QUOTA_BURST = 25;

export interface Pacer {
  /**
   * Claims the next slot for a service and waits for it. False when the slot
   * is further away than a caller should wait, or the wait was cancelled; no
   * slot is used up then.
   */
  claim(id: string, signal?: AbortSignal): Promise<boolean>;
}

export function createPacer(timers: Timers, options: { minIntervalMs?: number; maxWaitMs?: number } = {}): Pacer {
  const minInterval = options.minIntervalMs ?? MIN_INTERVAL_MS;
  const maxWait = options.maxWaitMs ?? MAX_WAIT_MS;
  const nextSlot = new Map<string, number>();
  return {
    claim(id, signal) {
      // The slot is taken here, in one step with no await before it, which is what the lock was for:
      // two callers can never be handed the same moment.
      const now = timers.now();
      const slot = Math.max(now, nextSlot.get(id) ?? 0);
      const wait = slot - now;
      if (wait > maxWait) return Promise.resolve(false);
      if (signal?.aborted === true) return Promise.resolve(false);
      nextSlot.set(id, slot + minInterval);
      if (wait <= 0) return Promise.resolve(true);
      // The waiting happens outside the claim, so callers queue on time and not on each other.
      return new Promise<boolean>((resolve) => {
        const onAbort = (): void => {
          timers.clearTimeout(handle);
          resolve(false);
        };
        const handle = timers.setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve(true);
        }, wait);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}

/**
 * The last figure of a header such as "1, 1999": services that count per
 * second and per month send both, the longer window last, and only that one
 * matters for not running dry. A header with one figure is that figure.
 */
function lastFigure(value: string | null): number | undefined {
  if (value === null) return undefined;
  const parts = value.split(',');
  const last = (parts[parts.length - 1] ?? '').trim();
  if (!/^\d{1,12}$/.test(last)) return undefined;
  return Number.parseInt(last, 10);
}

export interface Quota {
  /** Learns what is left, and until when, from an answer's headers. Headers that are absent or odd change nothing. */
  note(id: string, headers: Headers): void;
  /**
   * Whether a call may be made now. Takes one call from the budget when it
   * says yes. Nothing learned yet means yes.
   */
  allows(id: string): boolean;
  /** What was learned, for a status line. */
  known(id: string): { remaining: number; resetAtMs: number } | undefined;
}

interface QuotaState {
  remaining?: number;
  resetAtMs?: number;
  tokens: number;
  tokensAtMs: number;
}

/**
 * The plan's size is never written down here: it is read from the service's
 * own answers (`X-RateLimit-Remaining`, `X-RateLimit-Reset`), so another
 * program spending the same key is seen too. Calls are then let through at
 * the pace the time left can sustain: freely up to a burst, after that at
 * remaining divided by seconds left, so a month's allowance cannot be used
 * up in its first week.
 */
export function createQuota(timers: Timers, burst = QUOTA_BURST): Quota {
  const states = new Map<string, QuotaState>();
  const stateOf = (id: string): QuotaState => {
    let state = states.get(id);
    if (state === undefined) {
      state = { tokens: burst, tokensAtMs: timers.now() };
      states.set(id, state);
    }
    return state;
  };
  return {
    note(id, headers) {
      const remaining = lastFigure(headers.get('x-ratelimit-remaining'));
      const resetS = lastFigure(headers.get('x-ratelimit-reset'));
      if (remaining === undefined || resetS === undefined) return;
      const state = stateOf(id);
      state.remaining = remaining;
      state.resetAtMs = timers.now() + resetS * 1000;
    },
    allows(id) {
      const state = stateOf(id);
      const now = timers.now();
      if (state.remaining === undefined || state.resetAtMs === undefined) return true;
      const msLeft = state.resetAtMs - now;
      if (msLeft <= 0) {
        // The window has rolled over: a fresh allowance that has simply not been seen yet. Stale figures must not throttle it.
        state.tokens = burst;
        state.tokensAtMs = now;
        state.remaining = undefined;
        state.resetAtMs = undefined;
        return true;
      }
      const perMs = state.remaining / msLeft;
      state.tokens = Math.min(burst, state.tokens + (now - state.tokensAtMs) * perMs);
      state.tokensAtMs = now;
      if (state.tokens < 1) return false;
      state.tokens -= 1;
      // Counted down here as well, so the pace is right between two answers; the next answer's own figure replaces it.
      state.remaining = Math.max(0, state.remaining - 1);
      return true;
    },
    known(id) {
      const state = states.get(id);
      return state?.remaining !== undefined && state.resetAtMs !== undefined ? { remaining: state.remaining, resetAtMs: state.resetAtMs } : undefined;
    },
  };
}
