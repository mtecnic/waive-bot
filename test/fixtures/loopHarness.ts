/**
 * Fakes for driving the agent loop in unit tests: a scripted model, a
 * recording tool executor, an in-memory transcript and turn-state store, and
 * simple stand-ins for the context modules. Nothing here touches a network.
 *
 * The loop reads the model's view of a transcript through
 * `toStoredMessages` (context/requestRenderer), which is not injected. Test
 * files that run full agent turns replace it with `fakeStoredMessages`:
 *
 *   vi.mock('../../src/agent-host/context/requestRenderer', async () => {
 *     const h = await import('../fixtures/loopHarness');
 *     return { toStoredMessages: h.fakeStoredMessages };
 *   });
 */
import { z } from 'zod';
import type { CompactionDeps, CompactionResult, CompactionState } from '../../src/agent-host/context/compaction';
import type { ContextBudget, ContextMeasure } from '../../src/agent-host/context/budget';
import type { RenderRequestInput } from '../../src/agent-host/context/requestRenderer';
import type {
  AgentLoopDeps,
  AgentTurnRequest,
  AnyToolSpec,
  CallGuard,
  ExecutedCall,
  GuardVerdict,
  PendingCall,
  StoredMessage,
  ToolRunContext,
  TraceRecorder,
  TranscriptRecord,
  TurnResult,
  TurnStateHandle,
  TurnStateStore,
} from '../../src/agent-host/contracts';
import { runAgentTurn } from '../../src/agent-host/loop/agentLoop';
import { isNoticeRecord } from '../../src/agent-host/loop/notes';
import { createNudger } from '../../src/agent-host/loop/nudges';
import { profileFor } from '../../src/agent-host/profile';
import type { LoopProfile } from '../../src/agent-host/profile';
import { createLedger } from '../../src/agent-host/runs/ledger';
import { createRunRegistry } from '../../src/agent-host/runs/runRegistry';
import { emptyTurnState, memoryTurnStateHandle } from '../../src/agent-host/runs/turnState';
import type { TurnState } from '../../src/agent-host/runs/turnState';
import { createRoster } from '../../src/agent-host/roster/roster';
import type { CompletionPlan } from '../../src/providers/failover';
import { REAL_TIMERS } from '../../src/providers/types';
import type { ChatRequest, Timers } from '../../src/providers/types';
import type { ApprovalDecision, ApprovalRequestInput } from '../../src/shared/approvals';
import type { BudgetVerdict, UsageEvent } from '../../src/shared/budgets';
import { emptyTotals } from '../../src/shared/budgets';
import type { ChatMessage, FinishReason, ProviderError, StreamEvent, ToolDefinition } from '../../src/shared/events';
import { textOf } from '../../src/shared/events';
import type { RunSummary } from '../../src/shared/runs';
import type { SandboxPolicy } from '../../src/shared/sandbox';
import { Settings } from '../../src/shared/settings';

// ---------------------------------------------------------------------------
// Scripted model
// ---------------------------------------------------------------------------

export interface ScriptCall {
  id?: string;
  name: string;
  /** Parsed arguments. Leave out together with `argsError` for a call whose arguments did not parse. */
  args?: unknown;
  /** The raw argument text as "received". Defaults to the JSON of `args`. */
  argsText?: string;
  argsError?: string;
  truncated?: boolean;
}

export interface ScriptStep {
  text?: string;
  /** Text sent as several deltas instead of one. */
  chunks?: string[];
  reasoning?: string;
  calls?: ScriptCall[];
  finish?: FinishReason;
  usage?: { input: number; output: number; cachedInput?: number; reasoning?: number };
  error?: ProviderError;
  /** After everything else was sent, wait until the request is aborted. */
  hang?: boolean;
  /** Called after the text was sent and before the call ends (for stopping mid-stream). */
  afterText?: () => void | Promise<void>;
  /** Extra events sent after the abort was seen, to prove that late events are dropped. */
  lateEvents?: StreamEvent[];
}

