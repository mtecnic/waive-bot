import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { anthropicMessagesAdapter, buildAnthropicMessagesBody } from '../../src/providers/adapters/anthropicMessages';
import { ProviderFailure } from '../../src/providers/errors';
import type { AdapterContext, ChatRequest } from '../../src/providers/types';
import { claudeTraits } from '../../src/providers/adapters/anthropicMessages';
import { RUNAWAY_PREFIX } from '../../src/providers/assembly';
import type { ChatMessage, ContentPart, StreamEvent } from '../../src/shared/events';
import { MOCK_SIGNATURE, MOCK_TOOL_CALLS, MOCK_USAGE, sendSse, startMockLlmServer } from '../fixtures/mockLlmServer';
import type { MockLlmServer, SseFrame } from '../fixtures/mockLlmServer';
import { WAIT } from '../fixtures/waits';

let server: MockLlmServer;

beforeEach(async () => {
  server = await startMockLlmServer();
});

afterEach(async () => {
  await server.close();
});

function ctx(overrides: Partial<AdapterContext['config']> = {}, apiKey: string | null = 'sk-ant-test'): AdapterContext {
  return {
    config: {
      id: 'anthropic',
      label: 'Anthropic',
      adapter: 'anthropic-messages',
      baseUrl: server.url,
      auth: 'x-api-key',
      local: false,
      compat: {},
      enabled: true,
      extraKeyIds: [],
      ...overrides,
    },
    apiKey,
  };
}

const hello: ChatRequest = { model: 'mock-model', messages: [{ role: 'user', content: 'hello there world' }] };

async function collect(context: AdapterContext, req: ChatRequest = hello, signal?: AbortSignal): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of anthropicMessagesAdapter.stream(context, req, signal ?? new AbortController().signal)) {
    events.push(event);
  }
  return events;
}

function textOf(events: StreamEvent[]): string {
  return events.map((event) => (event.type === 'text-delta' ? event.text : '')).join('');
}

function finishes(events: StreamEvent[]): StreamEvent[] {
  return events.filter((event) => event.type === 'finish');
}

function frame(type: string, rest: Record<string, unknown> = {}): SseFrame {
  return { event: type, data: { type, ...rest } };
}

function serve(frames: SseFrame[]): void {
  server.setScenario((_req, res) => sendSse(res, frames));
}

const usage = { type: 'usage', input: MOCK_USAGE.input, cachedInput: MOCK_USAGE.cachedInput, output: MOCK_USAGE.output };

