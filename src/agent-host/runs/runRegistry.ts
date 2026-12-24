import { randomUUID } from 'node:crypto';
import type { BudgetLimits } from '../../shared/budgets';
import type { FinishedRun } from '../../shared/fleet';
import type { RunSummary } from '../../shared/runs';
import type { Run, RunRegistry } from '../contracts';

/** Thrown by `start` when a ceiling would be passed. `limit` is the BudgetLimits key that refused. */
export class RunRefusedError extends Error {
  constructor(
    readonly limit: 'maxDepth' | 'maxWorkers',
    message: string,
  ) {
    super(message);
    this.name = 'RunRefusedError';
  }
}

export interface RunRegistryOptions {
  /** Read on every start, so a changed limit applies to the next run. */
  limits(): BudgetLimits;
  onStatus(runs: RunSummary[]): void;
  now(): Date;
}

/** Status goes to the page at most this often; a run that changes step ten times a second must not flood it. */
const STATUS_INTERVAL_MS = 250;

interface LiveRun extends Run {
  summary: RunSummary;
  ended: boolean;
  /** Resolves when the run has ended. */
  done: Promise<void>;
}

/**
 * Every piece of work in flight: one Run per turn, each with its own abort
 * controller. A run belongs to the registry, not to the window that started
 * it, so what a closed window stops is decided by whoever holds the window's
 * signal (chat turns pass theirs in; scheduled and gateway runs have none).
 *
 * Stopping a run aborts its signal. Everything the run waits on listens to
 * that one signal: the model request, a tool, a retry sleep, a wait for a
 * slot, an approval. Stopping a run also stops the runs it started.
 */
/** Why every run is stopped when the app quits. Told apart from the Stop button, so the page can say which it was. */
export const APP_CLOSING_REASON = 'The app is closing.';

/** True when `signal` was aborted because the app is closing, and not because someone pressed Stop. */
export function stoppedByAppClosing(signal: AbortSignal): boolean {
  const reason: unknown = signal.reason;
  return signal.aborted && reason instanceof Error && reason.message === APP_CLOSING_REASON;
}

/**
 * Why a turn the app had started by itself is stopped when the owner writes in that conversation. The owner's
 * message goes first; the jobs that turn had handed out are not the owner's doing and go on.
 */
export const OWNER_WROTE_REASON = 'The owner wrote a message.';

/** True when `signal` was aborted because the owner wrote a message while the app's own turn was running. */
export function stoppedByOwnersMessage(signal: AbortSignal): boolean {
  const reason: unknown = signal.reason;
  return signal.aborted && reason instanceof Error && reason.message === OWNER_WROTE_REASON;
}

/** How many ended runs `recent` remembers. A ring: the oldest falls out, so a long day cannot grow it without end. */
export const MAX_RECENT_RUNS = 50;

/** What one bot is doing, as the team board shows it. */
export interface BotActivity {
  /** 'waiting' wins over 'working': a bot with one run waiting for the owner needs the owner, whatever else it does. */
  state: 'working' | 'waiting' | 'idle';
  /** Its live runs, oldest first, each with the run that started it (`parentId`) and what kind of work it is. */
  runs: RunSummary[];
}

/**
 * What is going on, per bot, read from the registry's list alone (P-377).
 *
 * The earlier project answered "what is running?" from its run registry
 * for the tray and the quit question (`activity()`), and sent a compact
 * status for every run the window was not showing. The board asks the same
 * question of the same place: nothing here is kept beside the registry, so
 * the board cannot show a run the registry does not have, or miss one it has.
 * `busy` is true when quitting now would cut work off.
 */
export function activityOf(runs: readonly RunSummary[]): { byBot: Map<string, BotActivity>; busy: boolean } {
  const byBot = new Map<string, BotActivity>();
  const ordered = [...runs].sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
  for (const run of ordered) {
    let entry = byBot.get(run.botId);
    if (entry === undefined) byBot.set(run.botId, (entry = { state: 'idle', runs: [] }));
    entry.runs.push({ ...run });
    if (run.state === 'waiting-approval') entry.state = 'waiting';
    else if (entry.state === 'idle') entry.state = 'working';
  }
  return { byBot, busy: runs.length > 0 };
}

