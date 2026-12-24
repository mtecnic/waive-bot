import { describe, expect, it } from 'vitest';
import type { AgentTurnRequest, TurnResult, TurnStateHandle } from '../../../src/agent-host/contracts';
import { CARRY_ON_WAITS, createCarryOn, decideCarryOn, MAX_IN_A_ROW, MAX_PER_HOUR, NOT_CARRIED_ON, noteOwnerWrote, STEPPED_ASIDE } from '../../../src/agent-host/fleet/carryOn';
import type { CarryOnDeps, CarryOnFacts } from '../../../src/agent-host/fleet/carryOn';
import { STEPPED_ASIDE_NOTE } from '../../../src/agent-host/loop/notes';
import { describeEntry } from '../../../src/renderer/src/features/activity/describe';
import { memoryTurnStateHandle } from '../../../src/agent-host/runs/turnState';
import { emptyTotals } from '../../../src/shared/budgets';
import type { BudgetVerdict } from '../../../src/shared/budgets';
import type { CarryOnMark, FleetInboxItem, FleetTask } from '../../../src/shared/fleet';
import { drained } from '../../fixtures/waits';

const T0 = Date.parse('2026-12-20T10:00:00.000Z');
const at = (ms: number): string => new Date(T0 + ms).toISOString();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

const facts = (over: Partial<CarryOnFacts> = {}): CarryOnFacts => ({
  switchedOn: true,
  paused: false,
  busy: false,
  there: true,
  sinceTypingMs: Number.POSITIVE_INFINITY,
  now: T0,
  state: { last: { exit: 'completed', outcome: 'done', resumable: false, turnId: 't1' }, carryOn: { ownerAt: at(-10 * MINUTE), model: 'mock/m', starts: [] } } as unknown as CarryOnFacts['state'],
  due: [{ createdAt: at(-1000) }],
  jobs: [{ handedOutAt: at(-9 * MINUTE), chain: 0 }],
  budget: () => ({ allowed: true }),
  modelReady: () => true,
  ...over,
});
const withState = (over: Record<string, unknown>): Partial<CarryOnFacts> => ({ state: { ...facts().state, ...over } as CarryOnFacts['state'] });
const refused = (limit: string): BudgetVerdict => ({ allowed: false, limit, message: 'no' }) as BudgetVerdict;

