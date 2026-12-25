import type { DetectedRuntime, LocalRuntimeKind } from './models';
import { ProviderConfig } from './settings';
import type { AdapterKind, AuthKind, CompatFlags } from './settings';
import { isLoopbackUrl, normalizeBaseUrl, sameEndpoint } from './url';

export { isLoopbackUrl, normalizeBaseUrl, sameEndpoint };

export type PresetKind = 'local' | 'online' | 'custom';

export interface ProviderPreset {
  /** Also the default provider id and the value stored in ProviderConfig.preset. */
  id: string;
  label: string;
  adapter: AdapterKind;
  /** Empty for presets where the user must supply the URL. */
  baseUrl: string;
  auth: AuthKind;
  local: boolean;
  compat: CompatFlags;
  kind: PresetKind;
  /** Shown next to the key field, e.g. the usual key prefix. */
  keyHint?: string;
  /** Online providers: the page where an API key is created. Must be on the external-link allowlist. */
  keyPageUrl?: string;
  docsNote?: string;
  /** Online providers: one plain line saying who this is, for someone who knows the product but not the company. */
  blurb?: string;
  /**
   * Online providers: the model first-run setup connects when the user has
   * not chosen one, best first. An entry matches a listed id exactly, or as
   * the start of one (a dated or versioned variant). Good general chat
   * models that are cheap to try, not the largest ones.
   */
  recommendedModels?: readonly string[];
  /**
   * Set for a way of connecting that most owners never need. It is left out
   * of first-run setup and of the simple provider list.
   */
  advanced?: true;
  /**
   * Set where the app's support was built from the service's published
   * description and example streams only (recorded, or written by hand from the description), and has never been run against
   * the real service. Shown next to the provider wherever it is offered.
   */
  untested?: string;
}

export const CUSTOM_PRESET_ID = 'custom';

