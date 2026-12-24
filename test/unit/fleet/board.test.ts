import { describe, expect, it } from 'vitest';
import { COPY, runKindLabel, runLabel, runStepLabel, taskStateLabel } from '../../../src/renderer/src/features/fleet/copy';
import { againRequest, botCards, budgetLine, dayLimits, groupDraftError, inboxRows, MAX_GROUPS, newGroup, ownChat, splitCards, taskDraftError, taskRows, taskSessionId, waitingFor } from '../../../src/renderer/src/features/fleet/model';
import { DEFAULT_LIMITS } from '../../../src/shared/budgets';
import { GroupChat } from '../../../src/shared/fleet';
import type { FleetBoard, FleetInboxItem, FleetTask } from '../../../src/shared/fleet';
import type { RunSummary } from '../../../src/shared/runs';
import type { SessionSummary } from '../../../src/shared/sessions';
import { Settings } from '../../../src/shared/settings';

const settings = Settings.parse({
  bots: [
    { id: 'assistant', name: 'Assistant' },
    { id: 'clerk', name: 'Clerk', limits: { perDayTokens: 50_000, perDayCostUsd: 1 } },
    { id: 'legal', name: 'Legal Desk' },
  ],
});
const AT = '2026-12-05T10:00:00.000Z';
const run = (over: Partial<RunSummary>): RunSummary => ({ id: 'run-1', kind: 'chat', botId: 'assistant', botName: 'Assistant', sessionId: 'chat-1', depth: 0, startedAt: AT, state: 'running', step: 3, title: 'Find the contract', ...over });
const task = (over: Partial<FleetTask> = {}): FleetTask => ({ id: 't1', toBotId: 'clerk', title: 'Sort the invoices', prompt: 'Sort the invoices in the folder by month.', state: 'running', createdAt: AT, sessionId: 'task-t1', delivered: false, ...over });
const item = (over: Partial<FleetInboxItem> = {}): FleetInboxItem => ({ id: 'in-t1', taskId: 't1', toSessionId: 'chat-1', fromBotId: 'clerk', fromBotName: 'Clerk', title: 'Sort the invoices', text: 'March is missing.', ok: true, createdAt: AT, ...over });

const board = (over: Partial<FleetBoard> = {}): FleetBoard => ({
  bots: [
    { botId: 'assistant', name: 'Assistant', state: 'working', runs: [run({})], today: { tokens: 1200 } },
    { botId: 'clerk', name: 'Clerk', state: 'working', runs: [run({ id: 'run-2', kind: 'background', botId: 'clerk', botName: 'Clerk', sessionId: 'task-t1', parentId: 'run-1', depth: 1, title: 'Sort the invoices in the folder', step: 0 })], today: { tokens: 25_000, cost: 0.4 } },
    { botId: 'legal', name: 'Legal Desk', state: 'idle', runs: [], today: { tokens: 0 } },
  ],
  tasks: [task()],
  inbox: [],
  recent: [],
  ...over,
});

describe('S2 the words on the Team page', () => {
  it('names the page and the three states in plain words', () => {
    expect(COPY.title).toBe('Team');
    expect(COPY.state).toEqual({ working: 'Working', waiting: 'Waiting for you', idle: 'Resting' });
    expect(COPY.restingToggle(1, false)).toBe('Show 1 resting bot');
    expect(COPY.restingToggle(3, true)).toBe('Hide 3 resting bots');
    expect(COPY.approvals(1)).toBe('1 request is waiting for your OK');
    expect(COPY.approvals(2)).toBe('2 requests are waiting for your OK');
  });

  it('never shows the owner a technical word for a kind of work or a state', () => {
    const shown = [...(['chat', 'scheduled', 'subagent', 'gateway', 'background'] as const).map(runKindLabel), ...(['queued', 'running', 'waiting-approval', 'done', 'failed', 'stopped'] as const).map(taskStateLabel), ...Object.values(COPY.state)];
    for (const words of shown) expect(words).not.toMatch(/subagent|gateway|queued|run\b|agent|unattended|session/i);
    expect(runStepLabel({ state: 'running', step: 0 })).toBe('Starting');
    expect(runStepLabel({ state: 'running', step: 4 })).toBe('Step 4');
    expect(runStepLabel({ state: 'waiting-approval', step: 4 })).toBe('Waiting for your OK');
    expect(runStepLabel({ state: 'stopping', step: 4 })).toBe('Stopping…');
  });
});

