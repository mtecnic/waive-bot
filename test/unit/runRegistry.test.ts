import { afterEach, describe, expect, it, vi } from 'vitest';
import { activityOf, createRunRegistry, MAX_RECENT_RUNS, OWNER_WROTE_REASON, RunRefusedError, stoppedByOwnersMessage } from '../../src/agent-host/runs/runRegistry';
import type { RunInit } from '../../src/agent-host/contracts';
import { DEFAULT_LIMITS } from '../../src/shared/budgets';
import type { BudgetLimits } from '../../src/shared/budgets';
import type { RunSummary } from '../../src/shared/runs';
import { WAIT, drained } from '../fixtures/waits';


/**
 * The registry gathers status changes with the system's own timer and clock. The two tests about that put the
 * test runner's clock in their place (`vi.useFakeTimers()`), and this moves it on: the same spans as before,
 * without waiting them out and without depending on how fast the machine is.
 */
const later = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

afterEach(() => {
  vi.useRealTimers();
});

function registry(limits: Partial<BudgetLimits> = {}) {
  const statuses: RunSummary[][] = [];
  const current = { ...DEFAULT_LIMITS, ...limits };
  const runs = createRunRegistry({ limits: () => current, onStatus: (list) => statuses.push(list), now: () => new Date('2026-12-04T10:00:00Z') });
  return { runs, statuses, current };
}
const init = (over: Partial<RunInit> = {}): RunInit => ({ kind: 'chat', botId: 'assistant', botName: 'Assistant', sessionId: 's1', title: 'Hello', ...over });