describe('whether a turn is started for a result that came back', () => {
  it('starts one when the conversation is idle, and counts it as the first in a row', () => {
    expect(decideCarryOn(facts())).toEqual({ do: 'start', inARow: 1 });
  });

  it('does nothing when nothing is due', () => {
    expect(decideCarryOn(facts({ due: [] }))).toEqual({ do: 'nothing' });
  });

  it('leaves the result to the owner while the switch is off, without a word', () => {
    expect(decideCarryOn(facts({ switchedOn: false }))).toEqual({ do: 'hold' });
  });

  it('does nothing while bots are paused or the conversation is busy: the result stays due', () => {
    expect(decideCarryOn(facts({ paused: true }))).toEqual({ do: 'nothing' });
    expect(decideCarryOn(facts({ busy: true }))).toEqual({ do: 'nothing' });
  });

  it.each([
    ['the owner pressed Stop', { last: { exit: 'cancelled_stream', outcome: 'stopped' } }],
    ['the turn was paused by a limit', { last: { exit: 'budget_stop', outcome: 'paused' } }],
    ['the turn ended with an error', { last: { exit: 'llm_error', outcome: 'error' } }],
    ['no turn has ended there yet', { last: undefined }],
    ['the app was closed in the middle of a turn', { checkpoint: { turnId: 't', runId: 'r', step: 1, round: 1, startedAt: at(0) } }],
    ['the owner has never written there since this exists', { carryOn: undefined }],
  ])('stays quiet when %s', (_what, over) => {
    expect(decideCarryOn(facts(withState(over)))).toEqual({ do: 'hold' });
  });

  it('stays quiet when the conversation or its bot is gone, and for a result from long ago', () => {
    expect(decideCarryOn(facts({ there: false }))).toEqual({ do: 'hold' });
    expect(decideCarryOn(facts({ due: [{ createdAt: at(-8 * 24 * HOUR) }] }))).toEqual({ do: 'hold' });
    expect(decideCarryOn(facts({ due: [{ createdAt: 'not a date' }] }))).toEqual({ do: 'hold' });
    // One fresh result is enough; the old one is read in the same turn.
    expect(decideCarryOn(facts({ due: [{ createdAt: at(-8 * 24 * HOUR) }, { createdAt: at(-1000) }] }))).toMatchObject({ do: 'start' });
  });

  it('waits while the owner is typing, for what is left of the pause', () => {
    expect(decideCarryOn(facts({ sinceTypingMs: 4000 }))).toEqual({ do: 'later', ms: CARRY_ON_WAITS.typingMs - 4000 });
    expect(decideCarryOn(facts({ sinceTypingMs: CARRY_ON_WAITS.typingMs }))).toMatchObject({ do: 'start' });
  });

  it('counts a chain from the job that is furthest along, and stops it at the bound', () => {
    const jobs = (chain: number): CarryOnFacts['jobs'] => [
      { handedOutAt: at(-MINUTE), chain: 0 },
      { handedOutAt: at(-MINUTE), chain },
    ];
    expect(decideCarryOn(facts({ jobs: jobs(MAX_IN_A_ROW - 1) }))).toEqual({ do: 'start', inARow: MAX_IN_A_ROW });
    expect(decideCarryOn(facts({ jobs: jobs(MAX_IN_A_ROW) }))).toEqual({ do: 'hold', say: 'row' });
  });

  it('starts counting again for a job handed out before the owner last wrote', () => {
    expect(decideCarryOn(facts({ jobs: [{ handedOutAt: at(-11 * MINUTE), chain: MAX_IN_A_ROW }] }))).toEqual({ do: 'start', inARow: 1 });
  });

  it('stops at the hourly bound, which only time lifts', () => {
    const starts = (n: number, age: number): string[] => Array.from({ length: n }, () => at(-age));
    const state = (list: string[]): Partial<CarryOnFacts> => withState({ carryOn: { ownerAt: at(0), model: 'mock/m', starts: list } });
    expect(decideCarryOn(facts(state(starts(MAX_PER_HOUR, 59 * MINUTE))))).toEqual({ do: 'hold', say: 'hour' });
    expect(decideCarryOn(facts(state(starts(MAX_PER_HOUR - 1, MINUTE))))).toMatchObject({ do: 'start' });
    expect(decideCarryOn(facts(state(starts(MAX_PER_HOUR, HOUR))))).toMatchObject({ do: 'start' });
    // The clock was set back: starts that seem to lie ahead still count.
    expect(decideCarryOn(facts(state(starts(MAX_PER_HOUR, -5 * HOUR))))).toEqual({ do: 'hold', say: 'hour' });
  });

  it('starts nothing at a limit of the owner’s, tries again when only too much is running, and says when the model is not there', () => {
    expect(decideCarryOn(facts({ budget: () => refused('perDayCostUsd') }))).toEqual({ do: 'hold', say: 'limit' });
    expect(decideCarryOn(facts({ budget: () => refused('maxWorkers') }))).toEqual({ do: 'later', ms: CARRY_ON_WAITS.retryMs });
    expect(decideCarryOn(facts({ modelReady: () => false }))).toEqual({ do: 'hold', say: 'model' });
  });

  it('keeps the bounds small', () => {
    // A change to either is a decision about the owner's money: it belongs in a review, not in passing.
    expect([MAX_IN_A_ROW, MAX_PER_HOUR]).toEqual([5, 10]);
  });
});

// ---------------------------------------------------------------------------
// The turns
// ---------------------------------------------------------------------------

/** A clock and timers that only move when the test says so. */
function clock() {
  let now = T0;
  let next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    pending: () => timers.size,
    timers: {
      setTimeout: (fn: () => void, ms: number): unknown => {
        const id = next++;
        timers.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimeout: (id: unknown): void => void timers.delete(id as number),
    },
    async advance(ms: number): Promise<void> {
      const end = now + ms;
      for (;;) {
        await drained();
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].fn();
      }
      now = end;
      await drained();
    },
  };
}

const DONE: TurnResult = { exit: 'completed', outcome: 'done', finalText: 'ok', totals: emptyTotals(), filesWritten: [] };

interface Result {
  id: string;
  session?: string;
  mark?: CarryOnMark | 'none';
  chain?: number;
  handedOutAt?: string;
  botId?: string;
  noTask?: boolean;
}

