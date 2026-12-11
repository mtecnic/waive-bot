import { isBedrockClaude } from '../modelFamilies';
import { isBrokerHandle } from '../../shared/broker';
import { textOf } from '../../shared/events';
import type { ChatMessage, FinishReason, ModelStreamEvent, OpaqueReasoning, ProviderError, ProviderErrorKind } from '../../shared/events';
import type { ModelInfo } from '../../shared/models';
import { createRunawayGuard, linkedAbort, mintCallId, runawayError, toolCallEnd } from '../assembly';
import { createEventStreamDecoder, EventStreamError } from '../aws/eventStream';
import type { EventStreamMessage } from '../aws/eventStream';
import { awsRegionOf, parseAwsKeyPair, signAwsRequest } from '../aws/sigv4';
import { classifyHttpError, classifyThrown, isContextOverflow, parseOverflowNumbers, ProviderFailure } from '../errors';
import { createThinkTagSplitter } from '../thinkTags';
import type { AdapterContext, ChatRequest, WireAdapter } from '../types';
import { buildAnthropicMessagesBody } from './anthropicMessages';
import { readChunks } from './byteReader';

/**
 * Amazon Bedrock's Converse API (ledger row P-309; ported from an earlier
 * project).
 *
 * Request: `POST <base>/model/<model id>/converse-stream` on the runtime
 * host of a region. Messages are `user` and `assistant` turns of content
 * blocks (`text`, `image`, `toolUse`, `toolResult`, `reasoningContent`), the
 * system prompt is its own list, tools are `toolSpec`s with
 * `inputSchema.json`, and the reply cap and sampling sit in
 * `inferenceConfig`.
 *
 * Answer: `application/vnd.amazon.eventstream` frames
 * (providers/aws/eventStream.ts), each a JSON event: `messageStart`,
 * `contentBlockStart` (tool calls only), `contentBlockDelta` (text, a
 * fragment of a tool call's input, reasoning), `contentBlockStop`,
 * `messageStop` with the stop reason, `metadata` with usage; or an exception
 * frame, which becomes a typed error. Text and reasoning blocks have no
 * start event, so a block is opened by its first delta. Nova models think
 * inline between `<thinking>` tags, which are routed to reasoning.
 *
 * Signing: when the key in hand is a broker handle, the handle is sent as
 * the authorization value and the main process signs (the agent host never
 * holds the secret access key). When it is a real key pair (unit tests, and
 * the app for as long as provider keys are still released to the host) the
 * request is signed here. A key that is not a pair is sent as a bearer token
 * (a Bedrock API key).
 *
 * NOT RUN AGAINST THE REAL SERVICE. Tested against four recorded answers of
 * the service (test/fixtures/native/bedrock) and hand-made frames.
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

const SERVICE = 'bedrock';
const DEFAULT_MAX_TOKENS = 4096;
/** Converse refuses an empty text block; this stands where a message had nothing to say. */
const TEXT_PLACEHOLDER = '(no content)';
const IMAGE_FORMATS: Readonly<Record<string, string>> = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp' };

const STOP_REASONS: Readonly<Record<string, FinishReason>> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  tool_use: 'tool-calls',
  max_tokens: 'length',
  model_context_window_exceeded: 'length',
  guardrail_intervened: 'content-filter',
  content_filtered: 'content-filter',
};

/** Exception frames inside a 200 answer, by the name in `:exception-type`. Anything else is the service's fault and worth a retry. */
const EXCEPTION_KINDS: Readonly<Record<string, ProviderErrorKind>> = {
  throttlingexception: 'rate_limit',
  serviceunavailableexception: 'overloaded',
  internalserverexception: 'overloaded',
  modelstreamerrorexception: 'overloaded',
  modeltimeoutexception: 'timeout',
  validationexception: 'bad_request',
  accessdeniedexception: 'auth',
  resourcenotfoundexception: 'model_not_found',
};

function turnOf(out: Json[], role: 'user' | 'assistant'): Json[] {
  const last = out[out.length - 1];
  if (last !== undefined && last['role'] === role && Array.isArray(last['content'])) return last['content'] as Json[];
  const content: Json[] = [];
  out.push({ role, content });
  return content;
}

