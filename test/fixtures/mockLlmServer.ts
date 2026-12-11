import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

/**
 * In-process stand-in for an OpenAI-compatible server and the Anthropic
 * Messages API. Uses only node:http so it can be imported from vitest and
 * from a Playwright test alike.
 */

export interface RecordedRequest {
  method: string;
  /** Path including the query string. */
  path: string;
  headers: Record<string, string>;
  /** Parsed JSON body, the raw text when it is not JSON, or undefined when empty. */
  body: unknown;
  /** True once the connection closed before the response was completed. */
  clientDisconnected: boolean;
  /** True once the response was fully written. */
  completed: boolean;
  /** When the request arrived and when its connection closed (ms since the epoch), to tell how many were open at once. */
  startedAt: number;
  endedAt?: number;
}

/** The most requests matching `pick` that were open at the same moment. */
export function maxInFlight(requests: readonly RecordedRequest[], pick: (request: RecordedRequest) => boolean = () => true): number {
  const edges: [number, number][] = [];
  for (const request of requests.filter(pick)) {
    edges.push([request.startedAt, 1]);
    edges.push([request.endedAt ?? Number.MAX_SAFE_INTEGER, -1]);
  }
  // At the same instant an end counts before a start: back to back is not at once.
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let open = 0;
  let most = 0;
  for (const [, change] of edges) {
    open += change;
    most = Math.max(most, open);
  }
  return most;
}

export type MockScenarioName =
  | 'text'
  | 'slow'
  | 'tool-call'
  | 'parallel-tool-calls'
  | 'reasoning'
  | 'usage'
  | 'http-error'
  | 'mid-stream-error'
  | 'reset'
  | 'stall';

export interface MockScenarioOptions {
  name: MockScenarioName;
  /** Delay before each streamed frame. Defaults to 100 for 'slow', otherwise the server's chunkDelayMs. */
  delayMs?: number;
  /** Replaces the default "You said: ..." reply text. */
  text?: string;
  /** 'http-error' only. Default 500. */
  status?: number;
  /** 'http-error' only. Objects are sent as JSON. */
  body?: unknown;
  /** 'http-error' only. */
  headers?: Record<string, string>;
  /** 'reasoning' only: OpenAI delta field that carries the reasoning text. */
  reasoningField?: 'reasoning_content' | 'reasoning';
}

export type MockHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  recorded: RecordedRequest,
) => void | Promise<void>;

export type MockScenario = MockScenarioName | MockScenarioOptions | MockHandler;

export interface MockModel {
  id: string;
  /** Sent as `context_length` when set. */
  contextLength?: number;
}

/** One tool call of a scripted reply. */
export interface MockToolCallStep {
  /** Omitted: a generated id. `null`: the server sends no id at all, as some local servers do. */
  id?: string | null;
  name: string;
  /** An object is sent as JSON; a string is sent as it is, so malformed JSON can be scripted. */
  args: unknown | string;
  /** Cut the argument text after this many characters, as an output limit would. */
  cutArgsAt?: number;
}

/**
 * One scripted answer. Each chat request consumes the first step not yet
 * used up whose `when` accepts the request body; once the script is spent the
 * server falls back to its scenario (by default the plain "You said: …" reply).
 */
export interface MockStep {
  /** Skip this step for requests it returns false for. */
  when?(body: unknown): boolean;
  text?: string;
  reasoning?: string;
  /** OpenAI path only: the delta field that carries the reasoning. Default `reasoning_content`. */
  reasoningField?: 'reasoning_content' | 'reasoning';
  toolCalls?: MockToolCallStep[];
  /** Appended to the text: a tool call written as text rather than as a native call. */
  textFormCalls?: string;
  /** Default: `tool_calls` with tool calls, else `stop`. `null` ends the stream with no finish reason at all. */
  finish?: 'stop' | 'length' | 'tool_calls' | null;
  /** Sent whether or not the request asked for usage. */
  usage?: { input: number; cachedInput?: number; output: number; reasoning?: number };
  /** Delay before each frame. */
  delayMs?: number;
  /** 'before-headers': accept the request and never answer. 'mid-stream': send the content, then go silent. */
  hang?: 'before-headers' | 'mid-stream';
  /** Answer with this HTTP status and `errorBody` instead of a stream. */
  status?: number;
  headers?: Record<string, string>;
  errorBody?: unknown;
  /** Reset the connection after this many frames. */
  disconnectAfterFrames?: number;
  /** Answer the streaming request with one plain JSON body. */
  plainJson?: boolean;
  /** After the content, send this as an error inside the stream instead of finishing. */
  inStreamError?: unknown;
  /** How many requests this step answers. Default 1. */
  repeat?: number;
}

