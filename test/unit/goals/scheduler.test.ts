import { describe, expect, it } from 'vitest';
import { createLaneScheduler, StoppedWhileQueued } from '../../../src/agent-host/goals/scheduler';

/** Lets every promise that is ready run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

/** Asks for a place and records when it is given. */
function ask(scheduler: ReturnType<typeof createLaneScheduler>, lane: string, name: string, log: string[], signal = new AbortController().signal): { release(): void; failed(): unknown } {
  let release: (() => void) | undefined;
  let failure: unknown;
  scheduler.acquire(lane, signal).then(
    (give) => {
      log.push(name);
      release = give;
    },
    (err: unknown) => {
      failure = err;
    },
  );
  return {
    release: () => {
      if (release === undefined) throw new Error(`${name} has no place yet`);
      release();
    },
    failed: () => failure,
  };
}

describe('who runs when, for the tasks of goals', () => {
  it('gives out as many places per lane as its limit, in the order asked; the rest wait', async () => {
    const scheduler = createLaneScheduler({ limit: (lane) => (lane.startsWith('local:') ? 1 : 2) });
    const log: string[] = [];
    const a = ask(scheduler, 'local:x', 'a', log);
    ask(scheduler, 'local:x', 'b', log);
    ask(scheduler, 'local:x', 'c', log);
    await settle();
    expect(log).toEqual(['a']);
    expect(scheduler.load('local:x')).toEqual({ running: 1, waiting: 2 });
    a.release();
    await settle();
    expect(log).toEqual(['a', 'b']);

    // Another server is another lane: it does not wait behind the local one.
    const h1 = ask(scheduler, 'hosted:y', 'h1', log);
    ask(scheduler, 'hosted:y', 'h2', log);
    ask(scheduler, 'hosted:y', 'h3', log);
    await settle();
    expect(log).toEqual(['a', 'b', 'h1', 'h2']);
    h1.release();
    await settle();
    expect(log).toEqual(['a', 'b', 'h1', 'h2', 'h3']);
    expect(scheduler.load('hosted:y')).toEqual({ running: 2, waiting: 0 });
  });

  it('a place given back twice counts once', async () => {
    const scheduler = createLaneScheduler({ limit: () => 1 });
    const log: string[] = [];
    const a = ask(scheduler, 'l', 'a', log);
    ask(scheduler, 'l', 'b', log);
    ask(scheduler, 'l', 'c', log);
    await settle();
    a.release();
    a.release();
    await settle();
    expect(log).toEqual(['a', 'b']);
    expect(scheduler.load('l').running).toBe(1);
  });

  it('a task stopped while it waits leaves the queue, never takes a place, and does not hold up the one behind it', async () => {
    const scheduler = createLaneScheduler({ limit: () => 1 });
    const log: string[] = [];
    const a = ask(scheduler, 'l', 'a', log);
    const stop = new AbortController();
    const b = ask(scheduler, 'l', 'b', log, stop.signal);
    ask(scheduler, 'l', 'c', log);
    await settle();
    stop.abort();
    await settle();
    expect(b.failed()).toBeInstanceOf(StoppedWhileQueued);
    expect(scheduler.load('l')).toEqual({ running: 1, waiting: 1 });
    a.release();
    await settle();
    expect(log).toEqual(['a', 'c']);

    // Already stopped when it asks: refused at once.
    const dead = new AbortController();
    dead.abort();
    await expect(scheduler.acquire('l', dead.signal)).rejects.toBeInstanceOf(StoppedWhileQueued);
  });

  it('reads the limit again each time a place could be taken, so a change applies to the tasks still waiting', async () => {
    let limit = 1;
    const scheduler = createLaneScheduler({ limit: () => limit });
    const log: string[] = [];
    const a = ask(scheduler, 'l', 'a', log);
    for (const name of ['b', 'c', 'd']) ask(scheduler, 'l', name, log);
    await settle();
    expect(log).toEqual(['a']);
    // The owner raises it: the waiting tasks start without anything having to finish first.
    limit = 3;
    scheduler.recheck();
    await settle();
    expect(log).toEqual(['a', 'b', 'c']);
    // And lowers it again: nothing running is stopped, but nothing new starts until there is room under the new number.
    limit = 1;
    a.release();
    await settle();
    expect(log).toEqual(['a', 'b', 'c']);
    expect(scheduler.load('l')).toEqual({ running: 2, waiting: 1 });
  });

  it('a limit that cannot be read, or is below one, counts as one: a lane never stops for good', async () => {
    const scheduler = createLaneScheduler({
      limit: (lane) => {
        if (lane === 'broken') throw new Error('settings unreadable');
        return lane === 'zero' ? 0 : Number.NaN;
      },
    });
    const log: string[] = [];
    for (const lane of ['broken', 'zero', 'nan']) {
      ask(scheduler, lane, `${lane}-1`, log);
      ask(scheduler, lane, `${lane}-2`, log);
    }
    await settle();
    expect(log).toEqual(['broken-1', 'zero-1', 'nan-1']);
  });

  it('keeps to the ceiling across all lanes, oldest waiter first whichever lane it is in', async () => {
    let total = 2;
    const scheduler = createLaneScheduler({ limit: () => 5, total: () => total });
    const log: string[] = [];
    const a = ask(scheduler, 'one', 'a', log);
    const b = ask(scheduler, 'two', 'b', log);
    ask(scheduler, 'two', 'c', log);
    ask(scheduler, 'one', 'd', log);
    await settle();
    expect(log).toEqual(['a', 'b']);
    b.release();
    await settle();
    // "c" asked before "d", so it goes first although "d" is in the other lane.
    expect(log).toEqual(['a', 'b', 'c']);
    total = 4;
    a.release();
    await settle();
    expect(log).toEqual(['a', 'b', 'c', 'd']);
  });
});
