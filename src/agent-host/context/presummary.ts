import type { MeterSnapshot } from '../../shared/budgets';
import type { Ledger, Log, StoredMessage } from '../contracts';
import type { LoopProfile } from '../profile';
import { trimOldest } from './budget';
import type { ContextBudget, ContextMeasure } from './budget';
import { conversationChars, latestUserRequest, summariseMessages } from './compaction';
import type { CompactionDeps, PreparedSummary } from './compaction';

/**
 * Preparing a summary ahead of time (ledger row P-262). While a turn works,
 * the summary a later turn will need is written in the background by the
 * quick-job model, so the pause when it is needed is short. It starts only
 * on real growth (above half the window, after a dozen new messages),
 * remembers a failure instead of trying again at every step, costs tokens
 * and therefore stays off near a spending limit, and is off unless the
 * owner switched it on (`settings.agent.presummary`).
 *
 * The lesson this carries from the earlier project: the guard there was
 * "has this exact set of messages been summarised already", which is never
 * true because every step appends a message, so a whole-conversation summary
 * was started at every step of every turn and most were thrown away; and a
 * summary that failed was asked for again, identically, every few seconds
 * (273 times in 52 minutes against a real server). Both success and failure
 * therefore block the next attempt until a dozen messages have been added.
 */
export interface PresummaryInput {
  sessionId: string;
  turnId: string;
  /** The conversation as the model sees it now. */
  history: StoredMessage[];
  measure: ContextMeasure;
  budget: ContextBudget;
  ledger: Ledger;
  /** One metered model call with no tools, through the turn's own path. */
  complete: CompactionDeps['complete'];
  profile: LoopProfile['compaction'];
  /** What the task and the day have spent, with the limits in force: nothing is prepared when a limit is near. */
  spend: MeterSnapshot;
  /** The turn's own stop. Work for a session also ends with `drop`. */
  signal: AbortSignal;
}

export interface PresummaryDeps {
  /** The owner's switch, read each time. */
  enabled(): boolean;
  now(): Date;
  log: Log;
}

export interface Presummariser {
  /** Called at each step boundary. Returns at once; may start work in the background. Never throws. */
  consider(input: PresummaryInput): void;
  /** Removes and returns a finished summary that still matches the start of `history`; undefined when there is none. */
  take(sessionId: string, history: StoredMessage[]): PreparedSummary | undefined;
  /** Stops and forgets what was being prepared for a conversation. */
  drop(sessionId: string): void;
}

/** Below this share of the window a summary is not close, and one made now would be out of date before it is used. */
export const PRESUMMARY_PRESSURE = 0.5;
/** Messages that must have been added since the last attempt, whether it worked or failed. */
export const PRESUMMARY_GROWTH = 12;
/** Below this many older messages there is nothing worth summarising. */
export const PRESUMMARY_MIN_MESSAGES = 12;
/** A limit counts as near from this share of it: preparing costs tokens the task may still need. */
export const PRESUMMARY_NEAR_LIMIT = 0.8;
/** Conversations remembered at once. The oldest is forgotten first; forgetting only means one may be prepared again. */
const MAX_SESSIONS = 200;

interface SessionState {
  running?: AbortController;
  ready?: PreparedSummary;
  /** Ids of the messages the last finished summary covers. */
  covered: Set<string>;
  /** Ids of the messages the last failed attempt would have covered. */
  failed: Set<string>;
}

/** Whether what the task, the bot's day or the money spent has reached is close to a limit in force. */
export function nearSpendingLimit(spend: MeterSnapshot): boolean {
  const near = (used: number | undefined, limit: number): boolean => used !== undefined && limit > 0 && used >= limit * PRESUMMARY_NEAR_LIMIT;
  const tokens = (totals: MeterSnapshot['task']): number => totals.input + totals.output;
  return (
    near(tokens(spend.task), spend.limits.perTaskTokens) ||
    near(tokens(spend.day), spend.limits.perDayTokens) ||
    near(spend.task.costUsd, spend.limits.perTaskCostUsd) ||
    near(spend.day.costUsd, spend.limits.perDayCostUsd)
  );
}

/** The ready summary, when what it covers is still exactly the start of this history. */
function stillMatches(ready: PreparedSummary | undefined, history: StoredMessage[]): ready is PreparedSummary {
  if (ready === undefined) return false;
  return history[ready.replacedCount - 1]?.id === ready.hidesThroughId && conversationChars(history.slice(0, ready.replacedCount)) === ready.replacedChars;
}