// The one preset table: the settings form, first-run setup and the agent
// host all read it, so a provider's quirks are described in exactly one place.
//
// Google uses its own protocol (the 'google-genai' adapter), not its
// OpenAI-compatible endpoint, which is not suitable for agent tool use.
export const PRESETS: readonly ProviderPreset[] = [
  {
    id: 'ollama',
    label: 'Ollama',
    adapter: 'openai-chat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    auth: 'none',
    local: true,
    kind: 'local',
    compat: { supportsToolChoice: false, supportsUsageInStreaming: true, reasoningField: 'reasoning' },
    docsNote:
      'The context length is set on the server (OLLAMA_CONTEXT_LENGTH or the app slider), not per request.',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio',
    adapter: 'openai-chat',
    baseUrl: 'http://127.0.0.1:1234/v1',
    auth: 'none',
    local: true,
    kind: 'local',
    compat: { supportsUsageInStreaming: true, reasoningField: 'reasoning_content' },
    docsNote: 'Start the local server in LM Studio and load a model with at least 64,000 tokens of context.',
  },
  {
    id: 'llamacpp',
    label: 'llama.cpp (llama-server)',
    adapter: 'openai-chat',
    baseUrl: 'http://127.0.0.1:8080/v1',
    auth: 'none',
    local: true,
    kind: 'local',
    compat: { supportsUsageInStreaming: true, reasoningField: 'reasoning_content' },
    docsNote: 'Run llama-server with -c 65536 --jinja for agent use.',
  },
  {
    id: 'vllm',
    label: 'vLLM',
    adapter: 'openai-chat',
    baseUrl: 'http://127.0.0.1:8000/v1',
    auth: 'none',
    local: true,
    kind: 'local',
    compat: { supportsUsageInStreaming: true },
    docsNote: 'Tool calling needs --enable-auto-tool-choice and a --tool-call-parser on the server.',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    adapter: 'openai-chat',
    baseUrl: 'https://api.openai.com/v1',
    auth: 'bearer',
    local: false,
    kind: 'online',
    compat: {
      maxTokensField: 'max_completion_tokens',
      supportsDeveloperRole: true,
      supportsUsageInStreaming: true,
      supportsToolChoice: true,
      parallelToolCalls: true,
    },
    keyHint: 'sk-...',
    // verify at release
    keyPageUrl: 'https://platform.openai.com/api-keys',
    blurb: 'The makers of ChatGPT',
    // verify at release
    recommendedModels: ['gpt-5-mini', 'gpt-5', 'gpt-4.1-mini', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4o'],
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    adapter: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    auth: 'x-api-key',
    local: false,
    kind: 'online',
    compat: {},
    keyHint: 'sk-ant-...',
    // verify at release
    keyPageUrl: 'https://console.anthropic.com/settings/keys',
    blurb: 'The makers of Claude',
    // Families rather than versions: the service lists its newest model of each first.
    recommendedModels: ['claude-sonnet-', 'claude-haiku-', 'claude-opus-'],
  },
  {
    id: 'google',
    label: 'Google Gemini',
    adapter: 'google-genai',
    // The adapter adds the API version to a bare host.
    baseUrl: 'https://generativelanguage.googleapis.com',
    auth: 'x-goog-api-key',
    local: false,
    kind: 'online',
    compat: {},
    keyHint: 'AIza...',
    // verify at release
    keyPageUrl: 'https://aistudio.google.com/apikey',
    // Said to the owner as it is: this connection was checked against recorded answers of the service, not the service.
    blurb: 'The makers of Gemini. New in this version: checked against recorded answers only, not yet against the live service.',
    // verify at release
    recommendedModels: ['gemini-2.5-flash', 'gemini-2.5-pro'],
  },
  {
    id: 'xai',
    label: 'xAI',
    adapter: 'openai-chat',
    baseUrl: 'https://api.x.ai/v1',
    auth: 'bearer',
    local: false,
    kind: 'online',
    compat: { supportsUsageInStreaming: true, supportsToolChoice: true, reasoningField: 'reasoning_content' },
    keyHint: 'xai-...',
    // verify at release. The console's front page: the path of its key screen was not confirmed.
    keyPageUrl: 'https://console.x.ai',
    blurb: 'The makers of Grok',
    // verify at release
    recommendedModels: ['grok-4-fast', 'grok-4', 'grok-3-mini', 'grok-3'],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    adapter: 'openai-chat',
    baseUrl: 'https://openrouter.ai/api/v1',
    auth: 'bearer',
    local: false,
    kind: 'online',
    compat: { supportsUsageInStreaming: true, supportsToolChoice: true, reasoningField: 'reasoning' },
    keyHint: 'sk-or-...',
    // verify at release
    keyPageUrl: 'https://openrouter.ai/keys',
    docsNote: 'Model ids include the vendor, e.g. "vendor/model".',
    blurb: 'One account for models from many companies',
    // Its own router picks a suitable model per message.
    recommendedModels: ['openrouter/auto'],
  },
  {
    id: 'ollama-direct',
    label: 'Ollama (its own API)',
    adapter: 'ollama-chat',
    // Ollama's own API has no /v1: the adapter adds /api/chat.
    baseUrl: 'http://127.0.0.1:11434',
    auth: 'none',
    local: true,
    kind: 'local',
    compat: {},
    advanced: true,
    docsNote: 'Talks to Ollama through its own API, which lets the app set the context length for each request.',
    untested: 'Built from Ollama\'s published API description and tested against a stand-in server only. It has not been run against a real Ollama.',
  },
  {
    id: 'bedrock',
    label: 'Amazon Bedrock',
    adapter: 'bedrock-converse',
    // The region is part of the address; the owner changes it to theirs.
    baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    auth: 'aws-sigv4',
    local: false,
    kind: 'online',
    compat: {},
    advanced: true,
    keyHint: 'ACCESS_KEY_ID:SECRET_ACCESS_KEY',
    // verify at release
    keyPageUrl: 'https://console.aws.amazon.com/iam/home#/security_credentials',
    docsNote: 'Enter the access key id and the secret access key with a colon between them. Change the region in the address to yours.',
    blurb: 'Models from several companies through an Amazon Web Services account',
    // verify at release
    recommendedModels: ['amazon.nova-lite-v1:0', 'amazon.nova-pro-v1:0', 'amazon.nova-micro-v1:0'],
    untested: 'Built from Amazon\'s published API description and recorded examples only. It has not been run against the real service.',
  },
  {
    id: 'openai-responses',
    label: 'OpenAI (Responses API)',
    adapter: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    auth: 'bearer',
    local: false,
    kind: 'online',
    compat: {},
    advanced: true,
    keyHint: 'sk-...',
    // verify at release
    keyPageUrl: 'https://platform.openai.com/api-keys',
    blurb: 'The same service as OpenAI above, through its newer interface',
    // verify at release
    recommendedModels: ['gpt-5-mini', 'gpt-5', 'gpt-4.1-mini', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4o'],
    untested: 'Built from OpenAI\'s published API description and hand-written example streams only. It has not been run against the real service.',
  },
  {
    id: CUSTOM_PRESET_ID,
    label: 'Custom (OpenAI-compatible)',
    adapter: 'openai-chat',
    baseUrl: '',
    auth: 'bearer',
    local: false,
    kind: 'custom',
    compat: {},
    docsNote: 'Any server that speaks the OpenAI Chat Completions API. Enter its base URL, usually ending in /v1.',
  },
];

export function findPreset(id: string): ProviderPreset | undefined {
  return PRESETS.find((p) => p.id === id);
}

/**
 * Ids of models that cannot hold a conversation: embeddings, speech, images,
 * moderation and the like. Online services list these next to their chat
 * models, and connecting one by default would fail the first message.
 */
// Each word must be a whole part of the name, between separators (X-22): "llama-guard-3" and "gpt-image-1" are
// not chat models, while a chat model that merely has one of these words inside a longer one ("vanguard-7b",
// "imageworks-chat") is still offered. Checked against provider listings on 2026-12-06.
const NOT_A_CHAT_MODEL =
  /(?:^|[-_./:@ ])(?:embed(?:ding)?s?|whisper|transcri(?:be|ption)s?|tts|speech|audio|realtime|dall-e|imagen?|images|sora|video|moderation|guard|rerank(?:er)?|babbage|davinci|computer-use)(?=$|[-_./:@ ])/i;

export function isChatModelId(id: string): boolean {
  return !NOT_A_CHAT_MODEL.test(id) && !isEmbeddingModelId(id);
}

/**
 * Ids of models that turn text into numbers that can be compared (embeddings): what "find by meaning" needs. Most
 * say so in their name ("text-embedding-3-small", "nomic-embed-text", "embeddinggemma-2:270m"); a few well-known
 * families do not and are listed. Whole parts of the name only, as above. A reranker is a different kind of model.
 */
const EMBEDDING_MODEL =
  /(?:^|[-_./:@ ])(?:embed(?:ding)?s?\d*|embeddinggemma|bge|gte|e5|minilm|paraphrase-multilingual|voyage)(?=$|[-_./:@ ])/i;
const RERANKER = /(?:^|[-_./:@ ])rerank(?:er)?(?=$|[-_./:@ ])/i;

export function isEmbeddingModelId(id: string): boolean {
  return EMBEDDING_MODEL.test(id) && !RERANKER.test(id);
}

/**
 * The model ids of an online provider in the order first-run setup offers
 * them: the preset's recommended models (best first), then the other chat
 * models as the provider listed them. `recommended` says how many entries at
 * the front are recommendations. Models that cannot chat are left out,
 * unless nothing else is listed.
 */
export function rankModelIds(presetId: string, ids: readonly string[]): { ids: string[]; recommended: number } {
  const chat = ids.filter(isChatModelId);
  const pool = chat.length > 0 ? chat : [...ids];
  const picked: string[] = [];
  for (const wanted of findPreset(presetId)?.recommendedModels ?? []) {
    // The plain name before a dated variant of it; otherwise the first listed variant.
    const match = pool.find((id) => id === wanted) ?? pool.find((id) => id.startsWith(wanted));
    if (match !== undefined && !picked.includes(match)) picked.push(match);
  }
  return { ids: [...picked, ...pool.filter((id) => !picked.includes(id))], recommended: picked.length };
}

const MAX_ID_LENGTH = 63;

/** Coerces free text into the provider id alphabet (it doubles as the vault key, hence the strictness). */
function slugify(base: string): string {
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_ID_LENGTH)
    .replace(/-+$/, '');
  return slug === '' ? 'provider' : slug;
}

/** Returns `base` (normalized) or, when taken, the first free `base-2`, `base-3`, ... */
export function uniqueProviderId(existing: readonly string[], base: string): string {
  const taken = new Set(existing);
  const slug = slugify(base);
  if (!taken.has(slug)) return slug;
  for (let n = 2; ; n++) {
    const suffix = `-${String(n)}`;
    const candidate = `${slug.slice(0, MAX_ID_LENGTH - suffix.length).replace(/-+$/, '')}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * Builds a provider entry from a preset. Throws (zod error) when the result
 * is invalid, which for the `custom` preset means no `baseUrl` override was
 * given. Callers that hold existing providers should pass a unique `id`
 * (see uniqueProviderId); the default id is the preset id.
 */
export function providerFromPreset(presetId: string, overrides?: Partial<ProviderConfig>): ProviderConfig {
  const found = findPreset(presetId);
  if (!found) throw new Error(`Unknown provider preset: ${presetId}`);
  const merged = {
    id: found.id,
    label: found.label,
    adapter: found.adapter,
    baseUrl: found.baseUrl,
    auth: found.auth,
    local: found.local,
    preset: found.id,
    enabled: true,
    ...overrides,
    compat: { ...found.compat, ...overrides?.compat },
  };
  // The contract wants no trailing slash; users paste URLs both ways.
  merged.baseUrl = normalizeBaseUrl(merged.baseUrl);
  return ProviderConfig.parse(merged);
}

const RUNTIME_LABELS: Record<LocalRuntimeKind, string> = {
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  llamacpp: 'llama.cpp server',
  'openai-compatible': 'OpenAI-compatible server',
};

export function runtimeLabel(kind: LocalRuntimeKind): string {
  return RUNTIME_LABELS[kind];
}

function presetForRuntime(rt: DetectedRuntime): string {
  if (rt.kind !== 'openai-compatible') return rt.kind;
  const vllm = findPreset('vllm');
  // vLLM has no fingerprint of its own; its default port is the only hint.
  return vllm !== undefined && new URL(vllm.baseUrl).port === new URL(rt.openaiBaseUrl).port && rt.openaiBaseUrl.endsWith('/v1')
    ? 'vllm'
    : CUSTOM_PRESET_ID;
}

/**
 * Turns a detection or scan result into a ready-to-save provider entry with
 * an id not in `existingIds`. The entry needs no key and is marked local;
 * `location` says whether it is this PC or another machine on the network.
 */
export function providerFromDetected(
  rt: DetectedRuntime,
  existingIds: readonly string[],
  opts: {
    /**
     * Name a server of no known kind by where it is ("This PC") rather than
     * by protocol and port, which mean nothing to most people. The port or
     * address is added only when `existingLabels` already has that name.
     */
    plain?: boolean;
    existingLabels?: readonly string[];
  } = {},
): ProviderConfig {
  const presetId = presetForRuntime(rt);
  const preset = findPreset(presetId);
  const onDefaultUrl = preset !== undefined && sameEndpoint(preset.baseUrl, rt.openaiBaseUrl);
  const isCustom = presetId === CUSTOM_PRESET_ID;
  const overrides: Partial<ProviderConfig> = {
    id: uniqueProviderId(existingIds, isCustom ? 'local' : presetId),
    baseUrl: rt.openaiBaseUrl,
    // Found by probing without credentials, whatever the preset says.
    local: true,
    auth: 'none',
    location: rt.location,
  };
  if (opts.plain === true && isCustom) {
    const url = new URL(rt.rootUrl);
    const name = rt.location === 'network' ? 'Another computer on your network' : 'This PC';
    const detail = rt.location === 'network' ? url.hostname : `port ${url.port}`;
    overrides.label = (opts.existingLabels ?? []).includes(name) ? `${name} (${detail})` : name;
  } else if (!onDefaultUrl) {
    // Two instances of one runtime must be tellable apart in the picker.
    const url = new URL(rt.rootUrl);
    const name = isCustom ? 'Local server' : (preset?.label ?? 'Local server');
    const where = rt.location === 'network' ? url.host : url.port === '' ? '' : `port ${url.port}`;
    overrides.label = where === '' ? name : `${name} (${where})`;
  }
  return providerFromPreset(presetId, overrides);
}

/** Same function under the name the settings screen used; kept so both callers read naturally. */
export const providerFromRuntime = providerFromDetected;
