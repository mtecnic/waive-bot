import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBudgetMeter, PAUSED_LIMIT, readLimits, tightenLimits } from '../../src/agent-host/budgets/meter';
import type { BudgetMeterOptions } from '../../src/agent-host/budgets/meter';
import { createUsageStore } from '../../src/agent-host/budgets/usageStore';
import type { UsageStore } from '../../src/agent-host/budgets/usageStore';
import type { BudgetScope } from '../../src/agent-host/contracts';
import { BACKGROUND_TEXTS } from '../../src/shared/background';
import { BudgetLimits, DEFAULT_LIMITS, MeterSnapshot } from '../../src/shared/budgets';
import type { ModelPrice, UsageEvent } from '../../src/shared/budgets';
import { LIMIT_FIELDS, parseLimitsDraft, ROUND_FIELDS } from '../../src/renderer/src/features/meters/limitsDraft';
import { createLoopHarness } from '../fixtures/loopHarness';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waivebot-meter-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function memoryStore(initial: UsageEvent[] = []): UsageStore & { events: UsageEvent[] } {
  const events = [...initial];
  return {
    events,
    append: (e) => {
      events.push(e);
      return Promise.resolve();
    },
    readSince: () => Promise.resolve([...initial]),
    flush: () => Promise.resolve(),
  };
}

interface Rig {
  clock: { now: Date };
  limits: { value: unknown; fail: boolean };
  prices: Record<string, ModelPrice>;
  botLimits: Record<string, Partial<BudgetLimits>>;
  updates: { taskId: string; botId: string }[];
  store: ReturnType<typeof memoryStore>;
  meter: ReturnType<typeof createBudgetMeter>;
}

function rig(over: Partial<BudgetMeterOptions> & { initial?: UsageEvent[] } = {}): Rig {
  const clock = { now: new Date(2026, 11, 4, 10, 0, 0) };
  const limits = { value: BudgetLimits.parse({}) as unknown, fail: false };
  const prices: Record<string, ModelPrice> = { 'hosted/big': { inputPerMTok: 10, outputPerMTok: 10 } };
  const botLimits: Record<string, Partial<BudgetLimits>> = {};
  const updates: { taskId: string; botId: string }[] = [];
  const store = memoryStore(over.initial);
  const meter = createBudgetMeter({
    limits: () => {
      if (limits.fail) throw new Error('settings unreadable');
      return limits.value as BudgetLimits;
    },
    botLimits: (botId) => botLimits[botId],
    prices: () => prices,
    providerIsLocal: (id) => id === 'ollama',
    store,
    now: () => clock.now,
    onUpdate: (scope) => updates.push(scope),
    ...over,
  });
  return { clock, limits, prices, botLimits, updates, store, meter };
}

function call(r: Rig, over: Partial<UsageEvent> = {}): void {
  r.meter.record({
    at: r.clock.now.toISOString(),
    runId: 'run-1',
    taskId: 'task-1',
    botId: 'assistant',
    sessionId: 's1',
    role: 'main',
    provider: 'hosted',
    model: 'big',
    input: 40_000,
    output: 10_000,
    durationMs: 900,
    outcome: 'stop',
    ...over,
  });
}

const scope = (over: Partial<BudgetScope> = {}): BudgetScope => ({ runId: 'run-1', taskId: 'task-1', botId: 'assistant', depth: 0, activeWorkers: 1, ...over });

/** Every key path of a zod object schema, optional ones included. */
function keyPaths(schema: unknown, prefix = ''): string[] {
  let node = schema as { shape?: Record<string, unknown>; unwrap?: () => unknown; def?: { type?: string } };
  while (node.shape === undefined && typeof node.unwrap === 'function' && (node.def?.type === 'optional' || node.def?.type === 'default')) {
    node = node.unwrap() as typeof node;
  }
  if (node.shape === undefined) return [prefix];
  return Object.entries(node.shape).flatMap(([key, child]) => keyPaths(child, prefix === '' ? key : `${prefix}.${key}`));
}

