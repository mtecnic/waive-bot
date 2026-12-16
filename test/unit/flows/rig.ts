/**
 * A workflow runtime wired to stand-ins: a scripted `runTurn`, the real run
 * registry, a meter that reports what the test tells it to, and a real
 * folder for the bot's workspace and the run files.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentTurnRequest, BudgetMeter, Roster, TurnResult } from '../../../src/agent-host/contracts';
import { createFlowRuntime } from '../../../src/agent-host/flows/runtime';
import type { FlowRuntime, FlowRuntimeDeps } from '../../../src/agent-host/flows/runtime';
import { parseStoredRun } from '../../../src/agent-host/flows/store';
import type { StoredRun } from '../../../src/agent-host/flows/store';
import { createRunRegistry } from '../../../src/agent-host/runs/runRegistry';
import { REAL_TIMERS } from '../../../src/providers/types';
import { defaultBot } from '../../../src/shared/bots';
import type { BotDefinition } from '../../../src/shared/bots';
import { emptyTotals } from '../../../src/shared/budgets';
import type { BudgetVerdict, UsageTotals } from '../../../src/shared/budgets';
import type { StreamEvent } from '../../../src/shared/events';
import type { FlowRun } from '../../../src/shared/flows';
import type { SandboxPolicy } from '../../../src/shared/sandbox';
import { Settings } from '../../../src/shared/settings';
import { WAIT_MS } from '../../fixtures/waits';

export const done = (text: string, files: string[] = []): TurnResult => ({ exit: 'completed', outcome: 'done', finalText: text, totals: emptyTotals(), filesWritten: files });
export const cutShort = (text: string, files: string[] = []): TurnResult => ({ exit: 'max_iterations_forced_summary', outcome: 'paused', finalText: text, totals: emptyTotals(), filesWritten: files });
export const QUEUED: StreamEvent = { type: 'tool-result', callId: 'c1', name: 'run_command', ok: false, status: 'skipped', summary: 'Waiting in the approvals list; not done' };

export type TurnScript = (request: AgentTurnRequest, signal: AbortSignal, onEvent: (event: StreamEvent) => void) => Promise<TurnResult> | TurnResult;

export interface Rig {
  dir: string;
  workspace: string;
  flows: FlowRuntime;
  requests: AgentTurnRequest[];
  /** The text of every turn that was started, in order. */
  texts(): string[];
  audits: { action: string; status: string }[];
  totals: UsageTotals;
  setVerdict(verdict: BudgetVerdict): void;
  commands: string[];
  registry: ReturnType<typeof createRunRegistry>;
  /** Waits until the run is no longer running and returns it. */
  settled(runId: string): Promise<FlowRun>;
  /** The run's file, once it shows the run at rest. */
  onDisk(runId: string): Promise<StoredRun>;
  /** A second runtime over the same folder, as after the app was closed and opened again. */
  reopened(script?: TurnScript): Rig;
  deps: FlowRuntimeDeps;
}

export interface RigOptions {
  flows: unknown[];
  script: TurnScript;
  bots?: string[];
  limits?: Record<string, unknown>;
  dir?: string;
  workspace?: string;
  command?: FlowRuntimeDeps['runCommand'];
  timers?: FlowRuntimeDeps['timers'];
}

export function policyFor(workspace: string, botId = 'assistant'): SandboxPolicy {
  return {
    botId,
    workspaceRoot: workspace,
    readablePaths: [],
    writablePaths: [],
    deniedPaths: [],
    readOnlyPaths: [],
    scratchDir: join(workspace, '..', 'scratch'),
    stateDir: join(workspace, '..', 'state'),
    network: { mode: 'off' } as SandboxPolicy['network'],
    envAllowlist: [],
    limits: { defaultTimeoutMs: 1000, shellTimeoutMs: 1000, maxTimeoutMs: 5000, maxStdoutBytes: 10_000, maxStderrBytes: 10_000 },
    preset: 'ask' as SandboxPolicy['preset'],
  };
}

