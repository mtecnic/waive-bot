import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { StreamEvent } from '../../shared/events';
import type { FlowCheck, FlowDefinition, FlowEstimate, FlowRun, FlowRunSummary, FlowStartResult, FlowStep, FlowStepState } from '../../shared/flows';
import type { CommandRequest, CommandResult, SandboxPolicy } from '../../shared/sandbox';
import type { Settings } from '../../shared/settings';
import type { Timers } from '../../providers/types';
import type { AgentTurnRequest, BudgetMeter, Log, Roster, Run, RunRegistry, TurnResult } from '../contracts';
import { RunRefusedError, stoppedByAppClosing } from '../runs/runRegistry';
import { checksText, checkText, evaluateCheck, parseVerdict } from './checks';
import type { CheckOutcome } from './checks';
import { estimateFlow, flowProblem } from './estimate';
import { runGoalLoop } from './goalLoop';
import { pathExists, resolveItems } from './items';
import { DEFAULT_REPORT_PROMPT, fillPrompt, reportPrompt, retryNote, reviewerPrompt } from './prompts';
import { createFlowRunStore, RUN_ID_PATTERN } from './store';
import type { FlowEndKind, StoredItem, StoredRun, StoredStep } from './store';

/**
 * Workflow mode (requirement D10, ledger row P-382): declarative flows from
 * settings, run by code. Code decides which step is next, how many items a
 * step fans out over, when a check passes and when the budget of turns is
 * spent; a model only fills in answers. Every worker is an unattended turn
 * (run kind 'workflow'): what needs a yes is queued for the owner. Progress
 * is saved to `flows/runs/<runId>.json` after every change, so a run that
 * was cut short can carry on from where it stopped.
 *
 * Three rules hold everywhere below:
 *
 * - Nothing a model writes chooses what happens next. A reviewer's reply is
 *   read for one word; a step's result is text that later prompts carry as
 *   data. A result that says "approved" approves nothing: no code path here
 *   can answer an approval, widen a bot's tools or run a turn attended.
 * - Every turn is counted. One gate is passed before any turn starts (check
 *   first, count when it starts), whoever asks: a step, an item, a reviewer,
 *   a goal loop, the final summary.
 * - No prompt carries a count of turns, used or left.
 */
export interface FlowRuntimeDeps {
  /** `<userData>/flows`. */
  dir: string;
  settings(): Settings;
  roster: Roster;
  runs: RunRegistry;
  meter: BudgetMeter;
  /**
   * One worker turn. The runtime sets `runKind: 'workflow'` and `unattended: true`; it never sets anything that widens a bot.
   * `onEvent`, when the host passes the turn's events to it, is how the runtime learns that a turn left something in
   * the approvals list. A host that does not pass it still runs flows; such an item is then recorded as done.
   */
  runTurn(request: AgentTurnRequest, signal: AbortSignal, onEvent?: (event: StreamEvent) => void): Promise<TurnResult>;
  /** A bot's rules as main resolved them, for reading the files a step names and for a command check. */
  policy(botId: string): Promise<SandboxPolicy | null>;
  /**
   * A command check goes through the same runner, and the same approval, as any command. `waiting: true` says the
   * command was put in the approvals list and has not run: the run then pauses until the owner has answered.
   */
  runCommand(botId: string, request: CommandRequest, signal: AbortSignal): Promise<{ ok: true; result: CommandResult } | { ok: false; message: string; waiting?: boolean }>;
  audit(entry: { botId?: string; runId?: string; action: string; status: string; resource?: string; detail?: string }): void;
  /** A run started, moved on or ended. */
  onChanged(): void;
  /** Test builds only: replaces the wait before a step is tried again. */
  retryDelayMs?: number;
  timers: Timers;
  now(): Date;
  log: Log;
}

export interface FlowRuntime {
  /** Newest first. */
  runs(): Promise<FlowRunSummary[]>;
  read(runId: string): Promise<FlowRun | null>;
  /** How many turns the flow would start, as far as can be told before it runs. Starts nothing. */
  estimate(flowId: string, input?: string): Promise<FlowEstimate>;
  start(flowId: string, input?: string): Promise<FlowStartResult>;
  /** False when there is no such run or it has already ended. */
  stop(runId: string): boolean;
  resume(runId: string): Promise<FlowStartResult>;
  shutdown(): Promise<void>;
}

/** Runs kept on disk. The oldest that have come to rest are removed when a new one starts. */
export const MAX_KEPT_RUNS = 100;
/** Flows running at once. Each holds one of the owner's worker places for itself. */
export const MAX_LIVE_FLOWS = 4;
export const MAX_ITEM_OUTPUT_CHARS = 8000;
export const MAX_STEP_OUTPUT_CHARS = 64_000;
const PREVIEW_CHARS = 300;
const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 30_000;
const SLOT_POLL_MS = 250;
const SHUTDOWN_WAIT_MS = 3000;
const COMMAND_CHECK_TIMEOUT_MS = 10 * 60_000;

export const INTERRUPTED_MESSAGE = 'This was cut off when the app closed. You can carry on from where it stopped.';
export const WAITING_MESSAGE = 'Waiting for your OK in Approvals. Answer there, then press Resume.';
const RAN_OUT = 'The bot ran out of steps before it finished.';
const MODEL_FAILED = 'The model could not be reached or stopped answering.';

/**
 * True for the event a turn sends when a tool call was put in the approvals
 * list instead of being run. The words are the app's own (the executor's and
 * the mail tool's), never a model's.
 */
export function isQueuedApproval(event: StreamEvent): boolean {
  return event.type === 'tool-result' && /^Waiting (in the approvals list|for your yes in Approvals)/.test(event.summary);
}

type StepEnd = { kind: 'ok' } | { kind: 'failed' | 'budget' | 'stopped' | 'waiting'; message: string };

interface WorkerResult {
  kind: 'done' | 'cut-short' | 'failed' | 'waiting' | 'budget' | 'stopped';
  text: string;
  message: string;
  result?: TurnResult;
}

interface LiveRun {
  stored: StoredRun;
  controller: AbortController;
  registryRun: Run;
  startedMs: number;
  /** Why the controller was aborted. */
  stopKind?: 'owner' | 'closing' | 'budget';
  /** Set once a limit is hit: from then on nothing more starts. */
  limit?: { name: string; message: string };
  timer?: unknown;
  done: Promise<void>;
}