export interface MockStepLogEntry {
  /** Index of the step in the script, or -1 when the request fell through to the scenario. */
  step: number;
  route: 'chat' | 'messages';
  request: RecordedRequest;
}

export interface MockLlmServerOptions {
  scenario?: MockScenario;
  /** Scripted answers for chat requests, consumed in order. See MockStep. */
  script?: MockStep[];
  models?: MockModel[];
  /** Answer the model listing with this status and an error body, as a service that refuses the key does. */
  modelsStatus?: number;
  /** Delay before each streamed frame for scenarios that do not set their own. Default 0. */
  chunkDelayMs?: number;
  /**
   * Report a prompt size that follows the request (about one token per four
   * characters of its messages and tools) instead of the fixed MOCK_USAGE, as
   * a real server's count grows with the conversation. Steps that set their
   * own `usage` keep it.
   */
  countsPrompt?: boolean;
  /**
   * When true, a chat request that offers a tool named `echo` is answered by
   * calling it, as a model that can use tools would. Off by default so a
   * plain reply stays the answer to everything.
   */
  callsEchoTool?: boolean;
  /**
   * Behave like a hosted reasoning model: a `temperature` other than the
   * default (1) is refused with HTTP 400, as such models do.
   */
  strictSampling?: boolean;
  /**
   * Tokens the model "thinks" before it writes, none of them streamed. A
   * request whose output cap is not above this ends with finish reason
   * `length` and no text, as a reasoning model does under a small cap.
   */
  hiddenReasoningTokens?: number;
}

function offersEchoTool(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const tools = (body as { tools?: unknown }).tools;
  return (
    Array.isArray(tools) &&
    tools.some((t) => (t as { function?: { name?: unknown } } | null)?.function?.name === 'echo')
  );
}

export interface MockLlmServer {
  /** Origin without a trailing slash, e.g. http://127.0.0.1:41234 */
  url: string;
  port: number;
  requests: RecordedRequest[];
  close(): Promise<void>;
  setScenario(scenario: MockScenario): void;
  /** Replaces the script and forgets what was consumed. */
  setScript(steps: MockStep[]): void;
  /** Steps that still have answers to give. */
  remainingSteps(): number;
  /** Which step answered each chat request so far, in order. */
  stepLog(): MockStepLogEntry[];
}

export interface SseFrame {
  event?: string;
  /** Strings are written as-is; anything else is JSON-encoded. */
  data: unknown;
}

export const MOCK_MODELS: MockModel[] = [{ id: 'mock-model', contextLength: 131072 }, { id: 'mock-small' }];
export const MOCK_REASONING = ['Let me ', 'think.'];
export const MOCK_SIGNATURE = 'sig_mock_123';
export const MOCK_USAGE = { input: 11, cachedInput: 3, output: 7 };
export const MOCK_TOOL_CALLS = [
  { id: 'call_weather_1', name: 'get_weather', args: { city: 'Paris', unit: 'celsius' } },
  { id: 'call_time_2', name: 'get_time', args: { zone: 'Europe/Paris' } },
] as const;

export function encodeSseFrame(frame: SseFrame): string {
  const data = typeof frame.data === 'string' ? frame.data : JSON.stringify(frame.data);
  return `${frame.event ? `event: ${frame.event}\n` : ''}data: ${data}\n\n`;
}

export function writeSseHead(res: ServerResponse): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  // Sends the headers now so a client sees the response before the first frame.
  res.flushHeaders();
}

/** Resolves early when the response closes so a disconnected client does not hold timers open. */
function sleep(ms: number, res: ServerResponse): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      res.off('close', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    res.once('close', done);
  });
}