export function createRunRegistry(options: RunRegistryOptions): RunRegistry {
  const live = new Map<string, LiveRun>();
  /** Newest first. In memory only: after a restart the board starts empty and the transcripts still hold everything. */
  const finished: FinishedRun[] = [];
  /** Each waiter with the one task whose own chat turn it does not wait behind (see `yieldToChat`). */
  const idleWaiters = new Set<{ wake(): void; exceptTaskId?: string }>();
  const slotQueue: { grant(): void }[] = [];
  let slotHeld = false;

  let statusTimer: ReturnType<typeof setTimeout> | null = null;
  let lastStatusAt = 0;
  const sendStatus = (): void => {
    statusTimer = null;
    lastStatusAt = Date.now();
    try {
      options.onStatus([...live.values()].map((run) => ({ ...run.summary })));
    } catch {
      // A listener that throws must not break the run that reported.
    }
  };
  /** Leading and trailing: the first change goes out at once, later ones are gathered. */
  const statusChanged = (): void => {
    if (statusTimer !== null) return;
    const wait = Math.max(0, lastStatusAt + STATUS_INTERVAL_MS - Date.now());
    if (wait === 0) {
      sendStatus();
      return;
    }
    statusTimer = setTimeout(sendStatus, wait);
    // The timer must not keep the process alive on its own.
    (statusTimer as { unref?: () => void }).unref?.();
  };

  /**
   * Said at once, whatever was gathered. A turn the app starts by itself can be over within one interval, and
   * the page, which did not ask for it, would never hear that there was something new to read.
   */
  const announce = (): void => {
    if (statusTimer !== null) clearTimeout(statusTimer);
    sendStatus();
  };

  /**
   * A chat turn that is working (not waiting for the user) has the model's attention first. One the app started
   * by itself has nobody waiting for it and goes behind, like other background work.
   */
  const chatBusy = (exceptTaskId?: string): boolean =>
    [...live.values()].some((run) => run.kind === 'chat' && run.summary.carryOn === undefined && run.summary.state === 'running' && (exceptTaskId === undefined || run.taskId !== exceptTaskId));
  const wakeIdle = (): void => {
    for (const waiter of [...idleWaiters]) {
      if (!chatBusy(waiter.exceptTaskId)) waiter.wake();
    }
  };
  const pumpSlot = (): void => {
    if (slotHeld) return;
    const next = slotQueue.shift();
    if (next === undefined) return;
    slotHeld = true;
    next.grant();
  };

  return {
    start(init) {
      const limits = options.limits();
      const depth = init.parent === undefined ? 0 : init.parent.depth + 1;
      if (depth > limits.maxDepth) {
        throw new RunRefusedError('maxDepth', 'A helper cannot hand work to another helper this many levels down.');
      }
      if (live.size >= limits.maxWorkers) {
        throw new RunRefusedError('maxWorkers', 'Too many tasks are running at once. Wait for one to finish.');
      }

      const controller = new AbortController();
      const id = `run-${randomUUID()}`;
      const taskId = init.taskId ?? init.parent?.taskId ?? `task-${randomUUID()}`;
      const summary: RunSummary = {
        id,
        kind: init.kind,
        botId: init.botId,
        botName: init.botName,
        sessionId: init.sessionId,
        depth,
        startedAt: options.now().toISOString(),
        state: 'running',
        step: 0,
        title: init.title.slice(0, 200),
      };
      if (init.parent !== undefined) summary.parentId = init.parent.runId;
      if (init.carryOn !== undefined) summary.carryOn = init.carryOn;

      let finish: () => void = () => undefined;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const unlink: (() => void)[] = [];
      const abort = (reason: string): void => {
        if (run.ended || controller.signal.aborted) return;
        summary.state = 'stopping';
        controller.abort(new Error(reason));
        statusChanged();
        wakeIdle();
      };
      /** The run stops when `source` fires: the turn's own abort, or its parent's. */
      const follow = (source: AbortSignal | undefined, reason: string): void => {
        if (source === undefined) return;
        // "The app is closing" is passed on as it is, so the run that ends because of it can say so.
        const why = (): string => (stoppedByAppClosing(source) ? APP_CLOSING_REASON : stoppedByOwnersMessage(source) ? OWNER_WROTE_REASON : reason);
        const stop = (): void => {
          // The owner's message puts an end to the app's own turn and to the helpers working inside it, not to a
          // background job that turn had handed out: that one has a life of its own and its result still comes.
          if (init.kind === 'background' && stoppedByOwnersMessage(source)) return;
          abort(why());
        };
        if (source.aborted) {
          stop();
          return;
        }
        const onAbort = (): void => stop();
        source.addEventListener('abort', onAbort, { once: true });
        unlink.push(() => source.removeEventListener('abort', onAbort));
      };

      const run: LiveRun = {
        id,
        kind: init.kind,
        botId: init.botId,
        sessionId: init.sessionId,
        taskId,
        depth,
        signal: controller.signal,
        summary,
        ended: false,
        done,
        abort,
        setState(state) {
          // A run that is stopping stays "stopping" until it ends.
          if (run.ended || summary.state === 'stopping' || summary.state === state) return;
          summary.state = state;
          statusChanged();
          wakeIdle();
        },
        setStep(n) {
          if (run.ended || summary.step === n) return;
          summary.step = n;
          statusChanged();
        },
        end(outcome?: 'failed') {
          if (run.ended) return;
          run.ended = true;
          live.delete(id);
          // A run knows by itself only whether it was stopped. Whoever ran the turn may add that its work failed;
          // a stop always wins, because "failed" after a stop is that same stop seen from inside.
          const how: FinishedRun['outcome'] = controller.signal.aborted ? 'stopped' : outcome === 'failed' ? 'failed' : 'done';
          finished.unshift({ ...summary, endedAt: options.now().toISOString(), outcome: how });
          if (finished.length > MAX_RECENT_RUNS) finished.length = MAX_RECENT_RUNS;
          for (const off of unlink) off();
          finish();
          statusChanged();
          wakeIdle();
        },
      };
      if (init.parent !== undefined) run.parentId = init.parent.runId;
      live.set(id, run);
      follow(init.signal, 'Stopped.');
      follow(init.parent === undefined ? undefined : live.get(init.parent.runId)?.signal, 'The task that started this was stopped.');
      if (init.carryOn === undefined) statusChanged();
      else announce();
      return run;
    },

    get: (id) => live.get(id),
    list: () => [...live.values()].map((run) => ({ ...run.summary })),
    recent: (limit) => (Number.isFinite(limit) ? finished.slice(0, Math.max(0, Math.floor(limit))) : []).map((run) => ({ ...run })),

    stop(id, reason) {
      const run = live.get(id);
      if (run === undefined) return false;
      // Children follow the parent's signal, so one abort stops the whole tree.
      run.abort(reason);
      return true;
    },

    async stopAll(waitMs) {
      const runs = [...live.values()];
      if (runs.length === 0) return;
      for (const run of runs) run.abort(APP_CLOSING_REASON);
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Bounded: a run stuck in something that ignores its signal must not hold up quitting.
      // Nothing is saved here on purpose; each run's state is already on disk as it goes.
      await Promise.race([
        Promise.all(runs.map((run) => run.done)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, waitMs));
        }),
      ]);
      clearTimeout(timer);
    },

    acquireBackgroundSlot(signal) {
      return new Promise<() => void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new Error('Stopped while waiting to start.'));
          return;
        }
        const entry = {
          grant: (): void => {
            signal.removeEventListener('abort', onAbort);
            let released = false;
            resolve(() => {
              if (released) return;
              released = true;
              slotHeld = false;
              pumpSlot();
            });
          },
        };
        const onAbort = (): void => {
          const at = slotQueue.indexOf(entry);
          if (at !== -1) slotQueue.splice(at, 1);
          reject(new Error('Stopped while waiting to start.'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        slotQueue.push(entry);
        pumpSlot();
      });
    },

    activeWorkers: () => live.size,

    yieldToChat(signal, options) {
      const exceptTaskId = options?.exceptTaskId;
      if (!chatBusy(exceptTaskId)) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new Error('Stopped while waiting.'));
          return;
        }
        const cleanup = (): void => {
          idleWaiters.delete(waiter);
          signal.removeEventListener('abort', onAbort);
        };
        const waiter = {
          wake: (): void => {
            cleanup();
            resolve();
          },
          ...(exceptTaskId !== undefined ? { exceptTaskId } : {}),
        };
        const onAbort = (): void => {
          cleanup();
          reject(new Error('Stopped while waiting.'));
        };
        idleWaiters.add(waiter);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}