export function makeRig(options: RigOptions): Rig {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'waivebot-flows-'));
  const workspace = options.workspace ?? join(dir, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const botIds = options.bots ?? ['assistant', 'reviewer'];
  const bots: BotDefinition[] = botIds.map((id) => ({ ...defaultBot(), id, name: id === 'assistant' ? 'Assistant' : id }));
  const settings = Settings.parse({ bots, flows: options.flows, ...(options.limits !== undefined ? { limits: options.limits } : {}) });
  const roster: Roster = {
    list: () => settings.bots,
    get: (id) => settings.bots.find((bot) => bot.id === id),
    defaultBot: () => settings.bots[0] as BotDefinition,
    allowedTools: () => [],
  };
  const registry = createRunRegistry({ limits: () => settings.limits, onStatus: () => undefined, now: () => new Date() });
  const totals = emptyTotals();
  let verdict: BudgetVerdict = { allowed: true };
  const meter: BudgetMeter = {
    check: () => verdict,
    record: () => undefined,
    totals: () => totals,
    snapshot: () => {
      throw new Error('not used');
    },
    summary: () => {
      throw new Error('not used');
    },
  };
  const requests: AgentTurnRequest[] = [];
  const audits: { action: string; status: string }[] = [];
  const commands: string[] = [];
  const deps: FlowRuntimeDeps = {
    dir: join(dir, 'flows'),
    settings: () => settings,
    roster,
    runs: registry,
    meter,
    runTurn: async (request, signal, onEvent) => {
      requests.push(request);
      return options.script(request, signal, onEvent ?? (() => undefined));
    },
    policy: (botId) => Promise.resolve(roster.get(botId) === undefined ? null : policyFor(workspace, botId)),
    runCommand:
      options.command ??
      ((_botId, request) => {
        commands.push(request.command);
        return Promise.resolve({ ok: true, result: { exitCode: 0, stdout: '', stderr: '', truncated: false, timedOut: false, cancelled: false, durationMs: 1 } });
      }),
    audit: (entry) => void audits.push({ action: entry.action, status: entry.status }),
    onChanged: () => undefined,
    retryDelayMs: 0,
    timers: options.timers ?? REAL_TIMERS,
    now: () => new Date(),
    log: () => undefined,
  };
  const flows = createFlowRuntime(deps);
  const rig: Rig = {
    dir,
    workspace,
    flows,
    requests,
    texts: () => requests.map((request) => ('text' in request.input ? request.input.text : '')),
    audits,
    totals,
    setVerdict: (next) => {
      verdict = next;
    },
    commands,
    registry,
    deps,
    // Both wait by the clock, not by a count of tries: the limit is for a failure, and they return the moment the run rests.
    async settled(runId) {
      for (const deadline = Date.now() + WAIT_MS; ; ) {
        const run = await flows.read(runId);
        if (run !== null && run.state !== 'running') return run;
        if (Date.now() > deadline) throw new Error('the run did not come to rest');
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    },
    async onDisk(runId) {
      for (const deadline = Date.now() + WAIT_MS; ; ) {
        try {
          const found = parseStoredRun(readFileSync(join(dir, 'flows', 'runs', `${runId}.json`), 'utf8'));
          if (found !== null && found.run.state !== 'running') return found;
        } catch {
          // Not written yet.
        }
        if (Date.now() > deadline) throw new Error('the run file did not come to rest');
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    },
    reopened: (script) => makeRig({ ...options, dir, workspace, ...(script !== undefined ? { script } : {}) }),
  };
  return rig;
}

export function file(rig: Rig, rel: string, content: string): void {
  const abs = join(rig.workspace, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
}

export async function started(rig: Rig, flowId: string, input?: string): Promise<string> {
  const result = await rig.flows.start(flowId, input);
  if (!result.ok) throw new Error(`not started: ${result.message}`);
  return result.runId;
}

/** A promise and the function that settles it, for holding a turn open until the test lets it go. */
export function gateway<T>(): { promise: Promise<T>; open(value: T): void } {
  let open: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}
