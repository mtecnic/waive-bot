import { providerAuthHeaders } from '../../providers/authHeaders';
import { getAdapter } from '../../providers/registry';
import { getJson, isObject, objects, str } from '../../providers/local/generic';
import type { JsonObject } from '../../providers/local/generic';
import { ollamaRoot } from '../../providers/local/ollama';
import type { AdapterContext } from '../../providers/types';
import { ModelRef } from '../../shared/ids';
import { embedFormat } from '../../shared/meaning';
import type { MeaningModel, MeaningModels } from '../../shared/meaning';
import { isEmbeddingModelId } from '../../shared/presets';
import { providerLocation } from '../../shared/settings';
import type { ProviderConfig, ProviderLocation, Settings } from '../../shared/settings';
import { isLoopbackUrl } from '../../shared/url';

/**
 * The models the owner can pick under "Find by meaning": what the connected services themselves say they have. A
 * service that speaks neither of the two formats (providers/embeddings.ts) is not asked and not named.
 */

const LIST_TIMEOUT_MS = 10_000;
/** Ollama is asked about a model whose name says nothing, one by one and at most so many. */
const MAX_ASKED = 40;
const MAX_LISTED = 200;
/** The longest answers that are read: about one model, and a list of all of them. Honest ones are far below. */
const MAX_SHOW_BYTES = 1024 * 1024;
const MAX_LIST_BYTES = 4 * 1024 * 1024;
/** The longest name a host can have, and its port. */
const MAX_HOST_CHARS = 260;

export interface MeaningModelsDeps {
  settings: Settings;
  access(provider: ProviderConfig): Promise<{ apiKey: string | null; fetch?: typeof fetch }>;
  timeoutMs?: number;
}

/** The same fetch, but an answer longer than `most` breaks off with an error while it is read. */
const limited = (doFetch: typeof fetch, most: number): typeof fetch =>
  async (input, init) => {
    const response = await doFetch(input, init);
    if (response.body === null) return response;
    let size = 0;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > most) controller.error(new Error('The answer is too long.'));
          else controller.enqueue(chunk);
        },
      }),
    );
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };

/** Where the lines would go. Only an address on this computer counts as this computer, whatever the entry says. */
export function whereOf(provider: ProviderConfig): ProviderLocation {
  const said = providerLocation(provider);
  if (isLoopbackUrl(provider.baseUrl)) return said;
  return said === 'this-pc' ? 'network' : said;
}

/** What Ollama's `POST /api/show` says about one model. */
export type Shown =
  | {
      ok: true;
      /** "embedding" is one of the things it is for. */
      embedding: boolean;
      /** Ollama does not run it but hands everything on, to this host ('' when it does not say which). */
      passedOnTo?: string;
    }
  | { ok: false; reason: 'key' | 'no-model' | 'refused' | 'bad-answer' | 'unreachable' };