describe('S2 one card per bot', () => {
  it('shows each bot\'s state, its running work with step and who started it, and the task behind a background run', () => {
    const cards = botCards(board(), [], settings.bots, settings.limits);
    expect(cards.map((card) => [card.botId, card.name, card.stateLabel, card.runs.length])).toEqual([
      ['assistant', 'Assistant', 'Working', 1],
      ['clerk', 'Clerk', 'Working', 1],
      ['legal', 'Legal Desk', 'Resting', 0],
    ]);
    expect(cards[0]?.runs[0]).toEqual({ id: 'run-1', title: 'Find the contract', kind: 'In a conversation', step: 'Step 3', sessionId: 'chat-1', stopping: false });
    // The task's own title, not the first words of its prompt; stopping it goes through the task; its parent's bot is named.
    expect(cards[1]?.runs[0]).toEqual({ id: 'run-2', title: 'Sort the invoices', kind: 'Background task', step: 'Starting', sessionId: 'task-t1', taskId: 't1', startedBy: 'Assistant', stopping: false });
  });

  it('counts requests waiting for the owner from the page\'s own approvals, and a bot with one is "Waiting for you" even with nothing running', () => {
    const approvals = [
      { botId: 'legal', state: 'queued' as const, sessionId: 'task-old' },
      { botId: 'legal', state: 'pending' as const, sessionId: 'chat-9' },
      { botId: 'legal', state: 'approved' as const, sessionId: 'chat-9' },
      { botId: 'clerk', state: 'denied' as const, sessionId: 'task-t1' },
    ];
    expect(waitingFor(approvals, 'legal')).toBe(2);
    expect(waitingFor(approvals, 'clerk')).toBe(0);
    const cards = botCards(board(), approvals, settings.bots, settings.limits);
    expect(cards[2]).toMatchObject({ botId: 'legal', state: 'waiting', stateLabel: 'Waiting for you', waiting: 2 });
    expect(cards[1]).toMatchObject({ state: 'working', waiting: 0 });
    // The host's own word for it is kept when there is no request on the page yet.
    const hostSays = botCards(board({ bots: [{ botId: 'clerk', name: 'Clerk', state: 'waiting', runs: [], today: { tokens: 0 } }] }), [], settings.bots, settings.limits);
    expect(hostSays[0]?.stateLabel).toBe('Waiting for you');
  });

  it('collapses resting bots behind one toggle and keeps the others in view', () => {
    const { active, resting } = splitCards(botCards(board(), [], settings.bots, settings.limits));
    expect(active.map((card) => card.botId)).toEqual(['assistant', 'clerk']);
    expect(resting.map((card) => card.botId)).toEqual(['legal']);
  });

  it('shows today\'s use against the limit that applies to that bot: its own when that is tighter', () => {
    expect(dayLimits(settings.limits, undefined)).toEqual({ tokens: DEFAULT_LIMITS.perDayTokens, cost: DEFAULT_LIMITS.perDayCostUsd });
    expect(dayLimits(settings.limits, { perDayTokens: 50_000, perDayCostUsd: 1 })).toEqual({ tokens: 50_000, cost: 1 });
    // A bot's own limit can never loosen the app's.
    expect(dayLimits(settings.limits, { perDayTokens: 10_000_000_000 }).tokens).toBe(DEFAULT_LIMITS.perDayTokens);
    const cards = botCards(board(), [], settings.bots, settings.limits);
    expect(cards[1]?.budget).toEqual({ text: '25,000 of 50,000 tokens today · $0.40 of $1.00', fraction: 0.5, over: false });
    // No price known: no money figure at all, rather than a zero that would read as "free".
    expect(cards[0]?.budget.text).toBe('1,200 of 10,000,000 tokens today');
    expect(budgetLine({ tokens: 18, cost: 0 }, { tokens: 50_000, cost: 5 }).text).toBe('18 of 50,000 tokens today');
    expect(budgetLine({ tokens: 60_000 }, { tokens: 50_000, cost: 1 })).toMatchObject({ fraction: 1, over: true });
    expect(budgetLine({ tokens: 10, cost: 2 }, { tokens: 50_000, cost: 1 })).toMatchObject({ fraction: 1, over: true });
  });
});