describe('anthropicMessagesAdapter.stream', () => {
  it('yields ordered text deltas, usage and one finish', async () => {
    const events = await collect(ctx());
    expect(events).toEqual([
      { type: 'text-delta', text: 'You ' },
      { type: 'text-delta', text: 'said: ' },
      { type: 'text-delta', text: 'hello ' },
      { type: 'text-delta', text: 'there ' },
      { type: 'text-delta', text: 'world' },
      usage,
      { type: 'finish', reason: 'stop' },
    ]);
    const request = server.requests[0];
    expect(request?.method).toBe('POST');
    expect(request?.path).toBe('/v1/messages');
    expect(request?.headers['x-api-key']).toBe('sk-ant-test');
    expect(request?.headers['anthropic-version']).toBe('2023-06-01');
    expect(request?.headers['authorization']).toBeUndefined();
    expect(request?.body).toEqual({
      model: 'mock-model',
      max_tokens: 4096,
      stream: true,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello there world', cache_control: { type: 'ephemeral' } }] }],
    });
  });

  it('uses a bearer token when configured, and no credentials for auth none', async () => {
    await collect(ctx({ auth: 'bearer' }));
    expect(server.requests[0]?.headers['authorization']).toBe('Bearer sk-ant-test');
    expect(server.requests[0]?.headers['x-api-key']).toBeUndefined();
    await collect(ctx({ auth: 'none' }));
    expect(server.requests[1]?.headers['authorization']).toBeUndefined();
    expect(server.requests[1]?.headers['x-api-key']).toBeUndefined();
    expect(server.requests[1]?.headers['anthropic-version']).toBe('2023-06-01');
  });

  it('reassembles a tool call from input_json_delta fragments', async () => {
    server.setScenario('tool-call');
    const events = await collect(ctx());
    const call = MOCK_TOOL_CALLS[0];
    expect(events[0]).toEqual({ type: 'tool-call-start', index: 0, id: call.id, name: call.name });
    const deltas = events.filter((event) => event.type === 'tool-call-delta');
    expect(deltas.length).toBeGreaterThan(2);
    expect(deltas.every((event) => event.argsText !== '')).toBe(true);
    expect(deltas.map((event) => event.argsText).join('')).toBe(JSON.stringify(call.args));
    expect(events.slice(-3)).toEqual([
      { type: 'tool-call-end', index: 0, id: call.id, name: call.name, args: call.args },
      usage,
      { type: 'finish', reason: 'tool-calls' },
    ]);
  });

  it('numbers parallel tool calls from zero regardless of the content block index', async () => {
    serve([
      frame('message_start', { message: { usage: { input_tokens: 4, output_tokens: 1 } } }),
      frame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
      frame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Checking.' } }),
      frame('content_block_stop', { index: 0 }),
      frame('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'toolu_a', name: 'a', input: {} } }),
      frame('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"x":' } }),
      frame('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '1}' } }),
      frame('content_block_stop', { index: 1 }),
      frame('content_block_start', { index: 2, content_block: { type: 'tool_use', id: 'toolu_b', name: 'b', input: {} } }),
      frame('content_block_stop', { index: 2 }),
      frame('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 9 } }),
      frame('message_stop'),
    ]);
    expect(await collect(ctx())).toEqual([
      { type: 'text-delta', text: 'Checking.' },
      { type: 'tool-call-start', index: 0, id: 'toolu_a', name: 'a' },
      { type: 'tool-call-delta', index: 0, argsText: '{"x":' },
      { type: 'tool-call-delta', index: 0, argsText: '1}' },
      { type: 'tool-call-end', index: 0, id: 'toolu_a', name: 'a', args: { x: 1 } },
      { type: 'tool-call-start', index: 1, id: 'toolu_b', name: 'b' },
      { type: 'tool-call-end', index: 1, id: 'toolu_b', name: 'b', args: {} },
      { type: 'usage', input: 4, output: 9 },
      { type: 'finish', reason: 'tool-calls' },
    ]);
  });

  it('handles the mock parallel scenario and invalid argument JSON', async () => {
    server.setScenario('parallel-tool-calls');
    const events = await collect(ctx());
    expect(events.filter((event) => event.type === 'tool-call-end')).toEqual([
      { type: 'tool-call-end', index: 0, id: MOCK_TOOL_CALLS[0].id, name: MOCK_TOOL_CALLS[0].name, args: MOCK_TOOL_CALLS[0].args },
      { type: 'tool-call-end', index: 1, id: MOCK_TOOL_CALLS[1].id, name: MOCK_TOOL_CALLS[1].name, args: MOCK_TOOL_CALLS[1].args },
    ]);

    serve([
      frame('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 't', name: 'a', input: {} } }),
      frame('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"x":' } }),
      frame('message_delta', { delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 1 } }),
      frame('message_stop'),
    ]);
    const cut = await collect(ctx());
    const end = cut.find((event) => event.type === 'tool-call-end');
    expect(end?.type === 'tool-call-end' && typeof end.argsError).toBe('string');
    expect(end && 'args' in end).toBe(false);
    expect(finishes(cut)).toEqual([{ type: 'finish', reason: 'length' }]);
  });

  it('turns a thinking block into reasoning deltas and a signed reasoning-end', async () => {
    server.setScenario('reasoning');
    const events = await collect(ctx());
    expect(events.slice(0, 4)).toEqual([
      { type: 'reasoning-delta', text: 'Let me ' },
      { type: 'reasoning-delta', text: 'think.' },
      {
        type: 'reasoning-end',
        opaque: {
          provider: 'anthropic',
          model: 'mock-model',
          payload: { thinking: 'Let me think.', signature: MOCK_SIGNATURE },
        },
      },
      { type: 'text-delta', text: 'You ' },
    ]);
    expect(events.filter((event) => event.type === 'reasoning-end')).toHaveLength(1);
  });

  it('keeps the signature of omitted thinking and passes redacted thinking through', async () => {
    serve([
      frame('message_start', { message: { usage: { input_tokens: 1, output_tokens: 1 } } }),
      frame('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }),
      frame('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: '' } }),
      frame('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'sigA' } }),
      frame('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'sigB' } }),
      frame('content_block_stop', { index: 0 }),
      frame('content_block_start', { index: 1, content_block: { type: 'redacted_thinking', data: 'opaque==' } }),
      frame('content_block_stop', { index: 1 }),
      frame('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }),
      frame('message_stop'),
    ]);
    expect(await collect(ctx())).toEqual([
      { type: 'reasoning-end', opaque: { provider: 'anthropic', model: 'mock-model', payload: { thinking: '', signature: 'sigAsigB' } } },
      { type: 'reasoning-end', opaque: { provider: 'anthropic', model: 'mock-model', payload: { redactedData: 'opaque==' } } },
      { type: 'usage', input: 1, output: 2 },
      { type: 'finish', reason: 'stop' },
    ]);
  });

  it('adds cache reads and writes into the input total', async () => {
    serve([
      frame('message_start', {
        message: { usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 1 } },
      }),
      frame('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } }),
      frame('message_stop'),
    ]);
    expect(await collect(ctx())).toEqual([
      { type: 'usage', input: 115, cachedInput: 100, output: 20 },
      { type: 'finish', reason: 'stop' },
    ]);
  });

  it('maps stop reasons', async () => {
    const cases: [string, string][] = [
      ['end_turn', 'stop'],
      ['stop_sequence', 'stop'],
      ['max_tokens', 'length'],
      ['tool_use', 'tool-calls'],
      ['refusal', 'content-filter'],
      ['pause_turn', 'stop'],
    ];
    for (const [raw, mapped] of cases) {
      serve([frame('message_delta', { delta: { stop_reason: raw }, usage: { output_tokens: 1 } }), frame('message_stop')]);
      expect(finishes(await collect(ctx())), raw).toEqual([{ type: 'finish', reason: mapped }]);
    }
  });

  it('ignores ping, unknown events and unknown block types', async () => {
    serve([
      frame('ping'),
      frame('some_future_event', { payload: 1 }),
      frame('content_block_start', { index: 0, content_block: { type: 'server_tool_use', id: 's', name: 'web_search', input: {} } }),
      frame('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"q":"x"}' } }),
      frame('content_block_stop', { index: 0 }),
      frame('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }),
      frame('content_block_delta', { index: 1, delta: { type: 'citations_delta', citation: {} } }),
      frame('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'ok' } }),
      frame('content_block_stop', { index: 1 }),
      frame('message_delta', { delta: { stop_reason: 'end_turn' } }),
      frame('message_stop'),
    ]);
    expect(await collect(ctx())).toEqual([
      { type: 'text-delta', text: 'ok' },
      { type: 'finish', reason: 'stop' },
    ]);
  });

  it('aborts a slow stream promptly and the server sees the disconnect', async () => {
    server.setScenario({ name: 'slow', delayMs: 50, text: 'one two three four five six seven eight nine ten eleven twelve' });
    const controller = new AbortController();
    const events: StreamEvent[] = [];
    let abortedAt = 0;
    for await (const event of anthropicMessagesAdapter.stream(ctx(), hello, controller.signal)) {
      events.push(event);
      if (event.type === 'text-delta' && abortedAt === 0) {
        abortedAt = performance.now();
        controller.abort();
      }
    }
    expect(performance.now() - abortedAt).toBeLessThan(200);
    expect(events[events.length - 1]).toEqual({ type: 'finish', reason: 'aborted' });
    expect(finishes(events)).toHaveLength(1);
    expect(events.some((event) => event.type === 'error')).toBe(false);
    await expect.poll(() => server.requests[0]?.clientDisconnected, WAIT).toBe(true);
  });

  it('aborts a stalled stream', async () => {
    server.setScenario('stall');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 60);
    const started = performance.now();
    const events = await collect(ctx(), hello, controller.signal);
    expect(performance.now() - started).toBeLessThan(260);
    expect(events[events.length - 1]).toEqual({ type: 'finish', reason: 'aborted' });
    expect(events.some((event) => event.type === 'error')).toBe(false);
    await expect.poll(() => server.requests[0]?.clientDisconnected, WAIT).toBe(true);
  });

  it('classifies HTTP failures', async () => {
    const cases: { status: number; type: string; headers?: Record<string, string>; kind: string; retryAfterMs?: number; message?: string }[] = [
      { status: 401, type: 'authentication_error', kind: 'auth' },
      { status: 402, type: 'billing_error', kind: 'billing' },
      { status: 404, type: 'not_found_error', kind: 'model_not_found' },
      { status: 429, type: 'rate_limit_error', headers: { 'retry-after': '5' }, kind: 'rate_limit', retryAfterMs: 5000 },
      { status: 500, type: 'api_error', kind: 'server_error' },
      { status: 529, type: 'overloaded_error', kind: 'overloaded' },
      { status: 400, type: 'invalid_request_error', kind: 'context_overflow', message: 'prompt is too long: 300000 tokens > 200000 maximum' },
      { status: 400, type: 'invalid_request_error', kind: 'bad_request' },
    ];
    for (const testCase of cases) {
      server.setScenario({
        name: 'http-error',
        status: testCase.status,
        body: { type: 'error', error: { type: testCase.type, message: testCase.message ?? 'mock message' } },
        headers: testCase.headers,
      });
      const events = await collect(ctx());
      expect(events, String(testCase.status)).toHaveLength(2);
      const [first, second] = events;
      expect(first?.type).toBe('error');
      if (first?.type !== 'error') continue;
      expect(first.error.kind, `${testCase.status} ${testCase.type}`).toBe(testCase.kind);
      expect(first.error.status).toBe(testCase.status);
      expect(first.error.retryAfterMs).toBe(testCase.retryAfterMs);
      expect(first.error.message).toBe(`HTTP ${testCase.status}: ${testCase.message ?? 'mock message'}`);
      expect(second).toEqual({ type: 'finish', reason: 'error' });
    }
  });

  it('turns a mid-stream error event into an error event', async () => {
    server.setScenario('mid-stream-error');
    const events = await collect(ctx());
    expect(textOf(events)).toBe('You said: hello there world');
    expect(events.slice(-2)).toEqual([
      { type: 'error', error: { kind: 'overloaded', message: 'mock mid-stream failure' } },
      { type: 'finish', reason: 'error' },
    ]);
    expect(finishes(events)).toHaveLength(1);
  });

  it('reports a connection reset mid-stream as a network error', async () => {
    server.setScenario('reset');
    const events = await collect(ctx());
    expect(textOf(events).startsWith('You ')).toBe(true);
    const tail = events.slice(-2);
    expect(tail[0]?.type === 'error' && tail[0].error.kind).toBe('network');
    expect(tail[1]).toEqual({ type: 'finish', reason: 'error' });
    expect(finishes(events)).toHaveLength(1);
  });

  it('reports a stream that closes cleanly before any stop signal as an error', async () => {
    serve([
      frame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
      frame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'partial' } }),
    ]);
    const events = await collect(ctx());
    expect(events.map((event) => event.type)).toEqual(['text-delta', 'error', 'finish']);
    expect(events[1]?.type === 'error' && events[1].error.kind).toBe('network');
    expect(events[2]).toEqual({ type: 'finish', reason: 'error' });
  });
});

