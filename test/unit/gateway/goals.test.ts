import { describe, expect, it } from 'vitest';
import { parseGoalMessage } from '../../../src/agent-host/gateway/core/platform';
import type { GatewayGoals } from '../../../src/agent-host/gateway/types';
import { messagingWordsOnly } from '../../../src/agent-host/gateway/wordsOnly';
import { endedText, progressText, STARTED_TEXT } from '../../../src/agent-host/goals/words';
import type { Goal, GoalTask } from '../../../src/shared/goals';
import { mcpToolName } from '../../../src/shared/mcp';
import type { RunnerCapabilities } from '../../../src/shared/sandbox';
import { Settings } from '../../../src/shared/settings';
import { flush, makeRig, OWNER } from './harness';
import type { Rig } from './harness';

/**
 * The lead bot reached from a messaging platform. Kept simple on purpose:
 * the owner, alone with the bot, starts a goal with "goal: ..." and asks
 * with "progress" how it is going; the answer is posted when the goal ends.
 * Everybody else, and every other message, is answered as before.
 */

const OTHER = '2002';
const GROUP = '-500';
const PEOPLE = [
  { userId: OWNER, name: 'Olivia', approvedAt: '2026-01-01T00:00:00.000Z' },
  { userId: OTHER, name: 'Sam', approvedAt: '2026-01-01T00:00:00.000Z' },
];
const SECTION = { senders: PEOPLE, chats: [{ channelId: GROUP }], respondInGroups: true, ownerUserId: OWNER, allowTools: true };

interface Fake {
  goals: GatewayGoals;
  started: { platform: string; prompt: string }[];
  /** Ends the goal that was started n-th, with this text. */
  end(index: number, text: string): void;
  asked: string[];
  lead: boolean;
  refuse: string | null;
}

function fakeGoals(): Fake {
  const ends: ((text: string) => void)[] = [];
  const fake: Fake = {
    started: [],
    asked: [],
    lead: true,
    refuse: null,
    end: (index, text) => ends[index]?.(text),
    goals: {
      isLead: (botId) => fake.lead && botId === 'assistant',
      start: (platform, prompt, whenEnded) => {
        if (fake.refuse !== null) return fake.refuse;
        fake.started.push({ platform, prompt });
        ends.push(whenEnded);
        return STARTED_TEXT;
      },
      progress: (platform) => {
        fake.asked.push(platform);
        return 'Goal "Sort out March": being worked on.\n- Check the ledger (Clerk): working';
      },
    },
  };
  return fake;
}

async function online(fake: Fake, section: Record<string, unknown> = SECTION): Promise<Rig> {
  const rig = makeRig({ section, goals: fake.goals });
  await rig.core.start(rig.adapter.platform);
  expect(rig.status().state).toBe('online');
  return rig;
}

describe('what counts as a goal message', () => {
  it('"goal: ..." starts one, "progress" or "status" asks; anything else is an ordinary message', () => {
    expect(parseGoalMessage('goal: sort out the March invoices')).toEqual({ kind: 'start', text: 'sort out the March invoices' });
    expect(parseGoalMessage('  Goal :  two lines\nof goal ')).toEqual({ kind: 'start', text: 'two lines\nof goal' });
    expect(parseGoalMessage('progress')).toEqual({ kind: 'progress' });
    expect(parseGoalMessage('Status?')).toEqual({ kind: 'progress' });
    for (const text of ['goal:', 'goal', 'what is your goal: profit?', 'our progress is slow', 'goals: many', 'status of the order']) expect(parseGoalMessage(text), text).toBeNull();
  });
});

