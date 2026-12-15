/**
 * Normalized wire contract shared by every process tier.
 * Adapters translate each provider's stream into ModelStreamEvent; the chat
 * port carries StreamEvent, which adds what the agent loop has to say.
 * Nothing above the provider layer sees a provider-specific shape.
 */
import type { MeterSnapshot } from './budgets';
import type { PlanStep, TodoItem, ToolResultStatus, ToolUiPayload } from './tools';

export type ProviderErrorKind =
  | 'auth'
  | 'rate_limit'
  | 'overloaded'
  /** The server answered with a fault of its own (a 500 that names an error). Waiting does not cure it. */
  | 'server_error'
  | 'timeout'
  | 'billing'
  | 'model_not_found'
  | 'context_overflow'
  | 'bad_request'
  | 'refusal'
  | 'network'
  | 'unknown';

export interface ProviderError {
  kind: ProviderErrorKind;
  /** HTTP status when the failure came from a response. */
  status?: number;
  /** Parsed from Retry-After (seconds or HTTP date) when present. */
  retryAfterMs?: number;
  message: string;
  /** server_error only: the short name of the error the server gave, or the first line of what it said. */
  serverSaid?: string;
  /** context_overflow only: the window the server said it has, in tokens. */
  statedWindow?: number;
  /** context_overflow only: the prompt size the server counted, in tokens. */
  promptTokens?: number;
}

/** How one model call ended. A whole turn ends with a TurnExitReason. */
export type FinishReason = 'stop' | 'length' | 'tool-calls' | 'content-filter' | 'aborted' | 'error';

/** Provider-signed reasoning that may only be replayed to the same provider and model. */
export interface OpaqueReasoning {
  provider: string;
  model: string;
  payload: unknown;
}

/** What a wire adapter emits for one model call. */
export type ModelStreamEvent =
  | { type: 'start'; turnId: string; provider: string; model: string }
  | { type: 'text-delta'; text: string }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'reasoning-end'; opaque?: OpaqueReasoning }
  | { type: 'tool-call-start'; index: number; id: string; name: string }
  | { type: 'tool-call-delta'; index: number; argsText: string }
  | {
      type: 'tool-call-end';
      index: number;
      id: string;
      name: string;
      args?: unknown;
      argsError?: string;
      /**
       * The arguments were cut off (output limit, or text that ends inside a
       * string or with open brackets even though the server said "stop").
       * A truncated call is never repaired and never run.
       */
      truncated?: boolean;
    }
  | { type: 'usage'; input: number; cachedInput?: number; output: number; reasoning?: number }
  /**
   * An adapter takes back the last `chars` characters it emitted as text: they turned out to be the start of
   * an unclosed reasoning block (P-008). Described in full on the same event of `StreamEvent`.
   */
  | { type: 'text-retract'; reason: 'retry'; chars?: number }
  | { type: 'error'; error: ProviderError }
  | { type: 'finish'; reason: FinishReason };

/**
 * Why a turn ended. One closed list so that every consumer handles every
 * case; `outcomeOf` folds it into what the user needs to know.
 */
export const TURN_EXIT_REASONS = [
  'completed',
  'completed_finalized',
  'stalled',
  'max_iterations_final_text',
  'max_iterations_forced_summary',
  'loop_halt',
  'empty_reply_forced_summary',
  'truncated',
  'thinking_runaway',
  'llm_error',
  'round_end',
  'forced_summary_failed',
  'cancelled_pre_iteration',
  'cancelled_pre_tools',
  'cancelled_stream',
  'budget_stop',
  'awaiting_plan_approval',
] as const;
export type TurnExitReason = (typeof TURN_EXIT_REASONS)[number];

export const TURN_OUTCOMES = ['done', 'paused', 'stopped', 'error'] as const;
export type TurnOutcome = (typeof TURN_OUTCOMES)[number];

const OUTCOMES: Record<TurnExitReason, TurnOutcome> = {
  completed: 'done',
  completed_finalized: 'done',
  // The model ran out of road but the work can be picked up again.
  stalled: 'paused',
  max_iterations_final_text: 'paused',
  max_iterations_forced_summary: 'paused',
  loop_halt: 'paused',
  empty_reply_forced_summary: 'paused',
  truncated: 'paused',
  thinking_runaway: 'paused',
  round_end: 'paused',
  budget_stop: 'paused',
  awaiting_plan_approval: 'paused',
  llm_error: 'error',
  forced_summary_failed: 'error',
  cancelled_pre_iteration: 'stopped',
  cancelled_pre_tools: 'stopped',
  cancelled_stream: 'stopped',
};