describe('anthropicMessagesAdapter request conversion', () => {
  it('moves system messages to the top level and converts tools', () => {
    const body = buildAnthropicMessagesBody(ctx(), {
      model: 'm1',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'system', content: 'be kind' },
        { role: 'user', content: 'hi' },
      ],
      tools: [{ name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: {} } }],
      toolChoice: 'required',
      maxOutputTokens: 512,
      temperature: 0.5,
    });
    expect(body).toEqual({
      model: 'm1',
      max_tokens: 512,
      stream: true,
      system: [{ type: 'text', text: 'be brief\n\nbe kind', cache_control: { type: 'ephemeral' } }],
      temperature: 0.5,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }],
      tools: [
        { name: 'get_weather', description: 'Weather', input_schema: { type: 'object', properties: {} }, cache_control: { type: 'ephemeral' } },
      ],
      tool_choice: { type: 'any' },
    });
  });

  it('maps tool choice and leaves it out without tools', () => {
    const tools = [{ name: 't', description: 'd', parameters: { type: 'object' } }];
    const choice = (toolChoice: ChatRequest['toolChoice']): unknown =>
      buildAnthropicMessagesBody(ctx(), { ...hello, tools, toolChoice })['tool_choice'];
    expect(choice('auto')).toEqual({ type: 'auto' });
    expect(choice('none')).toEqual({ type: 'none' });
    expect(choice(undefined)).toBeUndefined();
    expect(buildAnthropicMessagesBody(ctx(), { ...hello, toolChoice: 'auto' })).not.toHaveProperty('tool_choice');
  });

  it('converts tool calls and results and merges consecutive same-role messages', () => {
    const body = buildAnthropicMessagesBody(ctx(), {
      model: 'm1',
      messages: [
        { role: 'user', content: 'first' },
        { role: 'user', content: 'second' },
        {
          role: 'assistant',
          content: 'Looking it up.',
          toolCalls: [
            { id: 'toolu_1', name: 'get_weather', args: { city: 'Paris' } },
            { id: 'toolu_2', name: 'get_time', args: 'not an object' },
          ],
        },
        { role: 'tool', content: '20C', toolCallId: 'toolu_1' },
        { role: 'tool', content: '12:00', toolCallId: 'toolu_2' },
        { role: 'user', content: 'thanks' },
        { role: 'assistant', content: '' },
        { role: 'assistant', content: 'Done.' },
      ],
    });
    expect(body['messages']).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'first' },
          { type: 'text', text: 'second' },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Looking it up.' },
          { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Paris' } },
          { type: 'tool_use', id: 'toolu_2', name: 'get_time', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: '20C' },
          { type: 'tool_result', tool_use_id: 'toolu_2', content: '12:00' },
          { type: 'text', text: 'thanks' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Done.', cache_control: { type: 'ephemeral' } }] },
    ]);
    expect(body).not.toHaveProperty('system');
  });

  it('puts tool results ahead of text when a user message precedes them in the merged turn', () => {
    const body = buildAnthropicMessagesBody(ctx(), {
      model: 'm1',
      messages: [
        { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'a', args: {} }] },
        { role: 'user', content: 'note' },
        { role: 'tool', content: 'r', toolCallId: 't1' },
      ],
    });
    expect((body['messages'] as { content: { type: string }[] }[])[1]?.content.map((block) => block.type)).toEqual([
      'tool_result',
      'text',
    ]);
  });

  it('replays signed thinking only to the same provider and model', () => {
    const reasoning = { provider: 'anthropic', model: 'm1', payload: { thinking: 'hm', signature: 'sig' } };
    const messages: ChatRequest['messages'] = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'a', toolCalls: [{ id: 't1', name: 'a', args: {} }], reasoning },
      { role: 'tool', content: 'r', toolCallId: 't1' },
    ];
    const assistantBlocks = (context: AdapterContext, model: string): { type: string }[] =>
      (buildAnthropicMessagesBody(context, { model, messages })['messages'] as { content: { type: string }[] }[])[1]?.content ?? [];

    expect(assistantBlocks(ctx(), 'm1')).toEqual([
      { type: 'thinking', thinking: 'hm', signature: 'sig' },
      { type: 'text', text: 'a' },
      { type: 'tool_use', id: 't1', name: 'a', input: {} },
    ]);
    expect(assistantBlocks(ctx(), 'm2').map((block) => block.type)).toEqual(['text', 'tool_use']);
    expect(assistantBlocks(ctx({ id: 'other' }), 'm1').map((block) => block.type)).toEqual(['text', 'tool_use']);

    const redacted = buildAnthropicMessagesBody(ctx(), {
      model: 'm1',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'a', reasoning: { provider: 'anthropic', model: 'm1', payload: { redactedData: 'zz' } } },
      ],
    });
    expect((redacted['messages'] as { content: unknown[] }[])[1]?.content[0]).toEqual({ type: 'redacted_thinking', data: 'zz' });
  });
});

