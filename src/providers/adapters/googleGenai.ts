import { GEMINI_THINKING_CHECKED, geminiThinkingTraits } from '../modelFamilies';
import { textOf } from '../../shared/events';
import type { ChatMessage, ContentPart, FinishReason, ModelStreamEvent, OpaqueReasoning } from '../../shared/events';
import type { ModelInfo } from '../../shared/models';
import { createRunawayGuard, linkedAbort, mintCallId, runawayError } from '../assembly';
import { classifyHttpError, classifyStreamError, classifyThrown, ProviderFailure } from '../errors';
import { parseSse } from '../sse';
import type { AdapterContext, ChatRequest, WireAdapter } from '../types';

/**
 * Adapter for Google's own generate-content interface (the Generative
 * Language API): `models/{id}:streamGenerateContent?alt=sse`.
 *
 * A request is `contents` of `user` and `model` turns made of parts (text,
 * inlineData, functionCall, functionResponse), the system prompt in
 * `systemInstruction`, tools as `functionDeclarations` and the limits under
 * `generationConfig`. A reply is server-sent events, each a whole response
 * object: text arrives in pieces, a function call arrives complete with its
 * arguments already an object.
 *
 * VERIFIED AGAINST RECORDINGS ONLY (test/fixtures/native/gemini, recorded
 * 2026-04-28). It has not been run against the live service from this build
 * environment, and the vendor's documentation could not be reached from it.
 */

type Json = Record<string, unknown>;

/** The API rejects nothing without a ceiling, but a reply with none can run to the model's maximum. */
const DEFAULT_MAX_TOKENS = 4096;
/** What is sent where the API refuses an empty turn. */
const TEXT_PLACEHOLDER = '(no content)';

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * The base address with its API version. The bare host is what a person
 * types; the API lives under `/v1beta`. An address that already names a
 * version (or a publisher path, as the same dialect has elsewhere) is kept.
 */
export function versionedBase(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  if (/\/v1(beta|alpha)?$/.test(base) || base.includes('/publishers/')) return base;
  return `${base}/v1beta`;
}

function requestHeaders(ctx: AdapterContext): Record<string, string> {
  const headers: Record<string, string> = {};
  if (ctx.config.auth !== 'none' && ctx.apiKey !== null && ctx.apiKey !== '') {
    // The key travels in a header, never in the address: an address ends up in logs and error messages.
    if (ctx.config.auth === 'bearer') headers['Authorization'] = `Bearer ${ctx.apiKey}`;
    else headers['x-goog-api-key'] = ctx.apiKey;
  }
  return headers;
}

// ----- Tool schemas ----------------------------------------------------------

/** JSON Schema keys the `parameters` field (a subset of OpenAPI's schema) refuses. One of them is a refused request. */
const SCHEMA_DROP: ReadonlySet<string> = new Set(['$schema', '$id', '$defs', 'definitions', '$ref', 'additionalProperties', 'examples', 'allOf', 'oneOf']);

/**
 * A JSON Schema reduced to what the API accepts, at every depth, as a copy.
 * `const` is spelled as a one-value `enum` there.
 */
export function cleanSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return (schema as unknown[]).map(cleanSchema);
  if (!isRecord(schema)) return schema;
  const out: Json = {};
  for (const [key, value] of Object.entries(schema)) {
    if (SCHEMA_DROP.has(key)) continue;
    if (key === 'const') {
      if (!('enum' in out) && !('enum' in schema)) out['enum'] = [value];
      continue;
    }
    out[key] = cleanSchema(value);
  }
  return out;
}

// ----- Thinking ---------------------------------------------------------------

/**
 * How each model generation is told how much to think, as data. One
 * generation takes a token budget (0 switches thinking off, except on the
 * models that cannot switch it off, which take their smallest budget
 * instead); the next takes a level and cannot switch it off at all, so
 * "off" becomes its lowest level.
 *
 * The level rows come from the earlier project's adapter as it stood on
 * THINKING_CHECKED. The minimum budget of the large 2.5 model (it refuses a
 * budget of 0) is from the vendor's published limits as remembered when
 * this was written. Neither could be checked against the vendor's current
 * documentation or the live service from this build environment: check both
 * before a release. First match wins.
 */
