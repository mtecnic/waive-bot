/**
 * What is known about model families, as dated tables looked up by the
 * whole model name (do-not-copy entry X-22, ledger row P-008).
 *
 * The earlier project chose prompt hints by a piece of the model's name
 * ("mini", "small", "7b"), so any model whose name happened to contain the
 * piece got the hint. Three request rules here were chosen the same way: a
 * pattern that matched anywhere in the id. Each is now a table whose rows
 * match the name from its first character to its last, allowing only the
 * known ways a name is dressed up (a vendor path in front, a size or date
 * behind). A model that is on no row gets the default for its table, never
 * the nearest row's answer.
 *
 * Every table carries the day it was last checked. None of them was checked
 * against a live service from this build environment: the Anthropic rows
 * were read against the vendor's published guidance as cached on that day,
 * the others were carried over from the adapters they came from.
 */

/** Lower case, without spaces around it and without a vendor path in front (`openai/gpt-5`, `hf.co/org/name`). */
function lastSegment(model: string): string {
  const trimmed = model.trim().toLowerCase();
  const slash = trimmed.lastIndexOf('/');
  return slash < 0 ? trimmed : trimmed.slice(slash + 1);
}

/** As above, and without the tag a local server puts behind a colon (`deepseek-r1:14b`) or a file ending. */
export function localBaseName(model: string): string {
  const name = lastSegment(model);
  const colon = name.indexOf(':');
  return (colon < 0 ? name : name.slice(0, colon)).replace(/\.gguf$/, '');
}

// ---------------------------------------------------------------------------
// Families whose prompt opens the thinking block (P-008)
// ---------------------------------------------------------------------------

export const THINKING_FAMILIES_CHECKED = '2026-12-05';

/**
 * Families whose chat template opens the thinking block in the prompt, so
 * the server sends "reasoning…</think>answer" with no opening tag. Matched
 * against `localBaseName`. What follows the family name must start with a
 * separator, so `deepseek-r1-distill-qwen-7b` is on the first row and
 * `deepseek-r10` is on none.
 */
const PROMPT_OPENED_THINKING: readonly { family: string; pattern: RegExp }[] = [
  { family: 'deepseek-r1', pattern: /^deepseek[-_.]?r1(?:[-_.][a-z0-9._-]*)?$/ },
  { family: 'deepseek-reasoner', pattern: /^deepseek-reasoner$/ },
  { family: 'r1-1776', pattern: /^r1-1776(?:[-_.][a-z0-9._-]*)?$/ },
  { family: 'qwq', pattern: /^qwq(?:[-_.][a-z0-9._-]*)?$/ },
  // A release named as the thinking variant of its family: "thinking" as a whole part of the name.
  { family: 'named-thinking-variant', pattern: /^[a-z0-9][a-z0-9._-]*[-_.]thinking(?:[-_.][a-z0-9._-]*)?$/ },
];

/** The family row a model is on, or null: an unknown model streams at once and has its text taken back if a stray closing tag arrives. */
export function promptOpenedThinkingFamily(model: string): string | null {
  const name = localBaseName(model);
  for (const row of PROMPT_OPENED_THINKING) if (row.pattern.test(name)) return row.family;
  return null;
}

export function promptOpensThinking(model: string): boolean {
  return promptOpenedThinkingFamily(model) !== null;
}

// ---------------------------------------------------------------------------
// Ollama: families whose template reads an effort level
// ---------------------------------------------------------------------------

export const OLLAMA_LEVEL_FAMILIES_CHECKED = '2026-12-05';

/** The one family whose template reads an effort level from `think` (and ignores `false`). */
const OLLAMA_LEVEL_FAMILIES: readonly RegExp[] = [/^gpt-oss(?:[-_.][a-z0-9._-]*)?$/];

export function ollamaThinkTakesLevel(model: string): boolean {
  const name = localBaseName(model);
  return OLLAMA_LEVEL_FAMILIES.some((pattern) => pattern.test(name));
}

// ---------------------------------------------------------------------------
// OpenAI: models that reason before answering
// ---------------------------------------------------------------------------

export const OPENAI_REASONING_CHECKED = '2026-12-05';

const DATE = '(?:-\\d{4}-\\d{2}-\\d{2})?';

/**
 * Models that take `reasoning` and refuse sampling settings. A name on no
 * row (a chat-tuned release such as `gpt-5-chat-latest`, or a generation
 * newer than this table) is treated as an ordinary model: it is sent the
 * sampling settings and no reasoning field. If that guess is wrong the
 * service says so in its refusal; a reasoning field sent to a model that
 * does not take one is refused just the same, so neither default is free.
 */
