import { describe, expect, it } from 'vitest';
import { describeEntry } from '../../../src/renderer/src/features/activity/describe';
import { LEAD_COPY, TOOL_COPY } from '../../../src/renderer/src/features/bots/botCopy';
import { costText, goalChainLine, goalDraftError, goalLabelLine, goalRows, GOAL_COPY, LIMIT_FIELDS, parseLimitsDraft, toLimitsDraft } from '../../../src/renderer/src/features/goals/goalsModel';
import { DEFAULT_DELEGATION, DelegationSettings } from '../../../src/shared/goals';
import type { Goal, GoalTask } from '../../../src/shared/goals';

/** What the Team page shows of goals: rows and words, worked out from the host's list and nothing else. */

const task = (over: Partial<GoalTask>): GoalTask => ({
  id: 't1',
  depth: 1,
  title: 'Check the ledger',
  prompt: 'TASK',
  botId: 'clerk',
  botName: 'Clerk',
  copy: false,
  state: 'running',
  createdAt: '2026-03-02T09:00:00.000Z',
  startedAt: '2026-03-02T09:00:01.000Z',
  sessionId: 'sub-g1-t1',
  cost: { tokens: 1200, calls: 3, costKnown: true },
  readUntrusted: false,
  narrowed: [],
  ...over,
});

const goal = (over: Partial<Goal>): Goal => ({
  id: 'g1',
  title: 'Sort out March',
  prompt: 'Sort out March',
  leadBotId: 'assistant',
  leadBotName: 'Lead',
  state: 'running',
  createdAt: '2026-03-02T09:00:00.000Z',
  sessionId: 'task-g1',
  origin: 'app',
  tasks: [],
  leadCost: { tokens: 300, calls: 3, costKnown: true },
  cost: { tokens: 300, calls: 3, costKnown: true },
  limits: { goalTokens: 1_500_000, goalMinutes: 120, goalSteps: 400 },
  ...over,
});

describe('cost so far', () => {
  it('always shows tokens; money only where a price is known, and "at least" when part of it is not', () => {
    expect(costText({ tokens: 12_400, calls: 3, costKnown: true })).toBe('12,400 tokens');
    // A model on this computer costs nothing: "$0.00" would only be noise.
    expect(costText({ tokens: 12_400, calls: 3, costUsd: 0, costKnown: true })).toBe('12,400 tokens');
    expect(costText({ tokens: 12_400, calls: 3, costUsd: 0.126, costKnown: true })).toBe('12,400 tokens · $0.13');
    expect(costText({ tokens: 12_400, calls: 3, costUsd: 0.126, costKnown: false })).toBe('12,400 tokens · at least $0.13');
  });
});