function valueAt(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((at, key) => (at !== null && typeof at === 'object' ? (at as Record<string, unknown>)[key] : undefined), value);
}

describe('one usage event per completion (P-271)', () => {
  it('writes exactly one stored event per recorded call, with the cost of that call', () => {
    const r = rig();
    call(r, { cachedInput: 10_000, reasoning: 300 });
    call(r, { role: 'fast', outcome: 'length' });
    expect(r.store.events).toHaveLength(2);
    expect(r.store.events[0]).toMatchObject({
      taskId: 'task-1',
      botId: 'assistant',
      role: 'main',
      provider: 'hosted',
      model: 'big',
      input: 40_000,
      cachedInput: 10_000,
      output: 10_000,
      reasoning: 300,
      durationMs: 900,
      outcome: 'stop',
      costUsd: 0.5,
    });
    expect(r.store.events[1]).toMatchObject({ role: 'fast', outcome: 'length' });
    expect(r.updates).toEqual([
      { taskId: 'task-1', botId: 'assistant' },
      { taskId: 'task-1', botId: 'assistant' },
    ]);
  });

  it('rolls calls up by task, by bot and by day', () => {
    const r = rig();
    call(r);
    call(r, { taskId: 'task-2', botId: 'helper' });
    call(r, { taskId: 'task-1', botId: 'helper', runId: 'run-sub' });
    // A task is the top-level run together with the helpers it started: both bots' calls are in task-1.
    expect(r.meter.totals({ taskId: 'task-1' })).toMatchObject({ calls: 2, input: 80_000, output: 20_000 });
    expect(r.meter.totals({ botId: 'helper' })).toMatchObject({ calls: 2 });
    expect(r.meter.totals({})).toMatchObject({ calls: 3, costUsd: 1.5, costKnown: true });
    const summary = r.meter.summary();
    expect(summary.today.calls).toBe(3);
    expect(Object.keys(summary.byBot).sort()).toEqual(['assistant', 'helper']);
    expect(summary.days).toEqual([{ day: '2026-12-04', totals: summary.today }]);
    expect(summary.recentTasks.map((t) => t.taskId).sort()).toEqual(['task-1', 'task-2']);
  });
});

describe('cost is known, free, or unknown (P-272, P-274)', () => {
  it('counts a model on this PC as no charge and a model with no price as unknown, never zero', () => {
    const r = rig();
    call(r, { provider: 'ollama', model: 'small' });
    expect(r.meter.totals({ taskId: 'task-1' })).toMatchObject({ costUsd: 0, costKnown: true });
    call(r, { provider: 'hosted', model: 'unpriced' });
    const totals = r.meter.totals({ taskId: 'task-1' });
    expect(totals.costKnown).toBe(false);
    expect(totals.costUsd).toBe(0);
    expect(r.store.events[1]!.costUsd).toBeUndefined();

    const unknownOnly = rig();
    call(unknownOnly, { model: 'unpriced' });
    expect(unknownOnly.meter.totals({ taskId: 'task-1' }).costUsd).toBeUndefined();
    expect(unknownOnly.meter.totals({ taskId: 'task-1' }).costKnown).toBe(false);
  });

  it('keeps cached and reasoning figures absent until a server reports them', () => {
    const r = rig();
    call(r);
    expect(r.meter.totals({ taskId: 'task-1' }).cachedInput).toBeUndefined();
    expect(r.meter.totals({ taskId: 'task-1' }).reasoning).toBeUndefined();
    call(r, { cachedInput: 0, reasoning: 7 });
    expect(r.meter.totals({ taskId: 'task-1' }).cachedInput).toBe(0);
    expect(r.meter.totals({ taskId: 'task-1' }).reasoning).toBe(7);
  });

  it('treats prices that cannot be read as unknown cost', () => {
    const r = rig({
      prices: () => {
        throw new Error('no prices');
      },
    });
    call(r);
    expect(r.meter.totals({ taskId: 'task-1' })).toMatchObject({ costKnown: false, calls: 1 });
  });
});

