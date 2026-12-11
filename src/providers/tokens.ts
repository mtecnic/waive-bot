import { providerAuthHeaders } from './authHeaders';
import type { ChatMessage, ToolDefinition } from '../shared/events';
import { canonicalBaseUrl } from '../shared/url';
import type { AdapterContext } from './types';

/** Fixed cost of one image. Never estimated from the length of its base64 text. */
export const IMAGE_TOKENS = 1600;

/**
 * Characters per token for plain Latin letters and spaces. Real English runs
 * near 4; the low figure is chosen so a budget summarises a little early
 * instead of overflowing a window the server truncates silently.
 */
export const CHARS_PER_TOKEN = 3;

/** Role markers and separators a chat template adds around each message. */
export const MESSAGE_OVERHEAD_TOKENS = 4;

/**
 * How far below a server's own count the estimate may fall on a recorded
 * sample before the test that compares the two fails (do-not-copy entry
 * X-36). An estimate above the count is the intended direction and has no
 * such limit here.
 */
export const MAX_UNDERCOUNT_SHARE = 0.05;

/**
 * What one character costs, in sixths of a token, by the kind of script it
 * belongs to. Tokenisers were trained mostly on English prose: a common
 * English word is one token, while other material splits far finer.
 *
 * - Letters and spaces of the basic Latin alphabet: 3 to a token.
 * - Digits, punctuation and symbols: 2 to a token. This is what makes code
 *   and data (brackets, operators, quotes, numbers) cost more than prose of
 *   the same length, as it does on a real tokeniser.
 * - Accented Latin letters and the alphabets and syllabaries between Greek
 *   and the symbol blocks (Cyrillic, Hebrew, Arabic, the Indic scripts,
 *   Thai and so on): 2 to a token.
 * - Chinese, Japanese and Korean, full-width forms, and everything outside
 *   the basic plane (rare ideographs, emoji; two code units each): a token
 *   per code unit.
 *
 * These are rules of thumb leaning high, not measurements. The only server
 * count they have been compared with is one Latin recording; see
 * test/fixtures/tokenCounts.
 */
const SIXTHS = { latin: 2, dense: 3, wide: 6 } as const;

/** Cost of each ASCII character, in sixths of a token. */
const ASCII_COST = ((): Uint8Array => {
  const table = new Uint8Array(128).fill(SIXTHS.dense);
  for (let code = 0; code < 128; code += 1) {
    const letter = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
    // Space, tab, line feed, carriage return: indentation and line ends ride along with the words around them.
    const space = code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
    if (letter || space) table[code] = SIXTHS.latin;
  }
  return table;
})();

/** CJK punctuation, kana and ideographs; Hangul syllables; compatibility ideographs; full- and half-width forms; surrogate halves. */
function isWide(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xa000 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xd800 && code <= 0xdfff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

/** True when every character is ASCII: the common case, decided without looking at scripts. */
const NON_ASCII = /[\u0080-\uffff]/;

/**
 * The one estimate of how many tokens a text is (ledger row P-041, register
 * entry X-36): never a word count and never `length / 4`. It leans high on
 * purpose and knows about scripts, because a text that is all Chinese costs
 * about three times what its length suggests, and a server that drops old
 * messages silently would lose the user's task while a naive estimate said
 * there was room.
 */
export function estimateTextTokens(text: string): number {
  if (text === '') return 0;
  let sixths = 0;
  if (!NON_ASCII.test(text)) {
    for (let i = 0; i < text.length; i++) sixths += ASCII_COST[text.charCodeAt(i)] ?? SIXTHS.dense;
    return Math.ceil(sixths / 6);
  }
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 128) sixths += ASCII_COST[code] ?? SIXTHS.dense;
    else if (isWide(code)) sixths += SIXTHS.wide;
    else sixths += SIXTHS.dense;
  }
  return Math.ceil(sixths / 6);
}

export function estimateMessageTokens(messages: ChatMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += MESSAGE_OVERHEAD_TOKENS;
    if (typeof message.content === 'string') {
      total += estimateTextTokens(message.content);
    } else {
      for (const part of message.content) {
        // The picture is priced as a picture: its base64 text is megabytes and means nothing here.
        total += part.type === 'image' ? IMAGE_TOKENS : estimateTextTokens(part.text);
      }
    }
    for (const call of message.toolCalls ?? []) {
      total += estimateTextTokens(call.name) + estimateTextTokens(JSON.stringify(call.args ?? {})) + MESSAGE_OVERHEAD_TOKENS;
    }
  }
  return total;
}

