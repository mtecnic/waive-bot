import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { GOAL_REFUSALS, HELD_BY_PAUSE, INTERRUPTED_BY_CLOSING, STOPPED_BY_OWNER, TASK_HELD_BY_PAUSE } from '../../../src/agent-host/goals/service';
import { endedText, progressText } from '../../../src/agent-host/goals/words';
import { noticeOfAudit } from '../../../src/main/background/notifications';
import { describeGoalRow } from '../../../src/renderer/src/features/activity/describe';
import { goalRows } from '../../../src/renderer/src/features/goals/goalsModel';
import { BACKGROUND_TEXTS } from '../../../src/shared/background';
import { textOf } from '../../../src/shared/events';
import type { Goal } from '../../../src/shared/goals';
import type { ScriptStep } from '../../fixtures/loopHarness';
import { gate, goalRig, handOut } from './rig';
import type { Asked, GoalRig } from './rig';
import { quiet } from '../../fixtures/waits';

vi.mock('../../../src/agent-host/context/requestRenderer', async () => {
  const h = await import('../../fixtures/loopHarness');
  return { toStoredMessages: h.fakeStoredMessages };
});

/**
 * "Pause all bots" (the owner's one switch for everything, in Settings and
 * in the menu of the icon in the notification area) and goals.
 *
 * The pause refuses every model call. A goal is more than one run, though:
 * its lead sits inside the tool call that handed out the tasks and makes no
 * model call until they have all ended, and tasks wait their turn in a
 * queue. So the goal service is told about the pause as well, and:
 *
 * - nothing is started or continued while the bots are paused, and the
 *   refusal says that it is the pause, never a limit that was reached;
 * - a goal that is going is put on hold: its tasks stop, the ones still
 *   waiting never start, the lead stops, and the goal is written down as
 *   interrupted BY THE PAUSE, which the page, the activity log and a
 *   messaging platform each say in those words. It did not fail and nobody
 *   stopped it;
 * - after Resume nothing starts again by itself, as after a restart: the
 *   owner chooses "Continue the goal", and the lead is told where every
 *   task stood;
 * - the owner's own Stop and the app closing are still what they are.
 */

const LEAD = { id: 'assistant', name: 'Lead', lead: true, tools: ['read_file', 'list_files', 'write_file', 'delegate_tasks'], delegateTo: ['clerk', 'scout'] };
const CLERK = { id: 'clerk', name: 'Clerk', tools: ['read_file', 'write_file'] };
const SCOUT = { id: 'scout', name: 'Scout', tools: ['read_file'] };
const BOTS = [LEAD, CLERK, SCOUT];
const GOAL = 'Find out why the March figures are off and write it up for me.';
const usage = { input: 200, output: 50 };
const THREE = [
  { title: 'Check the ledger', task: 'TASK ledger: read the March ledger and list what does not add up.', bot: 'clerk' },
  { title: 'Look for news', task: 'TASK news: look for anything published about the supplier in March.', bot: 'scout' },
  { title: 'Draft the summary', task: 'TASK draft: write an outline for the write-up.' },
];
const isLead = (asked: Asked): boolean => asked.botId === 'assistant' && !asked.first.includes('TASK ');
const AFTER_PAUSE = 'The owner paused all bots while you were working on this goal';

function started(rig: GoalRig): string {
  const result = rig.goals.start({ prompt: GOAL });
  if (!result.ok) throw new Error(result.message);
  return result.goal.id;
}

/**
 * Only before a check that no model was asked. A real wait: a goal that wrongly went on would ask after reading
 * and writing its file, and a goal on hold offers nothing later to wait for that would show it did not.
 */
const settle = (): Promise<void> => quiet();

describe('starting and continuing while all bots are paused', () => {
  it('a goal is not started, no model is asked, and the refusal names the pause and no limit', () => {
    const rig = goalRig({ bots: BOTS, paused: () => true, route: () => ({ text: 'never asked' }) });
    expect(rig.goals.start({ prompt: GOAL })).toEqual({ ok: false, message: GOAL_REFUSALS.paused });
    expect(GOAL_REFUSALS.paused).toContain('All bots are paused');
    expect(GOAL_REFUSALS.paused).toContain('Choose Resume');
    expect(GOAL_REFUSALS.paused).not.toMatch(/limit/i);
    expect(GOAL_REFUSALS.paused).not.toBe(GOAL_REFUSALS.budget);
    expect(rig.goals.list()).toEqual([]);
    expect(rig.h.requests).toHaveLength(0);
    expect(rig.audits).toEqual([expect.objectContaining({ action: 'goal.start', status: 'refused', detail: 'paused' })]);
  });
});

