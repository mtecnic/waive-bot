import { describe, expect, it } from 'vitest';
import { createModelListRetry, MODEL_LIST_RETRY_DELAYS_MS } from '../../src/renderer/src/state/modelListRetry';
import type { ListOutcome } from '../../src/renderer/src/state/modelListRetry';

/** A clock that only moves when the test says so, and a provider whose answers are scripted. */
function world(answers: Record<string, (string[] | Error | Promise<string[]>)[]>) {
  const shown: [string, string][] = [];
  const timers: { run: () => void; ms: number; cleared: boolean }[] = [];
  const asked: string[] = [];
  const retry = createModelListRetry<string>({
    list: async (id) => {
      asked.push(id);
      const next = answers[id]?.shift();
      if (next === undefined) throw new Error('nothing scripted');
      if (next instanceof Error) throw next;
      return next;
    },
    show: (id, outcome: ListOutcome<string>) =>
      void shown.push([id, outcome.status === 'ready' ? `ready:${outcome.models.join(',')}` : outcome.status === 'error' ? `error:${(outcome.error as Error).message}` : 'loading']),
    setTimer: (run, ms) => {
      const timer = { run, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as { cleared: boolean }).cleared = true;
    },
  });
  /** Lets the next waiting try run, and waits for its answer. Returns the wait it had asked for. */
  const fire = async (): Promise<number | undefined> => {
    const timer = timers.find((t) => !t.cleared);
    if (timer === undefined) return undefined;
    timer.cleared = true;
    timer.run();
    await new Promise((resolve) => setImmediate(resolve));
    return timer.ms;
  };
  return { retry, shown, timers, asked, fire, live: () => timers.filter((t) => !t.cleared).length };
}

describe('model list retry', () => {
  it('a list that arrives is shown and nothing more is asked', async () => {
    const w = world({ mock: [['mock-model']] });
    await w.retry.load('mock');
    expect(w.shown).toEqual([['mock', 'loading'], ['mock', 'ready:mock-model']]);
    expect(w.live()).toBe(0);
    expect(w.retry.waiting('mock')).toBe(false);
  });

  it('a first listing that fails is asked again after 0.5 s, 1 s, 2 s and 4 s, and the first answer with models ends it', async () => {
    const w = world({ mock: [new Error('host not ready'), new Error('refused'), [], ['mock-model']] });
    await w.retry.load('mock');
    // The failure is shown, not hidden; the next try is waiting.
    expect(w.shown).toEqual([['mock', 'loading'], ['mock', 'error:host not ready']]);
    expect(w.retry.waiting('mock')).toBe(true);
    expect(await w.fire()).toBe(500);
    expect(await w.fire()).toBe(1000);
    // An empty list is as useless as a failure: asked again.
    expect(w.shown.at(-1)).toEqual(['mock', 'ready:']);
    expect(await w.fire()).toBe(2000);
    expect(w.shown.at(-1)).toEqual(['mock', 'ready:mock-model']);
    expect(w.live()).toBe(0);
    expect(w.asked).toHaveLength(4);
    // No flicker: "loading" was shown once, at the start.
    expect(w.shown.filter(([, state]) => state === 'loading')).toHaveLength(1);
  });

  it('gives up after the last wait: five tries in all, and the last answer stands', async () => {
    const w = world({ down: Array.from({ length: 10 }, () => new Error('down')) });
    await w.retry.load('down');
    const waits: number[] = [];
    for (let wait = await w.fire(); wait !== undefined; wait = await w.fire()) waits.push(wait);
    expect(waits).toEqual([...MODEL_LIST_RETRY_DELAYS_MS]);
    expect(waits).toEqual([500, 1000, 2000, 4000]);
    expect(w.asked).toHaveLength(5);
    expect(w.shown.at(-1)).toEqual(['down', 'error:down']);
    expect(w.retry.waiting('down')).toBe(false);
  });

  it('asking anew (Refresh, a settings change, the host coming up) starts from the first try and drops the wait under way', async () => {
    const w = world({ mock: [new Error('one'), new Error('two'), ['mock-model']] });
    await w.retry.load('mock');
    expect(w.live()).toBe(1);
    await w.retry.load('mock');
    // The old wait is gone; the new failure waits the first, short wait again.
    expect(w.live()).toBe(1);
    expect(await w.fire()).toBe(500);
    expect(w.shown.at(-1)).toEqual(['mock', 'ready:mock-model']);
  });

  it('an answer overtaken by a newer question is not shown, and a provider that was taken away is left alone', async () => {
    let release: (models: string[]) => void = () => undefined;
    const slow = new Promise<string[]>((resolve) => (release = resolve));
    const w = world({ mock: [slow, ['new']], gone: [new Error('down'), ['late']] });
    const first = w.retry.load('mock');
    await w.retry.load('mock');
    release(['old']);
    await first;
    expect(w.shown.filter(([id]) => id === 'mock').at(-1)).toEqual(['mock', 'ready:new']);
    expect(w.shown).not.toContainEqual(['mock', 'ready:old']);

    await w.retry.load('gone');
    w.retry.cancel('gone');
    expect(w.live()).toBe(0);
    expect(await w.fire()).toBeUndefined();
    expect(w.shown).not.toContainEqual(['gone', 'ready:late']);
  });

  it('each provider is retried by itself', async () => {
    const w = world({ a: [new Error('down'), ['a1']], b: [['b1']] });
    await Promise.all([w.retry.load('a'), w.retry.load('b')]);
    expect(w.retry.waiting('a')).toBe(true);
    expect(w.retry.waiting('b')).toBe(false);
    await w.fire();
    expect(w.shown.at(-1)).toEqual(['a', 'ready:a1']);
    expect(w.asked).toEqual(['a', 'b', 'a']);
  });
});
