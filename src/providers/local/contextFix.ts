import type { ContextFixOffer, ContextFixResult } from '../../shared/providersExtra';
import type { ModelRef, ProviderConfig } from '../../shared/settings';
import type { LocalRuntimeKind } from '../../shared/models';
import { isObject, objects, positiveInt, str } from './generic';

/**
 * The one-tap fix for a model loaded with too little context (M4, O4, the
 * Ollama half of P-342).
 *
 * An offer exists only where the server's own interface can really apply
 * it:
 *
 * - Ollama: its OpenAI-compatible API cannot set the context per request, so
 *   the fix is a copy of the model that carries a larger one. `POST
 *   /api/create` with `from` and `parameters.num_ctx` makes it (no download:
 *   the copy shares the model's files), `POST /api/show` confirms the copy
 *   holds the setting, and the page then points the role at the copy.
 * - LM Studio: `POST /api/v1/models/load` with `context_length` loads the
 *   model again (after `POST /api/v1/models/unload` of what is loaded), as
 *   documented in LM Studio's REST API pages for the v1 API. Older builds
 *   without that API answer 404 and the written fix stays.
 * - llama-server and servers of no known kind take their context at start-up
 *   only: no offer, the written fix stays.
 *
 * The target is 32,768, not more. The earlier project capped a detected
 * window there because the memory Ollama sets aside grows with the window:
 * past that, a model that ran well stops fitting on an ordinary graphics
 * card and falls back to the processor.
 *
 * NOT RUN AGAINST A REAL SERVER. Everything here is built from the servers'
 * published interfaces and exercised only against test/fixtures/mockRuntimes.ts.
 */

/** The context the fix asks for. See the note above for why it is not the 64,000 the health check prefers. */
export const FIX_TARGET_CONTEXT = 32_768;
/** What a copy made here is called: "<model>-ctx32k:<tag>". Seen again, it tells the offer that the fix was already applied. */
export const VARIANT_SUFFIX = '-ctx32k';

export interface ContextFixTarget {
  ref: ModelRef;
  provider: ProviderConfig;
  modelId: string;
  /** What kind of server this is, when detection could tell. */
  kind?: LocalRuntimeKind;
  /** The context the model has loaded now, when known. */
  loadedContext?: number;
  apiKey: string | null;
  fetch?: typeof fetch;
}

/** "qwen3:8b" -> "qwen3-ctx32k:8b"; "library/qwen3" -> "library/qwen3-ctx32k:latest". */
export function ollamaVariantName(modelId: string): string {
  const slash = modelId.lastIndexOf('/');
  const colon = modelId.indexOf(':', slash + 1);
  const name = colon === -1 ? modelId : modelId.slice(0, colon);
  const tag = colon === -1 ? 'latest' : modelId.slice(colon + 1);
  return `${name}${VARIANT_SUFFIX}:${tag === '' ? 'latest' : tag}`;
}

function isVariant(modelId: string): boolean {
  return modelId.includes(`${VARIANT_SUFFIX}:`) || modelId.endsWith(VARIANT_SUFFIX);
}

/**
 * Whether a local model's context can be enlarged with one click on its own
 * server, and what that would do. Pure: it asks the server nothing.
 */
export function contextFixOffer(target: ContextFixTarget): ContextFixOffer | null {
  if (!target.provider.local) return null;
  // Already at least as large as the fix would make it: there is nothing to offer.
  if (target.loadedContext !== undefined && target.loadedContext >= FIX_TARGET_CONTEXT) return null;
  if (target.kind === 'ollama') {
    // A copy of a copy would only repeat what did not help.
    if (isVariant(target.modelId)) return null;
    return {
      kind: 'ollama-variant',
      label: 'Give this model more memory',
      targetContext: FIX_TARGET_CONTEXT,
      note:
        'Makes a copy of this model in Ollama that can keep more in mind, and switches to it. Nothing is downloaded. ' +
        'The copy needs more of this computer\'s memory, so it may answer more slowly.',
    };
  }
  if (target.kind === 'lmstudio') {
    return {
      kind: 'lmstudio-reload',
      label: 'Load this model again with more memory',
      targetContext: FIX_TARGET_CONTEXT,
      note:
        'Asks LM Studio to load this model again so it can keep more in mind. This takes a moment, and anything the model is answering right now is cut off. ' +
        'It needs more of this computer\'s memory, so it may answer more slowly.',
    };
  }
  // llama-server and unknown servers set the context when they start; only a restart changes it.
  return null;
}

function rootOf(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
}

type Call = { ok: true; status: number; body: unknown } | { ok: false; status: number; body: unknown };

async function call(target: ContextFixTarget, method: 'GET' | 'POST' | 'DELETE', path: string, body: unknown, signal: AbortSignal): Promise<Call> {
  const doFetch = target.fetch ?? fetch;
  const response = await doFetch(`${rootOf(target.provider.baseUrl)}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(target.apiKey !== null && target.apiKey !== '' ? { authorization: `Bearer ${target.apiKey}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(await response.text());
  } catch {
    parsed = undefined;
  }
  return { ok: response.ok, status: response.status, body: parsed };
}

/** The `num_ctx` line of the parameters text Ollama's show call returns ("num_ctx    32768"). */
export function numCtxOf(showBody: unknown): number | undefined {
  if (!isObject(showBody)) return undefined;
  const parameters = str(showBody.parameters);
  if (parameters === undefined) return undefined;
  const match = /^\s*num_ctx\s+(\d+)\s*$/m.exec(parameters);
  return match?.[1] === undefined ? undefined : positiveInt(Number(match[1]));
}

