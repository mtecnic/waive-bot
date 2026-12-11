import type { ProviderError } from '../shared/events';
import type { LearnedCompat } from '../shared/settings';

const LEARNABLE_STATUSES = new Set([400, 422]);

/** Request keys as the learner sees them: the top-level fields plus `chat_template_kwargs.<name>` for each template variable. */
export function sentKeysOf(body: Record<string, unknown>): string[] {
  const keys = Object.keys(body);
  const kwargs = body['chat_template_kwargs'];
  if (typeof kwargs === 'object' && kwargs !== null && !Array.isArray(kwargs)) {
    for (const name of Object.keys(kwargs)) keys.push(`chat_template_kwargs.${name}`);
  }
  return keys;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The error text with the model's own name taken out. A refusal usually
 * quotes the model id, and an id such as "phi4-mini-reasoning" or
 * "my-temperature-test" would otherwise look like a complaint about a
 * request field of that name.
 */
function withoutModelId(message: string, modelId: string): string {
  let text = message.toLowerCase();
  const full = modelId.toLowerCase();
  const names = [full, full.slice(full.lastIndexOf('/') + 1)].filter((name) => name.length >= 3);
  for (const name of names) text = text.split(name).join(' ');
  return text;
}

/** Whether `name` appears as a word of its own, not as part of a longer identifier. */
function names(text: string, name: string): boolean {
  return new RegExp(`(?<![a-z0-9_])${escapeRegExp(name)}(?![a-z0-9_])`).test(text);
}

/**
 * What a 400 or 422 teaches about one model's server: the request field it
 * names as unsupported. Null when the error names none of the fields that
 * were sent. The model id is removed from the text first, so a model called
 * "…-reasoning" teaches nothing about reasoning.
 *
 * The order of the checks is part of the behaviour: "temperature and top_p
 * cannot both be set" is answered by dropping `top_p`, so `top_p` is looked
 * for before `temperature`.
 */
export function learnFromError(
  error: ProviderError,
  context: { modelId: string; sentKeys: string[] },
): LearnedCompat | null {
  if (error.status === undefined || !LEARNABLE_STATUSES.has(error.status)) return null;
  // A prompt that does not fit, or an empty balance, also arrives as a 400 and names no field.
  if (error.kind !== 'bad_request') return null;
  const text = withoutModelId(error.message, context.modelId);
  const sent = new Set(context.sentKeys);
  const drop = (key: string): LearnedCompat | null => (sent.has(key) ? { drop: [key] } : null);

  if (names(text, 'chat_template_kwargs')) return drop('chat_template_kwargs');
  if (names(text, 'enable_thinking')) return drop('chat_template_kwargs.enable_thinking') ?? drop('chat_template_kwargs');
  if (names(text, 'reasoning_effort')) {
    return drop('reasoning_effort') ?? drop('chat_template_kwargs.reasoning_effort');
  }
  if (names(text, 'stream_options') || names(text, 'include_usage')) return drop('stream_options');
  const refusesWord = /not supported|unsupported|unrecognized|unknown|unexpected|not allowed|extra inputs/.test(text);
  if (names(text, 'max_completion_tokens') || (names(text, 'max_tokens') && refusesWord)) {
    // The cap itself is never dropped (a server may then write 128 tokens, or the whole window): the other spelling is used.
    if (sent.has('max_tokens')) return { drop: [], maxTokensField: 'max_completion_tokens' };
    if (sent.has('max_completion_tokens')) return { drop: [], maxTokensField: 'max_tokens' };
    return null;
  }
  for (const key of ['top_k', 'min_p', 'top_p'] as const) {
    if (!names(text, key)) continue;
    const lesson = drop(key);
    if (lesson) return lesson;
  }
  if (names(text, 'temperature')) return drop('temperature');
  if (names(text, 'parallel_tool_calls')) return drop('parallel_tool_calls');
  if (names(text, 'tool_choice')) return drop('tool_choice');
  // An older Ollama takes `think` as true or false only and says so in Go's words.
  if (names(text, 'think') && /cannot unmarshal|of type \*?bool|invalid think/.test(text)) {
    return sent.has('think') ? { drop: [], thinkBoolean: true } : null;
  }
  if (names(text, 'think') && /support/.test(text)) return drop('think');
  return null;
}

/** True when `next` holds nothing that `previous` does not already hold: the lesson was learned before. */
export function alreadyLearned(previous: LearnedCompat | undefined, next: LearnedCompat): boolean {
  if (previous === undefined) return false;
  if (next.drop.some((key) => !previous.drop.includes(key))) return false;
  if (next.maxTokensField !== undefined && next.maxTokensField !== previous.maxTokensField) return false;
  if (next.thinkBoolean !== undefined && next.thinkBoolean !== previous.thinkBoolean) return false;
  return true;
}

/** A copy of `body` with what was learned applied: dropped fields removed, renamed fields renamed. */
export function applyLearned(
  body: Record<string, unknown>,
  learned: LearnedCompat | undefined,
): Record<string, unknown> {
  if (learned === undefined) return body;
  const out: Record<string, unknown> = { ...body };
  for (const key of learned.drop) {
    const dot = key.indexOf('.');
    if (dot === -1) {
      delete out[key];
      continue;
    }
    const parent = out[key.slice(0, dot)];
    if (typeof parent !== 'object' || parent === null || Array.isArray(parent)) continue;
    const inner: Record<string, unknown> = { ...(parent as Record<string, unknown>) };
    delete inner[key.slice(dot + 1)];
    if (Object.keys(inner).length === 0) delete out[key.slice(0, dot)];
    else out[key.slice(0, dot)] = inner;
  }
  if (learned.maxTokensField !== undefined) {
    const other = learned.maxTokensField === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens';
    if (out[other] !== undefined) {
      out[learned.maxTokensField] = out[other];
      delete out[other];
    }
  }
  if (learned.thinkBoolean === true && typeof out['think'] === 'string') {
    out['think'] = out['think'] !== 'none' && out['think'] !== 'off' && out['think'] !== 'false';
  }
  return out;
}

/** Union of two learned sets; `next` wins where both name a spelling. */
export function mergeLearned(previous: LearnedCompat | undefined, next: LearnedCompat): LearnedCompat {
  const drop = [...new Set([...(previous?.drop ?? []), ...next.drop])];
  const merged: LearnedCompat = { drop };
  const field = next.maxTokensField ?? previous?.maxTokensField;
  if (field !== undefined) merged.maxTokensField = field;
  const think = next.thinkBoolean ?? previous?.thinkBoolean;
  if (think !== undefined) merged.thinkBoolean = think;
  return merged;
}