export type { GeminiThinkingTraits } from '../modelFamilies';
export { geminiThinkingTraits };

/** The day the thinking rows (now in modelFamilies.ts, anchored on the whole model id) were written. */
export const THINKING_CHECKED = GEMINI_THINKING_CHECKED;

/** `thinkingBudget` by effort. The API's own ceiling is 24,576 on the small model and 32,768 on the large; "high" sits under both. */
const THOUGHT_BUDGETS: Readonly<Record<string, number>> = { low: 2_048, medium: 8_192, high: 24_576, xhigh: 24_576 };
const EFFORT_LEVELS: Readonly<Record<string, string>> = { low: 'LOW', medium: 'MEDIUM', high: 'HIGH', xhigh: 'HIGH' };

/** The `thinkingConfig` for this request, or undefined to leave thinking at the model's own default. */
export function thinkingConfig(model: string, thinking: ChatRequest['thinking'], effort: ChatRequest['effort']): Json | undefined {
  if (thinking === undefined && effort === undefined) return undefined;
  const traits = geminiThinkingTraits(model);
  if (traits.dial === 'level') {
    if (thinking === 'off') return { thinkingLevel: traits.floor ?? 'LOW' };
    const config: Json = { includeThoughts: true };
    const level = effort !== undefined ? EFFORT_LEVELS[effort] : undefined;
    if (level !== undefined) config['thinkingLevel'] = level;
    return config;
  }
  // Every mechanical call (summaries, reading a scanned page) asks for "off": on a model that refuses 0 that would
  // fail each of them with a bad request, so it gets the least thinking it accepts.
  if (thinking === 'off') return { thinkingBudget: traits.minBudget ?? 0 };
  const config: Json = { includeThoughts: true };
  const budget = effort !== undefined ? THOUGHT_BUDGETS[effort] : undefined;
  if (budget !== undefined) config['thinkingBudget'] = budget;
  return config;
}

// ----- Request ----------------------------------------------------------------

/**
 * What must go back with the next request: the signatures the service put
 * on the parts of a turn that led to a function call, and which call ids it
 * issued itself. Kept in the message's opaque reasoning, which is replayed
 * only to the provider and model that produced it.
 */
interface ThoughtState {
  parts: ({ call: string; signature: string } | { text: true; signature: string })[];
  /** Call ids the API issued. Every other id was made up here and must never be sent as if the API had. */
  issued: string[];
}

function stateOf(reasoning: OpaqueReasoning | undefined, providerId: string, model: string): ThoughtState {
  const empty: ThoughtState = { parts: [], issued: [] };
  if (!reasoning || reasoning.provider !== providerId || reasoning.model !== model || !isRecord(reasoning.payload)) return empty;
  const { parts, issued } = reasoning.payload;
  const out: ThoughtState = { parts: [], issued: [] };
  for (const part of Array.isArray(parts) ? (parts as unknown[]) : []) {
    if (!isRecord(part) || typeof part['signature'] !== 'string' || part['signature'] === '') continue;
    if (typeof part['call'] === 'string') out.parts.push({ call: part['call'], signature: part['signature'] });
    else if (part['text'] === true) out.parts.push({ text: true, signature: part['signature'] });
  }
  for (const id of Array.isArray(issued) ? (issued as unknown[]) : []) if (typeof id === 'string') out.issued.push(id);
  return out;
}

interface Turn {
  role: 'user' | 'model';
  parts: Json[];
}

function imagePart(part: Extract<ContentPart, { type: 'image' }>): Json {
  return { inlineData: { mimeType: part.mediaType, data: part.data } };
}