describe('P-104 one Run per turn', () => {
  it('gives each run its own id, signal, kind, depth and task', () => {
    const { runs } = registry();
    const a = runs.start(init());
    const b = runs.start(init({ kind: 'scheduled', sessionId: 'routine-1' }));
    expect(a.id).not.toBe(b.id);
    expect(a.taskId).not.toBe(b.taskId);
    expect([a.depth, a.kind, b.kind]).toEqual([0, 'chat', 'scheduled']);
    expect(runs.activeWorkers()).toBe(2);
    expect(runs.get(a.id)).toBe(a);
    expect(runs.list().map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
    a.abort('stop');
    expect(a.signal.aborted).toBe(true);
    expect(b.signal.aborted).toBe(false);
    a.end();
    a.end();
    expect(runs.activeWorkers()).toBe(1);
    expect(runs.get(a.id)).toBeUndefined();
  });

  it('links a sub-agent to its parent: one level deeper, same task, stopped with the parent', () => {
    const { runs } = registry();
    const parent = runs.start(init());
    const child = runs.start(init({ kind: 'subagent', sessionId: 'sub-1', parent: { runId: parent.id, depth: parent.depth, taskId: parent.taskId } }));
    const grandchild = runs.start(init({ kind: 'subagent', sessionId: 'sub-2', parent: { runId: child.id, depth: child.depth, taskId: child.taskId } }));
    expect([child.depth, grandchild.depth]).toEqual([1, 2]);
    expect(child.parentId).toBe(parent.id);
    expect(child.taskId).toBe(parent.taskId);
    expect(runs.stop(parent.id, 'Stopped by the user.')).toBe(true);
    expect([parent.signal.aborted, child.signal.aborted, grandchild.signal.aborted]).toEqual([true, true, true]);
    expect(runs.stop('no-such-run', 'x')).toBe(false);
  });

  it('keeps a task id across a resumed turn', () => {
    const { runs } = registry();
    expect(runs.start(init({ taskId: 'task-kept' })).taskId).toBe('task-kept');
  });

  it('P-276 refuses a run past the depth or worker ceiling, reading the limits at each start', () => {
    const { runs, current } = registry({ maxWorkers: 2, maxDepth: 1 });
    const a = runs.start(init());
    const child = runs.start(init({ kind: 'subagent', parent: { runId: a.id, depth: 0, taskId: a.taskId } }));
    expect(() => runs.start(init())).toThrowError(RunRefusedError);
    child.end();
    try {
      runs.start(init({ kind: 'subagent', parent: { runId: child.id, depth: 1, taskId: a.taskId } }));
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(RunRefusedError);
      expect((err as RunRefusedError).limit).toBe('maxDepth');
    }
    // A changed limit applies to the next start.
    current.maxDepth = 2;
    expect(runs.start(init({ kind: 'subagent', parent: { runId: child.id, depth: 1, taskId: a.taskId } })).depth).toBe(2);
  });
});

describe('P-105 / P-109 what stops a run', () => {
  it('stops a chat run when its own turn signal fires, and leaves scheduled and gateway runs alone', () => {
    const { runs } = registry();
    const windowClosed = new AbortController();
    const chat = runs.start(init({ signal: windowClosed.signal }));
    const scheduled = runs.start(init({ kind: 'scheduled', sessionId: 'routine-1' }));
    const gateway = runs.start(init({ kind: 'gateway', sessionId: 'discord-1' }));
    const helper = runs.start(init({ kind: 'subagent', sessionId: 'sub-1', parent: { runId: scheduled.id, depth: 0, taskId: scheduled.taskId } }));
    windowClosed.abort();
    expect(chat.signal.aborted).toBe(true);
    expect([scheduled.signal.aborted, gateway.signal.aborted, helper.signal.aborted]).toEqual([false, false, false]);
  });

  it('starts a run already stopped when its turn signal had fired', () => {
    const { runs } = registry();
    const gone = new AbortController();
    gone.abort();
    expect(runs.start(init({ signal: gone.signal })).signal.aborted).toBe(true);
  });

  it('a wait for a background slot ends at once when the run is stopped', async () => {
    const { runs } = registry();
    const holder = await runs.acquireBackgroundSlot(new AbortController().signal);
    const waiting = new AbortController();
    const pending = runs.acquireBackgroundSlot(waiting.signal);
    waiting.abort();
    await expect(pending).rejects.toThrow(/Stopped/);
    holder();
    // The abandoned place in the queue was removed: the next asker gets the slot.
    const next = await runs.acquireBackgroundSlot(new AbortController().signal);
    next();
  });

  it('a wait for chat to go idle ends at once when the run is stopped', async () => {
    const { runs } = registry();
    runs.start(init());
    const waiting = new AbortController();
    const pending = runs.yieldToChat(waiting.signal);
    waiting.abort();
    await expect(pending).rejects.toThrow(/Stopped/);
  });
});

describe('P-106 stopAll', () => {
  it('stops every run and returns once they have ended', async () => {
    const { runs } = registry();
    const a = runs.start(init());
    const b = runs.start(init({ kind: 'scheduled' }));
    for (const run of [a, b]) run.signal.addEventListener('abort', () => setTimeout(() => run.end(), 10));
    const started = Date.now();
    await runs.stopAll(8000);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(runs.activeWorkers()).toBe(0);
  });

  it('gives up waiting after the bound when a run ignores its signal', async () => {
    const { runs } = registry();
    const stuck = runs.start(init());
    const started = Date.now();
    await runs.stopAll(60);
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(50);
    expect(waited).toBeLessThan(1500);
    expect(stuck.signal.aborted).toBe(true);
    expect(runs.list()[0]?.state).toBe('stopping');
  });

  it('returns at once when nothing is running', async () => {
    await registry().runs.stopAll(8000);
  });
});

describe('P-108 run status goes out throttled', () => {
  it('sends the first change at once and gathers a burst into one later update', async () => {
    vi.useFakeTimers();
    const { runs, statuses } = registry();
    const run = runs.start(init());
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.[0]).toMatchObject({ id: run.id, state: 'running', step: 0, kind: 'chat', sessionId: 's1', title: 'Hello' });
    for (let step = 1; step <= 40; step += 1) run.setStep(step);
    run.setState('waiting-approval');
    expect(statuses).toHaveLength(1);
    await later(400);
    expect(statuses).toHaveLength(2);
    expect(statuses[1]?.[0]).toMatchObject({ step: 40, state: 'waiting-approval' });
    run.end();
    await later(400);
    expect(statuses[statuses.length - 1]).toEqual([]);
  });
});