function world(options: { runTurn?: (request: AgentTurnRequest, signal: AbortSignal) => Promise<TurnResult>; save?: () => boolean } = {}) {
  const time = clock();
  const inbox: FleetInboxItem[] = [];
  const tasks: FleetTask[] = [];
  const states = new Map<string, TurnStateHandle>();
  const tails = new Map<string, Promise<void>>();
  const turns: { request: AgentTurnRequest; signal: AbortSignal; read: string[] }[] = [];
  const said: { sessionId: string; text: string; modelText?: string }[] = [];
  const audits: { action: string; status: string; detail?: string }[] = [];
  const order: string[] = [];
  const on = { switched: true, paused: false, bots: new Set(['assistant']), model: true, verdict: { allowed: true } as BudgetVerdict, marking: undefined as (() => void) | undefined };

  const handle = (sessionId: string): TurnStateHandle => {
    let found = states.get(sessionId);
    if (found === undefined) {
      found = memoryTurnStateHandle();
      states.set(sessionId, found);
    }
    return found;
  };
  /** An owner's turn in this conversation that ended as given. */
  const talked = (sessionId: string, outcome = 'done', botId = 'assistant'): void => {
    handle(sessionId).update((state) => {
      state.botId = botId;
      state.taskId = `task-of-${sessionId}`;
      state.last = { turnId: 't1', runId: 'r1', exit: 'completed', outcome, at: at(0) } as never;
      noteOwnerWrote(state, { at: new Date(time.now()).toISOString(), model: 'mock/m', pinModel: true });
    });
  };
  const deps: CarryOnDeps = {
    switchedOn: () => on.switched,
    paused: () => on.paused,
    fleet: {
      inbox: () => inbox.map((item) => ({ ...item })),
      tasks: () => tasks.map((task) => ({ ...task })),
      markCarryOn: async (ids, as) => {
        let moved = false;
        for (const item of inbox) {
          if (!ids.includes(item.id) || item.carryOn !== 'due') continue;
          item.carryOn = as;
          moved = true;
        }
        order.push(`mark:${as}`);
        on.marking?.();
        await drained(1);
        return moved && (options.save?.() ?? true);
      },
    },
    busy: (sessionId) => tails.has(sessionId),
    open: (sessionId) => Promise.resolve(states.get(sessionId) ?? null),
    hasBot: (botId) => on.bots.has(botId),
    modelReady: () => on.model,
    meterReady: () => Promise.resolve(),
    budget: () => on.verdict,
    takeTurn: () => Promise.resolve(() => undefined),
    hold: (sessionId, work) => {
      const settled: Promise<void> = (tails.get(sessionId) ?? Promise.resolve()).then(work).finally(() => {
        if (tails.get(sessionId) === settled) tails.delete(sessionId);
      });
      tails.set(sessionId, settled);
      return settled;
    },
    runTurn: async (request, signal) => {
      order.push('turn');
      const read = inbox.filter((item) => item.toSessionId === request.sessionId).map((item) => item.id);
      // The loop hands over everything that waits there.
      if (!signal.aborted) for (const id of read) inbox.splice(inbox.findIndex((item) => item.id === id), 1);
      turns.push({ request, signal, read });
      const result = await (options.runTurn ?? (() => Promise.resolve(DONE)))(request, signal);
      handle(request.sessionId).update((state) => {
        state.last = { turnId: request.turnId, runId: 'r', exit: result.exit, outcome: result.outcome, at: at(0) } as never;
      });
      return result;
    },
    surfaceRules: () => Promise.resolve(undefined),
    say: (sessionId, text, modelText) => {
      said.push({ sessionId, text, ...(modelText !== undefined ? { modelText } : {}) });
      return Promise.resolve();
    },
    audit: (entry) => void audits.push(entry),
    onChanged: () => undefined,
    timers: time.timers,
    now: () => new Date(time.now()),
    log: () => undefined,
  };
  const carryOn = createCarryOn(deps);
  const put = (result: Result): void => {
    const sessionId = result.session ?? 'chat-1';
    const taskId = `task-${result.id}`;
    inbox.push({
      id: result.id,
      taskId,
      toSessionId: sessionId,
      fromBotId: 'clerk',
      fromBotName: 'Clerk',
      title: 'Sort',
      text: 'sorted',
      ok: true,
      createdAt: new Date(time.now()).toISOString(),
      ...(result.mark === 'none' ? {} : { carryOn: result.mark ?? 'due' }),
    });
    if (result.noTask !== true)
      tasks.push({
        id: taskId,
        fromBotId: 'assistant',
        toBotId: 'clerk',
        title: 'Sort',
        prompt: 'Sort it.',
        state: 'done',
        createdAt: result.handedOutAt ?? new Date(time.now()).toISOString(),
        sessionId: `task-${taskId}`,
        origin: { sessionId, botId: result.botId ?? 'assistant' },
        delivered: false,
        ...(result.chain !== undefined ? { chain: result.chain } : {}),
      });
  };
  /** A result comes back, as the fleet service would report it. */
  const comesBack = (result: Result): void => {
    put(result);
    carryOn.arrived(result.session ?? 'chat-1');
  };
  return { time, inbox, tasks, turns, said, audits, order, on, carryOn, talked, put, comesBack, handle, tails };
}