const OPENAI_REASONING: readonly RegExp[] = [
  new RegExp(`^o[134](?:-mini|-pro|-preview)?(?:-deep-research)?${DATE}$`),
  new RegExp(`^gpt-5(?:\\.[0-9])?(?:-mini|-nano|-pro|-codex|-codex-mini|-codex-max)?${DATE}$`),
];

export function isOpenAiReasoningModel(model: string): boolean {
  const name = lastSegment(model);
  return OPENAI_REASONING.some((pattern) => pattern.test(name));
}

// ---------------------------------------------------------------------------
// Anthropic: what each family's requests may carry
// ---------------------------------------------------------------------------

/**
 * What one model family accepts, as data. The service changed these rules
 * with almost every model generation, and a field the model does not take is
 * a refused request (HTTP 400), so the request is shaped per family.
 *
 * Read from the vendor's published API guidance as cached on TRAITS_CHECKED;
 * not exercised against the live service from this build environment.
 */
export interface ClaudeTraits {
  /** 'adaptive': `thinking: {type: "adaptive"}` plus an effort level. 'budget': `thinking: {type: "enabled", budget_tokens}`. */
  thinking: 'adaptive' | 'budget';
  /** How thinking is switched off: an explicit `disabled`, `between_tools`, or by leaving the field out (the only thing accepted). */
  off: 'disabled' | 'between-tools' | 'omit';
  /** Whether `temperature` may be sent at all. */
  sampling: boolean;
  /** Accepted `output_config.effort` values, weakest first; null when the model has no effort setting. */
  effort: readonly string[] | null;
  /** Whether `tool_choice: {type: "any"}` is accepted. Where it is not, "must call a tool" is sent as `auto`. */
  forcedToolChoice: boolean;
}

export const TRAITS_CHECKED = '2026-11-03';

const ALL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** The strictest current rules, which every recent model accepts. */
const STRICTEST_TRAITS: ClaudeTraits = { thinking: 'adaptive', off: 'omit', sampling: false, effort: ALL_EFFORTS, forcedToolChoice: false };

/** Older models, and servers that merely speak this protocol: a token budget, an optional temperature, no effort setting. */
const LEGACY_TRAITS: ClaudeTraits = { thinking: 'budget', off: 'omit', sampling: true, effort: null, forcedToolChoice: true };

/** How a platform dresses the id up in front: `anthropic.` or `us.anthropic.` on Amazon's service. */
const CLAUDE_PREFIX = '^(?:(?:[a-z]{2,6}\\.)?anthropic\\.)?';
/** And behind: a snapshot date (`-20251101`, or `@20251101` on Google's service), a platform version (`-v1:0`), `-fast` or `-latest`, a window marker (`[1m]`). */
const CLAUDE_SUFFIX = '(?:[-@]\\d{8})?(?:-v\\d+(?::\\d+)?)?(?:-fast|-latest)?(?:\\[1m\\])?$';
const claude = (family: string): RegExp => new RegExp(`${CLAUDE_PREFIX}${family}${CLAUDE_SUFFIX}`);

const CLAUDE_TRAITS: readonly { family: string; pattern: RegExp; traits: ClaudeTraits }[] = [
  { family: 'fable-mythos-5', pattern: claude('claude-(?:fable|mythos)-(?:5(?:-[0-2])?|preview)'), traits: STRICTEST_TRAITS },
  { family: 'opus-5-5', pattern: claude('claude-opus-5-5'), traits: STRICTEST_TRAITS },
  { family: 'sonnet-5-5', pattern: claude('claude-sonnet-5-5'), traits: { thinking: 'adaptive', off: 'between-tools', sampling: false, effort: ALL_EFFORTS, forcedToolChoice: false } },
  { family: 'generation-5', pattern: claude('claude-(?:opus-5|sonnet-5|haiku-5(?:-5)?)'), traits: { thinking: 'adaptive', off: 'disabled', sampling: false, effort: ALL_EFFORTS, forcedToolChoice: true } },
  { family: 'opus-4-7-and-4-8', pattern: claude('claude-opus-4-[78]'), traits: { thinking: 'adaptive', off: 'disabled', sampling: false, effort: ALL_EFFORTS, forcedToolChoice: true } },
  { family: 'generation-4-6', pattern: claude('claude-(?:opus|sonnet)-4-6'), traits: { thinking: 'adaptive', off: 'disabled', sampling: true, effort: ['low', 'medium', 'high', 'max'], forcedToolChoice: true } },
  { family: 'opus-4-5', pattern: claude('claude-opus-4-5'), traits: { thinking: 'budget', off: 'omit', sampling: true, effort: ['low', 'medium', 'high'], forcedToolChoice: true } },
];

