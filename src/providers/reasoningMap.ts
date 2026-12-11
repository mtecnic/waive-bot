import type { CompatFlags, ProviderConfig } from '../shared/settings';
import type { ChatRequest } from './types';

/**
 * How each kind of OpenAI-style server is told whether to think and how
 * hard. This is data, not branches in the adapter, because every runtime
 * reads these settings in a different place:
 *
 * - vLLM, SGLang and llama.cpp hand `chat_template_kwargs` to the model's
 *   chat template. `enable_thinking` and `reasoning_effort` are template
 *   variables there, not API fields. Measured on one Qwen model by an earlier
 *   project: effort inside the template variables cut reasoning from about
 *   9,400 characters to 3,400 (low) and 5,300 (medium), while the same value
 *   as a top-level field took a different and weaker path.
 * - LM Studio and the hosted APIs take a top-level `reasoning_effort`.
 * - Ollama's compatible API maps a top-level `reasoning_effort` onto its own
 *   `think` setting, and `none` switches thinking off.
 * - A value the server does not know (for example `xhigh` on vLLM) is a
 *   refused request, so it is mapped down to the nearest value it accepts.
 *
 * The template variable names depend on the model family; they are sent as
 * the families seen so far read them and dropped again by compatibility
 * learning when a server refuses them. None of the placements below was
 * re-measured against a real server in this build environment.
 */
export interface RuntimeReasoning {
  /** Thinking is switched through `chat_template_kwargs.enable_thinking`. */
  thinkingKwargs: boolean;
  effortPlacement: 'top-level' | 'template-kwargs' | 'none';
  /** Accepted effort values, weakest first. */
  effortValues: readonly string[];
  /** Top-level `reasoning_effort` value that switches thinking off, where the runtime has one. */
  offEffort?: string;
  /**
   * The runtime's own (non-OpenAI) API takes a `think` field; before Ollama
   * 0.11 it had to be a plain boolean (P-023). The direct connection
   * (adapters/ollamaChat.ts) is what sends it, and decides between a level
   * and a boolean from the server's version; the compatible API described by
   * this table never sends `think`.
   */
  nativeThink?: 'boolean-or-level';
}

const STANDARD_EFFORTS = ['low', 'medium', 'high'] as const;

/** Keyed by the preset a provider was created from. */
export const RUNTIME_REASONING: Readonly<Record<string, RuntimeReasoning>> = {
  vllm: { thinkingKwargs: true, effortPlacement: 'template-kwargs', effortValues: STANDARD_EFFORTS },
  sglang: { thinkingKwargs: true, effortPlacement: 'template-kwargs', effortValues: STANDARD_EFFORTS },
  llamacpp: { thinkingKwargs: true, effortPlacement: 'template-kwargs', effortValues: STANDARD_EFFORTS },
  lmstudio: { thinkingKwargs: false, effortPlacement: 'top-level', effortValues: STANDARD_EFFORTS },
  ollama: { thinkingKwargs: false, effortPlacement: 'top-level', effortValues: STANDARD_EFFORTS, offEffort: 'none', nativeThink: 'boolean-or-level' },
  // The same server through its own API: thinking can be switched off there too (the adapter sends `think`).
  'ollama-direct': { thinkingKwargs: false, effortPlacement: 'top-level', effortValues: STANDARD_EFFORTS, offEffort: 'none', nativeThink: 'boolean-or-level' },
  openai: { thinkingKwargs: false, effortPlacement: 'top-level', effortValues: STANDARD_EFFORTS },
  openrouter: { thinkingKwargs: false, effortPlacement: 'top-level', effortValues: STANDARD_EFFORTS },
};

/** A provider added by address, or from a preset not listed above. */
const UNKNOWN_RUNTIME: RuntimeReasoning = { thinkingKwargs: false, effortPlacement: 'top-level', effortValues: STANDARD_EFFORTS };

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

function rank(value: string): number {
  return (EFFORT_ORDER as readonly string[]).indexOf(value);
}

/**
 * The strongest accepted value that is not stronger than the one asked for;
 * the weakest accepted one when even that is too strong. Undefined when the
 * runtime accepts none.
 */
export function mapEffortDown(effort: string, accepted: readonly string[]): string | undefined {
  if (accepted.includes(effort)) return effort;
  const wanted = rank(effort);
  let best: string | undefined;
  let weakest: string | undefined;
  for (const value of accepted) {
    const r = rank(value);
    if (r === -1) continue;
    if (weakest === undefined || r < rank(weakest)) weakest = value;
    if (r <= wanted && (best === undefined || r > rank(best))) best = value;
  }
  return best ?? weakest;
}

/** The table entry for a provider, with the provider's own compat flags on top. */
export function runtimeReasoningFor(config: Pick<ProviderConfig, 'preset'> & { compat: CompatFlags }): RuntimeReasoning {
  const base = (config.preset !== undefined && Object.hasOwn(RUNTIME_REASONING, config.preset) ? RUNTIME_REASONING[config.preset] : undefined) ?? UNKNOWN_RUNTIME;
  return {
    ...base,
    ...(config.compat.supportsThinkingKwargs !== undefined ? { thinkingKwargs: config.compat.supportsThinkingKwargs } : {}),
    ...(config.compat.effortPlacement !== undefined ? { effortPlacement: config.compat.effortPlacement } : {}),
    ...(config.compat.effortValues !== undefined ? { effortValues: config.compat.effortValues } : {}),
  };
}

/** Model families whose chat template understands `/no_think` in the user's message. */
const NO_THINK_FAMILY = /qwen-?3/i;

export interface ReasoningFields {
  /** Request-body fields to merge in. */
  fields: Record<string, unknown>;
  /** Nothing else can switch thinking off here: append `/no_think` to a copy of the last user message. */
  noThinkSuffix: boolean;
}

/**
 * The request fields for `req.thinking` and `req.effort` on this provider.
 * With neither set, nothing is sent and the model keeps its own default.
 */
export function reasoningRequestFields(
  config: Pick<ProviderConfig, 'preset' | 'local'> & { compat: CompatFlags },
  req: Pick<ChatRequest, 'thinking' | 'effort' | 'model'>,
): ReasoningFields {
  const runtime = runtimeReasoningFor(config);
  const fields: Record<string, unknown> = {};
  const kwargs: Record<string, unknown> = {};
  let noThinkSuffix = false;
  // Template variables exist only on a local template engine.
  const kwargsUsable = config.local;

  if (req.thinking !== undefined) {
    if (runtime.thinkingKwargs && kwargsUsable) {
      kwargs['enable_thinking'] = req.thinking === 'on';
    } else if (req.thinking === 'off') {
      if (runtime.offEffort !== undefined) fields['reasoning_effort'] = runtime.offEffort;
      else if (config.local && NO_THINK_FAMILY.test(req.model)) noThinkSuffix = true;
    }
  }
  // Effort grades thinking that is going to happen; with thinking off there is nothing to grade.
  if (req.effort !== undefined && req.thinking !== 'off') {
    const value = mapEffortDown(req.effort, runtime.effortValues);
    if (value !== undefined) {
      if (runtime.effortPlacement === 'template-kwargs' && kwargsUsable) kwargs['reasoning_effort'] = value;
      else if (runtime.effortPlacement === 'top-level') fields['reasoning_effort'] = value;
    }
  }
  if (Object.keys(kwargs).length > 0) fields['chat_template_kwargs'] = kwargs;
  return { fields, noThinkSuffix };
}