describe('"Pause all bots"', () => {
  it('refuses every model call while it is on, in words that say how to carry on, and is not a limit that was reached', () => {
    let paused = false;
    const r = rig({ paused: () => paused });
    expect(r.meter.check(scope())).toEqual({ allowed: true });
    paused = true;
    const verdict = r.meter.check(scope());
    expect(verdict).toEqual({ allowed: false, limit: PAUSED_LIMIT, message: BACKGROUND_TEXTS.pausedRefusal });
    expect(BACKGROUND_TEXTS.pausedRefusal).toMatch(/All bots are paused.*Choose Resume/);
    // Every kind of run asks here before each model call: a helper and a scheduled run are held like a chat.
    expect(r.meter.check(scope({ depth: 1, taskId: 'other', botId: 'helper' })).allowed).toBe(false);
    expect(r.meter.check(scope({ tokenBudget: 200_000 })).allowed).toBe(false);
    paused = false;
    expect(r.meter.check(scope())).toEqual({ allowed: true });
  });

  it('a switch that cannot be read is not a pause, and the limits still hold', () => {
    const r = rig({
      paused: () => {
        throw new Error('settings unreadable');
      },
    });
    expect(r.meter.check(scope())).toEqual({ allowed: true });
    expect(r.meter.check(scope({ depth: 99 })).allowed).toBe(false);
  });
});

describe('hard budgets (P-276, D2, X-15)', () => {
  it('allows a run inside every limit', () => {
    const r = rig();
    call(r);
    expect(r.meter.check(scope())).toEqual({ allowed: true });
  });

  it('stops a scripted run before the model call that would start beyond the per-task money ceiling', () => {
    const r = rig();
    // Each call costs $0.50 and the default ceiling is $1.00 per task.
    let made = 0;
    let verdict = r.meter.check(scope());
    while (verdict.allowed && made < 20) {
      call(r);
      made += 1;
      verdict = r.meter.check(scope());
    }
    expect(made).toBe(2);
    expect(verdict).toMatchObject({ allowed: false, limit: 'perTaskCostUsd' });
    expect(verdict.allowed ? '' : verdict.message).toContain('$1.00');
    // Another task is not held back by this one's spending.
    expect(r.meter.check(scope({ taskId: 'task-2' }))).toEqual({ allowed: true });
  });

  it('counts a helper against its parent task', () => {
    const r = rig();
    call(r);
    call(r, { runId: 'run-sub', botId: 'helper', sessionId: 'sub-1' });
    expect(r.meter.check(scope({ runId: 'run-sub', botId: 'helper', depth: 1 }))).toMatchObject({ allowed: false, limit: 'perTaskCostUsd' });
  });

  it('applies the per-day money ceiling across tasks', () => {
    const r = rig();
    r.limits.value = BudgetLimits.parse({ perTaskCostUsd: 100, perDayCostUsd: 1.2 });
    call(r, { taskId: 'a' });
    call(r, { taskId: 'b' });
    expect(r.meter.check(scope({ taskId: 'c' }))).toEqual({ allowed: true });
    call(r, { taskId: 'c' });
    expect(r.meter.check(scope({ taskId: 'd' }))).toMatchObject({ allowed: false, limit: 'perDayCostUsd' });
  });

  it('applies token ceilings whether or not a price is known', () => {
    const r = rig();
    r.limits.value = BudgetLimits.parse({ perTaskTokens: 120_000, perDayTokens: 200_000 });
    for (let i = 0; i < 3; i += 1) call(r, { provider: 'hosted', model: 'unpriced' });
    expect(r.meter.check(scope())).toMatchObject({ allowed: false, limit: 'perTaskTokens' });
    call(r, { taskId: 'task-2', provider: 'ollama', model: 'small' });
    expect(r.meter.check(scope({ taskId: 'task-3' }))).toMatchObject({ allowed: false, limit: 'perDayTokens' });
  });

  it('never refuses a model on this PC for money: nothing was spent', () => {
    const r = rig();
    r.limits.value = BudgetLimits.parse({ perTaskCostUsd: 0, perDayCostUsd: 0 });
    for (let i = 0; i < 5; i += 1) call(r, { provider: 'ollama', model: 'small', input: 100, output: 100 });
    expect(r.meter.check(scope())).toEqual({ allowed: true });
  });

  it("holds a routine to its own token budget", () => {
    const r = rig();
    call(r, { provider: 'ollama', model: 'small' });
    expect(r.meter.check(scope({ tokenBudget: 60_000 }))).toEqual({ allowed: true });
    expect(r.meter.check(scope({ tokenBudget: 50_000 }))).toMatchObject({ allowed: false, limit: 'tokenBudget' });
  });

  it('refuses beyond the depth, worker and retry ceilings, and depth 4 at the default', () => {
    const r = rig();
    expect(r.meter.check(scope({ depth: 3 }))).toEqual({ allowed: true });
    expect(r.meter.check(scope({ depth: 4 }))).toMatchObject({ allowed: false, limit: 'maxDepth' });
    expect(r.meter.check(scope({ activeWorkers: 16 }))).toEqual({ allowed: true });
    expect(r.meter.check(scope({ activeWorkers: 17 }))).toMatchObject({ allowed: false, limit: 'maxWorkers' });
    expect(r.meter.check(scope({ retries: 3 }))).toEqual({ allowed: true });
    expect(r.meter.check(scope({ retries: 4 }))).toMatchObject({ allowed: false, limit: 'maxRetries' });
  });

  it('gives every refusal a plain sentence for the owner', () => {
    const r = rig();
    const verdicts = [r.meter.check(scope({ depth: 9 })), r.meter.check(scope({ activeWorkers: 99 })), r.meter.check(scope({ retries: 99 }))];
    for (const verdict of verdicts) {
      expect(verdict.allowed).toBe(false);
      if (!verdict.allowed) {
        expect(verdict.message.length).toBeGreaterThan(20);
        expect(verdict.message).not.toMatch(/maxDepth|maxWorkers|maxRetries|undefined|NaN/);
      }
    }
  });

  it('reads the limits on every check, so a raised limit lets the task continue', () => {
    const r = rig();
    call(r);
    call(r);
    expect(r.meter.check(scope()).allowed).toBe(false);
    r.limits.value = BudgetLimits.parse({ perTaskCostUsd: 5 });
    expect(r.meter.check(scope())).toEqual({ allowed: true });
  });
});

