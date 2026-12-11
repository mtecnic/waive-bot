import type { DetectedRuntime, ModelInfo } from '../../shared/models';
import { bool, getJson, isObject, objects, positiveInt, smallest, str, type JsonObject, whereIs, type ProbeEnv } from './generic';

export const LMSTUDIO_CONTEXT_FIX =
  'Reload the model in LM Studio with a larger context length (at least 64,000 tokens).';

function toolUseWarning(id: string): string {
  return (
    `The model "${id}" loaded in LM Studio is not trained for tool use, so agent tool calls will be unreliable. ` +
    `Load a model that LM Studio marks as supporting tool use.`
  );
}

/** Embedding models cannot chat; v1 calls them "embedding", v0 "embeddings". */
function isChatModel(entry: JsonObject): boolean {
  const type = str(entry.type);
  return type === undefined || !type.startsWith('embedding');
}

/** Native REST API v1: `{ models: [{ key, loaded_instances: [{ config: { context_length } }], capabilities }] }`. */
function parseV1(body: JsonObject): ModelInfo[] {
  const models: ModelInfo[] = [];
  for (const entry of objects(body.models).filter(isChatModel)) {
    const id = str(entry.key);
    if (id === undefined) continue;
    const instances = objects(entry.loaded_instances);
    const info: ModelInfo = { id, loaded: instances.length > 0 };
    // Only the loaded value is real; max_context_length is what the model could use, not what it has.
    const ctx = smallest(instances.map((i) => (isObject(i.config) ? positiveInt(i.config.context_length) : undefined)));
    if (ctx !== undefined) info.contextLength = ctx;
    if (isObject(entry.capabilities)) {
      const tools = bool(entry.capabilities.trained_for_tool_use);
      const vision = bool(entry.capabilities.vision);
      if (tools !== undefined) info.supportsTools = tools;
      if (vision !== undefined) info.supportsVision = vision;
    }
    models.push(info);
  }
  return models;
}

/**
 * Older REST API v0: `{ data: [{ id, type, state: "loaded", loaded_context_length, capabilities: ["tool_use"] }] }`.
 * `capabilities` is omitted by some v0 builds, in which case tool support is left unknown rather than false.
 */
function parseV0(body: JsonObject): ModelInfo[] {
  const models: ModelInfo[] = [];
  for (const entry of objects(body.data).filter(isChatModel)) {
    const id = str(entry.id);
    if (id === undefined) continue;
    const loaded = entry.state === 'loaded';
    const info: ModelInfo = { id, loaded };
    const ctx = loaded ? positiveInt(entry.loaded_context_length) : undefined;
    if (ctx !== undefined) info.contextLength = ctx;
    if (Array.isArray(entry.capabilities)) info.supportsTools = entry.capabilities.includes('tool_use');
    if (entry.type === 'vlm') info.supportsVision = true;
    models.push(info);
  }
  return models;
}

/**
 * Other servers (Lemonade, for one) answer /api/v0/models with the plain
 * OpenAI list, so the path alone identifies nothing. These fields are
 * LM Studio's own additions to each entry.
 */
function isLmStudioV0Entry(entry: JsonObject): boolean {
  return (
    entry.state === 'loaded' ||
    entry.state === 'not-loaded' ||
    typeof entry.max_context_length === 'number' ||
    typeof entry.compatibility_type === 'string'
  );
}

/**
 * LM Studio: fingerprinted by its native REST API, which (unlike its
 * OpenAI-compatible /v1/models) reports the context each loaded instance
 * was actually given.
 */
export async function probeLmStudio(rootUrl: string, env: ProbeEnv): Promise<DetectedRuntime | undefined> {
  const [v1, v0] = await Promise.all([
    getJson(env, `${rootUrl}/api/v1/models`),
    getJson(env, `${rootUrl}/api/v0/models`),
  ]);

  let models: ModelInfo[];
  if (isObject(v1) && Array.isArray(v1.models)) {
    models = parseV1(v1);
  } else if (isObject(v0) && objects(v0.data).some(isLmStudioV0Entry)) {
    models = parseV0(v0);
  } else {
    return undefined;
  }

  const loaded = models.filter((m) => m.loaded === true);
  const loadedContext = smallest(loaded.map((m) => m.contextLength));
  const warnings: string[] = [];
  if (loaded.length === 0) {
    warnings.push(
      `No model is loaded in LM Studio, so its real context length cannot be read yet. ` +
        `Load a model with a context length of at least 64,000 tokens.`,
    );
  }
  for (const m of loaded) {
    if (m.supportsTools === false) warnings.push(toolUseWarning(m.id));
  }

  return {
    kind: 'lmstudio',
    rootUrl,
    openaiBaseUrl: `${rootUrl}/v1`,
    ...whereIs(rootUrl),
    models,
    loadedContext,
    contextSource: loadedContext === undefined ? 'unknown' : 'lmstudio-loaded-instance',
    warnings,
  };
}

/**
 * The context one model is really loaded with, read again from the server.
 *
 * LM Studio loads a model on first use with its own default context (often
 * 4,096), while before that it can only report what the model could support.
 * So a figure read before the first reply says nothing about the window the
 * conversation actually has; this is called again once a reply has come
 * back, when the model is certainly loaded. Undefined when the model is not
 * loaded or the server did not answer: the caller keeps what it had.
 */
export async function rereadLmStudioContext(rootUrl: string, modelId: string, env: ProbeEnv): Promise<number | undefined> {
  const runtime = await probeLmStudio(rootUrl, env).catch(() => undefined);
  const model = runtime?.models.find((m) => m.id === modelId);
  return model?.loaded === true ? model.contextLength : undefined;
}