export async function showModel(ctx: AdapterContext, model: string, signal: AbortSignal): Promise<Shown> {
  try {
    const response = await limited(ctx.fetch ?? globalThis.fetch, MAX_SHOW_BYTES)(`${ollamaRoot(ctx.config.baseUrl)}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...providerAuthHeaders(ctx.config, ctx.apiKey) },
      body: JSON.stringify({ model }),
      signal,
      redirect: 'manual',
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, reason: response.status === 404 ? 'no-model' : response.status === 401 || response.status === 403 ? 'key' : 'refused' };
    }
    const text = await response.text().catch(() => '');
    signal.throwIfAborted();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (!isObject(body)) return { ok: false, reason: 'bad-answer' };
    const passedOnTo = passedOn(body);
    return { ok: true, embedding: Array.isArray(body['capabilities']) && body['capabilities'].includes('embedding'), ...(passedOnTo !== undefined ? { passedOnTo } : {}) };
  } catch {
    return { ok: false, reason: 'unreachable' };
  }
}

interface Found {
  id: string;
  /** For a model an Ollama only hands on: the host it names, or ''. */
  passedOnTo?: string;
}

/**
 * Where an Ollama hands a model on to (`remote_host`, `remote_model`), or undefined for a model it runs itself. The
 * host, when the address is a full one; otherwise '', and the page names none: a guess would be a false promise.
 */
function passedOn(entry: JsonObject): string | undefined {
  const says = (value: unknown): boolean => value !== undefined && value !== null && value !== '';
  if (!says(entry['remote_host']) && !says(entry['remote_model'])) return undefined;
  try {
    const { protocol, host } = new URL(str(entry['remote_host']) ?? '');
    return (protocol === 'https:' || protocol === 'http:') && host.length <= MAX_HOST_CHARS ? host : '';
  } catch {
    return '';
  }
}

/** Ollama's own list. A model it only hands on to a service on the internet says so (`remote_host`, `remote_model`), and is shown as online. */
async function ofOllama(ctx: AdapterContext, signal: AbortSignal): Promise<Found[] | null> {
  const root = ollamaRoot(ctx.config.baseUrl);
  const headers = providerAuthHeaders(ctx.config, ctx.apiKey);
  const doFetch: typeof fetch = (input, init) => (ctx.fetch ?? globalThis.fetch)(input, { ...init, headers: { accept: 'application/json', ...headers } });
  const tags = await getJson({ fetch: doFetch, signal }, `${root}/api/tags`);
  if (!isObject(tags) || !Array.isArray(tags['models'])) return null;
  let asked = 0;
  const rows = objects(tags['models']).slice(0, MAX_LISTED).flatMap((entry) => {
    const id = str(entry['name']) ?? str(entry['model']);
    const passedOnTo = passedOn(entry);
    return id === undefined ? [] : [{ id, ...(passedOnTo !== undefined ? { passedOnTo } : {}) }];
  });
  const saysEmbedding = async (model: string): Promise<boolean> => {
    const shown = await showModel(ctx, model, signal);
    return shown.ok && shown.embedding;
  };
  const checked = await Promise.all(rows.map(async (row) => (isEmbeddingModelId(row.id) || (asked++ < MAX_ASKED && (await saysEmbedding(row.id))) ? [row] : [])));
  return checked.flat();
}

export async function listMeaningModels(deps: MeaningModelsDeps): Promise<MeaningModels> {
  const silent: string[] = [];
  let ollamaHere = false;
  const lists = await Promise.all(
    deps.settings.providers.map(async (provider): Promise<MeaningModel[]> => {
      const format = embedFormat(provider);
      if (!provider.enabled || format === null) return [];
      const where = whereOf(provider);
      try {
        const access = await deps.access(provider);
        // Without its key it cannot be used either; the page where keys are entered says so.
        if (provider.auth !== 'none' && (access.apiKey === null || access.apiKey === '')) return [];
        const ctx: AdapterContext = { config: provider, apiKey: access.apiKey, fetch: limited(access.fetch ?? globalThis.fetch, MAX_LIST_BYTES) };
        const signal = AbortSignal.timeout(deps.timeoutMs ?? LIST_TIMEOUT_MS);
        let found: Found[] | null;
        if (format === 'ollama') {
          found = await ofOllama(ctx, signal);
          if (found !== null && where === 'this-pc') ollamaHere = true;
        } else {
          found = (await getAdapter(provider.adapter).listModels(ctx, signal)).filter((model) => isEmbeddingModelId(model.id)).map(({ id }) => ({ id }));
        }
        if (found === null) {
          silent.push(provider.label);
          return [];
        }
        return found.slice(0, MAX_LISTED).flatMap(({ id, passedOnTo }): MeaningModel[] => {
          const ref = ModelRef.safeParse(`${provider.id}/${id}`);
          if (!ref.success) return [];
          const model = { ref: ref.data, name: id, service: provider.label };
          return [passedOnTo === undefined ? { ...model, where, host: new URL(provider.baseUrl).host } : { ...model, where: 'online', host: passedOnTo, passedOn: true }];
        });
      } catch {
        silent.push(provider.label);
        return [];
      }
    }),
  );
  return { models: lists.flat(), silent, ollamaHere };
}