export type Scripted = ScriptStep | ((req: ChatRequest, index: number) => ScriptStep);

export interface RecordedRequest {
  plan: CompletionPlan;
  req: ChatRequest;
  /** What the loop passed beside the request (the owner's retry limit). */
  options?: { maxRetries?: number };
}

let callCounter = 0;

async function* play(step: ScriptStep, signal: AbortSignal, provider: string, model: string): AsyncIterable<StreamEvent> {
  yield { type: 'start', turnId: 'scripted', provider, model };
  if (step.reasoning !== undefined) {
    // In pieces, so a runaway detector has a chance to stop the call part-way.
    for (let i = 0; i < step.reasoning.length; i += 500) {
      if (signal.aborted) break;
      yield { type: 'reasoning-delta', text: step.reasoning.slice(i, i + 500) };
    }
    if (!signal.aborted) yield { type: 'reasoning-end' };
  }
  for (const chunk of step.chunks ?? (step.text !== undefined ? [step.text] : [])) {
    if (signal.aborted) break;
    yield { type: 'text-delta', text: chunk };
  }
  if (step.afterText !== undefined) await step.afterText();
  for (const [index, call] of (step.calls ?? []).entries()) {
    if (signal.aborted) break;
    callCounter += 1;
    const id = call.id ?? `call_${callCounter}`;
    const argsText = call.argsText ?? (call.args !== undefined ? JSON.stringify(call.args) : '');
    yield { type: 'tool-call-start', index, id, name: call.name };
    yield { type: 'tool-call-delta', index, argsText };
    yield {
      type: 'tool-call-end',
      index,
      id,
      name: call.name,
      ...(call.args !== undefined ? { args: call.args } : {}),
      ...(call.argsError !== undefined ? { argsError: call.argsError } : {}),
      ...(call.truncated === true ? { truncated: true } : {}),
    };
  }
  if (step.hang === true && !signal.aborted) {
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
  }
  if (signal.aborted) {
    for (const late of step.lateEvents ?? []) yield late;
    yield { type: 'finish', reason: 'aborted' };
    return;
  }
  if (step.usage !== undefined) yield { type: 'usage', ...step.usage };
  if (step.error !== undefined) {
    yield { type: 'error', error: step.error };
    yield { type: 'finish', reason: 'error' };
    return;
  }
  yield { type: 'finish', reason: step.finish ?? ((step.calls?.length ?? 0) > 0 ? 'tool-calls' : 'stop') };
}

// ---------------------------------------------------------------------------
// Context stand-ins
// ---------------------------------------------------------------------------

/** A minimal model's view of a transcript: user, assistant and tool records, with compaction and trim applied. */
export function fakeStoredMessages(records: TranscriptRecord[]): StoredMessage[] {
  let hideThrough: string | undefined;
  let summary: StoredMessage | undefined;
  for (const record of records) {
    if (record.kind === 'compaction') {
      hideThrough = record.hidesThroughId;
      summary = { id: record.id, role: 'user', content: `Summary of the earlier conversation:\n${record.summary}`, turnId: record.turnId, at: record.at, kind: 'summary' };
    } else if (record.kind === 'trim') {
      hideThrough = record.droppedThroughId;
      summary = undefined;
    }
  }
  const out: StoredMessage[] = [];
  let hidden = hideThrough !== undefined;
  for (const record of records) {
    if (!hidden) {
      if (record.kind === 'user') {
        out.push({ id: record.id, role: 'user', content: record.content, turnId: record.turnId, at: record.at, ...(record.steered === true ? { kind: 'steer' as const } : {}) });
      } else if (record.kind === 'assistant') {
        if (record.content !== '' || (record.toolCalls?.length ?? 0) > 0) {
          out.push({
            id: record.id,
            role: 'assistant',
            content: record.content,
            turnId: record.turnId,
            at: record.at,
            ...(record.toolCalls !== undefined ? { toolCalls: record.toolCalls } : {}),
          });
        }
      } else if (record.kind === 'tool') {
        out.push({ id: record.id, role: 'tool', content: record.modelText, toolCallId: record.callId, toolName: record.name, turnId: record.turnId, at: record.at });
      } else if (isNoticeRecord(record)) {
        out.push({ id: record.id, role: 'user', content: record.modelText, turnId: record.turnId, at: record.at, kind: 'notice' });
      }
    }
    if (hidden && record.id === hideThrough) hidden = false;
  }
  return summary === undefined ? out : [summary, ...out];
}

