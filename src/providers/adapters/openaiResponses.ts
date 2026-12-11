import { providerAuthHeaders } from '../authHeaders';
import { textOf } from '../../shared/events';
import type { ChatMessage, FinishReason, ModelStreamEvent, OpaqueReasoning } from '../../shared/events';
import { canonicalBaseUrl } from '../../shared/url';
import { createRunawayGuard, linkedAbort, mintCallId, runawayError, toolCallEnd } from '../assembly';
import { classifyHttpError, classifyStreamError, classifyThrown } from '../errors';
import { isOpenAiReasoningModel } from '../modelFamilies';
import { mapEffortDown } from '../reasoningMap';
import { parseSse } from '../sse';
import type { AdapterContext, ChatRequest, WireAdapter } from '../types';
import { openaiChatAdapter } from './openaiChat';

/**
 * The OpenAI Responses API (`POST <base>/responses`, server-sent events).
 * Nothing earlier spoke it, so this is not a port: it
 * is written from OpenAI's public API reference for the Responses API and
 * its streaming events.
 *
 * Request: the conversation as `input` items (a message with `input_text`
 * and `input_image` parts for the owner's side, a plain message for an
 * earlier answer, `function_call` and `function_call_output` items paired by
 * `call_id`), the system prompt as `instructions`, tools as flat function
 * definitions, `store: false` (nothing is kept on the service for a later
 * request to refer to) and `stream: true`.
 *
 * Because nothing is stored, a reasoning model's reasoning has to travel
 * with the conversation for its next step to build on it: the request asks
 * for `reasoning.encrypted_content`, the reasoning items come back opaque,
 * and they are sent again with the tool results, to the same provider and
 * model only. A function call is replayed without its item id, so the
 * service does not look for a stored item that is not there.
 *
 * Answer, by the `type` of each event:
 * - `response.output_item.added` with a `function_call` item: a tool call
 *   starts (`call_id`, `name`);
 * - `response.function_call_arguments.delta`: a fragment of its arguments;
 *   `response.function_call_arguments.done` and `response.output_item.done`
 *   carry the whole text, which is used if no fragment arrived;
 * - `response.output_text.delta`: answer text; `response.refusal.delta`: a
 *   refusal, shown as the answer it is;
 * - `response.reasoning_summary_text.delta` (and `response.reasoning_text.delta`
 *   on servers that send the reasoning itself): reasoning;
 * - `response.completed`, with usage; `response.incomplete`, with
 *   `incomplete_details.reason` (`max_output_tokens`, `content_filter`);
 *   `response.failed`, with `response.error`; and `error`.
 * Every other event (`response.created`, `response.in_progress`, the
 * `content_part` and `output_text.done` events, tool events of built-in
 * tools this app does not ask for) carries nothing new and is skipped.
 *
 * NOT RUN AGAINST THE REAL SERVICE. Tested against streams hand-written
 * from the reference (test/fixtures/native/openai-responses, labelled as
 * such there).
 */

type Json = Record<string, unknown>;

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

const EFFORTS = ['low', 'medium', 'high'] as const;
/** The service's floor for the reply cap. */
const MIN_OUTPUT_TOKENS = 16;

function authHeaders(ctx: AdapterContext): Record<string, string> {
  return providerAuthHeaders(ctx.config, ctx.apiKey);
}

function reasoningItems(reasoning: OpaqueReasoning | undefined, providerId: string, model: string): Json[] {
  // Encrypted reasoning is only readable by the provider and model that wrote it.
  if (reasoning === undefined || reasoning.provider !== providerId || reasoning.model !== model || !isRecord(reasoning.payload)) return [];
  const items = reasoning.payload['items'];
  const out: Json[] = [];
  for (const item of Array.isArray(items) ? (items as unknown[]) : []) {
    if (!isRecord(item) || typeof item['id'] !== 'string' || typeof item['encrypted_content'] !== 'string' || item['encrypted_content'] === '') continue;
    out.push({ type: 'reasoning', id: item['id'], summary: Array.isArray(item['summary']) ? item['summary'] : [], encrypted_content: item['encrypted_content'] });
  }
  return out;
}

