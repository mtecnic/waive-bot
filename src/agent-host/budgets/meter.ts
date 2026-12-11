import { BACKGROUND_TEXTS } from '../../shared/background';
import { BudgetLimits, DEFAULT_LIMITS, emptyTotals } from '../../shared/budgets';
import type { BudgetLimitsPatch, BudgetVerdict, MeterSnapshot, ModelPrice, UsageEvent, UsageSummary, UsageTotals } from '../../shared/budgets';
import type { BudgetMeter, BudgetScope } from '../contracts';
import { costOf } from './cost';
import { dayOfEvent, localDay } from './usageStore';
import type { UsageStore } from './usageStore';

export interface BudgetMeterOptions {
  /** Read on every check, so a changed limit applies to the next model call. */
  limits(): BudgetLimits;
  /** A bot's own limits, laid over the app-wide ones. */
  botLimits?(botId: string): BudgetLimitsPatch | undefined;
  prices(): Record<string, ModelPrice>;
  providerIsLocal(providerId: string): boolean;
  store: UsageStore;
  now(): Date;
  /** Called after each recorded call with the scope that changed, for the live meters. */
  onUpdate?(scope: { taskId: string; botId: string }): void;
  /**
   * Called once when the usage files could not be read at start-up. The totals for today then start from zero,
   * which under-counts against the day ceilings; the owner of the meter has to say so, it must not pass in silence.
   */
  onLoadError?(error: unknown): void;
  /**
   * The owner's "Pause all bots". Read on every check, before any limit: while it is true no model call is let
   * through, and the refusal says who paused and how to carry on.
   */
  paused?(): boolean;
}

/** The `limit` of a refusal that is the owner's pause, not a limit that was reached. */
export const PAUSED_LIMIT = 'paused';

/** What the meter adds to the shared contract: the context figure has its writer here, and tests can wait for the reload. */
export interface BudgetMeterHandle extends BudgetMeter {
  /**
   * Records how full the context window is for a task, from its latest
   * request. Kept apart from the usage totals on purpose: it is replaced,
   * never summed, and never enters a cost.
   */
  setContext(taskId: string, context: NonNullable<MeterSnapshot['context']> | undefined): void;
  /** Resolves once the totals of earlier days and tasks have been rebuilt from the usage files. */
  ready(): Promise<void>;
}

/** How far back totals are rebuilt at start: the days the usage summary shows. */
const HISTORY_DAYS = 30;
const RECENT_TASKS = 20;
/** Tasks kept in memory. A task is only ever dropped once it is older than the history window. */
const MAX_TASKS = 5000;

interface TaskTotals {
  taskId: string;
  sessionId: string;
  botId: string;
  totals: UsageTotals;
  lastAt: string;
}

function add(totals: UsageTotals, e: Pick<UsageEvent, 'input' | 'cachedInput' | 'output' | 'reasoning' | 'costUsd'>): void {
  totals.input += e.input;
  totals.output += e.output;
  totals.calls += 1;
  // A figure the server did not report stays absent: it is shown as "not reported", never as zero.
  if (e.cachedInput !== undefined) totals.cachedInput = (totals.cachedInput ?? 0) + e.cachedInput;
  if (e.reasoning !== undefined) totals.reasoning = (totals.reasoning ?? 0) + e.reasoning;
  if (e.costUsd !== undefined) totals.costUsd = (totals.costUsd ?? 0) + e.costUsd;
  else totals.costKnown = false;
}

const copy = (totals: UsageTotals | undefined): UsageTotals => ({ ...(totals ?? emptyTotals()) });
const tokensOf = (totals: UsageTotals | undefined): number => (totals === undefined ? 0 : totals.input + totals.output);

/**
 * The limits in force. If the stored value cannot be read, or does not have
 * the right shape, the built-in defaults apply. It never becomes "no limit":
 * the earlier project failed open here so that a database error could
 * not lock a paying user out, which is the wrong trade for a hard budget.
 */
export function readLimits(read: () => unknown): BudgetLimits {
  try {
    const parsed = BudgetLimits.safeParse(read());
    if (parsed.success) return parsed.data;
  } catch {
    // Falls through to the defaults.
  }
  return { ...DEFAULT_LIMITS, extraRounds: { ...DEFAULT_LIMITS.extraRounds } };
}