describe('anthropicMessagesAdapter.listModels', () => {
  it('lists model ids', async () => {
    const models = await anthropicMessagesAdapter.listModels(ctx());
    expect(models.map((model) => model.id)).toEqual(['mock-model', 'mock-small']);
    expect(server.requests[0]?.method).toBe('GET');
    expect(server.requests[0]?.path.startsWith('/v1/models')).toBe(true);
    expect(server.requests[0]?.headers['x-api-key']).toBe('sk-ant-test');
    expect(server.requests[0]?.headers['anthropic-version']).toBe('2023-06-01');
  });

  it('throws a ProviderFailure carrying the classified error', async () => {
    server.setScenario({
      name: 'http-error',
      status: 401,
      body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } },
    });
    const failure = await anthropicMessagesAdapter.listModels(ctx()).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(ProviderFailure);
    expect(failure).toMatchObject({ kind: 'auth', status: 401, message: 'HTTP 401: invalid x-api-key' });
  });
});

const NATIVE = join(__dirname, '..', 'fixtures', 'native', 'anthropic');
const RECORDINGS = [
  'streams-text',
  'streams-tool-call',
  'claude-opus-4-7-drives-a-tool-loop--0',
  'claude-opus-4-7-drives-a-tool-loop--1',
  'anthropic-opus-4-7-image-tool-result',
  'accepts-malformed-assistant-tool-order-with-default-patch',
] as const;

type Wire = Record<string, unknown>;
interface RecordedRequest {
  model: string;
  system?: { type: 'text'; text: string }[];
  messages: { role: 'user' | 'assistant'; content: Wire[] }[];
  tools?: { name: string; description: string; input_schema: Record<string, unknown> }[];
  tool_choice?: Wire;
  max_tokens: number;
  temperature?: number;
  stream: boolean;
}

function recorded(name: string): RecordedRequest {
  return JSON.parse(readFileSync(join(NATIVE, `${name}.request.json`), 'utf8')) as RecordedRequest;
}

