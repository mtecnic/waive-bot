/**
 * Ledger row P-262: a summary prepared in the background, only on real
 * growth, with failures remembered; and `compactIfNeeded` using it.
 */
import { describe, expect, it } from 'vitest';
import { createContextBudget } from '../../src/agent-host/context/budget';
import type { ContextBudget, ContextMeasure } from '../../src/agent-host/context/budget';
import { compactIfNeeded, conversationChars, SUMMARY_HEADING } from '../../src/agent-host/context/compaction';
import type { CompactionDeps, CompactionState, PreparedSummary } from '../../src/agent-host/context/compaction';
import { createPresummariser, nearSpendingLimit, PRESUMMARY_GROWTH, PRESUMMARY_MIN_MESSAGES, PRESUMMARY_PRESSURE } from '../../src/agent-host/context/presummary';
import type { PresummaryInput } from '../../src/agent-host/context/presummary';
import type { CompactionRecord, StoredMessage } from '../../src/agent-host/contracts';
import { STANDARD_PROFILE } from '../../src/agent-host/profile';
import { createLedger } from '../../src/agent-host/runs/ledger';
import { BudgetLimits, emptyTotals } from '../../src/shared/budgets';
import type { MeterSnapshot } from '../../src/shared/budgets';
import type { StreamEvent } from '../../src/shared/events';
import { Settings } from '../../src/shared/settings';

const P = STANDARD_PROFILE.compaction;
const at = '2026-03-01T09:00:00.000Z';
const GOOD = [`${SUMMARY_HEADING}`, 'Finish the March invoice summary for Acme.', '', '## Completed Actions', '1. Read invoices/acme-0301.md and invoices/acme-0315.md.', '2. Created reports/draft.md.'].join('\n');

/** `count` plain messages, alternating user and assistant, each 400 characters. */
function history(count: number): StoredMessage[] {
  const out: StoredMessage[] = [];
  for (let n = 1; n <= count; n += 1) out.push({ id: `m${String(n)}`, role: n % 2 === 1 ? 'user' : 'assistant', content: `Message ${String(n)} `.padEnd(400, 'x'), turnId: `t${String(Math.ceil(n / 2))}`, at });
  return out;
}

function budgetAt(): ContextBudget {
  const real = createContextBudget({ window: 65_536, thinking: false, windowSource: 'measured' });
  return Object.assign(Object.create(real) as ContextBudget, { pressure: (m: ContextMeasure) => m.used / m.budget, wouldOverflow: (m: ContextMeasure) => m.used > m.budget });
}
function measureAt(pressure: number): ContextMeasure {
  return { system: 0, tools: 0, messages: Math.round(pressure * 1000), note: 0, overhead: 0, used: Math.round(pressure * 1000), budget: 1000 };
}
function spend(over: Partial<MeterSnapshot> = {}): MeterSnapshot {
  return { task: emptyTotals(), bot: emptyTotals(), day: emptyTotals(), limits: BudgetLimits.parse({}), ...over };
}

interface Gate {
  release(): void;
}

/** A model whose replies are scripted and can be held back until the test lets them go. */
function model(script: ({ text?: string; error?: boolean } | undefined)[] = [], hold = false) {
  const calls: { user: string }[] = [];
  const waiting: (() => void)[] = [];
  const complete: CompactionDeps['complete'] = async function* (req, signal): AsyncIterable<StreamEvent> {
    const last = req.messages[req.messages.length - 1];
    calls.push({ user: typeof last?.content === 'string' ? last.content : '' });
    const step = script[calls.length - 1] ?? { text: GOOD };
    if (hold) await new Promise<void>((resolve) => waiting.push(resolve));
    else await Promise.resolve();
    if (signal.aborted) {
      yield { type: 'finish', reason: 'aborted' };
      return;
    }
    if (step.error === true) {
      yield { type: 'error', error: { kind: 'network', message: 'down' } };
      yield { type: 'finish', reason: 'error' };
      return;
    }
    yield { type: 'text-delta', text: step.text ?? GOOD };
    yield { type: 'finish', reason: 'stop' };
  };
  const gate: Gate = { release: () => waiting.splice(0).forEach((go) => go()) };
  return { complete, calls, gate };
}

function rig(options: { enabled?: boolean } = {}) {
  let enabled = options.enabled ?? true;
  const logs: string[] = [];
  const presummary = createPresummariser({ enabled: () => enabled, now: () => new Date(at), log: (message) => void logs.push(message) });
  const input = (messages: StoredMessage[], complete: CompactionDeps['complete'], over: Partial<PresummaryInput> = {}): PresummaryInput => ({
    sessionId: 's1',
    turnId: 't',
    history: messages,
    measure: measureAt(0.6),
    budget: budgetAt(),
    ledger: createLedger(),
    complete,
    profile: P,
    spend: spend(),
    signal: new AbortController().signal,
    ...over,
  });
  return { presummary, input, logs, setEnabled: (value: boolean) => (enabled = value) };
}