describe('P-289 background slot and yielding to chat', () => {
  it('lets one background run hold the slot at a time, first come first served', async () => {
    const { runs } = registry();
    const order: string[] = [];
    const release1 = await runs.acquireBackgroundSlot(new AbortController().signal);
    const second = runs.acquireBackgroundSlot(new AbortController().signal).then((release) => {
      order.push('second');
      return release;
    });
    const third = runs.acquireBackgroundSlot(new AbortController().signal).then((release) => {
      order.push('third');
      return release;
    });
    // The slot is handed on by promises alone (no timer, nothing outside this process): once everything that is
    // ready to run has run, whoever was going to get it has it.
    await drained();
    expect(order).toEqual([]);
    release1();
    release1();
    const release2 = await second;
    await drained();
    expect(order).toEqual(['second']);
    release2();
    (await third)();
    expect(order).toEqual(['second', 'third']);
  });

  it('holds background work while a chat run is working, and lets it go when the chat ends or waits for the user', async () => {
    const { runs } = registry();
    await runs.yieldToChat(new AbortController().signal);
    const chat = runs.start(init());
    let resumed = false;
    void runs.yieldToChat(new AbortController().signal).then(() => (resumed = true));
    // As above: promises alone, so "not yet" is exact once everything ready to run has run.
    await drained();
    expect(resumed).toBe(false);
    chat.setState('waiting-approval');
    await vi.waitFor(() => expect(resumed).toBe(true), WAIT);

    chat.setState('running');
    let again = false;
    void runs.yieldToChat(new AbortController().signal).then(() => (again = true));
    await drained();
    expect(again).toBe(false);
    chat.end();
    await vi.waitFor(() => expect(again).toBe(true), WAIT);
  });

  it('counts a turn the app started by itself as background work: nobody is waiting for it', async () => {
    const { runs } = registry();
    const byItself = runs.start(init({ carryOn: 2 }));
    expect(runs.list().find((run) => run.id === byItself.id)?.carryOn).toBe(2);
    await runs.yieldToChat(new AbortController().signal);
    // It goes behind a person like any other background work.
    const chat = runs.start(init({ sessionId: 's2' }));
    let resumed = false;
    void runs.yieldToChat(new AbortController().signal).then(() => (resumed = true));
    await drained();
    expect(resumed).toBe(false);
    chat.end();
    await vi.waitFor(() => expect(resumed).toBe(true), WAIT);
  });

  it('announces a turn the app started by itself even when it is over within one interval: the page would not know to read it', async () => {
    vi.useFakeTimers();
    const { runs, statuses } = registry();
    const own = runs.start(init());
    own.end();
    runs.start(init({ carryOn: 1 })).end();
    await later(1000);
    expect(statuses.some((list) => list.some((run) => run.carryOn === 1))).toBe(true);
    expect(statuses.at(-1)).toEqual([]);
    // Every other quick run is gathered as before.
    statuses.length = 0;
    runs.start(init()).end();
    runs.start(init({ kind: 'scheduled', sessionId: 'routine-1' })).end();
    await later(1000);
    expect(statuses.some((list) => list.some((run) => run.kind === 'scheduled'))).toBe(false);
  });

  it('a message of the owner’s ends the app’s own turn and its helpers, and not the jobs that turn had handed out; Stop ends them all', () => {
    const { runs } = registry();
    for (const [reason, handedOutStops] of [
      [OWNER_WROTE_REASON, false],
      ['Stopped by the user.', true],
    ] as const) {
      const turn = new AbortController();
      const run = runs.start(init({ carryOn: 1, signal: turn.signal }));
      const parent = { runId: run.id, depth: run.depth, taskId: run.taskId };
      const helper = runs.start(init({ kind: 'subagent', sessionId: 'sub-1', parent }));
      const handedOut = runs.start(init({ kind: 'background', sessionId: 'task-1', parent }));
      turn.abort(new Error(reason));
      expect([run.signal.aborted, helper.signal.aborted, handedOut.signal.aborted]).toEqual([true, true, handedOutStops]);
      expect(stoppedByOwnersMessage(run.signal)).toBe(!handedOutStops);
      for (const each of [handedOut, helper, run]) each.end();
    }
  });

  it('does not make background runs wait for each other', async () => {
    const { runs } = registry();
    runs.start(init({ kind: 'scheduled' }));
    runs.start(init({ kind: 'gateway' }));
    await runs.yieldToChat(new AbortController().signal);
  });
});