/** The app's own form of a recorded request, so the adapter can build it again. */
function toChatRequest(request: RecordedRequest): ChatRequest {
  const messages: ChatMessage[] = [];
  for (const block of request.system ?? []) messages.push({ role: 'system', content: block.text });
  for (const message of request.messages) {
    if (message.role === 'assistant') {
      messages.push({
        role: 'assistant',
        content: message.content.filter((b) => b['type'] === 'text').map((b) => String(b['text'])).join(''),
        toolCalls: message.content
          .filter((b) => b['type'] === 'tool_use')
          .map((b) => ({ id: String(b['id']), name: String(b['name']), args: b['input'] })),
      });
      continue;
    }
    for (const block of message.content) {
      if (block['type'] === 'text') {
        messages.push({ role: 'user', content: String(block['text']) });
      } else if (block['type'] === 'tool_result') {
        const content = block['content'];
        const parts: string | ContentPart[] =
          typeof content === 'string'
            ? content
            : (content as Wire[]).map((part): ContentPart => {
                if (part['type'] === 'text') return { type: 'text', text: String(part['text']) };
                const source = part['source'] as { media_type: 'image/png'; data: string };
                return { type: 'image', mediaType: source.media_type, data: source.data };
              });
        messages.push({ role: 'tool', toolCallId: String(block['tool_use_id']), content: parts });
      }
    }
  }
  const out: ChatRequest = { model: request.model, messages, maxOutputTokens: request.max_tokens };
  if (request.temperature !== undefined) out.temperature = request.temperature;
  if (request.tools) out.tools = request.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.input_schema }));
  return out;
}

/**
 * The parts of a request body that decide whether the service accepts it,
 * with the differences that do not matter removed: cache markers, a system
 * prompt given as text or as blocks, and neighbours of the same role (which
 * the service joins into one turn itself).
 */
function structure(body: Wire): unknown {
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (typeof value !== 'object' || value === null) return value;
    const out: Wire = {};
    for (const [key, inner] of Object.entries(value)) if (key !== 'cache_control') out[key] = strip(inner);
    return out;
  };
  const clean = strip(body) as RecordedRequest & { system?: unknown };
  const merged: { role: string; content: Wire[] }[] = [];
  for (const message of clean.messages) {
    const last = merged[merged.length - 1];
    if (last && last.role === message.role) last.content.push(...message.content);
    else merged.push({ role: message.role, content: [...message.content] });
  }
  const system = clean.system;
  return {
    model: clean.model,
    max_tokens: clean.max_tokens,
    stream: clean.stream,
    temperature: clean.temperature,
    system: typeof system === 'string' ? system : Array.isArray(system) ? (system as { text: string }[]).map((b) => b.text).join('\n\n') : undefined,
    messages: merged,
    tools: clean.tools,
  };
}

function serveFile(name: string, status = 200, contentType = 'text/event-stream'): void {
  const bytes = readFileSync(join(NATIVE, `${name}.sse`));
  server.setScenario((_req, res) => {
    res.writeHead(status, { 'content-type': contentType });
    res.end(bytes);
  });
}

describe('recorded traffic of the real service (P-027, P-098)', () => {
  it.each(RECORDINGS)('builds a request with the structure the service accepted: %s', (name) => {
    const request = recorded(name);
    const built = buildAnthropicMessagesBody(ctx(), toChatRequest(request));
    expect(structure(built)).toEqual(structure(request as unknown as Wire));
  });

  it('reads the recorded text reply', async () => {
    serveFile('streams-text');
    const events = await collect(ctx(), toChatRequest(recorded('streams-text')));
    expect(textOf(events)).toBe('Hello!');
    expect(events.find((e) => e.type === 'usage')).toMatchObject({ input: 18, output: 5 });
    expect(finishes(events)).toEqual([{ type: 'finish', reason: 'stop' }]);
  });

  it('reads the recorded tool call, keeping the id the service gave it', async () => {
    serveFile('streams-tool-call');
    const events = await collect(ctx());
    const call = events.find((e) => e.type === 'tool-call-end');
    expect(call).toMatchObject({ name: 'get_weather', args: { city: 'Paris' }, index: 0 });
    expect(call?.type === 'tool-call-end' && call.id).toMatch(/^toolu_/);
    expect(call?.type === 'tool-call-end' && call.truncated).toBeUndefined();
    expect(finishes(events)).toEqual([{ type: 'finish', reason: 'tool-calls' }]);
  });

  it('drives the recorded two-step tool loop: the call of step one is what step two answers', async () => {
    serveFile('claude-opus-4-7-drives-a-tool-loop--0');
    const first = await collect(ctx(), toChatRequest(recorded('claude-opus-4-7-drives-a-tool-loop--0')));
    const call = first.find((e) => e.type === 'tool-call-end');
    expect(call).toMatchObject({ name: 'get_weather', args: { city: 'Paris' } });
    const callId = call?.type === 'tool-call-end' ? call.id : '';
    // The request the app would send next has exactly the structure the service accepted for step two.
    const stepOne = toChatRequest(recorded('claude-opus-4-7-drives-a-tool-loop--0'));
    const next: ChatRequest = {
      ...stepOne,
      messages: [
        ...stepOne.messages,
        { role: 'assistant', content: '', toolCalls: [{ id: callId, name: 'get_weather', args: { city: 'Paris' } }] },
        { role: 'tool', toolCallId: callId, content: '{"temperature":22,"condition":"sunny"}' },
      ],
    };
    expect(structure(buildAnthropicMessagesBody(ctx(), next))).toEqual(
      structure(recorded('claude-opus-4-7-drives-a-tool-loop--1') as unknown as Wire),
    );
    serveFile('claude-opus-4-7-drives-a-tool-loop--1');
    const second = await collect(ctx(), next);
    expect(textOf(second)).toMatch(/Paris/);
    expect(finishes(second)).toEqual([{ type: 'finish', reason: 'stop' }]);
  });

  it('reads the reply to a tool result that carried a picture', async () => {
    serveFile('anthropic-opus-4-7-image-tool-result');
    const events = await collect(ctx(), toChatRequest(recorded('anthropic-opus-4-7-image-tool-result')));
    expect(textOf(events).trim()).not.toBe('');
    expect(finishes(events)).toHaveLength(1);
    const body = server.requests[0]?.body as { messages: { content: { type: string; content?: { type: string }[] }[] }[] };
    const result = body.messages[2]?.content[0];
    expect(result?.type).toBe('tool_result');
    expect(result?.content?.map((part) => part.type)).toEqual(['text', 'image']);
  });

  it('puts tool calls after the text of the same turn: the order the service refused is never built', async () => {
    // The refused request had the tool call before the text in one assistant turn.
    const refused = recorded('rejects-malformed-assistant-tool-order-without-patch' as (typeof RECORDINGS)[number]);
    expect(refused.messages[0]?.content.map((b) => b['type'])).toEqual(['tool_use', 'text']);
    const built = buildAnthropicMessagesBody(ctx(), toChatRequest(refused));
    const turn = (built['messages'] as { role: string; content: Wire[] }[])[0];
    expect(turn?.content.map((b) => b['type'])).toEqual(['text', 'tool_use']);
    expect(structure(built)).toEqual(structure(recorded('accepts-malformed-assistant-tool-order-with-default-patch') as unknown as Wire));
    // And the refusal itself, as the service sent it, is a plain bad request.
    serveFile('rejects-malformed-assistant-tool-order-without-patch', 400, 'application/json');
    const events = await collect(ctx());
    expect(events[0]).toMatchObject({ type: 'error', error: { kind: 'bad_request', status: 400 } });
    expect(events[0]?.type === 'error' && events[0].error.message).toContain('tool_use');
    serveFile('accepts-malformed-assistant-tool-order-with-default-patch');
    expect(textOf(await collect(ctx()))).toContain('72');
  });
});