describe('the tree', () => {
  it('one row per goal with its lead, state, progress and cost; one row per task with its bot, state and cost', () => {
    const [row] = goalRows([
      goal({
        cost: { tokens: 2700, calls: 3, costUsd: 0.04, costKnown: true },
        tasks: [
          task({ state: 'done', finishedAt: 'x', summary: 'Line 14 was typed twice.' }),
          task({ id: 't2', title: 'Look for news', botId: 'scout', botName: 'Scout', state: 'waiting-approval', readUntrusted: true, narrowed: ['Works without its folder: …'] }),
          task({ id: 't3', title: 'Draft', botId: 'assistant', botName: 'Lead', copy: true, state: 'queued', startedAt: undefined as never, cost: { tokens: 0, calls: 3, costKnown: true } }),
        ],
      }),
    ]);
    expect(row?.line).toBe('Lead: Lead · Working · 1 of 3 tasks finished · 2,700 tokens · $0.04 so far');
    expect(row).toMatchObject({ canStop: true, canResume: false, canDismiss: false });
    expect(row?.tasks.map((entry) => entry.line)).toEqual(['Clerk · Finished · 1,200 tokens', 'Scout · Waiting for your OK · 1,200 tokens', 'a copy of Lead · Waiting its turn']);
    expect(row?.tasks.map((entry) => [entry.canStop, entry.waiting, entry.untrusted, entry.started])).toEqual([
      [false, false, false, true],
      [true, true, true, true],
      [true, false, false, false],
    ]);
    expect(row?.tasks[0]?.summary).toBe('Line 14 was typed twice.');
    expect(row?.tasks[1]?.notes).toEqual(['Works without its folder: …']);
  });

  it('says what the lead is doing before any task exists, and when it waits for the owner', () => {
    expect(goalRows([goal({})])[0]?.stateLabel).toBe('Planning');
    expect(goalRows([goal({ waitingApproval: true })])[0]).toMatchObject({ stateLabel: 'Waiting for your OK', waiting: true });
    expect(goalRows([goal({ state: 'queued' })])[0]?.stateLabel).toBe('Waiting its turn');
  });

  it('a goal that ended offers its answer and can be taken off the list; an interrupted one can be continued; neither can be stopped', () => {
    const done = goalRows([goal({ state: 'done', answer: 'March is missing two invoices.', note: '1 of 3 tasks did not finish; the answer was written from the rest.', tasks: [task({ state: 'failed' })] })])[0];
    expect(done).toMatchObject({ canStop: false, canResume: false, canDismiss: true, answer: 'March is missing two invoices.', note: '1 of 3 tasks did not finish; the answer was written from the rest.' });
    // A task of a goal that is over cannot be stopped, whatever its own state says.
    expect(goalRows([goal({ state: 'stopped', tasks: [task({ state: 'running' })] })])[0]?.tasks[0]?.canStop).toBe(false);
    const cut = goalRows([goal({ state: 'interrupted', tasks: [task({ state: 'interrupted' })] })])[0];
    expect(cut).toMatchObject({ stateLabel: 'Interrupted: the app was closed', canStop: false, canResume: true, canDismiss: true });
    expect(cut?.tasks[0]?.stateLabel).toBe('Interrupted: the app was closed');
  });

  it('a task handed on by a task comes right after it, one step in; one whose parent is gone is still shown', () => {
    const rows = goalRows([
      goal({
        tasks: [
          task({ id: 'a', title: 'A' }),
          task({ id: 'b', title: 'B' }),
          task({ id: 'a1', title: 'A1', parentTaskId: 'a', depth: 2 }),
          task({ id: 'orphan', title: 'Orphan', parentTaskId: 'gone', depth: 2 }),
        ],
      }),
    ]);
    expect(rows[0]?.tasks.map((entry) => [entry.title, entry.indent])).toEqual([
      ['A', 0],
      ['A1', 1],
      ['B', 0],
      ['Orphan', 1],
    ]);
  });
});

describe('words', () => {
  it('a goal needs at least a sentence', () => {
    expect(goalDraftError('  do it ')).toBe(GOAL_COPY.tooShort);
    expect(goalDraftError('Sort out the March invoices.')).toBeNull();
  });

  it('a request from work on a goal names the goal and the task, and says whose rights the helper is held to', () => {
    const label = { goalId: 'g1', goalTitle: 'Sort out March', taskId: 't1', taskTitle: 'Check the ledger', chain: ['assistant'] };
    expect(goalLabelLine(label)).toBe('Part of the goal "Sort out March", task "Check the ledger".');
    expect(goalLabelLine({ goalId: 'g1', goalTitle: 'Sort out March', chain: [] })).toBe('Part of the goal "Sort out March": asked by the lead bot.');
    const names = new Map([['assistant', 'Lead']]);
    expect(goalChainLine(label, names)).toBe(
      'This helper is held to what Lead may do as well: an earlier "always allow" or a sending rule only counts here when that bot has it too. An "always allow" given now is for this helper alone, so in a goal it is asked again until that bot has it as well.',
    );
    expect(goalChainLine({ ...label, chain: ['scout', 'assistant'] }, names)).toContain('what scout and Lead may do as well');
    expect(goalChainLine({ ...label, chain: [] }, names)).toBeNull();
  });

  it('the lead box and its tool are described in the owner\'s words, with no internal name', () => {
    for (const text of [LEAD_COPY.label, LEAD_COPY.hint, LEAD_COPY.chatOnly, LEAD_COPY.other('Clerk'), TOOL_COPY.delegate_tasks.label, TOOL_COPY.delegate_tasks.hint, ...(Object.values(GOAL_COPY) as unknown[]).filter((value): value is string => typeof value === 'string')]) {
      expect(text).not.toMatch(/delegate_tasks|subagent|sub-agent|\bagent\b|orchestrat/i);
      expect(text).not.toContain('—');
    }
  });
});