function reasoningBlocks(reasoning: OpaqueReasoning | undefined, providerId: string, model: string): Json[] {
  // Signed reasoning is only valid for the provider and model that produced it.
  if (reasoning === undefined || reasoning.provider !== providerId || reasoning.model !== model || !isRecord(reasoning.payload)) return [];
  const blocks = reasoning.payload['blocks'];
  const out: Json[] = [];
  for (const block of Array.isArray(blocks) ? (blocks as unknown[]) : []) {
    if (!isRecord(block)) continue;
    if (typeof block['redacted'] === 'string' && block['redacted'] !== '') out.push({ reasoningContent: { redactedContent: block['redacted'] } });
    else if (typeof block['signature'] === 'string' && block['signature'] !== '') {
      out.push({ reasoningContent: { reasoningText: { text: typeof block['text'] === 'string' ? block['text'] : '', signature: block['signature'] } } });
    }
  }
  return out;
}

/**
 * The conversation as Converse turns. Consecutive user-side messages fold
 * into one turn with tool results first; a result whose call is not in the
 * visible history is written out as text; every text block is non-empty and
 * an assistant turn with nothing left is dropped. Converse refuses a request
 * that breaks any of these.
 */
export function toConverseMessages(messages: ChatMessage[], providerId: string, model: string, cachePoints: boolean): Json[] {
  const out: Json[] = [];
  const seenCalls = new Set<string>();
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'tool') {
      const id = message.toolCallId ?? '';
      const text = textOf(message);
      const blocks = turnOf(out, 'user');
      if (seenCalls.has(id)) {
        const result = { toolResult: { toolUseId: id, content: [{ text: text === '' ? TEXT_PLACEHOLDER : text }], status: 'success' } };
        const firstOther = blocks.findIndex((block) => !('toolResult' in block));
        blocks.splice(firstOther === -1 ? blocks.length : firstOther, 0, result);
      } else {
        blocks.push({ text: `[tool result for ${id}]\n${text === '' ? TEXT_PLACEHOLDER : text}` });
      }
      continue;
    }
    if (message.role === 'assistant') {
      const blocks: Json[] = reasoningBlocks(message.reasoning, providerId, model);
      const text = textOf(message);
      if (text !== '') blocks.push({ text });
      for (const call of message.toolCalls ?? []) {
        seenCalls.add(call.id);
        blocks.push({ toolUse: { toolUseId: call.id, name: call.name, input: isRecord(call.args) ? call.args : {} } });
      }
      if (blocks.length > 0) out.push({ role: 'assistant', content: blocks });
      continue;
    }
    const blocks = turnOf(out, 'user');
    const before = blocks.length;
    if (typeof message.content === 'string') {
      if (message.content !== '') blocks.push({ text: message.content });
    } else {
      for (const part of message.content) {
        if (part.type === 'text') {
          if (part.text !== '') blocks.push({ text: part.text });
        } else {
          const format = IMAGE_FORMATS[part.mediaType];
          // The bytes travel as base64 text inside the JSON body.
          blocks.push(format === undefined ? { text: `[image of type ${part.mediaType} left out: not a kind this service takes]` } : { image: { format, source: { bytes: part.data } } });
        }
      }
    }
    if (blocks.length === before) blocks.push({ text: TEXT_PLACEHOLDER });
  }
  const last = out[out.length - 1];
  if (cachePoints && last !== undefined && last['role'] === 'user' && Array.isArray(last['content'])) (last['content'] as Json[]).push({ cachePoint: { type: 'default' } });
  return out;
}

