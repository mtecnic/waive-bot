import type { ProviderError, ProviderErrorKind } from '../shared/events';

/**
 * Thrown by `listModels`. It carries the classified error both as `detail`
 * and as own fields, so callers that expect a ProviderError-shaped object
 * and callers that use `instanceof` both work.
 */
export class ProviderFailure extends Error implements ProviderError {
  readonly detail: ProviderError;
  readonly kind: ProviderErrorKind;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(detail: ProviderError) {
    super(detail.message);
    this.name = 'ProviderFailure';
    this.detail = detail;
    this.kind = detail.kind;
    if (detail.status !== undefined) this.status = detail.status;
    if (detail.retryAfterMs !== undefined) this.retryAfterMs = detail.retryAfterMs;
  }
}

/**
 * How servers phrase "the prompt did not fit". None of them uses a status of
 * its own, and the wordings differ too much for one short expression, so the
 * list is data: one pattern, where it was seen, and one sample that a test
 * checks. The numbers inside a sentence never matter.
 */
export interface OverflowPattern {
  pattern: RegExp;
  seenOn: string;
  sample: string;
}

export const OVERFLOW_PATTERNS: readonly OverflowPattern[] = [
  { pattern: /prompt is too long/i, seenOn: 'Anthropic', sample: 'prompt is too long: 213462 tokens > 200000 maximum' },
  { pattern: /request[_ ]too[_ ]large|request entity too large/i, seenOn: 'HTTP 413 bodies', sample: 'Request Entity Too Large' },
  { pattern: /input is too long for requested model/i, seenOn: 'Bedrock', sample: 'Input is too long for requested model.' },
  { pattern: /exceeds the context window/i, seenOn: 'OpenAI', sample: 'Your input exceeds the context window of this model.' },
  {
    pattern: /exceeds (?:the )?(?:model'?s )?maximum context length/i,
    seenOn: 'OpenAI-compatible servers',
    sample: "This request exceeds the model's maximum context length.",
  },
  { pattern: /input token count.*exceeds the maximum/i, seenOn: 'Gemini', sample: 'The input token count (1196265) exceeds the maximum number of tokens allowed (1048575).' },
  { pattern: /tokens in request more than max tokens allowed/i, seenOn: 'OpenAI-compatible servers', sample: 'tokens in request more than max tokens allowed' },
  { pattern: /maximum prompt length is \d+/i, seenOn: 'xAI', sample: "This model's maximum prompt length is 131072 but the request contains 537812 tokens." },
  { pattern: /reduce the length of the (?:messages|input)/i, seenOn: 'Groq, vLLM', sample: 'Please reduce the length of the messages or completion.' },
  {
    pattern: /maximum context length is [\d,]+ tokens/i,
    seenOn: 'OpenRouter, vLLM',
    sample: "This model's maximum context length is 65536 tokens. However, you requested 70000 tokens (66000 in the messages, 4000 in the completion).",
  },
  { pattern: /exceeds (?:the )?maximum allowed input length/i, seenOn: 'OpenAI-compatible servers', sample: 'Input exceeds the maximum allowed input length.' },
  {
    pattern: /input \(\d+ tokens\) is longer than the model'?s context length/i,
    seenOn: 'Together',
    sample: "The input (150000 tokens) is longer than the model's context length (131072 tokens).",
  },
  { pattern: /exceeds the limit of \d+/i, seenOn: 'Copilot', sample: 'prompt token count of 140000 exceeds the limit of 128000' },
  { pattern: /exceeds? the available context size/i, seenOn: 'llama.cpp', sample: 'the request exceeds the available context size, try increasing it' },
  { pattern: /greater than the context length/i, seenOn: 'LM Studio', sample: 'The number of tokens to keep from the initial prompt is greater than the context length.' },
  { pattern: /context length of only \d+/i, seenOn: 'LM Studio', sample: 'The model has been loaded with context length of only 4096 tokens, which is not enough.' },
  { pattern: /context window exceeds limit/i, seenOn: 'MiniMax', sample: 'invalid params, context window exceeds limit' },
  { pattern: /exceeded model token limit/i, seenOn: 'Kimi', sample: 'Invalid request: Your request exceeded model token limit: 131072' },
  { pattern: /too large for model with \d+ maximum context length/i, seenOn: 'Mistral', sample: 'Prompt contains 140000 tokens, too large for model with 131072 maximum context length' },
  {
    pattern: /prompt has [\d,]+ tokens?, but the configured context size/i,
    seenOn: 'DeepSeek',
    sample: 'The prompt has 70,000 tokens, but the configured context size is 65,536.',
  },
  { pattern: /model_context_window_exceeded/i, seenOn: 'z.ai', sample: 'model_context_window_exceeded' },
  { pattern: /prompt too long; exceeded (?:max )?context length/i, seenOn: 'Ollama', sample: 'prompt too long; exceeded max context length by 4 tokens' },
  { pattern: /range of input length should be/i, seenOn: 'DashScope', sample: 'Range of input length should be [1, 129024]' },
  { pattern: /context length is only \d+ tokens/i, seenOn: 'OpenAI-compatible servers', sample: 'the context length is only 8192 tokens' },
  { pattern: /input length.*exceeds.*context length/i, seenOn: 'vLLM', sample: 'The input length 70000 exceeds the maximum context length 65536.' },
  {
    pattern: /context[_ ]length[_ ]exceeded|too many tokens|token limit exceeded/i,
    seenOn: 'OpenAI error code, several servers',
    sample: 'context_length_exceeded',
  },
  { pattern: /tokens \+ .*max_new_tokens.* must be <=/i, seenOn: 'Text Generation Inference', sample: '`inputs` tokens + `max_new_tokens` must be <= 4096. Given: 5000 `inputs` tokens and 512 `max_new_tokens`' },
  { pattern: /exceed context limit|exceed_context_size/i, seenOn: 'Anthropic, llama.cpp error type', sample: 'input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000' },
  {
    pattern: /max_model_len|longer than the maximum|exceeds? the maximum|decrease the|maximum context|context length|context window/i,
    seenOn: 'the general wordings the earlier projects matched',
    sample: 'Please decrease the input length.',
  },
];

/**
 * Wordings that mention tokens or limits and are not about the prompt's size.
 * Checked first: "Too many tokens, please wait" is throttling, and waiting is
 * right where shortening the conversation is wrong.
 */
export const NON_OVERFLOW_PATTERNS: readonly OverflowPattern[] = [
  { pattern: /^\s*(?:throttling ?(?:error|exception)|service ?unavailable)\b/i, seenOn: 'Bedrock', sample: 'ThrottlingException: Too many tokens, please wait before trying again.' },
  { pattern: /rate[ _-]?limit/i, seenOn: 'every hosted API', sample: 'Rate limit reached: too many tokens per minute (TPM). Limit 30000, used 29000.' },
  { pattern: /too many requests/i, seenOn: 'every hosted API', sample: 'Too many requests; token limit exceeded for this minute.' },
  { pattern: /tokens per (?:minute|day)|\bTPM\b/i, seenOn: 'OpenAI, Groq', sample: 'Request too large for model on tokens per minute: limit 30000, requested 41000.' },
  {
    // The reply cap is wrong, not the prompt: shortening the conversation would not help.
    pattern: /maximum allowed number of output tokens/i,
    seenOn: 'Anthropic',
    sample: 'max_tokens: 100000 > 64000, which is the maximum allowed number of output tokens for this model',
  },
];

/**
 * Whether an error text means the prompt did not fit. The one predicate for
 * HTTP error bodies and for error envelopes inside a stream, so the two
 * paths cannot disagree.
 */
export function isContextOverflow(text: string): boolean {
  if (NON_OVERFLOW_PATTERNS.some((entry) => entry.pattern.test(text))) return false;
  return OVERFLOW_PATTERNS.some((entry) => entry.pattern.test(text));
}

function firstNumber(text: string, patterns: readonly RegExp[], group = 1): number | undefined {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    const raw = match?.[group];
    if (raw === undefined) continue;
    const value = Number(raw.replace(/,/g, ''));
    if (Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

const WINDOW_STATED: readonly RegExp[] = [
  /maximum context length is ([\d,]+)/i,
  /model with ([\d,]+) maximum context length/i,
  /"n_ctx"\s*:\s*(\d+)/,
  /context length of only ([\d,]+)/i,
  /context length (?:is only |of |\()([\d,]+)/i,
  /context (?:window|length|size) (?:is|of) ([\d,]+)/i,
  /prompt is too long: [\d,]+ tokens > ([\d,]+) maximum/i,
  /exceed context limit: [\d,]+ \+ [\d,]+ > ([\d,]+)/i,
  /maximum prompt length is ([\d,]+)/i,
];

const PROMPT_STATED: readonly RegExp[] = [
  /\(([\d,]+) in the messages/i,
  /([\d,]+) in the messages/i,
  /rendered prompt has ([\d,]+) tokens/i,
  /prompt contains (?:at least )?([\d,]+) (?:input )?tokens/i,
  /"n_prompt_tokens"\s*:\s*(\d+)/,
  /messages resulted in ([\d,]+) tokens/i,
  /request has ([\d,]+) input tokens/i,
  /([\d,]+) tokens from the input messages/i,
  /prompt is too long: ([\d,]+) tokens/i,
  /exceed context limit: ([\d,]+) \+/i,
  /prompt has ([\d,]+) tokens?/i,
  /input \(([\d,]+) tokens\)/i,
];

/**
 * The window and the prompt size an overflow refusal states, when it states
 * them. A server's own number replaces a guessed window: a machine with a
 * million-token window was once compacted at 8,192 for want of this.
 */
export function parseOverflowNumbers(text: string): { statedWindow?: number; promptTokens?: number } {
  const out: { statedWindow?: number; promptTokens?: number } = {};
  const window = firstNumber(text, WINDOW_STATED);
  if (window !== undefined) out.statedWindow = window;
  const prompt = firstNumber(text, PROMPT_STATED);
  if (prompt !== undefined) out.promptTokens = prompt;
  return out;
}

function withOverflowNumbers(error: ProviderError, text: string): ProviderError {
  return error.kind === 'context_overflow' ? { ...error, ...parseOverflowNumbers(text) } : error;
}

/**
 * Deliberately no bare "billing": OpenAI's ordinary per-minute rate-limit
 * message ends with a link to .../account/billing.
 */
const QUOTA_EXHAUSTED =
  /insufficient_quota|billing_error|billing_not_active|insufficient[ _]credits?|exceeded your current quota|quota[ _]exceeded|credit balance|out of credits/i;

/** Narrower: phrases that mean "no money left" even on a status that usually means a malformed request. */
const NO_CREDIT = /credit balance|insufficient[ _]credits?|out of credits/i;

/** Structured markers of a plain rate limit; these outrank anything in the free-text message. */
const BILLING_CODES = new Set(['insufficient_quota', 'billing_error', 'billing_not_active']);
const RATE_LIMIT_CODES = new Set(['rate_limit_exceeded', 'rate_limit_error']);

const MAX_MESSAGE_LENGTH = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_MESSAGE_LENGTH ? `${flat.slice(0, MAX_MESSAGE_LENGTH)}...` : flat;
}

interface ErrorFields {
  message?: string;
  type?: string;
  code?: string;
  /** Some servers name the fault in a field of its own (`"name": "MissingTritonVariant"`). */
  name?: string;
}

/** Reads the error fields out of the OpenAI and Anthropic error envelopes and their common variants. */
function readErrorFields(payload: unknown): ErrorFields {
  if (!isRecord(payload)) return {};
  const inner = payload['error'];
  if (typeof inner === 'string') return { message: inner };
  const source = isRecord(inner) ? inner : payload;
  const out: ErrorFields = {};
  const message = source['message'] ?? payload['message'] ?? payload['detail'];
  if (typeof message === 'string' && message !== '') out.message = message;
  const type = source['type'];
  // The Anthropic envelope itself has type "error"; only the inner type is informative.
  if (typeof type === 'string' && type !== 'error') out.type = type;
  const code = source['code'];
  if (typeof code === 'string') out.code = code;
  else if (typeof code === 'number') out.code = String(code);
  const name = source['name'];
  if (typeof name === 'string' && name !== '') out.name = name;
  return out;
}

function hasCode(fields: ErrorFields, codes: ReadonlySet<string>): boolean {
  return (fields.code !== undefined && codes.has(fields.code)) || (fields.type !== undefined && codes.has(fields.type));
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Seconds or an HTTP date, per RFC 9110. Returns milliseconds from `now`, never negative. */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  // Date.parse accepts bare numbers such as "-5" as years; an HTTP date always names a month.
  if (!/[a-z]/i.test(trimmed)) return undefined;
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - now);
}

/**
 * Wordings and codes that mean "busy now, fine later": load, throttling, a
 * model still being loaded. A 5xx that says one of these is worth waiting
 * on. A 5xx that names anything else is the server's own fault, and the same
 * request will fail the same way however long the wait.
 */
const OVERLOAD_WORDING =
  /overloaded|over[ _-]?capacity|at capacity|too many requests|rate[ _-]?limit|try again|\bunavailable\b|loading (?:the )?model|model (?:is )?(?:still |currently )?loading|still loading|is busy|server busy/i;

export function isOverloadWording(text: string): boolean {
  return OVERLOAD_WORDING.test(text);
}

const SERVER_SAID_MAX = 120;

/**
 * The short name of a server fault: the first line of what the server said,
 * cut to a length that fits in a sentence. Shown to the owner, so it is
 * tidied the way every provider message is (one line, no control characters).
 */
export function shortServerText(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((part) => part.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim())
      .find((part) => part !== '') ?? '';
  return line.length > SERVER_SAID_MAX ? `${line.slice(0, SERVER_SAID_MAX)}...` : line;
}

/** Whether a 5xx is load (wait and ask again) or a fault the server names (waiting will not help). */
function serverFaultKind(status: number, bodyText: string, fields: ErrorFields, emptyBody: boolean): ProviderErrorKind {
  if (status === 529) return 'overloaded';
  const haystack = `${fields.type ?? ''} ${fields.code ?? ''} ${fields.name ?? ''} ${fields.message ?? bodyText}`;
  if (isOverloadWording(haystack)) return 'overloaded';
  if (status === 500) return 'server_error';
  // A 502 or 503 is what a proxy answers while the server behind it is away: load, unless the body is a
  // structured error that says something else.
  if (emptyBody) return 'overloaded';
  const structured = fields.message !== undefined || fields.code !== undefined || fields.type !== undefined || fields.name !== undefined;
  return structured ? 'server_error' : 'overloaded';
}

function kindForStatus(status: number, haystack: string, fields: ErrorFields = {}, emptyBody = false, bodyText = ''): ProviderErrorKind {
  switch (status) {
    case 401:
    case 403:
      return 'auth';
    case 402:
      return 'billing';
    case 404:
      return 'model_not_found';
    case 408:
    case 504:
      return 'timeout';
    case 429:
      if (hasCode(fields, BILLING_CODES)) return 'billing';
      if (hasCode(fields, RATE_LIMIT_CODES)) return 'rate_limit';
      // Some providers answer 429 for an empty balance; retrying that never helps.
      return QUOTA_EXHAUSTED.test(haystack) ? 'billing' : 'rate_limit';
    case 500:
    case 502:
    case 503:
    case 529:
      return serverFaultKind(status, bodyText, fields, emptyBody);
    case 400:
    case 413:
    case 422:
      // A 413 with nothing in it can only be about the size of what was sent.
      if (isContextOverflow(haystack) || (status === 413 && emptyBody)) return 'context_overflow';
      // Anthropic reports an empty balance as 400 invalid_request_error.
      return NO_CREDIT.test(haystack) ? 'billing' : 'bad_request';
    default:
      return 'unknown';
  }
}

/** What the server called its fault: its message, else its code, name or type, else the body's first line, else the status. */
function serverSaidOf(fields: ErrorFields, bodyText: string, status?: number): string {
  for (const candidate of [fields.message, fields.name, fields.code, fields.type, bodyText]) {
    const short = candidate === undefined ? '' : shortServerText(candidate);
    if (short !== '') return short;
  }
  return status !== undefined ? `HTTP ${String(status)}` : 'an error without a name';
}

export function classifyHttpError(status: number, bodyText: string, headers: Headers): ProviderError {
  const fields = readErrorFields(tryParseJson(bodyText));
  const haystack = `${fields.type ?? ''} ${fields.code ?? ''} ${bodyText}`;
  const detail = fields.message ?? clip(bodyText);
  const empty = bodyText.trim() === '';
  const error: ProviderError = {
    kind: kindForStatus(status, haystack, fields, empty, bodyText),
    status,
    message: detail === '' ? `HTTP ${status}` : `HTTP ${status}: ${clip(detail)}`,
  };
  if (error.kind === 'server_error') error.serverSaid = serverSaidOf(fields, bodyText, status);
  // retry-after-ms is a non-standard but more precise header some hosted APIs send.
  const preciseMs = headers.get('retry-after-ms');
  const retryAfterMs =
    preciseMs !== null && /^\d+(\.\d+)?$/.test(preciseMs.trim())
      ? Math.round(Number(preciseMs))
      : parseRetryAfter(headers.get('retry-after'));
  if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs;
  // From the whole body: llama.cpp puts its numbers in fields beside the message.
  return withOverflowNumbers(error, bodyText);
}

const STREAM_ERROR_TYPES: Record<string, ProviderErrorKind> = {
  authentication_error: 'auth',
  permission_error: 'auth',
  invalid_api_key: 'auth',
  billing_error: 'billing',
  insufficient_quota: 'billing',
  not_found_error: 'model_not_found',
  model_not_found: 'model_not_found',
  rate_limit_error: 'rate_limit',
  rate_limit_exceeded: 'rate_limit',
  overloaded_error: 'overloaded',
  api_error: 'overloaded',
  server_error: 'overloaded',
  timeout_error: 'timeout',
  request_too_large: 'bad_request',
  invalid_request_error: 'bad_request',
  context_length_exceeded: 'context_overflow',
};

/**
 * Classifies an error object delivered inside a 200 stream, where there is no
 * HTTP status to go by. Accepts the whole payload (`{ error: ... }`).
 */
export function classifyStreamError(payload: unknown): ProviderError {
  const fields = readErrorFields(payload);
  const message = fields.message ?? 'The provider reported an error mid-stream.';
  const haystack = `${fields.type ?? ''} ${fields.code ?? ''} ${message}`;
  // OpenRouter and some proxies put the upstream HTTP status in `code`.
  const numeric = fields.code !== undefined && /^\d{3}$/.test(fields.code) ? Number(fields.code) : undefined;
  const structured =
    (fields.code !== undefined ? STREAM_ERROR_TYPES[fields.code] : undefined) ??
    (fields.type !== undefined ? STREAM_ERROR_TYPES[fields.type] : undefined);
  let kind: ProviderErrorKind = structured ?? (numeric !== undefined ? kindForStatus(numeric, haystack, fields) : 'unknown');
  if (kind === 'bad_request' && isContextOverflow(haystack)) kind = 'context_overflow';
  if (kind === 'bad_request' && NO_CREDIT.test(haystack)) kind = 'billing';
  // Only a rate limit inferred from a bare status is second-guessed; an explicit rate-limit code stands.
  if (kind === 'rate_limit' && structured === undefined && QUOTA_EXHAUSTED.test(haystack)) kind = 'billing';
  // The same predicate whatever the envelope's type says (P-032): a server that files an overflow refusal under
  // 'api_error' or 'server_error' must be compacted, not retried. Explicit rate-limit, billing and auth stand.
  if (kind !== 'rate_limit' && kind !== 'billing' && kind !== 'auth' && kind !== 'context_overflow' && isContextOverflow(haystack)) kind = 'context_overflow';
  const error: ProviderError = { kind, message: clip(message) };
  if (kind === 'server_error') error.serverSaid = serverSaidOf(fields, '', numeric);
  if (numeric !== undefined) error.status = numeric;
  let whole = haystack;
  try {
    whole = `${haystack} ${JSON.stringify(payload)}`;
  } catch {
    /* an unserialisable payload still has its message */
  }
  return withOverflowNumbers(error, whole);
}

const TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_DESTROYED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

/** fetch wraps the real cause, sometimes two levels deep; collect every code on the way down. */
function collectCauses(err: unknown): { codes: string[]; messages: string[]; names: string[] } {
  const codes: string[] = [];
  const messages: string[] = [];
  const names: string[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth++) {
    if (!isRecord(current) && !(current instanceof Error)) break;
    const record = current as unknown as Record<string, unknown>;
    if (typeof record['code'] === 'string') codes.push(record['code']);
    if (typeof record['message'] === 'string') messages.push(record['message']);
    if (typeof record['name'] === 'string') names.push(record['name']);
    current = record['cause'];
  }
  return { codes, messages, names };
}

/** Classifies an exception from fetch or from reading the response body. */
export function classifyThrown(err: unknown): ProviderError {
  if (err instanceof ProviderFailure) return err.detail;
  const { codes, messages, names } = collectCauses(err);
  const summary = messages.length > 0 ? clip([...new Set(messages)].join(': ')) : clip(String(err));

  const timedOut =
    names.includes('TimeoutError') ||
    // A caller-initiated abort is handled before classification, so an abort
    // that reaches here came from a deadline.
    names.includes('AbortError') ||
    codes.some((code) => TIMEOUT_CODES.has(code));
  if (timedOut) return { kind: 'timeout', message: `Request timed out: ${summary}` };

  const network =
    codes.some((code) => NETWORK_CODES.has(code)) ||
    // undici reports every transport failure as a TypeError ("fetch failed", "terminated").
    err instanceof TypeError;
  if (network) return { kind: 'network', message: `Network error: ${summary}` };

  return { kind: 'unknown', message: summary === '' ? 'Unknown error' : summary };
}