describe('tool results that cannot be paired (P-098)', () => {
  const blocksOf = (messages: ChatMessage[]): { role: string; content: Wire[] }[] =>
    buildAnthropicMessagesBody(ctx(), { model: 'm1', messages })['messages'] as { role: string; content: Wire[] }[];

  it('renders a result whose call is not in the turn before it as text', () => {
    const out = blocksOf([
      { role: 'user', content: 'go on' },
      { role: 'tool', toolCallId: 'toolu_gone', content: 'left over from trimmed history' },
      { role: 'assistant', content: 'ok', toolCalls: [{ id: 'toolu_1', name: 't', args: {} }] },
      { role: 'tool', toolCallId: 'toolu_1', content: 'good' },
      { role: 'tool', toolCallId: 'toolu_1', content: 'the same id again' },
      { role: 'tool', content: 'no id at all' },
    ]);
    expect(out[0]?.content.map((b) => b['type'])).toEqual(['text', 'text']);
    expect(String(out[0]?.content[1]?.['text'])).toContain('left over from trimmed history');
    const last = out[2]?.content ?? [];
    expect(last.map((b) => b['type'])).toEqual(['tool_result', 'text', 'text']);
    expect(last[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_1', content: 'good' });
    expect(JSON.stringify(out)).not.toContain('"tool_use_id":"toolu_gone"');
    expect(JSON.stringify(out)).not.toContain('"tool_use_id":""');
  });

  it('answers a call that got no result when the conversation went on, so the request is not refused', () => {
    const out = blocksOf([
      { role: 'user', content: 'do two things' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'a', name: 't', args: {} },
          { id: 'b', name: 't', args: {} },
        ],
      },
      { role: 'tool', toolCallId: 'a', content: 'done' },
      { role: 'user', content: 'never mind the second' },
    ]);
    expect(out[2]?.content).toEqual([
      { type: 'tool_result', tool_use_id: 'b', content: 'No result was recorded for this call.', is_error: true },
      { type: 'tool_result', tool_use_id: 'a', content: 'done' },
      { type: 'text', text: 'never mind the second', cache_control: { type: 'ephemeral' } },
    ]);
    // A call that is the very last thing in the conversation is left alone: its result is still to come.
    const open = blocksOf([
      { role: 'user', content: 'x' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'z', name: 't', args: {} }] },
    ]);
    expect(open).toHaveLength(2);
  });
});