describe("a bot's own limits (D2)", () => {
  it('can lower the app-wide limits but never raise them', () => {
    const base = BudgetLimits.parse({});
    const tightened = tightenLimits(base, { perTaskCostUsd: 0.25, perDayCostUsd: 50, maxDepth: 1, maxWorkers: 64, extraRounds: { chat: 0, scheduled: 9, subagent: 0 } });
    expect(tightened).toMatchObject({ perTaskCostUsd: 0.25, perDayCostUsd: base.perDayCostUsd, maxDepth: 1, maxWorkers: base.maxWorkers });
    expect(tightened.extraRounds).toEqual({ chat: 0, scheduled: base.extraRounds.scheduled, subagent: 0 });
    expect(tightenLimits(base, undefined)).toEqual(base);

    const r = rig();
    r.botLimits['careful'] = { perTaskCostUsd: 0.4, perDayTokens: 50_000 };
    r.botLimits['greedy'] = { perTaskCostUsd: 1000 };
    call(r, { botId: 'careful', taskId: 't-careful' });
    expect(r.meter.check(scope({ botId: 'careful', taskId: 't-careful' }))).toMatchObject({ allowed: false, limit: 'perTaskCostUsd' });
    // Its own day limit is held against what that bot spent today, on any task.
    expect(r.meter.check(scope({ botId: 'careful', taskId: 't-other' }))).toMatchObject({ allowed: false, limit: 'perDayTokens' });
    call(r, { botId: 'greedy', taskId: 't-greedy' });
    call(r, { botId: 'greedy', taskId: 't-greedy' });
    expect(r.meter.check(scope({ botId: 'greedy', taskId: 't-greedy' }))).toMatchObject({ allowed: false, limit: 'perTaskCostUsd' });
    expect(r.meter.snapshot({ taskId: 't-careful', botId: 'careful' }).limits.perTaskCostUsd).toBe(0.4);
    expect(r.meter.snapshot({ taskId: 't-greedy', botId: 'greedy' }).limits.perTaskCostUsd).toBe(DEFAULT_LIMITS.perTaskCostUsd);
  });
});

