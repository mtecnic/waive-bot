import type { DetectedRuntime, ModelInfo } from '../../shared/models';
import { bool, getJson, isObject, objects, positiveInt, smallest, str, type JsonObject, whereIs, type ProbeEnv } from './generic';

export const LLAMACPP_CONTEXT_FIX =
  'Restart llama-server with -c 65536 (and --jinja so that tool calling works).';

const ROUTER_CONTEXT_WARNING =
  'llama-server is running in router mode, where each model has its own context length and none can be read ' +
  'until a model is loaded. Make sure models are started with a context of at least 64,000 tokens ' +
  '(-c 65536, and --jinja so that tool calling works).';

/** Router mode (started without a model): /props describes the router, not a model. */
function isRouter(props: JsonObject, settings: JsonObject): boolean {
  return props.role === 'router' || (settings.n_ctx === 0 && props.model_path === 'none');
}

/**
 * Router mode lists every model it could serve in /v1/models, each with a
 * `status.value`; only "loaded" ones are in memory. A loaded model's context
 * is read from `/props?model=<id>` when the server answers that.
 */
async function probeRouter(rootUrl: string, env: ProbeEnv, list: unknown): Promise<DetectedRuntime> {
  const entries = isObject(list) ? objects(list.data) : [];
  const models = await Promise.all(
    entries.map(async (entry): Promise<ModelInfo | undefined> => {
      const id = str(entry.id);
      if (id === undefined) return undefined;
      const loaded = isObject(entry.status) && entry.status.value === 'loaded';
      const info: ModelInfo = { id, loaded };
      if (!loaded) return info;
      const props = await getJson(env, `${rootUrl}/props?model=${encodeURIComponent(id)}`);
      const settings = isObject(props) ? props.default_generation_settings : undefined;
      const ctx = isObject(settings) ? positiveInt(settings.n_ctx) : undefined;
      if (ctx !== undefined) info.contextLength = ctx;
      return info;
    }),
  );
  const known = models.filter((m): m is ModelInfo => m !== undefined);
  const loaded = known.filter((m) => m.loaded === true);
  const contexts = loaded.map((m) => m.contextLength);
  // One loaded model with an unreadable context makes the whole answer unknown.
  const loadedContext = loaded.length > 0 && contexts.every((c) => c !== undefined) ? Math.min(...contexts) : undefined;
  return {
    kind: 'llamacpp',
    rootUrl,
    openaiBaseUrl: `${rootUrl}/v1`,
    ...whereIs(rootUrl),
    models: known,
    loadedContext,
    contextSource: loadedContext === undefined ? 'unknown' : 'llamacpp-props',
    warnings: loadedContext === undefined ? [ROUTER_CONTEXT_WARNING] : [],
  };
}

/**
 * llama-server: fingerprinted by `GET /props`, whose
 * `default_generation_settings.n_ctx` is the context each slot really has
 * (it already accounts for --parallel splitting the window). Model ids come
 * from `GET /v1/models`.
 *
 * In router mode (started without a model) /props still answers, with
 * `role: "router"` and an n_ctx of 0; see probeRouter.
 */
export async function probeLlamaCpp(rootUrl: string, env: ProbeEnv): Promise<DetectedRuntime | undefined> {
  const [props, list] = await Promise.all([getJson(env, `${rootUrl}/props`), getJson(env, `${rootUrl}/v1/models`)]);
  if (!isObject(props) || !isObject(props.default_generation_settings)) return undefined;
  if (isRouter(props, props.default_generation_settings)) return probeRouter(rootUrl, env, list);

  // What was loaded, not what the weights could hold: /props first, then the list's `meta.n_ctx`.
  // `meta.n_ctx_train` is never used here; a prompt sized for it would be refused.
  const listEntries = isObject(list) ? objects(list.data) : [];
  const listedLoaded = smallest(listEntries.map((m) => (isObject(m.meta) ? positiveInt(m.meta.n_ctx) : undefined)));
  const loadedContext = positiveInt(props.default_generation_settings.n_ctx) ?? listedLoaded;
  const supportsVision = isObject(props.modalities) ? bool(props.modalities.vision) : undefined;
  // Key name taken from common/jinja/caps.h (to_map); the server README only shows an empty object.
  const supportsTools = isObject(props.chat_template_caps) ? bool(props.chat_template_caps.supports_tools) : undefined;

  const ids = isObject(list) ? objects(list.data).map((m) => str(m.id)) : [];
  // An older build without /v1/models still serves its one model; the path is the only name it has.
  if (ids.length === 0) ids.push(str(props.model_alias) ?? str(props.model_path));

  const models: ModelInfo[] = [];
  for (const id of ids) {
    if (id === undefined) continue;
    const info: ModelInfo = { id, loaded: true };
    if (loadedContext !== undefined) info.contextLength = loadedContext;
    if (supportsTools !== undefined) info.supportsTools = supportsTools;
    if (supportsVision !== undefined) info.supportsVision = supportsVision;
    models.push(info);
  }

  return {
    kind: 'llamacpp',
    rootUrl,
    openaiBaseUrl: `${rootUrl}/v1`,
    ...whereIs(rootUrl),
    models,
    loadedContext,
    contextSource: loadedContext === undefined ? 'unknown' : 'llamacpp-props',
    warnings: [],
  };
}