/** The conversation as `input` items, without the system prompt (which travels as `instructions`). */
export function toResponsesInput(messages: ChatMessage[], providerId: string, model: string): Json[] {
  const out: Json[] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    const text = textOf(message);
    if (message.role === 'tool') {
      out.push({ type: 'function_call_output', call_id: message.toolCallId ?? '', output: text });
      continue;
    }
    if (message.role === 'assistant') {
      // In the order the service produced them: reasoning, what was said, then the calls.
      out.push(...reasoningItems(message.reasoning, providerId, model));
      if (text !== '') out.push({ role: 'assistant', content: text });
      for (const call of message.toolCalls ?? []) {
        out.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.args ?? {}) });
      }
      continue;
    }
    if (typeof message.content === 'string') {
      out.push({ role: 'user', content: message.content });
      continue;
    }
    out.push({
      role: 'user',
      content: message.content.map((part): Json => (part.type === 'text' ? { type: 'input_text', text: part.text } : { type: 'input_image', image_url: `data:${part.mediaType};base64,${part.data}` })),
    });
  }
  return out;
}

/** Exported for tests and for diagnostics that want to show the outgoing request. */
export function buildOpenAiResponsesBody(ctx: AdapterContext, req: ChatRequest): Json {
  const reasons = isOpenAiReasoningModel(req.model);
  const instructions = req.messages
    .filter((message) => message.role === 'system')
    .map((message) => textOf(message))
    .filter((text) => text !== '')
    .join('\n\n');
  const body: Json = { model: req.model, input: toResponsesInput(req.messages, ctx.config.id, req.model), store: false, stream: true };
  if (instructions !== '') body['instructions'] = instructions;
  if (req.maxOutputTokens !== undefined) body['max_output_tokens'] = Math.max(MIN_OUTPUT_TOKENS, req.maxOutputTokens);
  if (!reasons) {
    // A reasoning model refuses a request that carries sampling settings.
    if (req.temperature !== undefined) body['temperature'] = req.temperature;
    if (req.topP !== undefined) body['top_p'] = req.topP;
  } else {
    const reasoning: Json = { summary: 'auto' };
    // There is no "off" that every reasoning model accepts; the least effort is the nearest thing.
    const effort = req.thinking === 'off' ? 'low' : req.effort !== undefined ? mapEffortDown(req.effort, EFFORTS) : undefined;
    if (effort !== undefined) reasoning['effort'] = effort;
    body['reasoning'] = reasoning;
    // Nothing is stored on the service, so the reasoning comes back (unreadable to us) to be sent again with the tool results.
    body['include'] = ['reasoning.encrypted_content'];
  }
  if (req.tools !== undefined && req.tools.length > 0) {
    body['tools'] = req.tools.map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters, strict: false }));
    if (req.toolChoice !== undefined) body['tool_choice'] = req.toolChoice;
  }
  return body;
}

interface ToolSlot {
  index: number;
  id: string;
  name: string;
  argsText: string;
  started: boolean;
  ended: boolean;
}

