import { z } from 'zod';
import { BotId, ID_PATTERN, OpaqueId } from './ids';

/**
 * Contract for workflow mode (requirement D10). A flow is a declarative list
 * of steps that code runs: which bot is asked what, over which items, how a
 * result is checked and when to stop. A model fills in the answers; it never
 * chooses the next step, the fan-out or the budget.
 *
 * One stated exception to "no model decides whether a run goes on" (X-40):
 * the `reviewer` check. It is a check the owner chose for a step, asked in a
 * turn of its own with no tools, read for the single first word PASS, and
 * failing on anything else. It passes or fails its own step, which with
 * `onFail: 'stop'` or as the end of an `until` loop decides whether the next
 * step runs. That is all it decides: it cannot approve anything, widen a
 * tool list, raise a budget or change which step comes next.
 */
export const FlowId = z.string().regex(ID_PATTERN).max(48);
export type FlowId = z.infer<typeof FlowId>;

const StepId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
const Prompt = z.string().min(1).max(8000);
const ToolNames = z.array(z.string().min(1).max(64)).max(64);

export const FLOW_AGENT_BUDGET_DEFAULT = 128;
export const FLOW_AGENT_BUDGET_MAX = 1024;

export const FlowCheck = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('not-empty') }),
  z.object({ kind: z.literal('contains'), text: z.string().min(1).max(500) }),
  /** A regular expression, run with a length cap on what it is matched against. */
  z.object({ kind: z.literal('matches'), pattern: z.string().min(1).max(200) }),
  z.object({ kind: z.literal('json') }),
  /** A path in the bot's folder. */
  z.object({ kind: z.literal('file-exists'), path: z.string().min(1).max(1024) }),
  /** Passes when the command exits with 0. It goes through the same approval and sandbox as any command. */
  z.object({ kind: z.literal('command'), command: z.string().min(1).max(2000) }),
  /** Another bot reads the result as data and answers pass or fail. Its words decide nothing else. */
  z.object({ kind: z.literal('reviewer'), botId: BotId, question: z.string().min(1).max(2000) }),
]);
export type FlowCheck = z.infer<typeof FlowCheck>;

export const FlowEachSource = z.discriminatedUnion('from', [
  z.object({ from: z.literal('list'), items: z.array(z.string().min(1).max(2000)).min(1).max(FLOW_AGENT_BUDGET_MAX) }),
  /** One item per non-empty line of a file in the bot's folder. */
  z.object({ from: z.literal('lines'), path: z.string().min(1).max(1024) }),
  z.object({ from: z.literal('files'), folder: z.string().min(1).max(1024), suffixes: z.array(z.string().regex(/^\.[A-Za-z0-9]{1,12}$/)).max(16).optional() }),
  /** The lines of an earlier step's result. */
  z.object({ from: z.literal('step'), stepId: StepId }),
]);
export type FlowEachSource = z.infer<typeof FlowEachSource>;

export const FlowStep = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ask'), id: StepId, botId: BotId, prompt: Prompt, tools: ToolNames.optional() }),
  z.object({
    kind: z.literal('each'),
    id: StepId,
    over: FlowEachSource,
    botId: BotId,
    /** `{{item}}` is replaced by the item, inside a data frame. */
    prompt: Prompt,
    maxParallel: z.number().int().min(1).max(16).default(4),
    maxItems: z.number().int().min(1).max(FLOW_AGENT_BUDGET_MAX).default(FLOW_AGENT_BUDGET_DEFAULT),
    tools: ToolNames.optional(),
  }),
  z.object({
    kind: z.literal('verify'),
    id: StepId,
    /** The step whose result is checked. */
    of: StepId,
    check: FlowCheck,
    onFail: z.enum(['stop', 'retry', 'continue']).default('stop'),
    retries: z.number().int().min(0).max(3).default(0),
  }),
  z.object({
    kind: z.literal('until'),
    id: StepId,
    botId: BotId,
    goal: Prompt,
    check: FlowCheck.optional(),
    maxTurns: z.number().int().min(1).max(200).default(25),
    /** Turns in a row that changed nothing before the loop gives up. */
    noProgressLimit: z.number().int().min(1).max(20).default(3),
  }),
  z.object({ kind: z.literal('report'), id: StepId, botId: BotId.optional(), prompt: Prompt.optional() }),
]);
export type FlowStep = z.infer<typeof FlowStep>;