const { gatherMs, gatherMaxMs, startMs, typingMs, retryMs } = CARRY_ON_WAITS;

describe('the turn that is started', () => {
  it('is an unattended turn of the same bot in the same conversation, on the model the owner used, with no words from anybody as its input', async () => {
    const w = world();
    w.talked('chat-1');
    w.comesBack({ id: 'r1' });
    await w.time.advance(gatherMs - 1);
    expect(w.turns).toHaveLength(0);
    await w.time.advance(1);
    expect(w.turns).toHaveLength(1);
    expect(w.turns[0]?.request).toMatchObject({ sessionId: 'chat-1', botId: 'assistant', runKind: 'chat', model: 'mock/m', pinModel: true, unattended: true, outsideInput: true, input: { carryOn: 1 } });
    // Nothing of the result is in the request: it reaches the loop only through the task inbox.
    expect(JSON.stringify(w.turns[0]?.request)).not.toContain('sorted');
    expect(w.audits.map((entry) => `${entry.action}:${entry.status}`)).toEqual(['carry-on.start:started', 'carry-on.end:done']);
    expect(w.said).toEqual([]);
  });

  it('reads several results that arrive close together in one turn, and does not wait for more for ever', async () => {
    const w = world();
    w.talked('chat-1');
    w.comesBack({ id: 'r1' });
    await w.time.advance(gatherMs - 500);
    w.comesBack({ id: 'r2' });
    await w.time.advance(gatherMs - 500);
    w.comesBack({ id: 'r3' });
    await w.time.advance(gatherMs);
    expect(w.turns.map((turn) => turn.read)).toEqual([['r1', 'r2', 'r3']]);

    // One every two seconds: the first is not kept waiting past the bound.
    const v = world();
    v.talked('chat-1');
    for (let n = 0; n * 2000 <= gatherMaxMs; n += 1) {
      v.comesBack({ id: `r${String(n)}` });
      if (v.turns.length > 0) break;
      await v.time.advance(2000);
    }
    expect(v.time.now() - T0).toBeLessThanOrEqual(gatherMaxMs + 2000);
    expect(v.turns).toHaveLength(1);
  });

  it('is marked as started on disk before it starts, and does not start when that cannot be saved', async () => {
    const w = world();
    w.talked('chat-1');
    w.comesBack({ id: 'r1' });
    await w.time.advance(gatherMs);
    expect(w.order).toEqual(['mark:started', 'turn']);

    const v = world({ save: () => false });
    v.talked('chat-1');
    v.comesBack({ id: 'r1' });
    await v.time.advance(HOUR);
    expect(v.turns).toEqual([]);
    expect(v.inbox).toHaveLength(1);
  });

  it('picks up what came back during its own last step', async () => {
    let more: (() => void) | undefined;
    const w = world({
      runTurn: () => {
        more?.();
        more = undefined;
        return Promise.resolve(DONE);
      },
    });
    more = () => w.comesBack({ id: 'late' });
    w.talked('chat-1');
    w.comesBack({ id: 'r1' });
    await w.time.advance(gatherMs);
    await w.time.advance(gatherMs * 2);
    expect(w.turns.map((turn) => turn.read)).toEqual([['r1'], ['late']]);
  });

  it('keeps conversations apart', async () => {
    const w = world();
    w.talked('chat-1');
    w.talked('chat-2');
    w.comesBack({ id: 'a' });
    w.comesBack({ id: 'b', session: 'chat-2' });
    await w.time.advance(gatherMs);
    expect(w.turns.map((turn) => [turn.request.sessionId, turn.read])).toEqual([
      ['chat-1', ['a']],
      ['chat-2', ['b']],
    ]);
  });

  it('starts nothing when the conversation is another bot’s by now, or its bot is gone or may not use tools', async () => {
    const w = world();
    w.talked('chat-1');
    w.comesBack({ id: 'r1', botId: 'somebody-else' });
    await w.time.advance(gatherMs);
    w.on.bots.clear();
    w.comesBack({ id: 'r2' });
    await w.time.advance(gatherMs);
    expect(w.turns).toEqual([]);
    expect(w.said).toEqual([]);
    expect(w.inbox.map((item) => item.carryOn)).toEqual(['held', 'held']);
  });
});

