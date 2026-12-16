import { describe, expect, it, vi } from 'vitest';
import { createBudgetMeter } from '../../src/agent-host/budgets/meter';
import type { AgentTurnRequest, RunRegistry, SpillStore, ToolRunContext, TurnResult } from '../../src/agent-host/contracts';
import { STANDARD_PROFILE } from '../../src/agent-host/profile';
import { createRoster } from '../../src/agent-host/roster/roster';
import { createSubagentRunner, LOCAL_SUBAGENT, READ_ONLY_TOOLS } from '../../src/agent-host/roster/subagent';
import type { SubagentRunnerOptions } from '../../src/agent-host/roster/subagent';
import { createRunRegistry } from '../../src/agent-host/runs/runRegistry';
import { REFUSALS } from '../../src/agent-host/tools/refusals';
import { BudgetLimits, emptyTotals } from '../../src/shared/budgets';
import type { StreamEvent } from '../../src/shared/events';
import { Settings } from '../../src/shared/settings';
import { BUILTIN_TOOL_NAMES } from '../../src/shared/tools';
import { WAIT } from '../fixtures/waits';

const settings = Settings.parse({
  bots: [
    { id: 'assistant', name: 'Assistant', tools: ['read_file', 'delegate'], delegateTo: ['helper'] },
    {
      id: 'helper',
      name: 'Helper',
      prompt: 'You look things up.',
      tools: ['read_file', 'list_files', 'write_file', 'run_command', 'delegate', 'schedule_task', 'memory_search', 'remember'],
      delegateTo: ['assistant'],
    },
  ],
});

interface Rig {
  requests: { req: AgentTurnRequest; signal: AbortSignal }[];
  spilled: { sessionId: string; label: string; text: string }[];
  runs: RunRegistry;
  meter: ReturnType<typeof createBudgetMeter>;
  limits: { value: BudgetLimits; fail: boolean };
  run: ReturnType<typeof createSubagentRunner>;
  parent(over?: Partial<ToolRunContext>): ToolRunContext;
}

type TurnFn = SubagentRunnerOptions['runTurn'];

const done = (text: string, over: Partial<TurnResult> = {}): TurnResult => ({ exit: 'completed', outcome: 'done', finalText: text, totals: emptyTotals(), filesWritten: [], ...over });

function rig(turn: TurnFn, over: Partial<SubagentRunnerOptions> = {}): Rig {
  const requests: Rig['requests'] = [];
  const spilled: Rig['spilled'] = [];
  const limits = { value: BudgetLimits.parse({}), fail: false };
  const readLimits = (): BudgetLimits => {
    if (limits.fail) throw new Error('unreadable');
    return limits.value;
  };
  const runs = createRunRegistry({ limits: readLimits, onStatus: () => undefined, now: () => new Date() });
  const meter = createBudgetMeter({
    limits: readLimits,
    prices: () => ({ 'hosted/big': { inputPerMTok: 10, outputPerMTok: 10 } }),
    providerIsLocal: () => false,
    store: { append: () => Promise.resolve(), readSince: () => Promise.resolve([]), flush: () => Promise.resolve() },
    now: () => new Date(),
  });
  const spill: SpillStore = {
    spill: ({ sessionId }, label, text) => {
      spilled.push({ sessionId, label, text });
      return Promise.resolve({ path: `/scratch/${sessionId}/spill-${spilled.length}-${label}.txt`, lines: text.split('\n').length, bytes: text.length });
    },
    preview: (text) => text,
    isSpillPath: () => false,
    prune: () => Promise.resolve(),
  };
  let n = 0;
  const run = createSubagentRunner({
    runTurn: (req, emit, signal) => {
      requests.push({ req, signal });
      return turn(req, emit, signal);
    },
    runs,
    limits: readLimits,
    spill,
    profile: () => STANDARD_PROFILE,
    newId: () => `id${++n}`,
    ...over,
  });
  const roster = createRoster(() => settings);
  const parent = (o: Partial<ToolRunContext> = {}): ToolRunContext =>
    ({
      botId: 'assistant',
      bot: roster.get('assistant'),
      runId: 'run-parent',
      taskId: 'task-1',
      sessionId: 'chat-1',
      turnId: 'turn-1',
      depth: 0,
      runKind: 'chat',
      unattended: false,
      signal: new AbortController().signal,
      services: { roster, meter, runs },
      ...o,
    }) as unknown as ToolRunContext;
  return { requests, spilled, runs, meter, limits, run, parent };
}