export const FlowBudget = z.object({
  /** Every turn any step starts counts as one, whoever started it. */
  maxAgentRuns: z.number().int().min(1).max(FLOW_AGENT_BUDGET_MAX).default(FLOW_AGENT_BUDGET_DEFAULT),
  maxParallel: z.number().int().min(1).max(16).default(4),
  maxTokens: z.number().int().min(1000).max(2_000_000_000).optional(),
  maxCostUsd: z.number().min(0).max(100_000).optional(),
  maxMinutes: z.number().int().min(1).max(1440).default(120),
});
export type FlowBudget = z.infer<typeof FlowBudget>;

export const FlowDefinition = z
  .object({
    id: FlowId,
    name: z.string().min(1).max(80),
    description: z.string().max(1000).default(''),
    version: z.literal(1).default(1),
    /** What the owner is asked for when the flow starts; unset means it takes no input. */
    inputLabel: z.string().min(1).max(120).optional(),
    steps: z.array(FlowStep).min(1).max(50),
    budget: FlowBudget.prefault({}),
    enabled: z.boolean().default(true),
  })
  .refine((flow) => new Set(flow.steps.map((step) => step.id)).size === flow.steps.length, { message: 'Two steps cannot share an id.', path: ['steps'] });
export type FlowDefinition = z.infer<typeof FlowDefinition>;

export type FlowStepStatus = 'waiting' | 'running' | 'passed' | 'failed' | 'skipped' | 'stopped';

export interface FlowStepState {
  stepId: string;
  kind: FlowStep['kind'];
  status: FlowStepStatus;
  /** Turns this step has started. */
  agentRuns: number;
  /** For `each`: how many items there are and how many are finished. */
  items?: { total: number; done: number; failed: number };
  /** For `until`: turns taken. */
  turns?: number;
  /** A short piece of the result, for the owner. Untrusted. */
  preview?: string;
  /** Plain words when the step failed or was skipped. */
  message?: string;
  startedAt?: string;
  finishedAt?: string;
}

/**
 * 'paused': waiting for the owner's answer in Approvals. 'interrupted': the app closed while it ran.
 * 'budget': one of its limits (turns, tokens, cost, minutes) or one of the owner's own limits was reached.
 */
export type FlowRunState = 'running' | 'paused' | 'interrupted' | 'budget' | 'finished' | 'failed' | 'stopped';

export interface FlowRunSummary {
  runId: string;
  flowId: string;
  flowName: string;
  state: FlowRunState;
  /** ISO 8601. */
  startedAt: string;
  updatedAt: string;
  agentRuns: number;
  maxAgentRuns: number;
  /** Plain words: why it stopped, failed or paused. */
  message?: string;
}

export interface FlowRun extends FlowRunSummary {
  /** The flow exactly as it was when the run started; a later edit does not change a run in flight. */
  definition: FlowDefinition;
  /** What the owner typed when starting. */
  input?: string;
  steps: FlowStepState[];
  tokens: number;
  costUsd?: number;
  /** The last step's report, when the run finished. Untrusted. */
  report?: string;
  /** True while saved progress allows carrying on from where it stopped. */
  resumable: boolean;
}

export interface FlowEstimate {
  /** How many turns the flow would start: the fewest and the most, as far as can be told before it runs. */
  agentRuns: { min: number; max: number };
  /** Plain words: what the figure depends on, or why the flow would not start. */
  note: string;
}

export type FlowStartResult = { ok: true; runId: string } | { ok: false; message: string };

export const FlowIdReq = z.object({ flowId: FlowId, input: z.string().max(20_000).optional() });
export const FlowRunIdReq = z.object({ runId: OpaqueId });