describe('"Pause all bots" while a goal is going', () => {
  it('puts the goal on hold: running tasks stop, waiting ones never start, no further model call is made; after Resume the owner continues it and the lead is told where things stood', async () => {
    const flag = { paused: false };
    let continued = false;
    let resumedWith = '';
    let leadCallsAfter = 0;
    const route = (asked: Asked): ScriptStep => {
      if (isLead(asked)) {
        // Continued in the same conversation: the app's note on where things stood is the newest thing the owner's side said.
        const said = asked.req.messages.filter((message) => message.role === 'user').map((message) => textOf(message));
        if (said.some((text) => text.includes(AFTER_PAUSE))) {
          resumedWith = said.at(-1) ?? '';
          leadCallsAfter += 1;
          return leadCallsAfter === 1 ? handOut([THREE[0]!]) : { text: 'Final answer, written after the pause.', usage };
        }
        return asked.results.length === 0 ? handOut(THREE) : { text: 'An answer that must never be written: the bots were paused.', usage };
      }
      // Before the pause a task is in the middle of its work; after it, the one handed out again finishes.
      return continued ? { text: 'A report.', usage } : { text: 'working…', hang: true };
    };
    // Two tasks at a time: the third waits its turn.
    const rig = goalRig({ bots: BOTS, delegation: { parallelHosted: 2 }, paused: () => flag.paused, route });
    const id = started(rig);
    await rig.until(() => rig.inFlight.now === 2 && rig.goal(id).tasks.length === 3);
    expect(rig.goal(id).tasks.map((task) => task.state)).toEqual(['running', 'running', 'queued']);
    const asked = rig.h.requests.length;
    expect(asked).toBe(3);

    // The owner chooses "Pause all bots".
    flag.paused = true;
    expect(rig.goals.holdForPause()).toBe(1);
    const held = await rig.ended(id);
    expect(held.state).toBe('interrupted');
    expect(held.heldByPause).toBe(true);
    expect(held.note).toBe(HELD_BY_PAUSE);
    expect(held.answer).toBeUndefined();
    expect(held.tasks.map((task) => [task.state, task.heldByPause, task.summary])).toEqual([
      ['interrupted', true, TASK_HELD_BY_PAUSE],
      ['interrupted', true, TASK_HELD_BY_PAUSE],
      ['interrupted', true, TASK_HELD_BY_PAUSE],
    ]);
    // The one that was waiting its turn never started.
    expect(held.tasks[2]?.startedAt).toBeUndefined();
    // The two calls that were under way end when their tasks are stopped: wait for that by name.
    await rig.until(() => rig.inFlight.now === 0);
    await settle();
    expect(rig.h.requests).toHaveLength(asked);
    expect(rig.inFlight.now).toBe(0);
    // In the activity log as a hold, never as a failure, a stop or a limit.
    expect(rig.audits.filter((row) => row.action === 'goal.hold')).toEqual([expect.objectContaining({ status: 'held', resource: id })]);
    expect(rig.audits.filter((row) => row.action === 'goal.end')).toEqual([expect.objectContaining({ status: 'held', resource: id })]);
    expect(rig.audits.filter((row) => row.action === 'goal.task.end').map((row) => row.status)).toEqual(['held', 'held', 'held']);
    // Pausing again has nothing left to put on hold.
    expect(rig.goals.holdForPause()).toBe(0);

    // It is on disk as that, and a later start of the app reads it back as on hold, not as "the app was closed".
    const onDisk = JSON.parse(readFileSync(join(rig.dir, 'goals.json'), 'utf8')) as { goals: { state: string; heldByPause?: boolean; tasks: { state: string; heldByPause?: boolean }[] }[] };
    expect(onDisk.goals[0]).toMatchObject({ state: 'interrupted', heldByPause: true });
    expect(onDisk.goals[0]?.tasks.every((task) => task.state === 'interrupted' && task.heldByPause === true)).toBe(true);
    const later = goalRig({ bots: BOTS, dir: rig.dir, route: () => ({ text: 'never asked' }) });
    expect(later.goal(id)).toMatchObject({ state: 'interrupted', heldByPause: true, note: HELD_BY_PAUSE });
    expect(later.goal(id).tasks[0]).toMatchObject({ state: 'interrupted', heldByPause: true });

    // Still paused: it cannot be continued, and nothing starts by itself.
    expect(rig.goals.resume(id)).toEqual({ ok: false, message: GOAL_REFUSALS.paused });
    await settle();
    expect(rig.h.requests).toHaveLength(asked);

    // Resume all bots: still nothing by itself. "Continue the goal" carries it on.
    flag.paused = false;
    await settle();
    expect(rig.h.requests).toHaveLength(asked);
    continued = true;
    expect(rig.goals.resume(id)).toEqual({ ok: true });
    const done = await rig.ended(id);
    expect(done.state).toBe('done');
    expect(done.answer).toBe('Final answer, written after the pause.');
    expect(done.heldByPause).toBeUndefined();
    expect(done.note).toBeUndefined();
    expect(done.sessionId).toBe(held.sessionId);
    expect(done.tasks.map((task) => task.state)).toEqual(['interrupted', 'interrupted', 'interrupted', 'done']);
    expect(resumedWith).toContain(AFTER_PAUSE);
    expect(resumedWith).not.toContain('The app was closed');
    expect(resumedWith).toContain('1. "Check the ledger" (clerk): did not finish: all bots were paused.');
    expect(rig.audits.filter((row) => row.action === 'goal.resume').at(-1)).toMatchObject({ status: 'started', detail: 'after a pause' });
  });

  it('holds even when only the meter knows about the pause: tasks that had written their report are finished, the waiting one does not start, and the lead\'s refused call does not make the goal a failure', async () => {
    const hold = gate();
    const flag = { paused: false };
    const rig = goalRig({
      bots: BOTS,
      delegation: { parallelHosted: 2 },
      paused: () => flag.paused,
      route: (asked) => (isLead(asked) ? (asked.results.length === 0 ? handOut(THREE) : { text: 'An answer that must never be written.', usage }) : { text: 'A report, already written.', afterText: () => hold.wait, usage }),
    });
    const id = started(rig);
    await rig.until(() => rig.inFlight.now === 2 && rig.goal(id).tasks.length === 3);
    // Paused, and nobody tells the goal service: the budget meter refuses every further model call all the same.
    flag.paused = true;
    hold.open();
    const goal = await rig.ended(id);
    expect(goal.state).toBe('interrupted');
    expect(goal.heldByPause).toBe(true);
    expect(goal.note).toBe(HELD_BY_PAUSE);
    expect(goal.answer).toBeUndefined();
    expect(goal.tasks.map((task) => [task.state, task.heldByPause === true])).toEqual([
      ['done', false],
      ['done', false],
      ['interrupted', true],
    ]);
    expect(goal.tasks[2]?.startedAt).toBeUndefined();
    // The lead and the two tasks that were already answering; nothing after the pause.
    expect(rig.h.requests).toHaveLength(3);
    expect(rig.audits.filter((row) => row.action === 'goal.end')).toEqual([expect.objectContaining({ status: 'held' })]);
    expect(rig.audits.some((row) => row.action === 'goal.end' && row.status === 'failed')).toBe(false);
  });

  it('the owner\'s own Stop and the app closing are still said as what they are, paused or not', async () => {
    const flag = { paused: false };
    const make = (): GoalRig =>
      goalRig({
        bots: BOTS,
        paused: () => flag.paused,
        shutdownWaitMs: 500,
        route: (asked) => (isLead(asked) ? (asked.results.length === 0 ? handOut(THREE) : { text: 'never', usage }) : { text: 'half way', hang: true }),
      });
    const stopped = make();
    const first = started(stopped);
    await stopped.until(() => stopped.inFlight.now === 3);
    flag.paused = true;
    expect(stopped.goals.stop(first)).toBe(true);
    const byOwner = await stopped.ended(first);
    expect(byOwner).toMatchObject({ state: 'stopped', note: STOPPED_BY_OWNER });
    expect(byOwner.heldByPause).toBeUndefined();
    expect(byOwner.tasks.some((task) => task.heldByPause === true)).toBe(false);
    // A goal that was stopped is not put on hold afterwards.
    expect(stopped.goals.holdForPause()).toBe(0);

    flag.paused = false;
    const closed = make();
    const second = started(closed);
    await closed.until(() => closed.inFlight.now === 3);
    flag.paused = true;
    await closed.goals.shutdown();
    const byClosing = closed.goal(second);
    expect(byClosing).toMatchObject({ state: 'interrupted', note: INTERRUPTED_BY_CLOSING });
    expect(byClosing.heldByPause).toBeUndefined();
    expect(closed.goals.holdForPause()).toBe(0);
  });
});

