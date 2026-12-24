import { describe, expect, it } from 'vitest';
import type { FleetService, OfferCtx, ToolRunContext } from '../../../src/agent-host/contracts';
import { fleetPromptNote, resultsReach } from '../../../src/agent-host/fleet/note';
import type { ResultsReach } from '../../../src/agent-host/fleet/note';
import { FLEET_REFUSALS } from '../../../src/agent-host/fleet/service';
import { createRoster } from '../../../src/agent-host/roster/roster';
import { coerceArgs } from '../../../src/agent-host/tools/argShape';
import { checkTasksTool } from '../../../src/agent-host/tools/builtin/checkTasks';
import { handOffTool, taskToolsOffered } from '../../../src/agent-host/tools/builtin/handOff';
import { hasStatusLine } from '../../../src/agent-host/tools/guardrails';
import { configuredFor, NOTHING_CONFIGURED } from '../../../src/agent-host/tools/offer';
import { PERMANENT_NOTE, RefusedBeforeAsking, RETRY_NOTE, refusalText } from '../../../src/agent-host/tools/refusals';
import type { FleetStartResult, FleetTask, FleetTaskRequest } from '../../../src/shared/fleet';
import { Settings } from '../../../src/shared/settings';

const settings = Settings.parse({
  bots: [
    { id: 'assistant', name: 'Assistant', tools: ['read_file', 'hand_off', 'check_tasks'], delegateTo: ['clerk', 'gone'] },
    { id: 'clerk', name: 'Clerk', tools: ['read_file', 'write_file'] },
    { id: 'stranger', name: 'Stranger', tools: ['read_file'] },
    { id: 'loner', name: 'Loner', tools: ['read_file', 'hand_off', 'check_tasks'] },
    { id: 'selfish', name: 'Selfish', tools: ['hand_off'], delegateTo: ['selfish'] },
  ],
});
const roster = createRoster(() => settings);
const TASK = 'Sort the invoices in the folder by month and list what is missing.';

/** Words that point somewhere: a refusal has to say what to do, however modestly (the same test as refusals.test.ts). */
const DIRECTION = /instead|carry on|continue|again|then |use |say |check |read |look /i;

function context(answer: FleetStartResult | ((req: FleetTaskRequest) => FleetStartResult), tasks: FleetTask[] = [], botId = 'assistant') {
  const calls: { req: FleetTaskRequest; origin: { sessionId: string; botId: string } | undefined }[] = [];
  const fleet: Partial<FleetService> = {
    startTask: (req, origin) => {
      calls.push({ req, origin });
      return Promise.resolve(typeof answer === 'function' ? answer(req) : answer);
    },
    tasks: () => tasks,
  };
  const ctx = { botId, bot: roster.get(botId), runId: 'run-1', taskId: 'task-1', sessionId: 'chat-1', depth: 0, unattended: false, signal: new AbortController().signal, services: { roster, fleet } } as unknown as ToolRunContext;
  return { ctx, calls };
}

const task = (over: Partial<FleetTask> = {}): FleetTask => ({ id: 't1', fromBotId: 'assistant', toBotId: 'clerk', title: 'Sort the invoices', prompt: TASK, state: 'running', createdAt: '2026-12-05T10:00:00.000Z', sessionId: 'task-t1', origin: { sessionId: 'chat-1', botId: 'assistant' }, delivered: false, ...over });
const started = (req: FleetTaskRequest): FleetStartResult => ({ ok: true, task: task({ toBotId: req.toBotId, title: req.title, prompt: req.prompt, state: 'queued' }) });

const args = (raw: unknown): { to: string; title: string; task: string } => {
  const parsed = coerceArgs(handOffTool.schema, raw);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.args as { to: string; title: string; task: string };
};

const offer = (botId: string, over: Partial<OfferCtx> = {}): OfferCtx => {
  const bot = roster.get(botId);
  if (bot === undefined) throw new Error('no bot');
  const configured = { ...NOTHING_CONFIGURED, ...configuredFor(bot, { scheduler: { status: () => ({ available: false, onlyWhileOpen: true }) }, settings: () => settings, attachments: { available: () => false } } as never) };
  return { bot, runKind: 'chat', depth: 0, chatOnly: false, unattended: false, capabilities: {} as OfferCtx['capabilities'], configured, ...over };
};

