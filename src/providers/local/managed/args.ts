import type { RuntimeBackend } from '../../../shared/runtime';

export interface LlamaServerInput {
  modelPath: string;
  port: number;
  /** The whole window the server is started with (see `totalContext`). */
  contextTokens: number;
  /** Conversations served at once; each gets `usableWindow(contextTokens, parallel)`. */
  parallel: number;
  backend: Exclude<RuntimeBackend, 'auto'>;
  /** Layers to put on the graphics card; undefined means all of them on a graphics build, none on the plain one. */
  gpuLayers?: number;
}

/** More layers than any model has: llama-server reads it as "everything that fits". */
const ALL_GPU_LAYERS = 99;

/**
 * The whole window to start the server with so that every one of `parallel`
 * conversations gets `perConversation` tokens. llama-server divides its
 * window evenly over its slots, so asking for 16K with four slots would give
 * four 4K conversations, which is not what the owner chose.
 */
export function totalContext(perConversation: number, parallel: number): number {
  return Math.floor(perConversation) * Math.max(1, Math.floor(parallel));
}

/**
 * The command line of llama-server for these settings.
 *
 * - Always bound to loopback, on an explicit port: the managed runner is
 *   never reachable from the network, and never on the server's default
 *   port where something else may already listen.
 * - `--jinja` so the model's own chat template is used; without it
 *   llama-server answers tool calls as plain text.
 * - Layers go to the graphics card only on a build that has one to use;
 *   the plain build is not handed a flag it may refuse.
 *
 * The long spellings are used because they have been stable across
 * llama.cpp releases. Tested against the stand-in program only.
 */
export function llamaServerArgs(input: LlamaServerInput): string[] {
  const args = [
    '--model',
    input.modelPath,
    '--host',
    '127.0.0.1',
    '--port',
    String(input.port),
    '--ctx-size',
    String(Math.floor(input.contextTokens)),
    '--parallel',
    String(Math.max(1, Math.floor(input.parallel))),
    '--jinja',
  ];
  if (input.backend !== 'cpu') args.push('--n-gpu-layers', String(input.gpuLayers ?? ALL_GPU_LAYERS));
  return args;
}

/**
 * What one conversation can use. llama-server divides its window evenly over
 * its slots, so four slots on a 32K window are four 8K conversations: the
 * figure the app plans with is this one, never the loaded total.
 *
 * The earlier project held every local server to one flat
 * figure instead, and on a large machine spent a quarter of a 262,144-token
 * window, summarising a long task every few minutes. The share is computed
 * from what is really loaded and how many conversations really share it.
 */
export function usableWindow(loadedContext: number, parallel: number): number {
  return Math.floor(loadedContext / Math.max(1, Math.floor(parallel)));
}

/**
 * The window of one conversation as the running server reports it in
 * `/props`. Current llama-server states the per-slot figure in
 * `default_generation_settings.n_ctx`; a top-level `n_ctx` (older builds)
 * is the whole window and is divided here. Undefined when the answer
 * names no window: the app then refuses to guess one.
 */
export function perSlotFromProps(props: unknown, parallel: number): { perSlot: number; loaded: number } | undefined {
  if (typeof props !== 'object' || props === null) return undefined;
  const record = props as Record<string, unknown>;
  const slots = positive(record.total_slots) ?? Math.max(1, Math.floor(parallel));
  const settings = record.default_generation_settings;
  const perSlot = typeof settings === 'object' && settings !== null ? positive((settings as Record<string, unknown>).n_ctx) : undefined;
  if (perSlot !== undefined) return { perSlot, loaded: perSlot * slots };
  const whole = positive(record.n_ctx);
  if (whole !== undefined) return { perSlot: usableWindow(whole, slots), loaded: whole };
  return undefined;
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}