function userParts(content: ChatMessage['content']): Json[] {
  if (typeof content === 'string') return content === '' ? [] : [{ text: content }];
  const out: Json[] = [];
  for (const part of content) {
    if (part.type === 'image') out.push(imagePart(part));
    else if (part.text !== '') out.push({ text: part.text });
  }
  return out;
}

function toWire(messages: ChatMessage[], providerId: string, model: string): { system: string; contents: Turn[] } {
  const systemParts: string[] = [];
  const contents: Turn[] = [];
  /** Neighbouring turns of one role are one turn: the API wants alternation, and a run of tool results is one user turn. */
  const turn = (role: Turn['role']): Json[] => {
    const last = contents[contents.length - 1];
    if (last !== undefined && last.role === role) return last.parts;
    const parts: Json[] = [];
    contents.push({ role, parts });
    return parts;
  };
  /** A result is addressed by the call's name, so the names of the calls still waiting for an answer are kept. */
  let awaiting = new Map<string, { name: string; issued: boolean }>();

  for (const message of messages) {
    switch (message.role) {
      case 'system': {
        const text = textOf(message);
        if (text !== '') systemParts.push(text);
        break;
      }
      case 'tool': {
        const id = message.toolCallId ?? '';
        const text = textOf(message);
        const call = awaiting.get(id);
        const parts = turn('user');
        if (call === undefined) {
          // Its call is not in the turn before it (a trimmed history): a functionResponse would be refused, text is still read.
          parts.push({ text: `[Result of an earlier tool call]\n${text}` });
        } else {
          awaiting.delete(id);
          const response: Json = { name: call.name, response: { output: text } };
          if (call.issued) response['id'] = id;
          parts.push({ functionResponse: response });
        }
        if (typeof message.content !== 'string') {
          for (const part of message.content) if (part.type === 'image') parts.push(imagePart(part));
        }
        break;
      }
      case 'assistant': {
        const state = stateOf(message.reasoning, providerId, model);
        const signatures = new Map<string, string>();
        let textSignature: string | undefined;
        for (const part of state.parts) {
          if ('call' in part) signatures.set(part.call, part.signature);
          else textSignature ??= part.signature;
        }
        const parts: Json[] = [];
        const text = textOf(message);
        if (text !== '') parts.push({ text, ...(textSignature !== undefined ? { thoughtSignature: textSignature } : {}) });
        awaiting = new Map();
        for (const call of message.toolCalls ?? []) {
          const issued = state.issued.includes(call.id);
          const functionCall: Json = { name: call.name, args: isRecord(call.args) ? call.args : {} };
          if (issued) functionCall['id'] = call.id;
          const signature = signatures.get(call.id);
          parts.push({ functionCall, ...(signature !== undefined ? { thoughtSignature: signature } : {}) });
          awaiting.set(call.id, { name: call.name, issued });
        }
        if (parts.length > 0) turn('model').push(...parts);
        break;
      }
      case 'user': {
        const parts = turn('user');
        parts.push(...userParts(message.content));
        if (parts.length === 0) parts.push({ text: TEXT_PLACEHOLDER });
        break;
      }
    }
  }

  // After folding, the answers to a turn's calls must come first in the user turn that follows it.
  for (const entry of contents) {
    if (entry.role !== 'user') continue;
    const results = entry.parts.filter((part) => 'functionResponse' in part);
    if (results.length === 0) continue;
    const rest = entry.parts.filter((part) => !('functionResponse' in part));
    entry.parts.splice(0, entry.parts.length, ...results, ...rest);
  }
  return { system: systemParts.join('\n\n'), contents };
}

const TOOL_MODES: Readonly<Record<NonNullable<ChatRequest['toolChoice']>, string>> = { auto: 'AUTO', none: 'NONE', required: 'ANY' };