describe('it cannot run away', () => {
  /** Every turn hands the next job out at once, which comes back at once: two bots handing work back and forth. */
  function pingPong() {
    let n = 1;
    const w = world({
      runTurn: (request) => {
        n += 1;
        w.comesBack({ id: `r${String(n)}`, chain: 'carryOn' in request.input ? request.input.carryOn : 0 });
        return Promise.resolve(DONE);
      },
    });
    w.talked('chat-1');
    w.comesBack({ id: 'r1' });
    return w;
  }

  it('stops two bots that hand work back and forth, says so once, and keeps the result', async () => {
    const w = pingPong();
    await w.time.advance(HOUR);
    expect(w.turns.map((turn) => turn.request.input)).toEqual(Array.from({ length: MAX_IN_A_ROW }, (_, i) => ({ carryOn: i + 1 })));
    expect(w.said).toEqual([{ sessionId: 'chat-1', text: NOT_CARRIED_ON.row }]);
    expect(w.inbox.map((item) => item.carryOn)).toEqual(['held']);
    expect(w.audits.at(-1)).toMatchObject({ action: 'carry-on.wait', status: 'waiting', detail: 'row' });
    // More of the same is not said again, however long it goes on.
    w.comesBack({ id: 'more', chain: MAX_IN_A_ROW });
    await w.time.advance(24 * HOUR);
    expect(w.said).toHaveLength(1);
    expect(w.turns).toHaveLength(MAX_IN_A_ROW);
  });

  it('counts anew after the owner has written, but not past the bound for one hour', async () => {
    const w = pingPong();
    await w.time.advance(10 * MINUTE);
    expect(w.turns).toHaveLength(MAX_IN_A_ROW);
    // The owner writes twice within the hour; each time the bots start all over again.
    for (const [round, total] of [
      ['a', MAX_IN_A_ROW * 2],
      ['b', MAX_PER_HOUR],
    ] as const) {
      w.inbox.splice(0);
      w.talked('chat-1');
      w.comesBack({ id: `again-${round}` });
      await w.time.advance(10 * MINUTE);
      expect(w.turns).toHaveLength(total);
    }
    expect(w.said.map((line) => line.text)).toEqual([NOT_CARRIED_ON.row, NOT_CARRIED_ON.row, NOT_CARRIED_ON.hour]);
  });

  it('takes a job it has no record of for the end of a long chain', async () => {
    const w = world();
    w.talked('chat-1');
    w.comesBack({ id: 'r1', noTask: true, botId: 'assistant' });
    await w.time.advance(gatherMs);
    expect(w.turns).toEqual([]);
  });

  it('starts nothing at a spending limit and says so once; waits when only too much is running at once', async () => {
    const w = world();
    w.talked('chat-1');
    w.on.verdict = refused('perDayCostUsd');
    w.comesBack({ id: 'r1' });
    await w.time.advance(gatherMs);
    w.comesBack({ id: 'r2' });
    await w.time.advance(HOUR);
    expect(w.turns).toEqual([]);
    expect(w.said).toEqual([{ sessionId: 'chat-1', text: NOT_CARRIED_ON.limit }]);

    const v = world();
    v.talked('chat-1');
    v.on.verdict = refused('maxWorkers');
    v.comesBack({ id: 'r1' });
    await v.time.advance(gatherMs);
    expect([v.turns.length, v.said.length]).toEqual([0, 0]);
    v.on.verdict = { allowed: true };
    await v.time.advance(retryMs);
    expect(v.turns).toHaveLength(1);
  });
});