export function createPresummariser(deps: PresummaryDeps): Presummariser {
  const sessions = new Map<string, SessionState>();

  const stateFor = (sessionId: string): SessionState => {
    let state = sessions.get(sessionId);
    if (state === undefined) {
      if (sessions.size >= MAX_SESSIONS) {
        const oldest = sessions.keys().next();
        if (oldest.done !== true) forget(oldest.value);
      }
      state = { covered: new Set(), failed: new Set() };
      sessions.set(sessionId, state);
    }
    return state;
  };

  function forget(sessionId: string): void {
    sessions.get(sessionId)?.running?.abort();
    sessions.delete(sessionId);
  }

  async function prepare(sessionId: string, state: SessionState, controller: AbortController, input: PresummaryInput, older: StoredMessage[], ids: Set<string>): Promise<void> {
    // What was prepared before is built on, when it is still the start of this conversation: only the new
    // messages are read again.
    const start = stillMatches(state.ready, older) ? state.ready : undefined;
    const replacedChars = conversationChars(older);
    const outcome = await summariseMessages(
      { complete: input.complete, profile: input.profile, log: deps.log },
      {
        messages: start === undefined ? older : older.slice(start.replacedCount),
        ...(start !== undefined ? { start: { summary: start.summary, coveredCount: start.replacedCount } } : {}),
        replacedChars,
        latestUser: latestUserRequest(input.history),
        window: input.budget.window,
      },
      controller.signal,
    );
    // Dropped or replaced while the model worked: the result belongs to nobody.
    if (sessions.get(sessionId) !== state || state.running !== controller) return;
    delete state.running;
    const through = older[older.length - 1];
    if (outcome.kind === 'ok' && through !== undefined) {
      state.ready = { summary: outcome.summary, hidesThroughId: through.id, replacedCount: older.length, replacedChars };
      state.covered = ids;
      return;
    }
    // A stop is not a failure of the summary: the same work may be worth doing in the next turn.
    if (controller.signal.aborted) return;
    state.failed = ids;
    deps.log(`a summary could not be prepared ahead of time (${outcome.kind === 'rejected' ? outcome.why : outcome.kind}); not trying again until the conversation has grown`, outcome.kind === 'failed' ? outcome.error : undefined);
  }

  return {
    consider(input) {
      try {
        if (!deps.enabled()) return;
        const existing = sessions.get(input.sessionId);
        // One at a time per conversation, whatever else is true.
        if (existing?.running !== undefined) return;
        if (input.signal.aborted) return;
        if (input.budget.pressure(input.measure) < PRESUMMARY_PRESSURE) return;
        if (nearSpendingLimit(input.spend)) return;

        // The same cut a summary made later will use, so what is prepared now is the start of what is replaced then.
        const cut = trimOldest(input.history, input.profile.keepRecent).dropped;
        const older = input.history.slice(0, cut);
        if (older.length < PRESUMMARY_MIN_MESSAGES) return;
        const ids = new Set(older.map((message) => message.id));
        const known = new Set([...(existing?.covered ?? []), ...(existing?.failed ?? [])]);
        if (known.size > 0) {
          let fresh = 0;
          for (const id of ids) if (!known.has(id)) fresh += 1;
          if (fresh < PRESUMMARY_GROWTH) return;
        }

        const state = stateFor(input.sessionId);
        const controller = new AbortController();
        state.running = controller;
        const stop = (): void => controller.abort();
        input.signal.addEventListener('abort', stop, { once: true });
        void prepare(input.sessionId, state, controller, input, older, ids)
          .catch((err: unknown) => {
            if (state.running === controller) delete state.running;
            state.failed = ids;
            deps.log('preparing a summary ahead of time failed', err);
          })
          .finally(() => input.signal.removeEventListener('abort', stop));
      } catch (err) {
        deps.log('a summary could not be prepared ahead of time', err);
      }
    },

    take(sessionId, history) {
      const state = sessions.get(sessionId);
      if (state?.ready === undefined) return undefined;
      const ready = state.ready;
      // Taken or not, it is gone: one that no longer matches never will again.
      delete state.ready;
      return stillMatches(ready, history) ? ready : undefined;
    },

    drop(sessionId) {
      forget(sessionId);
    },
  };
}