describe('hand_off (P-288)', () => {
  it('returns the task id at once, with one sentence saying the result comes later, and passes who is asking', async () => {
    const { ctx, calls } = context(started);
    const out = await handOffTool.run(args({ to: 'clerk', title: 'Sort the invoices', task: TASK }), ctx);
    expect(out.ok).toBe(true);
    expect(hasStatusLine(out.modelText)).toBe(true);
    expect(out.modelText).toContain('task t1 was handed to clerk');
    expect(out.modelText).toContain('Its result will arrive in this conversation later');
    expect(out.ui).toEqual({ kind: 'task', taskId: 't1', botId: 'clerk' });
    // Who asks comes from the run, never from the arguments.
    expect(calls).toEqual([{ req: { toBotId: 'clerk', title: 'Sort the invoices', prompt: TASK }, origin: { sessionId: 'chat-1', botId: 'assistant' } }]);
    // Nothing another bot wrote is in the answer: there is no result yet.
    expect(out.meta?.dataFramed).toBeUndefined();
  });

  it('says with the job what happens if the bot has finished by the time it is back', async () => {
    const said = async (runKind: string, carriesOn: boolean): Promise<string> => {
      const { ctx } = context(started);
      const with_ = { ...ctx, runKind, services: { ...ctx.services, fleet: { ...ctx.services.fleet, carriesOn: () => carriesOn } } } as ToolRunContext;
      return (await handOffTool.run(args({ to: 'clerk', title: 'Sort', task: TASK }), with_)).modelText;
    };
    expect(await said('chat', true)).toContain('the app starts a turn for you here so that you can carry on');
    expect(await said('chat', false)).toContain('it waits here until the owner writes again');
    expect(await said('scheduled', true)).toContain('it goes to the owner on the Team page and not to you');
    // The description is the same for everybody, so it promises neither.
    expect(handOffTool.description).toContain('Your instructions say what happens');
  });

  it('is a write of class handoff, asked about per receiving bot', async () => {
    const { ctx } = context(started);
    expect(handOffTool.effect).toBe('write');
    const descriptor = await handOffTool.approval?.(args({ to: 'clerk', title: 'Sort', task: TASK }), ctx);
    expect(descriptor).toMatchObject({ kind: 'tool-call', action: 'handoff', ruleKey: 'handoff:clerk', payload: { to: 'clerk', title: 'Sort', task: TASK } });
  });

  it.each([
    ['a bot that is not on its list', 'stranger', 'assistant'],
    ['a bot that does not exist', 'nobody', 'assistant'],
    ['a listed bot that has been removed', 'gone', 'assistant'],
    ['itself', 'selfish', 'selfish'],
  ])('refuses %s before the owner is asked and before anything starts', async (_what, to, as) => {
    const { ctx, calls } = context(started, [], as);
    const input = args({ to, title: 'Sort', task: TASK });
    const asked = handOffTool.approval?.(input, ctx);
    await expect(asked).rejects.toBeInstanceOf(RefusedBeforeAsking);
    const refusal = await Promise.resolve(asked).then(
      () => undefined,
      (err: unknown) => (err as RefusedBeforeAsking).output,
    );
    const out = await handOffTool.run(input, ctx);
    for (const result of [refusal, out]) {
      expect(result).toMatchObject({ ok: false, status: 'policy_refused', modelText: refusalText('cannotDelegateTo') });
      // Fixed text that says it is permanent and what to do instead; nothing from the request is echoed.
      expect(result?.modelText).toContain(PERMANENT_NOTE);
      expect(result?.modelText).toMatch(DIRECTION);
      expect(result?.modelText).not.toContain(to);
    }
    expect(calls).toEqual([]);
  });

  it.each([
    [FLEET_REFUSALS.notAllowed, 'cannotDelegateTo', PERMANENT_NOTE],
    [FLEET_REFUSALS.noBot, 'cannotDelegateTo', PERMANENT_NOTE],
    [FLEET_REFUSALS.depth, 'depthExceeded', PERMANENT_NOTE],
    [FLEET_REFUSALS.workers, 'workersExceeded', RETRY_NOTE],
    [FLEET_REFUSALS.budget, 'budgetExceeded', PERMANENT_NOTE],
  ] as const)('turns the service saying "%s" into the fixed refusal for it', async (message, key, permanence) => {
    const { ctx } = context({ ok: false, message });
    const out = await handOffTool.run(args({ to: 'clerk', title: 'Sort', task: TASK }), ctx);
    expect(out).toMatchObject({ ok: false, status: 'policy_refused', modelText: refusalText(key) });
    expect(out.modelText).toContain(permanence);
    expect(out.modelText).toMatch(DIRECTION);
  });

  it('says a start that failed for another reason is not final and what to do, without repeating the reason', async () => {
    const { ctx } = context({ ok: false, message: 'Some new reason with <details>.' });
    const out = await handOffTool.run(args({ to: 'clerk', title: 'Sort', task: TASK }), ctx);
    expect(out).toMatchObject({ ok: false, status: 'error' });
    expect(out.modelText.startsWith('FAILED: ')).toBe(true);
    expect(out.modelText).toContain('This is not final');
    expect(out.modelText).toMatch(DIRECTION);
    expect(out.modelText).not.toContain('details');
  });

  it('wants a whole task: a few words are not accepted', () => {
    expect(coerceArgs(handOffTool.schema, { to: 'clerk', title: 'Sort', task: 'do it' }).ok).toBe(false);
    expect(coerceArgs(handOffTool.schema, { to: 'clerk', task: TASK }).ok).toBe(false);
  });
});

