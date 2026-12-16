/**
 * A rig for goal tests: the real agent loop (driven by the scripted model of
 * the loop harness), the real helper runner, the real budget meter and the
 * real goal service, wired the way the agent host wires them. Only the
 * model, the tools' insides and the disk under the transcripts are fakes.
 *
 * The scripted model answers by what it is asked, not by position: tasks of
 * a goal run side by side, so the order of their requests is not fixed.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBudgetMeter } from '../../../src/agent-host/budgets/meter';
import type { AnyToolSpec, GoalService, ToolRunContext } from '../../../src/agent-host/contracts';
import { createGoalService } from '../../../src/agent-host/goals/service';
import type { GoalServiceDeps } from '../../../src/agent-host/goals/service';
import { runAgentTurn } from '../../../src/agent-host/loop/agentLoop';
import { createSubagentRunner } from '../../../src/agent-host/roster/subagent';
import { delegateTasksTool } from '../../../src/agent-host/tools/builtin/delegateTasks';
import type { ChatRequest } from '../../../src/providers/types';
import { textOf } from '../../../src/shared/events';
import type { Goal } from '../../../src/shared/goals';
import type { SandboxPolicy } from '../../../src/shared/sandbox';
import { createLoopHarness, fakeTool } from '../../fixtures/loopHarness';
import type { LoopHarness, ScriptStep } from '../../fixtures/loopHarness';
import { WAIT_MS } from '../../fixtures/waits';

/** What the scripted model is told about the request it is answering. */
export interface Asked {
  /** The bot the request is for (from the fake system prompt). */
  botId: string;
  /** The tools the turn was offered. */
  tools: string[];
  /** The first user message: the goal for the lead, the task text for a helper. */
  first: string;
  /** Every tool result in the conversation so far, oldest first. */
  results: string[];
  /** The whole system prompt. */
  system: string;
  req: ChatRequest;
}

/** Sync on purpose: a reply that has to wait does so in its `afterText`, which the scripted model awaits. */
export type Route = (asked: Asked) => ScriptStep;

export interface GoalRigOptions {
  bots: Record<string, unknown>[];
  delegation?: Record<string, unknown>;
  limits?: Record<string, unknown>;
  mail?: Record<string, unknown>;
  /** Whether the one model server counts as running on this computer. */
  local?: boolean;
  route: Route;
  /** Per-bot containment rules. A bot without an entry gets a folder of its own under /work. */
  policies?: Record<string, Partial<SandboxPolicy> | null>;
  /** Reuse a profile folder, for restart tests. */
  dir?: string;
  now?: () => Date;
  /** The owner's "Pause all bots", as the budget meter and the goal service both read it. */
  paused?: () => boolean;
  /** More tools than the standard set. */
  tools?: AnyToolSpec[];
  shutdownWaitMs?: number;
}

export interface AuditRow {
  botId?: string;
  action: string;
  status: string;
  resource?: string;
  detail?: string;
}

export interface GoalRig {
  h: LoopHarness;
  goals: GoalService;
  dir: string;
  audits: AuditRow[];
  /** How often the page was told that something changed. */
  changes: { count: number };
  /** The most model requests that were being answered at the same moment. */
  inFlight: { now: number; max: number };
  /** Tool calls that reached a tool, with the context they ran in. */
  calls: { name: string; botId: string; sessionId: string; ctx: ToolRunContext }[];
  goal(id: string): Goal;
  /** Waits until the goal has ended and returns it. */
  ended(id: string, timeoutMs?: number): Promise<Goal>;
  until(check: () => boolean, timeoutMs?: number): Promise<void>;
  policyOf(botId: string): SandboxPolicy | null;
}

const basePolicy = (botId: string): SandboxPolicy => ({
  botId,
  workspaceRoot: `/work/${botId}`,
  readablePaths: [],
  writablePaths: [],
  deniedPaths: ['/profile'],
  readOnlyPaths: [],
  scratchDir: `/profile/scratch/${botId}`,
  stateDir: `/profile/workspaces/${botId}`,
  network: { mode: 'off' },
  envAllowlist: [],
  limits: { defaultTimeoutMs: 1000, shellTimeoutMs: 1000, maxTimeoutMs: 1000, maxStdoutBytes: 1000, maxStderrBytes: 1000 },
  preset: 'ask',
});

/** The standard tools of the rig. Their insides are fakes; what matters is their name, kind and where their results come from. */
export const RIG_TOOLS: AnyToolSpec[] = [
  fakeTool('read_file', 'read', { category: 'files', contentKind: 'own-file' }),
  fakeTool('list_files', 'read', { category: 'files' }),
  fakeTool('write_file', 'write', { category: 'files' }),
  fakeTool('run_command', 'write', { category: 'shell', contentKind: 'command' }),
  fakeTool('web_fetch', 'read', { category: 'web', contentKind: 'external' }),
  fakeTool('memory_search', 'read', { category: 'memory' }),
  fakeTool('mail_search', 'read', { category: 'mail', contentKind: 'external' }),
  fakeTool('mail_send', 'write', { category: 'mail' }),
  fakeTool('schedule_task', 'write', { category: 'schedule' }),
  fakeTool('delegate', 'write', { category: 'fleet' }),
  delegateTasksTool as AnyToolSpec,
];