describe('limits that cannot be read (P-275, X-44)', () => {
  it('fall back to the built-in defaults, never to no limit', () => {
    expect(readLimits(() => undefined)).toEqual(DEFAULT_LIMITS);
    expect(readLimits(() => ({ perTaskCostUsd: 'lots' }))).toEqual(DEFAULT_LIMITS);
    expect(readLimits(() => ({ ...DEFAULT_LIMITS, perTaskTokens: Number.POSITIVE_INFINITY }))).toEqual(DEFAULT_LIMITS);
    expect(
      readLimits(() => {
        throw new Error('disk gone');
      }),
    ).toEqual(DEFAULT_LIMITS);
  });

  it('a run that exceeds the default ceilings stops while the limits store is unreadable', () => {
    const r = rig();
    r.limits.fail = true;
    let made = 0;
    while (r.meter.check(scope()).allowed && made < 50) {
      call(r);
      made += 1;
    }
    // $0.50 a call against the built-in $1.00 per task.
    expect(made).toBe(2);
    expect(r.meter.check(scope())).toMatchObject({ allowed: false, limit: 'perTaskCostUsd' });
    expect(r.meter.check(scope({ taskId: 'fresh', depth: DEFAULT_LIMITS.maxDepth + 1 }))).toMatchObject({ allowed: false, limit: 'maxDepth' });
    expect(r.meter.snapshot({ taskId: 'task-1', botId: 'assistant' }).limits).toEqual(DEFAULT_LIMITS);

    r.limits.fail = false;
    r.limits.value = { garbage: true, perDayCostUsd: -5 };
    expect(r.meter.check(scope())).toMatchObject({ allowed: false, limit: 'perTaskCostUsd' });
  });

  it('a bot limit reader that throws leaves the app-wide limits in force', () => {
    const r = rig({
      botLimits: () => {
        throw new Error('roster gone');
      },
    });
    call(r);
    call(r);
    expect(r.meter.check(scope())).toMatchObject({ allowed: false, limit: 'perTaskCostUsd' });
  });
});

describe('periods reset lazily at the local day boundary (P-275)', () => {
  it('starts the day from zero on the first use after midnight, with no timer', () => {
    const r = rig();
    r.limits.value = BudgetLimits.parse({ perTaskCostUsd: 100, perDayCostUsd: 1 });
    r.clock.now = new Date(2026, 11, 4, 23, 58);
    call(r, { taskId: 'a' });
    call(r, { taskId: 'b' });
    expect(r.meter.check(scope({ taskId: 'c' }))).toMatchObject({ allowed: false, limit: 'perDayCostUsd' });
    expect(r.meter.snapshot({ taskId: 'c', botId: 'assistant' }).day.calls).toBe(2);

    r.clock.now = new Date(2026, 11, 5, 0, 1);
    expect(r.meter.check(scope({ taskId: 'c' }))).toEqual({ allowed: true });
    expect(r.meter.snapshot({ taskId: 'c', botId: 'assistant' }).day.calls).toBe(0);
    expect(r.meter.snapshot({ taskId: 'c', botId: 'assistant' }).bot.calls).toBe(0);
    // Yesterday is still in the summary, and a task that began yesterday keeps what it spent.
    expect(r.meter.summary().days.map((d) => d.day)).toEqual(['2026-12-04']);
    call(r, { taskId: 'a' });
    expect(r.meter.totals({ taskId: 'a' }).calls).toBe(2);
    expect(r.meter.summary().days.map((d) => d.day)).toEqual(['2026-12-05', '2026-12-04']);
    expect(r.meter.totals({ day: '2026-12-04' }).calls).toBe(2);
  });
});

