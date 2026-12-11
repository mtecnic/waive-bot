import type { ChatMessage, ModelStreamEvent, ToolDefinition } from '../shared/events';
import type { ModelInfo } from '../shared/models';
import type { ProviderConfig } from '../shared/settings';

export interface ChatRequest {
  /** Model id as the endpoint expects it (no provider prefix). */
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  toolChoice?: 'auto' | 'none' | 'required';
  maxOutputTokens?: number;
  temperature?: number;
  /** Nucleus sampling. Sent only where the wire protocol has a field for it. */
  topP?: number;
  /** Top-k sampling. Sent only where the wire protocol has a field for it (local runtimes). */
  topK?: number;
  /**
   * The context window to load the model with, where a runtime takes it per
   * request (Ollama's own API). Ignored by every other adapter.
   */
  numCtx?: number;
  /** Unset leaves thinking to the model's own default. Mapped per runtime by the adapter. */
  thinking?: 'off' | 'on';
  /** Reasoning effort; mapped down to what the runtime accepts and placed where it reads it. */
  effort?: 'low' | 'medium' | 'high' | 'xhigh';
  /**
   * Reasoning characters after which, with no text or tool call yet, the
   * call is treated as a thinking runaway and ended. Unset means no limit.
   */
  runawayChars?: number;
}

export interface AdapterContext {
  config: ProviderConfig;
  /** Secret for this provider, or null when auth is 'none' or nothing is stored. */
  apiKey: string | null;
  /** Injectable for tests. Defaults to globalThis.fetch. */
  fetch?: typeof fetch;
}

/**
 * One implementation per API family. `stream` never throws for provider or
 * network failures: it yields an `error` event followed by `finish` with
 * reason 'error'. On abort it yields `finish` with reason 'aborted'. Every
 * stream ends with exactly one `finish` event. The adapter does not emit
 * `start`; the caller does.
 */
export interface WireAdapter {
  stream(ctx: AdapterContext, req: ChatRequest, signal: AbortSignal): AsyncIterable<ModelStreamEvent>;
  /** Throws a ProviderError-shaped object (see errors.ts) on failure. */
  listModels(ctx: AdapterContext, signal?: AbortSignal): Promise<ModelInfo[]>;
}

/**
 * Clock and timers, injectable so watchdogs, back-off and schedulers can be
 * tested without waiting. Defaults everywhere are the real ones.
 */
export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** Epoch milliseconds. */
  now(): number;
}

export const REAL_TIMERS: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};
