import { textOf } from '../../shared/events';
import type { ChatMessage, FinishReason, OpaqueReasoning, ModelStreamEvent } from '../../shared/events';
import type { ModelInfo } from '../../shared/models';
import { createRunawayGuard, isUnterminatedJson, linkedAbort, mintCallId, runawayError, toolCallEnd } from '../assembly';
import { classifyHttpError, classifyStreamError, classifyThrown, ProviderFailure } from '../errors';
import { claudeTraits, TRAITS_CHECKED } from '../modelFamilies';
import type { ClaudeTraits } from '../modelFamilies';
import { mapEffortDown } from '../reasoningMap';
import { parseSse } from '../sse';
import type { AdapterContext, ChatRequest, WireAdapter } from '../types';

type Json = Record<string, unknown>;

const API_VERSION = '2023-06-01';
/** The API rejects requests without max_tokens, so a default is needed when the caller sets none. */
const DEFAULT_MAX_TOKENS = 4096;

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

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

function requestHeaders(ctx: AdapterContext): Record<string, string> {
  const headers: Record<string, string> = { 'anthropic-version': API_VERSION };
  if (ctx.config.auth !== 'none' && ctx.apiKey !== null && ctx.apiKey !== '') {
    if (ctx.config.auth === 'bearer') headers['Authorization'] = `Bearer ${ctx.apiKey}`;
    else headers['x-api-key'] = ctx.apiKey;
  }
  return headers;
}

/**
 * Signed thinking is only valid for the provider and model that produced it;
 * anything else is dropped rather than sent and rejected.
 */
function reasoningBlock(reasoning: OpaqueReasoning | undefined, providerId: string, model: string): Json | undefined {
  if (!reasoning || reasoning.provider !== providerId || reasoning.model !== model) return undefined;
  const payload = reasoning.payload;
  if (!isRecord(payload)) return undefined;
  if (typeof payload['redactedData'] === 'string') return { type: 'redacted_thinking', data: payload['redactedData'] };
  if (typeof payload['thinking'] === 'string' && typeof payload['signature'] === 'string' && payload['signature'] !== '') {
    return { type: 'thinking', thinking: payload['thinking'], signature: payload['signature'] };
  }
  return undefined;
}

interface WireMessage {
  role: 'user' | 'assistant';
  content: Json[];
}

// What each model family accepts is a dated table looked up by the whole model id: see modelFamilies.ts.
export { claudeTraits, TRAITS_CHECKED };
export type { ClaudeTraits };

/** `budget_tokens` for each effort on models that take a budget. The service's floor is 1,024. */
const THINKING_BUDGETS: Readonly<Record<string, number>> = { low: 2_048, medium: 8_192, high: 16_384, xhigh: 32_768 };
const DEFAULT_BUDGET = 8_192;
const MIN_BUDGET = 1_024;

const EPHEMERAL = { type: 'ephemeral' } as const;