/** Exported for tests and for diagnostics that want to show the outgoing request. */
export function buildGoogleGenaiBody(ctx: AdapterContext, req: ChatRequest): Json {
  const { system, contents } = toWire(req.messages, ctx.config.id, req.model);
  const body: Json = { contents };
  if (system !== '') body['systemInstruction'] = { parts: [{ text: system }] };
  if (req.tools && req.tools.length > 0) {
    body['tools'] = [
      {
        functionDeclarations: req.tools.map(
          (tool): Json => ({
            name: tool.name,
            description: tool.description,
            parameters: cleanSchema(Object.keys(tool.parameters).length > 0 ? tool.parameters : { type: 'object', properties: {} }),
          }),
        ),
      },
    ];
    if (req.toolChoice !== undefined) body['toolConfig'] = { functionCallingConfig: { mode: TOOL_MODES[req.toolChoice] } };
  }
  const generation: Json = { maxOutputTokens: req.maxOutputTokens ?? DEFAULT_MAX_TOKENS };
  if (req.temperature !== undefined) generation['temperature'] = req.temperature;
  const thinking = thinkingConfig(req.model, req.thinking, req.effort);
  if (thinking !== undefined) generation['thinkingConfig'] = thinking;
  body['generationConfig'] = generation;
  return body;
}

// ----- Response ---------------------------------------------------------------

/** Reasons that mean the service would not produce or return the content. Reported as a refusal, not as an error to retry. */
const BLOCKED_REASONS: ReadonlySet<string> = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'LANGUAGE']);
/** Reasons that mean the model's function call could not be used. */
/** The reasons that are an ordinary end of a turn. */
const KNOWN_END_REASONS: ReadonlySet<string> = new Set(['STOP', 'MAX_TOKENS', 'FINISH_REASON_UNSPECIFIED']);
const BROKEN_CALL_REASONS: ReadonlySet<string> = new Set(['MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL']);