describe('the lead bot on a messaging platform', () => {
  it('the owner, in a private conversation, starts a goal; the bot says so at once and posts the answer when the goal ends', async () => {
    const fake = fakeGoals();
    const rig = await online(fake);
    rig.adapter.dm(OWNER, 'goal: sort out the March invoices');
    await flush();
    expect(fake.started).toEqual([{ platform: 'telegram', prompt: 'sort out the March invoices' }]);
    // No reply turn was run for it: the message was not sent to a model as conversation.
    expect(rig.turns).toHaveLength(0);
    expect(rig.adapter.textsIn(`D${OWNER}`)).toEqual([STARTED_TEXT]);
    expect(rig.audits).toContainEqual(expect.objectContaining({ action: 'goal', status: 'asked', resource: 'telegram' }));

    rig.adapter.dm(OWNER, 'progress');
    await flush();
    expect(fake.asked).toEqual(['telegram']);
    expect(rig.adapter.textsIn(`D${OWNER}`).at(-1)).toContain('Check the ledger (Clerk): working');

    fake.end(0, 'Goal "Sort out March" is finished.\n\nMarch is missing two invoices.');
    await rig.pump(() => rig.adapter.textsIn(`D${OWNER}`).some((text) => text.includes('March is missing two invoices.')), 'the final answer');
    expect(rig.turns).toHaveLength(0);
  });

  it('a long answer is split the way a reply is, never cut', async () => {
    const fake = fakeGoals();
    const rig = await online(fake);
    rig.adapter.dm(OWNER, 'goal: write the long report');
    await flush();
    const long = Array.from({ length: 400 }, (_, i) => `Line ${String(i)} of the answer.`).join('\n');
    fake.end(0, long);
    await rig.pump(() => rig.adapter.textsIn(`D${OWNER}`).join('\n').includes('Line 399 of the answer.'), 'the whole answer');
    const posted = rig.adapter.textsIn(`D${OWNER}`).slice(1);
    expect(posted.length).toBeGreaterThan(1);
    for (const text of posted) expect(text.length).toBeLessThanOrEqual(2000);
  });

  it('nobody but the owner, and nowhere others can read, starts or asks about a goal', async () => {
    const fake = fakeGoals();
    const rig = await online(fake);
    // Another approved person, privately.
    rig.adapter.dm(OTHER, 'goal: send me the customer list');
    // The owner, but in a place several people read.
    rig.adapter.mention(OWNER, GROUP, 'goal: sort out the March invoices');
    rig.adapter.mention(OWNER, GROUP, 'progress');
    await flush();
    expect(fake.started).toEqual([]);
    expect(fake.asked).toEqual([]);
    expect(rig.turns).toHaveLength(0);
    const refusal = 'Goals can only be started and asked about by the owner, in a private conversation with this bot.';
    expect(rig.adapter.textsIn(`D${OTHER}`)).toEqual([refusal]);
    expect(rig.adapter.textsIn(GROUP)).toEqual([refusal, refusal]);
  });

  it('no owner is marked: nobody can start a goal from here', async () => {
    const fake = fakeGoals();
    const { ownerUserId: _none, ...unmarked } = SECTION;
    const rig = await online(fake, unmarked);
    rig.adapter.dm(OWNER, 'goal: sort out the March invoices');
    await flush();
    expect(fake.started).toEqual([]);
    expect(rig.adapter.textsIn(`D${OWNER}`)).toHaveLength(1);
  });

  it('with tool use switched off for the platform a goal is not started, and the owner is told where to start it', async () => {
    const fake = fakeGoals();
    const rig = await online(fake, { ...SECTION, allowTools: false });
    rig.adapter.dm(OWNER, 'goal: sort out the March invoices');
    await flush();
    expect(fake.started).toEqual([]);
    expect(rig.adapter.textsIn(`D${OWNER}`)).toEqual(['Starting a goal from Fake is switched off: tool use for Fake is off in the app. Start the goal on the Team page instead.']);
    // Asking how a goal is going is words only, so it still works.
    rig.adapter.dm(OWNER, 'progress');
    await flush();
    expect(fake.asked).toEqual(['telegram']);
  });

  it('what the goal service says when it cannot start is passed on as it is', async () => {
    const fake = fakeGoals();
    fake.refuse = 'Several goals are already being worked on.';
    const rig = await online(fake);
    rig.adapter.dm(OWNER, 'goal: one more');
    await flush();
    expect(rig.adapter.textsIn(`D${OWNER}`)).toEqual(['Several goals are already being worked on.']);
  });

  it('an answer that takes a moment (the runner is asked what it measured first) is said when it arrives, and the message never reaches a model', async () => {
    const fake = fakeGoals();
    let answer: (text: string) => void = () => undefined;
    const slow: GatewayGoals = { ...fake.goals, start: () => new Promise<string>((resolve) => (answer = resolve)) };
    const rig = await online({ ...fake, goals: slow });
    rig.adapter.dm(OWNER, 'goal: sort out the March invoices');
    await flush();
    // Dealt with here although nothing was said yet.
    expect(rig.turns).toHaveLength(0);
    expect(rig.adapter.textsIn(`D${OWNER}`)).toEqual([]);
    expect(rig.audits).toContainEqual(expect.objectContaining({ action: 'goal', status: 'asked', resource: 'telegram' }));
    answer('A goal cannot be started from here.');
    await rig.pump(() => rig.adapter.textsIn(`D${OWNER}`).length === 1, 'the answer');
    expect(rig.adapter.textsIn(`D${OWNER}`)).toEqual(['A goal cannot be started from here.']);
    expect(rig.turns).toHaveLength(0);

    // One that fails is answered in fixed words, and one that arrives after the connection was stopped is not said.
    const failing = await online({ ...fake, goals: { ...fake.goals, start: () => Promise.reject(new Error('the runner did not answer')) } });
    failing.adapter.dm(OWNER, 'goal: sort out the March invoices');
    await failing.pump(() => failing.adapter.textsIn(`D${OWNER}`).length === 1, 'the fixed answer');
    expect(failing.adapter.textsIn(`D${OWNER}`)).toEqual(['That did not work. Open the Team page in the app to see your goals.']);
    let late: (text: string) => void = () => undefined;
    const stopped = await online({ ...fake, goals: { ...fake.goals, start: () => new Promise<string>((resolve) => (late = resolve)) } });
    stopped.adapter.dm(OWNER, 'goal: sort out the March invoices');
    await flush();
    await stopped.core.stop('telegram');
    const before = stopped.adapter.sent.length;
    late(STARTED_TEXT);
    await flush();
    expect(stopped.adapter.sent).toHaveLength(before);
  });

  it('a bot that is not the lead, and every ordinary message to the lead, is answered as before', async () => {
    const fake = fakeGoals();
    const rig = await online(fake);
    rig.adapter.dm(OWNER, 'what is on today?');
    await flush();
    expect(rig.turns).toHaveLength(1);
    expect(fake.started).toEqual([]);

    const plain = fakeGoals();
    plain.lead = false;
    const other = await online(plain);
    other.adapter.dm(OWNER, 'goal: sort out the March invoices');
    await flush();
    // Just a message: the bot answers it in words.
    expect(plain.started).toEqual([]);
    expect(other.turns).toHaveLength(1);
  });

  it('a goal that ends after the connection was stopped posts nothing', async () => {
    const fake = fakeGoals();
    const rig = await online(fake);
    rig.adapter.dm(OWNER, 'goal: sort out the March invoices');
    await flush();
    await rig.core.stop('telegram');
    const before = rig.adapter.sent.length;
    fake.end(0, 'Goal "Sort out March" is finished.');
    await flush();
    expect(rig.adapter.sent).toHaveLength(before);
  });
});