/** Writes frames one by one; returns false when the client went away first. For custom handlers too. */
export async function writeSseFrames(res: ServerResponse, frames: SseFrame[], delayMs = 0): Promise<boolean> {
  for (const frame of frames) {
    await sleep(delayMs, res);
    if (res.destroyed || res.writableEnded) return false;
    res.write(encodeSseFrame(frame));
  }
  return true;
}

/** Sends a complete SSE response. For custom handlers. */
export async function sendSse(res: ServerResponse, frames: SseFrame[], delayMs = 0): Promise<void> {
  writeSseHead(res);
  if (await writeSseFrames(res, frames, delayMs)) res.end();
}

/** 'none': the stream simply ends, with no finish reason and no terminator. */
type Ending = 'normal' | 'length' | 'error' | 'reset' | 'stall' | 'none';

interface Script {
  reasoning: string[];
  text: string[];
  /** A null id is left out of the OpenAI stream entirely. */
  tools: { id: string | null; name: string; argChunks: string[] }[];
  /** Forces the OpenAI usage chunk even when the request did not ask for it. */
  forceUsage: boolean;
  ending: Ending;
  /** Scripted steps only: overrides the finish reason of a normal ending. */
  finish?: 'stop' | 'length' | 'tool_calls';
  usage?: { input: number; cachedInput?: number; output: number; reasoning?: number };
  /** Scripted steps only: the error sent with ending 'error'. */
  errorBody?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as unknown[])
    .map((part) => (isRecord(part) && typeof part['text'] === 'string' ? part['text'] : ''))
    .join('');
}

function lastUserText(body: unknown): string {
  if (!isRecord(body) || !Array.isArray(body['messages'])) return '';
  const messages = body['messages'] as unknown[];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (isRecord(message) && message['role'] === 'user') {
      const text = contentText(message['content']);
      if (text !== '') return text;
    }
  }
  return '';
}

/** Word-sized pieces, so even a short reply arrives as several deltas. */
function chunkText(text: string): string[] {
  return text.match(/\S+\s*|\s+/g) ?? [];
}

function splitEvery(text: string, size: number): string[] {
  const parts: string[] = [];
  for (let i = 0; i < text.length; i += size) parts.push(text.slice(i, i + size));
  return parts;
}

function buildScript(options: MockScenarioOptions, body: unknown): Script {
  const reply = chunkText(options.text ?? `You said: ${lastUserText(body)}`);
  const script: Script = { reasoning: [], text: reply, tools: [], forceUsage: false, ending: 'normal' };
  const toolScript = (i: number): Script['tools'][number] => {
    const call = MOCK_TOOL_CALLS[i === 0 ? 0 : 1];
    return { id: call.id, name: call.name, argChunks: splitEvery(JSON.stringify(call.args), 7) };
  };
  switch (options.name) {
    case 'tool-call':
      script.text = [];
      script.tools = [toolScript(0)];
      break;
    case 'parallel-tool-calls':
      script.text = [];
      script.tools = [toolScript(0), toolScript(1)];
      break;
    case 'reasoning':
      script.reasoning = [...MOCK_REASONING];
      break;
    case 'usage':
      script.forceUsage = true;
      break;
    case 'mid-stream-error':
      script.ending = 'error';
      break;
    case 'reset':
      script.ending = 'reset';
      break;
    case 'stall':
      script.ending = 'stall';
      break;
    default:
      break;
  }
  return script;
}