function toWire(messages: ChatMessage[], providerId: string, model: string): { system: string; messages: WireMessage[] } {
  const systemParts: string[] = [];
  const out: WireMessage[] = [];
  const push = (role: WireMessage['role'], blocks: Json[]): void => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    // The API requires alternating roles, so neighbours with the same role are folded together.
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  /** Ids of the tool calls in the assistant turn being answered, minus those already answered. */
  let awaiting = new Set<string>();

  for (const message of messages) {
    const text = textOf(message);
    switch (message.role) {
      case 'system':
        if (text !== '') systemParts.push(text);
        break;
      case 'user': {
        if (typeof message.content === 'string') {
          // Empty text blocks are rejected by the API.
          if (text !== '') push('user', [{ type: 'text', text }]);
          break;
        }
        // Already a list of parts: mapped part by part, never wrapped a second time.
        const blocks: Json[] = [];
        for (const part of message.content) {
          if (part.type === 'image') {
            blocks.push({ type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } });
          } else if (part.text !== '') {
            blocks.push({ type: 'text', text: part.text });
          }
        }
        push('user', blocks);
        break;
      }
      case 'tool': {
        const id = message.toolCallId ?? '';
        if (id !== '' && awaiting.has(id)) {
          awaiting.delete(id);
          // A result that carries a picture (a screenshot, an image file) keeps it; otherwise plain text.
          const parts = typeof message.content === 'string' ? [] : message.content;
          const content: string | Json[] = parts.some((part) => part.type === 'image')
            ? parts.flatMap((part): Json[] =>
                part.type === 'image'
                  ? [{ type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } }]
                  : part.text !== ''
                    ? [{ type: 'text', text: part.text }]
                    : [],
              )
            : text;
          push('user', [{ type: 'tool_result', tool_use_id: id, content }]);
        } else {
          // A result whose call is not in the turn just before it (trimmed
          // history, a repeated id) is refused as a `tool_result` block and
          // fails the whole request. As plain text the model still sees it.
          push('user', [{ type: 'text', text: `[Result of an earlier tool call]\n${text}` }]);
        }
        break;
      }
      case 'assistant': {
        const blocks: Json[] = [];
        const thinking = reasoningBlock(message.reasoning, providerId, model);
        if (thinking) blocks.push(thinking);
        if (text !== '') blocks.push({ type: 'text', text });
        // Tool calls go last: the API wants their results in the very next turn, with nothing in between.
        const ids = new Set<string>();
        for (const call of message.toolCalls ?? []) {
          blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: isRecord(call.args) ? call.args : {} });
          ids.add(call.id);
        }
        push('assistant', blocks);
        awaiting = ids;
        break;
      }
    }
  }

  for (const message of out) {
    if (message.role !== 'user') continue;
    // After merging, tool results must still precede any text in the same user turn.
    const results = message.content.filter((block) => block['type'] === 'tool_result');
    const rest = message.content.filter((block) => block['type'] !== 'tool_result');
    message.content = [...results, ...rest];
  }

  // A tool call that was never answered is refused too ("tool_use ids were
  // found without tool_result blocks immediately after"). When more
  // conversation follows such a call, a result saying so is supplied.
  out.forEach((message, i) => {
    if (message.role !== 'assistant') return;
    const calls = message.content.filter((block) => block['type'] === 'tool_use');
    if (calls.length === 0) return;
    const next = out[i + 1];
    if (next === undefined) return;
    const answered = new Set(next.content.filter((b) => b['type'] === 'tool_result').map((b) => b['tool_use_id']));
    const missing = calls.filter((call) => !answered.has(call['id']));
    if (missing.length === 0) return;
    const filler = missing.map(
      (call): Json => ({ type: 'tool_result', tool_use_id: call['id'], content: 'No result was recorded for this call.', is_error: true }),
    );
    if (next.role === 'user') next.content = [...filler, ...next.content];
    else out.splice(i + 1, 0, { role: 'user', content: filler });
  });
  return { system: systemParts.join('\n\n'), messages: out };
}

/** The `thinking` and `output_config` fields for this model family. */
function thinkingFields(traits: ClaudeTraits, req: ChatRequest, maxTokens: number): Json {
  const out: Json = {};
  const effortFor = (cap?: string): string | undefined => {
    if (req.effort === undefined || traits.effort === null) return undefined;
    const mapped = mapEffortDown(req.effort, traits.effort);
    if (mapped === undefined || cap === undefined) return mapped;
    return mapEffortDown(mapped, traits.effort.slice(0, traits.effort.indexOf(cap) + 1)) ?? mapped;
  };
  if (req.thinking === 'on') {
    if (traits.thinking === 'adaptive') {
      // The summary is asked for explicitly: by default newer models return the block with no text in it.
      out['thinking'] = { type: 'adaptive', display: 'summarized' };
      const effort = effortFor();
      if (effort !== undefined) out['output_config'] = { effort };
    } else {
      // The budget must stay below the reply cap; under the floor, thinking is simply not asked for.
      const budget = Math.min(THINKING_BUDGETS[req.effort ?? ''] ?? DEFAULT_BUDGET, maxTokens - 1);
      if (budget >= MIN_BUDGET) out['thinking'] = { type: 'enabled', budget_tokens: budget };
    }
    return out;
  }
  if (req.thinking === 'off') {
    // Switching thinking off is only accepted at effort "high" or below.
    const effort = effortFor('high');
    if (traits.off === 'disabled') out['thinking'] = { type: 'disabled' };
    else if (traits.off === 'between-tools') out['thinking'] = { type: 'between_tools' };
    else if (traits.thinking === 'adaptive' && traits.effort !== null) {
      // Thinking cannot be switched off on this family; the least effort is the nearest thing.
      out['output_config'] = { effort: traits.effort[0] ?? 'low' };
      return out;
    }
    if (effort !== undefined && traits.thinking === 'adaptive') out['output_config'] = { effort };
    return out;
  }
  const effort = effortFor();
  if (effort !== undefined && traits.thinking === 'adaptive') out['output_config'] = { effort };
  return out;
}

