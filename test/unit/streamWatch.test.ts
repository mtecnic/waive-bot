import { afterEach, describe, expect, it } from 'vitest';
import { openaiChatAdapter } from '../../src/providers/adapters/openaiChat';
import { FIRST_OUTPUT_MS, STALL_HOSTED_MS, STALL_LOCAL_MS, timeoutsFor, watchStream, watchedStream } from '../../src/providers/streamWatch';
import type { AdapterContext, Timers } from '../../src/providers/types';
import type { ModelStreamEvent } from '../../src/shared/events';
import { startMockLlmServer } from '../fixtures/mockLlmServer';
import type { MockLlmServer } from '../fixtures/mockLlmServer';
import { WAIT } from '../fixtures/waits';

/** Timers that only move when the test says so. */
function fakeTimers(): Timers & { advance(ms: number): void; pending(): number[] } {
  let clock = 0;
  let nextId = 1;
  const waiting = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      waiting.set(id, { at: clock + ms, fn });
      return id;
    },
    clearTimeout(handle) {
      waiting.delete(handle as number);
    },
    now: () => clock,
    advance(ms) {
      clock += ms;
      for (const [id, entry] of [...waiting]) {
        if (entry.at <= clock) {
          waiting.delete(id);
          entry.fn();
        }
      }
    },
    pending: () => [...waiting.values()].map((entry) => entry.at - clock),
  };
}

