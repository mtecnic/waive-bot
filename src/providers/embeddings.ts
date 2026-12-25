import type { EmbedFormat } from '../shared/meaning';
import { canonicalBaseUrl } from '../shared/url';
import { providerAuthHeaders } from './authHeaders';
import { classifyThrown, parseRetryAfter } from './errors';
import { ollamaRoot } from './local/ollama';
import type { AdapterContext } from './types';

/**
 * Turns short texts into vectors: rows of numbers that lie close together when the texts mean something similar
 * (docs/ARCHITECTURE.md, section 28). Two wire formats, each as its vendor documents it (read on 2026-12-25):
 *
 * - Ollama's own `POST <root>/api/embed` (docs.ollama.com/api/embed): `{ model, input: [...] }` answers
 *   `{ embeddings: [[...], ...], prompt_eval_count }`, one vector per text, in the order they were sent.
 * - The OpenAI-compatible `POST <base>/embeddings` (developers.openai.com, "Create embeddings"):
 *   `{ model, input: [...], encoding_format: "float" }` answers
 *   `{ data: [{ index, embedding: [...] }, ...], usage: { prompt_tokens } }`; `index` says which text it is for.
 *
 * What comes back is numbers or it is nothing: count, positions, lengths and every single number are checked, and
 * no text of the answer goes anywhere, not even into an error. So neither a vector nor a reply of the service can
 * put a word in front of a bot.
 *
 * NOT RUN AGAINST A REAL SERVICE. Built from the pages above and tested against test/fixtures/mockEmbeddings.ts.
 */

/** Kept loaded between questions, as for chat: loading the model again is what would make a search too slow. */
const KEEP_ALIVE = '30m';
/**
 * The longest answer that is read, by what was asked for: above what the longest vectors take as JSON, and small
 * enough that reading nonsense of that size does not hold up everything else in this process.
 */
export const maxAnswerBytes = (texts: number): number => 64 * 1024 + texts * 256 * 1024;
export const MAX_DIMENSIONS = 8192;

export type EmbedFailure = 'key' | 'no-model' | 'unreachable' | 'slow' | 'refused' | 'bad-answer' | 'aborted';

export type EmbedResult =
  | {
      ok: true;
      /** One per text, in the order of the texts, each of length 1. */
      vectors: Float32Array[];
      dim: number;
      /** What the service counted, when it gave a sensible figure, and never more than the bytes it was sent. */
      tokens?: number;
    }
  | {
      ok: false;
      reason: EmbedFailure;
      /** The service may have done the work all the same, and may charge for it. */
      maybeCounted: boolean;
      /** One of the texts may be the reason, and the others may pass: it was turned down, the service failed over it, or the answer is of no use. */
      aboutTheTexts?: true;
      retryAfterMs?: number;
    };

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A vector of length 1, or undefined for anything that is not a row of ordinary numbers with a direction. */
function normalised(raw: unknown, dim: number | undefined): Float32Array | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_DIMENSIONS || (dim !== undefined && raw.length !== dim)) return undefined;
  let sum = 0;
  for (const value of raw as unknown[]) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
    sum += value * value;
  }
  const length = Math.sqrt(sum);
  if (!Number.isFinite(length) || length === 0) return undefined;
  const out = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = (raw[i] as number) / length;
  return out;
}

/** A count of tokens, or undefined for anything that cannot be one. Nothing was sent for nothing, so 0 is none either. */
const countOf = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined);