/** Exported for tests and for diagnostics that want to show the outgoing request. */
export function buildBedrockConverseBody(ctx: AdapterContext, req: ChatRequest): Json {
  const claude = isBedrockClaude(req.model);
  const maxTokens = req.maxOutputTokens ?? DEFAULT_MAX_TOKENS;
  const system = req.messages
    .filter((message) => message.role === 'system')
    .map((message) => textOf(message))
    .filter((text) => text !== '')
    .join('\n\n');
  const messages = toConverseMessages(req.messages, ctx.config.id, req.model, claude);
  const inference: Json = { maxTokens };
  const body: Json = { messages, inferenceConfig: inference };
  if (system !== '') {
    // Two cache points, after the system prompt and at the end of the newest user turn. Only Claude models honour them.
    body['system'] = claude ? [{ text: system }, { cachePoint: { type: 'default' } }] : [{ text: system }];
  }

  // Claude is Claude here too: the same thinking fields its own API takes, passed through as model-specific fields.
  let extra: Json | undefined;
  if (claude && (req.thinking !== undefined || req.effort !== undefined)) {
    const asAnthropic = buildAnthropicMessagesBody(ctx, { ...req, messages: [{ role: 'user', content: 'x' }], tools: [] });
    extra = {};
    for (const field of ['thinking', 'output_config']) if (asAnthropic[field] !== undefined) extra[field] = asAnthropic[field];
    if (Object.keys(extra).length === 0) extra = undefined;
  }
  const thinkingOn = isRecord(extra?.['thinking']) && (extra['thinking']['type'] === 'adaptive' || extra['thinking']['type'] === 'enabled');
  // Claude refuses a temperature together with thinking.
  if (req.temperature !== undefined && !thinkingOn) inference['temperature'] = req.temperature;
  if (req.topP !== undefined && !thinkingOn) inference['topP'] = req.topP;

  const usesTools = messages.some((message) => Array.isArray(message['content']) && (message['content'] as Json[]).some((block) => 'toolUse' in block || 'toolResult' in block));
  // There is no "none" here. With it, the tools are left out unless the history holds calls, which Converse then needs them declared for.
  if (req.tools !== undefined && req.tools.length > 0 && (req.toolChoice !== 'none' || usesTools)) {
    const config: Json = {
      tools: req.tools.map((tool) => ({
        toolSpec: { name: tool.name, description: tool.description === '' ? tool.name : tool.description, inputSchema: { json: tool.parameters } },
      })),
    };
    if (req.toolChoice === 'required') config['toolChoice'] = { any: {} };
    else if (req.toolChoice === 'auto') config['toolChoice'] = { auto: {} };
    body['toolConfig'] = config;
  }
  if (extra !== undefined) body['additionalModelRequestFields'] = extra;
  return body;
}