describe('the limits for goals', () => {
  it('has a field for every limit, so none is invisible to the owner', () => {
    const numeric = Object.keys(DelegationSettings.shape).filter((key) => key !== 'tasksMayDelegate');
    expect(LIMIT_FIELDS.map((field) => field.key).sort()).toEqual(numeric.sort());
  });

  it('shows what is in force and hands back limits only when every value is one the app accepts', () => {
    const draft = toLimitsDraft(DEFAULT_DELEGATION);
    expect(draft).toMatchObject({ parallelLocal: '1', parallelHosted: '4', tasksMayDelegate: false });
    expect(parseLimitsDraft(draft)).toEqual(DEFAULT_DELEGATION);
    expect(parseLimitsDraft({ ...draft, parallelLocal: '2', goalTokens: '2,000,000', tasksMayDelegate: true })).toEqual({ ...DEFAULT_DELEGATION, parallelLocal: 2, goalTokens: 2_000_000, tasksMayDelegate: true });
    // An emptied field is not "no limit": the draft is refused and the limits in force stay.
    for (const bad of [{ parallelLocal: '' }, { parallelLocal: '0' }, { parallelHosted: '99' }, { taskTokens: '500' }, { taskMinutes: '1.5' }, { goalMinutes: 'all day' }, { maxTasks: '-1' }]) {
      expect(parseLimitsDraft({ ...draft, ...bad }), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe('a goal in the activity log', () => {
  const row = (action: string, status: string, detail?: string): string => describeEntry({ kind: 'fleet', action, status, ...(detail !== undefined ? { detail } : {}) }, 'Lead');

  it('every line about a goal is a plain sentence that says who did what', () => {
    expect(row('goal.start', 'started')).toBe('You gave Lead a goal to lead.');
    expect(row('goal.start', 'refused', 'noLead')).toBe('A goal was not started. The Team page said why at the time.');
    expect(row('goal.handoff', 'handed-out', 'to clerk; level 1; conversation sub-g1-t1')).toBe('Lead handed a task of a goal to the bot “clerk”.');
    expect(row('goal.handoff', 'handed-out', 'to assistant (a copy of itself); level 1; conversation sub-g1-t2')).toBe('Lead handed a task of a goal to a copy of itself.');
    expect(row('goal.handoff', 'refused', 'the named bot is not one this bot may hand work to')).toBe('Lead wanted to hand out a task of a goal. It was not handed out.');
    expect(row('goal.task.end', 'done')).toBe('Lead finished a task of a goal.');
    expect(row('goal.task.end', 'failed')).toBe('Lead did not finish a task of a goal.');
    expect(row('goal.task.end', 'interrupted')).toBe('A task of a goal that Lead was working on was cut short because the app closed.');
    expect(row('goal.task.stop', 'stopped')).toBe('You stopped one task of a goal.');
    expect(row('goal.stop', 'stopped')).toBe('You stopped a goal and every task of it.');
    expect(row('goal.limit', 'tokens')).toBe('A goal reached the limit set for one goal. No more tasks were started.');
    expect(row('goal.limit', 'time')).toBe('A goal used the time allowed for one goal. No more tasks were started.');
    expect(row('goal.resume', 'started')).toBe('You asked Lead to continue a goal that was interrupted when the app closed.');
    expect(row('goal.end', 'done')).toBe('Lead finished a goal and wrote its answer.');
    expect(row('goal.end', 'failed')).toBe('A goal led by Lead did not finish.');
    expect(row('goal.end', 'interrupted')).toBe('A goal led by Lead was cut short because the app closed.');
  });

  it('the other lines of the team are worded as before', () => {
    expect(row('task.start', 'started')).toBe('A bot handed work to another bot, or a background task started or finished. This time: started.');
  });
});