/** The answer as vectors in the order of the texts, or undefined when its shape is wrong in any way. */
export function readVectors(format: EmbedFormat, answer: unknown, count: number): { vectors: Float32Array[]; dim: number; tokens?: number } | undefined {
  if (!isRecord(answer)) return undefined;
  const rows: unknown[] = new Array<unknown>(count).fill(undefined);
  let tokens: number | undefined;
  if (format === 'ollama') {
    if (!Array.isArray(answer['embeddings']) || answer['embeddings'].length !== count) return undefined;
    (answer['embeddings'] as unknown[]).forEach((row, at) => (rows[at] = row));
    tokens = countOf(answer['prompt_eval_count']);
  } else {
    if (!Array.isArray(answer['data']) || answer['data'].length !== count) return undefined;
    for (const entry of answer['data'] as unknown[]) {
      const at = isRecord(entry) ? entry['index'] : undefined;
      // Each position once: two vectors for one text would leave another with somebody else's.
      if (typeof at !== 'number' || !Number.isInteger(at) || at < 0 || at >= count || rows[at] !== undefined) return undefined;
      rows[at] = (entry as Json)['embedding'];
    }
    tokens = isRecord(answer['usage']) ? countOf(answer['usage']['prompt_tokens']) : undefined;
  }
  const vectors: Float32Array[] = [];
  let dim: number | undefined;
  for (const row of rows) {
    const vector = normalised(row, dim);
    if (vector === undefined) return undefined;
    dim = vector.length;
    vectors.push(vector);
  }
  return dim === undefined ? undefined : { vectors, dim, ...(tokens !== undefined ? { tokens } : {}) };
}

/** The body as text, or undefined once it is larger than `most`. */
async function readBounded(response: Response, most: number): Promise<string | undefined> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > most) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function refusal(status: number, headers: Headers): Extract<EmbedResult, { ok: false }> {
  const wait = parseRetryAfter(headers.get('retry-after'));
  const base = { ok: false as const, maybeCounted: false, ...(wait !== undefined ? { retryAfterMs: wait } : {}) };
  if (status === 401 || status === 403) return { ...base, reason: 'key' };
  if (status === 404) return { ...base, reason: 'no-model' };
  // A server that fails over one text answers 500 as well.
  if (status === 400 || status === 413 || status === 422 || status === 500) return { ...base, reason: 'refused', aboutTheTexts: true };
  // Everything else, a redirect included: the address was checked and saved by the owner, and is not left for another.
  return { ...base, reason: 'refused' };
}

/**
 * One request for the vectors of `texts`. Never rejects. `signal` stops it; `timeoutMs` ends it as 'slow'. The key
 * and the address are the provider's own, and the request takes the same way as a chat request to it
 * (`ctx.fetch`: through the credential broker wherever a key is involved).
 */
export async function embedTexts(ctx: AdapterContext, format: EmbedFormat, model: string, texts: readonly string[], signal: AbortSignal, timeoutMs: number): Promise<EmbedResult> {
  const doFetch = ctx.fetch ?? globalThis.fetch;
  const deadline = AbortSignal.timeout(timeoutMs);
  const url = format === 'ollama' ? `${ollamaRoot(ctx.config.baseUrl)}/api/embed` : `${canonicalBaseUrl(ctx.config.baseUrl)}/embeddings`;
  const body = format === 'ollama' ? { model, input: texts, truncate: true, keep_alive: KEEP_ALIVE } : { model, input: texts, encoding_format: 'float' };
  const ended = (): Extract<EmbedResult, { ok: false }> | undefined => {
    if (signal.aborted) return { ok: false, reason: 'aborted', maybeCounted: true };
    return deadline.aborted ? { ok: false, reason: 'slow', maybeCounted: true } : undefined;
  };
  if (signal.aborted) return { ok: false, reason: 'aborted', maybeCounted: false };
  const sent = JSON.stringify(body);
  let answering = false;
  try {
    const response = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...providerAuthHeaders(ctx.config, ctx.apiKey) },
      body: sent,
      signal: AbortSignal.any([signal, deadline]),
      redirect: 'manual',
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return refusal(response.status, response.headers);
    }
    answering = true;
    const text = await readBounded(response, maxAnswerBytes(texts.length));
    let answer: unknown;
    try {
      answer = text === undefined ? undefined : JSON.parse(text);
    } catch {
      answer = undefined;
    }
    const read = readVectors(format, answer, texts.length);
    if (read === undefined) return { ok: false, reason: 'bad-answer', maybeCounted: true, aboutTheTexts: true };
    const { vectors, dim, tokens } = read;
    return { ok: true, vectors, dim, ...(tokens !== undefined ? { tokens: Math.min(tokens, Buffer.byteLength(sent, 'utf8')) } : {}) };
  } catch (err) {
    // An answer that began and broke off was worked for.
    return ended() ?? (classifyThrown(err).kind === 'timeout' ? { ok: false, reason: 'slow', maybeCounted: true } : { ok: false, reason: 'unreachable', maybeCounted: answering });
  }
}
