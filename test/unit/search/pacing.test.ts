import { describe, expect, it } from 'vitest';
import { CACHE_MAX_ENTRIES, CACHE_TTL_MS, createAvailability, createSearchCache, FAILURES_BEFORE_PAUSE, normaliseQuery, PAUSE_AFTER_FAILURES_MS } from '../../../src/agent-host/web/search/cache';
import { createPacer, createQuota, MAX_WAIT_MS, MIN_INTERVAL_MS, QUOTA_BURST } from '../../../src/agent-host/web/search/pacing';
import { fakeTimers, settle } from './helpers';

describe('calls to one search service are spaced out (P-359)', () => {
  it('is about 1.1 seconds apart and a caller waits at most 1.5 seconds', () => {
    expect(MIN_INTERVAL_MS).toBe(1100);
    expect(MAX_WAIT_MS).toBe(1500);
  });

  it('lets the first caller through at once, makes the second wait its turn, and tells the third to leave the service out', async () => {
    const timers = fakeTimers();
    const pacer = createPacer(timers);
    const done: string[] = [];
    const claims = ['a', 'b', 'c'].map((name) => pacer.claim('brave').then((ok) => void done.push(`${name}:${ok}`)));
    await settle();
    // Three searches in one model turn: one goes now, one is 1.1 s out, the third would be 2.2 s out and is not queued.
    expect(done).toEqual(['a:true', 'c:false']);
    timers.advance(1099);
    await settle();
    expect(done).toHaveLength(2);
    timers.advance(1);
    await settle();
    expect(done).toEqual(['a:true', 'c:false', 'b:true']);
    await Promise.all(claims);
  });

  it('a caller that was told to skip used up no slot', async () => {
    const timers = fakeTimers();
    const pacer = createPacer(timers);
    expect(await pacer.claim('brave')).toBe(true);
    void pacer.claim('brave');
    expect(await pacer.claim('brave')).toBe(false);
    expect(await pacer.claim('brave')).toBe(false);
    // Had the two refusals each taken a slot, the next free one would be 4.4 s out and this would be refused too.
    timers.advance(1000);
    const next = pacer.claim('brave');
    timers.advance(1200);
    expect(await next).toBe(true);
  });

  it('spaces each service on its own, and a quiet service is not held back', async () => {
    const timers = fakeTimers();
    const pacer = createPacer(timers);
    expect(await pacer.claim('brave')).toBe(true);
    expect(await pacer.claim('tavily')).toBe(true);
    timers.advance(5000);
    expect(await pacer.claim('brave')).toBe(true);
  });

  it('a stopped caller stops waiting and nothing is left on the clock', async () => {
    const timers = fakeTimers();
    const pacer = createPacer(timers);
    await pacer.claim('brave');
    const stop = new AbortController();
    const waiting = pacer.claim('brave', stop.signal);
    stop.abort();
    expect(await waiting).toBe(false);
    expect(timers.pending()).toBe(0);
  });
});

describe('quota is learned from the service and spread over the time left (P-360)', () => {
  const headers = (remaining: string, reset: string): Headers => new Headers({ 'X-RateLimit-Remaining': remaining, 'X-RateLimit-Reset': reset });

  it('knows nothing until told, and then lets everything through', () => {
    const quota = createQuota(fakeTimers());
    for (let i = 0; i < 100; i += 1) expect(quota.allows('brave')).toBe(true);
    expect(quota.known('brave')).toBeUndefined();
  });

  it('reads the longer window: the last figure of "per second, per month"', () => {
    const timers = fakeTimers();
    const quota = createQuota(timers);
    quota.note('brave', headers('1, 1999', '1, 86400'));
    expect(quota.known('brave')).toEqual({ remaining: 1999, resetAtMs: timers.now() + 86_400_000 });
    quota.note('one', headers('40', '3600'));
    expect(quota.known('one')?.remaining).toBe(40);
  });

  it('ignores headers that are missing or odd', () => {
    const quota = createQuota(fakeTimers());
    quota.note('brave', new Headers());
    quota.note('brave', headers('lots', 'soon'));
    quota.note('brave', headers('5', ''));
    expect(quota.known('brave')).toBeUndefined();
  });

  it('spends a burst freely, then only as fast as the time left can sustain', () => {
    const timers = fakeTimers();
    const quota = createQuota(timers);
    // 100 calls left for the next 100,000 seconds: one call per 1,000 seconds is all the window can sustain.
    quota.note('brave', headers('1, 100', '1, 100000'));
    let allowed = 0;
    for (let i = 0; i < 200; i += 1) if (quota.allows('brave')) allowed += 1;
    expect(allowed).toBe(QUOTA_BURST);
    expect(quota.allows('brave')).toBe(false);
    // 75 are left after the burst: one call per 1,333 seconds from here.
    timers.advance(1_300_000);
    expect(quota.allows('brave')).toBe(false);
    timers.advance(40_000);
    expect(quota.allows('brave')).toBe(true);
    expect(quota.allows('brave')).toBe(false);
    expect(quota.known('brave')?.remaining).toBe(74);
  });

  it('does not ration at ordinary volume, and stops rationing when the window has rolled over', () => {
    const timers = fakeTimers();
    const quota = createQuota(timers);
    quota.note('brave', headers('1, 100', '1, 100000'));
    for (let i = 0; i < 300; i += 1) quota.allows('brave');
    expect(quota.allows('brave')).toBe(false);
    // Past the reset the old figures say nothing about the new allowance.
    timers.advance(100_001_000);
    expect(quota.allows('brave')).toBe(true);
    expect(quota.known('brave')).toBeUndefined();
  });

  it('with nothing left, nothing is spent once the burst is gone', () => {
    const timers = fakeTimers();
    const quota = createQuota(timers, 2);
    quota.note('brave', headers('0', '5000'));
    expect([quota.allows('brave'), quota.allows('brave'), quota.allows('brave')]).toEqual([true, true, false]);
    timers.advance(4_000_000);
    expect(quota.allows('brave')).toBe(false);
  });
});