describe('the owner goes first', () => {
  it('waits while the owner is typing', async () => {
    const w = world();
    w.talked('chat-1');
    w.comesBack({ id: 'r1' });
    for (let n = 0; n < 6; n += 1) {
      w.carryOn.typing('chat-1');
      await w.time.advance(3000);
    }
    expect(w.turns).toEqual([]);
    await w.time.advance(typingMs);
    expect(w.turns).toHaveLength(1);
  });

  it('starts nothing when the owner’s message got there first, and looks again when that turn is over', async () => {
    const w = world();
    w.talked('chat-1');
    w.comesBack({ id: 'r1' });
    // The owner's turn holds the conversation, and takes the result along.
    let over: () => void = () => undefined;
    w.tails.set('chat-1', new Promise<void>((resolve) => (over = resolve)));
    w.carryOn.ownerWrote('chat-1');
    await w.time.advance(gatherMs);
    expect(w.turns).toEqual([]);
    w.inbox.splice(0);
    // Another one comes back during its last step.
    w.put({ id: 'r2' });
    w.tails.delete('chat-1');
    over();
    w.carryOn.turnEnded('chat-1');
    await w.time.advance(gatherMs);
    expect(w.turns.map((turn) => turn.read)).toEqual([['r2']]);
  });

  it('stops for a message the owner sends while it runs, and says so for the owner and for the bot', async () => {
    const w = world({
      runTurn: (_request, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ...DONE, exit: 'cancelled_stream', outcome: 'stopped' }), { once: true })),
    });
    w.talked('chat-1');
    w.comesBack({ id: 'r1' });
    await w.time.advance(gatherMs);
    expect(w.turns[0]?.signal.aborted).toBe(false);
    w.carryOn.ownerWrote('chat-1');
    await w.time.advance(0);
    expect(w.turns[0]?.signal.aborted).toBe(true);
    expect(w.said).toEqual([{ sessionId: 'chat-1', text: STEPPED_ASIDE, modelText: expect.stringContaining(STEPPED_ASIDE_NOTE) as string }]);
    expect(w.audits.at(-1)).toMatchObject({ action: 'carry-on.end', status: 'stopped' });
  });

  it('leaves no trace of a turn that the owner’s message overtook before it had begun, and the result waits for that message', async () => {
    const w = world();
    w.talked('chat-1');
    w.comesBack({ id: 'r1' });
    // The message arrives at the very moment the conversation has been taken hold of.
    w.on.marking = () => w.carryOn.ownerWrote('chat-1');
    await w.time.advance(gatherMs);
    expect(w.order).toEqual(['mark:started']);
    expect(w.turns).toEqual([]);
    expect(w.said).toEqual([]);
    expect(w.inbox).toHaveLength(1);
    // Marked, so nothing starts a second one for it either.
    await w.time.advance(HOUR);
    expect(w.turns).toEqual([]);
  });

  it('stays quiet after Stop until the owner writes again', async () => {
    const w = world();
    w.talked('chat-1', 'stopped');
    w.comesBack({ id: 'r1' });
    await w.time.advance(HOUR);
    expect(w.turns).toEqual([]);
    expect(w.said).toEqual([]);
    expect(w.inbox.map((item) => item.carryOn)).toEqual(['held']);
    // The owner writes; what comes back after that is carried on with, together with the one that waited.
    w.talked('chat-1');
    w.comesBack({ id: 'r2' });
    await w.time.advance(gatherMs);
    expect(w.turns.map((turn) => turn.read)).toEqual([['r1', 'r2']]);
  });

  it('stops for a conversation that is being deleted, and is over before the answer', async () => {
    let ended = false;
    const w = world({
      runTurn: (_request, signal) =>
        new Promise((resolve) =>
          signal.addEventListener('abort', () => {
            ended = true;
            resolve({ ...DONE, exit: 'cancelled_stream', outcome: 'stopped' });
          }),
        ),
    });
    w.talked('chat-1');
    w.comesBack({ id: 'r1' });
    await w.time.advance(gatherMs);
    await w.carryOn.deleting('chat-1');
    expect(ended).toBe(true);
    // Nothing is written into it any more.
    expect(w.said).toEqual([]);
    await w.carryOn.deleting('chat-of-nobody');
  });
});