describe('totals are rebuilt from the usage files at start', () => {
  it('a new meter over the same folder knows what was spent before', async () => {
    const now = new Date(2026, 11, 4, 10, 0);
    const options = (store: UsageStore): BudgetMeterOptions => ({
      limits: () => BudgetLimits.parse({}),
      prices: () => ({ 'hosted/big': { inputPerMTok: 10, outputPerMTok: 10 } }),
      providerIsLocal: () => false,
      store,
      now: () => now,
    });
    const event: UsageEvent = { at: now.toISOString(), runId: 'r', taskId: 'task-1', botId: 'assistant', sessionId: 's1', role: 'main', provider: 'hosted', model: 'big', input: 40_000, output: 10_000, durationMs: 1, outcome: 'stop' };

    const firstStore = createUsageStore(join(dir, 'usage'));
    const first = createBudgetMeter(options(firstStore));
    await first.ready();
    first.record(event);
    first.record({ ...event, at: new Date(2026, 11, 3, 10, 0).toISOString(), taskId: 'yesterday' });
    await firstStore.flush();

    const second = createBudgetMeter(options(createUsageStore(join(dir, 'usage'))));
    // A call recorded while the reload is still running is counted once.
    second.record(event);
    await second.ready();
    expect(second.totals({ taskId: 'task-1' })).toMatchObject({ calls: 2, costUsd: 1 });
    expect(second.check({ runId: 'r', taskId: 'task-1', botId: 'assistant', depth: 0, activeWorkers: 1 })).toMatchObject({ allowed: false, limit: 'perTaskCostUsd' });
    expect(second.totals({}).calls).toBe(2);
    expect(second.summary().days.map((d) => d.day)).toEqual(['2026-12-04', '2026-12-03']);
  });

  it('totals from earlier today count only once the read has finished, which is what ready() waits for (M12)', async () => {
    const earlier: UsageEvent = { at: new Date(2026, 11, 4, 8, 0).toISOString(), runId: 'r0', taskId: 'old-task', botId: 'assistant', sessionId: 's', role: 'main', provider: 'ollama', model: 'm', input: 900, output: 100, durationMs: 1, outcome: 'stop' };
    const store = memoryStore();
    let release: (events: UsageEvent[]) => void = () => undefined;
    store.readSince = () => new Promise<UsageEvent[]>((resolve) => (release = resolve));
    const r = rig({ store });
    r.limits.value = BudgetLimits.parse({ perDayTokens: 1000 });
    // Before the read ends the day looks unused: this is the window the host closes by waiting for ready().
    expect(r.meter.check(scope()).allowed).toBe(true);
    release([earlier]);
    await r.meter.ready();
    expect(r.meter.check(scope())).toMatchObject({ allowed: false, limit: 'perDayTokens' });
  });

  it('a store that cannot be read says so once, and leaves an empty meter that still enforces limits', async () => {
    const store = memoryStore();
    store.readSince = () => Promise.reject(new Error('unreadable'));
    const said: unknown[] = [];
    const r = rig({ store, onLoadError: (error) => said.push(error) });
    await r.meter.ready();
    expect(said).toHaveLength(1);
    expect(String(said[0])).toContain('unreadable');
    expect(r.meter.check(scope({ depth: 4 })).allowed).toBe(false);
    expect(r.meter.check(scope()).allowed).toBe(true);
  });
});

