import { familySampling } from './local/managed/catalogue';

/**
 * The day the newest rows were read from the provider's published model
 * reference. Older rows carry their own, earlier date (`checked`).
 */
export const CATALOG_DATE = '2026-11-03';
/** The day the rows carried over from the earlier project were measured. */
const CARRIED = '2026-09-07';

export interface CatalogEntry {
  contextWindow?: number;
  maxOutput?: number;
}

interface CatalogRow {
  /** Matched against the model id. The first matching row wins, so specific rows come first. */
  pattern: RegExp;
  contextWindow: number;
  maxOutput: number;
  /** When this row's figures were read. */
  checked: string;
}

/**
 * Published limits of hosted models whose listing states only a name. A
 * window guessed wrong is either summarising far too early or a refused
 * request in the middle of a task, so these are the providers' own figures,
 * matched by the shape of the id, and dated: they must be read again before
 * a new model family is trusted. A figure the service itself lists
 * (`max_input_tokens` in its model list) always wins over this table.
 *
 * No prices: none of the sources this table was carried over from holds any,
 * and a stale price is worse than no price.
 *
 * Keyed by the preset a provider was created from. A provider with another
 * preset, or none, gets no entry. Not verified against the live services
 * from this build environment.
 */
const TABLES: Readonly<Record<string, readonly CatalogRow[]>> = {
  anthropic: [
    { pattern: /^claude-(fable|mythos)-5/, contextWindow: 1_000_000, maxOutput: 128_000, checked: CATALOG_DATE },
    { pattern: /^claude-(opus|sonnet|haiku)-5/, contextWindow: 1_000_000, maxOutput: 128_000, checked: CATALOG_DATE },
    { pattern: /^claude-opus-4-[678]/, contextWindow: 1_000_000, maxOutput: 128_000, checked: CATALOG_DATE },
    { pattern: /^claude-sonnet-4-6/, contextWindow: 1_000_000, maxOutput: 128_000, checked: CATALOG_DATE },
    { pattern: /^claude-haiku-4-5/, contextWindow: 200_000, maxOutput: 64_000, checked: CATALOG_DATE },
    { pattern: /^claude-opus-4/, contextWindow: 200_000, maxOutput: 32_000, checked: CARRIED },
    { pattern: /^claude-sonnet-4/, contextWindow: 200_000, maxOutput: 64_000, checked: CARRIED },
    { pattern: /^claude-3-7-sonnet/, contextWindow: 200_000, maxOutput: 64_000, checked: CARRIED },
    { pattern: /^claude-3-5-haiku/, contextWindow: 200_000, maxOutput: 8_192, checked: CARRIED },
    { pattern: /^claude-3-5-sonnet/, contextWindow: 200_000, maxOutput: 8_192, checked: CARRIED },
    { pattern: /^claude-3-(opus|haiku|sonnet)/, contextWindow: 200_000, maxOutput: 4_096, checked: CARRIED },
  ],
  // For providers made from the 'bedrock' preset (an advanced choice in Settings, src/shared/presets.ts). A Bedrock
  // model id may carry one region or scope prefix ("us.", "eu.", "global."); nothing else may come before the
  // vendor's name, so "my.anthropic.claude-opus-4-clone" is not on the table.
  bedrock: [
    { pattern: /^(?:[a-z]{2,8}\.)?anthropic\.claude-(opus|sonnet|haiku|fable|mythos)-5/, contextWindow: 200_000, maxOutput: 64_000, checked: CARRIED },
    { pattern: /^(?:[a-z]{2,8}\.)?anthropic\.claude-opus-4/, contextWindow: 200_000, maxOutput: 32_000, checked: CARRIED },
    { pattern: /^(?:[a-z]{2,8}\.)?anthropic\.claude-(sonnet|haiku)-4/, contextWindow: 200_000, maxOutput: 64_000, checked: CARRIED },
    { pattern: /^(?:[a-z]{2,8}\.)?anthropic\.claude-3-7/, contextWindow: 200_000, maxOutput: 64_000, checked: CARRIED },
    { pattern: /^(?:[a-z]{2,8}\.)?amazon\.nova-micro/, contextWindow: 128_000, maxOutput: 5_000, checked: CARRIED },
    { pattern: /^(?:[a-z]{2,8}\.)?amazon\.nova-(lite|pro)/, contextWindow: 300_000, maxOutput: 5_000, checked: CARRIED },
    { pattern: /^(?:[a-z]{2,8}\.)?amazon\.nova-premier/, contextWindow: 1_000_000, maxOutput: 10_000, checked: CARRIED },
    { pattern: /^(?:[a-z]{2,8}\.)?amazon\.nova-2/, contextWindow: 1_000_000, maxOutput: 10_000, checked: CARRIED },
    { pattern: /^(?:[a-z]{2,8}\.)?meta\.llama3-[123]/, contextWindow: 128_000, maxOutput: 4_096, checked: CARRIED },
    { pattern: /^(?:[a-z]{2,8}\.)?meta\.llama4/, contextWindow: 1_000_000, maxOutput: 8_192, checked: CARRIED },
    { pattern: /^(?:[a-z]{2,8}\.)?mistral\.mistral-large/, contextWindow: 128_000, maxOutput: 8_192, checked: CARRIED },
    { pattern: /^(?:[a-z]{2,8}\.)?deepseek\./, contextWindow: 128_000, maxOutput: 8_192, checked: CARRIED },
    { pattern: /^(?:[a-z]{2,8}\.)?openai\.gpt-oss/, contextWindow: 128_000, maxOutput: 8_192, checked: CARRIED },
    { pattern: /^(?:[a-z]{2,8}\.)?cohere\.command-r/, contextWindow: 128_000, maxOutput: 4_096, checked: CARRIED },
  ],
};

