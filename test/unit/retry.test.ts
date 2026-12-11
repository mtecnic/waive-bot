import { describe, expect, it } from 'vitest';
import { DEFAULT_RETRY, isRetryable, MIN_RETRY_AFTER_MS, retryCap, retryDelay, SERVER_ERROR_RETRIES, sleepCancellable } from '../../src/providers/retry';
import type { Timers } from '../../src/providers/types';
import type { ProviderError, ProviderErrorKind } from '../../src/shared/events';

const ALL_KINDS: ProviderErrorKind[] = [
  'auth', 'rate_limit', 'overloaded', 'server_error', 'timeout', 'billing', 'model_not_found', 'context_overflow', 'bad_request', 'refusal', 'network', 'unknown',
];
const busy: ProviderError = { kind: 'overloaded', status: 503, message: 'busy' };
const middle = (): number => 0.5;

describe('retry policy (P-110)', () => {
  it('retries timeouts, network trouble, overload, a server fault and rate limits, and nothing else', () => {
    const retryable = ALL_KINDS.filter(isRetryable).sort();
    expect(retryable).toEqual(['network', 'overloaded', 'rate_limit', 'server_error', 'timeout']);
  });

  it('asks a server that reported a fault of its own once more, and not again', () => {
    const fault: ProviderError = { kind: 'server_error', status: 500, message: 'HTTP 500: MissingTritonVariant', serverSaid: 'MissingTritonVariant' };
    expect(SERVER_ERROR_RETRIES).toBe(1);
    expect(retryDelay(fault, 1, DEFAULT_RETRY, middle)).toBe(2_000);
    expect(retryDelay(fault, 2, DEFAULT_RETRY, middle)).toBe('give-up');
    expect(retryDelay(fault, 3, DEFAULT_RETRY, middle)).toBe('give-up');
    expect(retryCap('server_error', DEFAULT_RETRY)).toBe(1);
    expect(retryCap('overloaded', DEFAULT_RETRY)).toBe(3);
    // The owner's own limit still wins when it is lower.
    expect(retryCap('server_error', { maxRetries: 0 })).toBe(0);
    expect(retryDelay(fault, 1, { ...DEFAULT_RETRY, maxRetries: 0 }, middle)).toBe('give-up');
  });

  it('waits 2 s, 8 s, then 30 s, and gives up after three retries', () => {
    expect(DEFAULT_RETRY.maxRetries).toBe(3);
    expect(retryDelay(busy, 1, DEFAULT_RETRY, middle)).toBe(2_000);
    expect(retryDelay(busy, 2, DEFAULT_RETRY, middle)).toBe(8_000);
    expect(retryDelay(busy, 3, DEFAULT_RETRY, middle)).toBe(30_000);
    expect(retryDelay(busy, 4, DEFAULT_RETRY, middle)).toBe('give-up');
    expect(retryDelay(busy, 0, DEFAULT_RETRY, middle)).toBe('give-up');
  });

  it('spreads each wait by the jitter and no further', () => {
    expect(retryDelay(busy, 2, DEFAULT_RETRY, () => 0)).toBe(6_400);
    expect(retryDelay(busy, 2, DEFAULT_RETRY, () => 1)).toBe(9_600);
    for (let i = 0; i < 50; i++) {
      const wait = retryDelay(busy, 1, DEFAULT_RETRY);
      expect(wait).toBeGreaterThanOrEqual(1_600);
      expect(wait).toBeLessThanOrEqual(2_400);
    }
  });

  it('never retries an error that waiting cannot cure', () => {
    for (const kind of ALL_KINDS.filter((k) => !isRetryable(k))) {
      expect(retryDelay({ kind, message: 'x' }, 1, DEFAULT_RETRY, middle), kind).toBe('give-up');
    }
  });

  it('uses fixed delays in test builds, repeating the last one', () => {
    const policy = { ...DEFAULT_RETRY, fixedDelaysMs: [5, 7] };
    expect(retryDelay(busy, 1, policy)).toBe(5);
    expect(retryDelay(busy, 2, policy)).toBe(7);
    expect(retryDelay(busy, 3, policy)).toBe(7);
    expect(retryDelay(busy, 4, policy)).toBe('give-up');
  });
});

describe('Retry-After (P-111)', () => {
  const limited = (retryAfterMs: number): ProviderError => ({ kind: 'rate_limit', status: 429, message: 'slow down', retryAfterMs });

  it('waits what the server asked, without jitter', () => {
    expect(retryDelay(limited(7_000), 1, DEFAULT_RETRY, () => 0)).toBe(7_000);
    expect(retryDelay(limited(7_000), 3, DEFAULT_RETRY, () => 1)).toBe(7_000);
    expect(retryDelay(limited(60_000), 1, DEFAULT_RETRY)).toBe(60_000);
  });

  it('raises anything under half a second to half a second', () => {
    expect(MIN_RETRY_AFTER_MS).toBe(500);
    expect(retryDelay(limited(0), 1, DEFAULT_RETRY)).toBe(500);
    expect(retryDelay(limited(120), 1, DEFAULT_RETRY)).toBe(500);
  });

  it('does not sleep on a wait of more than a minute', () => {
    expect(retryDelay(limited(60_001), 1, DEFAULT_RETRY)).toBe('give-up');
    expect(retryDelay(limited(3_600_000), 1, DEFAULT_RETRY)).toBe('give-up');
  });

  it('still wins over fixed test delays', () => {
    expect(retryDelay(limited(900), 1, { ...DEFAULT_RETRY, fixedDelaysMs: [1] })).toBe(900);
  });
});

describe('sleepCancellable', () => {
  function manualTimers(): Timers & { fire(): void; cleared: number; armed: number[] } {
    let pending: (() => void) | undefined;
    const t = {
      cleared: 0,
      armed: [] as number[],
      setTimeout(fn: () => void, ms: number) {
        pending = fn;
        t.armed.push(ms);
        return 1;
      },
      clearTimeout() {
        t.cleared += 1;
        pending = undefined;
      },
      now: () => 0,
      fire() {
        pending?.();
      },
    };
    return t;
  }

  it('resolves true when the time has passed', async () => {
    const timers = manualTimers();
    const slept = sleepCancellable(8_000, new AbortController().signal, timers);
    expect(timers.armed).toEqual([8_000]);
    timers.fire();
    expect(await slept).toBe(true);
  });

  it('resolves false at once when the signal fires, and clears its timer', async () => {
    const timers = manualTimers();
    const abort = new AbortController();
    const slept = sleepCancellable(30_000, abort.signal, timers);
    abort.abort();
    expect(await slept).toBe(false);
    expect(timers.cleared).toBe(1);
  });

  it('does not start a timer for a signal that is already aborted', async () => {
    const timers = manualTimers();
    const abort = new AbortController();
    abort.abort();
    expect(await sleepCancellable(1_000, abort.signal, timers)).toBe(false);
    expect(timers.armed).toEqual([]);
  });

  it('works with the real timers', async () => {
    const started = Date.now();
    expect(await sleepCancellable(20, new AbortController().signal)).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
  });
});