/** Exported for tests and for diagnostics that want to show the outgoing request. */
export function buildAnthropicMessagesBody(ctx: AdapterContext, req: ChatRequest): Json {
  const { system, messages } = toWire(req.messages, ctx.config.id, req.model);
  const traits = claudeTraits(req.model);
  const maxTokens = req.maxOutputTokens ?? DEFAULT_MAX_TOKENS;
  const body: Json = {
    model: req.model,
    max_tokens: maxTokens,
    stream: true,
    messages,
  };
  // Three cache breakpoints (of the four allowed): the system block, the last
  // tool and the last block of the newest message. Each marks the end of a
  // part that is repeated unchanged on the next request of the same task.
  if (system !== '') body['system'] = [{ type: 'text', text: system, cache_control: EPHEMERAL }];
  const thinking = thinkingFields(traits, req, maxTokens);
  const thinkingOn = isRecord(thinking['thinking']) && (thinking['thinking']['type'] === 'adaptive' || thinking['thinking']['type'] === 'enabled');
  // Never together with thinking, and not at all on the families that removed sampling settings.
  if (req.temperature !== undefined && traits.sampling && !thinkingOn) body['temperature'] = req.temperature;
  if (req.tools && req.tools.length > 0) {
    const tools = req.tools.map(
      (tool): Json => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      }),
    );
    const lastTool = tools[tools.length - 1];
    if (lastTool) lastTool['cache_control'] = EPHEMERAL;
    body['tools'] = tools;
    if (req.toolChoice !== undefined) {
      // A forced call is refused by the newest families and by any model that is thinking.
      const forced = req.toolChoice === 'required' && traits.forcedToolChoice && !thinkingOn;
      body['tool_choice'] = { type: req.toolChoice === 'required' ? (forced ? 'any' : 'auto') : req.toolChoice };
    }
  }
  Object.assign(body, thinking);
  const newestBlocks = messages[messages.length - 1]?.content ?? [];
  const lastBlock = newestBlocks[newestBlocks.length - 1];
  // Thinking blocks must go back exactly as they came, so they never carry the marker.
  if (lastBlock && lastBlock['type'] !== 'thinking' && lastBlock['type'] !== 'redacted_thinking') {
    newestBlocks[newestBlocks.length - 1] = { ...lastBlock, cache_control: EPHEMERAL };
  }
  return body;
}

type Block =
  | { kind: 'text' }
  | { kind: 'thinking'; thinking: string; signature: string }
  | { kind: 'redacted'; data: string }
  | { kind: 'tool'; toolIndex: number; id: string; name: string; argsText: string }
  | { kind: 'other' };

function mapStopReason(raw: string | undefined): FinishReason {
  switch (raw) {
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length';
    case 'tool_use':
      return 'tool-calls';
    case 'refusal':
      return 'content-filter';
    default:
      // end_turn, stop_sequence, pause_turn and any reason added later.
      return 'stop';
  }
}