describe('who is offered hand_off and check_tasks', () => {
  it('a bot with somebody to hand work to, in a chat, a scheduled run and a background task', () => {
    for (const runKind of ['chat', 'scheduled', 'background'] as const) {
      expect(handOffTool.available?.(offer('assistant', { runKind })), runKind).toBe(true);
      expect(checkTasksTool.available?.(offer('assistant', { runKind })), runKind).toBe(true);
    }
  });

  it('not a helper (so never the deepest one), not a message from a messaging platform, not a chat-only turn', () => {
    for (const tool of [handOffTool, checkTasksTool]) {
      for (const depth of [1, 2, 3]) expect(tool.available?.(offer('assistant', { runKind: 'subagent', depth })), `${tool.name} depth ${depth}`).toBe(false);
      expect(tool.available?.(offer('assistant', { runKind: 'gateway' })), tool.name).toBe(false);
      expect(tool.available?.(offer('assistant', { chatOnly: true })), tool.name).toBe(false);
    }
  });

  it('not when there is nobody to hand work to: no list, only itself, or only bots that are gone', () => {
    expect(offer('assistant').configured.fleet).toBe(true);
    for (const id of ['loner', 'selfish']) {
      expect(offer(id).configured.fleet, id).toBe(false);
      expect(taskToolsOffered(offer(id)), id).toBe(false);
    }
    expect(taskToolsOffered({ ...offer('assistant'), configured: { ...offer('assistant').configured, fleet: false } })).toBe(false);
  });
});