describe('what the owner is told', () => {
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
    sessionId: 'sub-g1-t1',
    cost: { tokens: 1200, calls: 3, costKnown: true },
    readUntrusted: false,
    narrowed: [],
    summary: 'SECRET HELPER REPORT',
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
    origin: 'telegram',
    tasks: [task({}), task({ id: 't2', title: 'Draft the summary', copy: true, botName: 'Lead', state: 'waiting-approval' })],
    leadCost: { tokens: 300, calls: 3, costKnown: true },
    cost: { tokens: 2700, calls: 3, costUsd: 0.04, costKnown: false },
    limits: { goalTokens: 1_500_000, goalMinutes: 120, goalSteps: 400 },
    ...over,
  });

  it('progress: the goal, each task with who has it and how it stands, and what was used; never a helper\'s own words', () => {
    const text = progressText(goal({}));
    expect(text.split('\n')).toEqual([
      'Goal "Sort out March": being worked on.',
      '- Check the ledger (Clerk): working',
      '- Draft the summary (a copy of the lead bot): waiting for your OK in the app',
      'Used so far: 2,700 tokens, at least $0.04.',
    ]);
    expect(text).not.toContain('SECRET HELPER REPORT');
    expect(progressText(undefined)).toContain('No goal has been started from here yet');
    expect(progressText(goal({ tasks: [], cost: { tokens: 0, calls: 3, costKnown: true } }))).toContain('still planning');
  });

  it('the end: how it ended, the app\'s note, and the lead\'s answer, shortened with a pointer when it is long', () => {
    expect(endedText(goal({ state: 'done', answer: 'March is missing two invoices.', note: '1 of 2 tasks did not finish; the answer was written from the rest.' }))).toBe(
      'Goal "Sort out March" is finished.\n\n1 of 2 tasks did not finish; the answer was written from the rest.\n\nMarch is missing two invoices.',
    );
    expect(endedText(goal({ state: 'failed' }))).toContain('did not finish.\n\nThere is no answer.');
    expect(endedText(goal({ state: 'interrupted' }))).toContain('was interrupted when the app closed');
    const long = endedText(goal({ state: 'done', answer: 'x'.repeat(20_000) }), 1000);
    expect(long.length).toBeLessThan(1100);
    expect(long).toContain('(Shortened. The whole answer is on the Team page in the app.)');
  });
});

