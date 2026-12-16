import type { FinishReason, ProviderError, StatusKind, TurnExitReason, TurnOutcome } from '../../../../shared/events';
import type { PlanStep, TodoItem, ToolResultStatus, ToolUiPayload } from '../../../../shared/tools';

export interface ToolResultView {
  ok: boolean;
  status: ToolResultStatus;
  summary: string;
  preview?: string;
  ui?: ToolUiPayload;
}

export interface ToolCallView {
  /** Position among the calls of its step; indexes start again at every step. */
  index: number;
  id: string;
  name: string;
  /** Raw argument text as it streamed in. */
  argsText: string;
  /** Parsed arguments, present once the call ended and the JSON was valid. */
  args?: unknown;
  argsError?: string;
  /** The model has finished writing the call. */
  done: boolean;
  /**
   * What the host is doing with the call; absent before it is picked up and after the result. 'not-run': it was
   * not allowed to run, and its result arrives with the results of the other calls of its step.
   */
  phase?: 'waiting-approval' | 'running' | 'not-run';
  /** The request in the approvals inbox this call waits on, or last waited on. Set by the host once a person is being asked. */
  approvalId?: string;
  /** The host's one line on what is being asked for or run. */
  runSummary?: string;
  result?: ToolResultView;
}

export interface TokenUsage {
  input: number;
  cachedInput?: number;
  output: number;
  reasoning?: number;
}

/** One model call inside a turn: what it said and which actions it asked for. */
export interface StepPart {
  kind: 'step';
  text: string;
  reasoning: string;
  reasoningDone: boolean;
  toolCalls: ToolCallView[];
  usage?: TokenUsage;
  error?: ProviderError;
  finishReason?: FinishReason;
  /** Who really answered. */
  servedBy?: { provider: string; model: string };
  /** The model that was asked, as "provider/model"; kept only when someone else answered. */
  requested?: string;
  /** False while the model is still writing this step. */
  closed: boolean;
}

/**
 * A line the app itself wrote (a retry, a pause, a report). Kept apart from
 * the model's text so the two can never be confused: the earlier terminal app
 * once put its own notice where model text goes and the model answered it.
 */
export interface StatusPart {
  kind: 'status';
  statusKind: StatusKind;
  text: string;
}

export type TurnPart = StepPart | StatusPart;

export interface TurnEndView {
  exit: TurnExitReason;
  outcome: TurnOutcome;
  open?: { done: number; total: number };
  reason?: string;
  resumable: boolean;
  /** The turn was cut short because the app was closed, not by the Stop button. */
  appClosed?: boolean;
}

export interface UserMessage {
  role: 'user';
  id: string;
  text: string;
  /** How many pictures went along. */
  images?: number;
  /** Sent while a task was running and added to it. */
  steered?: boolean;
}

/** Everything the bot did for one message, in order. */
export interface AssistantMessage {
  role: 'assistant';
  id: string;
  turnId: string;
  parts: TurnPart[];
  /** A failure that belongs to the turn as a whole rather than to one model call. */
  error?: ProviderError;
  finishReason?: FinishReason;
  end?: TurnEndView;
  streaming: boolean;
  /** Counters of the newest finished step, for the round indicator. Never shown to the model. */
  progress?: { step: number; round: number };
  /** The task this turn belonged to, once known; lets its file changes be undone. */
  taskId?: string;
  /** In a group chat: the bot that said this. */
  speaker?: { botId: string; name: string };
}

export type ChatItem = UserMessage | AssistantMessage;

/** A message typed during a run that the host has not yet handed to the model. */
export interface QueuedSteer {
  id: string;
  turnId: string;
  text: string;
  /** The run ended before the message could be added. */
  missed?: boolean;
}

export interface TodoView {
  items: TodoItem[];
  deliverable?: string;
}

export interface PlanView {
  steps: PlanStep[];
  state: 'proposed' | 'approved' | 'rejected';
}

/** What the chat column draws. Rebuilt from the host's stored conversation on load, and kept current by events. */
export interface ChatDisplay {
  messages: ChatItem[];
  queuedSteers: QueuedSteer[];
  todo?: TodoView;
  plan?: PlanView;
}

export function emptyDisplay(): ChatDisplay {
  return { messages: [], queuedSteers: [] };
}

export function emptyStep(): StepPart {
  return { kind: 'step', text: '', reasoning: '', reasoningDone: false, toolCalls: [], closed: false };
}

export function emptyTurn(id: string, turnId: string): AssistantMessage {
  return { role: 'assistant', id, turnId, parts: [], streaming: true };
}

export function stepsOf(message: AssistantMessage): StepPart[] {
  return message.parts.filter((part): part is StepPart => part.kind === 'step');
}

/** All the model's text of a turn, steps joined by a blank line. */
export function turnText(message: AssistantMessage): string {
  return stepsOf(message)
    .map((step) => step.text)
    .filter((text) => text !== '')
    .join('\n\n');
}

export function turnToolCalls(message: AssistantMessage): ToolCallView[] {
  return stepsOf(message).flatMap((step) => step.toolCalls);
}