/** The most the model itself can hold: `model_info["<architecture>.context_length"]` in the show call. */
function ollamaMaxContext(showBody: unknown): number | undefined {
  if (!isObject(showBody) || !isObject(showBody.model_info)) return undefined;
  for (const [key, value] of Object.entries(showBody.model_info)) {
    if (key.endsWith('.context_length')) return positiveInt(value);
  }
  return undefined;
}

const fail = (message: string): ContextFixResult => ({ ok: false, message });

const NOT_REACHED = 'The model app did not answer, so nothing was changed. Make sure it is open, then try again.';
const NO_ROOM = 'This model cannot keep more in mind than it does now. Nothing was changed. A different model is the way forward.';

async function fixOllama(target: ContextFixTarget, signal: AbortSignal): Promise<ContextFixResult> {
  const shown = await call(target, 'POST', '/api/show', { model: target.modelId }, signal);
  if (!shown.ok) return fail('Ollama does not know this model any more, so nothing was changed. Pick the model again in Settings.');
  const max = ollamaMaxContext(shown.body);
  const wanted = max === undefined ? FIX_TARGET_CONTEXT : Math.min(FIX_TARGET_CONTEXT, max);
  if (target.loadedContext !== undefined && wanted <= target.loadedContext) return fail(NO_ROOM);

  const variant = ollamaVariantName(target.modelId);
  const created = await call(target, 'POST', '/api/create', { model: variant, from: target.modelId, parameters: { num_ctx: wanted }, stream: false }, signal);
  if (!created.ok || (isObject(created.body) && typeof created.body.error === 'string')) {
    return fail('Ollama could not make the copy, so nothing was changed. Your Ollama may be too old for this; update it, or use the written fix below.');
  }

  // Believed only once the server itself shows the setting on the copy.
  const check = await call(target, 'POST', '/api/show', { model: variant }, signal);
  const got = check.ok ? numCtxOf(check.body) : undefined;
  if (got === undefined || got < wanted) {
    // A copy that does not carry the setting is clutter; removing it is best effort.
    await call(target, 'DELETE', '/api/delete', { model: variant }, signal).catch(() => undefined);
    return fail('Ollama made the copy, but the copy does not have the larger memory, so it was removed and nothing was changed. Use the written fix below.');
  }
  return {
    ok: true,
    newModel: `${target.provider.id}/${variant}`,
    message: `Done. A copy of the model called ${variant} can now keep more in mind. It needs more memory, so check that it still answers quickly.`,
  };
}

async function fixLmStudio(target: ContextFixTarget, signal: AbortSignal): Promise<ContextFixResult> {
  const listed = await call(target, 'GET', '/api/v1/models', undefined, signal);
  if (!listed.ok || !isObject(listed.body)) {
    return fail('This LM Studio cannot be told to load a model from another app, so nothing was changed. Update LM Studio, or use the written fix below.');
  }
  const entry = objects(listed.body.models).find((model) => str(model.key) === target.modelId);
  if (entry === undefined) return fail('LM Studio does not list this model any more, so nothing was changed. Pick the model again in Settings.');
  const max = positiveInt(entry.max_context_length);
  const wanted = max === undefined ? FIX_TARGET_CONTEXT : Math.min(FIX_TARGET_CONTEXT, max);
  const instances = objects(entry.loaded_instances);
  const loadedNow = instances.map((instance) => (isObject(instance.config) ? positiveInt(instance.config.context_length) : undefined));
  if (instances.length > 0 && loadedNow.every((context) => context !== undefined && context >= wanted)) return fail(NO_ROOM);

  const load = (contextLength: number | undefined): Promise<Call> =>
    call(target, 'POST', '/api/v1/models/load', { model: target.modelId, ...(contextLength !== undefined ? { context_length: contextLength } : {}), echo_load_config: true }, signal);

  // What is loaded goes first: a second copy beside it would need the memory of both, and requests could still land on the small one.
  for (const instance of instances) {
    const id = str(instance.id);
    if (id === undefined) continue;
    const unloaded = await call(target, 'POST', '/api/v1/models/unload', { instance_id: id }, signal);
    if (!unloaded.ok) return fail('LM Studio would not unload the model, so nothing was changed. Use the written fix below.');
  }
  const loaded = await load(wanted);
  const config = loaded.ok && isObject(loaded.body) && isObject(loaded.body.load_config) ? positiveInt(loaded.body.load_config.context_length) : undefined;
  if (!loaded.ok || config === undefined || config < wanted) {
    // Most likely not enough memory for the larger size. Put back what was there, so the owner is not left with no model loaded.
    const restored = instances.length === 0 ? null : await load(loadedNow.find((context) => context !== undefined)).catch(() => null);
    return fail(
      restored !== null && !restored.ok
        ? 'LM Studio could not load the model with more memory, and could not load it again as it was. Open LM Studio and load the model there.'
        : 'LM Studio could not load the model with more memory; this computer may not have enough. The model is loaded as it was before.',
    );
  }
  return { ok: true, message: 'Done. LM Studio loaded the model again and it can now keep more in mind. It needs more memory, so check that it still answers quickly.' };
}

/** Carries the fix out. Never rejects for a server problem: every failure is a sentence saying what happened and what state things are in. */
export async function applyContextFix(target: ContextFixTarget, signal: AbortSignal): Promise<ContextFixResult> {
  const offer = contextFixOffer(target);
  if (offer === null) return fail('This cannot be fixed from here. Use the written fix below in the model app itself.');
  try {
    return offer.kind === 'ollama-variant' ? await fixOllama(target, signal) : await fixLmStudio(target, signal);
  } catch {
    return fail(signal.aborted ? 'The model app took too long, so this was stopped. Check in the model app whether the change was made, then run the check again.' : NOT_REACHED);
  }
}