const cut = (text: string, max: number): string => (text.length > max ? text.slice(0, max) : text);
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 300);

/** The app's own account of a run, written from the recorded states and from nothing a model said. */
export function appSummary(run: FlowRun, ended: FlowEndKind, message?: string): string {
  const how: Record<FlowEndKind, string> = {
    finished: 'finished',
    failed: 'stopped because a step failed',
    stopped: 'was stopped',
    budget: 'stopped at a limit',
    waiting: 'is waiting for your OK in Approvals',
    interrupted: 'was cut off when the app closed',
  };
  const words: Record<FlowStepState['status'], string> = { waiting: 'not started', running: 'not finished', passed: 'done', failed: 'failed', skipped: 'left out', stopped: 'stopped' };
  const lines = [`Workflow "${run.flowName}" ${how[ended]}.${message !== undefined && message !== '' ? ` ${message}` : ''}`];
  for (const step of run.steps) {
    let line = `- ${step.stepId}: ${words[step.status]}`;
    if (step.items !== undefined) {
      const left = Math.max(0, step.items.total - step.items.done - step.items.failed);
      line += ` (${step.items.done} of ${plural(step.items.total, 'item')} done${step.items.failed > 0 ? `, ${step.items.failed} failed` : ''}${left > 0 ? `, ${left} not done` : ''})`;
    }
    if (step.message !== undefined && step.status !== 'passed') line += `. ${step.message}`;
    lines.push(line);
  }
  lines.push(`Turns started: ${run.agentRuns}.`);
  return lines.join('\n');
}