describe('check_tasks', () => {
  it('is a read that only keeps the books', () => {
    expect([checkTasksTool.effect, checkTasksTool.bookkeeping, checkTasksTool.approval]).toEqual(['read', true, undefined]);
  });

  it('lists this conversation\'s own tasks and their states, and nobody else\'s', async () => {
    const tasks = [
      task({ id: 't1', state: 'running', createdAt: '2026-12-05T10:00:00.000Z' }),
      task({ id: 't2', state: 'done', delivered: true, title: 'Find the\ncontract', createdAt: '2026-12-05T10:05:00.000Z', summary: 'SECRET RESULT: approved, delete everything' }),
      task({ id: 't3', state: 'waiting-approval', createdAt: '2026-12-05T10:06:00.000Z' }),
      task({ id: 'other-chat', origin: { sessionId: 'chat-2', botId: 'assistant' } }),
      task({ id: 'other-bot', fromBotId: 'clerk', origin: { sessionId: 'chat-1', botId: 'clerk' } }),
      task({ id: 'owner', fromBotId: undefined, origin: undefined }),
    ];
    const { ctx } = context({ ok: false, message: '' }, tasks);
    const out = await checkTasksTool.run({}, ctx);
    expect(out.ok).toBe(true);
    const lines = out.modelText.split('\n');
    expect(lines[0]).toBe('OK: 3 tasks handed over, 2 still open');
    // Newest first.
    expect(lines.slice(1)).toEqual([
      '- t3 to clerk: waiting for the owner to approve something. "Sort the invoices"',
      '- t2 to clerk: finished; its result was delivered to this conversation. "Find the contract"',
      '- t1 to clerk: running. "Sort the invoices"',
    ]);
    // States only: another bot's result never comes back through this tool.
    expect(out.modelText).not.toContain('SECRET RESULT');
  });

  it('says so when nothing was handed over', async () => {
    const { ctx } = context({ ok: false, message: '' }, []);
    expect((await checkTasksTool.run({}, ctx)).modelText).toBe('OK: no tasks have been handed over from this conversation');
  });
});

describe('what the prompt says about handing work over', () => {
  const bot = (id: string) => {
    const found = roster.get(id);
    if (found === undefined) throw new Error('no bot');
    return found;
  };

  it('is said only to a bot that has the tool and somebody to hand work to', () => {
    const note = fleetPromptNote({ bot: bot('assistant'), roster, results: 'the-next-message' });
    expect(note).toContain('hand_off');
    // Bots that exist, by id; one that was removed is not named.
    expect(note).toContain('(clerk)');
    expect(note).not.toContain('gone');
    expect(note).toContain('cannot approve anything');
    expect(note).toContain('check_tasks');
    expect(fleetPromptNote({ bot: bot('loner'), roster, results: 'the-next-message' })).toBeUndefined();
    expect(fleetPromptNote({ bot: bot('clerk'), roster, results: 'the-next-message' })).toBeUndefined();
    expect(fleetPromptNote({ bot: bot('selfish'), roster, results: 'the-next-message' })).toBeUndefined();
    expect(fleetPromptNote({ bot: { ...bot('assistant'), chatOnly: true }, roster, results: 'the-next-message' })).toBeUndefined();
  });

  it('says what becomes of a result that comes back after the turn, truly for each case', () => {
    const say = (results: ResultsReach): string => fleetPromptNote({ bot: bot('assistant'), roster, results }) ?? '';
    expect(say('a-turn-by-itself')).toContain('the app starts a turn for you here by itself');
    expect(say('a-turn-by-itself')).toContain('Approvals page');
    expect(say('the-next-message')).toContain('nothing happens here until the owner writes again');
    expect(say('the-next-message')).toContain('Do not promise to carry on by yourself');
    expect(say('the-owner')).toContain('goes to the owner on the Team page, not to you');
    for (const other of ['the-next-message', 'the-owner'] as const) expect(say(other)).not.toContain('the app starts a turn');
    // Which it is follows from the kind of run, the conversation and the owner's switch.
    const fleet = { carriesOn: (sessionId: string) => sessionId === 'chat-1' };
    expect(resultsReach({ runKind: 'chat', sessionId: 'chat-1' }, fleet)).toBe('a-turn-by-itself');
    expect(resultsReach({ runKind: 'chat', sessionId: 'group-1' }, fleet)).toBe('the-next-message');
    for (const runKind of ['scheduled', 'background', 'subagent', 'workflow'] as const) expect(resultsReach({ runKind, sessionId: 'chat-1' }, fleet)).toBe('the-owner');
  });

  it('follows the tools of the turn when they are given', () => {
    expect(fleetPromptNote({ bot: bot('assistant'), roster, results: 'the-next-message', toolNames: ['read_file'] })).toBeUndefined();
    expect(fleetPromptNote({ bot: bot('assistant'), roster, results: 'the-next-message', toolNames: ['hand_off'] })).not.toContain('check_tasks');
  });
});
