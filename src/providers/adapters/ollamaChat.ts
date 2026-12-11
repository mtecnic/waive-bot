import { textOf } from '../../shared/events';
import type { ChatMessage, ModelStreamEvent } from '../../shared/events';
import type { ModelInfo } from '../../shared/models';
import { createRunawayGuard, linkedAbort, mintCallId, runawayError, toolCallEnd } from '../assembly';
import { classifyHttpError, classifyStreamError, classifyThrown, ProviderFailure } from '../errors';
import { ollamaNumCtx, ollamaRoot, ollamaShowCapabilities, ollamaShowContext, ollamaTakesThinkLevels, ollamaVersion } from '../local/ollama';
import { ollamaThinkTakesLevel } from '../modelFamilies';
import { mapEffortDown } from '../reasoningMap';
import { createThinkTagSplitter } from '../thinkTags';
import type { AdapterContext, ChatRequest, WireAdapter } from '../types';
import { readChunks } from './byteReader';

/**
 * Ollama's own chat API (ledger rows P-342 and P-023; ported from an
 * earlier project's "Ollama native" path).
 *
 * Why it exists: Ollama's OpenAI-compatible API cannot set the context
 * window per request, so a model answers with whatever small window the
 * server picked. Its own API takes `options.num_ctx` with every request.
 * The compatible API stays the default for an Ollama that detection finds;
 * this connection is a preset the owner picks.
 *
 * Request: `POST <root>/api/chat` with `stream: true`. Tool calls in the
 * history carry their arguments as objects, not as JSON text; a tool result
 * names its tool; pictures travel as bare base64 in `images`.
 * - `options.num_ctx`: the window the owner typed for this model
 *   (`contextOverrides`) in full, otherwise the detected one capped at
 *   32,768 (the memory Ollama sets aside grows with the window).
 * - `options.temperature`, `top_p`, `top_k`, `num_predict`.
 * - `think`: a plain boolean for servers before 0.11, which refuse anything
 *   else; from 0.11 on, the effort level for the one model family that reads
 *   levels there (gpt-oss) and a boolean for every other model.
 *
 * Answer: newline-delimited JSON, one object per line. `message.thinking`
 * is reasoning, `message.content` the answer (older templates still write
 * `<think>` tags into it, which are routed to reasoning), and
 * `message.tool_calls` arrive whole, with object arguments and no ids. The
 * last object has `done: true`, a `done_reason`, and the token counts
 * `prompt_eval_count` and `eval_count`.
 *
 * NOT RUN AGAINST A REAL OLLAMA. Built from Ollama's published API pages and
 * the earlier project's code, and tested against test/fixtures/mockOllamaNative.ts.
 */

type Json = Record<string, unknown>;

type AdapterEvent = ModelStreamEvent;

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

/** Kept loaded between turns: reloading a model for every message costs far more than the memory it holds meanwhile. */
const KEEP_ALIVE = '30m';
const LEVELS = ['low', 'medium', 'high'] as const;

function authHeaders(ctx: AdapterContext): Record<string, string> {
  // A plain Ollama has no key; one behind a proxy that asks for one takes it as a bearer token.
  if (ctx.config.auth === 'none' || ctx.apiKey === null || ctx.apiKey === '') return {};
  return { authorization: `Bearer ${ctx.apiKey}` };
}

export function toOllamaMessages(messages: ChatMessage[]): Json[] {
  const nameById = new Map<string, string>();
  return messages.map((message): Json => {
    const text = textOf(message);
    if (message.role === 'assistant') {
      const calls = message.toolCalls ?? [];
      if (calls.length === 0) return { role: 'assistant', content: text };
      return {
        role: 'assistant',
        content: text,
        tool_calls: calls.map((call) => {
          nameById.set(call.id, call.name);
          // Arguments are an object on this wire. Anything else has no place here and is sent as no arguments.
          return { function: { name: call.name, arguments: isRecord(call.args) ? call.args : {} } };
        }),
      };
    }
    if (message.role === 'tool') {
      const name = nameById.get(message.toolCallId ?? '');
      return { role: 'tool', content: text, ...(name !== undefined ? { tool_name: name } : {}) };
    }
    if (typeof message.content !== 'string') {
      const images = message.content.flatMap((part) => (part.type === 'image' ? [part.data] : []));
      return { role: message.role, content: text, ...(images.length > 0 ? { images } : {}) };
    }
    return { role: message.role, content: text };
  });
}

/** What was learned about `think` on one server and model, so a refusal costs one retry and not one per turn. */
type ThinkCompat = 'boolean-only' | 'unsupported';
const thinkCompat = new Map<string, ThinkCompat>();
const MAX_REMEMBERED = 200;

