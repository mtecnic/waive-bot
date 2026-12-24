import { randomUUID } from 'node:crypto';
import type { BotDefinition } from '../../shared/bots';
import type { BudgetLimits } from '../../shared/budgets';
import type { StreamEvent, TurnExitReason } from '../../shared/events';
import type { AgentTurnRequest, HostServices, RunRegistry, SpillStore, SubagentReport, SubagentSpec, ToolRunContext, TurnResult } from '../contracts';
import { readLimits } from '../budgets/meter';
import type { LoopProfile } from '../profile';
import { STANDARD_PROFILE } from '../profile';
import { refusalText } from '../tools/refusals';

export interface SubagentRunnerOptions {
  /** The agent loop, already bound to its dependencies. */
  runTurn(req: AgentTurnRequest, emit: (e: StreamEvent) => void, signal: AbortSignal): Promise<TurnResult>;
  runs: RunRegistry;
  limits(): BudgetLimits;
  spill: SpillStore;
  profile(): LoopProfile;
  /** Test builds only. */
  timeoutMs?: number;
  /** Whether the bot's model runs on this PC or the local network. Unset means no bot is treated as local. */
  isLocalModel?(bot: BotDefinition): boolean;
  /** Test builds only: how long after its time limit a helper that has not come back is stopped. */
  graceMs?: number;
  /** Injectable so tests get predictable session ids. */
  newId?(): string;
}

/** What the runner returns beyond the contract: the helper's own session, so the page can link to it. */
export type SubagentOutcome = SubagentReport & { sessionId?: string };

/**
 * How helpers differ when their model runs on this PC, as data. A local
 * server answers one request at a time, and slowly: helpers started side by
 * side only queue behind each other and time out together, so they take
 * turns and get three times as long (the earlier project's 1,800 s
 * against 600 s).
 */
export const LOCAL_SUBAGENT = { timeoutFactor: 3, atOnce: 1 } as const;

/**
 * Tools a read-only helper may be given. A fixed list rather than a rule
 * about names: a helper sent to look something up must not be able to change
 * anything even if a new tool is added later and nobody thinks of this file.
 */
export const READ_ONLY_TOOLS: readonly string[] = ['read_file', 'list_files', 'search_files', 'web_fetch', 'memory_search', 'manage_todos', 'notes'];

/** A helper never sets up work that runs later with nobody watching. */
const NEVER_FOR_HELPERS: readonly string[] = ['schedule_task', 'remind_me'];

/** Exits after which the helper's reply is its complete answer. */
const FINISHED: ReadonlySet<TurnExitReason> = new Set(['completed', 'completed_finalized']);

const WHY_INCOMPLETE: Partial<Record<TurnExitReason, string>> = {
  max_iterations_forced_summary: 'it ran out of time or steps and was asked for a report of what it had',
  max_iterations_final_text: 'it used all of its steps',
  forced_summary_failed: 'it ran out of time or steps and could not write a report',
  empty_reply_forced_summary: 'it stopped answering and was asked for a report of what it had',
  loop_halt: 'it was stopped for repeating the same actions',
  truncated: 'its reply was cut off',
  thinking_runaway: 'it got lost in its own reasoning',
  llm_error: 'the model could not answer',
  budget_stop: 'a limit set for this task was reached',
  stalled: 'it stopped making progress',
  round_end: 'it used all of its steps',
};

const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Cuts without leaving half of a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/** What the runner sees of a helper while it works: enough to report on it even if it never comes back. */
interface Watch {
  buffer: string;
  lastText: string;
  toolCalls: number;
  toolFailures: number;
  files: string[];
}

function watch(state: Watch, event: StreamEvent): void {
  switch (event.type) {
    case 'text-delta':
      state.buffer += event.text;
      break;
    case 'text-retract':
      state.buffer = event.chars === undefined ? '' : state.buffer.slice(0, Math.max(0, state.buffer.length - event.chars));
      break;
    case 'step-end':
      if (state.buffer.trim() !== '') state.lastText = state.buffer.trim();
      state.buffer = '';
      break;
    case 'tool-result':
      state.toolCalls += 1;
      if (!event.ok) state.toolFailures += 1;
      if (event.ui?.kind === 'file' && event.ui.change !== 'deleted' && !state.files.includes(event.ui.path)) state.files.push(event.ui.path);
      break;
    default:
      break;
  }
}