async function* streamOpenAiResponses(ctx: AdapterContext, req: ChatRequest, signal: AbortSignal): AsyncGenerator<ModelStreamEvent, void, undefined> {
  const doFetch = ctx.fetch ?? globalThis.fetch;
  // Everything the assembler remembers lives in this call, so a retry starts clean.
  /** By `output_index`: the one key every function-call event carries. */
  const slots = new Map<number, ToolSlot>();
  const signed: Json[] = [];
  let reasoningOpen = false;
  let summaryParts = 0;
  let finish: FinishReason | undefined;
  let incompleteReason: string | undefined;
  let failed = false;
  let usage: ModelStreamEvent | undefined;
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

  const slotAt = (event: Json): ToolSlot => {
    const key = typeof event['output_index'] === 'number' ? event['output_index'] : slots.size;
    let slot = slots.get(key);
    if (slot === undefined) {
      slot = { index: slots.size, id: '', name: '', argsText: '', started: false, ended: false };
      slots.set(key, slot);
    }
    return slot;
  };
  const startSlot = function* (slot: ToolSlot): Generator<ModelStreamEvent> {
    if (slot.started) return;
    slot.started = true;
    if (slot.id === '') slot.id = mintCallId(slot.index);
    runaway.onOutput();
    yield* closeReasoning();
    yield { type: 'tool-call-start', index: slot.index, id: slot.id, name: slot.name };
    if (slot.argsText !== '') yield { type: 'tool-call-delta', index: slot.index, argsText: slot.argsText };
  };
  const endSlot = function* (slot: ToolSlot, cut: boolean): Generator<ModelStreamEvent> {
    if (slot.ended) return;
    yield* startSlot(slot);
    slot.ended = true;
    yield toolCallEnd({ index: slot.index, id: slot.id, name: slot.name, argsText: slot.argsText }, cut);
  };
  /** The whole arguments text, from an event that carries it. Used only where no fragment arrived, so nothing is said twice. */
  const takeWhole = function* (slot: ToolSlot, whole: unknown): Generator<ModelStreamEvent> {
    if (typeof whole !== 'string' || whole === '' || slot.argsText !== '' || slot.ended) return;
    slot.argsText = whole;
    if (slot.started) yield { type: 'tool-call-delta', index: slot.index, argsText: whole };
  };

  const readUsage = (response: unknown): void => {
    const raw = isRecord(response) ? response['usage'] : undefined;
    if (!isRecord(raw)) return;
    const input = raw['input_tokens'];
    const output = raw['output_tokens'];
    if (typeof input !== 'number' && typeof output !== 'number') return;
    const inDetails = raw['input_tokens_details'];
    const cached = isRecord(inDetails) ? inDetails['cached_tokens'] : undefined;
    const outDetails = raw['output_tokens_details'];
    const reasoningTokens = isRecord(outDetails) ? outDetails['reasoning_tokens'] : undefined;
    usage = {
      type: 'usage',
      input: typeof input === 'number' ? input : 0,
      output: typeof output === 'number' ? output : 0,
      ...(typeof cached === 'number' ? { cachedInput: cached } : {}),
      ...(typeof reasoningTokens === 'number' ? { reasoning: reasoningTokens } : {}),
    };
  };

  const handleEvent = function* (event: Json): Generator<ModelStreamEvent> {
    const type = typeof event['type'] === 'string' ? event['type'] : '';
    switch (type) {
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        if (typeof event['delta'] === 'string') yield* emitText(event['delta']);
        return;
      case 'response.reasoning_summary_part.added':
        // A summary comes in parts; a blank line keeps one from running into the next.
        if (summaryParts > 0 && reasoningOpen) yield* emitReasoning('\n\n');
        summaryParts += 1;
        return;
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        if (typeof event['delta'] === 'string') yield* emitReasoning(event['delta']);
        return;
      case 'response.output_item.added': {
        const item = event['item'];
        if (!isRecord(item) || item['type'] !== 'function_call') return;
        const slot = slotAt(event);
        if (typeof item['call_id'] === 'string' && item['call_id'] !== '') slot.id = item['call_id'];
        if (typeof item['name'] === 'string') slot.name = item['name'];
        if (typeof item['arguments'] === 'string' && item['arguments'] !== '') slot.argsText = item['arguments'];
        if (slot.name !== '') yield* startSlot(slot);
        return;
      }
      case 'response.function_call_arguments.delta': {
        const slot = slotAt(event);
        const fragment = event['delta'];
        if (typeof fragment !== 'string' || fragment === '' || slot.ended) return;
        slot.argsText += fragment;
        if (slot.started) yield { type: 'tool-call-delta', index: slot.index, argsText: fragment };
        return;
      }
      case 'response.function_call_arguments.done':
        yield* takeWhole(slotAt(event), event['arguments']);
        return;
      case 'response.output_item.done': {
        const item = event['item'];
        if (!isRecord(item)) return;
        if (item['type'] === 'function_call') {
          const slot = slotAt(event);
          if (slot.id === '' && typeof item['call_id'] === 'string') slot.id = item['call_id'];
          if (slot.name === '' && typeof item['name'] === 'string') slot.name = item['name'];
          yield* takeWhole(slot, item['arguments']);
          yield* endSlot(slot, false);
        } else if (item['type'] === 'reasoning') {
          if (typeof item['id'] === 'string' && typeof item['encrypted_content'] === 'string' && item['encrypted_content'] !== '') {
            signed.push({ id: item['id'], summary: Array.isArray(item['summary']) ? item['summary'] : [], encrypted_content: item['encrypted_content'] });
            reasoningOpen = false;
            // Every such item so far rides along, so the last event of this kind carries them all.
            yield { type: 'reasoning-end', opaque: { provider: ctx.config.id, model: req.model, payload: { items: [...signed] } } };
          } else {
            yield* closeReasoning();
          }
        }
        return;
      }
      case 'response.completed':
        readUsage(event['response']);
        finish = 'stop';
        return;
      case 'response.incomplete': {
        const response = event['response'];
        readUsage(response);
        const details = isRecord(response) ? response['incomplete_details'] : undefined;
        incompleteReason = isRecord(details) && typeof details['reason'] === 'string' ? details['reason'] : undefined;
        finish = incompleteReason === 'content_filter' ? 'content-filter' : 'length';
        return;
      }
      case 'response.failed': {
        const response = event['response'];
        const error = isRecord(response) ? response['error'] : undefined;
        failed = true;
        yield { type: 'error', error: classifyStreamError({ error: isRecord(error) ? { ...error, type: error['code'] } : { message: 'The service could not finish this answer.' } }) };
        return;
      }
      case 'error': {
        failed = true;
        // The fields sit on the event itself here; an older shape nests them under `error`.
        const inner = isRecord(event['error']) ? event['error'] : event;
        yield { type: 'error', error: classifyStreamError({ error: { message: inner['message'], code: inner['code'], type: typeof inner['code'] === 'string' ? inner['code'] : undefined } }) };
        return;
      }
      default:
        return;
    }
  };

  try {
    const response = await doFetch(`${canonicalBaseUrl(ctx.config.baseUrl)}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...authHeaders(ctx) },
      body: JSON.stringify(buildOpenAiResponsesBody(ctx, req)),
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      failed = true;
      yield { type: 'error', error: classifyHttpError(response.status, text, response.headers) };
    } else if (!response.body) {
      failed = true;
      yield { type: 'error', error: { kind: 'network', message: 'The server sent an empty response.' } };
    } else {
      for await (const message of parseSse(response.body, controller.signal)) {
        if (controller.signal.aborted) break;
        const event = parseJson(message.data.trim());
        // Keep-alive payloads and other non-JSON lines are not part of the protocol.
        if (!isRecord(event)) continue;
        // The event's kind is in the JSON; a server that only names it on the `event:` line is read too.
        if (typeof event['type'] !== 'string' && message.event !== undefined) event['type'] = message.event;
        yield* handleEvent(event);
        if (failed || finish !== undefined) break;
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
  if (finish === undefined) {
    // None of the closing events arrived: the connection dropped mid-answer, or this was never a Responses stream.
    yield* closeReasoning();
    yield { type: 'error', error: { kind: 'network', message: 'The stream ended before the response was complete.' } };
    yield { type: 'finish', reason: 'error' };
    return;
  }
  yield* closeReasoning();
  // A call still open when the reply cap ended the answer is the call it cut.
  const open = [...slots.values()].filter((slot) => !slot.ended).sort((a, b) => a.index - b.index);
  for (const slot of open) yield* endSlot(slot, incompleteReason === 'max_output_tokens' && slot === open[open.length - 1]);
  if (usage !== undefined) yield usage;
  yield { type: 'finish', reason: finish === 'stop' && slots.size > 0 ? 'tool-calls' : finish };
}

export const openaiResponsesAdapter: WireAdapter = {
  stream: streamOpenAiResponses,
  // The same service lists its models the same way whichever of its two interfaces is used.
  listModels: (ctx, signal) => openaiChatAdapter.listModels(ctx, signal),
};