/** A source the test feeds by hand. */
function manualSource(): { source: AsyncIterable<ModelStreamEvent>; push(e: ModelStreamEvent): void; returned(): boolean } {
  const queue: ModelStreamEvent[] = [];
  let wake: (() => void) | undefined;
  let returned = false;
  const source: AsyncIterable<ModelStreamEvent> = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          for (;;) {
            const event = queue.shift();
            if (event) return { done: false, value: event };
            if (returned) return { done: true, value: undefined };
            await new Promise<void>((resolve) => (wake = resolve));
          }
        },
        return() {
          returned = true;
          wake?.();
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
  return {
    source,
    push(e) {
      queue.push(e);
      wake?.();
    },
    returned: () => returned,
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function drain(stream: AsyncIterable<ModelStreamEvent>, into: ModelStreamEvent[]): Promise<void> {
  for await (const event of stream) into.push(event);
}

describe('timeoutsFor (P-001, P-002)', () => {
  it('keeps first output and stall as two numbers, with a long stall for local servers only', () => {
    expect(FIRST_OUTPUT_MS).toBe(120_000);
    expect(STALL_LOCAL_MS).toBe(600_000);
    expect(STALL_HOSTED_MS).toBe(120_000);
    expect(timeoutsFor({ local: true })).toEqual({ firstOutputMs: 120_000, stallMs: 600_000 });
    expect(timeoutsFor({ local: false })).toEqual({ firstOutputMs: 120_000, stallMs: 120_000 });
  });

  it('lets the provider override each, and a per-call override win over both', () => {
    expect(timeoutsFor({ local: true, timeouts: { firstOutputMs: 30_000 } })).toEqual({ firstOutputMs: 30_000, stallMs: 600_000 });
    expect(timeoutsFor({ local: false, timeouts: { stallMs: 45_000 } }, { stallMs: 9 })).toEqual({ firstOutputMs: 120_000, stallMs: 9 });
  });
});

describe('watchStream with injected timers', () => {
  it('ends a stream that never produces anything with one timeout error and finish "error" (P-001)', async () => {
    const timers = fakeTimers();
    const { source, returned } = manualSource();
    let cancelled = 0;
    const events: ModelStreamEvent[] = [];
    const done = drain(watchStream(source, { firstOutputMs: 120_000, stallMs: 600_000 }, { signal: new AbortController().signal, timers, cancel: () => cancelled++ }), events);
    await tick();
    expect(timers.pending()).toEqual([120_000]);
    timers.advance(119_999);
    await tick();
    expect(events).toEqual([]);
    timers.advance(1);
    await done;
    expect(events.map((e) => e.type)).toEqual(['error', 'finish']);
    expect(events[0]).toMatchObject({ type: 'error', error: { kind: 'timeout' } });
    expect(events[1]).toEqual({ type: 'finish', reason: 'error' });
    expect(cancelled).toBe(1);
    expect(returned()).toBe(true);
  });

  it('uses the stall bound, a different number, once output has started (P-002)', async () => {
    const timers = fakeTimers();
    const { source, push } = manualSource();
    const events: ModelStreamEvent[] = [];
    const done = drain(watchStream(source, { firstOutputMs: 120_000, stallMs: 600_000 }, { signal: new AbortController().signal, timers }), events);
    await tick();
    push({ type: 'text-delta', text: 'a' });
    await tick();
    await tick();
    // Silent for far longer than the first-output bound: a large tool argument arriving as one chunk.
    expect(timers.pending()).toEqual([600_000]);
    timers.advance(599_000);
    await tick();
    expect(events).toEqual([{ type: 'text-delta', text: 'a' }]);
    push({ type: 'text-delta', text: 'b' });
    await tick();
    await tick();
    timers.advance(600_000);
    await done;
    expect(events.map((e) => e.type)).toEqual(['text-delta', 'text-delta', 'error', 'finish']);
    expect(events[2]).toMatchObject({ error: { kind: 'timeout' } });
    expect(events[2]?.type === 'error' && events[2].error.message).toContain('went quiet');
  });

  it('passes a normal stream through untouched and leaves no timer behind', async () => {
    const timers = fakeTimers();
    const { source, push } = manualSource();
    const events: ModelStreamEvent[] = [];
    const done = drain(watchStream(source, { firstOutputMs: 10, stallMs: 10 }, { signal: new AbortController().signal, timers }), events);
    push({ type: 'text-delta', text: 'hi' });
    push({ type: 'finish', reason: 'stop' });
    await done;
    expect(events).toEqual([
      { type: 'text-delta', text: 'hi' },
      { type: 'finish', reason: 'stop' },
    ]);
    expect(timers.pending()).toEqual([]);
  });

  it('ends with finish "aborted" as soon as the signal fires, even with nothing received', async () => {
    const timers = fakeTimers();
    const { source, returned } = manualSource();
    const abort = new AbortController();
    const events: ModelStreamEvent[] = [];
    const done = drain(watchStream(source, { firstOutputMs: 120_000, stallMs: 600_000 }, { signal: abort.signal, timers }), events);
    await tick();
    abort.abort();
    await done;
    expect(events).toEqual([{ type: 'finish', reason: 'aborted' }]);
    expect(returned()).toBe(true);
    expect(timers.pending()).toEqual([]);
  });

  it('bounds the whole stream when a wall-clock limit is given', async () => {
    const timers = fakeTimers();
    const { source, push } = manualSource();
    const events: ModelStreamEvent[] = [];
    const done = drain(
      watchStream(source, { firstOutputMs: 100, stallMs: 100 }, { signal: new AbortController().signal, timers, wallClockMs: 250 }),
      events,
    );
    // Output keeps arriving inside the stall bound, so only the overall limit can end this.
    for (let i = 0; i < 2; i++) {
      await tick();
      timers.advance(90);
      push({ type: 'text-delta', text: String(i) });
      await tick();
    }
    await tick();
    expect(events).toHaveLength(2);
    // 180 ms in: the next wait is the 70 ms left of the 250, not the 100 ms stall bound.
    expect(timers.pending()).toEqual([70]);
    timers.advance(70);
    await done;
    expect(events.map((e) => e.type)).toEqual(['text-delta', 'text-delta', 'error', 'finish']);
    expect(events[2]).toMatchObject({ error: { kind: 'timeout' } });
  });

  it('turns a source that throws or ends without finishing into exactly one finish', async () => {
    const throwing: AsyncIterable<ModelStreamEvent> = {
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new TypeError('boom')) }),
    };
    const events: ModelStreamEvent[] = [];
    await drain(watchStream(throwing, { firstOutputMs: 50, stallMs: 50 }, { signal: new AbortController().signal }), events);
    expect(events.map((e) => e.type)).toEqual(['error', 'finish']);
    const ending: AsyncIterable<ModelStreamEvent> = {
      [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true as const, value: undefined }) }),
    };
    const second: ModelStreamEvent[] = [];
    await drain(watchStream(ending, { firstOutputMs: 50, stallMs: 50 }, { signal: new AbortController().signal }), second);
    expect(second.map((e) => e.type)).toEqual(['error', 'finish']);
  });
});