/** System, the messages, and the note folded into the last tool result (or sent as its own message). */
export function fakeRenderRequest(input: RenderRequestInput): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: 'system', content: input.system }];
  for (const message of input.history) {
    const out: ChatMessage = { role: message.role, content: message.content };
    if (message.toolCalls !== undefined) out.toolCalls = message.toolCalls.map((call) => ({ id: call.id, name: call.name, args: call.args ?? call.argsText ?? {} }));
    if (message.toolCallId !== undefined) out.toolCallId = message.toolCallId;
    messages.push(out);
  }
  if (input.note !== undefined) {
    const last = messages[messages.length - 1];
    if (last !== undefined && last.role === 'tool' && typeof last.content === 'string') {
      messages[messages.length - 1] = { ...last, content: `${last.content}\n\n${input.note}` };
    } else messages.push({ role: 'user', content: input.note });
  }
  return messages;
}

export interface FakeBudgetOptions {
  /** Prompt tokens allowed. Tokens are counted as characters / 4. */
  budget?: number;
  replyReserve?: number;
  /** What `maxTokensFor` answers. Defaults to the reserve. */
  maxTokens?: number;
}

export interface FakeBudget extends ContextBudget {
  anchors: { promptTokens: number; fingerprint: string }[];
  statedWindows: number[];
  setBudget(tokens: number): void;
}

