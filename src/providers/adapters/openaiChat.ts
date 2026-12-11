import { providerAuthHeaders } from '../authHeaders';
import { textOf } from '../../shared/events';
import type { ChatMessage, FinishReason, ModelStreamEvent } from '../../shared/events';
import type { ModelInfo } from '../../shared/models';
import { canonicalBaseUrl, chatCompletionsUrl } from '../../shared/url';
import { createRunawayGuard, isUnterminatedJson, linkedAbort, mintCallId, runawayError, toolCallEnd } from '../assembly';
import { applyLearned } from '../compatLearning';
import { classifyHttpError, classifyStreamError, classifyThrown, ProviderFailure } from '../errors';
import { promptOpensThinking } from '../modelFamilies';
import { reasoningRequestFields } from '../reasoningMap';
import { parseSse } from '../sse';
import { createThinkTagSplitter, THINK_RECLAIM_CHARS } from '../thinkTags';
import type { AdapterContext, ChatRequest, WireAdapter } from '../types';

type Json = Record<string, unknown>;

/**
 * "Take back the last `chars` characters of text": sent when text already
 * shown turns out to have been reasoning (a closing think tag with no
 * opener, ledger row P-008). It is the chat port's retract event with the
 * reason 'retry', which is what makes the agent loop drop the text from the
 * reply it is assembling as well as from the page; the reasoning that
 * follows re-labels it. Everything between an adapter and the page passes
 * it through unchanged.
 */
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

function authHeaders(ctx: AdapterContext): Record<string, string> {
  return providerAuthHeaders(ctx.config, ctx.apiKey);
}

/**
 * A user message keeps its images; a message that is already a list of parts
 * is mapped part by part, never wrapped a second time. Every other role is
 * text only on this wire.
 */
function userContent(content: ChatMessage['content']): string | Json[] {
  if (typeof content === 'string') return content;
  return content.map(
    (part): Json =>
      part.type === 'text'
        ? { type: 'text', text: part.text }
        : { type: 'image_url', image_url: { url: `data:${part.mediaType};base64,${part.data}` } },
  );
}

function toWireMessages(messages: ChatMessage[], systemRole: 'system' | 'developer'): Json[] {
  return messages.map((message): Json => {
    const text = textOf(message);
    switch (message.role) {
      case 'system':
        return { role: systemRole, content: text };
      case 'user':
        return { role: 'user', content: userContent(message.content) };
      case 'tool':
        return { role: 'tool', tool_call_id: message.toolCallId ?? '', content: text };
      case 'assistant': {
        const calls = message.toolCalls ?? [];
        if (calls.length === 0) return { role: 'assistant', content: text };
        return {
          role: 'assistant',
          // OpenAI expects null rather than an empty string beside tool calls.
          content: text === '' ? null : text,
          tool_calls: calls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
          })),
        };
      }
    }
  });
}

/** Request fields only a local template engine or sampler understands. A strict hosted API refuses a body that carries them. */
export const LOCAL_ONLY_FIELDS = ['chat_template_kwargs', 'top_k', 'min_p'] as const;

/** Exported for tests and for diagnostics that want to show the outgoing request. */
export function buildOpenAiChatBody(ctx: AdapterContext, req: ChatRequest): Json {
  const compat = ctx.config.compat;
  const reasoning = reasoningRequestFields(ctx.config, req);
  const body: Json = {
    model: req.model,
    messages: toWireMessages(
      reasoning.noThinkSuffix ? withNoThink(req.messages) : req.messages,
      compat.supportsDeveloperRole === true ? 'developer' : 'system',
    ),
    stream: true,
  };
  if (compat.supportsUsageInStreaming !== false) body['stream_options'] = { include_usage: true };
  // Without a cap a server may write its whole remaining window, or stop at its own small default.
  if (req.maxOutputTokens !== undefined) body[compat.maxTokensField ?? 'max_tokens'] = req.maxOutputTokens;
  if (req.temperature !== undefined) body['temperature'] = req.temperature;
  // Sampling defaults a model's makers recommend (P-338) arrive on the request; the wire has a field for top_p
  // everywhere, and for top_k only on a local sampler (a strict hosted API refuses a body that carries it).
  if (req.topP !== undefined) body['top_p'] = req.topP;
  if (req.topK !== undefined && ctx.config.local) body['top_k'] = req.topK;
  Object.assign(body, reasoning.fields);
  if (req.tools && req.tools.length > 0) {
    body['tools'] = req.tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
    if (req.toolChoice !== undefined && compat.supportsToolChoice !== false) body['tool_choice'] = req.toolChoice;
    // The flag means "the endpoint accepts this field", so false and unset both leave it out.
    if (compat.parallelToolCalls === true) body['parallel_tool_calls'] = true;
  }
  if (!ctx.config.local) {
    for (const field of LOCAL_ONLY_FIELDS) delete body[field];
  }
  // What this model's server refused before is left out, or spelled the way it asked.
  return applyLearned(body, ctx.config.learned?.[req.model]);
}