describe('every meter field has a writer (P-273)', () => {
  it('a snapshot after one call and one context report leaves no reported key unwritten', () => {
    const r = rig();
    call(r, { cachedInput: 100, reasoning: 5 });
    r.meter.setContext('task-1', { used: 5000, budget: 100_000, window: 128_000, estimated: true, parts: { system: 900, tools: 600, messages: 3400, note: 100, overhead: 1500 } });
    const snapshot = r.meter.snapshot({ taskId: 'task-1', botId: 'assistant' });
    expect(MeterSnapshot.safeParse(snapshot).success).toBe(true);

    const paths = keyPaths(MeterSnapshot);
    // The walk really reaches the nested and optional keys.
    expect(paths).toEqual(expect.arrayContaining(['task.cachedInput', 'day.costUsd', 'limits.extraRounds.subagent', 'context.window', 'context.parts.overhead']));
    const unwritten = paths.filter((path) => valueAt(snapshot, path) === undefined);
    expect(unwritten).toEqual([]);
  });

  it('the real loop writes every key itself: one turn with the real meter wired as the host wires it leaves none unwritten', async () => {
    // Priced, so the cost keys have a writer too.
    const h = createLoopHarness({ script: [{ text: 'Four.', reasoning: 'two and two', usage: { input: 1200, output: 40, cachedInput: 300, reasoning: 12 } }] });
    // The meter's day is the loop's day.
    const r = rig({ providerIsLocal: () => false, now: () => h.deps.now() });
    r.prices['local/test-model'] = { inputPerMTok: 10, outputPerMTok: 10 };
    Object.assign(h.budget, { window: 65_536 });
    h.deps.services.meter = r.meter;
    const tasks: string[] = [];
    h.deps.extras = {
      ...h.deps.extras,
      meterContext: (taskId, context) => {
        tasks.push(taskId);
        r.meter.setContext(taskId, context);
      },
    };
    const result = await h.run();
    expect(result.exit).toBe('completed');
    expect(tasks.length).toBeGreaterThan(0);

    const snapshot = r.meter.snapshot({ taskId: tasks[0] ?? '', botId: 'assistant' });
    expect(MeterSnapshot.safeParse(snapshot).success).toBe(true);
    const unwritten = keyPaths(MeterSnapshot).filter((path) => valueAt(snapshot, path) === undefined);
    expect(unwritten).toEqual([]);
    // And they hold what the model reported, not defaults.
    expect(snapshot.task).toMatchObject({ calls: 1, input: 1200, output: 40, cachedInput: 300, reasoning: 12 });
    expect(snapshot.context).toMatchObject({ window: 65_536, estimated: true });
    expect(snapshot.context?.used).toBeGreaterThan(0);
  });

  it('the context figure is replaced, not added up, and is kept apart from usage', () => {
    const r = rig();
    const parts = { system: 1, tools: 1, messages: 1, note: 0, overhead: 2 };
    r.meter.setContext('task-1', { used: 5000, budget: 100_000, estimated: false, parts });
    r.meter.setContext('task-1', { used: 7000, budget: 100_000, estimated: false, parts });
    expect(r.meter.snapshot({ taskId: 'task-1', botId: 'assistant' }).context?.used).toBe(7000);
    expect(r.meter.snapshot({ taskId: 'task-1', botId: 'assistant' }).task.calls).toBe(0);
    expect(r.meter.snapshot({ taskId: 'other', botId: 'assistant' }).context).toBeUndefined();
    r.meter.setContext('task-1', undefined);
    expect(r.meter.snapshot({ taskId: 'task-1', botId: 'assistant' }).context).toBeUndefined();
  });
});