function openAiFrames(script: Script, body: unknown, options: MockScenarioOptions): SseFrame[] {
  const model = isRecord(body) && typeof body['model'] === 'string' ? body['model'] : 'mock-model';
  const chunk = (delta: Record<string, unknown>, finishReason: string | null = null): SseFrame => ({
    data: {
      id: 'chatcmpl-mock',
      object: 'chat.completion.chunk',
      created: 0,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    },
  });
  const frames: SseFrame[] = [chunk({ role: 'assistant', content: '' })];
  const reasoningField = options.reasoningField ?? 'reasoning_content';
  for (const piece of script.reasoning) frames.push(chunk({ [reasoningField]: piece }));
  for (const piece of script.text) frames.push(chunk({ content: piece }));
  // Headers first, then argument fragments interleaved across calls, as real servers do.
  script.tools.forEach((tool, index) => {
    const header: Record<string, unknown> = { index, type: 'function', function: { name: tool.name, arguments: '' } };
    if (tool.id !== null) header['id'] = tool.id;
    frames.push(chunk({ tool_calls: [header] }));
  });
  const longest = Math.max(0, ...script.tools.map((tool) => tool.argChunks.length));
  for (let i = 0; i < longest; i++) {
    script.tools.forEach((tool, index) => {
      const fragment = tool.argChunks[i];
      if (fragment !== undefined) frames.push(chunk({ tool_calls: [{ index, function: { arguments: fragment } }] }));
    });
  }
  if (script.ending === 'error') {
    frames.push({
      data: script.errorBody ?? { error: { message: 'mock mid-stream failure', type: 'server_error', code: 'server_error' } },
    });
    return frames;
  }
  if (script.ending !== 'normal' && script.ending !== 'length') return frames;
  frames.push(
    chunk({}, script.finish ?? (script.ending === 'length' ? 'length' : script.tools.length > 0 ? 'tool_calls' : 'stop')),
  );
  const streamOptions = isRecord(body) ? body['stream_options'] : undefined;
  if (script.usage !== undefined || script.forceUsage || (isRecord(streamOptions) && streamOptions['include_usage'] === true)) {
    const usage = script.usage ?? MOCK_USAGE;
    frames.push({
      data: {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        created: 0,
        model,
        choices: [],
        usage: {
          prompt_tokens: usage.input,
          completion_tokens: usage.output,
          total_tokens: usage.input + usage.output,
          ...(usage.cachedInput !== undefined ? { prompt_tokens_details: { cached_tokens: usage.cachedInput } } : {}),
          ...(script.usage?.reasoning !== undefined
            ? { completion_tokens_details: { reasoning_tokens: script.usage.reasoning } }
            : {}),
        },
      },
    });
  }
  frames.push({ data: '[DONE]' });
  return frames;
}