const lower = (base: number, own: unknown): number => (typeof own === 'number' && Number.isFinite(own) && own >= 0 ? Math.min(base, own) : base);

/** A bot's own limits can make the app-wide ones tighter, never looser. */
export function tightenLimits(base: BudgetLimits, patch: BudgetLimitsPatch | undefined): BudgetLimits {
  if (patch === undefined || patch === null || typeof patch !== 'object') return base;
  return {
    perTaskCostUsd: lower(base.perTaskCostUsd, patch.perTaskCostUsd),
    perDayCostUsd: lower(base.perDayCostUsd, patch.perDayCostUsd),
    perTaskTokens: lower(base.perTaskTokens, patch.perTaskTokens),
    perDayTokens: lower(base.perDayTokens, patch.perDayTokens),
    maxWorkers: lower(base.maxWorkers, patch.maxWorkers),
    maxDepth: lower(base.maxDepth, patch.maxDepth),
    maxRetries: lower(base.maxRetries, patch.maxRetries),
    stepBudget: lower(base.stepBudget, patch.stepBudget),
    extraRounds: {
      chat: lower(base.extraRounds.chat, patch.extraRounds?.chat),
      scheduled: lower(base.extraRounds.scheduled, patch.extraRounds?.scheduled),
      subagent: lower(base.extraRounds.subagent, patch.extraRounds?.subagent),
    },
  };
}

const money = (usd: number): string => `$${usd.toFixed(2)}`;
const tokens = (n: number): string => Math.round(n).toLocaleString('en-US');

/**
 * Counts every model call and answers "may this run go on".
 *
 * The answer is given here, in code, before the call is made. The model is
 * never asked to watch its own spending and is never told the figures:
 * nothing this module produces is put in a prompt.
 *
 * A task is the top-level run together with every helper it started; they
 * share one task id, so a helper spends its parent's budget.
 *
 * Days are local days and reset lazily: totals are kept per day, and "today"
 * is worked out from the clock each time it is asked for, so the first check
 * after midnight starts from zero without any timer having to fire.
 */