describe('S2 background tasks and results', () => {
  it('lists tasks that are still going first, says who asked, and offers stop only while there is something to stop', () => {
    const rows = taskRows(board({ tasks: [task({ id: 'old', state: 'done', summary: 'All sorted.', sessionId: 'task-old', fromBotId: 'assistant' }), task({ id: 'q', state: 'queued', sessionId: 'task-q' }), task()] }), []);
    expect(rows.map((row) => [row.id, row.stateLabel, row.from, row.canStop])).toEqual([
      ['q', 'Waiting for its turn', 'you', true],
      ['t1', 'Working', 'you', true],
      ['old', 'Finished', 'Assistant', false],
    ]);
    expect(rows[2]?.summary).toBe('All sorted.');
    expect(rows[0]?.botName).toBe('Clerk');
  });

  it('a task whose request waits for the owner says "Waiting for you", also after it has ended', () => {
    const approvals = [{ botId: 'clerk', state: 'queued' as const, sessionId: 'task-old' }];
    const rows = taskRows(board({ tasks: [task({ id: 'old', state: 'done', sessionId: 'task-old' }), task({ id: 'w', state: 'waiting-approval', sessionId: 'task-w' })] }), approvals);
    expect(rows.map((row) => [row.id, row.stateLabel])).toEqual([
      ['w', 'Waiting for you'],
      ['old', 'Waiting for you'],
    ]);
  });

  it('a task that stopped for the owner\'s OK tells one story: never "finished", and it can be run again', () => {
    const stopped = task({ id: 'ok1', state: 'failed', needsOk: true, sessionId: 'task-ok1', origin: { sessionId: 'chat-1', botId: 'assistant' }, summary: "Stopped before it was finished: it needs the owner's OK" });
    const asked = [{ botId: 'clerk', state: 'queued' as const, sessionId: 'task-ok1' }];
    const waiting = taskRows(board({ tasks: [stopped] }), asked)[0];
    expect(waiting).toMatchObject({ stateLabel: 'Stopped: it needs your OK', needsOk: true, asked: true, canStop: false });
    // Once the request is answered, the row says what is left to do.
    const answered = taskRows(board({ tasks: [stopped] }), [])[0];
    expect(answered).toMatchObject({ stateLabel: 'Stopped: it needed your OK. Run it again', needsOk: true, asked: false });
    // Running it again is the same task, to the same bot, with its result back in the same conversation.
    expect(answered?.again).toEqual({ toBotId: 'clerk', title: 'Sort the invoices', prompt: 'Sort the invoices in the folder by month.', originSessionId: 'chat-1' });
    expect(againRequest(task())).toEqual({ toBotId: 'clerk', title: 'Sort the invoices', prompt: 'Sort the invoices in the folder by month.' });
    // Nothing to run again while it is still going, or when its bot is gone.
    expect(taskRows(board({ tasks: [task()] }), [])[0]?.again).toBeUndefined();
    expect(taskRows(board({ tasks: [task({ state: 'done', toBotId: 'gone' })] }), [])[0]?.again).toBeUndefined();
    // The result line agrees with the task row.
    const [result] = inboxRows([item({ ok: false, needsOk: true })]);
    expect(result?.headline).toBe('Clerk stopped, it needs your OK: Sort the invoices');
    expect(result?.headline).not.toContain('finished');
  });

  it('shows results newest first, says whether the task finished, and where each belongs', () => {
    const rows = inboxRows([item(), item({ id: 'in-t2', taskId: 't2', ok: false, title: 'Find the lease', toSessionId: '', createdAt: '2026-12-05T11:00:00.000Z' })]);
    expect(rows.map((row) => [row.id, row.headline, row.toSessionId, row.taskSessionId])).toEqual([
      ['in-t2', 'Clerk did not finish: Find the lease', undefined, 'task-t2'],
      ['in-t1', 'Clerk finished: Sort the invoices', 'chat-1', 'task-t1'],
    ]);
    expect(taskSessionId('abc')).toBe('task-abc');
  });

  it('says of a result whether its bot is about to read it by itself, and says it truly for the switch as it is', () => {
    expect(inboxRows([item({ carryOn: 'due' })])[0]?.soon).toBe(true);
    for (const over of [{}, { carryOn: 'started' as const }, { carryOn: 'held' as const }]) expect(inboxRows([item(over)])[0]?.soon).toBe(false);
    expect(COPY.inboxHint(true)).toContain('carries on by itself');
    expect(COPY.inboxHint(false)).not.toContain('by itself');
    expect(COPY.inboxHint(false)).toContain('with your next message there');
    // A turn nobody asked for just now is not called a chat.
    expect(runLabel({ kind: 'chat', carryOn: 2 })).toBe('Carrying on by itself in a conversation');
    expect(runLabel({ kind: 'chat' })).toBe(runKindLabel('chat'));
  });

  it('wants a whole task before one is started from the page', () => {
    expect(taskDraftError('', 'Sort the invoices in the folder by month.')).toBe(COPY.taskTooShort);
    expect(taskDraftError('Sort', 'do it')).toBe(COPY.taskTooShort);
    expect(taskDraftError('Sort', 'Sort the invoices in the folder by month.')).toBeNull();
  });
});