describe('what the owner is told about a goal on hold', () => {
  const goal = (over: Partial<Goal>): Goal => ({
    id: 'g1',
    title: 'Sort out March',
    prompt: 'Sort out March',
    leadBotId: 'assistant',
    leadBotName: 'Lead',
    state: 'interrupted',
    createdAt: '2026-03-02T09:00:00.000Z',
    sessionId: 'task-g1',
    origin: 'telegram',
    tasks: [
      { id: 't1', depth: 1, title: 'Check the ledger', prompt: 'TASK', botId: 'clerk', botName: 'Clerk', copy: false, state: 'interrupted', createdAt: '2026-03-02T09:00:00.000Z', sessionId: 'sub-g1-t1', cost: { tokens: 1200, calls: 3, costKnown: true }, readUntrusted: false, narrowed: [], heldByPause: true },
    ],
    leadCost: { tokens: 300, calls: 3, costKnown: true },
    cost: { tokens: 1500, calls: 6, costKnown: true },
    limits: { goalTokens: 1_500_000, goalMinutes: 120, goalSteps: 400 },
    note: HELD_BY_PAUSE,
    heldByPause: true,
    ...over,
  });

  it('the Team page says "on hold", offers to continue it, and still says "the app was closed" for one that was', () => {
    const held = goalRows([goal({})])[0];
    expect(held).toMatchObject({ stateLabel: 'On hold: all bots were paused', canStop: false, canResume: true, canDismiss: true, note: HELD_BY_PAUSE });
    expect(held?.tasks[0]?.stateLabel).toBe('On hold: all bots were paused');
    const { heldByPause: _a, ...closedGoal } = goal({ note: INTERRUPTED_BY_CLOSING });
    const { heldByPause: _b, ...closedTask } = closedGoal.tasks[0]!;
    const closed = goalRows([{ ...closedGoal, tasks: [closedTask] }])[0];
    expect(closed?.stateLabel).toBe('Interrupted: the app was closed');
    expect(closed?.tasks[0]?.stateLabel).toBe('Interrupted: the app was closed');
    expect(HELD_BY_PAUSE).toContain('Continue the goal');
    expect(HELD_BY_PAUSE).toMatch(/Resume the bots/);
  });

  it('a messaging platform is told the same, when asked and when the goal is put on hold', () => {
    expect(progressText(goal({})).split('\n').slice(0, 2)).toEqual([
      'Goal "Sort out March": on hold since all bots were paused; resume the bots, then continue it on the Team page.',
      '- Check the ledger (Clerk): on hold since all bots were paused',
    ]);
    const ended = endedText(goal({}));
    expect(ended).toContain('Goal "Sort out March" was put on hold because all bots were paused.');
    expect(ended).not.toContain('the app closed');
  });

  it('the Activity page says it in words, and a hold is no notification: the window already says the bots are paused', () => {
    expect(describeGoalRow({ action: 'goal.hold', status: 'held' }, 'Lead')).toBe('A goal led by Lead was put on hold because you paused all bots.');
    expect(describeGoalRow({ action: 'goal.end', status: 'held' }, 'Lead')).toBe('A goal led by Lead is on hold because all bots were paused. Resume the bots, then continue it on the Team page.');
    expect(describeGoalRow({ action: 'goal.task.end', status: 'held' }, 'Clerk')).toBe('A task of a goal that Clerk was working on was put on hold because all bots were paused.');
    expect(describeGoalRow({ action: 'goal.resume', status: 'started', detail: 'after a pause' }, 'Lead')).toBe('You asked Lead to continue a goal that was on hold since all bots were paused.');
    expect(describeGoalRow({ action: 'goal.resume', status: 'started' }, 'Lead')).toBe('You asked Lead to continue a goal that was interrupted when the app closed.');
    for (const status of ['held', 'stopped', 'interrupted']) expect(noticeOfAudit({ kind: 'fleet', action: 'goal.end', status }), status).toBeNull();
    expect(noticeOfAudit({ kind: 'fleet', action: 'goal.hold', status: 'held' })).toBeNull();
    // What the pause says elsewhere is the same sentence the meter refuses with.
    expect(BACKGROUND_TEXTS.pausedRefusal).toContain('All bots are paused');
  });

  it('a goal that finished or failed while the owner was not looking is announced like a background task, in fixed words, and its tasks are not announced one by one', () => {
    expect(noticeOfAudit({ kind: 'fleet', action: 'goal.end', status: 'done' })).toEqual({ kind: 'tasks', source: 'background', outcome: 'finished' });
    expect(noticeOfAudit({ kind: 'fleet', action: 'goal.end', status: 'failed' })).toEqual({ kind: 'tasks', source: 'background', outcome: 'failed' });
    for (const status of ['done', 'failed', 'stopped', 'held']) expect(noticeOfAudit({ kind: 'fleet', action: 'goal.task.end', status }), status).toBeNull();
    expect(noticeOfAudit({ kind: 'fleet', action: 'goal.start', status: 'started' })).toBeNull();
  });
});