/** A copy of the conversation whose last user message asks a Qwen3-style template not to think. The stored history is not touched. */
function withNoThink(messages: ChatMessage[]): ChatMessage[] {
  let last = -1;
  messages.forEach((message, i) => {
    if (message.role === 'user') last = i;
  });
  const target = messages[last];
  if (target === undefined) return messages;
  const copy = [...messages];
  copy[last] =
    typeof target.content === 'string'
      ? { ...target, content: `${target.content} /no_think` }
      : { ...target, content: [...target.content, { type: 'text', text: '/no_think' }] };
  return copy;
}

interface ToolSlot {
  index: number;
  id: string | undefined;
  /** The id as the server sent it; unset while `id` is absent or was made up locally. */
  wireId: string | undefined;
  name: string;
  argsText: string;
  started: boolean;
  ended: boolean;
}

function mapFinishReason(raw: string | undefined, sawToolCalls: boolean): FinishReason {
  switch (raw) {
    case 'length':
      return 'length';
    case 'content_filter':
      return 'content-filter';
    case 'tool_calls':
    case 'function_call':
      return 'tool-calls';
    default:
      // Several local servers report "stop" (or nothing) after emitting tool calls.
      return sawToolCalls ? 'tool-calls' : 'stop';
  }
}

/**
 * One model call. Everything the assembler remembers (tool slots, the
 * think-tag splitter, the hold-back buffer, counters) is declared inside this
 * function, so each call to `stream()` starts clean: a retry that reused an
 * assembler once produced doubled text and arguments glued end to end.
 */