/** Why one task was stopped, when whoever stopped it said so in plain words. */
function describeStop(reason: unknown): string {
  const text = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '';
  const flat = oneLine(text, 200);
  return flat === '' ? '' : `: ${flat}`;
}

function refused(key: Parameters<typeof refusalText>[0], exit: TurnExitReason = 'budget_stop'): SubagentOutcome {
  return { ok: false, summary: refusalText(key), filesWritten: [], exit };
}

/**
 * Runs a helper bot on one task and returns its report, never its
 * transcript.
 *
 * - A fresh conversation: the helper gets the task text, its own bot's
 *   prompt and tools, and nothing of the parent's history. Only the report
 *   comes back, so a long look through many files costs the parent one
 *   capped section.
 * - Depth, workers and money come from the owner's limits, not from
 *   constants here. The helper carries its parent's task id, so what it
 *   spends counts to the task, and undoing the task undoes its changes.
 * - It cannot schedule, and it never waits on an approval by itself: a call
 *   that needs one is filed under the parent's task. When the owner is
 *   there it waits in the approvals list like any other; when nobody is,
 *   it is queued and skipped. It is never left to time out unanswered.
 * - When its time is up it is asked once, without tools, for a report (the
 *   loop does that at the deadline passed here). Only a helper that still
 *   has not come back after a further grace period is stopped, and then
 *   the app writes the report itself from what it saw the helper do, so a
 *   stopped helper never returns empty-handed.
 * - The report is untrusted data to the parent. It travels as a tool
 *   result; nothing in it can answer an approval.
 */
