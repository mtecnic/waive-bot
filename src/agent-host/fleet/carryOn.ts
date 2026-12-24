import { randomUUID } from 'node:crypto';
import type { BudgetVerdict } from '../../shared/budgets';
import type { FleetInboxItem, FleetTask } from '../../shared/fleet';
import type { ModelRef } from '../../shared/settings';
import type { AgentTurnRequest, FleetService, Log, TurnResult, TurnStateHandle } from '../contracts';
import { NOTE_PREFIX, STEPPED_ASIDE_NOTE } from '../loop/notes';
import { APP_CLOSING_REASON, OWNER_WROTE_REASON, stoppedByOwnersMessage } from '../runs/runRegistry';
import type { TurnState } from '../runs/turnState';

/**
 * Carrying on by itself: when a background job a bot handed out comes back
 * and nobody is talking to that bot, the bot gets a turn of its own to read
 * the result and go on with what the owner had asked for.
 *
 * This file decides whether, when and how often. The turn itself is an
 * ordinary unattended turn of the loop: same bot, same tools (without the
 * ones that need somebody at the screen), same level, same limits, and
 * whatever needs a yes is put on the Approvals page and not done.
 *
 * **What came back decides nothing here.** A result is text another bot
 * wrote. Nothing in this file reads it: which bot, which conversation, when
 * and how often follow from what the app itself wrote down when the job was
 * handed out and when it ended.
 *
 * **It cannot run away.** Two bots could hand work back and forth for ever,
 * each result starting the next turn, or one could hand out many jobs at once
 * whose results come back one by one. Two bounds end that, whatever the bots
 * do, on top of every spending limit (`MAX_IN_A_ROW`, `MAX_PER_HOUR`). The
 * first counts turns, not steps of a chain, is kept with the conversation, and
 * is set back by the owner's own message and by nothing else.
 *
 * **The owner goes first.** Nothing is started while a turn runs in the
 * conversation or the owner is typing there, and a turn that is running
 * stops for the owner's message. After Stop it stays quiet until the owner
 * writes again.
 *
 * **Once.** A result is marked on disk before the turn that reads it is
 * started. If the app ends in between, the result waits for the owner, as it
 * did before any of this existed; it never starts a second turn.
 */

/**
 * How many turns the app starts by itself in one conversation until the owner writes there, however they came
 * about: step after step of one piece of work, or the results of several jobs that came back one by one. Real
 * work seldom needs more than two or three (collect, draft, check, with results that come back close together
 * read in one turn); after five without a word from the owner it is a loop, or something they should look at.
 */
export const MAX_IN_A_ROW = 5;

/**
 * How many turns the app starts by itself in one conversation within an hour, also when the owner writes in
 * between. Each message of the owner's gives the bound above anew; a few of them in a row must not add up to
 * a bot that hardly stops.
 */
export const MAX_PER_HOUR = 10;
const HOUR_MS = 3_600_000;

/** A result older than this starts nothing: what the owner asked for a week ago may no longer be wanted. It still waits in the conversation. */
const MAX_AGE_MS = 7 * 24 * HOUR_MS;

export interface CarryOnWaits {
  /** From the last result that came back until the turn starts, so that jobs finishing together are read together. Also the moment in which the owner's own message goes first. */
  gatherMs: number;
  /** The longest the first of them is kept waiting for more. */
  gatherMaxMs: number;
  /** After the app has started, before results from the last time are looked at: model servers and add-ons started with it need a moment. */
  startMs: number;
  /** For how long after a key in the message box the owner counts as typing. */
  typingMs: number;
  /** When too much is running at once: how long until it is tried again. */
  retryMs: number;
}
export const CARRY_ON_WAITS: CarryOnWaits = { gatherMs: 4_000, gatherMaxMs: 30_000, startMs: 20_000, typingMs: 10_000, retryMs: 30_000 };