describe('the limits editor covers every limit (D2)', () => {
  it('has a field for each key of the limits, so no limit is invisible to the owner', () => {
    const flat = Object.keys(DEFAULT_LIMITS).filter((key) => key !== 'extraRounds');
    expect(LIMIT_FIELDS.map((field) => field.key).sort()).toEqual(flat.sort());
    expect(ROUND_FIELDS.map((field) => field.key).sort()).toEqual(Object.keys(DEFAULT_LIMITS.extraRounds).sort());
  });

  it('hands back limits only when every value is one the app accepts', () => {
    const draft = {
      perTaskCostUsd: '2.5',
      perDayCostUsd: '10',
      perTaskTokens: '500000',
      perDayTokens: '4000000',
      maxWorkers: '4',
      maxDepth: '2',
      maxRetries: '1',
      stepBudget: '30',
      'round-chat': '2',
      'round-scheduled': '0',
      'round-subagent': '0',
    };
    expect(parseLimitsDraft(draft)).toEqual({ perTaskCostUsd: 2.5, perDayCostUsd: 10, perTaskTokens: 500_000, perDayTokens: 4_000_000, maxWorkers: 4, maxDepth: 2, maxRetries: 1, stepBudget: 30, extraRounds: { chat: 2, scheduled: 0, subagent: 0 } });
    // An emptied field is not "no limit": the draft is refused and the limits in force stay.
    expect(parseLimitsDraft({ ...draft, perTaskCostUsd: '' })).toBeNull();
    expect(parseLimitsDraft({ ...draft, perDayTokens: 'unlimited' })).toBeNull();
    expect(parseLimitsDraft({ ...draft, maxWorkers: '0' })).toBeNull();
    expect(parseLimitsDraft({ ...draft, maxDepth: '9' })).toBeNull();
    expect(parseLimitsDraft({ ...draft, perTaskCostUsd: '-1' })).toBeNull();
    expect(parseLimitsDraft({ ...draft, stepBudget: '2.5' })).toBeNull();
  });
});

describe('one helper\'s own ceiling inside a task it shares (goals)', () => {
  it('counts what each conversation used by itself, although they spend on one task', () => {
    const r = rig();
    call(r, { sessionId: 'task-g1', input: 1000, output: 100 });
    call(r, { sessionId: 'sub-g1-a', input: 4000, output: 500 });
    call(r, { sessionId: 'sub-g1-a', input: 2000, output: 500 });
    call(r, { sessionId: 'sub-g1-b', input: 300, output: 50 });
    expect(r.meter.totals({ sessionId: 'sub-g1-a' })).toMatchObject({ input: 6000, output: 1000, calls: 2 });
    expect(r.meter.totals({ sessionId: 'sub-g1-b' })).toMatchObject({ input: 300, output: 50, calls: 1 });
    expect(r.meter.totals({ sessionId: 'never-seen' })).toMatchObject({ input: 0, output: 0, calls: 0 });
    // The task is still the sum of all of them: the app-wide limit per task holds for the goal as a whole.
    expect(r.meter.totals({ taskId: 'task-1' })).toMatchObject({ input: 7300, output: 1150, calls: 4 });
  });

  it('refuses the helper that has used its own tokens, and only that one', () => {
    const r = rig();
    call(r, { sessionId: 'sub-g1-a', input: 4000, output: 1000 });
    call(r, { sessionId: 'sub-g1-b', input: 300, output: 50 });
    const a = r.meter.check(scope({ sessionId: 'sub-g1-a', sessionTokenBudget: 5000 }));
    expect(a).toMatchObject({ allowed: false, limit: 'taskTokens' });
    expect(a.allowed ? '' : a.message).toBe('This task has used the 5,000 tokens it was given, so it was stopped.');
    expect(r.meter.check(scope({ sessionId: 'sub-g1-b', sessionTokenBudget: 5000 }))).toEqual({ allowed: true });
    // A budget without a conversation, or a conversation without a budget, checks nothing extra.
    expect(r.meter.check(scope({ sessionTokenBudget: 1 }))).toEqual({ allowed: true });
    expect(r.meter.check(scope({ sessionId: 'sub-g1-a' }))).toEqual({ allowed: true });
  });

  it('is rebuilt from the usage files after a restart, like every other total', async () => {
    const at = new Date(2026, 11, 4, 9, 0, 0).toISOString();
    const earlier: UsageEvent = { at, runId: 'r', taskId: 'task-1', botId: 'assistant', sessionId: 'sub-g1-a', role: 'main', provider: 'hosted', model: 'big', input: 900, output: 100, durationMs: 1, outcome: 'stop' };
    const r = rig({ initial: [earlier] });
    await r.meter.ready();
    expect(r.meter.totals({ sessionId: 'sub-g1-a' })).toMatchObject({ input: 900, output: 100, calls: 1 });
  });
});