async function* streamGoogleGenai(ctx: AdapterContext, req: ChatRequest, signal: AbortSignal): AsyncGenerator<ModelStreamEvent, void, undefined> {
  const doFetch = ctx.fetch ?? globalThis.fetch;
  const state: ThoughtState = { parts: [], issued: [] };
  let calls = 0;
  let finishReason: string | undefined;
  let blocked = false;
  let failed = false;
  /** Whether any answer text arrived: an unfamiliar finish reason with nothing said is a failure, not an empty reply. */
  let said = false;
  let reasoningOpen = false;
  let usage: Json | undefined;
  const runaway = createRunawayGuard(req.runawayChars);
  let ranAway = false;
  // The request can also be ended from here (a thinking runaway), not only by the caller or a watchdog above.
  const { controller, dispose } = linkedAbort(signal);

  const closeReasoning = function* (): Generator<ModelStreamEvent> {
    if (!reasoningOpen) return;
    reasoningOpen = false;
    yield { type: 'reasoning-end' };
  };

  const handlePart = function* (part: Json): Generator<ModelStreamEvent> {
    const signature = typeof part['thoughtSignature'] === 'string' && part['thoughtSignature'] !== '' ? part['thoughtSignature'] : undefined;
    const call = part['functionCall'];
    if (isRecord(call)) {
      yield* closeReasoning();
      const index = calls++;
      const name = typeof call['name'] === 'string' ? call['name'] : '';
      const issued = typeof call['id'] === 'string' && call['id'] !== '';
      // Most model generations send no id; one is made here and remembered as ours, never echoed as the API's.
      const id = issued ? (call['id'] as string) : mintCallId(index);
      if (issued) state.issued.push(id);
      if (signature !== undefined) state.parts.push({ call: id, signature });
      runaway.onOutput();
      yield { type: 'tool-call-start', index, id, name };
      const args = call['args'];
      const base = { type: 'tool-call-end' as const, index, id, name };
      if (args === undefined || args === null) yield { ...base, args: {} };
      else if (isRecord(args)) {
        yield { type: 'tool-call-delta', index, argsText: JSON.stringify(args) };
        yield { ...base, args };
      } else {
        // Never run a tool with arguments quietly replaced by nothing.
        yield { ...base, argsError: 'The tool arguments were not a JSON object.' };
      }
      return;
    }
    const text = part['text'];
    if (typeof text !== 'string' || text === '') {
      if (signature !== undefined && part['thought'] !== true) state.parts.push({ text: true, signature });
      return;
    }
    if (part['thought'] === true) {
      reasoningOpen = true;
      if (runaway.onReasoning(text)) ranAway = true;
      yield { type: 'reasoning-delta', text };
      return;
    }
    yield* closeReasoning();
    if (signature !== undefined) state.parts.push({ text: true, signature });
    runaway.onOutput();
    said = true;
    yield { type: 'text-delta', text };
  };

  const handleChunk = function* (payload: Json): Generator<ModelStreamEvent> {
    if (isRecord(payload['error'])) {
      failed = true;
      yield { type: 'error', error: classifyStreamError(payload) };
      return;
    }
    // Sent on every chunk, cumulative: the last one stands.
    if (isRecord(payload['usageMetadata'])) usage = payload['usageMetadata'];
    const feedback = payload['promptFeedback'];
    if (isRecord(feedback) && typeof feedback['blockReason'] === 'string' && feedback['blockReason'] !== '') blocked = true;
    const candidates = payload['candidates'];
    const candidate: unknown = Array.isArray(candidates) ? (candidates as unknown[])[0] : undefined;
    if (!isRecord(candidate)) return;
    const content = candidate['content'];
    const parts: unknown = isRecord(content) ? content['parts'] : undefined;
    for (const part of Array.isArray(parts) ? (parts as unknown[]) : []) {
      if (isRecord(part)) yield* handlePart(part);
    }
    if (typeof candidate['finishReason'] === 'string' && candidate['finishReason'] !== '') finishReason = candidate['finishReason'];
  };

  try {
    const url = `${versionedBase(ctx.config.baseUrl)}/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`;
    const response = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...requestHeaders(ctx) },
      body: JSON.stringify(buildGoogleGenaiBody(ctx, req)),
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      failed = true;
      yield { type: 'error', error: classifyHttpError(response.status, text, response.headers) };
    } else if ((response.headers.get('content-type') ?? '').includes('application/json')) {
      // A whole reply in one body (or a list of chunks) goes through the same decoder as a stream.
      const payload = parseJson(await response.text());
      for (const chunk of Array.isArray(payload) ? (payload as unknown[]) : [payload]) {
        if (isRecord(chunk)) yield* handleChunk(chunk);
        if (failed) break;
      }
    } else if (!response.body) {
      failed = true;
      yield { type: 'error', error: { kind: 'network', message: 'The server sent an empty response.' } };
    } else {
      for await (const message of parseSse(response.body, controller.signal)) {
        if (controller.signal.aborted) break;
        const chunk = parseJson(message.data);
        if (!isRecord(chunk)) continue;
        yield* handleChunk(chunk);
        if (ranAway) {
          // Thinking that long with nothing said will not turn into an answer; stop paying for it.
          controller.abort();
          break;
        }
        if (failed || blocked || finishReason !== undefined) break;
      }
    }
  } catch (err) {
    if (!signal.aborted && !ranAway) {
      failed = true;
      yield { type: 'error', error: classifyThrown(err) };
    }
  } finally {
    dispose();
  }

  if (signal.aborted) {
    yield { type: 'finish', reason: 'aborted' };
    return;
  }
  if (ranAway) {
    yield runawayError(runaway.chars());
    yield { type: 'finish', reason: 'error' };
    return;
  }
  if (!failed && !blocked && finishReason === undefined) {
    // A clean close before any finish reason means the response was cut short.
    failed = true;
    yield { type: 'error', error: { kind: 'network', message: 'The stream ended before the response was complete.' } };
  }
  if (!failed && finishReason !== undefined && BROKEN_CALL_REASONS.has(finishReason)) {
    failed = true;
    yield { type: 'error', error: { kind: 'unknown', message: 'The model tried to use a tool in a way that could not be understood.' } };
  }
  // A reason this adapter does not know (OTHER, or one added since) that left neither text nor a call is not a
  // normal end: reporting it as one would show the owner an empty reply with no explanation.
  if (!failed && !blocked && finishReason !== undefined && !KNOWN_END_REASONS.has(finishReason) && !BLOCKED_REASONS.has(finishReason) && !said && calls === 0) {
    failed = true;
    yield { type: 'error', error: { kind: 'unknown', message: `The model stopped without an answer (the service gave the reason "${finishReason.slice(0, 60)}").` } };
  }
  if (failed) {
    yield { type: 'finish', reason: 'error' };
    return;
  }
  if (state.parts.length > 0 || state.issued.length > 0) {
    reasoningOpen = false;
    yield { type: 'reasoning-end', opaque: { provider: ctx.config.id, model: req.model, payload: { parts: state.parts, issued: state.issued } } };
  }
  yield* closeReasoning();
  if (usage !== undefined) {
    const prompt = num(usage['promptTokenCount']) ?? 0;
    const answer = num(usage['candidatesTokenCount']) ?? 0;
    const thoughts = num(usage['thoughtsTokenCount']);
    const cached = num(usage['cachedContentTokenCount']);
    // The prompt count already includes the cached part; the answer count leaves thoughts out, and both are paid for as output.
    yield {
      type: 'usage',
      input: prompt,
      output: answer + (thoughts ?? 0),
      ...(cached !== undefined ? { cachedInput: cached } : {}),
      ...(thoughts !== undefined ? { reasoning: thoughts } : {}),
    };
  }
  let reason: FinishReason;
  if (blocked || (finishReason !== undefined && BLOCKED_REASONS.has(finishReason))) reason = 'content-filter';
  else if (finishReason === 'MAX_TOKENS') reason = 'length';
  // The API says STOP for a turn that ended in a function call.
  else reason = calls > 0 ? 'tool-calls' : 'stop';
  yield { type: 'finish', reason };
}

