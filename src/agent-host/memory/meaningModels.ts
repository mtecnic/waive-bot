import { embedFormat } from '../../providers/embeddings';
import { providerAuthHeaders } from '../../providers/authHeaders';
import { getAdapter } from '../../providers/registry';
import { getJson, isObject, objects, str } from '../../providers/local/generic';
import { ollamaRoot } from '../../providers/local/ollama';
import type { AdapterContext } from '../../providers/types';
import { ModelRef } from '../../shared/ids';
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

export interface MeaningModelsDeps {
  settings: Settings;
  access(provider: ProviderConfig): Promise<{ apiKey: string | null; fetch?: typeof fetch }>;
  timeoutMs?: number;
}

/** Where the lines would go. Only an address on this computer counts as this computer, whatever the entry says. */
function whereOf(provider: ProviderConfig): ProviderLocation {
  const said = providerLocation(provider);
  if (isLoopbackUrl(provider.baseUrl)) return said;
  return said === 'this-pc' ? 'network' : said;
}

/** Ollama's `POST /api/show` lists what a model is for: "embedding" is one of the entries. */
async function saysEmbedding(ctx: AdapterContext, root: string, model: string, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await (ctx.fetch ?? globalThis.fetch)(`${root}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...providerAuthHeaders(ctx.config, ctx.apiKey) },
      body: JSON.stringify({ model }),
      signal,
      redirect: 'manual',
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    const body: unknown = await response.json();
    return isObject(body) && Array.isArray(body['capabilities']) && body['capabilities'].includes('embedding');
  } catch {
    return false;
  }
}

interface Found {
  id: string;
  /** For a model an Ollama only hands on: the host it names. */
  passedOnTo?: string;
}

/** The host of an address another program wrote, or a plain word when it is none. */
function remoteHost(raw: string | undefined): string {
  try {
    return new URL(raw ?? '').host || 'ollama.com';
  } catch {
    return 'ollama.com';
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
    const host = str(entry['remote_host']);
    const passedOn = host !== undefined || str(entry['remote_model']) !== undefined;
    return id === undefined ? [] : [{ id, ...(passedOn ? { passedOnTo: remoteHost(host) } : {}) }];
  });
  const checked = await Promise.all(rows.map(async (row) => (isEmbeddingModelId(row.id) || (asked++ < MAX_ASKED && (await saysEmbedding(ctx, root, row.id, signal))) ? [row] : [])));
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
        const ctx: AdapterContext = { config: provider, ...access };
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