/** What the conversation is told, once, when the app starts no further turn by itself. Fixed words. */
export const NOT_CARRIED_ON = {
  row: `The bot has carried on by itself ${String(MAX_IN_A_ROW)} times in a row without a word from you, so it stops here. What came back is waiting: write to the bot and it reads it then.`,
  hour: `The bot has carried on by itself ${String(MAX_PER_HOUR)} times here in the last hour, so it stops for now. What came back is waiting: write to the bot and it reads it then.`,
  limit: 'A spending or usage limit has been reached, so the bot did not carry on by itself. What came back is waiting: write to the bot when there is room again, and it reads it then.',
  model: 'The model used in this conversation is not available right now, so the bot did not carry on by itself. What came back is waiting: write to the bot and it reads it then.',
  failed: 'The bot could not carry on by itself just now. What came back is waiting: write to the bot and it reads it then.',
} as const;
export type NotCarriedOn = keyof typeof NOT_CARRIED_ON;

/** Said when the owner writes while such a turn is running. */
export const STEPPED_ASIDE = 'You wrote, so the bot stopped carrying on by itself and answers you first.';

/** What a decision is made from. Everything in it is the app's own record; the text of a result is not in it. */
export interface CarryOnFacts {
  switchedOn: boolean;
  paused: boolean;
  /** A turn is running or waiting in this conversation. */
  busy: boolean;
  /** The conversation still has something in it and its bot still exists. */
  there: boolean;
  /** Milliseconds since the owner last pressed a key in this conversation's message box; Infinity for not at all. */
  sinceTypingMs: number;
  now: number;
  state: Pick<TurnState, 'last' | 'checkpoint' | 'carryOn'>;
  /** Results marked `due` here. */
  due: readonly Pick<FleetInboxItem, 'createdAt'>[];
  /** Asked last, and only when everything else says yes. */
  budget(): BudgetVerdict;
  modelReady(): boolean;
}

export type CarryOnDecision =
  /** Start the turn; `inARow` counts it. */
  | { do: 'start'; inARow: number }
  /** Nothing now. Whoever ends what is in the way asks again. */
  | { do: 'nothing' }
  /** Ask again after this long. */
  | { do: 'later'; ms: number }
  /** The results wait for the owner's next message. With `say`, the conversation is told why. */
  | { do: 'hold'; say?: NotCarriedOn };

/**
 * Whether the app starts a turn by itself now. A pure function, so that every rule can be read, and tested, in
 * one place. The order matters: what the owner decided comes first, then who is there, then the bounds, then
 * the limits.
 */
export function decideCarryOn(facts: CarryOnFacts, waits: Pick<CarryOnWaits, 'typingMs' | 'retryMs'> = CARRY_ON_WAITS): CarryOnDecision {
  const { state, now } = facts;
  if (facts.due.length === 0) return { do: 'nothing' };
  if (!facts.switchedOn) return { do: 'hold' };
  // On resume they are looked at again, once.
  if (facts.paused) return { do: 'nothing' };
  // The turn that is running reads them at its next step; if it was on its last one, they are looked at when it is over.
  if (facts.busy) return { do: 'nothing' };
  if (!facts.there || state.carryOn === undefined) return { do: 'hold' };
  // Only after a turn that came to its own end. The owner's Stop, a limit, an error, a plan that waits for a yes
  // and a turn the closing app cut short all leave the next word to the owner.
  if (state.last?.outcome !== 'done' || state.checkpoint !== undefined) return { do: 'hold' };
  const fresh = facts.due.some((item) => {
    const age = now - Date.parse(item.createdAt);
    return Number.isFinite(age) && age <= MAX_AGE_MS;
  });
  if (!fresh) return { do: 'hold' };
  if (facts.sinceTypingMs < waits.typingMs) return { do: 'later', ms: Math.max(1, waits.typingMs - facts.sinceTypingMs) };

  // Counted, not worked out from when things happened: no clock that is set back and no job that is run again
  // starts the count anew.
  if (state.carryOn.inARow >= MAX_IN_A_ROW) return { do: 'hold', say: 'row' };
  if (startsWithinHour(state.carryOn.starts, now).length >= MAX_PER_HOUR) return { do: 'hold', say: 'hour' };

  const verdict = facts.budget();
  if (!verdict.allowed) return verdict.limit === 'maxWorkers' ? { do: 'later', ms: waits.retryMs } : { do: 'hold', say: 'limit' };
  if (!facts.modelReady()) return { do: 'hold', say: 'model' };
  return { do: 'start', inARow: state.carryOn.inARow + 1 };
}