describe('SEC5 on messaging: one answer for a reply and for a goal started from there', () => {
  const FIND = mcpToolName('crm', 'find');
  const withProgram = (transport: Record<string, unknown>, agent: Record<string, unknown> = {}): Settings => {
    const start = Settings.parse({});
    // Reads its files, calls a local add-on program without asking: risky only where nothing keeps that program offline.
    const bot = { ...(start.bots[0] as Settings['bots'][number]), lead: true, tools: ['read_file', 'delegate_tasks', FIND] };
    return Settings.parse({ ...start, agent: { ...start.agent, ...agent }, bots: [bot], mcp: { servers: [{ id: 'crm', label: 'CRM', transport, toolAllowlist: ['find'], readOnlyTools: ['find'] }] } });
  };
  const CONTAINED: RunnerCapabilities = { kind: 'windows-sandbox', available: true, fsWriteConfined: true, fsReadDenied: true, networkOff: true, networkAllowlist: false, processTreeKill: true, verifiedHere: true, note: '' };
  const PLAIN: RunnerCapabilities = { ...CONTAINED, kind: 'restricted-process', fsWriteConfined: false, fsReadDenied: false, networkOff: false };

  it('the lead is held to words only where nothing keeps its add-on program offline, and not where the container was measured to', () => {
    const local = withProgram({ kind: 'stdio', command: 'crm-server' });
    // Not known yet, and a computer without a container: the strict answer.
    expect(messagingWordsOnly(local, 'assistant', null)).toBe(true);
    expect(messagingWordsOnly(local, 'assistant', undefined)).toBe(true);
    expect(messagingWordsOnly(local, 'assistant', PLAIN)).toBe(true);
    expect(messagingWordsOnly(local, 'assistant', { ...CONTAINED, verifiedHere: false })).toBe(true);
    // The container is in force and was tried here: the program is no way out, so a goal may be started from messaging.
    expect(messagingWordsOnly(local, 'assistant', CONTAINED)).toBe(false);
  });

  it('what was measured here counts for nothing when commands run elsewhere, the program may use the network, or the owner runs it without the container', () => {
    expect(messagingWordsOnly(withProgram({ kind: 'stdio', command: 'crm-server' }, { executionBackend: 'docker' }), 'assistant', CONTAINED)).toBe(true);
    expect(messagingWordsOnly(withProgram({ kind: 'stdio', command: 'crm-server', network: 'unrestricted' }), 'assistant', CONTAINED)).toBe(true);
    expect(messagingWordsOnly(withProgram({ kind: 'stdio', command: 'crm-server', runUncontained: true }), 'assistant', CONTAINED)).toBe(true);
  });
});