/** Where a model is called. The id is one path segment, so its colon travels as %3A. */
export function converseUrl(baseUrl: string, model: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/model/${encodeURIComponent(model)}/converse-stream`;
}

/** The listing host for a runtime address: `bedrock-runtime.` becomes `bedrock.`. Any other address (a proxy, a test server) is left alone. */
export function controlPlaneBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace('://bedrock-runtime.', '://bedrock.');
}

/**
 * The headers that sign the request in, by what kind of key is in hand.
 * Throws a ProviderFailure when there is no key at all.
 */
function authorize(ctx: AdapterContext, method: string, url: string, headers: Record<string, string>, body: string, now: Date): Record<string, string> {
  const key = ctx.apiKey;
  if (key === null || key === '') throw new ProviderFailure({ kind: 'auth', message: 'No Amazon access key is saved for this connection. Add it in Settings as ACCESS_KEY_ID:SECRET_ACCESS_KEY.' });
  if (isBrokerHandle(key)) {
    // The main process signs (or, for a plain key, puts it in): this process never holds the secret.
    return { authorization: ctx.config.auth === 'aws-sigv4' ? key : `Bearer ${key}` };
  }
  const pair = ctx.config.auth === 'aws-sigv4' ? parseAwsKeyPair(key) : null;
  if (pair === null) return { authorization: `Bearer ${key}` };
  return signAwsRequest({
    method,
    url,
    headers: headers['content-type'] !== undefined ? { 'content-type': headers['content-type'] } : {},
    body,
    region: awsRegionOf(ctx.config.baseUrl),
    service: SERVICE,
    accessKeyId: pair.accessKeyId,
    secretAccessKey: pair.secretAccessKey,
    ...(pair.sessionToken !== undefined ? { sessionToken: pair.sessionToken } : {}),
    now,
  });
}

function exceptionError(message: EventStreamMessage): ProviderError {
  const name = message.headers[':exception-type'] ?? '';
  const raw = new TextDecoder('utf-8').decode(message.payload);
  const body = parseJson(raw);
  const stated = isRecord(body) ? (body['message'] ?? body['Message']) : undefined;
  const detail = (typeof stated === 'string' && stated !== '' ? stated : raw !== '' ? raw : name).replace(/\s+/g, ' ').trim().slice(0, 500);
  if (isContextOverflow(detail)) return { kind: 'context_overflow', message: detail, ...parseOverflowNumbers(detail) };
  const kind = EXCEPTION_KINDS[name.toLowerCase()] ?? 'overloaded';
  return { kind, message: name === '' ? detail : `${name}: ${detail}` };
}

interface Block {
  kind: 'text' | 'reasoning' | 'tool';
  /** Tool calls: the position among this answer's calls. */
  toolIndex: number;
  id: string;
  name: string;
  argsText: string;
  started: boolean;
  reasoning: string;
  signature: string;
  redacted: string;
}

async function* streamBedrockConverse(ctx: AdapterContext, req: ChatRequest, signal: AbortSignal): AsyncGenerator<ModelStreamEvent, void, undefined> {
  const doFetch = ctx.fetch ?? globalThis.fetch;
  // Everything the assembler remembers lives in this call, so a retry starts clean.
  const blocks = new Map<number, Block>();
  let lastIndex = 0;
  let toolCount = 0;
  let reasoningOpen = false;
  let stopReason: string | undefined;
  let stopped = false;
  let failed = false;
  let usage: ModelStreamEvent | undefined;
  /** Signed reasoning of this answer, for replay with the next request. */
  const signed: Json[] = [];
  const splitter = createThinkTagSplitter({ open: '<thinking>', close: '</thinking>' });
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
  const emitPieces = function* (pieces: ReturnType<typeof splitter.push>): Generator<ModelStreamEvent> {
    for (const piece of pieces) {
      if (piece.kind === 'text') yield* emitText(piece.text);
      else if (piece.kind === 'reasoning') yield* emitReasoning(piece.text);
      // A closing tag with no opener does not happen with this tag pair's models; were it to, the text stays text.
    }
  };

  const blockAt = (payload: Json, kind: Block['kind']): Block => {
    const index = typeof payload['contentBlockIndex'] === 'number' ? payload['contentBlockIndex'] : lastIndex;
    lastIndex = index;
    let block = blocks.get(index);
    if (block === undefined) {
      block = { kind, toolIndex: -1, id: '', name: '', argsText: '', started: false, reasoning: '', signature: '', redacted: '' };
      blocks.set(index, block);
    }
    return block;
  };

  const startTool = function* (block: Block): Generator<ModelStreamEvent> {
    if (block.started) return;
    block.started = true;
    if (block.id === '') block.id = mintCallId(block.toolIndex);
    runaway.onOutput();
    yield* closeReasoning();
    yield { type: 'tool-call-start', index: block.toolIndex, id: block.id, name: block.name };
    if (block.argsText !== '') yield { type: 'tool-call-delta', index: block.toolIndex, argsText: block.argsText };
  };

  const closeBlock = function* (index: number, cutByLimit: boolean): Generator<ModelStreamEvent> {
    const block = blocks.get(index);
    if (block === undefined) return;
    blocks.delete(index);
    if (block.kind === 'tool') {
      yield* startTool(block);
      yield toolCallEnd({ index: block.toolIndex, id: block.id, name: block.name, argsText: block.argsText }, cutByLimit);
    } else if (block.kind === 'reasoning') {
      if (block.redacted !== '') signed.push({ redacted: block.redacted });
      else if (block.signature !== '') signed.push({ text: block.reasoning, signature: block.signature });
      else return;
      // The signature arrives at the end of the block. Every signed block so far rides along, so the last such event carries them all.
      reasoningOpen = false;
      yield { type: 'reasoning-end', opaque: { provider: ctx.config.id, model: req.model, payload: { blocks: [...signed] } } };
    }
  };

  const handleEvent = function* (kind: string, payload: Json): Generator<ModelStreamEvent> {
    if (kind === 'contentBlockStart') {
      const start = payload['start'];
      const use = isRecord(start) ? start['toolUse'] : undefined;
      if (!isRecord(use)) return;
      const block = blockAt(payload, 'tool');
      block.kind = 'tool';
      block.toolIndex = toolCount;
      toolCount += 1;
      block.id = typeof use['toolUseId'] === 'string' ? use['toolUseId'] : '';
      block.name = typeof use['name'] === 'string' ? use['name'] : '';
      // Text held back as a possible tag is settled before the call begins.
      yield* emitPieces(splitter.flush());
      if (block.name !== '') yield* startTool(block);
      return;
    }
    if (kind === 'contentBlockDelta') {
      const delta = payload['delta'];
      if (!isRecord(delta)) return;
      const text = delta['text'];
      if (typeof text === 'string' && text !== '') {
        blockAt(payload, 'text');
        yield* emitPieces(splitter.push(text));
      }
      const use = delta['toolUse'];
      if (isRecord(use)) {
        const block = blockAt(payload, 'tool');
        const fragment = use['input'];
        if (block.kind === 'tool' && typeof fragment === 'string' && fragment !== '') {
          block.argsText += fragment;
          if (block.started) yield { type: 'tool-call-delta', index: block.toolIndex, argsText: fragment };
        }
      }
      const reasoning = delta['reasoningContent'];
      if (isRecord(reasoning)) {
        const block = blockAt(payload, 'reasoning');
        if (typeof reasoning['text'] === 'string' && reasoning['text'] !== '') {
          block.reasoning += reasoning['text'];
          yield* emitReasoning(reasoning['text']);
        }
        if (typeof reasoning['signature'] === 'string') block.signature += reasoning['signature'];
        if (typeof reasoning['redactedContent'] === 'string') block.redacted += reasoning['redactedContent'];
      }
      return;
    }
    if (kind === 'contentBlockStop') {
      const index = typeof payload['contentBlockIndex'] === 'number' ? payload['contentBlockIndex'] : lastIndex;
      yield* closeBlock(index, false);
      return;
    }
    if (kind === 'messageStop') {
      stopReason = typeof payload['stopReason'] === 'string' ? payload['stopReason'] : undefined;
      stopped = true;
      return;
    }
    if (kind === 'metadata') {
      const raw = payload['usage'];
      if (!isRecord(raw)) return;
      const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
      const cacheRead = num(raw['cacheReadInputTokens']);
      // inputTokens leaves cached tokens out here; the contract's `input` is the whole prompt.
      usage = {
        type: 'usage',
        input: num(raw['inputTokens']) + cacheRead + num(raw['cacheWriteInputTokens']),
        output: num(raw['outputTokens']),
        ...(raw['cacheReadInputTokens'] !== undefined ? { cachedInput: cacheRead } : {}),
      };
    }
  };

  try {
    const url = converseUrl(ctx.config.baseUrl, req.model);
    const body = JSON.stringify(buildBedrockConverseBody(ctx, req));
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/vnd.amazon.eventstream' };
    Object.assign(headers, authorize(ctx, 'POST', url, headers, body, new Date()));
    const response = await doFetch(url, { method: 'POST', headers, body, signal: controller.signal });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      failed = true;
      yield { type: 'error', error: classifyHttpError(response.status, text, response.headers) };
    } else if (!response.body) {
      failed = true;
      yield { type: 'error', error: { kind: 'network', message: 'The server sent an empty response.' } };
    } else {
      const decoder = createEventStreamDecoder();
      reading: for await (const bytes of readChunks(response.body, controller.signal)) {
        if (controller.signal.aborted) break;
        let messages: EventStreamMessage[];
        try {
          messages = decoder.push(bytes);
        } catch (err) {
          // A frame that fails its checksum is a corrupt stream: the answer ends here, as an error.
          failed = true;
          yield { type: 'error', error: { kind: 'network', message: err instanceof EventStreamError ? err.message : 'The answer could not be read.' } };
          break;
        }
        for (const message of messages) {
          const messageType = message.headers[':message-type'] ?? '';
          if (messageType === 'exception' || message.headers[':exception-type'] !== undefined) {
            failed = true;
            yield { type: 'error', error: exceptionError(message) };
            break reading;
          }
          if (messageType === 'error') {
            failed = true;
            const detail = new TextDecoder('utf-8').decode(message.payload).replace(/\s+/g, ' ').trim().slice(0, 500);
            yield { type: 'error', error: { kind: 'overloaded', message: detail === '' ? 'The service reported an error.' : detail } };
            break reading;
          }
          const payload = parseJson(new TextDecoder('utf-8').decode(message.payload));
          if (!isRecord(payload)) continue;
          yield* handleEvent(message.headers[':event-type'] ?? '', payload);
          if (ranAway) {
            controller.abort();
            break reading;
          }
        }
      }
      if (!failed && !ranAway && !controller.signal.aborted && decoder.pending()) {
        failed = true;
        yield { type: 'error', error: { kind: 'network', message: 'The stream ended in the middle of a piece of the answer.' } };
      }
    }
  } catch (err) {
    if (!signal.aborted && !ranAway) {
      failed = true;
      yield { type: 'error', error: err instanceof ProviderFailure ? err.detail : classifyThrown(err) };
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
  if (!stopped) {
    // No messageStop: the connection dropped mid-answer. Reporting that as a normal stop would store a cut-off answer as complete.
    yield* closeReasoning();
    yield { type: 'error', error: { kind: 'network', message: 'The stream ended before the response was complete.' } };
    yield { type: 'finish', reason: 'error' };
    return;
  }
  yield* emitPieces(splitter.flush());
  // A block still open when the output limit ended the reply is the call it cut.
  const cut = stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded';
  for (const index of [...blocks.keys()].sort((a, b) => a - b)) yield* closeBlock(index, cut);
  yield* closeReasoning();
  if (usage !== undefined) yield usage;
  const mapped = STOP_REASONS[stopReason ?? ''];
  yield { type: 'finish', reason: mapped ?? (toolCount > 0 ? 'tool-calls' : 'stop') };
}

/**
 * The models of the account's region, from the control-plane host. The
 * listing states no context windows. Cross-region inference profiles (ids
 * that begin with a region group such as "us.") are not in this list; the
 * owner types those ids in.
 */
async function listBedrockModels(ctx: AdapterContext, signal?: AbortSignal): Promise<ModelInfo[]> {
  const doFetch = ctx.fetch ?? globalThis.fetch;
  const url = `${controlPlaneBase(ctx.config.baseUrl)}/foundation-models?byOutputModality=TEXT`;
  const headers: Record<string, string> = { accept: 'application/json' };
  Object.assign(headers, authorize(ctx, 'GET', url, headers, '', new Date()));
  let response: Response;
  let text: string;
  try {
    response = await doFetch(url, { method: 'GET', headers, ...(signal ? { signal } : {}) });
    text = await response.text();
  } catch (err) {
    throw new ProviderFailure(classifyThrown(err));
  }
  if (!response.ok) throw new ProviderFailure(classifyHttpError(response.status, text, response.headers));
  const payload = parseJson(text);
  const list = isRecord(payload) ? payload['modelSummaries'] : undefined;
  if (!Array.isArray(list)) throw new ProviderFailure({ kind: 'unknown', status: response.status, message: 'The model list response was not understood.' });
  const models: ModelInfo[] = [];
  for (const entry of list as unknown[]) {
    if (!isRecord(entry) || typeof entry['modelId'] !== 'string' || entry['modelId'] === '') continue;
    const modalities = entry['outputModalities'];
    if (Array.isArray(modalities) && !modalities.includes('TEXT')) continue;
    // Only models that can stream: this adapter speaks converse-stream.
    if (entry['responseStreamingSupported'] === false) continue;
    models.push({ id: entry['modelId'] });
  }
  return models;
}

export const bedrockConverseAdapter: WireAdapter = {
  stream: streamBedrockConverse,
  listModels: listBedrockModels,
};