export function createBudgetMeter(options: BudgetMeterOptions): BudgetMeterHandle {
  const byDay = new Map<string, UsageTotals>();
  /** Keyed by `${day}\n${botId}`. */
  const byBotDay = new Map<string, UsageTotals>();
  const byTask = new Map<string, TaskTotals>();
  const contexts = new Map<string, NonNullable<MeterSnapshot['context']>>();
  /**
   * Per conversation. A helper spends on its parent's task, so the task's total cannot say what one helper
   * used; its conversation is its own, and this can. Kept for as long as its task is.
   */
  const bySession = new Map<string, { totals: UsageTotals; taskId: string }>();

  const today = (): string => localDay(options.now());
  const botKey = (day: string, botId: string): string => `${day}\n${botId}`;

  const count = (e: UsageEvent): void => {
    const day = dayOfEvent(e.at) ?? today();
    let dayTotals = byDay.get(day);
    if (dayTotals === undefined) byDay.set(day, (dayTotals = emptyTotals()));
    add(dayTotals, e);
    let botTotals = byBotDay.get(botKey(day, e.botId));
    if (botTotals === undefined) byBotDay.set(botKey(day, e.botId), (botTotals = emptyTotals()));
    add(botTotals, e);
    let task = byTask.get(e.taskId);
    if (task === undefined) {
      task = { taskId: e.taskId, sessionId: e.sessionId, botId: e.botId, totals: emptyTotals(), lastAt: e.at };
      byTask.set(e.taskId, task);
    }
    add(task.totals, e);
    if (e.at > task.lastAt) task.lastAt = e.at;
    // The task row names the session and bot of the top-level run when it is seen; helpers do not rename it.
    if (task.sessionId === '' && e.sessionId !== '') task.sessionId = e.sessionId;
    if (e.sessionId !== '') {
      let session = bySession.get(e.sessionId);
      if (session === undefined) bySession.set(e.sessionId, (session = { totals: emptyTotals(), taskId: e.taskId }));
      add(session.totals, e);
    }
  };

  /** Drops what is older than the history window. Never touches today or a task that spent inside the window. */
  const prune = (): void => {
    const cutoff = localDay(new Date(options.now().getTime() - HISTORY_DAYS * 86_400_000));
    for (const day of byDay.keys()) if (day < cutoff) byDay.delete(day);
    for (const key of byBotDay.keys()) if (key.slice(0, 10) < cutoff) byBotDay.delete(key);
    if (byTask.size <= MAX_TASKS) return;
    for (const [id, task] of byTask) {
      if ((dayOfEvent(task.lastAt) ?? cutoff) < cutoff) {
        byTask.delete(id);
        contexts.delete(id);
      }
    }
    for (const [id, session] of bySession) if (!byTask.has(session.taskId)) bySession.delete(id);
  };

  // Totals are rebuilt from the usage files. The read is queued ahead of any append made from here on, so a call
  // recorded while it runs is counted once (directly) and not again from disk.
  const since = localDay(new Date(options.now().getTime() - HISTORY_DAYS * 86_400_000));
  let reading: Promise<UsageEvent[]>;
  try {
    // Asked for now, in this same tick: a read that started a moment later could find a call recorded in between.
    reading = options.store.readSince(since);
  } catch (err) {
    reading = Promise.reject(err instanceof Error ? err : new Error('unreadable'));
  }
  const loaded: Promise<void> = reading.then(
    (events) => {
      for (const event of events) count(event);
    },
    (error: unknown) => {
      try {
        options.onLoadError?.(error);
      } catch {
        /* a listener that throws must not turn the meter's start into an unhandled rejection */
      }
    },
  );

  const limitsFor = (botId: string): BudgetLimits => {
    const base = readLimits(() => options.limits());
    let patch: BudgetLimitsPatch | undefined;
    try {
      patch = options.botLimits?.(botId);
    } catch {
      patch = undefined;
    }
    return tightenLimits(base, patch);
  };

  const refuse = (limit: string, message: string): BudgetVerdict => ({ allowed: false, limit, message });

  return {
    check(scope: BudgetScope): BudgetVerdict {
      let paused = false;
      try {
        paused = options.paused?.() === true;
      } catch {
        // A switch that cannot be read is not a pause: the limits below still hold.
      }
      if (paused) return refuse(PAUSED_LIMIT, BACKGROUND_TEXTS.pausedRefusal);
      const base = readLimits(() => options.limits());
      const limits = limitsFor(scope.botId);
      const day = today();
      const task = byTask.get(scope.taskId)?.totals;
      const dayTotals = byDay.get(day);
      const botTotals = byBotDay.get(botKey(day, scope.botId));

      if (scope.depth > limits.maxDepth) {
        return refuse('maxDepth', `A helper bot cannot hand work on more than ${limits.maxDepth} level${limits.maxDepth === 1 ? '' : 's'} deep, so this was not started.`);
      }
      if (scope.activeWorkers > limits.maxWorkers) {
        return refuse('maxWorkers', `Too much is running at once (the limit is ${limits.maxWorkers} at a time), so this was not started.`);
      }
      if (scope.retries !== undefined && scope.retries > limits.maxRetries) {
        return refuse('maxRetries', `This was tried again ${limits.maxRetries} time${limits.maxRetries === 1 ? '' : 's'} without success, so it was stopped.`);
      }
      if (scope.tokenBudget !== undefined && tokensOf(task) >= scope.tokenBudget) {
        return refuse('tokenBudget', `This routine has used the ${tokens(scope.tokenBudget)} tokens it is allowed for one run, so it was stopped.`);
      }
      // One helper's own ceiling inside a task it shares with others: counted on its own conversation.
      if (scope.sessionId !== undefined && scope.sessionTokenBudget !== undefined && tokensOf(bySession.get(scope.sessionId)?.totals) >= scope.sessionTokenBudget) {
        return refuse('taskTokens', `This task has used the ${tokens(scope.sessionTokenBudget)} tokens it was given, so it was stopped.`);
      }
      if (tokensOf(task) >= limits.perTaskTokens) {
        return refuse('perTaskTokens', `This task has reached its limit of ${tokens(limits.perTaskTokens)} tokens, so it was stopped. You can raise the limit and continue.`);
      }
      // Money ceilings apply where a price is known. A partly known total is a lower bound, and a lower bound that
      // has passed the ceiling has passed it. A total of nothing never refuses, so a model on this PC always runs.
      const over = (spent: number | undefined, ceiling: number): boolean => spent !== undefined && spent > 0 && spent >= ceiling;
      if (over(task?.costUsd, limits.perTaskCostUsd)) {
        return refuse('perTaskCostUsd', `This task has reached its spending limit of ${money(limits.perTaskCostUsd)}, so it was stopped. You can raise the limit and continue.`);
      }
      if (tokensOf(dayTotals) >= base.perDayTokens) {
        return refuse('perDayTokens', `Today's limit of ${tokens(base.perDayTokens)} tokens has been reached, so nothing more is started today.`);
      }
      if (over(dayTotals?.costUsd, base.perDayCostUsd)) {
        return refuse('perDayCostUsd', `Today's spending limit of ${money(base.perDayCostUsd)} has been reached, so nothing more is started today.`);
      }
      // A bot with tighter day limits of its own is held to them on what that bot spent today.
      if (limits.perDayTokens < base.perDayTokens && tokensOf(botTotals) >= limits.perDayTokens) {
        return refuse('perDayTokens', `This bot has reached its own limit of ${tokens(limits.perDayTokens)} tokens for today, so it was stopped.`);
      }
      if (limits.perDayCostUsd < base.perDayCostUsd && over(botTotals?.costUsd, limits.perDayCostUsd)) {
        return refuse('perDayCostUsd', `This bot has reached its own spending limit of ${money(limits.perDayCostUsd)} for today, so it was stopped.`);
      }
      return { allowed: true };
    },

    record(e: UsageEvent): void {
      let costUsd = e.costUsd;
      if (costUsd === undefined) {
        try {
          costUsd = costOf(e, options.prices()[`${e.provider}/${e.model}`], options.providerIsLocal(e.provider));
        } catch {
          // Prices that cannot be read mean the cost is unknown, not zero.
          costUsd = undefined;
        }
      }
      const { costUsd: _dropped, ...rest } = e;
      const event: UsageEvent = costUsd !== undefined && Number.isFinite(costUsd) ? { ...rest, costUsd } : rest;
      count(event);
      prune();
      // The in-memory totals are what budgets are checked against; the file is what they are rebuilt from.
      void options.store.append(event).catch(() => undefined);
      try {
        options.onUpdate?.({ taskId: event.taskId, botId: event.botId });
      } catch {
        // A listener that throws must not undo the count.
      }
    },

    totals(q): UsageTotals {
      if (q.sessionId !== undefined) return copy(bySession.get(q.sessionId)?.totals);
      if (q.taskId !== undefined) return copy(byTask.get(q.taskId)?.totals);
      const day = q.day ?? today();
      if (q.botId !== undefined) return copy(byBotDay.get(botKey(day, q.botId)));
      return copy(byDay.get(day));
    },

    snapshot(scope): MeterSnapshot {
      const day = today();
      const context = contexts.get(scope.taskId);
      return {
        task: copy(byTask.get(scope.taskId)?.totals),
        bot: copy(byBotDay.get(botKey(day, scope.botId))),
        day: copy(byDay.get(day)),
        limits: limitsFor(scope.botId),
        ...(context !== undefined ? { context: { ...context, parts: { ...context.parts } } } : {}),
      };
    },

    summary(): UsageSummary {
      const day = today();
      const byBot: Record<string, UsageTotals> = {};
      for (const [key, totals] of byBotDay) {
        if (key.startsWith(`${day}\n`)) byBot[key.slice(day.length + 1)] = copy(totals);
      }
      const days = [...byDay.entries()]
        .sort((a, b) => (a[0] < b[0] ? 1 : -1))
        .slice(0, HISTORY_DAYS)
        .map(([d, totals]) => ({ day: d, totals: copy(totals) }));
      const recentTasks = [...byTask.values()]
        .sort((a, b) => (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0))
        .slice(0, RECENT_TASKS)
        .map((task) => ({ taskId: task.taskId, sessionId: task.sessionId, botId: task.botId, totals: copy(task.totals) }));
      return { today: copy(byDay.get(day)), byBot, days, recentTasks };
    },

    setContext(taskId, context) {
      if (context === undefined) contexts.delete(taskId);
      else contexts.set(taskId, { ...context, parts: { ...context.parts } });
    },

    ready: () => loaded,
  };
}