export function goalRig(options: GoalRigOptions): GoalRig {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'waivebot-goals-'));
  const inFlight = { now: 0, max: 0 };
  const calls: GoalRig['calls'] = [];
  const audits: AuditRow[] = [];
  const changes = { count: 0 };
  const tools = [...RIG_TOOLS, ...(options.tools ?? [])];

  const answer = (req: ChatRequest): ScriptStep => {
    const system = textOf(req.messages.find((message) => message.role === 'system') ?? { role: 'system', content: '' });
    const asked: Asked = {
      botId: /bot=([a-z0-9-]+)/.exec(system)?.[1] ?? '',
      tools: (/tools=([^\s]*)/.exec(system)?.[1] ?? '').split(',').filter((name) => name !== ''),
      first: textOf(req.messages.find((message) => message.role === 'user') ?? { role: 'user', content: '' }),
      results: req.messages.filter((message) => message.role === 'tool').map((message) => textOf(message)),
      system,
      req,
    };
    return options.route(asked);
  };

  const h = createLoopHarness({
    local: options.local ?? false,
    settings: {
      bots: options.bots,
      ...(options.delegation !== undefined ? { delegation: options.delegation } : {}),
      ...(options.limits !== undefined ? { limits: options.limits } : {}),
      ...(options.mail !== undefined ? { mail: options.mail } : {}),
    },
    tools,
    handlers: {
      // The real tool, so the lead gets exactly what the running app would give it.
      delegate_tasks: async (call, ctx) => {
        const out = await delegateTasksTool.run(call.args as never, ctx);
        return { ok: out.ok, status: out.status ?? (out.ok ? 'ok' : 'error'), modelText: out.modelText, summary: out.summary };
      },
    },
  });
  // The scripted model of the harness answers by position. Each call adds its own entry just before it is
  // taken, and that entry asks the route: so every request is answered by what it asks, in whatever order.
  const scripted = h.deps.completion;
  h.deps.completion = (plan, req, signal, callOptions) => {
    h.push((asked) => answer(asked));
    const stream = scripted(plan, req, signal, callOptions);
    return (async function* () {
      inFlight.now += 1;
      inFlight.max = Math.max(inFlight.max, inFlight.now);
      try {
        for await (const event of stream) yield event;
      } finally {
        inFlight.now -= 1;
      }
    })();
  };

  const record = h.deps.executor.execute.bind(h.deps.executor);
  h.deps.executor.execute = (call, ctx) => {
    calls.push({ name: call.name, botId: ctx.botId, sessionId: ctx.sessionId, ctx });
    return record(call, ctx);
  };

  const settings = h.deps.settings;
  const meter = createBudgetMeter({
    limits: () => settings().limits,
    botLimits: (botId) => settings().bots.find((bot) => bot.id === botId)?.limits,
    prices: () => ({}),
    providerIsLocal: () => options.local ?? false,
    store: { append: () => Promise.resolve(), readSince: () => Promise.resolve([]), flush: () => Promise.resolve() },
    now: options.now ?? (() => new Date()),
    ...(options.paused !== undefined ? { paused: options.paused } : {}),
  });
  h.deps.services.meter = meter;

  const policyOf = (botId: string): SandboxPolicy | null => {
    const own = options.policies?.[botId];
    if (own === null) return null;
    return { ...basePolicy(botId), ...(own ?? {}) };
  };
  h.deps.services.policy = { sandbox: (botId) => Promise.resolve(policyOf(botId)) };

  const runSubagent = createSubagentRunner({
    runTurn: (req, emit, signal) => runAgentTurn(h.deps, req, emit, signal),
    runs: h.deps.services.runs,
    limits: () => settings().limits,
    spill: h.deps.services.spill,
    profile: () => h.deps.profile(settings().limits),
    graceMs: 200,
  });
  h.deps.services.runSubagent = runSubagent;

  const deps: GoalServiceDeps = {
    dir,
    settings,
    roster: h.deps.roster,
    runs: h.deps.services.runs,
    meter,
    runTurn: (request, emit, signal) => runAgentTurn(h.deps, request, emit, signal),
    runTask: (spec, parent) => runSubagent(spec, parent),
    policy: (botId) => Promise.resolve(policyOf(botId)),
    toolInfo: (name) => {
      const spec = tools.find((tool) => tool.name === name);
      return spec === undefined ? undefined : { category: spec.category, effect: spec.effect, external: spec.contentKind === 'external' };
    },
    serverOf: () => ({ id: 'local', local: options.local ?? false }),
    audit: (entry) => audits.push(entry),
    onChanged: () => {
      changes.count += 1;
    },
    now: options.now ?? (() => new Date()),
    log: () => undefined,
    ...(options.paused !== undefined ? { paused: options.paused } : {}),
    ...(options.shutdownWaitMs !== undefined ? { shutdownWaitMs: options.shutdownWaitMs } : {}),
  };
  const service = createGoalService(deps);
  h.deps.services.goals = service;

  const until = async (check: () => boolean, timeoutMs = WAIT_MS): Promise<void> => {
    const start = Date.now();
    while (!check()) {
      if (Date.now() - start > timeoutMs) throw new Error('timed out waiting');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const goal = (id: string): Goal => {
    const found = service.list().find((candidate) => candidate.id === id);
    if (found === undefined) throw new Error(`no goal ${id}`);
    return found;
  };

  return {
    h,
    goals: service,
    dir,
    audits,
    changes,
    inFlight,
    calls,
    goal,
    ended: async (id, timeoutMs) => {
      await until(() => !['queued', 'running'].includes(goal(id).state), timeoutMs);
      return goal(id);
    },
    until,
    policyOf,
  };
}

/** A gate a scripted reply can wait at, so a test can look at the goal while tasks are still going. */
export function gate(): { wait: Promise<void>; open(): void } {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** The lead's first reply: hand out these tasks. */
export function handOut(tasks: { title: string; task: string; bot?: string }[]): ScriptStep {
  return { calls: [{ name: 'delegate_tasks', args: { tasks } }], usage: { input: 100, output: 20 } };
}