describe('thinking, sampling and tool choice per model family (P-024, P-025, P-027)', () => {
  const build = (model: string, extra: Partial<ChatRequest> = {}): Wire =>
    buildAnthropicMessagesBody(ctx(), { model, messages: [{ role: 'user', content: 'hi' }], maxOutputTokens: 20_000, ...extra });

  it('uses adaptive thinking with an effort level on the current families', () => {
    for (const model of ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-opus-4-8', 'claude-sonnet-4-6', 'claude-haiku-5-5']) {
      const body = build(model, { thinking: 'on', effort: 'medium' });
      expect(body['thinking'], model).toEqual({ type: 'adaptive', display: 'summarized' });
      expect(body['output_config'], model).toEqual({ effort: 'medium' });
    }
  });

  it('uses a token budget on the families that take one, below the reply cap and never under the floor', () => {
    expect(build('claude-haiku-4-5-20251001', { thinking: 'on', effort: 'high' })['thinking']).toEqual({ type: 'enabled', budget_tokens: 16_384 });
    expect(build('claude-haiku-4-5-20251001', { thinking: 'on' })['thinking']).toEqual({ type: 'enabled', budget_tokens: 8_192 });
    expect(build('claude-3-7-sonnet-20250219', { thinking: 'on', effort: 'low' })['thinking']).toEqual({ type: 'enabled', budget_tokens: 2_048 });
    expect(build('claude-haiku-4-5', { thinking: 'on', effort: 'high', maxOutputTokens: 4_000 })['thinking']).toEqual({ type: 'enabled', budget_tokens: 3_999 });
    expect(build('claude-haiku-4-5', { thinking: 'on', maxOutputTokens: 800 })).not.toHaveProperty('thinking');
    expect(build('claude-haiku-4-5', { thinking: 'on', effort: 'high' })).not.toHaveProperty('output_config');
  });

  it('maps an effort the family does not know down to one it accepts', () => {
    expect(build('claude-sonnet-4-6', { thinking: 'on', effort: 'xhigh' })['output_config']).toEqual({ effort: 'high' });
    expect(build('claude-opus-5-5', { thinking: 'on', effort: 'xhigh' })['output_config']).toEqual({ effort: 'xhigh' });
  });

  it('switches thinking off the way each family accepts', () => {
    expect(build('claude-opus-4-8', { thinking: 'off' })['thinking']).toEqual({ type: 'disabled' });
    expect(build('claude-sonnet-5', { thinking: 'off' })['thinking']).toEqual({ type: 'disabled' });
    expect(build('claude-sonnet-5-5', { thinking: 'off' })['thinking']).toEqual({ type: 'between_tools' });
    // Off is only accepted at effort "high" or below.
    expect(build('claude-sonnet-5-5', { thinking: 'off', effort: 'xhigh' })['output_config']).toEqual({ effort: 'high' });
    expect(build('claude-opus-5', { thinking: 'off', effort: 'xhigh' })).toMatchObject({ thinking: { type: 'disabled' }, output_config: { effort: 'high' } });
    // Families where an explicit "disabled" is refused: nothing is sent, and the least effort is asked for.
    const fable = build('claude-fable-5-2', { thinking: 'off' });
    expect(fable).not.toHaveProperty('thinking');
    expect(fable['output_config']).toEqual({ effort: 'low' });
    expect(build('claude-opus-5-5', { thinking: 'off' })).not.toHaveProperty('thinking');
    // Budget families: off is simply absent.
    expect(build('claude-haiku-4-5', { thinking: 'off' })).not.toHaveProperty('thinking');
  });

  it('sends nothing about thinking when the caller sets nothing', () => {
    for (const model of ['claude-opus-5-5', 'claude-opus-4-8', 'claude-haiku-4-5', 'some-compatible-model']) {
      const body = build(model);
      expect(body, model).not.toHaveProperty('thinking');
      expect(body, model).not.toHaveProperty('output_config');
    }
  });

  it('never sends temperature together with thinking, and not at all to families that removed it (P-024)', () => {
    // Regression rule: a request with thinking on has no temperature, on every family.
    for (const model of ['claude-opus-5-5', 'claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-3-7-sonnet-20250219', 'some-compatible-model']) {
      expect(build(model, { thinking: 'on', temperature: 0.4 }), model).not.toHaveProperty('temperature');
    }
    for (const model of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-haiku-5-5', 'claude-opus-4-8', 'claude-opus-4-7']) {
      expect(build(model, { temperature: 0.4 }), model).not.toHaveProperty('temperature');
      expect(build(model, { temperature: 0.4, thinking: 'off' }), model).not.toHaveProperty('temperature');
    }
    for (const model of ['claude-sonnet-4-6', 'claude-haiku-4-5', 'some-compatible-model']) {
      expect(build(model, { temperature: 0.4 })['temperature'], model).toBe(0.4);
    }
    expect(JSON.stringify(build('claude-opus-5-5', { temperature: 0.4 }))).not.toMatch(/top_p|top_k/);
  });

  it('asks for "any tool" only where a forced call is accepted, and never while thinking', () => {
    const tools = [{ name: 't', description: 'd', parameters: { type: 'object' } }];
    const choice = (model: string, extra: Partial<ChatRequest> = {}): unknown => build(model, { tools, toolChoice: 'required', ...extra })['tool_choice'];
    expect(choice('claude-opus-4-8')).toEqual({ type: 'any' });
    expect(choice('claude-haiku-4-5')).toEqual({ type: 'any' });
    expect(choice('claude-opus-5-5')).toEqual({ type: 'auto' });
    expect(choice('claude-sonnet-5-5')).toEqual({ type: 'auto' });
    expect(choice('claude-fable-5-2')).toEqual({ type: 'auto' });
    expect(choice('claude-opus-4-8', { thinking: 'on' })).toEqual({ type: 'auto' });
  });

  it('treats a generation newer than the table by the strictest current rules, and anything else as legacy', () => {
    expect(claudeTraits('claude-opus-6')).toMatchObject({ thinking: 'adaptive', off: 'omit', sampling: false, forcedToolChoice: false });
    expect(claudeTraits('claude-sonnet-12-1')).toMatchObject({ thinking: 'adaptive', sampling: false });
    expect(claudeTraits('my-local-model')).toMatchObject({ thinking: 'budget', sampling: true, effort: null });
  });

  it('replays signed thinking to the same provider and model only, and drops unsigned thinking (P-027)', () => {
    const history = (reasoning: ChatMessage['reasoning']): ChatMessage[] => [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'a', ...(reasoning ? { reasoning } : {}) },
      { role: 'user', content: 'again' },
    ];
    const types = (model: string, reasoning: ChatMessage['reasoning']): unknown =>
      (buildAnthropicMessagesBody(ctx(), { model, messages: history(reasoning) })['messages'] as { content: Wire[] }[])[1]?.content.map((b) => b['type']);
    const signed = { provider: 'anthropic', model: 'claude-opus-5-5', payload: { thinking: 'hm', signature: 'sig' } };
    expect(types('claude-opus-5-5', signed)).toEqual(['thinking', 'text']);
    expect(types('claude-sonnet-5-5', signed)).toEqual(['text']);
    expect(types('claude-opus-5-5', { ...signed, provider: 'another' })).toEqual(['text']);
    expect(types('claude-opus-5-5', { ...signed, payload: { thinking: 'hm', signature: '' } })).toEqual(['text']);
    expect(types('claude-opus-5-5', { ...signed, payload: { thinking: 'hm' } })).toEqual(['text']);
    expect(types('claude-opus-5-5', { ...signed, payload: { redactedData: 'opaque' } })).toEqual(['redacted_thinking', 'text']);
  });
});