function startsWithinHour(starts: readonly string[], now: number): string[] {
  // A start in the future (the clock was set back) counts: the bound may hold too long, never too short.
  return starts.filter((at) => now - Date.parse(at) < HOUR_MS);
}

export interface CarryOnTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface CarryOnDeps {
  switchedOn(): boolean;
  paused(): boolean;
  fleet: Pick<FleetService, 'inbox' | 'tasks' | 'markCarryOn'>;
  /** True while a turn runs, or waits its turn, in this conversation. */
  busy(sessionId: string): boolean;
  /** The conversation's saved state, or null when the conversation is not there any more. */
  open(sessionId: string): Promise<TurnStateHandle | null>;
  /** Whether this bot still exists and may work with tools. */
  hasBot(botId: string): boolean;
  /** Whether this very model can be used right now: the service it runs on is still set up, and answers. Never rejects. */
  modelAnswers(model: ModelRef): Promise<boolean>;
  /** Resolves when every change made to a conversation's state so far has been written to disk. */
  saved(): Promise<void>;
  /** Resolves when what was used today has been read from disk; a check made before would see nothing used. */
  meterReady(): Promise<void>;
  /** The owner's limits, for one more turn of this bot on this task. */
  budget(input: { botId: string; taskId: string | undefined }): BudgetVerdict;
  /** One piece of background work at a time, and never ahead of a person waiting for a chat reply. Resolves with the release. */
  takeTurn(signal: AbortSignal): Promise<() => void>;
  /**
   * Holds the conversation from this very moment until `work` has settled: a message the owner sends meanwhile
   * waits for it. Must take hold before it returns.
   */
  hold(sessionId: string, work: () => Promise<void>): Promise<void>;
  runTurn(request: AgentTurnRequest, signal: AbortSignal): Promise<TurnResult>;
  /** What the app adds to the bot's rules for this conversation (a side chat's). */
  surfaceRules(sessionId: string): Promise<string | undefined>;
  /** Writes one line of the app's into the conversation; the model reads `modelText`, when there is one, at its next turn. */
  say(sessionId: string, text: string, modelText?: string): Promise<void>;
  audit(entry: { botId?: string; action: string; status: string; resource?: string; detail?: string }): void;
  /** The list of conversations, or this one, changed. */
  onChanged(): void;
  waits?: Partial<CarryOnWaits>;
  timers: CarryOnTimers;
  now(): Date;
  log: Log;
}

export interface CarryOn {
  /** A result that is `due` for this conversation is on disk. */
  arrived(sessionId: string): void;
  /** A turn in this conversation is over. */
  turnEnded(sessionId: string): void;
  /** The owner is typing in this conversation. */
  typing(sessionId: string): void;
  /** The owner has sent a message in this conversation. A turn the app started there stops for it. */
  ownerWrote(sessionId: string): void;
  /** The owner deletes the conversation: a turn the app started there stops. Resolves when nothing of the app's own is being written there any more. */
  deleting(sessionId: string): Promise<void>;
  /** The switch, the pause or anything else in the settings changed: what waits is looked at again. */
  settingsChanged(): void;
  /** Once, when the app has started: results that arrived just before it was closed. */
  appStarted(): void;
  /** The app is closing: nothing is started from here on, and a turn that is running stops. */
  stop(): void;
}

/**
 * Notes, in the conversation's state, that the owner wrote, and with which model. It is what the turns the app
 * starts by itself are counted from and run on. Called for every message the owner sends in a
 * conversation of their own, and for "Continue".
 */