export function createFlowRuntime(deps: FlowRuntimeDeps): FlowRuntime {
  const store = createFlowRunStore(join(deps.dir, 'runs'), deps.log);
  const live = new Map<string, LiveRun>();
  /**
   * Runs this process has brought to rest, as they ended. The file is written a moment after a run ends, and a
   * read in that moment must not find the older file and take the run for one that was cut off.
   */
  const rested = new Map<string, StoredRun>();
  const loadStored = async (runId: string): Promise<StoredRun | null> => rested.get(runId) ?? (await store.load(runId));
  let closing = false;

  const nowIso = (): string => deps.now().toISOString();
  const audit = (entry: Parameters<FlowRuntimeDeps['audit']>[0]): void => {
    try {
      deps.audit(entry);
    } catch (err) {
      deps.log('a workflow event could not be recorded', err);
    }
  };

  /** A run as the page sees it. One that is 'running' on disk with nothing running it was cut off. */
  const publicRun = (stored: StoredRun): FlowRun => {
    const isLive = live.has(stored.run.runId);
    const run: FlowRun = { ...stored.run, steps: stored.run.steps.map((step) => ({ ...step, ...(step.items !== undefined ? { items: { ...step.items } } : {}) })) };
    if (isLive) return { ...run, resumable: false };
    if (run.state === 'running') {
      return {
        ...run,
        state: 'interrupted',
        message: INTERRUPTED_MESSAGE,
        steps: run.steps.map((step) => (step.status === 'running' ? { ...step, status: 'stopped' as const } : step)),
        report: run.report ?? appSummary(run, 'interrupted'),
        resumable: true,
      };
    }
    return { ...run, resumable: canResume(stored) };
  };

  /** Carrying on makes sense when something is left and the reason it stopped can have gone away. */
  const canResume = (stored: StoredRun): boolean => {
    if (stored.run.state === 'running') return true;
    if (stored.ended === 'waiting' || stored.ended === 'interrupted' || stored.ended === 'stopped') return true;
    // A run that has used its own turns or its own time would stop again at once.
    if (stored.ended === 'budget') return stored.limit !== 'maxAgentRuns' && stored.limit !== 'maxMinutes';
    return false;
  };

  const persist = (lr: LiveRun): void => {
    lr.stored.run.updatedAt = nowIso();
    void store.save(lr.stored);
    try {
      deps.onChanged();
    } catch (err) {
      deps.log('a workflow change could not be announced', err);
    }
  };

  const stateOf = (lr: LiveRun, stepId: string): FlowStepState => {
    const found = lr.stored.run.steps.find((step) => step.stepId === stepId);
    if (found === undefined) throw new Error(`no state for step ${stepId}`);
    return found;
  };
  const dataOf = (lr: LiveRun, stepId: string): StoredStep => (lr.stored.data[stepId] ??= {});

  const elapsedMs = (lr: LiveRun): number => lr.stored.activeMs + Math.max(0, deps.timers.now() - lr.startedMs);

  const refreshUsage = (lr: LiveRun): void => {
    try {
      const totals = deps.meter.totals({ taskId: lr.stored.taskId });
      lr.stored.run.tokens = totals.input + totals.output;
      if (totals.costUsd !== undefined) lr.stored.run.costUsd = totals.costUsd;
    } catch (err) {
      deps.log('workflow usage could not be read', err);
    }
  };

  const hitLimit = (lr: LiveRun, name: string, message: string): { kind: 'budget'; message: string } => {
    lr.limit ??= { name, message };
    return { kind: 'budget', message: lr.limit.message };
  };

  /**
   * The one gate every turn passes before it starts. Null means it may start;
   * the caller counts it in the same breath, so two turns can never both pass
   * on the last place.
   */
  const gate = (lr: LiveRun, botId: string): { kind: 'budget' | 'stopped'; message: string } | null => {
    const budget = lr.stored.run.definition.budget;
    if (lr.controller.signal.aborted) return lr.stopKind === 'budget' && lr.limit !== undefined ? { kind: 'budget', message: lr.limit.message } : { kind: 'stopped', message: 'Stopped.' };
    if (lr.limit !== undefined) return { kind: 'budget', message: lr.limit.message };
    if (lr.stored.run.agentRuns >= budget.maxAgentRuns) {
      return hitLimit(lr, 'maxAgentRuns', `This workflow has started the ${plural(budget.maxAgentRuns, 'turn')} it is allowed, so it stopped.`);
    }
    if (elapsedMs(lr) >= budget.maxMinutes * 60_000) return hitLimit(lr, 'maxMinutes', `This workflow has run for the ${plural(budget.maxMinutes, 'minute')} it is allowed, so it stopped.`);
    let totals: ReturnType<BudgetMeter['totals']>;
    try {
      totals = deps.meter.totals({ taskId: lr.stored.taskId });
    } catch {
      // Spending that cannot be read is not spending that is allowed.
      return hitLimit(lr, 'meter', 'What this workflow has spent could not be read, so it stopped.');
    }
    if (budget.maxTokens !== undefined && totals.input + totals.output >= budget.maxTokens) return hitLimit(lr, 'maxTokens', 'This workflow has used the tokens it is allowed, so it stopped.');
    if (budget.maxCostUsd !== undefined && totals.costUsd !== undefined && totals.costUsd > 0 && totals.costUsd >= budget.maxCostUsd) {
      return hitLimit(lr, 'maxCostUsd', 'This workflow has reached its spending limit, so it stopped.');
    }
    try {
      // The owner's own limits for a task and for the day, on top of the flow's. Room for one more worker is waited for, not refused.
      const verdict = deps.meter.check({ runId: lr.registryRun.id, taskId: lr.stored.taskId, botId, depth: 0, activeWorkers: 0 });
      if (!verdict.allowed) return hitLimit(lr, verdict.limit, verdict.message);
    } catch {
      return hitLimit(lr, 'meter', 'Your limits could not be checked, so this workflow stopped.');
    }
    return null;
  };

  const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      if (signal.aborted || ms <= 0) {
        resolve();
        return;
      }
      const onAbort = (): void => {
        deps.timers.clearTimeout(handle);
        resolve();
      };
      const handle = deps.timers.setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });

  const workerLimit = (): number => {
    try {
      return deps.settings().limits.maxWorkers;
    } catch {
      return 1;
    }
  };

  /** Waits until the registry has room for one more run, so a worker is never refused for want of a place. */
  const roomForWorker = async (lr: LiveRun): Promise<void> => {
    while (!lr.controller.signal.aborted) {
      let busy: number;
      try {
        busy = deps.runs.activeWorkers();
      } catch {
        return;
      }
      if (busy < workerLimit()) return;
      await sleep(SLOT_POLL_MS, lr.controller.signal);
    }
  };

  /** One turn of one bot. Every turn a flow starts goes through here or through the goal loop's twin below. */
  const worker = async (
    lr: LiveRun,
    spec: { stepId: string; botId: string; sessionId: string; text: string; tools?: string[]; guard?: AgentTurnRequest['persistentGuard'] },
  ): Promise<WorkerResult> => {
    await roomForWorker(lr);
    const refused = gate(lr, spec.botId);
    if (refused !== null) return { kind: refused.kind, text: '', message: refused.message };
    // Counted now, before the turn runs: a turn that fails or is stopped was still started.
    lr.stored.run.agentRuns += 1;
    stateOf(lr, spec.stepId).agentRuns += 1;
    persist(lr);

    let queued = false;
    let result: TurnResult;
    try {
      result = await deps.runTurn(turnRequest(lr, spec), lr.controller.signal, (event) => {
        if (isQueuedApproval(event)) queued = true;
      });
    } catch (err) {
      refreshUsage(lr);
      if (lr.controller.signal.aborted) return afterAbort(lr);
      deps.log('a workflow turn could not be run', err);
      return { kind: 'failed', text: '', message: `The turn could not be run: ${errorText(err)}` };
    }
    refreshUsage(lr);
    const text = result.finalText;
    if (lr.controller.signal.aborted) return { ...afterAbort(lr), text, result };
    if (result.exit === 'budget_stop') {
      const hit = hitLimit(lr, 'task', 'A spending or token limit was reached, so this workflow stopped.');
      return { kind: 'budget', text, message: hit.message, result };
    }
    if (result.outcome === 'stopped') return { kind: 'stopped', text, message: 'Stopped.', result };
    if (queued) return { kind: 'waiting', text, message: WAITING_MESSAGE, result };
    if (result.outcome === 'error') return { kind: 'failed', text, message: MODEL_FAILED, result };
    if (result.outcome === 'paused') return { kind: 'cut-short', text, message: RAN_OUT, result };
    return { kind: 'done', text, message: '', result };
  };

  const afterAbort = (lr: LiveRun): WorkerResult =>
    lr.stopKind === 'budget' && lr.limit !== undefined ? { kind: 'budget', text: '', message: lr.limit.message } : { kind: 'stopped', text: '', message: 'Stopped.' };

  /**
   * What a turn is asked with. Only what narrows: the step's tool names (the loop intersects them with the bot's own
   * list), no attendance, no model, no budget of its own. Workers are top-level tasks of the flow, so `depth` is one
   * above the flow's own run and a worker may hand work on exactly as far as its bot may in a chat; they share the
   * flow's task id, so the meter adds the whole run up as one task.
   */
  const turnRequest = (
    lr: LiveRun,
    spec: { botId: string; sessionId: string; text: string; tools?: string[]; guard?: AgentTurnRequest['persistentGuard'] },
  ): AgentTurnRequest => ({
    turnId: `flow-${lr.stored.run.runId}-${randomBytes(6).toString('hex')}`,
    sessionId: spec.sessionId,
    runKind: 'workflow',
    botId: spec.botId,
    input: { text: spec.text },
    unattended: true,
    parent: { runId: lr.registryRun.id, depth: lr.registryRun.depth - 1, taskId: lr.stored.taskId },
    ...(spec.tools !== undefined ? { toolNames: [...spec.tools] } : {}),
    ...(spec.guard !== undefined ? { persistentGuard: spec.guard } : {}),
  });

  const sessionFor = (lr: LiveRun, stepId: string, suffix = ''): string => `flow-${lr.stored.run.runId}-${stepId}${suffix}`.slice(0, 64);

  const promptData = (lr: LiveRun, item?: string): { item?: string; input?: string; steps: Map<string, string> } => {
    const steps = new Map<string, string>();
    for (const step of lr.stored.run.definition.steps) {
      const output = lr.stored.data[step.id]?.output;
      if (output !== undefined) steps.set(step.id, output);
    }
    return { steps, ...(item !== undefined ? { item } : {}), ...(lr.stored.run.input !== undefined ? { input: lr.stored.run.input } : {}) };
  };

  // -------------------------------------------------------------------------
  // Checks
  // -------------------------------------------------------------------------

  let reviewSeq = 0;
  const runCheck = (lr: LiveRun, stepId: string, botId: string, check: FlowCheck, subject: string): Promise<CheckOutcome> =>
    evaluateCheck(check, subject, {
      botId,
      signal: lr.controller.signal,
      fileExists: async (bot, path) => pathExists(await deps.policy(bot).catch(() => null), path),
      command: async (bot, command, signal) => {
        const policy = await deps.policy(bot).catch(() => null);
        if (policy === null) return { kind: 'failed', detail: 'This bot no longer exists.' };
        let answer: Awaited<ReturnType<FlowRuntimeDeps['runCommand']>>;
        try {
          answer = await deps.runCommand(bot, { shell: process.platform === 'win32' ? 'powershell' : 'sh', command, cwd: policy.workspaceRoot, timeoutMs: Math.min(COMMAND_CHECK_TIMEOUT_MS, policy.limits.maxTimeoutMs) }, signal);
        } catch (err) {
          return signal.aborted ? { kind: 'stopped', detail: 'Stopped.' } : { kind: 'failed', detail: `The command could not be run: ${errorText(err)}` };
        }
        if (!answer.ok) return answer.waiting === true ? { kind: 'waiting', detail: WAITING_MESSAGE } : { kind: 'failed', detail: answer.message };
        const result = answer.result;
        if (result.cancelled && signal.aborted) return { kind: 'stopped', detail: 'Stopped.' };
        if (result.exitCode === 0 && !result.timedOut) return { kind: 'passed', detail: '' };
        const said = `${result.stdout}\n${result.stderr}`.trim();
        return { kind: 'failed', detail: said === '' ? (result.timedOut ? 'The command took too long.' : 'The command did not succeed.') : said.slice(-4000) };
      },
      reviewer: async (reviewer, question, text) => {
        // A new conversation every time: the reviewer judges this result and has no earlier answer of its own to defend.
        // It is given no tools: its whole task is to read what is in front of it and answer one question.
        reviewSeq += 1;
        const asked = await worker(lr, { stepId, botId: reviewer, sessionId: sessionFor(lr, stepId, `-rv${reviewSeq}-${randomBytes(2).toString('hex')}`), text: reviewerPrompt(question, text), tools: [] });
        if (asked.kind === 'budget' || asked.kind === 'stopped' || asked.kind === 'waiting') return { kind: asked.kind, detail: asked.message };
        if (asked.kind === 'failed') return { kind: 'failed', detail: `The reviewer could not answer. ${asked.message}` };
        // Read for one word. Whatever else it says is shown to the owner and does nothing.
        const verdict = parseVerdict(asked.text);
        return { kind: verdict.passed ? 'passed' : 'failed', detail: verdict.detail };
      },
    });

  // -------------------------------------------------------------------------
  // Steps
  // -------------------------------------------------------------------------

  const begin = (lr: LiveRun, stepId: string): FlowStepState => {
    const state = stateOf(lr, stepId);
    state.status = 'running';
    state.startedAt ??= nowIso();
    delete state.finishedAt;
    delete state.message;
    persist(lr);
    return state;
  };

  const settle = (lr: LiveRun, stepId: string, end: StepEnd, output?: string): StepEnd => {
    const state = stateOf(lr, stepId);
    if (output !== undefined) {
      dataOf(lr, stepId).output = cut(output, MAX_STEP_OUTPUT_CHARS);
      if (output.trim() !== '') state.preview = cut(output.trim(), PREVIEW_CHARS);
    }
    // 'waiting' is also what a step that has not begun reads; the message says which it is.
    state.status = end.kind === 'ok' ? 'passed' : end.kind === 'failed' ? 'failed' : end.kind === 'waiting' ? 'waiting' : 'stopped';
    if (end.kind !== 'ok') state.message = end.message;
    state.finishedAt = nowIso();
    persist(lr);
    return end;
  };

  const fromWorker = (asked: WorkerResult): StepEnd => {
    if (asked.kind === 'done') return { kind: 'ok' };
    if (asked.kind === 'cut-short') return { kind: 'failed', message: asked.message };
    return { kind: asked.kind, message: asked.message };
  };

  const runAsk = async (lr: LiveRun, step: Extract<FlowStep, { kind: 'ask' }>): Promise<StepEnd> => {
    begin(lr, step.id);
    const data = dataOf(lr, step.id);
    const base = fillPrompt(step.prompt, promptData(lr));
    const asked = await worker(lr, {
      stepId: step.id,
      botId: step.botId,
      sessionId: sessionFor(lr, step.id),
      text: data.retry !== undefined ? `${base}\n\n${retryNote(data.retry)}` : base,
      ...(step.tools !== undefined ? { tools: step.tools } : {}),
      // A step that is sent back keeps its detector, so "the same failing call once per try" is seen.
      guard: {
        ...(data.guard !== undefined ? { saved: data.guard } : {}),
        save: (state) => {
          data.guard = state;
        },
      },
    });
    return settle(lr, step.id, fromWorker(asked), asked.text);
  };

  const combined = (items: readonly StoredItem[]): string =>
    items
      .filter((item) => item.status === 'done' && item.output !== undefined)
      .map((item) => `${item.item}\n${item.output ?? ''}`)
      .join('\n\n');

  const countItems = (lr: LiveRun, stepId: string): void => {
    const items = dataOf(lr, stepId).items ?? [];
    stateOf(lr, stepId).items = { total: items.length, done: items.filter((item) => item.status === 'done').length, failed: items.filter((item) => item.status === 'failed').length };
  };

  const runEach = async (lr: LiveRun, step: Extract<FlowStep, { kind: 'each' }>): Promise<StepEnd> => {
    begin(lr, step.id);
    const data = dataOf(lr, step.id);
    if (data.items === undefined) {
      const found = await resolveItems(step.over, step.botId, step.maxItems, { policy: (botId) => deps.policy(botId).catch(() => null), stepOutput: (id) => lr.stored.data[id]?.output });
      if (lr.controller.signal.aborted) return settle(lr, step.id, afterAbortEnd(lr));
      if (!found.ok) return settle(lr, step.id, { kind: 'failed', message: found.message });
      // The list is fixed here, once. A resumed run works through this list and does not look again.
      data.items = found.items.map((item) => ({ item, status: 'todo' as const }));
    }
    const items = data.items;
    // An item that was waiting for a yes is done again now that the owner has answered; a finished one never is.
    for (const item of items) if (item.status === 'waiting') item.status = 'todo';
    countItems(lr, step.id);
    persist(lr);
    if (items.length === 0) {
      stateOf(lr, step.id).message = 'There was nothing to do.';
      return settle(lr, step.id, { kind: 'ok' }, '');
    }

    const todo = items.map((item, index) => ({ item, index })).filter((entry) => entry.item.status === 'todo');
    // Never above the step's own number, the flow's, or the places the owner allows less the one the flow holds.
    const width = Math.max(1, Math.min(step.maxParallel, lr.stored.run.definition.budget.maxParallel, workerLimit() - 1, todo.length));
    let next = 0;
    let halted: StepEnd | null = null;

    const lane = async (): Promise<void> => {
      while (halted === null) {
        const entry = todo[next];
        if (entry === undefined) return;
        next += 1;
        const { item, index } = entry;
        const base = fillPrompt(step.prompt, promptData(lr, item.item), { alwaysItem: true });
        const asked = await worker(lr, {
          stepId: step.id,
          botId: step.botId,
          sessionId: sessionFor(lr, step.id, `-i${index + 1}`),
          text: item.retry !== undefined ? `${base}\n\n${retryNote(item.retry)}` : base,
          ...(step.tools !== undefined ? { tools: step.tools } : {}),
        });
        if (asked.kind === 'budget' || asked.kind === 'stopped') {
          // The item is left as it was: it was not done, and it is what a resumed run takes up.
          halted ??= { kind: asked.kind, message: asked.message };
          return;
        }
        if (asked.text !== '') item.output = cut(asked.text, MAX_ITEM_OUTPUT_CHARS);
        if (asked.kind === 'done') {
          item.status = 'done';
          delete item.message;
          delete item.retry;
        } else {
          item.status = asked.kind === 'waiting' ? 'waiting' : 'failed';
          item.message = asked.message;
        }
        countItems(lr, step.id);
        persist(lr);
      }
    };
    await Promise.all(Array.from({ length: width }, () => lane()));

    countItems(lr, step.id);
    const output = combined(items);
    if (halted !== null) return settle(lr, step.id, halted, output);
    const waiting = items.filter((item) => item.status === 'waiting').length;
    if (waiting > 0) return settle(lr, step.id, { kind: 'waiting', message: `${plural(waiting, 'item is', 'items are')} waiting for your OK in Approvals. Answer there, then press Resume.` }, output);
    const done = items.filter((item) => item.status === 'done').length;
    if (done === 0) return settle(lr, step.id, { kind: 'failed', message: 'None of the items could be done.' }, output);
    const failed = items.length - done;
    if (failed > 0) stateOf(lr, step.id).message = `${plural(failed, 'item')} could not be done.`;
    return settle(lr, step.id, { kind: 'ok' }, output);
  };

  const afterAbortEnd = (lr: LiveRun): StepEnd => {
    const how = afterAbort(lr);
    return { kind: how.kind === 'budget' ? 'budget' : 'stopped', message: how.message };
  };

  const runUntil = async (lr: LiveRun, step: Extract<FlowStep, { kind: 'until' }>): Promise<StepEnd> => {
    const state = begin(lr, step.id);
    const data = dataOf(lr, step.id);
    const sessionId = sessionFor(lr, step.id);
    let refusal: { kind: 'budget' | 'stopped'; message: string } | null = null;
    let blocked: CheckOutcome | null = null;
    let queued = false;
    const check = step.check;

    const loop = await runGoalLoop({
      botId: step.botId,
      sessionId,
      goal: fillPrompt(step.goal, promptData(lr)),
      maxTurns: step.maxTurns,
      noProgressLimit: step.noProgressLimit,
      signal: lr.controller.signal,
      ...(data.guard !== undefined ? { savedGuard: data.guard } : {}),
      ...((state.turns ?? 0) > 0 ? { resumeFrom: { turns: state.turns ?? 0, idle: data.idle ?? 0, ...(data.loopStatus !== undefined ? { status: data.loopStatus } : {}) } } : {}),
      mayStartTurn: () => {
        if (blocked !== null) return false;
        refusal = gate(lr, step.botId);
        return refusal === null;
      },
      waitingForOwner: () => queued,
      runTurn: async (request, signal) => {
        await roomForWorker(lr);
        lr.stored.run.agentRuns += 1;
        state.agentRuns += 1;
        state.turns = request.turn;
        persist(lr);
        queued = false;
        try {
          return await deps.runTurn(turnRequest(lr, { botId: step.botId, sessionId, text: 'text' in request.input ? request.input.text : '', ...(request.persistentGuard !== undefined ? { guard: request.persistentGuard } : {}) }), signal, (event) => {
            if (isQueuedApproval(event)) queued = true;
          });
        } finally {
          refreshUsage(lr);
        }
      },
      ...(check !== undefined
        ? {
            check: async (result: TurnResult) => {
              const outcome = await runCheck(lr, step.id, step.botId, check, result.finalText);
              if (outcome.kind === 'passed') return { passed: true, detail: outcome.detail };
              // A check that could not go ahead ends the loop at its next start; it is not a failed check.
              if (outcome.kind !== 'failed') blocked = outcome;
              return { passed: false, detail: outcome.detail };
            },
          }
        : {}),
      onTurn: (at) => {
        data.guard = at.guard;
        data.idle = at.idle;
        data.loopStatus = at.status;
        state.turns = at.turn;
        if (at.lastText.trim() !== '') state.preview = cut(at.lastText.trim(), PREVIEW_CHARS);
        persist(lr);
      },
    });

    if (loop.guard !== undefined) data.guard = loop.guard;
    if (loop.idle !== undefined) data.idle = loop.idle;
    state.turns = loop.turns;
    const stoppedBy = blocked as CheckOutcome | null;
    const gated = refusal as { kind: 'budget' | 'stopped'; message: string } | null;
    let end: StepEnd;
    if (lr.controller.signal.aborted) end = afterAbortEnd(lr);
    else if (stoppedBy !== null && stoppedBy.kind !== 'passed' && stoppedBy.kind !== 'failed') end = { kind: stoppedBy.kind, message: stoppedBy.kind === 'waiting' ? WAITING_MESSAGE : stoppedBy.detail };
    else if (loop.status === 'passed') end = { kind: 'ok' };
    else if (loop.status === 'budget') {
      end = { kind: 'budget', message: gated?.message ?? hitLimit(lr, 'task', 'A spending or token limit was reached, so this workflow stopped.').message };
    } else if (loop.status === 'stopped') end = { kind: 'stopped', message: 'Stopped.' };
    else if (loop.status === 'waiting') end = { kind: 'waiting', message: WAITING_MESSAGE };
    // Out of turns, nothing changing, or a turn that could not be run: each is said in its own words.
    else end = { kind: 'failed', message: loop.message };
    if (end.kind === 'ok') state.message = loop.message;
    return settle(lr, step.id, end, loop.finalText);
  };

  const retryWait = (attempt: number): number => deps.retryDelayMs ?? Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1));

  const runTarget = (lr: LiveRun, target: FlowStep): Promise<StepEnd> => {
    if (target.kind === 'ask') return runAsk(lr, target);
    if (target.kind === 'each') return runEach(lr, target);
    if (target.kind === 'until') return runUntil(lr, target);
    return Promise.resolve({ kind: 'failed', message: 'This step has no result to check.' });
  };

  const runVerify = async (lr: LiveRun, step: Extract<FlowStep, { kind: 'verify' }>): Promise<StepEnd> => {
    const state = begin(lr, step.id);
    const data = dataOf(lr, step.id);
    const target = lr.stored.run.definition.steps.find((other) => other.id === step.of);
    if (target === undefined || (target.kind !== 'ask' && target.kind !== 'each' && target.kind !== 'until')) return settle(lr, step.id, { kind: 'failed', message: 'The step this checks has no result.' });
    const targetData = dataOf(lr, target.id);
    const check = step.check;

    for (;;) {
      // On a fan-out step a check of the text is made on each finished item by itself, so one bad item is found and named.
      let outcome: CheckOutcome;
      let failing: StoredItem[] = [];
      if (target.kind === 'each' && checksText(check) && (targetData.items ?? []).some((item) => item.status === 'done')) {
        const textCheck = check as Parameters<typeof checkText>[0];
        const details: string[] = [];
        for (const item of targetData.items ?? []) {
          if (item.status !== 'done') continue;
          const verdict = checkText(textCheck, item.output ?? '');
          if (!verdict.passed) {
            failing.push(item);
            if (details.length < 5) details.push(`${item.item.slice(0, 80)}: ${verdict.detail}`);
          }
        }
        outcome = failing.length === 0 ? { kind: 'passed', detail: '' } : { kind: 'failed', detail: `${plural(failing.length, 'item')} did not pass. ${details.join(' ')}` };
      } else {
        failing = [];
        outcome = await runCheck(lr, step.id, target.botId, check, targetData.output ?? '');
      }
      if (lr.controller.signal.aborted) return settle(lr, step.id, afterAbortEnd(lr));

      if (outcome.kind === 'passed') {
        if (outcome.detail !== '') state.preview = cut(outcome.detail, PREVIEW_CHARS);
        return settle(lr, step.id, { kind: 'ok' });
      }
      if (outcome.kind !== 'failed') return settle(lr, step.id, { kind: outcome.kind, message: outcome.kind === 'waiting' ? WAITING_MESSAGE : outcome.detail });

      // A reviewer's reason is a model's words: kept short, shown to the owner, and never acted on.
      const detail = cut(outcome.detail, 1000);
      state.preview = cut(detail, PREVIEW_CHARS);
      const attempts = data.attempts ?? 0;
      if (step.onFail === 'retry' && attempts < step.retries) {
        data.attempts = attempts + 1;
        state.message = `The check did not pass. Trying again (${data.attempts} of ${step.retries}).`;
        persist(lr);
        await sleep(retryWait(data.attempts), lr.controller.signal);
        if (lr.controller.signal.aborted) return settle(lr, step.id, afterAbortEnd(lr));
        if (target.kind === 'each' && failing.length > 0) {
          for (const item of failing) {
            item.status = 'todo';
            item.retry = detail;
          }
        } else if (target.kind === 'until') {
          // More turns of the same loop, told what the check said; its turns so far still count.
          targetData.loopStatus = retryNote(detail);
        } else {
          targetData.retry = detail;
          if (target.kind === 'each') for (const item of targetData.items ?? []) if (item.status === 'done') Object.assign(item, { status: 'todo', retry: detail });
        }
        const again = await runTarget(lr, target);
        if (again.kind !== 'ok') return settle(lr, step.id, again.kind === 'failed' ? { kind: 'failed', message: `The step could not be done again. ${again.message}` } : again);
        state.status = 'running';
        continue;
      }

      const message = `The check did not pass. ${detail}`.trim();
      if (step.onFail === 'continue') {
        // The run goes on and the failure stays on the record: items that failed the check count as failed.
        for (const item of failing) {
          item.status = 'failed';
          item.message = 'Did not pass the check.';
        }
        if (failing.length > 0) {
          countItems(lr, target.id);
          targetData.output = cut(combined(targetData.items ?? []), MAX_STEP_OUTPUT_CHARS);
        }
        data.settled = true;
        state.status = 'failed';
        state.message = message;
        state.finishedAt = nowIso();
        persist(lr);
        return { kind: 'ok' };
      }
      return settle(lr, step.id, { kind: 'failed', message });
    }
  };

  const runReport = async (lr: LiveRun, step: Extract<FlowStep, { kind: 'report' }>): Promise<StepEnd> => {
    const state = begin(lr, step.id);
    const own = appSummary(lr.stored.run, 'finished').replace(/^- .*: not finished$/m, '').replace(/\n{2,}/g, '\n');
    if (step.botId === undefined) {
      lr.stored.run.report = own;
      return settle(lr, step.id, { kind: 'ok' }, own);
    }
    const asked = await worker(lr, { stepId: step.id, botId: step.botId, sessionId: sessionFor(lr, step.id), text: reportPrompt(step.prompt ?? DEFAULT_REPORT_PROMPT, own, promptData(lr)), tools: [] });
    if (asked.kind === 'budget' || asked.kind === 'stopped') return settle(lr, step.id, { kind: asked.kind, message: asked.message });
    if ((asked.kind === 'done' || asked.kind === 'waiting') && asked.text.trim() !== '') {
      lr.stored.run.report = cut(asked.text, MAX_STEP_OUTPUT_CHARS);
      return settle(lr, step.id, { kind: 'ok' }, asked.text);
    }
    // The owner still gets a summary: the app's own, which needs no model.
    lr.stored.run.report = own;
    state.message = 'The bot could not write the summary, so the app wrote it.';
    return settle(lr, step.id, { kind: 'ok' }, own);
  };

  const runStep = (lr: LiveRun, step: FlowStep): Promise<StepEnd> => {
    switch (step.kind) {
      case 'ask':
        return runAsk(lr, step);
      case 'each':
        return runEach(lr, step);
      case 'until':
        return runUntil(lr, step);
      case 'verify':
        return runVerify(lr, step);
      case 'report':
        return runReport(lr, step);
    }
  };

  // -------------------------------------------------------------------------
  // A run from start to rest
  // -------------------------------------------------------------------------

  const finish = (lr: LiveRun, ended: FlowEndKind, message?: string): void => {
    const run = lr.stored.run;
    if (lr.timer !== undefined) deps.timers.clearTimeout(lr.timer);
    lr.stored.activeMs = elapsedMs(lr);
    lr.stored.ended = ended;
    if (lr.limit !== undefined && ended === 'budget') lr.stored.limit = lr.limit.name;
    else delete lr.stored.limit;
    for (const step of run.steps) if (step.status === 'running') step.status = 'stopped';
    run.state = ended === 'waiting' ? 'paused' : ended;
    if (message !== undefined && message !== '') run.message = message;
    else delete run.message;
    refreshUsage(lr);
    // What was done is always said, however the run ended. A bot's own summary is kept only for a run that finished.
    if (ended !== 'finished' || run.report === undefined) run.report = appSummary(run, ended, message);
    run.resumable = false;
    live.delete(run.runId);
    rested.set(run.runId, lr.stored);
    if (rested.size > MAX_KEPT_RUNS) rested.delete(rested.keys().next().value ?? '');
    try {
      lr.registryRun.end();
    } catch (err) {
      deps.log('a workflow run could not be closed', err);
    }
    run.updatedAt = nowIso();
    void store.save(lr.stored);
    audit({ runId: lr.registryRun.id, action: 'flow.end', status: ended, resource: run.flowId, detail: `turns ${run.agentRuns}` });
    try {
      deps.onChanged();
    } catch (err) {
      deps.log('a workflow change could not be announced', err);
    }
  };

  const execute = async (lr: LiveRun): Promise<void> => {
    try {
      for (const step of lr.stored.run.definition.steps) {
        const state = stateOf(lr, step.id);
        // What a run already has is not done again: a passed step, and a failed check it was told to carry on past.
        if (state.status === 'passed' || state.status === 'skipped' || lr.stored.data[step.id]?.settled === true) continue;
        if (lr.controller.signal.aborted) {
          const end = afterAbortEnd(lr);
          return finish(lr, lr.stopKind === 'closing' ? 'interrupted' : end.kind === 'budget' ? 'budget' : 'stopped', lr.stopKind === 'closing' ? INTERRUPTED_MESSAGE : end.kind === 'budget' ? end.message : 'You stopped this.');
        }
        const end = await runStep(lr, step);
        if (end.kind === 'ok') continue;
        if (lr.stopKind === 'closing') return finish(lr, 'interrupted', INTERRUPTED_MESSAGE);
        if (end.kind === 'stopped') return finish(lr, 'stopped', 'You stopped this.');
        if (end.kind === 'budget') return finish(lr, 'budget', end.message);
        if (end.kind === 'waiting') return finish(lr, 'waiting', end.message);
        return finish(lr, 'failed', `Step "${step.id}" failed. ${end.message}`.trim());
      }
      finish(lr, 'finished');
    } catch (err) {
      // A fault in the runtime itself: the run ends as failed and says so; it is never left looking as if it runs.
      deps.log('a workflow run failed unexpectedly', err);
      if (live.has(lr.stored.run.runId)) finish(lr, lr.stopKind === 'closing' ? 'interrupted' : 'failed', lr.stopKind === 'closing' ? INTERRUPTED_MESSAGE : 'Something went wrong inside the app while running this workflow.');
    }
  };

  const launch = (stored: StoredRun): FlowStartResult => {
    const flow = stored.run.definition;
    const firstBot = flow.steps.map((step) => ('botId' in step ? step.botId : undefined)).find((id) => id !== undefined);
    const bot = (firstBot !== undefined ? deps.roster.get(firstBot) : undefined) ?? deps.roster.defaultBot();
    // The flow holds one place itself, so with a single place no worker could ever start.
    if (workerLimit() < 2) return { ok: false, message: 'Workflows need room for at least two tasks at once. Raise "tasks at once" in your limits.' };
    let registryRun: Run;
    try {
      // The flow's own place in the list of what is running: Stop on it, or closing the app, reaches every worker.
      registryRun = deps.runs.start({ kind: 'workflow', botId: bot.id, botName: bot.name, sessionId: `flow-${stored.run.runId}`, title: `Workflow: ${flow.name}`, taskId: stored.taskId });
    } catch (err) {
      if (err instanceof RunRefusedError) return { ok: false, message: err.message };
      deps.log('a workflow could not be started', err);
      return { ok: false, message: 'This workflow could not be started.' };
    }
    stored.taskId = registryRun.taskId;
    const controller = new AbortController();
    const lr: LiveRun = { stored, controller, registryRun, startedMs: deps.timers.now(), done: Promise.resolve() };
    registryRun.signal.addEventListener(
      'abort',
      () => {
        lr.stopKind ??= closing || stoppedByAppClosing(registryRun.signal) ? 'closing' : 'owner';
        controller.abort();
      },
      { once: true },
    );
    // Time is a limit like any other, and the one a stuck worker cannot outwait.
    const left = flow.budget.maxMinutes * 60_000 - stored.activeMs;
    lr.timer = deps.timers.setTimeout(
      () => {
        if (!live.has(stored.run.runId) || controller.signal.aborted) return;
        hitLimit(lr, 'maxMinutes', `This workflow has run for the ${plural(flow.budget.maxMinutes, 'minute')} it is allowed, so it stopped.`);
        lr.stopKind = 'budget';
        controller.abort();
      },
      Math.max(0, left),
    );
    (lr.timer as { unref?: () => void } | undefined)?.unref?.();

    stored.run.state = 'running';
    delete stored.run.message;
    delete stored.ended;
    delete stored.limit;
    stored.run.resumable = false;
    live.set(stored.run.runId, lr);
    persist(lr);
    lr.done = execute(lr);
    return { ok: true, runId: stored.run.runId };
  };

  const findFlow = (flowId: string): FlowDefinition | undefined => deps.settings().flows.find((flow) => flow.id === flowId);
  const botExists = (botId: string): boolean => deps.roster.get(botId) !== undefined;

  return {
    async runs() {
      // What is running is read from memory: its file may be a moment behind.
      const byId = new Map((await store.list()).map((stored) => [stored.run.runId, stored]));
      for (const [runId, stored] of rested) if (byId.has(runId)) byId.set(runId, stored);
      for (const lr of live.values()) byId.set(lr.stored.run.runId, lr.stored);
      const all = [...byId.values()].map(publicRun);
      all.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
      return all.map(({ runId, flowId, flowName, state, startedAt, updatedAt, agentRuns, maxAgentRuns, message }) => ({
        runId,
        flowId,
        flowName,
        state,
        startedAt,
        updatedAt,
        agentRuns,
        maxAgentRuns,
        ...(message !== undefined ? { message } : {}),
      }));
    },

    async read(runId) {
      const running = live.get(runId);
      if (running !== undefined) return publicRun(running.stored);
      const stored = await loadStored(runId);
      return stored === null ? null : publicRun(stored);
    },

    async estimate(flowId) {
      const flow = findFlow(flowId);
      if (flow === undefined) return { agentRuns: { min: 0, max: 0 }, note: 'This workflow no longer exists.' };
      const problem = flowProblem(flow, botExists);
      if (problem !== null) return { agentRuns: { min: 0, max: 0 }, note: problem };
      return estimateFlow(flow, { policy: (botId) => deps.policy(botId).catch(() => null), stepOutput: () => undefined });
    },

    async start(flowId, input) {
      if (closing) return { ok: false, message: 'The app is closing.' };
      const flow = findFlow(flowId);
      if (flow === undefined) return { ok: false, message: 'This workflow no longer exists.' };
      if (!flow.enabled) return { ok: false, message: 'This workflow is switched off.' };
      const problem = flowProblem(flow, botExists);
      if (problem !== null) return { ok: false, message: problem };
      if ([...live.values()].some((lr) => lr.stored.run.flowId === flowId)) return { ok: false, message: 'This workflow is already running.' };
      if (live.size >= MAX_LIVE_FLOWS) return { ok: false, message: `${MAX_LIVE_FLOWS} workflows are running already. Wait for one to finish.` };

      await store.prune(MAX_KEPT_RUNS - 1, (id) => live.has(id));
      const runId = randomBytes(6).toString('hex');
      const at = nowIso();
      const typed = input?.trim() ?? '';
      const stored: StoredRun = {
        version: 1,
        taskId: `task-flow-${runId}`,
        activeMs: 0,
        data: {},
        run: {
          runId,
          flowId: flow.id,
          flowName: flow.name,
          state: 'running',
          startedAt: at,
          updatedAt: at,
          agentRuns: 0,
          maxAgentRuns: flow.budget.maxAgentRuns,
          // A copy: the run keeps the flow as it was when it started, whatever is edited afterwards.
          definition: structuredClone(flow),
          ...(typed !== '' ? { input: typed.slice(0, 20_000) } : {}),
          steps: flow.steps.map((step) => ({ stepId: step.id, kind: step.kind, status: 'waiting' as const, agentRuns: 0 })),
          tokens: 0,
          resumable: false,
        },
      };
      const started = launch(stored);
      if (started.ok) audit({ action: 'flow.start', status: 'started', resource: flow.id, detail: `steps ${flow.steps.length}` });
      return started;
    },

    stop(runId) {
      const lr = live.get(runId);
      if (lr === undefined || lr.controller.signal.aborted) return false;
      lr.stopKind = 'owner';
      audit({ runId: lr.registryRun.id, action: 'flow.stop', status: 'requested', resource: lr.stored.run.flowId });
      // Through the registry, so every worker the flow started stops with it; then directly, in case the registry is gone.
      try {
        deps.runs.stop(lr.registryRun.id, 'Stopped.');
      } catch (err) {
        deps.log('a workflow could not be stopped through the run list', err);
      }
      lr.controller.abort();
      return true;
    },

    async resume(runId) {
      if (closing) return { ok: false, message: 'The app is closing.' };
      if (!RUN_ID_PATTERN.test(runId)) return { ok: false, message: 'There is no such run.' };
      if (live.has(runId)) return { ok: false, message: 'This is already running.' };
      const stored = await loadStored(runId);
      if (stored === null) return { ok: false, message: 'There is no such run.' };
      if (!canResume(stored)) return { ok: false, message: 'This run cannot be carried on. Start the workflow again.' };
      const problem = flowProblem(stored.run.definition, botExists);
      if (problem !== null) return { ok: false, message: problem };
      if ([...live.values()].some((lr) => lr.stored.run.flowId === stored.run.flowId)) return { ok: false, message: 'This workflow is already running.' };
      if (live.size >= MAX_LIVE_FLOWS) return { ok: false, message: `${MAX_LIVE_FLOWS} workflows are running already. Wait for one to finish.` };
      // What was under way when it stopped is taken up again; what had finished stays finished.
      for (const step of stored.run.steps) {
        if (step.status !== 'passed' && step.status !== 'skipped' && stored.data[step.stepId]?.settled !== true) {
          step.status = 'waiting';
          delete step.message;
        }
      }
      delete stored.run.report;
      const started = launch(stored);
      if (started.ok) audit({ action: 'flow.resume', status: 'started', resource: stored.run.flowId });
      return started;
    },

    async shutdown() {
      closing = true;
      const running = [...live.values()];
      for (const lr of running) {
        lr.stopKind ??= 'closing';
        lr.controller.abort();
      }
      // Bounded: a worker that ignores its signal must not hold up quitting. A run that has not come to rest by then
      // is still 'running' in its file, which is exactly what the next start lists as cut off.
      let timer: unknown;
      await Promise.race([
        Promise.all(running.map((lr) => lr.done.catch(() => undefined))),
        new Promise<void>((resolve) => {
          timer = deps.timers.setTimeout(resolve, SHUTDOWN_WAIT_MS);
        }),
      ]);
      deps.timers.clearTimeout(timer);
      await store.flush();
    },
  };
}