describe('P-377 the board reads run kinds, parent links, status and what ended from the registry', () => {
  /** A registry whose clock moves, so that the order of starts and ends can be told. */
  function ticking() {
    let ms = Date.parse('2026-12-04T10:00:00Z');
    const statuses: RunSummary[][] = [];
    const runs = createRunRegistry({ limits: () => ({ ...DEFAULT_LIMITS, maxWorkers: 64 }), onStatus: (list) => statuses.push(list), now: () => new Date((ms += 1000)) });
    return { runs, statuses };
  }

  it('recent() lists finished runs newest first, each with when it ended and how', () => {
    const { runs } = ticking();
    const a = runs.start(init({ kind: 'background', sessionId: 'task-a', botId: 'clerk', botName: 'Clerk', title: 'Sort' }));
    const b = runs.start(init({ kind: 'chat', sessionId: 's1' }));
    const c = runs.start(init({ kind: 'scheduled', sessionId: 'routine-1' }));
    expect(runs.recent(10)).toEqual([]);
    a.end();
    b.abort('Stopped.');
    b.end();
    (c as unknown as { end(outcome?: 'failed'): void }).end('failed');
    const recent = runs.recent(10);
    expect(recent.map((run) => [run.id, run.kind, run.outcome])).toEqual([
      [c.id, 'scheduled', 'failed'],
      [b.id, 'chat', 'stopped'],
      [a.id, 'background', 'done'],
    ]);
    expect(recent[2]).toMatchObject({ botId: 'clerk', botName: 'Clerk', sessionId: 'task-a', title: 'Sort', depth: 0 });
    expect(Date.parse(recent[0]?.endedAt ?? '')).toBeGreaterThan(Date.parse(recent[0]?.startedAt ?? ''));
    expect(recent[0]!.endedAt > recent[1]!.endedAt && recent[1]!.endedAt > recent[2]!.endedAt).toBe(true);
    // Ending twice does not list it twice.
    a.end();
    expect(runs.recent(10)).toHaveLength(3);
  });

  it('a stop wins over "failed": a run that was stopped is listed as stopped whatever its turn says', () => {
    const { runs } = ticking();
    const run = runs.start(init());
    run.abort('Stopped.');
    (run as unknown as { end(outcome?: 'failed'): void }).end('failed');
    expect(runs.recent(1)[0]?.outcome).toBe('stopped');
  });

  it('recent() honours its limit, hands out copies, and is a bounded ring', () => {
    const { runs } = ticking();
    const ids: string[] = [];
    for (let i = 0; i < MAX_RECENT_RUNS + 7; i += 1) {
      const run = runs.start(init({ title: `Run ${i}` }));
      ids.push(run.id);
      run.end();
    }
    expect(runs.recent(3).map((run) => run.id)).toEqual(ids.slice(-3).reverse());
    expect(runs.recent(0)).toEqual([]);
    expect(runs.recent(-5)).toEqual([]);
    expect(runs.recent(Number.NaN)).toEqual([]);
    const all = runs.recent(10_000);
    expect(all).toHaveLength(MAX_RECENT_RUNS);
    // The oldest fell out.
    expect(all.some((run) => run.id === ids[0])).toBe(false);
    const first = all[0];
    if (first !== undefined) first.title = 'changed by a caller';
    expect(runs.recent(1)[0]?.title).toBe(`Run ${MAX_RECENT_RUNS + 6}`);
  });

  it('a background run carries its kind and its parent link, and every change of it is sent as status', async () => {
    vi.useFakeTimers();
    const { runs, statuses } = ticking();
    const chat = runs.start(init());
    chat.setState('waiting-approval');
    const task = runs.start(init({ kind: 'background', botId: 'clerk', botName: 'Clerk', sessionId: 'task-1', title: 'Sort', parent: { runId: chat.id, depth: chat.depth, taskId: chat.taskId } }));
    expect(runs.list().find((run) => run.id === task.id)).toMatchObject({ kind: 'background', parentId: chat.id, depth: 1, state: 'running', step: 0 });
    expect(task.taskId).toBe(chat.taskId);
    task.setStep(2);
    task.setState('waiting-approval');
    await later(320);
    expect(statuses[statuses.length - 1]?.find((run) => run.id === task.id)).toMatchObject({ kind: 'background', parentId: chat.id, state: 'waiting-approval', step: 2 });
    task.end();
    await later(320);
    // The end goes out too: the last status no longer lists it, and it is in what ended, with its parent link.
    expect(statuses[statuses.length - 1]?.some((run) => run.id === task.id)).toBe(false);
    expect(runs.recent(1)[0]).toMatchObject({ id: task.id, kind: 'background', parentId: chat.id, outcome: 'done' });
    // Stopping the run that started it stops a background run as well.
    const second = runs.start(init({ kind: 'background', sessionId: 'task-2', parent: { runId: chat.id, depth: chat.depth, taskId: chat.taskId } }));
    runs.stop(chat.id, 'Stopped.');
    expect(second.signal.aborted).toBe(true);
  });

  it('a background run does not count as a chat that others must wait for', async () => {
    const { runs } = ticking();
    runs.start(init({ kind: 'background', sessionId: 'task-1' }));
    await expect(runs.yieldToChat(new AbortController().signal)).resolves.toBeUndefined();
  });

  it('activityOf says per bot what is going on: waiting wins over working, runs oldest first', () => {
    const { runs } = ticking();
    const chat = runs.start(init({ botId: 'assistant' }));
    const helper = runs.start(init({ kind: 'subagent', botId: 'clerk', botName: 'Clerk', sessionId: 'sub-1', parent: { runId: chat.id, depth: 0, taskId: chat.taskId } }));
    const task = runs.start(init({ kind: 'background', botId: 'clerk', botName: 'Clerk', sessionId: 'task-1' }));
    helper.setState('waiting-approval');
    const activity = activityOf(runs.list());
    expect(activity.busy).toBe(true);
    expect([...activity.byBot.keys()].sort()).toEqual(['assistant', 'clerk']);
    expect(activity.byBot.get('assistant')).toMatchObject({ state: 'working' });
    expect(activity.byBot.get('clerk')?.state).toBe('waiting');
    expect(activity.byBot.get('clerk')?.runs.map((run) => [run.id, run.kind, run.parentId])).toEqual([
      [helper.id, 'subagent', chat.id],
      [task.id, 'background', undefined],
    ]);
    expect(activityOf([])).toEqual({ byBot: new Map(), busy: false });
  });
});