export function createSubagentRunner(options: SubagentRunnerOptions): (spec: SubagentSpec, parent: ToolRunContext) => Promise<SubagentOutcome> {
  /** Local helpers of one parent take turns. Keyed by parent run, so a helper's own helper never waits on its parent. */
  const localQueues = new Map<string, Promise<void>>();

  const profileNow = (): LoopProfile => {
    try {
      return options.profile();
    } catch {
      return STANDARD_PROFILE;
    }
  };

  return async (spec, parent): Promise<SubagentOutcome> => {
    if (parent.signal.aborted) return { ok: false, summary: 'The task was stopped before the helper started.', filesWritten: [], exit: 'cancelled_pre_iteration' };

    // Limits are read now, so a change applies to the next helper. Unreadable limits mean the defaults, never none.
    const limits = readLimits(() => options.limits());
    const depth = parent.depth + 1;
    if (depth > limits.maxDepth) return refused('depthExceeded');
    let active: number;
    try {
      active = options.runs.activeWorkers();
    } catch {
      active = limits.maxWorkers;
    }
    if (active + 1 > limits.maxWorkers) return refused('workersExceeded');

    const bot = parent.services.roster.get(spec.botId);
    if (bot === undefined) return refused('cannotDelegateTo');

    // The budget is asked before the spawn, as it is before every model call.
    let verdict: ReturnType<HostServices['meter']['check']>;
    try {
      verdict = parent.services.meter.check({ runId: parent.runId, taskId: parent.taskId, botId: bot.id, depth, activeWorkers: active + 1 });
    } catch {
      // A meter that cannot answer is not read as "allowed".
      verdict = { allowed: false, limit: 'unknown', message: '' };
    }
    if (!verdict.allowed) {
      if (verdict.limit === 'maxDepth') return refused('depthExceeded');
      if (verdict.limit === 'maxWorkers') return refused('workersExceeded');
      return refused('budgetExceeded');
    }

    // Tools: the helper's own allowlist, narrowed. The request can only narrow; the loop intersects it with what the bot may use.
    const asked = spec.toolNames === undefined ? null : new Set(spec.toolNames);
    const toolNames = bot.tools.filter(
      (name) =>
        !NEVER_FOR_HELPERS.includes(name) &&
        (asked === null || asked.has(name)) &&
        (!spec.readOnly || READ_ONLY_TOOLS.includes(name)) &&
        // At the deepest level allowed there is nobody left to hand work to.
        (name !== 'delegate' || depth < limits.maxDepth),
    );

    const profile = profileNow();
    const local = options.isLocalModel?.(bot) === true;
    const goalTask = spec.goalTask;
    // A task of a goal brings its own time limit (the owner's, for tasks); any other helper gets the profile's.
    const timeoutMs = goalTask !== undefined ? Math.max(1, goalTask.timeoutMs) : (options.timeoutMs ?? profile.subagent.timeoutMs * (local ? LOCAL_SUBAGENT.timeoutFactor : 1));
    const graceMs = options.graceMs ?? Math.max(120_000, Math.floor(timeoutMs / 2));
    const reportChars = profile.subagent.reportChars;

    const id = (options.newId ?? randomUUID)().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
    // The prefix is what marks the session as a helper's in the list of conversations.
    const sessionId = goalTask !== undefined && goalTask.sessionId.startsWith('sub-') ? goalTask.sessionId : `sub-${id}`;
    const task = spec.task.trim();

    const controller = new AbortController();
    const onParentAbort = (): void => controller.abort();
    parent.signal.addEventListener('abort', onParentAbort, { once: true });
    // A task of a goal can be stopped by itself; the rest of the goal goes on.
    goalTask?.signal.addEventListener('abort', onParentAbort, { once: true });
    if (goalTask?.signal.aborted === true) controller.abort();

    let releaseTurn: (() => void) | undefined;
    // Tasks of a goal take turns in the goal's own queue, which knows the owner's limit per model server.
    if (local && goalTask === undefined) {
      const before = localQueues.get(parent.runId) ?? Promise.resolve();
      const mine = new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });
      const tail = before.then(() => mine);
      localQueues.set(parent.runId, tail);
      void tail.then(() => {
        if (localQueues.get(parent.runId) === tail) localQueues.delete(parent.runId);
      });
      await before;
    }

    const seen: Watch = { buffer: '', lastText: '', toolCalls: 0, toolFailures: 0, files: [] };
    let hardStopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let result: TurnResult | undefined;
    let failure: string | undefined;

    try {
      if (controller.signal.aborted) {
        return { ok: false, summary: 'The task was stopped before the helper started.', filesWritten: [], exit: 'cancelled_pre_iteration', sessionId };
      }

      const request: AgentTurnRequest = {
        turnId: `turn-${id}`,
        sessionId,
        runKind: 'subagent',
        botId: bot.id,
        // Only the task. No history is passed, and the helper's session is new, so it starts with an empty conversation.
        input: { text: task },
        parent: { runId: parent.runId, depth: parent.depth, taskId: parent.taskId },
        // Whether anybody can answer an approval is the parent's situation, not the helper's.
        unattended: parent.unattended,
        toolNames,
        deadlineMs: timeoutMs,
        systemPromptKind: spec.readOnly ? 'readonly-subagent' : 'default',
        ...(goalTask !== undefined ? { goal: goalTask.goal } : {}),
        ...(goalTask?.restrictPolicy !== undefined ? { restrictPolicy: goalTask.restrictPolicy } : {}),
        ...(goalTask?.surfaceRules !== undefined ? { surfaceRules: goalTask.surfaceRules } : {}),
      };
      const onEvent = (event: StreamEvent): void => {
        watch(seen, event);
        try {
          goalTask?.onEvent(event);
        } catch {
          // Whoever watches a task must not be able to break it.
        }
      };

      // Started through a promise so that a loop that throws at once is a failed helper, not a crashed tool.
      const turn = Promise.resolve().then(() => options.runTurn(request, onEvent, controller.signal));
      const settled = turn.then(
        (value) => {
          result = value;
        },
        (err: unknown) => {
          failure = err instanceof Error && err.message !== '' ? err.message : 'It could not be started.';
        },
      );

      // The backstop. A helper waiting for the owner's answer is not stopped for it: an approval is never timed out.
      const backstop = new Promise<void>((resolve) => {
        const arm = (ms: number): void => {
          timer = setTimeout(() => {
            let waiting: boolean;
            try {
              waiting = options.runs.list().some((run) => run.sessionId === sessionId && run.state === 'waiting-approval');
            } catch {
              waiting = false;
            }
            if (waiting && !controller.signal.aborted) {
              arm(graceMs);
              return;
            }
            hardStopped = result === undefined && failure === undefined;
            controller.abort();
            resolve();
          }, ms);
          (timer as { unref?: () => void }).unref?.();
        };
        arm(timeoutMs + graceMs);
      });

      await Promise.race([settled, backstop]);
      if (hardStopped) {
        // A moment to unwind and hand back whatever it has; after that it is no longer waited for.
        await Promise.race([settled, new Promise<void>((resolve) => setTimeout(resolve, Math.min(2000, graceMs)))]);
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      parent.signal.removeEventListener('abort', onParentAbort);
      goalTask?.signal.removeEventListener('abort', onParentAbort);
      releaseTurn?.();
    }

    // Stopped by itself (the owner stopped this one task) reads like a stop from above, with its own wording.
    const stoppedAlone = goalTask?.signal.aborted === true && !parent.signal.aborted;
    const stoppedByParent = parent.signal.aborted || stoppedAlone;
    // Stopped by the backstop with nothing handed back; a rejection that arrives after the stop is that same stop.
    const cutOff = hardStopped && result === undefined && !stoppedByParent;
    const failed = failure !== undefined && result === undefined && !cutOff && !stoppedByParent;
    const exit: TurnExitReason = result?.exit ?? (stoppedByParent ? 'cancelled_stream' : cutOff ? 'forced_summary_failed' : 'llm_error');
    const files = [...new Set([...(result?.filesWritten ?? []), ...(result === undefined ? seen.files : [])])];
    const text = (result?.finalText ?? '').trim() || seen.lastText || seen.buffer.trim();

    let status: string;
    if (stoppedAlone) status = `stopped before it finished${describeStop(goalTask?.signal.reason)}`;
    else if (stoppedByParent) status = 'stopped, because the task it belonged to was stopped';
    else if (cutOff) status = `stopped after ${Math.round(timeoutMs / 1000)} s without a report; what the app saw it do is below (files it wrote are kept)`;
    else if (failed) status = `failed: ${oneLine(failure ?? '', 300)}`;
    else if (FINISHED.has(exit)) status = 'finished';
    else status = `incomplete: ${WHY_INCOMPLETE[exit] ?? 'it ended early'}`;

    const body: string[] = [];
    if (text !== '') body.push(text);
    else if (cutOff || failed) {
      body.push(
        seen.toolCalls === 0
          ? 'It had not finished a single action.'
          : `It had carried out ${seen.toolCalls} action${seen.toolCalls === 1 ? '' : 's'}${seen.toolFailures > 0 ? ` (${seen.toolFailures} did not work)` : ''} and had not written a report.`,
      );
    } else body.push('(The helper gave no summary.)');
    if (result?.report !== undefined && result.report.trim() !== '' && !FINISHED.has(exit)) body.push(`What the app recorded:\n${result.report.trim()}`);
    const full = body.join('\n\n');

    const head = [`# Report from the helper bot "${oneLine(bot.name, 80)}"`, `Status: ${status}`];
    if (files.length > 0) {
      const shown = files.slice(-12);
      head.push(`Files written or changed: ${shown.join(', ')}${files.length > shown.length ? ` (and ${files.length - shown.length} more)` : ''}`);
    }

    // The whole report is saved in the parent's scratch folder, where the parent can read it; its section here is capped.
    let reportPath: string | undefined;
    try {
      const saved = await options.spill.spill({ botId: parent.botId, sessionId: parent.sessionId }, `helper-${bot.id}`, [`${head.join('\n')}`, `## Task\n${task}`, `## Report\n${full}`].join('\n\n'));
      reportPath = saved.path;
      head.push(`Full report: ${saved.path}`);
    } catch {
      reportPath = undefined;
    }

    const headText = head.join('\n');
    const room = Math.max(200, reportChars - headText.length - 120);
    const shownBody = cut(full, room);
    const wasCut = shownBody.length < full.length;
    const tail = wasCut ? (reportPath !== undefined ? `\n\n[Shortened. The full report is saved: read_file '${reportPath}']` : '\n\n[Shortened.]') : '';
    const summary = cut(`${headText}\n\n${shownBody}`, reportChars - tail.length) + tail;

    const ok = !stoppedByParent && result !== undefined && result.outcome !== 'error' && result.outcome !== 'stopped' && text !== '';
    return { ok, summary, ...(reportPath !== undefined ? { reportPath } : {}), filesWritten: files, exit, sessionId };
  };
}