/**
 * Tool schemas are the same on every request of a turn, and serialising them
 * is the costly part, so the answer is kept by serialised payload. Small and
 * bounded: a host has a handful of distinct tool sets.
 */
const SCHEMA_CACHE_LIMIT = 32;
const schemaCost = new Map<string, number>();

export function estimateToolsTokens(tools: ToolDefinition[]): number {
  if (tools.length === 0) return 0;
  const key = JSON.stringify(tools);
  const known = schemaCost.get(key);
  if (known !== undefined) return known;
  const cost = estimateTextTokens(key);
  if (schemaCost.size >= SCHEMA_CACHE_LIMIT) {
    const oldest = schemaCost.keys().next();
    if (oldest.done !== true) schemaCost.delete(oldest.value);
  }
  schemaCost.set(key, cost);
  return cost;
}

/** The larger of the estimate and what the server counted: a server count can omit cached tokens, so never scale down. */
export function scaleUp(estimate: number, reported: number): number {
  return Math.max(estimate, reported);
}

export interface TokenCounter {
  /** The server's own count for `text`, or undefined when it offers none (the caller then estimates). */
  count(text: string, signal: AbortSignal): Promise<number | undefined>;
}

/** Statuses that mean "this server has no such route and will not grow one". Anything else may be temporary. */
const NO_ROUTE = new Set([404, 405, 501]);
const COUNT_TIMEOUT_MS = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Exact counting through the server's own `/tokenize` route (vLLM answers
 * `{ count }`, llama.cpp `{ tokens: [...] }`). Only for servers marked local
 * that speak the OpenAI-style API: hosted APIs either have no such route or
 * need a model id this interface does not carry.
 *
 * "No such route" is remembered for the life of the counter, so a server
 * without one costs a single failed request rather than one per measurement.
 * Keep one counter per provider.
 *
 * Not verified against a real server in this build environment.
 */
export function createTokenCounter(ctx: AdapterContext): TokenCounter {
  let offered = ctx.config.adapter === 'openai-chat' && ctx.config.local;
  const root = canonicalBaseUrl(ctx.config.baseUrl).replace(/\/v\d+[a-z0-9]*$/i, '');
  return {
    async count(text, signal) {
      if (!offered) return undefined;
      const doFetch = ctx.fetch ?? globalThis.fetch;
      const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json', ...providerAuthHeaders(ctx.config, ctx.apiKey) };
      try {
        const response = await doFetch(`${root}/tokenize`, {
          method: 'POST',
          headers,
          // vLLM reads `prompt`, llama.cpp reads `content`; each ignores the other.
          body: JSON.stringify({ prompt: text, content: text }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(COUNT_TIMEOUT_MS)]),
          redirect: 'error',
        });
        if (NO_ROUTE.has(response.status)) {
          offered = false;
          await response.body?.cancel().catch(() => undefined);
          return undefined;
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          return undefined;
        }
        const payload: unknown = await response.json();
        if (!isRecord(payload)) return undefined;
        const count = payload['count'];
        if (typeof count === 'number' && Number.isInteger(count) && count >= 0) return count;
        const tokens = payload['tokens'];
        return Array.isArray(tokens) ? tokens.length : undefined;
      } catch {
        return undefined;
      }
    },
  };
}

/** How many counted texts are remembered per counter. A host has a handful of prompts and tool lists. */
const COUNT_MEMO_LIMIT = 32;
const countMemo = new WeakMap<TokenCounter, Map<string, number>>();

/**
 * A server count for a text that is sent again and again (the system prompt,
 * the serialised tool definitions), asked for once per distinct text and
 * remembered beside the counter. Counting the tool definitions on every step
 * was a request per step for a figure that never changes within a turn.
 *
 * Undefined means "estimate instead": the server has no counting route (the
 * counter remembers that itself), or it did not answer this time. A missing
 * answer is not remembered, so a server that was only busy is asked again.
 */
export async function countOnce(counter: TokenCounter, text: string, signal: AbortSignal): Promise<number | undefined> {
  if (text === '') return 0;
  let memo = countMemo.get(counter);
  if (memo === undefined) {
    memo = new Map();
    countMemo.set(counter, memo);
  }
  const known = memo.get(text);
  if (known !== undefined) return known;
  let counted: number | undefined;
  try {
    counted = await counter.count(text, signal);
  } catch {
    counted = undefined;
  }
  if (counted === undefined || !Number.isFinite(counted) || counted < 0) return undefined;
  if (memo.size >= COUNT_MEMO_LIMIT) {
    const oldest = memo.keys().next();
    if (oldest.done !== true) memo.delete(oldest.value);
  }
  memo.set(text, counted);
  return counted;
}