describe('pause, the switch and a restart', () => {
  it('starts nothing while all bots are paused, and handles what waited in one turn when they go on', async () => {
    const w = world();
    w.talked('chat-1');
    w.on.paused = true;
    w.comesBack({ id: 'r1' });
    await w.time.advance(HOUR);
    w.comesBack({ id: 'r2' });
    await w.time.advance(HOUR);
    expect(w.turns).toEqual([]);
    w.on.paused = false;
    w.carryOn.settingsChanged();
    // Settings are often saved several times in a row.
    w.carryOn.settingsChanged();
    await w.time.advance(gatherMs);
    expect(w.turns.map((turn) => turn.read)).toEqual([['r1', 'r2']]);
    w.carryOn.settingsChanged();
    await w.time.advance(HOUR);
    expect(w.turns).toHaveLength(1);
  });

  it('starts nothing for what came back while the switch was off, also after it is switched on', async () => {
    const w = world();
    w.talked('chat-1');
    w.on.switched = false;
    // The fleet service does not mark it at all.
    w.comesBack({ id: 'r1', mark: 'none' });
    await w.time.advance(HOUR);
    w.on.switched = true;
    w.carryOn.settingsChanged();
    await w.time.advance(HOUR);
    expect(w.turns).toEqual([]);
    expect(w.said).toEqual([]);
  });

  it('switched off while a result was due: it waits for the owner', async () => {
    const w = world();
    w.talked('chat-1');
    w.comesBack({ id: 'r1' });
    w.on.switched = false;
    await w.time.advance(gatherMs);
    expect(w.turns).toEqual([]);
    expect(w.inbox[0]?.carryOn).toBe('held');
  });

  it('after a restart reads what was due once, and leaves what had been started or held to the owner', async () => {
    const w = world();
    w.talked('chat-1');
    w.talked('chat-2');
    w.talked('chat-3');
    w.put({ id: 'due' });
    w.put({ id: 'started', session: 'chat-2', mark: 'started' });
    w.put({ id: 'held', session: 'chat-3', mark: 'held' });
    w.carryOn.appStarted();
    await w.time.advance(startMs - 1);
    expect(w.turns).toEqual([]);
    await w.time.advance(HOUR);
    expect(w.turns.map((turn) => turn.read)).toEqual([['due']]);
  });

  it('starts nothing once the app is closing', async () => {
    const w = world();
    w.talked('chat-1');
    w.comesBack({ id: 'r1' });
    w.carryOn.stop();
    await w.time.advance(HOUR);
    w.comesBack({ id: 'r2' });
    await w.time.advance(HOUR);
    expect(w.turns).toEqual([]);
    // Still due: the next start finds them.
    expect(w.inbox.map((item) => item.carryOn)).toEqual(['due', 'due']);
    expect(w.time.pending()).toBe(0);
  });

  it('says so once when the turn could not be run, and the result is still there', async () => {
    const w = world({
      runTurn: () => {
        // The turn ended before the loop had handed anything over.
        w.put({ id: 'r1', mark: 'started' });
        return Promise.resolve({ ...DONE, exit: 'llm_error', outcome: 'error' });
      },
    });
    w.talked('chat-1');
    w.comesBack({ id: 'r1' });
    await w.time.advance(HOUR);
    expect(w.turns).toHaveLength(1);
    expect(w.said).toEqual([{ sessionId: 'chat-1', text: NOT_CARRIED_ON.failed }]);
    expect(w.audits.at(-1)).toMatchObject({ action: 'carry-on.end', status: 'failed' });
  });
});

describe('what the owner reads about it', () => {
  it('the activity log says it in words, from the app’s own fixed words only', () => {
    const row = (action: string, status: string, detail?: string): string => describeEntry({ kind: 'fleet', action, status, ...(detail !== undefined ? { detail } : {}) }, 'Assistant');
    expect(row('carry-on.start', 'started', '2 results; 1 in a row')).toBe('Assistant carried on by itself in a conversation, because a background job had come back.');
    expect(row('carry-on.end', 'done')).toBe('Assistant finished what it carried on with by itself.');
    expect(row('carry-on.end', 'stopped')).toContain('was stopped');
    expect(row('carry-on.end', 'failed')).toContain('did not finish');
    for (const why of ['row', 'hour', 'limit', 'model']) expect(row('carry-on.wait', 'waiting', why)).toMatch(/^Assistant did not carry on by itself, because .+\. The result waits for you in its conversation\.$/);
    expect(row('carry-on.wait', 'waiting', 'anything <b>else</b>')).not.toContain('else');
  });

  it('every line tells the owner that nothing is lost and what to do', () => {
    for (const line of Object.values(NOT_CARRIED_ON)) {
      expect(line).toContain('What came back is waiting');
      expect(line).toContain('write to the bot');
    }
  });
});
