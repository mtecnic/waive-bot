import type { DetectedRuntime, ModelInfo, RuntimeLocation } from '../../shared/models';
import { MIN_AGENT_CONTEXT } from '../../shared/settings';
import { isLoopbackHost } from '../../shared/url';
import { listedContext } from '../adapters/openaiChat';

/** What a single probe needs: the (injectable) fetch and the per-port deadline. */
export interface ProbeEnv {
  fetch: typeof fetch;
  signal: AbortSignal;
}

export type JsonObject = Record<string, unknown>;

export function isObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function objects(v: unknown): JsonObject[] {
  return Array.isArray(v) ? v.filter(isObject) : [];
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** Context sizes are only meaningful as positive integers; anything else is treated as "not reported". */
export function positiveInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

export function bool(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}

export function smallest(values: Array<number | undefined>): number | undefined {
  const known = values.filter((n): n is number => n !== undefined);
  return known.length > 0 ? Math.min(...known) : undefined;
}

/**
 * GET a JSON document, or undefined for any failure (refused connection,
 * timeout, non-2xx, non-JSON body). Probing must never throw: a dead port is
 * the normal case.
 */
export async function getJson(env: ProbeEnv, url: string): Promise<unknown> {
  try {
    const res = await env.fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: env.signal,
      // A loopback server must not be able to bounce the probe to another host.
      redirect: 'error',
    });
    if (!res.ok) {
      // Drain so the socket is released rather than held until GC.
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    return (await res.json()) as unknown;
  } catch {
    return undefined;
  }
}

/** The `host` and `location` fields every probe result carries, derived from the URL that answered. */
export function whereIs(rootUrl: string): { host: string; location: RuntimeLocation } {
  let host = '';
  try {
    host = new URL(rootUrl).hostname;
  } catch {
    /* an unparsable root cannot be loopback either */
  }
  return { host, location: isLoopbackHost(host) ? 'this-pc' : 'network' };
}

export function formatTokens(n: number): string {
  return n.toLocaleString('en-US');
}

/** The below-minimum warning shared by every runtime: loaded value, requirement, runtime-specific fix. */
export function lowContextWarning(runtimeLabel: string, loaded: number, fix: string): string {
  return (
    `${runtimeLabel} has a model loaded with a context of ${formatTokens(loaded)} tokens, ` +
    `but agents need at least ${formatTokens(MIN_AGENT_CONTEXT)}. ${fix}`
  );
}

export const GENERIC_CONTEXT_FIX =
  'Restart the server with a larger context window (for vLLM: --max-model-len 65536, if the model supports it).';

/**
 * Which server software a model list comes from, read from the list itself.
 * Servers write their own name in `owned_by` (vLLM writes "vllm", llama.cpp
 * "llamacpp"); a `digest` on an entry is something only Ollama adds. Lumping
 * everything that is not Ollama together loses the one distinction that
 * changes where the context window is found.
 */
export type ServerGuess = 'vllm' | 'llamacpp' | 'ollama' | 'sglang' | 'tgi';

const OWNERS: Readonly<Record<string, ServerGuess>> = {
  vllm: 'vllm',
  llamacpp: 'llamacpp',
  'llama.cpp': 'llamacpp',
  ollama: 'ollama',
  sglang: 'sglang',
};

export function guessServer(entries: readonly JsonObject[]): ServerGuess | undefined {
  for (const entry of entries) {
    const owner = str(entry.owned_by)?.toLowerCase();
    if (owner !== undefined && Object.hasOwn(OWNERS, owner)) return OWNERS[owner];
  }
  if (entries.some((entry) => typeof entry.digest === 'string')) return 'ollama';
  return undefined;
}

