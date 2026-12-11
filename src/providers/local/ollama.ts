import type { DetectedRuntime, ModelInfo } from '../../shared/models';
import { formatTokens, getJson, isObject, objects, positiveInt, smallest, str, whereIs, type ProbeEnv } from './generic';
import { MIN_AGENT_CONTEXT } from '../../shared/settings';

export const OLLAMA_CONTEXT_FIX =
  `Ollama's OpenAI-compatible API cannot set the context per request, so the fix is on the server: ` +
  `set OLLAMA_CONTEXT_LENGTH (or the context length slider in the Ollama app) to at least ` +
  `${String(MIN_AGENT_CONTEXT)}, then reload the model.`;

/**
 * Ollama: fingerprinted by `GET /api/tags` (`{ models: [{ name }] }`, and
 * none of the OpenAI list fields).
 * The real context of each LOADED model comes from `GET /api/ps`
 * (`models[].context_length`); the size in /api/tags or /api/show is the
 * model's maximum, not what the server actually allocated.
 */
export async function probeOllama(rootUrl: string, env: ProbeEnv): Promise<DetectedRuntime | undefined> {
  const [tags, ps] = await Promise.all([getJson(env, `${rootUrl}/api/tags`), getJson(env, `${rootUrl}/api/ps`)]);
  if (!isObject(tags) || !Array.isArray(tags.models)) return undefined;
  // Some llama-server builds answer /api/tags for Ollama compatibility, with
  // the OpenAI list fields alongside `models`. Ollama itself sends neither.
  if (tags.object === 'list' || Array.isArray(tags.data)) return undefined;

  // name -> loaded context (undefined when an older Ollama omits context_length).
  const running = new Map<string, number | undefined>();
  if (isObject(ps)) {
    for (const m of objects(ps.models)) {
      const ctx = positiveInt(m.context_length);
      for (const key of [str(m.name), str(m.model)]) {
        if (key !== undefined) running.set(key, ctx);
      }
    }
  }

  const models: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const m of objects(tags.models)) {
    const id = str(m.name) ?? str(m.model);
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const loaded = running.has(id);
    const contextLength = running.get(id);
    models.push(contextLength === undefined ? { id, loaded } : { id, loaded, contextLength });
  }
  // A running model that /api/tags does not list (e.g. removed while loaded) is still usable.
  for (const [id, contextLength] of running) {
    if (seen.has(id)) continue;
    seen.add(id);
    models.push(contextLength === undefined ? { id, loaded: true } : { id, loaded: true, contextLength });
  }

  const loadedContext = smallest([...running.values()]);
  const warnings: string[] = [];
  if (running.size === 0) {
    warnings.push(
      `No model is loaded in Ollama, so its real context length cannot be read yet. Ollama picks the context ` +
        `from the available VRAM (as low as ${formatTokens(4096)} tokens), which is too small for agents. ` +
        OLLAMA_CONTEXT_FIX,
    );
  } else if (loadedContext === undefined) {
    warnings.push(
      `This Ollama version does not report the loaded context length, so it cannot be checked. ` +
        `Update Ollama, and make sure the context is large enough: ${OLLAMA_CONTEXT_FIX}`,
    );
  }

  return {
    kind: 'ollama',
    rootUrl,
    openaiBaseUrl: `${rootUrl}/v1`,
    ...whereIs(rootUrl),
    models,
    loadedContext,
    contextSource: loadedContext === undefined ? 'unknown' : 'ollama-ps',
    warnings,
  };
}

// ----- Ollama's own API (the direct connection, ledger rows P-342 and P-023) -----

/** The server root for an address that may still end in the compatible API's `/v1`. Ollama's own API lives at the root. */
export function ollamaRoot(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '').replace(/\/v1$/i, '').replace(/\/+$/, '');
}

/** Past this, the memory Ollama sets aside for a window outweighs the gain: a model that ran well stops fitting on an ordinary graphics card. A window the owner typed is asked for in full. */
export const OLLAMA_MAX_AUTO_CONTEXT = 32_768;

const VERSION_TTL_MS = 10 * 60 * 1000;
const VERSION_TIMEOUT_MS = 3000;
const MAX_CACHED_SERVERS = 32;
const versions = new Map<string, { version: string; at: number }>();

/**
 * The server's version from `GET /api/version` (`{ "version": "0.11.4" }`),
 * remembered per server for ten minutes so a turn does not ask every time.
 * Undefined when the server does not say; that answer is not remembered, and
 * callers then take the cautious path.
 */
export async function ollamaVersion(rootUrl: string, doFetch: typeof fetch, signal?: AbortSignal, now: number = Date.now()): Promise<string | undefined> {
  const root = ollamaRoot(rootUrl);
  const known = versions.get(root);
  if (known !== undefined && now - known.at < VERSION_TTL_MS) return known.version;
  const timeout = AbortSignal.timeout(VERSION_TIMEOUT_MS);
  const body = await getJson({ fetch: doFetch, signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]) }, `${root}/api/version`);
  const version = isObject(body) ? str(body.version) : undefined;
  if (version === undefined || !/^\d+\.\d+/.test(version)) return undefined;
  versions.delete(root);
  versions.set(root, { version, at: now });
  while (versions.size > MAX_CACHED_SERVERS) {
    const oldest = versions.keys().next();
    if (oldest.done === true) break;
    versions.delete(oldest.value);
  }
  return version;
}

/** Tests: forget every remembered version. */
export function forgetOllamaVersions(): void {
  versions.clear();
}

/**
 * Whether this server takes `think` as a level ("low", "medium", "high").
 * Before 0.11 the field is a plain boolean, and a string is a refused
 * request ("cannot unmarshal string into Go struct field ChatRequest.think
 * of type bool"). An unknown version is treated as an old one: a boolean is
 * accepted by every version.
 */
export function ollamaTakesThinkLevels(version: string | undefined): boolean {
  const match = version === undefined ? null : /^(\d+)\.(\d+)/.exec(version);
  if (match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 0 || minor >= 11;
}

/** The most a model can hold, from `POST /api/show`: `model_info["<architecture>.context_length"]`. */
export function ollamaShowContext(showBody: unknown): number | undefined {
  if (!isObject(showBody) || !isObject(showBody.model_info)) return undefined;
  for (const [key, value] of Object.entries(showBody.model_info)) {
    if (key.endsWith('.context_length')) return positiveInt(value);
  }
  return undefined;
}

/** What `POST /api/show` says a model can do: `capabilities: ["completion", "tools", "vision", "thinking"]`. Undefined on servers that do not say. */
export function ollamaShowCapabilities(showBody: unknown): { tools: boolean; vision: boolean } | undefined {
  if (!isObject(showBody) || !Array.isArray(showBody.capabilities)) return undefined;
  const list = showBody.capabilities.filter((entry): entry is string => typeof entry === 'string');
  return { tools: list.includes('tools'), vision: list.includes('vision') };
}

/**
 * The window to ask for with a request on the direct connection: the one the
 * owner typed, in full; otherwise the detected one, up to
 * OLLAMA_MAX_AUTO_CONTEXT; with nothing detected, that ceiling itself.
 */
export function ollamaNumCtx(ownerTyped: number | undefined, detected: number | undefined): number {
  if (ownerTyped !== undefined && ownerTyped > 0) return ownerTyped;
  return Math.min(detected !== undefined && detected > 0 ? detected : OLLAMA_MAX_AUTO_CONTEXT, OLLAMA_MAX_AUTO_CONTEXT);
}