async function* streamOpenAiChat(
  ctx: AdapterContext,
  req: ChatRequest,
  signal: AbortSignal,
): AsyncGenerator<AdapterEvent, void, undefined> {
  const doFetch = ctx.fetch ?? globalThis.fetch;
  const compat = ctx.config.compat;
  const slots = new Map<number, ToolSlot>();
  let reasoningOpen = false;
  let rawFinish: string | undefined;
  let usage: ModelStreamEvent | undefined;
  let failed = false;
  /** True once the server signalled the end: `[DONE]`, or a complete non-streamed JSON answer. */
  let sawEnd = false;
  /** Wire `index` -> slot, for servers that reuse one index for several calls. */
  const remapped = new Map<number, number>();
  const splitter = createThinkTagSplitter();
  const runaway = createRunawayGuard(req.runawayChars);
  let ranAway = false;
  /** Reply text not yet shown, while it may still turn out to be reasoning (see below). */
  // Families whose chat template opens the thinking block in the prompt send "reasoning…</think>answer" with no
  // opening tag. For those (a dated table looked up by the whole model name, see modelFamilies.ts) the start of a
  // reply is held back until it is clear whether it is reasoning, so nothing has to be taken back. Every other
  // model streams at once, and if a closing tag with no opener does arrive, the text already shown is taken back
  // and re-labelled as reasoning (P-008): the table only decides between "never shown" and "shown, then
  // withdrawn", not whether the reasoning is recognised.
  let holding = req.thinking !== 'off' && promptOpensThinking(req.model);
  let held = '';
  /** The server sent reasoning in a field of its own, or a tool call: text it sent before a stray closing tag stays text. */
  let separateReasoning = false;
  let toolsSeen = false;
  // The request can also be ended from here (a thinking runaway), not only by the caller.
  const { controller, dispose } = linkedAbort(signal);

  const closeReasoning = function* (): Generator<ModelStreamEvent> {
    if (reasoningOpen) {
      reasoningOpen = false;
      yield { type: 'reasoning-end' };
    }
  };

  const emitReasoning = function* (text: string): Generator<ModelStreamEvent> {
    if (text === '') return;
    reasoningOpen = true;
    if (runaway.onReasoning(text)) ranAway = true;
    yield { type: 'reasoning-delta', text };
  };

  /** What was held back is an answer after all. */
  const release = function* (): Generator<ModelStreamEvent> {
    holding = false;
    if (held === '') return;
    const text = held;
    held = '';
    runaway.onOutput();
    yield* closeReasoning();
    yield { type: 'text-delta', text };
  };

  const emitText = function* (text: string): Generator<ModelStreamEvent> {
    if (text === '') return;
    if (holding) {
      held += text;
      if (held.length > THINK_RECLAIM_CHARS) yield* release();
      // Held text is output all the same: an empty reasoning event tells the stream watchdog the server is
      // answering, so a slow thinker is not cut at the first-output bound while nothing is shown (P-008).
      // Failover drops it; nothing after it sees an empty thought.
      else yield { type: 'reasoning-delta', text: '' };
      return;
    }
    runaway.onOutput();
    yield* closeReasoning();
    yield { type: 'text-delta', text };
  };

  const handleContent = function* (content: string): Generator<AdapterEvent> {
    for (const piece of splitter.push(content)) {
      if (piece.kind === 'text') {
        yield* emitText(piece.text);
      } else if (piece.kind === 'reasoning') {
        // An opening tag after held text means that text was an answer, not thinking.
        if (holding && held !== '') yield* release();
        holding = false;
        yield* emitReasoning(piece.text);
      } else if (holding) {
        // A closing tag with no opener: everything held so far was thinking.
        const text = held;
        held = '';
        holding = false;
        yield* emitReasoning(text);
      } else if (toolsSeen || separateReasoning) {
        // The server has already told thinking and answer apart itself (a reasoning field, a tool call): what it
        // sent as text was meant as text. The stray tag is dropped and the text stays.
      } else {
        // A closing tag with no opener, after the text was already shown (a model not on the list above):
        // everything shown so far was thinking. It is taken back and said again as reasoning.
        yield { type: 'text-retract', reason: 'retry', chars: piece.text.length };
        yield* emitReasoning(piece.text);
      }
    }
  };

  const flushContent = function* (): Generator<AdapterEvent> {
    for (const piece of splitter.flush()) {
      if (piece.kind === 'text') yield* emitText(piece.text);
      else if (piece.kind === 'reasoning') yield* emitReasoning(piece.text);
    }
    yield* release();
  };

  const startSlot = function* (slot: ToolSlot): Generator<ModelStreamEvent> {
    if (slot.started) return;
    slot.started = true;
    slot.id ??= mintCallId(slot.index);
    yield { type: 'tool-call-start', index: slot.index, id: slot.id, name: slot.name };
    // Fragments that arrived before the name are replayed as one delta.
    if (slot.argsText !== '') yield { type: 'tool-call-delta', index: slot.index, argsText: slot.argsText };
  };

  const endSlots = function* (): Generator<ModelStreamEvent> {
    const open = [...slots.values()].filter((slot) => !slot.ended).sort((a, b) => a.index - b.index);
    const last = open[open.length - 1];
    for (const slot of open) {
      yield* startSlot(slot);
      slot.ended = true;
      // The output limit ends the reply inside the call being written, which is the last one.
      const cut = rawFinish === 'length' && slot === last;
      yield toolCallEnd({ index: slot.index, id: slot.id ?? mintCallId(slot.index), name: slot.name, argsText: slot.argsText }, cut);
    }
  };

  const resolveIndex = (call: Json, position: number): number => {
    const id = typeof call['id'] === 'string' && call['id'] !== '' ? call['id'] : undefined;
    if (typeof call['index'] === 'number') {
      const wireIndex = call['index'];
      const index = remapped.get(wireIndex) ?? wireIndex;
      const current = slots.get(index);
      // Some servers send every parallel call with index 0 and tell them apart
      // only by id. A different id on an occupied index is therefore a new
      // call, and later id-less fragments on that index belong to it.
      if (id !== undefined && current?.wireId !== undefined && current.wireId !== id) {
        let target: number | undefined;
        for (const slot of slots.values()) if (slot.wireId === id) target = slot.index;
        if (target === undefined) {
          target = 0;
          while (slots.has(target)) target++;
        }
        remapped.set(wireIndex, target);
        return target;
      }
      return index;
    }
    // Without an index, a new id means a new call; an id-less fragment continues the latest call.
    if (id !== undefined) {
      for (const slot of slots.values()) if (slot.id === id) return slot.index;
      return slots.size;
    }
    return slots.size === 0 ? position : slots.size - 1;
  };

  const handleToolCall = function* (call: Json, position: number): Generator<ModelStreamEvent> {
    const index = resolveIndex(call, position);
    let slot = slots.get(index);
    if (!slot) {
      slot = { index, id: undefined, wireId: undefined, name: '', argsText: '', started: false, ended: false };
      slots.set(index, slot);
    }
    if (slot.ended) return;
    if (typeof call['id'] === 'string' && call['id'] !== '') {
      slot.wireId ??= call['id'];
      slot.id ??= call['id'];
    }
    // Legacy `function_call` deltas carry name/arguments at the top level.
    const fn = isRecord(call['function']) ? call['function'] : call;
    if (!slot.started && typeof fn['name'] === 'string') slot.name += fn['name'];
    const rawArgs = fn['arguments'];
    // Some servers send the arguments as an object instead of a JSON string.
    const fragment = typeof rawArgs === 'string' ? rawArgs : isRecord(rawArgs) ? JSON.stringify(rawArgs) : '';
    if (slot.started) {
      slot.argsText += fragment;
      if (fragment !== '') yield { type: 'tool-call-delta', index, argsText: fragment };
    } else {
      slot.argsText += fragment;
      if (slot.name !== '') yield* startSlot(slot);
    }
  };

  /**
   * The field name differs by server and by server version, so both are
   * always read; the preset only says which to try first. A preset pinned to
   * one name would silently lose all reasoning after a server upgrade.
   */
  const readReasoning = (delta: Json): string => {
    const fields =
      compat.reasoningField === 'reasoning' ? (['reasoning', 'reasoning_content'] as const) : (['reasoning_content', 'reasoning'] as const);
    for (const field of fields) {
      const value = delta[field];
      if (typeof value === 'string' && value !== '') return value;
    }
    return '';
  };

  const handleChunk = function* (chunk: Json): Generator<AdapterEvent> {
    const u = chunk['usage'];
    if (isRecord(u) && (typeof u['prompt_tokens'] === 'number' || typeof u['completion_tokens'] === 'number')) {
      const details = u['prompt_tokens_details'];
      const cached = isRecord(details) ? details['cached_tokens'] : undefined;
      const outDetails = u['completion_tokens_details'];
      const reasoningTokens = isRecord(outDetails) ? outDetails['reasoning_tokens'] : undefined;
      // Kept and emitted once at the end: some servers attach running totals to every chunk.
      usage = {
        type: 'usage',
        input: typeof u['prompt_tokens'] === 'number' ? u['prompt_tokens'] : 0,
        output: typeof u['completion_tokens'] === 'number' ? u['completion_tokens'] : 0,
        ...(typeof cached === 'number' ? { cachedInput: cached } : {}),
        ...(typeof reasoningTokens === 'number' ? { reasoning: reasoningTokens } : {}),
      };
    }
    const choices = chunk['choices'];
    const choice: unknown = Array.isArray(choices) ? choices[0] : undefined;
    if (!isRecord(choice)) return;
    // `message` appears when a server ignores stream:true and answers in one piece.
    const delta = isRecord(choice['delta']) ? choice['delta'] : isRecord(choice['message']) ? choice['message'] : undefined;
    if (delta) {
      const reasoning = readReasoning(delta);
      if (reasoning !== '') {
        separateReasoning = true;
        // The server separates reasoning itself, so what was held as a possible thought is an answer.
        if (holding) yield* release();
        yield* emitReasoning(reasoning);
      }
      const content = delta['content'];
      if (typeof content === 'string' && content !== '') yield* handleContent(content);
      const calls = delta['tool_calls'];
      if (Array.isArray(calls) && calls.length > 0) {
        toolsSeen = true;
        yield* flushContent();
        runaway.onOutput();
        yield* closeReasoning();
        let position = 0;
        for (const call of calls as unknown[]) {
          if (isRecord(call)) yield* handleToolCall(call, position);
          position++;
        }
      } else if (isRecord(delta['function_call'])) {
        toolsSeen = true;
        yield* flushContent();
        runaway.onOutput();
        yield* closeReasoning();
        yield* handleToolCall({ index: 0, function: delta['function_call'] }, 0);
      }
    }
    const finish = choice['finish_reason'];
    if (typeof finish === 'string' && finish !== '') {
      rawFinish = finish;
      yield* flushContent();
      yield* closeReasoning();
      yield* endSlots();
    }
  };

  try {
    const response = await doFetch(chatCompletionsUrl(ctx.config.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...authHeaders(ctx) },
      body: JSON.stringify(buildOpenAiChatBody(ctx, req)),
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      failed = true;
      yield { type: 'error', error: classifyHttpError(response.status, text, response.headers) };
    } else if ((response.headers.get('content-type') ?? '').includes('application/json')) {
      const payload = parseJson(await response.text());
      if (isRecord(payload) && payload['error'] !== undefined && payload['error'] !== null) {
        failed = true;
        yield { type: 'error', error: classifyStreamError(payload) };
      } else if (isRecord(payload)) {
        // The whole answer arrived in one piece; it goes through the same assembler as a stream.
        sawEnd = true;
        yield* handleChunk(payload);
      }
    } else if (!response.body) {
      failed = true;
      yield { type: 'error', error: { kind: 'network', message: 'The server sent an empty response.' } };
    } else {
      for await (const message of parseSse(response.body, controller.signal)) {
        if (controller.signal.aborted) break;
        const data = message.data.trim();
        if (data === '[DONE]') {
          sawEnd = true;
          break;
        }
        const chunk = parseJson(data);
        // Keep-alive payloads and other non-JSON lines are not part of the protocol.
        if (!isRecord(chunk)) continue;
        if (chunk['error'] !== undefined && chunk['error'] !== null) {
          failed = true;
          yield { type: 'error', error: classifyStreamError(chunk) };
          break;
        }
        yield* handleChunk(chunk);
        if (ranAway) {
          // Thinking that long with nothing said will not turn into an answer; stop paying for it.
          controller.abort();
          break;
        }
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
  // No finish_reason and no [DONE]: the body stopped early (a proxy or server
  // restart) or was never an OpenAI stream at all (a web page answering 200).
  // Reporting that as a normal stop would store a cut-off or empty answer as
  // complete. A server that omits both after whole tool calls is still
  // accepted; a call that stops inside its arguments or has no name is not.
  if (rawFinish === undefined && !sawEnd) {
    const open = [...slots.values()];
    const cutOff = open.length === 0 || open.some((slot) => slot.name === '' || isUnterminatedJson(slot.argsText));
    if (cutOff) {
      yield* closeReasoning();
      yield { type: 'error', error: { kind: 'network', message: 'The stream ended before the response was complete.' } };
      yield { type: 'finish', reason: 'error' };
      return;
    }
  }
  yield* flushContent();
  yield* closeReasoning();
  yield* endSlots();
  if (usage) yield usage;
  yield { type: 'finish', reason: mapFinishReason(rawFinish, slots.size > 0) };
}

/**
 * Where a listing states the window, most specific first. `context_window`
 * is one hosted service's name for it. llama.cpp puts it under `meta`, and
 * there `n_ctx` (what was loaded) comes before `n_ctx_train` (what the
 * weights could hold): one machine reported 163,840 loaded against 1,048,576
 * trained, and a prompt sized for the second would simply be refused.
 */
const CONTEXT_FIELDS = ['max_model_len', 'context_length', 'max_context_length', 'context_window'] as const;
const META_CONTEXT_FIELDS = ['n_ctx', 'n_ctx_train'] as const;

/** The context window one entry of an OpenAI-style model list states, if it states one. */
export function listedContext(entry: Json): number | undefined {
  for (const field of CONTEXT_FIELDS) {
    const value = entry[field];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  const meta = entry['meta'];
  if (isRecord(meta)) {
    for (const field of META_CONTEXT_FIELDS) {
      const value = meta[field];
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
    }
  }
  return undefined;
}

function toModelInfo(entry: unknown): ModelInfo | undefined {
  if (typeof entry === 'string') return { id: entry };
  if (!isRecord(entry)) return undefined;
  const id = typeof entry['id'] === 'string' ? entry['id'] : typeof entry['name'] === 'string' ? entry['name'] : '';
  if (id === '') return undefined;
  const info: ModelInfo = { id };
  const context = listedContext(entry);
  if (context !== undefined) info.contextLength = context;
  return info;
}

async function listOpenAiModels(ctx: AdapterContext, signal?: AbortSignal): Promise<ModelInfo[]> {
  const doFetch = ctx.fetch ?? globalThis.fetch;
  let response: Response;
  let text: string;
  try {
    response = await doFetch(`${canonicalBaseUrl(ctx.config.baseUrl)}/models`, {
      method: 'GET',
      headers: { accept: 'application/json', ...authHeaders(ctx) },
      ...(signal ? { signal } : {}),
    });
    text = await response.text();
  } catch (err) {
    throw new ProviderFailure(classifyThrown(err));
  }
  if (!response.ok) throw new ProviderFailure(classifyHttpError(response.status, text, response.headers));
  const payload = parseJson(text);
  const list: unknown = Array.isArray(payload)
    ? payload
    : isRecord(payload)
      ? (payload['data'] ?? payload['models'])
      : undefined;
  if (!Array.isArray(list)) {
    throw new ProviderFailure({ kind: 'unknown', status: response.status, message: 'The model list response was not understood.' });
  }
  const models: ModelInfo[] = [];
  for (const entry of list as unknown[]) {
    const info = toModelInfo(entry);
    if (info) models.push(info);
  }
  return models;
}

export const openaiChatAdapter: WireAdapter = {
  stream: streamOpenAiChat,
  listModels: listOpenAiModels,
};