/** Lets background work that needs no release run to its end. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

describe('P-262: when a summary is prepared ahead of time', () => {
  it('is off unless the owner switched it on (settings.agent.presummary defaults to false)', async () => {
    expect(Settings.parse({}).agent.presummary).toBe(false);
    const { presummary, input } = rig({ enabled: false });
    const m = model();
    presummary.consider(input(history(40), m.complete));
    await settle();
    expect(m.calls).toHaveLength(0);
    expect(presummary.take('s1', history(40))).toBeUndefined();
  });

  it('the numbers are the earlier project\'s: half the window, a dozen new messages', () => {
    expect([PRESUMMARY_PRESSURE, PRESUMMARY_GROWTH, PRESUMMARY_MIN_MESSAGES]).toEqual([0.5, 12, 12]);
  });

  const quiet: { name: string; messages: number; over: Partial<PresummaryInput> }[] = [
    { name: 'below half the window', messages: 40, over: { measure: measureAt(0.49) } },
    { name: 'fewer than twelve older messages', messages: P.keepRecent + PRESUMMARY_MIN_MESSAGES - 1, over: {} },
    { name: 'the task has used four fifths of its tokens', messages: 40, over: { spend: spend({ task: { ...emptyTotals(), input: 1_500_000, output: 100_000 } }) } },
    { name: 'the day has used four fifths of its money', messages: 40, over: { spend: spend({ day: { ...emptyTotals(), costUsd: 4 } }) } },
    { name: 'the turn was already stopped', messages: 40, over: { signal: AbortSignal.abort() } },
  ];
  it.each(quiet)('starts nothing when $name', async ({ messages, over }) => {
    const { presummary, input } = rig();
    const m = model();
    presummary.consider(input(history(messages), m.complete, over));
    await settle();
    expect(m.calls).toHaveLength(0);
  });

  it('starts one at exactly half the window with twelve older messages, and covers all but the recent ones', async () => {
    const { presummary, input } = rig();
    const m = model();
    const messages = history(P.keepRecent + PRESUMMARY_MIN_MESSAGES);
    presummary.consider(input(messages, m.complete, { measure: measureAt(0.5) }));
    await settle();
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0]?.user).toContain('Message 12 ');
    expect(m.calls[0]?.user).not.toContain('Message 13 ');
    const ready = presummary.take('s1', messages);
    expect(ready).toEqual({ summary: GOOD, hidesThroughId: 'm12', replacedCount: 12, replacedChars: conversationChars(messages.slice(0, 12)) });
  });

  it('starts at most one per conversation however many steps ask (the earlier project started one at every step)', async () => {
    const { presummary, input } = rig();
    const m = model([], true);
    for (let n = 40; n < 80; n += 2) presummary.consider(input(history(n), m.complete));
    await settle();
    expect(m.calls).toHaveLength(1);
    // Another conversation is not held up by this one.
    presummary.consider(input(history(40), m.complete, { sessionId: 's2' }));
    await settle();
    expect(m.calls).toHaveLength(2);
    m.gate.release();
    await settle();
  });

  it('after one is ready, waits for twelve more messages, then folds only the new ones onto it', async () => {
    const { presummary, input } = rig();
    const m = model();
    presummary.consider(input(history(40), m.complete));
    await settle();
    expect(m.calls).toHaveLength(1);
    // 11 new older messages: not yet.
    presummary.consider(input(history(51), m.complete));
    await settle();
    expect(m.calls).toHaveLength(1);
    presummary.consider(input(history(52), m.complete));
    await settle();
    expect(m.calls).toHaveLength(2);
    expect(m.calls[1]?.user).toContain('SUMMARY SO FAR:');
    expect(m.calls[1]?.user).toContain('Message 33 ');
    expect(m.calls[1]?.user).not.toContain('Message 32 ');
    expect(presummary.take('s1', history(52))).toMatchObject({ hidesThroughId: 'm44', replacedCount: 44 });
  });

  it('remembers a failure and does not ask again until the conversation has grown by twelve (273 identical retries in the earlier project)', async () => {
    const { presummary, input, logs } = rig();
    const m = model([{ error: true }]);
    presummary.consider(input(history(40), m.complete));
    await settle();
    expect(m.calls).toHaveLength(1);
    expect(logs.join('\n')).toContain('not trying again until the conversation has grown');
    // Every later step with a few more messages: nothing.
    for (let n = 41; n <= 51; n += 1) presummary.consider(input(history(n), m.complete));
    await settle();
    expect(m.calls).toHaveLength(1);
    expect(presummary.take('s1', history(51))).toBeUndefined();
    presummary.consider(input(history(52), m.complete));
    await settle();
    expect(m.calls).toHaveLength(2);
    expect(presummary.take('s1', history(52))).toMatchObject({ replacedCount: 44 });
  });

  it('a summary the check rejects twice counts as a failure too', async () => {
    const { presummary, input } = rig();
    const m = model([{ text: 'Let me continue with the work.' }, { text: 'Sure, carrying on.' }]);
    presummary.consider(input(history(40), m.complete));
    await settle();
    expect(m.calls).toHaveLength(2);
    expect(presummary.take('s1', history(40))).toBeUndefined();
    presummary.consider(input(history(42), m.complete));
    await settle();
    expect(m.calls).toHaveLength(2);
  });

  it('a stopped turn stops the work, and that is not remembered as a failure', async () => {
    const { presummary, input } = rig();
    const m = model([], true);
    const stop = new AbortController();
    presummary.consider(input(history(40), m.complete, { signal: stop.signal }));
    await settle();
    stop.abort();
    m.gate.release();
    await settle();
    expect(presummary.take('s1', history(40))).toBeUndefined();
    const again = model();
    presummary.consider(input(history(40), again.complete));
    await settle();
    expect(again.calls).toHaveLength(1);
  });

  it('drop stops and forgets: a result that arrives afterwards belongs to nobody', async () => {
    const { presummary, input } = rig();
    const m = model([], true);
    presummary.consider(input(history(40), m.complete));
    await settle();
    presummary.drop('s1');
    m.gate.release();
    await settle();
    expect(presummary.take('s1', history(40))).toBeUndefined();
  });

  it('never throws, whatever it is handed', () => {
    const { presummary } = rig();
    expect(() => presummary.consider({} as never)).not.toThrow();
    expect(presummary.take('nobody', [])).toBeUndefined();
    expect(() => presummary.drop('nobody')).not.toThrow();
  });

  it('nearSpendingLimit ignores money when no cost is known', () => {
    expect(nearSpendingLimit(spend())).toBe(false);
    expect(nearSpendingLimit(spend({ task: { ...emptyTotals(), costUsd: 0.8 } }))).toBe(true);
    expect(nearSpendingLimit(spend({ task: { ...emptyTotals(), costUsd: 0.79 } }))).toBe(false);
    expect(nearSpendingLimit(spend({ day: { ...emptyTotals(), input: 8_000_000 } }))).toBe(true);
  });
});

describe('P-262: take hands over only what still matches', () => {
  async function ready() {
    const r = rig();
    const m = model();
    r.presummary.consider(r.input(history(40), m.complete));
    await settle();
    return r.presummary;
  }

  it('the same conversation, grown: handed over once', async () => {
    const presummary = await ready();
    expect(presummary.take('s1', history(60))).toMatchObject({ hidesThroughId: 'm32', replacedCount: 32 });
    expect(presummary.take('s1', history(60))).toBeUndefined();
  });

  it('a conversation whose start changed (summarised or trimmed meanwhile): nothing', async () => {
    const presummary = await ready();
    expect(presummary.take('s1', history(60).slice(4))).toBeUndefined();
  });

  it('a covered message whose text changed: nothing', async () => {
    const presummary = await ready();
    const changed = history(60).map((message) => (message.id === 'm5' ? { ...message, content: 'edited' } : message));
    expect(presummary.take('s1', changed)).toBeUndefined();
  });

  it('another conversation: nothing', async () => {
    const presummary = await ready();
    expect(presummary.take('s2', history(60))).toBeUndefined();
  });
});

describe('P-262: compactIfNeeded uses a prepared summary', () => {
  function run(messages: StoredMessage[], prepared: PreparedSummary | undefined, options: { pressure?: number; afterOverflow?: boolean; script?: { text?: string }[] } = {}) {
    const m = model(options.script ?? []);
    const logs: string[] = [];
    let ids = 0;
    let asked = 0;
    const deps: CompactionDeps = {
      complete: m.complete,
      profile: P,
      newId: () => `id-${String((ids += 1))}`,
      now: () => new Date(at),
      log: (message) => void logs.push(message),
      prepared: () => {
        asked += 1;
        return prepared;
      },
    };
    const state: CompactionState = { sessionId: 's1', turnId: 'turn-9', history: messages, measure: measureAt(options.pressure ?? 0.9), budget: budgetAt(), ledger: createLedger(), afterOverflow: options.afterOverflow ?? false, signal: new AbortController().signal };
    return compactIfNeeded(deps, state).then((result) => ({ result, calls: m.calls, logs, asked: () => asked }));
  }
  const messages = history(60);
  const prep = (count: number, summary = GOOD): PreparedSummary => ({ summary, hidesThroughId: `m${String(count)}`, replacedCount: count, replacedChars: conversationChars(messages.slice(0, count)) });

  it('is not even asked while no summary is due', async () => {
    const { result, asked } = await run(messages, prep(40), { pressure: 0.5 });
    expect(result.compacted).toBe(false);
    expect(asked()).toBe(0);
  });

  it('takes it in place of a model call and hides exactly what it covers', async () => {
    const { result, calls, asked } = await run(messages, prep(40));
    expect(asked()).toBe(1);
    expect(calls).toHaveLength(0);
    const record = result.record as CompactionRecord;
    expect(record).toMatchObject({ kind: 'compaction', hidesThroughId: 'm40', replacedCount: 40 });
    expect(record.summary).toContain('Finish the March invoice summary for Acme.');
  });

  it('without one, the model is asked as before and everything older is hidden', async () => {
    const { result, calls } = await run(messages, undefined);
    expect(calls).toHaveLength(1);
    expect(result.record).toMatchObject({ hidesThroughId: `m${String(60 - P.keepRecent)}`, replacedCount: 60 - P.keepRecent });
  });

  const unusable: { name: string; prepared: PreparedSummary }[] = [
    { name: 'it names a message that is not where it says', prepared: { ...prep(40), hidesThroughId: 'm39' } },
    { name: 'the size of what it covers changed', prepared: { ...prep(40), replacedChars: prep(40).replacedChars + 1 } },
    { name: 'it reaches into the messages being kept', prepared: prep(58) },
    { name: 'it covers nothing', prepared: { ...prep(40), replacedCount: 0 } },
    { name: 'it lacks the heading every summary must open with', prepared: prep(40, 'Let me verify the final state of the code and carry on with the remaining work.') },
    { name: 'it is one line for sixteen thousand characters', prepared: prep(40, `${SUMMARY_HEADING}\nDo it.`) },
  ];
  it.each(unusable)('validates it like any other: not used when $name', async ({ prepared }) => {
    const { result, calls } = await run(messages, prepared);
    expect(calls).toHaveLength(1);
    expect(result.record).toMatchObject({ replacedCount: 60 - P.keepRecent });
  });

  it('when the request does not fit, the rest is folded onto it instead of starting over', async () => {
    const { result, calls } = await run(messages, prep(40), { afterOverflow: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.user).toContain('SUMMARY SO FAR:');
    expect(calls[0]?.user).toContain('Message 41 ');
    expect(calls[0]?.user).not.toContain('Message 40 ');
    expect(result.record).toMatchObject({ hidesThroughId: `m${String(60 - P.keepOnOverflow)}`, replacedCount: 60 - P.keepOnOverflow });
  });

  it('a supplier that throws means there is none', async () => {
    const m = model();
    const result = await compactIfNeeded(
      { complete: m.complete, profile: P, newId: () => 'id', now: () => new Date(at), log: () => undefined, prepared: () => { throw new Error('broken'); } },
      { sessionId: 's1', turnId: 't', history: messages, measure: measureAt(0.9), budget: budgetAt(), ledger: createLedger(), afterOverflow: false, signal: new AbortController().signal },
    );
    expect(m.calls).toHaveLength(1);
    expect(result.compacted).toBe(true);
  });

  it('end to end: prepared in the background at 60 %, used at 90 % with no call', async () => {
    const { presummary, input } = rig();
    const background = model();
    presummary.consider(input(history(40), background.complete));
    await settle();
    const foreground = model();
    const grown = history(48);
    const result = await compactIfNeeded(
      { complete: foreground.complete, profile: P, newId: () => 'id', now: () => new Date(at), log: () => undefined, prepared: (h) => presummary.take('s1', h) },
      { sessionId: 's1', turnId: 't', history: grown, measure: measureAt(0.9), budget: budgetAt(), ledger: createLedger(), afterOverflow: false, signal: new AbortController().signal },
    );
    expect(background.calls).toHaveLength(1);
    expect(foreground.calls).toHaveLength(0);
    expect(result.record).toMatchObject({ kind: 'compaction', hidesThroughId: 'm32', replacedCount: 32 });
  });
});