async function* streamAnthropicMessages(
  ctx: AdapterContext,
  req: ChatRequest,
  signal: AbortSignal,
): AsyncGenerator<ModelStreamEvent, void, undefined> {
  const doFetch = ctx.fetch ?? globalThis.fetch;
  const blocks = new Map<number, Block>();
  let toolCount = 0;
  let stopReason: string | undefined;
  let stopped = false;
  let failed = false;
  const usage: { input?: number; cacheRead?: number; cacheCreation?: number; output?: number } = {};
  const runaway = createRunawayGuard(req.runawayChars);
  let ranAway = false;
  // The request can also be ended from here (a thinking runaway), not only by the caller.
  const { controller, dispose } = linkedAbort(signal);

  const readUsage = (raw: unknown): void => {
    if (!isRecord(raw)) return;
    // message_delta repeats cumulative counts, so later values replace earlier ones.
    usage.input = num(raw['input_tokens']) ?? usage.input;
    usage.cacheRead = num(raw['cache_read_input_tokens']) ?? usage.cacheRead;
    usage.cacheCreation = num(raw['cache_creation_input_tokens']) ?? usage.cacheCreation;
    usage.output = num(raw['output_tokens']) ?? usage.output;
  };

  const closeBlock = function* (index: number, cutByLimit = false): Generator<ModelStreamEvent> {
    const block = blocks.get(index);
    if (!block) return;
    blocks.delete(index);
    if (block.kind === 'thinking') {
      yield {
        type: 'reasoning-end',
        opaque: {
          provider: ctx.config.id,
          model: req.model,
          payload: { thinking: block.thinking, signature: block.signature },
        },
      };
    } else if (block.kind === 'redacted') {
      yield {
        type: 'reasoning-end',
        opaque: { provider: ctx.config.id, model: req.model, payload: { redactedData: block.data } },
      };
    } else if (block.kind === 'tool') {
      // A tool without parameters streams no input_json_delta at all. A block
      // still open when the output limit ended the reply is the call it cut.
      const cut = cutByLimit || (stopReason === 'max_tokens' && isUnterminatedJson(block.argsText));
      yield toolCallEnd({ index: block.toolIndex, id: block.id, name: block.name, argsText: block.argsText }, cut);
    }
  };

  const handleEvent = function* (event: Json): Generator<ModelStreamEvent> {
    switch (event['type']) {
      case 'message_start': {
        const message = event['message'];
        if (isRecord(message)) readUsage(message['usage']);
        break;
      }
      case 'content_block_start': {
        const index = num(event['index']);
        const block = event['content_block'];
        if (index === undefined || !isRecord(block)) break;
        switch (block['type']) {
          case 'text':
            blocks.set(index, { kind: 'text' });
            if (typeof block['text'] === 'string' && block['text'] !== '') {
              runaway.onOutput();
              yield { type: 'text-delta', text: block['text'] };
            }
            break;
          case 'thinking': {
            const thinking = typeof block['thinking'] === 'string' ? block['thinking'] : '';
            const signature = typeof block['signature'] === 'string' ? block['signature'] : '';
            blocks.set(index, { kind: 'thinking', thinking, signature });
            if (thinking !== '') {
              if (runaway.onReasoning(thinking)) ranAway = true;
              yield { type: 'reasoning-delta', text: thinking };
            }
            break;
          }
          case 'redacted_thinking':
            blocks.set(index, { kind: 'redacted', data: typeof block['data'] === 'string' ? block['data'] : '' });
            break;
          case 'tool_use': {
            const toolIndex = toolCount++;
            const id = typeof block['id'] === 'string' && block['id'] !== '' ? block['id'] : mintCallId(toolIndex);
            const name = typeof block['name'] === 'string' ? block['name'] : '';
            // Compatible servers sometimes put the complete input here instead of streaming it.
            const input = block['input'];
            const argsText = isRecord(input) && Object.keys(input).length > 0 ? JSON.stringify(input) : '';
            blocks.set(index, { kind: 'tool', toolIndex, id, name, argsText });
            runaway.onOutput();
            yield { type: 'tool-call-start', index: toolIndex, id, name };
            if (argsText !== '') yield { type: 'tool-call-delta', index: toolIndex, argsText };
            break;
          }
          default:
            // Server-side tool blocks and future block types carry nothing the contract can express.
            blocks.set(index, { kind: 'other' });
        }
        break;
      }
      case 'content_block_delta': {
        const index = num(event['index']);
        const delta = event['delta'];
        if (index === undefined || !isRecord(delta)) break;
        const block = blocks.get(index);
        if (!block) break;
        if (delta['type'] === 'text_delta' && typeof delta['text'] === 'string') {
          if (delta['text'] !== '') {
            runaway.onOutput();
            yield { type: 'text-delta', text: delta['text'] };
          }
        } else if (delta['type'] === 'thinking_delta' && typeof delta['thinking'] === 'string') {
          if (block.kind === 'thinking') block.thinking += delta['thinking'];
          // With thinking display omitted the API sends an empty delta; nothing to show.
          if (delta['thinking'] !== '') {
            if (runaway.onReasoning(delta['thinking'])) ranAway = true;
            yield { type: 'reasoning-delta', text: delta['thinking'] };
          }
        } else if (delta['type'] === 'signature_delta' && typeof delta['signature'] === 'string') {
          if (block.kind === 'thinking') block.signature += delta['signature'];
        } else if (delta['type'] === 'input_json_delta' && typeof delta['partial_json'] === 'string') {
          if (block.kind === 'tool') {
            // A streamed input replaces the placeholder `{}` from content_block_start.
            block.argsText += delta['partial_json'];
            if (delta['partial_json'] !== '') {
              yield { type: 'tool-call-delta', index: block.toolIndex, argsText: delta['partial_json'] };
            }
          }
        }
        break;
      }
      case 'content_block_stop': {
        const index = num(event['index']);
        if (index !== undefined) yield* closeBlock(index);
        break;
      }
      case 'message_delta': {
        const delta = event['delta'];
        if (isRecord(delta) && typeof delta['stop_reason'] === 'string') stopReason = delta['stop_reason'];
        readUsage(event['usage']);
        break;
      }
      case 'message_stop':
        stopped = true;
        break;
      case 'error':
        failed = true;
        yield { type: 'error', error: classifyStreamError(event) };
        break;
      default:
        // ping, and event types added later: the versioning policy says to ignore unknown ones.
        break;
    }
  };

  /** A whole message in one JSON body is replayed as the events a stream would have carried: one decoder for both. */
  const replayMessage = function* (message: Json): Generator<ModelStreamEvent> {
    yield* handleEvent({ type: 'message_start', message });
    const content = Array.isArray(message['content']) ? (message['content'] as unknown[]) : [];
    for (const [index, block] of content.entries()) {
      if (!isRecord(block)) continue;
      yield* handleEvent({ type: 'content_block_start', index, content_block: block });
      yield* handleEvent({ type: 'content_block_stop', index });
    }
    yield* handleEvent({ type: 'message_delta', delta: { stop_reason: message['stop_reason'] }, usage: message['usage'] });
    yield* handleEvent({ type: 'message_stop' });
  };

  try {
    const response = await doFetch(`${trimBase(ctx.config.baseUrl)}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...requestHeaders(ctx) },
      body: JSON.stringify(buildAnthropicMessagesBody(ctx, req)),
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      failed = true;
      yield { type: 'error', error: classifyHttpError(response.status, text, response.headers) };
    } else if ((response.headers.get('content-type') ?? '').includes('application/json')) {
      const payload = parseJson(await response.text());
      if (isRecord(payload) && payload['type'] === 'error') {
        failed = true;
        yield { type: 'error', error: classifyStreamError(payload) };
      } else if (isRecord(payload) && payload['type'] === 'message') {
        yield* replayMessage(payload);
      }
    } else if (!response.body) {
      failed = true;
      yield { type: 'error', error: { kind: 'network', message: 'The server sent an empty response.' } };
    } else {
      for await (const message of parseSse(response.body, controller.signal)) {
        if (controller.signal.aborted) break;
        const event = parseJson(message.data);
        if (!isRecord(event)) continue;
        yield* handleEvent(event);
        if (ranAway) {
          // Thinking that long with nothing said will not turn into an answer; stop paying for it.
          controller.abort();
          break;
        }
        if (failed || stopped) break;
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
  if (!failed && !stopped && stopReason === undefined) {
    // A clean close before any stop signal means the response was cut short.
    failed = true;
    yield { type: 'error', error: { kind: 'network', message: 'The stream ended before the response was complete.' } };
  }
  if (failed) {
    yield { type: 'finish', reason: 'error' };
    return;
  }
  for (const index of [...blocks.keys()].sort((a, b) => a - b)) yield* closeBlock(index, stopReason === 'max_tokens');
  if (usage.input !== undefined || usage.output !== undefined) {
    // input_tokens excludes cached tokens here; the contract's `input` is the whole prompt.
    const input = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheCreation ?? 0);
    yield {
      type: 'usage',
      input,
      output: usage.output ?? 0,
      ...(usage.cacheRead !== undefined ? { cachedInput: usage.cacheRead } : {}),
    };
  }
  yield { type: 'finish', reason: mapStopReason(stopReason) };
}

async function listAnthropicModels(ctx: AdapterContext, signal?: AbortSignal): Promise<ModelInfo[]> {
  const doFetch = ctx.fetch ?? globalThis.fetch;
  let response: Response;
  let text: string;
  try {
    // The default page holds 20 entries; 1000 is the documented maximum.
    response = await doFetch(`${trimBase(ctx.config.baseUrl)}/v1/models?limit=1000`, {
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
  const list: unknown = isRecord(payload) ? payload['data'] : undefined;
  if (!Array.isArray(list)) {
    throw new ProviderFailure({ kind: 'unknown', status: response.status, message: 'The model list response was not understood.' });
  }
  const models: ModelInfo[] = [];
  for (const entry of list as unknown[]) {
    if (!isRecord(entry) || typeof entry['id'] !== 'string' || entry['id'] === '') continue;
    const info: ModelInfo = { id: entry['id'] };
    const context = num(entry['max_input_tokens']) ?? num(entry['context_length']);
    if (context !== undefined && context > 0) info.contextLength = context;
    models.push(info);
  }
  return models;
}

export const anthropicMessagesAdapter: WireAdapter = {
  stream: streamAnthropicMessages,
  listModels: listAnthropicModels,
};