export function fakeBudget(options: FakeBudgetOptions = {}): FakeBudget {
  let budget = options.budget ?? 1_000_000;
  const reserve = options.replyReserve ?? 4096;
  const tokens = (text: string): number => Math.ceil(text.length / 4);
  const fake: FakeBudget = {
    anchors: [],
    statedWindows: [],
    setBudget: (value) => {
      budget = value;
    },
    measure(rendered, tools, note): ContextMeasure {
      const system = rendered.filter((m) => m.role === 'system').reduce((sum, m) => sum + tokens(textOf(m)), 0);
      const messages = rendered.filter((m) => m.role !== 'system').reduce((sum, m) => sum + tokens(textOf(m)), 0);
      const toolTokens = tokens(JSON.stringify(tools));
      const used = system + messages + toolTokens;
      return { system, tools: toolTokens, messages, note: tokens(note ?? ''), overhead: 0, used, budget };
    },
    replyReserve: () => reserve,
    maxTokensFor: () => options.maxTokens ?? reserve,
    pressure: (m) => m.used / m.budget,
    wouldOverflow: (m) => m.used > m.budget,
    setAnchor(promptTokens, fingerprint) {
      fake.anchors.push({ promptTokens, fingerprint });
    },
    onStatedWindow(n) {
      fake.statedWindows.push(n);
      budget = n - reserve;
    },
    estimated: true,
    window: undefined,
    windowSource: 'unknown',
  };
  return fake;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export function fakeTool(name: string, effect: 'read' | 'write', extra: Partial<AnyToolSpec> = {}): AnyToolSpec {
  return {
    name,
    description: `${name} (test)`,
    category: 'files',
    effect,
    schema: z.unknown(),
    timeoutMs: 1000,
    maxInputBytes: 100_000,
    maxOutputBytes: 100_000,
    network: 'none',
    run: () => Promise.resolve({ ok: true, modelText: 'ok', summary: name }),
    ...extra,
  };
}

export type ToolHandler = (call: PendingCall, ctx: ToolRunContext) => Partial<ExecutedCall> | Promise<Partial<ExecutedCall>>;

/** A guard that lets everything run unless a test says otherwise. */
export interface FakeGuard extends CallGuard {
  verdictFor: (call: PendingCall) => GuardVerdict;
  halted: boolean;
  notes: string[];
  mutations: string[][];
  /** Calls the loop reported as having possibly changed any file. */
  unknownMutations: string[];
  onUnknownMutation(by?: PendingCall): void;
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

export interface HarnessOptions {
  script?: Scripted[];
  tools?: AnyToolSpec[];
  handlers?: Record<string, ToolHandler>;
  settings?: Record<string, unknown>;
  profile?: (profile: LoopProfile) => LoopProfile;
  budget?: FakeBudgetOptions;
  timers?: Timers;
  /** The meter's answer before each model call; `n` counts checks from 1. */
  meter?: (n: number) => BudgetVerdict;
  /** `onWaiting` is what the main process calls when it has put the request to a person; a fake that never calls it answers at once. */
  approvals?: (input: ApprovalRequestInput, signal: AbortSignal, onWaiting?: (approvalId: string) => void, recall?: AbortSignal) => Promise<ApprovalDecision>;
  compaction?: (state: CompactionState) => Promise<CompactionResult>;
  /** The bot's workspace policy; null makes the bot have no workspace (and so no tools). */
  workspaceRoot?: string | null;
  /** Provider flags of the fake candidate. */
  compat?: Record<string, unknown>;
  local?: boolean;
  /** The provider's preset id (decides how thinking is switched). */
  preset?: string;
  /** Members of `AgentLoopDeps.extras`, as the composition root would set them. */
  extras?: AgentLoopDeps['extras'];
  /** Replaces members of the fake context (the real budget, retention and renderer for a window test). */
  context?: Partial<AgentLoopDeps['context']>;
  /** Replaces the fake registry's answer: the tools offered right now. Read on every call, so a test can change it mid-turn. */
  offered?: () => AnyToolSpec[];
  /** What the main process answers for the bot's rules; `opts.worktreeId` is set when the loop asks for a review copy. Defaults to the plain policy. */
  policyFor?: (policy: SandboxPolicy | null, opts?: { worktreeId?: string }) => SandboxPolicy | null;
}

export interface LoopHarness {
  deps: AgentLoopDeps;
  requests: RecordedRequest[];
  /** Transcript records by session, in append order. */
  records: Map<string, TranscriptRecord[]>;
  recordsOf(sessionId?: string): TranscriptRecord[];
  events: StreamEvent[];
  executed: { call: PendingCall; ctx: ToolRunContext }[];
  usage: UsageEvent[];
  meterChecks: number;
  approvalRequests: ApprovalRequestInput[];
  cancelledRuns: string[];
  /** Every request for the bot's rules, in order. */
  policyRequests: { botId: string; worktreeId?: string }[];
  /** What `createGuard` was handed as saved state, per call. */
  guardSaved: unknown[];
  /** The dependencies each call to compaction was given, in order. */
  compactionDeps: CompactionDeps[];
  spills: { sessionId: string; label: string; text: string }[];
  statuses: RunSummary[][];
  /** What the loop told the trace recorder, in order. */
  traces: TraceCall[];
  guard: FakeGuard;
  budget: FakeBudget;
  states: Map<string, TurnStateHandle>;
  /** What the turn-state store had "on disk" at its last flush. */
  flushed: Map<string, TurnState>;
  state(sessionId?: string): TurnState;
  push(...steps: Scripted[]): void;
  remaining(): number;
  run(req?: Partial<AgentTurnRequest>, signal?: AbortSignal): Promise<TurnResult>;
  /** Text shown on the page after applying every delta and retract, as the chat view does. */
  shownText(): string;
  eventsOf<T extends StreamEvent['type']>(type: T): Extract<StreamEvent, { type: T }>[];
}

export type TraceCall =
  | { type: 'run-started'; run: Parameters<TraceRecorder['runStarted']>[0] }
  | { type: 'run-ended'; runId: string; outcome: string }
  | { type: 'model-call'; event: Parameters<TraceRecorder['modelCall']>[0] }
  | { type: 'tool-call'; event: Parameters<TraceRecorder['toolCall']>[0] };

export const TEST_MODEL = 'local/test-model';

export function createLoopHarness(options: HarnessOptions = {}): LoopHarness {
  const settings = Settings.parse({
    providers: [
      {
        id: 'local',
        label: 'Local',
        adapter: 'openai-chat',
        baseUrl: 'http://127.0.0.1:11434/v1',
        auth: 'none',
        local: options.local ?? false,
        compat: options.compat ?? {},
        ...(options.preset !== undefined ? { preset: options.preset } : {}),
      },
    ],
    ...(options.settings ?? {}),
  });
  const provider = settings.providers[0];
  if (provider === undefined) throw new Error('harness: no provider');
  const script: Scripted[] = [...(options.script ?? [])];
  const tools = options.tools ?? [];
  const handlers = options.handlers ?? {};
  const budget = fakeBudget(options.budget);
  const timers = options.timers ?? REAL_TIMERS;
  let scriptIndex = 0;

  const guard: FakeGuard = {
    verdictFor: () => ({ action: 'run' }),
    halted: false,
    notes: [],
    mutations: [],
    unknownMutations: [],
    onUnknownMutation: (by) => {
      guard.unknownMutations.push(by?.name ?? '');
    },
    setIteration: () => undefined,
    check: (call) => guard.verdictFor(call),
    record: () => [],
    onMutation: (paths) => {
      guard.mutations.push(paths);
    },
    advisories: () => guard.notes,
    halt: () => guard.halted,
    serialize: () => ({ saved: true }),
  };

  const states = new Map<string, TurnStateHandle>();
  const flushed = new Map<string, TurnState>();
  const turnState: TurnStateStore = {
    load: (sessionId) => Promise.resolve(structuredClone(states.get(sessionId)?.get() ?? emptyTurnState())),
    handle: (sessionId) => {
      let handle = states.get(sessionId);
      if (handle === undefined) {
        handle = memoryTurnStateHandle();
        states.set(sessionId, handle);
      }
      return Promise.resolve(handle);
    },
    flush: () => {
      for (const [sessionId, handle] of states) flushed.set(sessionId, structuredClone(handle.get()));
      return Promise.resolve();
    },
  };

  const h: LoopHarness = {
    requests: [],
    records: new Map(),
    recordsOf: (sessionId = 'session-1') => h.records.get(sessionId) ?? [],
    events: [],
    executed: [],
    usage: [],
    meterChecks: 0,
    approvalRequests: [],
    cancelledRuns: [],
    policyRequests: [],
    guardSaved: [],
    compactionDeps: [],
    spills: [],
    statuses: [],
    traces: [],
    guard,
    budget,
    states,
    flushed,
    state: (sessionId = 'session-1') => states.get(sessionId)?.get() ?? emptyTurnState(),
    push: (...steps) => {
      script.push(...steps);
    },
    remaining: () => script.length - scriptIndex,
    run: (req = {}, signal = new AbortController().signal) =>
      runAgentTurn(
        h.deps,
        { turnId: 'turn-1', sessionId: 'session-1', runKind: 'chat', botId: 'assistant', input: { text: 'Hello' }, ...req },
        (event) => h.events.push(event),
        signal,
      ),
    shownText: () => {
      let text = '';
      for (const event of h.events) {
        if (event.type === 'text-delta') text += event.text;
        else if (event.type === 'text-retract') text = event.chars === undefined ? '' : text.slice(0, Math.max(0, text.length - event.chars));
      }
      return text;
    },
    eventsOf: (type) => h.events.filter((event): event is Extract<StreamEvent, { type: typeof type }> => event.type === type),
    deps: undefined as unknown as AgentLoopDeps,
  };

  const policy: SandboxPolicy | null =
    options.workspaceRoot === null
      ? null
      : {
          botId: 'assistant',
          workspaceRoot: options.workspaceRoot ?? '/nonexistent-workspace',
          readablePaths: [],
          writablePaths: [],
          deniedPaths: [],
          readOnlyPaths: [],
          scratchDir: '/nonexistent-scratch',
          stateDir: '/nonexistent-state',
          network: { mode: 'off' },
          envAllowlist: [],
          limits: { defaultTimeoutMs: 1000, shellTimeoutMs: 1000, maxTimeoutMs: 1000, maxStdoutBytes: 1000, maxStderrBytes: 1000 },
          preset: 'ask',
        };

  const definitions = (): ToolDefinition[] => (options.offered?.() ?? tools).map((tool) => ({ name: tool.name, description: tool.description, parameters: { type: 'object' } }));
  const runs = createRunRegistry({ limits: () => settings.limits, onStatus: (list) => h.statuses.push(list), now: () => new Date() });
  const totals = emptyTotals();

  h.deps = {
    settings: () => settings,
    profile: (limits, profileOptions) => (options.profile ?? ((p: LoopProfile) => p))(profileFor(limits, profileOptions)),
    roster: createRoster(() => settings),
    registry: {
      register: () => undefined,
      unregister: () => undefined,
      replaceGroup: () => undefined,
      get: (name) => tools.find((tool) => tool.name === name),
      names: () => tools.map((tool) => tool.name),
      offered: (ctx) => (ctx.chatOnly ? [] : (options.offered?.() ?? tools)),
      definitions: (ctx) => (ctx.chatOnly ? [] : definitions()),
    },
    executor: {
      async execute(call, ctx) {
        h.executed.push({ call, ctx });
        const spec = tools.find((tool) => tool.name === call.name);
        if (spec === undefined) {
          return { call, status: 'unknown_tool', ok: false, modelText: 'There is no tool with that name here.', summary: 'Unknown tool', durationMs: 0 };
        }
        if (call.argsError !== undefined) {
          return { call, status: 'invalid_args', ok: false, modelText: 'The arguments were not valid.', summary: 'Invalid arguments', durationMs: 0 };
        }
        const handler = handlers[call.name];
        const partial = handler === undefined ? {} : await handler(call, ctx);
        return { call, status: 'ok', ok: true, modelText: `${call.name} done`, summary: `${call.name} done`, durationMs: 1, ...partial };
      },
    },
    services: {
      approvals: {
        request: (input, signal, onWaiting, recall) => {
          h.approvalRequests.push(input);
          return options.approvals?.(input, signal, onWaiting, recall) ?? Promise.resolve({ outcome: 'denied', by: 'policy', reasonCode: 'test-default' });
        },
        redeem: () => Promise.resolve(true),
        cancelRun: (runId) => {
          h.cancelledRuns.push(runId);
        },
      },
      audit: { append: () => Promise.resolve() },
      secrets: {
        resolveBotSecret: () => Promise.resolve(null),
        resolveMailbox: () => Promise.resolve({ ok: false, reason: 'unknown' }),
        resolveConnector: () => Promise.resolve({ ok: false, reason: 'unknown' }),
      },
      models: { oneShot: () => Promise.resolve({ ok: false, kind: 'no-model' }) },
      deferred: { on: () => undefined },
      // The loop itself never reaches into these; a test that needs one supplies its own.
      mail: absentService('mail'),
      calendar: absentService('calendar'),
      attachments: absentService('attachments'),
      connectors: absentService('connectors'),
      brokerFetch: () => Promise.reject(new TypeError('The loop harness has no broker.')),
      search: absentService('search'),
      browser: absentService('browser'),
      skills: absentService('skills'),
      mcp: { readyServerIds: () => [], status: () => [] },
      fleet: absentService('fleet'),
      goals: absentService('goals'),
      traces: {
        runStarted: (run) => void h.traces.push({ type: 'run-started', run }),
        runEnded: (runId, outcome) => void h.traces.push({ type: 'run-ended', runId, outcome }),
        modelCall: (event) => void h.traces.push({ type: 'model-call', event }),
        toolCall: (event) => void h.traces.push({ type: 'tool-call', event }),
        list: () => Promise.resolve([]),
        read: () => Promise.resolve([]),
        spansSince: () => Promise.resolve([]),
        flush: () => Promise.resolve(),
      },
      engines: absentService('engines'),
      desktop: absentService('desktop'),
      worktrees: { available: () => Promise.resolve({ git: false }) },
      policy: {
        sandbox: (botId, opts) => {
          h.policyRequests.push({ botId, ...(opts?.worktreeId !== undefined ? { worktreeId: opts.worktreeId } : {}) });
          return Promise.resolve(options.policyFor !== undefined ? options.policyFor(policy, opts) : policy);
        },
      },
      meter: {
        check: () => {
          h.meterChecks += 1;
          return options.meter?.(h.meterChecks) ?? { allowed: true };
        },
        record: (event) => {
          h.usage.push(event);
          totals.calls += 1;
          totals.input += event.input;
          totals.output += event.output;
        },
        totals: () => ({ ...totals }),
        snapshot: () => ({ task: { ...totals }, bot: { ...totals }, day: { ...totals }, limits: settings.limits }),
        summary: () => ({ today: { ...totals }, byBot: {}, days: [], recentTasks: [] }),
      },
      memory: {
        list: () => Promise.resolve([]),
        read: () => Promise.resolve(null),
        write: () => Promise.reject(new Error('not in tests')),
        search: () => Promise.resolve([]),
        propose: () => Promise.reject(new Error('not in tests')),
        proposals: () => Promise.resolve([]),
        apply: () => Promise.resolve(false),
        reject: () => Promise.resolve(),
        reset: () => Promise.resolve(),
        exportTo: () => Promise.resolve([]),
        appendDaily: () => Promise.reject(new Error('not in tests')),
        promptSlice: () => Promise.resolve('MEMORY-SLICE'),
      },
      roster: createRoster(() => settings),
      runs,
      runner: {
        capabilities: () =>
          Promise.resolve({
            kind: 'restricted-process',
            available: true,
            fsWriteConfined: false,
            fsReadDenied: false,
            networkOff: false,
            networkAllowlist: false,
            processTreeKill: true,
            verifiedHere: true,
            note: 'test',
          }),
        run: () => Promise.reject(new Error('not in tests')),
      },
      spill: {
        spill: ({ sessionId }, label, text) => {
          h.spills.push({ sessionId, label, text });
          return Promise.resolve({ path: `/scratch/${label}.txt`, lines: 1, bytes: text.length });
        },
        preview: (text) => text,
        isSpillPath: () => false,
        prune: () => Promise.resolve(),
      },
      scheduler: {
        start: () => undefined,
        stop: () => Promise.resolve(),
        tick: () => Promise.resolve(),
        wake: () => Promise.resolve(),
        runNow: () => Promise.resolve({ started: false }),
        fireEvent: () => Promise.resolve({ state: 'unavailable' as const }),
        status: () => ({ available: false, onlyWhileOpen: true }),
        save: (routine) => Promise.resolve(routine),
        remove: () => Promise.resolve(),
        list: () => Promise.resolve([]),
        history: () => Promise.resolve([]),
      },
      runSubagent: () => Promise.reject(new Error('not in tests')),
      settings: () => settings,
      now: () => new Date(),
    },
    completion: (plan, req, signal, callOptions) => {
      h.requests.push({ plan, req: structuredClone(req), ...(callOptions !== undefined ? { options: callOptions } : {}) });
      const next = script[scriptIndex];
      const index = scriptIndex;
      scriptIndex += 1;
      const step: ScriptStep = next === undefined ? { text: '(script exhausted)' } : typeof next === 'function' ? next(req, index) : next;
      return play(step, signal, provider.id, 'test-model');
    },
    planFor: (input) => ({
      candidates: [{ ref: input.model ?? TEST_MODEL, provider, modelId: 'test-model', keyId: provider.id }],
      pinned: input.pinned === true,
      role: input.role,
    }),
    context: {
      budgetFor: () => Promise.resolve(budget),
      renderRequest: fakeRenderRequest,
      createRetention: () => ({ apply: (_view, _measure, _iteration) => ({ changed: false, marks: { stubbed: {}, argsClipped: {} } }), serialize: () => '{}', load: () => undefined }),
      compaction: (compactionDeps, state) => {
        h.compactionDeps.push(compactionDeps);
        return options.compaction?.(state) ?? Promise.resolve({ compacted: false });
      },
      systemPrompt: (input) => `SYSTEM bot=${input.bot.id} tools=${input.toolNames.join(',')}${input.memory !== undefined ? ` memory=${input.memory}` : ''}`,
      tokens: {
        estimateTextTokens: (text) => Math.ceil(text.length / 4),
        estimateMessageTokens: (messages) => messages.reduce((sum, m) => sum + Math.ceil(textOf(m).length / 4), 0),
        estimateToolsTokens: (list) => Math.ceil(JSON.stringify(list).length / 4),
        scaleUp: (estimate) => estimate,
      },
      ...(options.context ?? {}),
    },
    transcripts: {
      append: (sessionId, record) => {
        const list = h.records.get(sessionId) ?? [];
        list.push(record);
        h.records.set(sessionId, list);
        return Promise.resolve();
      },
      read: (sessionId) => Promise.resolve([...(h.records.get(sessionId) ?? [])]),
    },
    turnState,
    createGuard: (_config, saved) => {
      h.guardSaved.push(saved);
      return guard;
    },
    createReadTracker: () => ({
      beforeRead: () => Promise.resolve({ skip: false }),
      afterRead: () => undefined,
      onWrite: () => undefined,
      staleSince: () => Promise.resolve(false),
      hashAtRead: () => undefined,
      markEvicted: () => undefined,
      placeholder: () => Promise.resolve(''),
    }),
    createNudger,
    createLedger,
    timers,
    now: () => new Date(),
    log: () => undefined,
    ...(options.extras !== undefined ? { extras: options.extras } : {}),
  };
  return h;
}

/** Every string in a request body, joined: for searching what the model was sent. */
export function requestText(request: RecordedRequest): string {
  return JSON.stringify(request.req);
}

/** A clock and timer queue under the test's control. */
export interface ManualTimers extends Timers {
  /** Moves the clock without running timers (the machine was asleep). */
  jump(ms: number): void;
  /** Moves the clock in steps, running each timer when it comes due. */
  advance(ms: number): void;
  /** Runs the timers that are due now. */
  runDue(): void;
  pending(): number;
}

export function manualTimers(start = 1_000_000): ManualTimers {
  let now = start;
  let seq = 0;
  const queue = new Map<number, { at: number; fn: () => void }>();
  const runDue = (): void => {
    for (;;) {
      const due = [...queue.entries()].filter(([, timer]) => timer.at <= now).sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) return;
      queue.delete(due[0]);
      due[1].fn();
    }
  };
  return {
    setTimeout(fn, ms) {
      seq += 1;
      queue.set(seq, { at: now + ms, fn });
      return seq;
    },
    clearTimeout(handle) {
      queue.delete(handle as number);
    },
    now: () => now,
    jump(ms) {
      now += ms;
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...queue.values()].sort((a, b) => a.at - b.at)[0];
        if (next === undefined || next.at > end) break;
        now = Math.max(now, next.at);
        runDue();
      }
      now = end;
    },
    runDue,
    pending: () => queue.size,
  };
}

/**
 * Stands in for a service the loop harness does not provide. Any use of it
 * throws with the service's name, so a test that starts depending on one
 * fails with a sentence instead of an undefined somewhere deep in a turn.
 */
function absentService<T extends object>(name: string): T {
  return new Proxy({} as T, {
    get(_target, property) {
      throw new Error(`The loop harness has no ${name} service (tried to use ${String(property)}).`);
    },
  });
}