const spec = (over: Partial<Parameters<Rig['run']>[0]> = {}): Parameters<Rig['run']>[0] => ({ botId: 'helper', task: 'Find where the invoices are kept.', readOnly: false, ...over });

describe('a helper runs a fresh loop (P-284)', () => {
  it('gets only the task, its own bot and tools, and nothing of the parent\'s history', async () => {
    const r = rig(() => Promise.resolve(done('They are in /invoices.')));
    const report = await r.run(spec(), r.parent());
    expect(report.ok).toBe(true);
    expect(r.requests).toHaveLength(1);
    const { req } = r.requests[0]!;
    expect(req.input).toEqual({ text: 'Find where the invoices are kept.' });
    expect(req.history).toBeUndefined();
    expect(req.botId).toBe('helper');
    expect(req.runKind).toBe('subagent');
    // A new session of its own, marked as a helper's by its prefix; never the parent's session.
    expect(req.sessionId).toBe('sub-id1');
    expect(req.sessionId).not.toBe('chat-1');
    expect(req.systemPromptKind).toBe('default');
    expect(req.model).toBeUndefined();
    expect(req.steer).toBeUndefined();
    expect(report.sessionId).toBe('sub-id1');
  });

  it('shares the parent task, so budgets and undo cover it, and sits one level deeper', async () => {
    const r = rig(() => Promise.resolve(done('ok')));
    await r.run(spec(), r.parent({ depth: 1, runId: 'run-mid', taskId: 'task-9' } as Partial<ToolRunContext>));
    expect(r.requests[0]!.req.parent).toEqual({ runId: 'run-mid', depth: 1, taskId: 'task-9' });
  });

  it('has its own time limit from the profile, and three times as long with a model on this PC (P-343)', async () => {
    const hosted = rig(() => Promise.resolve(done('ok')));
    await hosted.run(spec(), hosted.parent());
    expect(hosted.requests[0]!.req.deadlineMs).toBe(STANDARD_PROFILE.subagent.timeoutMs);
    expect(STANDARD_PROFILE.subagent).toMatchObject({ steps: 10, timeoutMs: 600_000, reportChars: 4000 });

    const local = rig(() => Promise.resolve(done('ok')), { isLocalModel: (bot) => bot.id === 'helper' });
    await local.run(spec(), local.parent());
    expect(local.requests[0]!.req.deadlineMs).toBe(1_800_000);
    expect(LOCAL_SUBAGENT).toEqual({ timeoutFactor: 3, atOnce: 1 });
  });

  it('cannot schedule, and a read-only helper gets read tools and the thin prompt only', async () => {
    const r = rig(() => Promise.resolve(done('ok')));
    await r.run(spec(), r.parent());
    expect(r.requests[0]!.req.toolNames).toEqual(['read_file', 'list_files', 'write_file', 'run_command', 'delegate', 'memory_search', 'remember']);
    await r.run(spec({ readOnly: true }), r.parent());
    expect(r.requests[1]!.req.toolNames).toEqual(['read_file', 'list_files', 'memory_search']);
    expect(r.requests[1]!.req.systemPromptKind).toBe('readonly-subagent');
    // The caller can narrow the helper's tools further but never add one the helper's bot does not have.
    await r.run(spec({ toolNames: ['read_file', 'web_fetch', 'schedule_task'] }), r.parent());
    expect(r.requests[2]!.req.toolNames).toEqual(['read_file']);
    for (const name of READ_ONLY_TOOLS) expect(BUILTIN_TOOL_NAMES).toContain(name);
    for (const name of ['write_file', 'edit_file', 'delete_file', 'run_command', 'delegate', 'schedule_task', 'remember', 'daily_note']) expect(READ_ONLY_TOOLS).not.toContain(name);
  });

  it('runs helpers on a model on this PC one after another, and hosted ones side by side', async () => {
    const order: string[] = [];
    const slow: TurnFn = async (req) => {
      order.push(`start ${req.sessionId}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push(`end ${req.sessionId}`);
      return done('ok');
    };
    const local = rig(slow, { isLocalModel: () => true });
    const parent = local.parent();
    await Promise.all([local.run(spec(), parent), local.run(spec(), parent)]);
    expect(order).toEqual(['start sub-id1', 'end sub-id1', 'start sub-id2', 'end sub-id2']);

    order.length = 0;
    const hosted = rig(slow);
    const hostedParent = hosted.parent();
    await Promise.all([hosted.run(spec(), hostedParent), hosted.run(spec(), hostedParent)]);
    expect(order.slice(0, 2)).toEqual(['start sub-id1', 'start sub-id2']);
  });
});

describe('depth, workers and money come from the limits (X-15)', () => {
  it('allows depth 3 and refuses depth 4 at the default, without starting anything', async () => {
    const r = rig(() => Promise.resolve(done('ok')));
    expect((await r.run(spec(), r.parent({ depth: 2 } as Partial<ToolRunContext>))).ok).toBe(true);
    const tooDeep = await r.run(spec(), r.parent({ depth: 3 } as Partial<ToolRunContext>));
    expect(tooDeep).toMatchObject({ ok: false, exit: 'budget_stop', filesWritten: [] });
    expect(tooDeep.summary).toContain(REFUSALS.depthExceeded.text);
    expect(tooDeep.sessionId).toBeUndefined();
    expect(r.requests).toHaveLength(1);
    // At the deepest level allowed the helper is not offered the hand-over tool at all.
    expect(r.requests[0]!.req.toolNames).not.toContain('delegate');
  });

  it('follows a changed depth limit, and unreadable limits mean the defaults', async () => {
    const r = rig(() => Promise.resolve(done('ok')));
    r.limits.value = BudgetLimits.parse({ maxDepth: 1 });
    expect((await r.run(spec(), r.parent({ depth: 1 } as Partial<ToolRunContext>))).ok).toBe(false);
    r.limits.value = BudgetLimits.parse({ maxDepth: 0 });
    expect((await r.run(spec(), r.parent())).ok).toBe(false);
    r.limits.fail = true;
    expect((await r.run(spec(), r.parent({ depth: 2 } as Partial<ToolRunContext>))).ok).toBe(true);
    expect((await r.run(spec(), r.parent({ depth: 3 } as Partial<ToolRunContext>))).ok).toBe(false);
  });

  it('refuses when the worker ceiling is reached', async () => {
    const r = rig(() => Promise.resolve(done('ok')));
    r.limits.value = BudgetLimits.parse({ maxWorkers: 2 });
    r.runs.start({ kind: 'chat', botId: 'assistant', botName: 'Assistant', sessionId: 'a', title: 'a' });
    expect((await r.run(spec(), r.parent())).ok).toBe(true);
    r.runs.start({ kind: 'chat', botId: 'assistant', botName: 'Assistant', sessionId: 'b', title: 'b' });
    const refused = await r.run(spec(), r.parent());
    expect(refused.ok).toBe(false);
    expect(refused.summary).toContain(REFUSALS.workersExceeded.text);
    expect(r.requests).toHaveLength(1);
  });

  it('asks the budget before the spawn and refuses once the task has spent its ceiling; the refusal names no figure', async () => {
    const r = rig(() => Promise.resolve(done('ok')));
    const usage = { at: new Date().toISOString(), runId: 'run-parent', taskId: 'task-1', botId: 'assistant', sessionId: 'chat-1', role: 'main' as const, provider: 'hosted', model: 'big', input: 60_000, output: 60_000, durationMs: 1, outcome: 'stop' as const };
    r.meter.record(usage);
    const refused = await r.run(spec(), r.parent());
    expect(refused).toMatchObject({ ok: false, exit: 'budget_stop' });
    expect(refused.summary).toContain(REFUSALS.budgetExceeded.text);
    expect(refused.summary).not.toMatch(/\$|\d{3}/);
    expect(r.requests).toHaveLength(0);
  });

  it('counts what the helper spends to the parent task', async () => {
    const r = rig((req) => {
      r.meter.record({ at: new Date().toISOString(), runId: 'run-sub', taskId: req.parent!.taskId, botId: req.botId, sessionId: req.sessionId, role: 'main', provider: 'hosted', model: 'big', input: 10_000, output: 5000, durationMs: 1, outcome: 'stop' });
      return Promise.resolve(done('ok'));
    });
    await r.run(spec(), r.parent());
    expect(r.meter.totals({ taskId: 'task-1' })).toMatchObject({ calls: 1, input: 10_000, output: 5000 });
  });

  it('refuses a bot that does not exist', async () => {
    const r = rig(() => Promise.resolve(done('ok')));
    expect((await r.run(spec({ botId: 'ghost' }), r.parent())).summary).toContain(REFUSALS.cannotDelegateTo.text);
  });
});

describe('a helper cannot answer or wait on an approval by itself (P-233)', () => {
  it('files approval-needing calls under the parent task: waiting when the owner is there, queued when nobody is', async () => {
    const r = rig(() => Promise.resolve(done('ok')));
    await r.run(spec(), r.parent({ unattended: false, taskId: 'task-A' } as Partial<ToolRunContext>));
    await r.run(spec(), r.parent({ unattended: true, runKind: 'scheduled', taskId: 'task-B' } as Partial<ToolRunContext>));
    // The executor asks with the run's task id and its `unattended` flag; both are the parent's.
    expect(r.requests[0]!.req).toMatchObject({ unattended: false, parent: { taskId: 'task-A' } });
    expect(r.requests[1]!.req).toMatchObject({ unattended: true, parent: { taskId: 'task-B' } });
  });

  it('is not stopped at its deadline while it waits for the owner\'s answer', async () => {
    let finish: (result: TurnResult) => void = () => undefined;
    const r = rig(
      (req) => {
        // The helper's run exists in the registry and is waiting for an approval, as the executor would set it.
        const run = r.runs.start({ kind: 'subagent', botId: req.botId, botName: 'Helper', sessionId: req.sessionId, title: 'x' });
        run.setState('waiting-approval');
        return new Promise<TurnResult>((resolve) => {
          finish = (result) => {
            run.end();
            resolve(result);
          };
        });
      },
      { timeoutMs: 15, graceMs: 15 },
    );
    const pending = r.run(spec(), r.parent());
    // The helper is under way, so its deadline (15 ms, and 15 more) is on the timer. From here the wait is exact
    // on any machine: a timer that is due earlier always runs first, and the stop is made inside it.
    await vi.waitFor(() => expect(r.requests).toHaveLength(1), WAIT);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(r.requests[0]!.signal.aborted).toBe(false);
    finish(done('Done after the owner said yes.'));
    const report = await pending;
    expect(report.ok).toBe(true);
    expect(report.summary).toContain('Done after the owner said yes.');
  });
});

describe('the report (P-285, P-286)', () => {
  it('gives the parent one section capped at 4,000 characters and saves the full report, named in it', async () => {
    const long = `FINDINGS\n${'The ledger is in the accounts folder. '.repeat(400)}THE END`;
    const r = rig(() => Promise.resolve(done(long, { filesWritten: ['/ws/summary.md'] })));
    const report = await r.run(spec(), r.parent());
    expect(report.summary.length).toBeLessThanOrEqual(4000);
    expect(report.summary.startsWith('# Report from the helper bot "Helper"')).toBe(true);
    expect(report.summary).toContain('Status: finished');
    expect(report.summary).toContain('Files written or changed: /ws/summary.md');
    expect(report.summary).not.toContain('THE END');
    // The full text is in the parent's scratch folder, where the parent's read tool can reach it.
    expect(r.spilled).toHaveLength(1);
    expect(r.spilled[0]!.sessionId).toBe('chat-1');
    expect(r.spilled[0]!.text).toContain('THE END');
    expect(r.spilled[0]!.text).toContain('Find where the invoices are kept.');
    expect(report.reportPath).toBe('/scratch/chat-1/spill-1-helper-helper.txt');
    expect(report.summary).toContain(`Full report: ${report.reportPath}`);
    expect(report.summary.endsWith(`[Shortened. The full report is saved: read_file '${report.reportPath}']`)).toBe(true);
    expect(report.filesWritten).toEqual(['/ws/summary.md']);
  });

  it('a short report comes back whole, and a spill store that fails does not lose it', async () => {
    const r = rig(() => Promise.resolve(done('Two invoices are unpaid.')), {
      spill: { spill: () => Promise.reject(new Error('disk full')), preview: (t) => t, isSpillPath: () => false, prune: () => Promise.resolve() },
    });
    const report = await r.run(spec(), r.parent());
    expect(report.ok).toBe(true);
    expect(report.summary).toContain('Two invoices are unpaid.');
    expect(report.summary).not.toContain('Shortened');
    expect(report.reportPath).toBeUndefined();
  });

  it('passes the deadline to the loop, which asks once without tools; what comes back is returned as incomplete, not lost', async () => {
    const r = rig(() =>
      Promise.resolve(done('So far: three of five folders checked.', { exit: 'max_iterations_forced_summary', outcome: 'paused', filesWritten: ['/ws/notes.md'], report: 'Read 12 files. Wrote 1 file.' })),
    );
    const report = await r.run(spec(), r.parent());
    expect(r.requests[0]!.req.deadlineMs).toBe(600_000);
    expect(report.ok).toBe(true);
    expect(report.exit).toBe('max_iterations_forced_summary');
    expect(report.summary).toContain('Status: incomplete: it ran out of time or steps and was asked for a report of what it had');
    expect(report.summary).toContain('So far: three of five folders checked.');
    expect(report.summary).toContain('What the app recorded:\nRead 12 files. Wrote 1 file.');
    expect(report.filesWritten).toEqual(['/ws/notes.md']);
  });

  it('a helper that never comes back is stopped after the grace period and still returns what it did', async () => {
    const r = rig(
      (_req, emit, signal) =>
        new Promise<TurnResult>((_resolve, reject) => {
          const events: StreamEvent[] = [
            { type: 'text-delta', text: 'I found the 2025 ledger ' },
            { type: 'text-delta', text: 'in accounts/2025.' },
            { type: 'step-end', step: 1, round: 1, reason: 'tool-calls' },
            { type: 'tool-result', callId: 'c1', name: 'write_file', ok: true, status: 'ok', summary: 'Wrote notes.md', ui: { kind: 'file', path: 'notes.md', change: 'created' } },
            { type: 'tool-result', callId: 'c2', name: 'read_file', ok: false, status: 'error', summary: 'Not found' },
          ];
          for (const event of events) emit(event);
          signal.addEventListener('abort', () => setTimeout(() => reject(new Error('aborted')), 5));
        }),
      { timeoutMs: 20, graceMs: 20 },
    );
    const started = Date.now();
    const report = await r.run(spec(), r.parent());
    expect(Date.now() - started).toBeLessThan(2000);
    expect(r.requests[0]!.signal.aborted).toBe(true);
    expect(report.ok).toBe(false);
    expect(report.summary).toContain('Status: stopped after');
    expect(report.summary).toContain('I found the 2025 ledger in accounts/2025.');
    expect(report.filesWritten).toEqual(['notes.md']);
    expect(report.summary).toContain('Files written or changed: notes.md');
  });

  it('a helper stopped before it did anything says so instead of returning nothing', async () => {
    const r = rig(() => new Promise<TurnResult>(() => undefined), { timeoutMs: 10, graceMs: 10 });
    const report = await r.run(spec(), r.parent());
    expect(report.ok).toBe(false);
    expect(report.summary).toContain('It had not finished a single action.');
  });

  it('a loop that fails becomes a failed report, never a thrown error', async () => {
    const rejecting = rig(() => Promise.reject(new Error('The model server is not reachable.')));
    const a = await rejecting.run(spec(), rejecting.parent());
    expect(a).toMatchObject({ ok: false, exit: 'llm_error' });
    expect(a.summary).toContain('Status: failed: The model server is not reachable.');
    const throwing = rig(() => {
      throw new Error('boom');
    });
    expect((await throwing.run(spec(), throwing.parent())).ok).toBe(false);
  });

  it('stops with the parent, and is not started for a parent that is already stopped', async () => {
    const controller = new AbortController();
    const r = rig((_req, _emit, signal) => new Promise<TurnResult>((resolve) => signal.addEventListener('abort', () => resolve(done('', { exit: 'cancelled_stream', outcome: 'stopped' })))));
    const pending = r.run(spec(), r.parent({ signal: controller.signal } as Partial<ToolRunContext>));
    // Stopped once the helper is at work, not after a length of time.
    await vi.waitFor(() => expect(r.requests).toHaveLength(1), WAIT);
    controller.abort();
    const report = await pending;
    expect(report).toMatchObject({ ok: false, exit: 'cancelled_stream' });
    expect(report.summary).toContain('stopped, because the task it belonged to was stopped');

    const before = await r.run(spec(), r.parent({ signal: controller.signal } as Partial<ToolRunContext>));
    expect(before).toMatchObject({ ok: false, exit: 'cancelled_pre_iteration' });
    expect(r.requests).toHaveLength(1);
  });
});

describe('a helper that is a task of a goal', () => {
  const goalTask = (over: Partial<NonNullable<Parameters<Rig['run']>[0]['goalTask']>> = {}): NonNullable<Parameters<Rig['run']>[0]['goalTask']> => ({
    sessionId: 'sub-g1-t1',
    signal: new AbortController().signal,
    onEvent: () => undefined,
    timeoutMs: 90_000,
    goal: { goalId: 'g1', role: 'task', mayDelegate: false, tokenBudget: 5000, steps: 7 },
    ...over,
  });

  it('runs in the conversation the goal named for it, with the goal\'s limits and rules passed on as they are', async () => {
    const r = rig(() => Promise.resolve(done('Found it.')));
    const restrictPolicy = (policy: never): never => policy;
    const report = await r.run(spec({ goalTask: goalTask({ restrictPolicy, surfaceRules: '# How this task reached you' }) }), r.parent());
    const { req } = r.requests[0]!;
    expect(req.sessionId).toBe('sub-g1-t1');
    expect(report.sessionId).toBe('sub-g1-t1');
    expect(req.deadlineMs).toBe(90_000);
    expect(req.goal).toEqual({ goalId: 'g1', role: 'task', mayDelegate: false, tokenBudget: 5000, steps: 7 });
    expect(req.restrictPolicy).toBe(restrictPolicy);
    expect(req.surfaceRules).toBe('# How this task reached you');
    expect(req.runKind).toBe('subagent');
    // A conversation id that is not a helper's is not taken: the list of conversations tells helpers by their prefix.
    const odd = rig(() => Promise.resolve(done('x')));
    await odd.run(spec({ goalTask: goalTask({ sessionId: 'chat-of-the-owner' }) }), odd.parent());
    expect(odd.requests[0]!.req.sessionId).toBe('sub-id1');
  });

  it('can be stopped by itself: its report says so, and its parent is not stopped', async () => {
    const stop = new AbortController();
    const parentStop = new AbortController();
    const r = rig(
      (_req, _emit, signal) =>
        new Promise<TurnResult>((resolve) => {
          signal.addEventListener('abort', () => resolve(done('half a report', { exit: 'cancelled_stream', outcome: 'stopped' })));
          stop.abort(new Error('the owner stopped this task'));
        }),
    );
    const report = await r.run(spec({ goalTask: goalTask({ signal: stop.signal }) }), r.parent({ signal: parentStop.signal }));
    expect(report.ok).toBe(false);
    expect(report.exit).toBe('cancelled_stream');
    expect(report.summary).toContain('Status: stopped before it finished: the owner stopped this task');
    expect(report.summary).toContain('half a report');
    expect(parentStop.signal.aborted).toBe(false);
    // Stopped before it had its turn: it never reaches the loop.
    const early = new AbortController();
    early.abort();
    const never = rig(() => Promise.resolve(done('x')));
    const refused = await never.run(spec({ goalTask: goalTask({ signal: early.signal }) }), never.parent());
    expect(refused.ok).toBe(false);
    expect(never.requests).toHaveLength(0);
  });

  it('hands every event of the helper to the goal, and a listener that throws does not break the helper', async () => {
    const seen: StreamEvent['type'][] = [];
    const r = rig((_req, emit) => {
      emit({ type: 'text-delta', text: 'Working' });
      emit({ type: 'step-end', step: 1, round: 1, reason: 'stop' });
      return Promise.resolve(done('Done.'));
    });
    const report = await r.run(
      spec({
        goalTask: goalTask({
          onEvent: (event) => {
            seen.push(event.type);
            throw new Error('the page went away');
          },
        }),
      }),
      r.parent(),
    );
    expect(seen).toEqual(['text-delta', 'step-end']);
    expect(report.ok).toBe(true);
  });

  it('does not take turns in the helper runner\'s own queue for local models: the goal\'s queue decides', async () => {
    let inFlight = 0;
    let most = 0;
    const r = rig(
      async () => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return done('ok');
      },
      { isLocalModel: () => true },
    );
    const parent = r.parent();
    await Promise.all([r.run(spec({ goalTask: goalTask({ sessionId: 'sub-g1-a' }) }), parent), r.run(spec({ goalTask: goalTask({ sessionId: 'sub-g1-b' }) }), parent)]);
    expect(most).toBe(2);
    // An ordinary helper on a local model still waits its turn.
    most = 0;
    await Promise.all([r.run(spec(), parent), r.run(spec(), parent)]);
    expect(most).toBe(1);
  });
});