describe('M5 "Message" opens the bot\'s own chat', () => {
  const session = (over: Partial<SessionSummary>): SessionSummary => ({ id: 's', title: 'T', botId: 'clerk', updatedAt: AT, messageCount: 2, kind: 'chat', ...over });

  it('is the newest conversation the owner had with that bot: not a side chat, not one the app ran by itself, not another bot\'s', () => {
    const sessions = [
      session({ id: 'older', updatedAt: '2026-12-01T10:00:00.000Z' }),
      session({ id: 'newest', updatedAt: '2026-12-04T10:00:00.000Z' }),
      session({ id: 'side', updatedAt: '2026-12-05T10:00:00.000Z', parent: { sessionId: 'task-t1' } }),
      session({ id: 'task-x', kind: 'background', updatedAt: '2026-12-05T11:00:00.000Z' }),
      session({ id: 'other', botId: 'assistant', updatedAt: '2026-12-05T12:00:00.000Z' }),
    ];
    expect(ownChat(sessions, 'clerk')).toBe('newest');
    expect(ownChat(sessions, 'legal')).toBeUndefined();
  });
});

describe('M5 a new group chat', () => {
  const bots = settings.bots;

  it('needs a name and two to six bots', () => {
    expect(groupDraftError('', ['assistant', 'clerk'], 0)).toBe(COPY.groupNeedsName);
    expect(groupDraftError('Office', ['assistant'], 0)).toBe(COPY.groupTooFew);
    expect(groupDraftError('Office', ['a', 'b', 'c', 'd', 'e', 'f', 'g'], 0)).toBe(COPY.groupTooMany);
    expect(groupDraftError('Office', ['assistant', 'clerk'], MAX_GROUPS)).toBe(COPY.groupTooManyGroups);
    expect(groupDraftError('Office', ['assistant', 'clerk'], 0)).toBeNull();
    expect(newGroup('Office', ['assistant'], bots, [], new Date(AT))).toBeNull();
  });

  it('makes a valid group with an id of its own, members in the order the owner keeps their bots', () => {
    const group = newGroup('  The Office! ', ['legal', 'assistant'], bots, [{ id: 'the-office' }, { id: 'the-office-2' }], new Date(AT));
    expect(group).toEqual({ id: 'the-office-3', name: 'The Office!', members: ['assistant', 'legal'], createdAt: AT });
    expect(GroupChat.safeParse(group).success).toBe(true);
    // The settings accept it beside the ones already there.
    expect(Settings.safeParse({ bots, groups: [group] }).success).toBe(true);
    // A name with no letter the id alphabet has still gets an id.
    expect(newGroup('日本語', ['assistant', 'clerk'], bots, [], new Date(AT))?.id).toBe('group');
    // A bot that does not exist cannot be made a member by a stale form.
    expect(newGroup('Office', ['assistant', 'ghost'], bots, [], new Date(AT))).toBeNull();
  });
});