/** What a turn's exit means to the user: finished, waiting to be resumed, stopped by them, or failed. */
export function outcomeOf(exit: TurnExitReason): TurnOutcome {
  return OUTCOMES[exit];
}

/**
 * Text composed by the app, never by the model. It travels as its own event
 * and is drawn differently, so a reader can always tell who is speaking.
 */
export type StatusKind =
  | 'retry'
  | 'failover'
  | 'continuing'
  | 'compacting'
  | 'cutoff'
  | 'notice'
  | 'report'
  | 'interrupted'
  | 'budget'
  | 'guard';

/** Everything the agent host can say on the chat port. `finish` is always the single last event of a turn. */
export type StreamEvent =
  | Exclude<ModelStreamEvent, { type: 'start' }>
  /**
   * Once per model call: who actually answers. `requested` is the model the
   * turn was started with; the page shows a marker when another one answers
   * (failover, or a picture or plan going to the model for that role).
   * `attempt` counts from 1.
   */
  | { type: 'start'; turnId: string; provider: string; model: string; requested?: string; attempt?: number }
  /**
   * Take back text already shown for the current model call: `chars` from the
   * end, or all of it when absent. 'retry': the call is being made again;
   * 'claim': the text announced work that was not done; 'tool-call-text': it
   * was a tool call written as text.
   */
  | { type: 'text-retract'; reason: 'retry' | 'claim' | 'tool-call-text'; chars?: number }
  | {
      type: 'tool-run';
      callId: string;
      name: string;
      /**
       * 'waiting-approval' is sent only once the main process has put the request to a person. A call that a
       * rule or a standing permission lets through goes straight to 'running' and is never shown as waiting.
       * 'not-run' says the question of whether the call may run has been settled with something other than a
       * yes (refused, nobody answered, withdrawn): the call will not run. Its result follows with the results
       * of the other calls of the same step, which may still be waiting; `summary` says why meanwhile.
       */
      phase: 'waiting-approval' | 'running' | 'not-run';
      /** With 'waiting-approval': the request in the approvals inbox that this call waits on. */
      approvalId?: string;
      summary?: string;
    }
  | {
      type: 'tool-result';
      callId: string;
      name: string;
      ok: boolean;
      status: ToolResultStatus;
      summary: string;
      preview?: string;
      ui?: ToolUiPayload;
    }
  | { type: 'status'; kind: StatusKind; text: string; data?: Record<string, string | number | boolean> }
  | { type: 'step-end'; step: number; round: number; reason: FinishReason }
  | { type: 'todo'; items: TodoItem[]; deliverable?: string }
  | { type: 'plan'; steps: PlanStep[]; state: 'proposed' | 'approved' | 'rejected' }
  | { type: 'steer-injected'; text: string }
  | { type: 'meter'; snapshot: MeterSnapshot }
  | {
      type: 'turn-end';
      exit: TurnExitReason;
      outcome: TurnOutcome;
      open?: { done: number; total: number };
      reason?: string;
      resumable: boolean;
    };

export interface ToolCall {
  id: string;
  name: string;
  /** Parsed JSON arguments. */
  args: unknown;
}

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp';

/** One piece of a multimodal message. Image `data` is base64 without a data: prefix. */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: ImageMediaType; data: string };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  /**
   * Text, or a list of parts when the message carries images. Never call
   * string methods on this directly: go through `textOf`, so a parts message
   * is handled in every consumer, not in the ones somebody remembered.
   */
  content: string | ContentPart[];
  /** Assistant messages only. */
  toolCalls?: ToolCall[];
  /** Tool messages only: the call this result answers. */
  toolCallId?: string;
  /** Assistant messages only; dropped when the next request targets a different provider or model. */
  reasoning?: OpaqueReasoning;
}

function isMessage(value: ChatMessage | ChatMessage['content']): value is ChatMessage {
  return typeof value === 'object' && !Array.isArray(value);
}

/** The text of a message (or of its content), with image parts left out. The one way to read content as text. */
export function textOf(m: ChatMessage | ChatMessage['content']): string {
  const content = isMessage(m) ? m.content : m;
  if (typeof content === 'string') return content;
  let out = '';
  for (const part of content) if (part.type === 'text') out += part.text;
  return out;
}

export function hasImages(m: ChatMessage | ChatMessage['content']): boolean {
  const content = isMessage(m) ? m.content : m;
  return typeof content !== 'string' && content.some((part) => part.type === 'image');
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema for the arguments object. */
  parameters: Record<string, unknown>;
}