function anthropicFrames(script: Script, body: unknown): SseFrame[] {
  const model = isRecord(body) && typeof body['model'] === 'string' ? body['model'] : 'mock-model';
  const frame = (type: string, rest: Record<string, unknown>): SseFrame => ({ event: type, data: { type, ...rest } });
  const usage = script.usage ?? MOCK_USAGE;
  const cached = usage.cachedInput ?? 0;
  const frames: SseFrame[] = [
    frame('message_start', {
      message: {
        id: 'msg_mock',
        type: 'message',
        role: 'assistant',
        content: [],
        model,
        stop_reason: null,
        stop_sequence: null,
        usage: {
          // Anthropic reports uncached input separately from cache reads.
          input_tokens: usage.input - cached,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: cached,
          output_tokens: 1,
        },
      },
    }),
  ];
  let index = 0;
  if (script.reasoning.length > 0) {
    frames.push(frame('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } }));
    for (const piece of script.reasoning) {
      frames.push(frame('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: piece } }));
    }
    frames.push(frame('content_block_delta', { index, delta: { type: 'signature_delta', signature: MOCK_SIGNATURE } }));
    frames.push(frame('content_block_stop', { index }));
    index++;
  }
  if (script.text.length > 0) {
    frames.push(frame('content_block_start', { index, content_block: { type: 'text', text: '' } }));
    frames.push(frame('ping', {}));
    for (const piece of script.text) {
      frames.push(frame('content_block_delta', { index, delta: { type: 'text_delta', text: piece } }));
    }
    if (script.ending === 'normal') {
      frames.push(frame('content_block_stop', { index }));
      index++;
    }
  }
  for (const tool of script.tools) {
    frames.push(
      frame('content_block_start', {
        index,
        // This API always sends an id.
        content_block: { type: 'tool_use', id: tool.id ?? `toolu_mock_${index}`, name: tool.name, input: {} },
      }),
    );
    frames.push(frame('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: '' } }));
    for (const fragment of tool.argChunks) {
      frames.push(frame('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: fragment } }));
    }
    frames.push(frame('content_block_stop', { index }));
    index++;
  }
  if (script.ending === 'error') {
    const custom = isRecord(script.errorBody) && isRecord(script.errorBody['error']) ? script.errorBody['error'] : undefined;
    frames.push(frame('error', { error: custom ?? { type: 'overloaded_error', message: 'mock mid-stream failure' } }));
    return frames;
  }
  if (script.ending !== 'normal' && script.ending !== 'length') return frames;
  const finish = script.finish ?? (script.ending === 'length' ? 'length' : script.tools.length > 0 ? 'tool_calls' : 'stop');
  frames.push(
    frame('message_delta', {
      delta: {
        stop_reason: finish === 'length' ? 'max_tokens' : finish === 'tool_calls' ? 'tool_use' : 'end_turn',
        stop_sequence: null,
      },
      usage: { output_tokens: usage.output },
    }),
  );
  frames.push(frame('message_stop', {}));
  return frames;
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json',
    ...headers,
  });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function flattenHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) out[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

const DEFAULT_ERROR_BODY = { error: { message: 'mock failure', type: 'server_error' } };

/** The argument text of a scripted call, cut where the step says. */
function argsTextOf(call: MockToolCallStep): string {
  const text = typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {});
  return call.cutArgsAt === undefined ? text : text.slice(0, call.cutArgsAt);
}

/** A prompt size that grows with the request, for `countsPrompt`. */
function countedUsage(body: unknown): { input: number; output: number } {
  const b = isRecord(body) ? body : {};
  const chars = JSON.stringify(b['messages'] ?? '').length + JSON.stringify(b['tools'] ?? '').length + JSON.stringify(b['system'] ?? '').length;
  return { input: Math.ceil(chars / 4), output: 7 };
}

function stepText(step: MockStep): string {
  return `${step.text ?? ''}${step.textFormCalls ?? ''}`;
}

function scriptFromStep(step: MockStep): Script {
  const tools = (step.toolCalls ?? []).map((call, n) => ({
    id: call.id === undefined ? `call_mock_${n + 1}` : call.id,
    name: call.name,
    argChunks: splitEvery(argsTextOf(call), 7),
  }));
  const script: Script = {
    reasoning: step.reasoning === undefined ? [] : chunkText(step.reasoning),
    text: chunkText(stepText(step)),
    tools,
    forceUsage: false,
    ending: 'normal',
  };
  if (step.usage !== undefined) script.usage = step.usage;
  if (step.finish === null) script.ending = 'none';
  else if (step.finish !== undefined) script.finish = step.finish;
  if (step.hang === 'mid-stream') script.ending = 'stall';
  if (step.inStreamError !== undefined) {
    script.ending = 'error';
    script.errorBody = step.inStreamError;
  }
  return script;
}

/** The whole reply as one JSON body, for a server that ignores `stream: true`. */
function plainJsonBody(step: MockStep, route: 'chat' | 'messages', body: unknown): unknown {
  const model = isRecord(body) && typeof body['model'] === 'string' ? body['model'] : 'mock-model';
  const calls = step.toolCalls ?? [];
  const finish = step.finish ?? (calls.length > 0 ? 'tool_calls' : 'stop');
  const usage = step.usage ?? MOCK_USAGE;
  if (route === 'messages') {
    const content: unknown[] = [];
    if (stepText(step) !== '') content.push({ type: 'text', text: stepText(step) });
    calls.forEach((call, n) => {
      let input: unknown = {};
      try {
        input = JSON.parse(argsTextOf(call)) as unknown;
      } catch {
        /* this API carries parsed input; unparseable text has no plain-JSON form */
      }
      content.push({ type: 'tool_use', id: call.id ?? `toolu_mock_${n + 1}`, name: call.name, input });
    });
    return {
      id: 'msg_mock',
      type: 'message',
      role: 'assistant',
      model,
      content,
      stop_reason: finish === 'length' ? 'max_tokens' : finish === 'tool_calls' ? 'tool_use' : 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: usage.input, output_tokens: usage.output },
    };
  }
  const message: Record<string, unknown> = { role: 'assistant', content: stepText(step) === '' ? null : stepText(step) };
  if (step.reasoning !== undefined) message[step.reasoningField ?? 'reasoning_content'] = step.reasoning;
  if (calls.length > 0) {
    message['tool_calls'] = calls.map((call, n) => ({
      ...(call.id === null ? {} : { id: call.id ?? `call_mock_${n + 1}` }),
      type: 'function',
      function: { name: call.name, arguments: argsTextOf(call) },
    }));
  }
  return {
    id: 'chatcmpl-mock',
    object: 'chat.completion',
    created: 0,
    model,
    choices: [{ index: 0, message, finish_reason: finish }],
    usage: {
      prompt_tokens: usage.input,
      completion_tokens: usage.output,
      total_tokens: usage.input + usage.output,
    },
  };
}

export async function startMockLlmServer(opts: MockLlmServerOptions = {}): Promise<MockLlmServer> {
  let scenario: MockScenario = opts.scenario ?? 'text';
  const models = opts.models ?? MOCK_MODELS;
  const requests: RecordedRequest[] = [];
  const sockets = new Set<Socket>();
  let script: { step: MockStep; left: number }[] = [];
  let stepLog: MockStepLogEntry[] = [];
  const loadScript = (steps: MockStep[]): void => {
    script = steps.map((step) => ({ step, left: Math.max(1, step.repeat ?? 1) }));
    stepLog = [];
  };
  loadScript(opts.script ?? []);

  /** The first step with answers left whose `when` accepts this request; -1 when none does. */
  const takeStep = (body: unknown): number => {
    const at = script.findIndex((entry) => entry.left > 0 && (entry.step.when === undefined || entry.step.when(body)));
    const entry = script[at];
    if (entry !== undefined) entry.left -= 1;
    return at;
  };

  const runStep = async (step: MockStep, route: 'chat' | 'messages', res: ServerResponse, recorded: RecordedRequest): Promise<void> => {
    if (step.hang === 'before-headers') {
      // Hold the request open until the client gives up or the server closes.
      await new Promise<void>((resolve) => res.once('close', resolve));
      return;
    }
    if (step.status !== undefined) {
      sendJson(res, step.status, step.errorBody ?? DEFAULT_ERROR_BODY, step.headers);
      return;
    }
    if (step.plainJson === true) {
      sendJson(res, 200, plainJsonBody(step, route, recorded.body), step.headers);
      return;
    }
    const built = scriptFromStep(step);
    if (built.usage === undefined && opts.countsPrompt === true) built.usage = countedUsage(recorded.body);
    const options: MockScenarioOptions = { name: 'text' };
    if (step.reasoningField !== undefined) options.reasoningField = step.reasoningField;
    let frames = route === 'messages' ? anthropicFrames(built, recorded.body) : openAiFrames(built, recorded.body, options);
    const cut = step.disconnectAfterFrames;
    if (cut !== undefined) frames = frames.slice(0, cut);
    writeSseHead(res);
    if (!(await writeSseFrames(res, frames, step.delayMs ?? opts.chunkDelayMs ?? 0))) return;
    if (cut !== undefined) {
      // Give the written frames a moment to reach the client before the socket dies.
      await sleep(20, res);
      res.socket?.resetAndDestroy();
      return;
    }
    // A stalled reply stays open until the client leaves or the server closes.
    if (built.ending !== 'stall') res.end();
  };

  const runScenario = async (
    options: MockScenarioOptions,
    route: string,
    res: ServerResponse,
    recorded: RecordedRequest,
  ): Promise<void> => {
    if (options.name === 'http-error') {
      sendJson(
        res,
        options.status ?? 500,
        options.body ?? { error: { message: 'mock failure', type: 'server_error' } },
        options.headers,
      );
      return;
    }
    if (route === 'models') {
      if (opts.modelsStatus !== undefined) {
        sendJson(res, opts.modelsStatus, { error: { message: 'Incorrect API key provided.', type: 'invalid_request_error', code: 'invalid_api_key' } });
        return;
      }
      sendJson(res, 200, {
        object: 'list',
        has_more: false,
        data: models.map((model) => ({
          id: model.id,
          object: 'model',
          type: 'model',
          display_name: model.id,
          owned_by: 'mock',
          ...(model.contextLength !== undefined ? { context_length: model.contextLength } : {}),
        })),
      });
      return;
    }
    const sent = isRecord(recorded.body) ? recorded.body : {};
    if (opts.strictSampling === true && route !== 'models' && sent['temperature'] !== undefined && sent['temperature'] !== 1) {
      sendJson(res, 400, {
        error: {
          message: "Unsupported value: 'temperature' does not support this value with this model. Only the default (1) value is supported.",
          type: 'invalid_request_error',
          param: 'temperature',
          code: 'unsupported_value',
        },
      });
      return;
    }
    const script = buildScript(options, recorded.body);
    const cap = sent['max_completion_tokens'] ?? sent['max_tokens'];
    if (opts.hiddenReasoningTokens !== undefined && typeof cap === 'number' && cap <= opts.hiddenReasoningTokens) {
      script.text = [];
      script.tools = [];
      script.ending = 'length';
    }
    if (opts.callsEchoTool === true && route === 'chat' && options.name === 'text' && offersEchoTool(recorded.body)) {
      script.text = [];
      script.tools = [{ id: 'call_echo_1', name: 'echo', argChunks: ['{"text":', '"ready"}'] }];
    }
    if (script.usage === undefined && opts.countsPrompt === true) script.usage = countedUsage(recorded.body);
    const frames =
      route === 'messages' ? anthropicFrames(script, recorded.body) : openAiFrames(script, recorded.body, options);
    const delayMs = options.delayMs ?? (options.name === 'slow' ? 100 : (opts.chunkDelayMs ?? 0));
    writeSseHead(res);
    if (!(await writeSseFrames(res, frames, delayMs))) return;
    if (script.ending === 'reset') {
      // Give the written frames a moment to reach the client before the socket dies.
      await sleep(20, res);
      res.socket?.resetAndDestroy();
      return;
    }
    // 'stall' leaves the response open until the client leaves or the server closes.
    if (script.ending !== 'stall') res.end();
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const raw = await readBody(req);
    let body: unknown;
    if (raw !== '') {
      try {
        body = JSON.parse(raw) as unknown;
      } catch {
        body = raw;
      }
    }
    const recorded: RecordedRequest = {
      method: req.method ?? 'GET',
      path: req.url ?? '/',
      headers: flattenHeaders(req),
      body,
      clientDisconnected: false,
      completed: false,
      startedAt: Date.now(),
    };
    requests.push(recorded);
    res.on('close', () => {
      recorded.endedAt = Date.now();
      if (res.writableFinished) recorded.completed = true;
      else recorded.clientDisconnected = true;
    });

    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    const route =
      req.method === 'POST' && pathname.endsWith('/chat/completions')
        ? 'chat'
        : req.method === 'POST' && pathname.endsWith('/messages')
          ? 'messages'
          : req.method === 'GET' && pathname.endsWith('/models')
            ? 'models'
            : undefined;
    // A scripted step answers a chat request before any scenario gets to see it.
    if (route === 'chat' || route === 'messages') {
      const at = takeStep(body);
      stepLog.push({ step: at, route, request: recorded });
      const entry = script[at];
      if (entry !== undefined) {
        await runStep(entry.step, route, res, recorded);
        return;
      }
    }
    const active = scenario;
    if (typeof active === 'function') {
      await active(req, res, recorded);
      return;
    }
    if (route === undefined) {
      sendJson(res, 404, { error: { message: `No mock route for ${recorded.method} ${pathname}`, type: 'not_found_error' } });
      return;
    }
    await runScenario(typeof active === 'string' ? { name: active } : active, route, res, recorded);
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { error: { message: String(err), type: 'mock_handler_error' } });
      else res.destroy();
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    setScenario(next: MockScenario): void {
      scenario = next;
    },
    setScript(steps: MockStep[]): void {
      loadScript(steps);
    },
    remainingSteps(): number {
      return script.filter((entry) => entry.left > 0).length;
    },
    stepLog(): MockStepLogEntry[] {
      return [...stepLog];
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => resolve());
        // Stalled and keep-alive connections would otherwise keep close() pending.
        for (const socket of sockets) socket.destroy();
      });
    },
  };
}