describe('answers are kept for a while, and not too many of them (P-362)', () => {
  const value = (n: number) => ({ results: [{ title: `t${n}`, url: `https://example.com/${n}`, snippet: 's' }], providers: ['brave'] });

  it('the same search typed differently is the same search', () => {
    expect(normaliseQuery('  Opening   HOURS\tbakery ')).toBe('opening hours bakery');
  });

  it('serves an answer for fifteen minutes and then forgets it', () => {
    const timers = fakeTimers();
    const cache = createSearchCache(timers);
    expect(CACHE_TTL_MS).toBe(15 * 60 * 1000);
    cache.set('q', value(1));
    timers.advance(CACHE_TTL_MS - 1);
    expect(cache.get('q')?.results[0]?.title).toBe('t1');
    timers.advance(1);
    expect(cache.get('q')).toBeUndefined();
    expect(cache.size()).toBe(0);
  });

  it('drops the oldest answer when there are too many', () => {
    const timers = fakeTimers();
    const cache = createSearchCache(timers, { maxEntries: 3 });
    for (let i = 1; i <= 4; i += 1) cache.set(`q${i}`, value(i));
    expect(cache.size()).toBe(3);
    expect(cache.get('q1')).toBeUndefined();
    expect(cache.get('q4')).toBeDefined();
    // Setting one again makes it the newest.
    cache.set('q2', value(2));
    cache.set('q5', value(5));
    expect(cache.get('q3')).toBeUndefined();
    expect(cache.get('q2')).toBeDefined();
    expect(CACHE_MAX_ENTRIES).toBeGreaterThan(0);
  });

  it('hands out copies, so a caller cannot change what is kept', () => {
    const cache = createSearchCache(fakeTimers());
    cache.set('q', value(1));
    const got = cache.get('q');
    got?.results.pop();
    expect(cache.get('q')?.results).toHaveLength(1);
  });
});

describe('a service that is not answering is left alone for a while, never for good (P-362)', () => {
  it('is paused after five failures in a row and asked again when the pause is over', () => {
    const timers = fakeTimers();
    const availability = createAvailability(timers);
    for (let i = 0; i < FAILURES_BEFORE_PAUSE - 1; i += 1) availability.failure('brave');
    expect(availability.paused('brave')).toBeNull();
    availability.failure('brave');
    expect(availability.paused('brave')).toBe('failing');
    timers.advance(PAUSE_AFTER_FAILURES_MS - 1);
    expect(availability.paused('brave')).toBe('failing');
    timers.advance(1);
    // The earlier project never asked again: only a success cleared the count, and a skipped service cannot succeed.
    expect(availability.paused('brave')).toBeNull();
    availability.failure('brave');
    expect(availability.paused('brave')).toBe('failing');
  });

  it('a success clears everything', () => {
    const availability = createAvailability(fakeTimers());
    for (let i = 0; i < FAILURES_BEFORE_PAUSE; i += 1) availability.failure('brave');
    availability.success('brave');
    expect(availability.paused('brave')).toBeNull();
    for (let i = 0; i < FAILURES_BEFORE_PAUSE - 1; i += 1) availability.failure('brave');
    expect(availability.paused('brave')).toBeNull();
  });

  it('a "slow down" answer pauses for as long as the service asked, within bounds', () => {
    const timers = fakeTimers();
    const availability = createAvailability(timers);
    availability.rateLimited('brave', 30);
    expect(availability.paused('brave')).toBe('rate-limited');
    timers.advance(29_999);
    expect(availability.paused('brave')).toBe('rate-limited');
    timers.advance(1);
    expect(availability.paused('brave')).toBeNull();
    availability.rateLimited('tavily');
    timers.advance(59_999);
    expect(availability.paused('tavily')).toBe('rate-limited');
    timers.advance(1);
    expect(availability.paused('tavily')).toBeNull();
    // A service cannot ask to be left alone for a year.
    availability.rateLimited('mine', 999_999);
    timers.advance(60 * 60 * 1000);
    expect(availability.paused('mine')).toBeNull();
  });
});