/** A page holds at most 1,000 models; more than a few pages would be a server that never ends its list. */
const MAX_MODEL_PAGES = 5;

async function listGoogleModels(ctx: AdapterContext, signal?: AbortSignal): Promise<ModelInfo[]> {
  const doFetch = ctx.fetch ?? globalThis.fetch;
  const models: ModelInfo[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
    let response: Response;
    let text: string;
    try {
      const query = `pageSize=1000${pageToken !== undefined ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      response = await doFetch(`${versionedBase(ctx.config.baseUrl)}/models?${query}`, {
        method: 'GET',
        headers: { accept: 'application/json', ...requestHeaders(ctx) },
        ...(signal ? { signal } : {}),
      });
      text = await response.text();
    } catch (err) {
      throw new ProviderFailure(classifyThrown(err));
    }
    if (!response.ok) throw new ProviderFailure(classifyHttpError(response.status, text, response.headers));
    const payload = parseJson(text);
    const list: unknown = isRecord(payload) ? payload['models'] : undefined;
    if (!isRecord(payload) || !Array.isArray(list)) {
      throw new ProviderFailure({ kind: 'unknown', status: response.status, message: 'The model list response was not understood.' });
    }
    for (const entry of list as unknown[]) {
      if (!isRecord(entry) || typeof entry['name'] !== 'string' || entry['name'] === '') continue;
      const methods = entry['supportedGenerationMethods'];
      // Embedding and other non-chat models are listed too; they cannot answer a chat.
      if (Array.isArray(methods) && !(methods as unknown[]).includes('generateContent')) continue;
      const info: ModelInfo = { id: entry['name'].replace(/^models\//, '') };
      const context = num(entry['inputTokenLimit']);
      if (context !== undefined && context > 0) info.contextLength = context;
      models.push(info);
    }
    const next = payload['nextPageToken'];
    if (typeof next !== 'string' || next === '') break;
    pageToken = next;
  }
  return models;
}

export const googleGenaiAdapter: WireAdapter = {
  stream: streamGoogleGenai,
  listModels: listGoogleModels,
};