/** A well-formed id of this vendor with its generation number, whatever the family is called: `claude-<family>-<major>[-<minor>]`. */
const CLAUDE_GENERATION = new RegExp(`${CLAUDE_PREFIX}claude-[a-z]+-(\\d{1,2})(?:-\\d{1,2})?${CLAUDE_SUFFIX}`);
/** The newest generation the table above has rows for. */
const NEWEST_KNOWN_GENERATION = 5;

/**
 * The row a model is on: 'newer-than-table' for a well-formed id of a
 * generation at or past the newest one the table knows that is on no row,
 * and null for everything else (older models, and other servers that speak
 * this protocol).
 */
export function claudeFamily(model: string): string | null {
  const name = lastSegment(model);
  for (const row of CLAUDE_TRAITS) if (row.pattern.test(name)) return row.family;
  const generation = CLAUDE_GENERATION.exec(name);
  if (generation !== null && Number(generation[1]) >= NEWEST_KNOWN_GENERATION) return 'newer-than-table';
  return null;
}

/**
 * The default for a model on no row is the legacy shape. The one stated
 * exception is a release newer than this table: it gets the strictest
 * current rules, because each generation so far has only removed fields and
 * a removed field is a refused request. That is a rule about the whole id's
 * generation number, not a guess from a piece of its name.
 */
export function claudeTraits(model: string): ClaudeTraits {
  const name = lastSegment(model);
  for (const row of CLAUDE_TRAITS) if (row.pattern.test(name)) return row.traits;
  return claudeFamily(model) === 'newer-than-table' ? STRICTEST_TRAITS : LEGACY_TRAITS;
}

// ---------------------------------------------------------------------------
// Gemini: which thinking dial a model takes
// ---------------------------------------------------------------------------

export interface GeminiThinkingTraits {
  dial: 'budget' | 'level';
  /** `level` only: the weakest level this model accepts, sent when thinking is switched off. */
  floor?: 'MINIMAL' | 'LOW';
  /** `budget` only: the smallest budget this model accepts when it cannot switch thinking off. Sent in place of 0. */
  minBudget?: number;
}

/** The day the rows below were written. Not checked against the vendor's documentation from this build environment. */
export const GEMINI_THINKING_CHECKED = '2026-11-29';

/** A Gemini API id, with or without the "models/" the listing puts in front, and any dashed or dotted tail (preview, a date, "lite"). */
const GEMINI_PREFIX = '^(?:models/)?';
const GEMINI_TAIL = '(?:[-.][a-z0-9]+)*$';
const gemini = (family: string): RegExp => new RegExp(`${GEMINI_PREFIX}${family}${GEMINI_TAIL}`);

/** First match wins. Every pattern covers the whole id: a name that merely contains "gemini-3" is not on the table. */
const GEMINI_THINKING: readonly { family: string; pattern: RegExp; traits: GeminiThinkingTraits }[] = [
  { family: 'gemini-3-pro', pattern: gemini('gemini-3(?:\\.\\d{1,2})?-pro'), traits: { dial: 'level', floor: 'LOW' } },
  { family: 'gemini-3', pattern: gemini('gemini-3(?:\\.\\d{1,2})?'), traits: { dial: 'level', floor: 'MINIMAL' } },
  { family: 'gemma-4', pattern: gemini('gemma-?4'), traits: { dial: 'level', floor: 'MINIMAL' } },
  // Not the flash models of the same generation: those accept 0.
  { family: 'gemini-2.5-pro', pattern: gemini('gemini-2\\.5-pro'), traits: { dial: 'budget', minBudget: 128 } },
];
const GEMINI_BUDGET: GeminiThinkingTraits = { dial: 'budget' };

/** The dial for this model. A model that is not on the table gets the budget dial, which every earlier model takes. */
export function geminiThinkingTraits(model: string): GeminiThinkingTraits {
  for (const row of GEMINI_THINKING) if (row.pattern.test(model)) return row.traits;
  return GEMINI_BUDGET;
}

// ---------------------------------------------------------------------------
// Bedrock: is this model a Claude model
// ---------------------------------------------------------------------------

/** A Bedrock model id or inference-profile id of a Claude model: one optional region or scope prefix, then Anthropic's own name. */
const BEDROCK_CLAUDE = /^(?:arn:aws:bedrock:[a-z0-9-]*:\d*:[a-z-]+\/)?(?:[a-z]{2,8}\.)?anthropic\.claude-[a-z0-9.:-]+$/;

export function isBedrockClaude(model: string): boolean {
  return BEDROCK_CLAUDE.test(model);
}