describe('watchedStream against the mock server', () => {
  let server: MockLlmServer;
  afterEach(async () => {
    await server.close();
  });

  const ctx = (): AdapterContext => ({
    config: { id: 'mock', label: 'Mock', adapter: 'openai-chat', baseUrl: `${server.url}/v1`, auth: 'none', local: true, compat: {}, enabled: true, extraKeyIds: [] },
    apiKey: null,
  });
  const request = { model: 'mock-model', messages: [{ role: 'user' as const, content: 'hi' }], maxOutputTokens: 64 };

  it('times out a server that accepts the request and never writes, and closes the connection (P-001)', async () => {
    server = await startMockLlmServer({ script: [{ hang: 'before-headers' }] });
    const events: ModelStreamEvent[] = [];
    const started = Date.now();
    await drain(
      watchedStream((signal) => openaiChatAdapter.stream(ctx(), request, signal), { firstOutputMs: 80, stallMs: 5_000 }, { signal: new AbortController().signal }),
      events,
    );
    expect(events.map((e) => e.type)).toEqual(['error', 'finish']);
    expect(events[0]).toMatchObject({ error: { kind: 'timeout' } });
    expect(events[0]?.type === 'error' && events[0].error.message).toContain('did not start answering');
    expect(Date.now() - started).toBeLessThan(2_000);
    await expect.poll(() => server.requests[0]?.clientDisconnected, WAIT).toBe(true);
  });

  it('times out a server that pauses in the middle of a reply (P-002)', async () => {
    server = await startMockLlmServer({ script: [{ text: 'half an answer', hang: 'mid-stream' }] });
    const events: ModelStreamEvent[] = [];
    await drain(
      watchedStream((signal) => openaiChatAdapter.stream(ctx(), request, signal), { firstOutputMs: 5_000, stallMs: 80 }, { signal: new AbortController().signal }),
      events,
    );
    const types = events.map((e) => e.type);
    expect(types.slice(-2)).toEqual(['error', 'finish']);
    expect(types).toContain('text-delta');
    expect(events[events.length - 2]).toMatchObject({ error: { kind: 'timeout' } });
    expect(events.filter((e) => e.type === 'finish')).toEqual([{ type: 'finish', reason: 'error' }]);
    await expect.poll(() => server.requests[0]?.clientDisconnected, WAIT).toBe(true);
  });
  it('does not cut a slow thinker whose start of reply is held back by the adapter (P-008)', async () => {
    const thought = Array.from({ length: 40 }, (_, n) => `thought ${String(n)}`).join(' ');
    server = await startMockLlmServer({ script: [{ text: `${thought}</think>The answer.`, delayMs: 15, repeat: 2 }] });
    for (const model of ['deepseek-r1:14b', 'llama3']) {
      const events: ModelStreamEvent[] = [];
      await drain(
        watchedStream((signal) => openaiChatAdapter.stream(ctx(), { ...request, model }, signal), { firstOutputMs: 150, stallMs: 5_000 }, { signal: new AbortController().signal }),
        events,
      );
      expect(events.filter((e) => e.type === 'error')).toEqual([]);
      expect(events[events.length - 1]).toEqual({ type: 'finish', reason: 'stop' });
      expect(events.map((e) => (e.type === 'reasoning-delta' ? e.text : '')).join('')).toBe(thought);
    }
    // The whole thinking took longer than the first-output bound, or the test proves nothing.
    expect(server.requests).toHaveLength(2);
  });
});