export function noteOwnerWrote(state: TurnState, input: { model: string }): void {
  state.carryOn = {
    model: input.model,
    // The only place where this is set back.
    inARow: 0,
    // The hour goes on counting: a "go on" from the owner does not make ten more turns an hour reasonable.
    starts: state.carryOn?.starts ?? [],
  };
}

export function createCarryOn(deps: CarryOnDeps): CarryOn {
  const waits: CarryOnWaits = { ...CARRY_ON_WAITS, ...deps.waits };
  const closing = new AbortController();
  /** Conversations whose results are being gathered, with when the first of them came. */
  const gathering = new Map<string, { since: number; timer: unknown }>();
  /** Conversations being looked at right now, and whether something happened there meanwhile. */
  const looking = new Map<string, { again: boolean }>();
  /** The turns the app started by itself that are running, by conversation. */
  const running = new Map<string, { controller: AbortController; over: Promise<void> }>();
  const typedAt = new Map<string, number>();
  /** Lines being written that say why nothing was started, by conversation. */
  const telling = new Map<string, Promise<void>>();
  /** Conversations the owner has deleted. A look that was under way when that happened finds nothing there. */
  const deleted = new Set<string>();

  const nowMs = (): number => deps.now().getTime();
  const waitingFor = (sessionId: string): FleetInboxItem[] => deps.fleet.inbox().filter((item) => item.toSessionId === sessionId);
  const dueFor = (sessionId: string): FleetInboxItem[] => waitingFor(sessionId).filter((item) => item.carryOn === 'due');
  const audit = (entry: Parameters<CarryOnDeps['audit']>[0]): void => {
    try {
      deps.audit(entry);
    } catch (err) {
      deps.log('a turn started by the app could not be written to the activity log', err);
    }
  };

  const lookIn = (sessionId: string, ms: number): void => {
    if (closing.signal.aborted) return;
    const before = gathering.get(sessionId);
    if (before !== undefined) deps.timers.clearTimeout(before.timer);
    const since = before?.since ?? nowMs();
    const timer = deps.timers.setTimeout(() => {
      gathering.delete(sessionId);
      look(sessionId);
    }, ms);
    gathering.set(sessionId, { since, timer });
  };
  /** Waits a little for more, but never longer than the bound since the first. */
  const gather = (sessionId: string): void => {
    if (dueFor(sessionId).length === 0) return;
    const since = gathering.get(sessionId)?.since ?? nowMs();
    lookIn(sessionId, Math.max(0, Math.min(waits.gatherMs, since + waits.gatherMaxMs - nowMs())));
  };

  const look = (sessionId: string): void => {
    const already = looking.get(sessionId);
    if (already !== undefined) {
      already.again = true;
      return;
    }
    const entry = { again: false };
    looking.set(sessionId, entry);
    void consider(sessionId)
      .catch((err: unknown) => deps.log('a result that came back could not be carried on with', err))
      .finally(() => {
        looking.delete(sessionId);
        if (entry.again) gather(sessionId);
      });
  };

  const consider = async (sessionId: string): Promise<void> => {
    if (closing.signal.aborted || dueFor(sessionId).length === 0) return;
    await deps.meterReady();
    let state = await deps.open(sessionId);
    let decision = decideNow(sessionId, state, () => true);
    if (decision.do === 'start') {
      const model = state?.get().carryOn?.model ?? '';
      const answers = await deps.modelAnswers(model);
      // Its turn among the background work may be a while in coming, and much can have happened by then.
      let release = (): void => undefined;
      try {
        if (answers) release = await deps.takeTurn(closing.signal);
      } catch {
        // The app is closing. The results are still due, and are looked at when it starts again.
        return;
      }
      try {
        state = await deps.open(sessionId);
        // Nothing is awaited between this look and taking hold of the conversation: a message the owner sends
        // from here on finds a turn it can stop, and one sent before was seen.
        decision = closing.signal.aborted ? { do: 'nothing' } : decideNow(sessionId, state, (wanted) => answers || wanted !== model);
        if (decision.do === 'start' && state !== null) return await start(sessionId, state, decision.inARow);
      } finally {
        release();
      }
    }
    if (decision.do === 'later') lookIn(sessionId, decision.ms);
    else if (decision.do === 'hold') await putOff(sessionId, state, decision.say);
  };

  const decideNow = (sessionId: string, handle: TurnStateHandle | null, modelReady: (model: ModelRef) => boolean): CarryOnDecision => {
    const state = handle?.get();
    const tasks = deps.fleet.tasks();
    const taskOf = (id: string): FleetTask | undefined => tasks.find((task) => task.id === id);
    const botId = state?.botId;
    const typed = typedAt.get(sessionId);
    const mine = dueFor(sessionId);
    return decideCarryOn(
      {
        switchedOn: deps.switchedOn(),
        paused: deps.paused(),
        busy: deps.busy(sessionId),
        // The conversation belongs to the bot that handed the job out, and to nobody else by now. A job the app no
        // longer knows is nobody's.
        there: !deleted.has(sessionId) && botId !== undefined && deps.hasBot(botId) && mine.every((item) => (taskOf(item.taskId)?.origin?.botId ?? '') === botId),
        sinceTypingMs: typed === undefined ? Number.POSITIVE_INFINITY : Math.max(0, nowMs() - typed),
        now: nowMs(),
        state: state ?? {},
        due: mine,
        budget: () => deps.budget({ botId: botId ?? '', taskId: state?.taskId }),
        modelReady: () => modelReady(state?.carryOn?.model ?? ''),
      },
      waits,
    );
  };

  /** The results wait for the owner. Said once, until the owner writes or a turn is started again. */
  const putOff = (sessionId: string, handle: TurnStateHandle | null, why: NotCarriedOn | undefined): Promise<void> => {
    const ids = dueFor(sessionId).map((item) => item.id);
    if (why === undefined || handle === null || handle.get().carryOn?.said === true) return deps.fleet.markCarryOn(ids, 'held').then(() => undefined);
    const told = deps.hold(sessionId, async () => {
      if (deleted.has(sessionId)) return;
      handle.update((state) => {
        if (state.carryOn !== undefined) state.carryOn.said = true;
      });
      const botId = handle.get().botId;
      // The line first: the page reads the conversation again when it hears that a result is held.
      await deps.say(sessionId, NOT_CARRIED_ON[why]);
      await deps.fleet.markCarryOn(ids, 'held');
      audit({ ...(botId !== undefined ? { botId } : {}), action: 'carry-on.wait', status: 'waiting', resource: sessionId, detail: why });
      deps.onChanged();
    });
    telling.set(sessionId, told);
    return told.finally(() => {
      if (telling.get(sessionId) === told) telling.delete(sessionId);
    });
  };

  const start = (sessionId: string, handle: TurnStateHandle, inARow: number): Promise<void> => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, closing.signal]);
    const entry = { controller, over: Promise.resolve() };
    // Before the conversation is taken hold of: from that moment on a message of the owner's has to find it here.
    running.set(sessionId, entry);
    entry.over = deps
      .hold(sessionId, async () => {
        const state = handle.get();
        const { botId, carryOn } = state;
        if (botId === undefined || carryOn === undefined) return;
        const { model } = carryOn;
        const items = dueFor(sessionId);
        const ids = items.map((item) => item.id);
        // Counted, and on disk, before it is started, like the mark below: what goes wrong from here on, the app
        // being cut off included, has had its turn.
        handle.update((next) => {
          if (next.carryOn === undefined) return;
          next.carryOn.inARow = inARow;
          next.carryOn.starts = [...startsWithinHour(next.carryOn.starts, nowMs()), deps.now().toISOString()];
          delete next.carryOn.said;
        });
        await deps.saved();
        if (!(await deps.fleet.markCarryOn(ids, 'started'))) {
          // Not on disk: a restart would find the results still due and start a second turn. Better none at all.
          deps.log('the results could not be marked as read, so no turn was started for them');
          await deps.fleet.markCarryOn(ids, 'held');
          return;
        }
        const surfaceRules = await deps.surfaceRules(sessionId);
        // The owner wrote, or the app is closing: the results wait, and the owner's own turn takes them along.
        if (signal.aborted) return;
        audit({ botId, action: 'carry-on.start', status: 'started', resource: sessionId, detail: `${String(items.length)} ${items.length === 1 ? 'result' : 'results'}; ${String(inARow)} in a row` });
        deps.onChanged();
        const result = await deps.runTurn(
          {
            turnId: `carry-${randomUUID()}`,
            sessionId,
            runKind: 'chat',
            botId,
            // The model the owner was talking to here, picked by hand or not. Never another, a fallback the owner
            // set up included: a conversation kept on this computer must not move to an online service while
            // nobody is looking.
            model,
            pinModel: true,
            input: { carryOn: inARow },
            // Nobody is there: whatever needs a yes goes to the Approvals page and is not done.
            unattended: true,
            // What this turn starts from is another bot's words (learned trust).
            outsideInput: true,
            ...(surfaceRules !== undefined ? { surfaceRules } : {}),
          },
          signal,
        );
        if (stoppedByOwnersMessage(controller.signal)) {
          // Only when the turn left anything behind; one that was stopped before it began has nothing to explain.
          if (waitingFor(sessionId).every((item) => !ids.includes(item.id))) await deps.say(sessionId, STEPPED_ASIDE, `${NOTE_PREFIX} ${STEPPED_ASIDE_NOTE}`);
        } else if (!signal.aborted && result.outcome !== 'stopped' && waitingFor(sessionId).some((item) => ids.includes(item.id))) {
          // Not for a turn the owner stopped before it had read anything: that is what they wanted, and it is
          // quiet from there on.
          await deps.say(sessionId, NOT_CARRIED_ON.failed);
        }
        audit({ botId, action: 'carry-on.end', status: result.outcome === 'done' ? 'done' : result.outcome === 'stopped' ? 'stopped' : 'failed', resource: sessionId });
        deps.onChanged();
      })
      .finally(() => {
        if (running.get(sessionId) === entry) running.delete(sessionId);
        // What came back during the turn's last step was not read by it.
        gather(sessionId);
      });
    return entry.over;
  };

  /** Every conversation with a result that is due, except those that are to be looked at soon anyway. */
  const all = (): string[] =>
    [...new Set(deps.fleet.inbox().flatMap((item) => (item.carryOn === 'due' && item.toSessionId !== '' ? [item.toSessionId] : [])))].filter((sessionId) => !gathering.has(sessionId));

  return {
    arrived: gather,
    turnEnded: gather,
    typing(sessionId) {
      typedAt.set(sessionId, nowMs());
      // Bounded: what matters is the last few seconds, in the one conversation that is open.
      if (typedAt.size > 50) {
        const oldest = typedAt.keys().next();
        if (oldest.done !== true) typedAt.delete(oldest.value);
      }
    },
    ownerWrote(sessionId) {
      // The message is what the owner was typing.
      typedAt.delete(sessionId);
      // There after all: it could not be deleted.
      deleted.delete(sessionId);
      running.get(sessionId)?.controller.abort(new Error(OWNER_WROTE_REASON));
    },
    async deleting(sessionId) {
      deleted.add(sessionId);
      const entry = running.get(sessionId);
      entry?.controller.abort(new Error('The conversation was deleted.'));
      await entry?.over;
      await telling.get(sessionId);
      // What was noted there last is written by now, and nothing puts the file back once it is gone.
      await deps.saved();
    },
    settingsChanged() {
      for (const sessionId of all()) gather(sessionId);
    },
    appStarted() {
      for (const sessionId of all()) lookIn(sessionId, waits.startMs);
    },
    stop() {
      closing.abort(new Error(APP_CLOSING_REASON));
      for (const { timer } of gathering.values()) deps.timers.clearTimeout(timer);
      gathering.clear();
    },
  };
}