function remember(key: string, value: ThinkCompat): void {
  thinkCompat.delete(key);
  thinkCompat.set(key, value);
  while (thinkCompat.size > MAX_REMEMBERED) {
    const oldest = thinkCompat.keys().next();
    if (oldest.done === true) break;
    thinkCompat.delete(oldest.value);
  }
}

/** Tests: forget what was learned about `think`. */
export function forgetOllamaThinkCompat(): void {
  thinkCompat.clear();
}

/** The most each model can hold, as the last listing found it. Lets `num_ctx` stay within the model without a question per request. */
const detectedContext = new Map<string, number>();

export interface OllamaBodyOptions {
  /** The server's version, when it said. Unknown is treated as before 0.11. */
  version?: string;
  thinkCompat?: ThinkCompat;
  /** The model's own maximum, when a listing found it. */
  detectedContext?: number;
}

/** Exported for tests and for diagnostics that want to show the outgoing request. */
export function buildOllamaChatBody(ctx: AdapterContext, req: ChatRequest, extra: OllamaBodyOptions = {}): Json {
  const options: Json = {};
  if (req.temperature !== undefined) options['temperature'] = req.temperature;
  if (req.topP !== undefined) options['top_p'] = req.topP;
  if (req.topK !== undefined) options['top_k'] = req.topK;
  options['num_ctx'] = ollamaNumCtx(ctx.config.contextOverrides?.[req.model], req.numCtx ?? extra.detectedContext);
  if (req.maxOutputTokens !== undefined) options['num_predict'] = req.maxOutputTokens;
  const body: Json = { model: req.model, messages: toOllamaMessages(req.messages), stream: true, keep_alive: KEEP_ALIVE, options };
  // There is no tool_choice here: "none" means the tools are not offered.
  if (req.tools !== undefined && req.tools.length > 0 && req.toolChoice !== 'none') {
    body['tools'] = req.tools.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
  }
  // With neither set, nothing is sent and the model keeps its own default.
  if (extra.thinkCompat !== 'unsupported' && (req.thinking !== undefined || req.effort !== undefined)) {
    if (req.thinking === 'off') body['think'] = false;
    else {
      const level = req.effort !== undefined && ollamaThinkTakesLevel(req.model) ? mapEffortDown(req.effort, LEVELS) : undefined;
      // A server before 0.11 takes true or false only.
      const booleanOnly = extra.thinkCompat === 'boolean-only' || ctx.config.learned?.[req.model]?.thinkBoolean === true;
      body['think'] = level !== undefined && !booleanOnly && ollamaTakesThinkLevels(extra.version) ? level : true;
    }
  }
  return body;
}

/** What a refusal says about `think`, if it is about that at all. */
function thinkRefusal(status: number, text: string, sent: unknown): ThinkCompat | null {
  if (status !== 400 || sent === undefined) return null;
  const lower = text.toLowerCase();
  if (!/\bthink/.test(lower)) return null;
  if (typeof sent === 'string' && /cannot unmarshal|of type \*?bool|invalid think/.test(lower)) return 'boolean-only';
  if (lower.includes('support')) return 'unsupported';
  return null;
}