describe('prompt cache breakpoints (P-270)', () => {
  const marked = (value: unknown): number => (JSON.stringify(value).match(/"cache_control":\{"type":"ephemeral"\}/g) ?? []).length;

  it('marks the system block, the last tool and the last block of the newest message: three of the four allowed', () => {
    const body = buildAnthropicMessagesBody(ctx(), {
      model: 'claude-opus-5-5',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'ok', toolCalls: [{ id: 't1', name: 'a', args: {} }] },
        { role: 'tool', toolCallId: 't1', content: 'result' },
        { role: 'user', content: 'newest' },
      ],
      tools: [
        { name: 'a', description: 'A', parameters: { type: 'object' } },
        { name: 'b', description: 'B', parameters: { type: 'object' } },
      ],
    });
    expect(body['system']).toEqual([{ type: 'text', text: 'be brief', cache_control: { type: 'ephemeral' } }]);
    const tools = body['tools'] as Wire[];
    expect(tools[0]).not.toHaveProperty('cache_control');
    expect(tools[1]).toHaveProperty('cache_control', { type: 'ephemeral' });
    const messages = body['messages'] as { content: Wire[] }[];
    const newest = messages[messages.length - 1]?.content ?? [];
    expect(newest[newest.length - 1]).toMatchObject({ type: 'text', text: 'newest', cache_control: { type: 'ephemeral' } });
    expect(marked(body)).toBe(3);
    expect(marked(messages.slice(0, -1))).toBe(0);
  });

  it('uses fewer when a part is absent, and never marks a thinking block', () => {
    expect(marked(buildAnthropicMessagesBody(ctx(), hello))).toBe(1);
    const endsWithThinking = buildAnthropicMessagesBody(ctx(), {
      model: 'claude-opus-5-5',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: '', reasoning: { provider: 'anthropic', model: 'claude-opus-5-5', payload: { thinking: 'hm', signature: 's' } } },
      ],
    });
    expect(marked(endsWithThinking)).toBe(0);
  });

  it('does not change the messages the caller passed in', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }];
    buildAnthropicMessagesBody(ctx(), { model: 'm', messages });
    expect(JSON.stringify(messages)).not.toContain('cache_control');
  });
});

describe('more stream hardening', () => {
  it('gives an id-less tool call an id unique across turns (P-005)', async () => {
    const frames = [
      frame('message_start', { message: { usage: { input_tokens: 1 } } }),
      frame('content_block_start', { index: 0, content_block: { type: 'tool_use', name: 'a', input: {} } }),
      frame('content_block_stop', { index: 0 }),
      frame('message_delta', { delta: { stop_reason: 'tool_use' } }),
      frame('message_stop'),
    ];
    serve(frames);
    const idOf = async (): Promise<string> => {
      const end = (await collect(ctx())).find((e) => e.type === 'tool-call-end');
      return end?.type === 'tool-call-end' ? end.id : '';
    };
    const first = await idOf();
    const second = await idOf();
    expect(first).toMatch(/^call_0_[0-9a-f]{12}$/);
    expect(second).not.toBe(first);
  });

  it('marks a tool call the output limit cut as truncated (P-011)', async () => {
    serve([
      frame('message_start', { message: { usage: { input_tokens: 1 } } }),
      frame('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'write_file', input: {} } }),
      frame('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"path": "a.md", "content": "half of the' } }),
      frame('content_block_stop', { index: 0 }),
      frame('message_delta', { delta: { stop_reason: 'max_tokens' } }),
      frame('message_stop'),
    ]);
    const events = await collect(ctx());
    const end = events.find((e) => e.type === 'tool-call-end');
    expect(end).toMatchObject({ truncated: true });
    expect(end?.type === 'tool-call-end' && end.args).toBeUndefined();
    expect(finishes(events)).toEqual([{ type: 'finish', reason: 'length' }]);
  });

  it('decodes one plain JSON message through the same handlers as a stream (P-015)', async () => {
    server.setScript([{ text: 'All in one piece.', toolCalls: [{ id: 'toolu_x', name: 'read_file', args: { path: 'a' } }], plainJson: true, usage: { input: 9, output: 4 } }]);
    const events = await collect(ctx());
    expect(textOf(events)).toBe('All in one piece.');
    expect(events.find((e) => e.type === 'tool-call-end')).toMatchObject({ id: 'toolu_x', name: 'read_file', args: { path: 'a' } });
    expect(events.find((e) => e.type === 'usage')).toMatchObject({ input: 9, output: 4 });
    expect(finishes(events)).toEqual([{ type: 'finish', reason: 'tool-calls' }]);
  });

  it('ends a thinking runaway (P-085)', async () => {
    server.setScript([{ reasoning: 'round and round '.repeat(200), text: 'never', delayMs: 1 }]);
    const events = await collect(ctx(), { ...hello, runawayChars: 300 });
    const error = events[events.length - 2];
    expect(error?.type === 'error' && error.error.kind).toBe('timeout');
    expect(error?.type === 'error' && error.error.message.startsWith(RUNAWAY_PREFIX)).toBe(true);
    expect(events[events.length - 1]).toEqual({ type: 'finish', reason: 'error' });
    expect(textOf(events)).toBe('');
    await expect.poll(() => server.requests[0]?.clientDisconnected, WAIT).toBe(true);
    // With an answer under way the same amount of thinking is fine.
    server.setScript([{ reasoning: 'brief', text: 'answer' }]);
    expect(finishes(await collect(ctx(), { ...hello, runawayChars: 300 }))).toEqual([{ type: 'finish', reason: 'stop' }]);
  });
});