/**
 * Facts about a hosted model, looked up in the preset's own table. Every row
 * is a pattern anchored at the start of the model id (a family and version
 * prefix, since dated ids share one row); an id that merely contains a
 * known name somewhere gets `undefined`, as does any unknown model: never a
 * guess from a substring of its name.
 */
export function lookupModel(presetId: string | undefined, modelId: string): CatalogEntry | undefined {
  const row = findRow(presetId, modelId);
  return row === undefined ? undefined : { contextWindow: row.contextWindow, maxOutput: row.maxOutput };
}

function findRow(presetId: string | undefined, modelId: string): CatalogRow | undefined {
  if (presetId === undefined || !Object.hasOwn(TABLES, presetId)) return undefined;
  return (TABLES[presetId] ?? []).find((row) => row.pattern.test(modelId));
}

/** The day the figures for this model were read, to show beside them. Undefined for a model the table does not know. */
export function catalogDateFor(presetId: string | undefined, modelId: string): string | undefined {
  return findRow(presetId, modelId)?.checked;
}

/**
 * Presets whose servers run open-weight models under the owner's control and
 * leave sampling to the caller. A hosted service chooses its own values and
 * some refuse a field they do not know, so nothing is recommended for them.
 */
const SAMPLING_PRESETS: ReadonlySet<string> = new Set(['ollama', 'ollama-direct', 'lmstudio', 'llamacpp', 'vllm', 'custom']);

/**
 * Sampling values a model's own makers recommend for agent turns, for
 * families where the server's default works badly (a thinking Qwen at the
 * usual temperature repeats itself and loops on tool calls). From the dated
 * family table in `local/managed/catalogue.ts` (P-338).
 *
 * The lookup is by catalogue entry: the exact family id, or a pattern
 * anchored at the start of the model's own name. An unknown model, an
 * unknown preset or no preset gets `undefined`, never a guess from a word
 * somewhere in the name (X-22). These are defaults: the loop asks through
 * `LoopExtras.sampling` with the thinking value of the very request, a value set on the request wins, and an adapter
 * sends only what its wire protocol has a field for.
 */
export function samplingFor(presetId: string | undefined, modelId: string, thinking?: 'off' | 'on'): { temperature?: number; topP?: number; topK?: number } | undefined {
  if (presetId === undefined || !SAMPLING_PRESETS.has(presetId)) return undefined;
  // The values follow the request they travel with: a step sent with thinking off (a routine step of the
  // local profile, or a chat whose owner switched thinking off) gets the family's values for answering
  // without thinking, not the ones tuned for a reply that reasons first. A request that says nothing about
  // thinking leaves it to the model, which for these families means it thinks.
  return familySampling(modelId, thinking !== 'off');
}