async function* streamOllamaChat(ctx: AdapterContext, req: ChatRequest, signal: AbortSignal): AsyncGenerator<AdapterEvent, void, undefined> {
  const doFetch = ctx.fetch ?? globalThis.fetch;
  const root = ollamaRoot(ctx.config.baseUrl);
  const compatKey = `${root}|${req.model}`;
  // Everything the assembler remembers lives in this call, so a retry starts clean.
  let reasoningOpen = false;
  let toolCount = 0;
  let doneReason: string | undefined;
  let done = false;
  let failed = false;
  let usage: ModelStreamEvent | undefined;
  const splitter = createThinkTagSplitter();
  const runaway = createRunawayGuard(req.runawayChars);
  let ranAway = false;
  const { controller, dispose } = linkedAbort(signal);

  const closeReasoning = function* (): Generator<ModelStreamEvent> {
    if (!reasoningOpen) return;
    reasoningOpen = false;
    yield { type: 'reasoning-end' };
  };
  const emitReasoning = function* (text: string): Generator<ModelStreamEvent> {
    if (text === '') return;
    reasoningOpen = true;
    if (runaway.onReasoning(text)) ranAway = true;
    yield { type: 'reasoning-delta', text };
  };
  const emitText = function* (text: string): Generator<ModelStreamEvent> {
    if (text === '') return;
    runaway.onOutput();
    yield* closeReasoning();
    yield { type: 'text-delta', text };
  };
  /** The server sent thinking in its own field, or a tool call: text before a stray closing tag stays text. */
  let separated = false;
  const emitPieces = function* (pieces: ReturnType<typeof splitter.push>): Generator<AdapterEvent> {
    for (const piece of pieces) {
      if (piece.kind === 'text') yield* emitText(piece.text);
      else if (piece.kind === 'reasoning') yield* emitReasoning(piece.text);
      else if (!separated) {
        // A closing tag with no opener (the template opened the block in the prompt): everything shown so far
        // was thinking. It is taken back and said again as reasoning (P-008).
        yield { type: 'text-retract', reason: 'retry', chars: piece.text.length };
        yield* emitReasoning(piece.text);
      }
    }
  };

  const handleLine = function* (line: Json): Generator<AdapterEvent> {
    const message = isRecord(line['message']) ? line['message'] : {};
    const thinking = message['thinking'];
    if (typeof thinking === 'string' && thinking !== '') {
      separated = true;
      yield* emitReasoning(thinking);
    }
    const content = message['content'];
    if (typeof content === 'string' && content !== '') yield* emitPieces(splitter.push(content));
    const calls = message['tool_calls'];
    if (Array.isArray(calls) && calls.length > 0) {
      separated = true;
      yield* emitPieces(splitter.flush());
      runaway.onOutput();
      yield* closeReasoning();
      for (const call of calls as unknown[]) {
        const fn = isRecord(call) && isRecord(call['function']) ? call['function'] : undefined;
        if (fn === undefined) continue;
        const name = typeof fn['name'] === 'string' ? fn['name'] : '';
        const rawArgs = fn['arguments'];
        // Whole calls arrive in one piece, arguments as an object. A string is taken as the JSON text it claims to be.
        const argsText = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(isRecord(rawArgs) ? rawArgs : {});
        const index = toolCount;
        toolCount += 1;
        // The server gives calls no id; one is made here so results can be paired with them.
        const id = mintCallId(index);
        yield { type: 'tool-call-start', index, id, name };
        if (argsText !== '') yield { type: 'tool-call-delta', index, argsText };
        yield toolCallEnd({ index, id, name, argsText }, false);
      }
    }
    if (line['done'] === true) {
      done = true;
      doneReason = typeof line['done_reason'] === 'string' ? line['done_reason'] : undefined;
      const input = line['prompt_eval_count'];
      const output = line['eval_count'];
      if (typeof input === 'number' || typeof output === 'number') {
        usage = { type: 'usage', input: typeof input === 'number' ? input : 0, output: typeof output === 'number' ? output : 0 };
      }
    }
  };

  try {
    const version = req.thinking !== undefined || req.effort !== undefined ? await ollamaVersion(root, doFetch, controller.signal) : undefined;
    let response: Response | undefined;
    // At most two more tries: `think` as a level refused (an old server), then `think` refused altogether (a model that cannot).
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const known = thinkCompat.get(compatKey);
      const body = buildOllamaChatBody(ctx, req, { ...(version !== undefined ? { version } : {}), ...(known !== undefined ? { thinkCompat: known } : {}), ...(detectedContext.has(compatKey) ? { detectedContext: detectedContext.get(compatKey) } : {}) });
      response = await doFetch(`${root}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/x-ndjson', ...authHeaders(ctx) },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (response.ok) break;
      const text = await response.text().catch(() => '');
      const learned = thinkRefusal(response.status, text, body['think']);
      if (learned !== null && learned !== known && attempt < 2) {
        remember(compatKey, learned);
        response = undefined;
        continue;
      }
      failed = true;
      yield { type: 'error', error: classifyHttpError(response.status, text, response.headers) };
      response = undefined;
      break;
    }
    if (response !== undefined && !response.body) {
      failed = true;
      yield { type: 'error', error: { kind: 'network', message: 'The server sent an empty response.' } };
    } else if (response !== undefined && response.body) {
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      /** Handles every whole line in the buffer; at the end of the body also a last line without its line break. */
      const drain = function* (last: boolean): Generator<AdapterEvent, boolean> {
        for (;;) {
          const newline = buffer.indexOf('\n');
          if (newline === -1 && !(last && buffer.trim() !== '')) return false;
          const raw = (newline === -1 ? buffer : buffer.slice(0, newline)).trim();
          buffer = newline === -1 ? '' : buffer.slice(newline + 1);
          if (raw === '') continue;
          const line = parseJson(raw);
          // A line that is not JSON is not part of the protocol.
          if (!isRecord(line)) continue;
          if (line['error'] !== undefined && line['error'] !== null) {
            failed = true;
            yield { type: 'error', error: classifyStreamError(line) };
            return true;
          }
          yield* handleLine(line);
          if (ranAway) {
            // Thinking that long with nothing said will not turn into an answer; stop paying for it.
            controller.abort();
            return true;
          }
          if (done) return true;
        }
      };
      let stop = false;
      for await (const bytes of readChunks(response.body, controller.signal)) {
        if (controller.signal.aborted) break;
        buffer += decoder.decode(bytes, { stream: true });
        stop = yield* drain(false);
        if (stop) break;
      }
      if (!stop && !controller.signal.aborted) {
        buffer += decoder.decode();
        yield* drain(true);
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
    yield* closeReasoning();
    yield runawayError(runaway.chars());
    yield { type: 'finish', reason: 'error' };
    return;
  }
  if (failed) {
    yield { type: 'finish', reason: 'error' };
    return;
  }
  if (!done) {
    // No closing line: the body stopped early. Reporting that as a normal stop would store a cut-off answer as complete.
    yield* closeReasoning();
    yield { type: 'error', error: { kind: 'network', message: 'The stream ended before the response was complete.' } };
    yield { type: 'finish', reason: 'error' };
    return;
  }
  yield* emitPieces(splitter.flush());
  yield* closeReasoning();
  if (usage !== undefined) yield usage;
  yield { type: 'finish', reason: doneReason === 'length' ? 'length' : toolCount > 0 ? 'tool-calls' : 'stop' };
}

/** How many models are asked about one by one in a listing; the rest are listed without details. */
const MAX_SHOWN = 40;

/**
 * The models of this server: the names from `GET /api/tags`, which of them
 * are in memory from `GET /api/ps`, and for each what it can hold and do
 * from `POST /api/show`. The window reported is the one a request will ask
 * for (see `ollamaNumCtx`), not what happens to be loaded now: on this
 * connection the window is set per request.
 */
async function listOllamaModels(ctx: AdapterContext, signal?: AbortSignal): Promise<ModelInfo[]> {
  const doFetch = ctx.fetch ?? globalThis.fetch;
  const root = ollamaRoot(ctx.config.baseUrl);
  const headers = { accept: 'application/json', ...authHeaders(ctx) };
  let response: Response;
  let text: string;
  try {
    response = await doFetch(`${root}/api/tags`, { method: 'GET', headers, ...(signal ? { signal } : {}) });
    text = await response.text();
  } catch (err) {
    throw new ProviderFailure(classifyThrown(err));
  }
  if (!response.ok) throw new ProviderFailure(classifyHttpError(response.status, text, response.headers));
  const tags = parseJson(text);
  if (!isRecord(tags) || !Array.isArray(tags['models'])) throw new ProviderFailure({ kind: 'unknown', status: response.status, message: 'The model list response was not understood.' });

  /** Best effort: a server that does not answer these still has its models listed. */
  const ask = async (path: string, body?: Json): Promise<unknown> => {
    try {
      const answer = await doFetch(`${root}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        ...(signal ? { signal } : {}),
      });
      return answer.ok ? parseJson(await answer.text()) : undefined;
    } catch {
      return undefined;
    }
  };

  const loaded = new Set<string>();
  const ps = await ask('/api/ps');
  if (isRecord(ps) && Array.isArray(ps['models'])) {
    for (const entry of ps['models'] as unknown[]) {
      if (!isRecord(entry)) continue;
      for (const key of [entry['name'], entry['model']]) if (typeof key === 'string' && key !== '') loaded.add(key);
    }
  }

  const ids: string[] = [];
  for (const entry of tags['models'] as unknown[]) {
    const id = isRecord(entry) ? (typeof entry['name'] === 'string' && entry['name'] !== '' ? entry['name'] : typeof entry['model'] === 'string' ? entry['model'] : '') : '';
    if (id !== '' && !ids.includes(id)) ids.push(id);
  }
  const shown = await Promise.all(ids.map((id, index) => (index < MAX_SHOWN ? ask('/api/show', { model: id }) : Promise.resolve(undefined))));
  return ids.map((id, index): ModelInfo => {
    const show = shown[index];
    const max = ollamaShowContext(show);
    if (max !== undefined) {
      // Bounded: a long-running app that sees many servers forgets rather than grows.
      if (detectedContext.size >= MAX_REMEMBERED * 5) detectedContext.clear();
      detectedContext.set(`${root}|${id}`, max);
    }
    const capabilities = ollamaShowCapabilities(show);
    return {
      id,
      loaded: loaded.has(id),
      contextLength: ollamaNumCtx(ctx.config.contextOverrides?.[id], max),
      ...(capabilities !== undefined ? { supportsTools: capabilities.tools, supportsVision: capabilities.vision } : {}),
    };
  });
}

export const ollamaChatAdapter: WireAdapter = {
  stream: streamOllamaChat,
  listModels: listOllamaModels,
};