/** POST a small JSON body and read a JSON answer, or undefined for any failure. Same rules as getJson. */
async function postJson(env: ProbeEnv, url: string, body: unknown): Promise<unknown> {
  try {
    const res = await env.fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: env.signal,
      redirect: 'error',
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    return (await res.json()) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The context window a server states outside its model list, for a server
 * whose list names none: `/tokenize` (vLLM answers with `max_model_len`
 * beside the count), then Text Generation Inference's `/info`
 * (`max_total_tokens`), then SGLang's `/server_info`
 * (`max_total_num_tokens`). Each is one cheap request that generates nothing.
 * Only ever what the server said; undefined when it said nothing.
 */
export async function statedContext(rootUrl: string, env: ProbeEnv, modelId?: string): Promise<number | undefined> {
  const tokenized = await postJson(env, `${rootUrl}/tokenize`, { ...(modelId !== undefined ? { model: modelId } : {}), prompt: '.' });
  const fromTokenize = isObject(tokenized) ? positiveInt(tokenized.max_model_len) : undefined;
  if (fromTokenize !== undefined) return fromTokenize;
  const info = await getJson(env, `${rootUrl}/info`);
  const fromInfo = isObject(info) ? positiveInt(info.max_total_tokens) : undefined;
  if (fromInfo !== undefined) return fromInfo;
  const serverInfo = await getJson(env, `${rootUrl}/server_info`);
  return isObject(serverInfo) ? positiveInt(serverInfo.max_total_num_tokens) : undefined;
}

/**
 * Which server this is, for a server whose model list does not say. The
 * list is read first (it costs nothing); only when it names nobody are two
 * more routes asked, at once:
 *
 * - `/get_model_info` is SGLang's: it answers with `model_path` or
 *   `is_generation`.
 * - `/version` answering `{ version }` is vLLM's. Together with a
 *   `max_model_len` on a list entry it is certain; alone it is taken as
 *   vLLM only because every server with a fingerprint of its own (Ollama,
 *   LM Studio, llama-server) has been ruled out before a caller gets here.
 *
 * To be used only for a port on this computer or an address the owner
 * typed: a sweep of the local network asks strangers' machines as little
 * as it can, and does not call this.
 */
export async function askServer(rootUrl: string, env: ProbeEnv, entries: readonly JsonObject[]): Promise<ServerGuess | undefined> {
  const fromList = guessServer(entries);
  if (fromList !== undefined) return fromList;
  const [modelInfo, version] = await Promise.all([getJson(env, `${rootUrl}/get_model_info`), getJson(env, `${rootUrl}/version`)]);
  if (isObject(modelInfo) && (str(modelInfo.model_path) !== undefined || modelInfo.is_generation !== undefined)) return 'sglang';
  if (isObject(version) && str(version.version) !== undefined) return 'vllm';
  return undefined;
}

/** How to enlarge the window on a server that was identified by name, where that differs from the general advice. */
export const SERVER_CONTEXT_FIX: Readonly<Partial<Record<ServerGuess, { label: string; fix: string }>>> = {
  vllm: { label: 'vLLM', fix: 'Restart vLLM with a larger context window: --max-model-len 65536, if the model supports it.' },
  sglang: { label: 'SGLang', fix: 'Restart SGLang with a larger context window: --context-length 65536, if the model supports it.' },
};

export interface IdentifiedRuntime {
  runtime: DetectedRuntime;
  /** The server software, when the list or the server itself named it. */
  server?: ServerGuess;
}

/**
 * `probeGeneric`, and in addition asks the server what it is (`askServer`).
 * Only for a port on this computer or an address the owner typed.
 */
export async function probeGenericIdentified(rootUrl: string, env: ProbeEnv, basePath = '/v1'): Promise<IdentifiedRuntime | undefined> {
  return probeList(rootUrl, env, basePath, true);
}

/**
 * Any OpenAI-compatible server: `GET {basePath}/models` returning
 * `{ data: [{ id }] }`.
 *
 * The context window is looked for where each kind of server puts it, most
 * direct first: the list entry (`max_model_len` on vLLM, `context_length`,
 * `max_context_length`, `context_window` elsewhere, `meta.n_ctx` before
 * `meta.n_ctx_train` on llama.cpp), then the routes in `statedContext`.
 * A server that states nothing anywhere keeps an unknown context.
 */
export async function probeGeneric(
  rootUrl: string,
  env: ProbeEnv,
  basePath = '/v1',
): Promise<DetectedRuntime | undefined> {
  return (await probeList(rootUrl, env, basePath, false))?.runtime;
}

async function probeList(rootUrl: string, env: ProbeEnv, basePath: string, ask: boolean): Promise<IdentifiedRuntime | undefined> {
  const body = await getJson(env, `${rootUrl}${basePath}/models`);
  if (!isObject(body) || !Array.isArray(body.data)) return undefined;

  const entries = objects(body.data);
  const models: ModelInfo[] = [];
  for (const entry of entries) {
    const id = str(entry.id);
    if (id === undefined) continue;
    const contextLength = listedContext(entry);
    models.push(contextLength === undefined ? { id } : { id, contextLength, loaded: true });
  }

  let loadedContext = smallest(models.map((m) => m.contextLength));
  if (loadedContext === undefined && models.length > 0) {
    // One server-wide figure: it is what every model on this server is served with.
    const stated = await statedContext(rootUrl, env, models[0]?.id);
    if (stated !== undefined) {
      loadedContext = stated;
      for (const model of models) {
        model.contextLength = stated;
        model.loaded = true;
      }
    }
  }
  const server = ask ? await askServer(rootUrl, env, entries) : guessServer(entries);
  const runtime: DetectedRuntime = {
    // A llama-server reached this way (its /props switched off) is still a llama-server.
    kind: server === 'llamacpp' ? 'llamacpp' : server === 'ollama' ? 'ollama' : 'openai-compatible',
    rootUrl,
    openaiBaseUrl: `${rootUrl}${basePath}`,
    ...whereIs(rootUrl),
    models,
    loadedContext,
    contextSource: loadedContext === undefined ? 'unknown' : 'models-endpoint',
    warnings: [],
  };
  return server === undefined ? { runtime } : { runtime, server };
}
