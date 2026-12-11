import type { ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildOpenAiChatBody, openaiChatAdapter } from '../../src/providers/adapters/openaiChat';
import { ProviderFailure } from '../../src/providers/errors';
import type { AdapterContext, ChatRequest } from '../../src/providers/types';
import type { StreamEvent } from '../../src/shared/events';
import { PRESETS, providerFromPreset } from '../../src/shared/presets';
import { mapEffortDown, RUNTIME_REASONING, reasoningRequestFields } from '../../src/providers/reasoningMap';
import { RUNAWAY_PREFIX } from '../../src/providers/assembly';
import { THINK_RECLAIM_CHARS } from '../../src/providers/thinkTags';
import type { ChatMessage } from '../../src/shared/events';
import type { CompatFlags } from '../../src/shared/settings';
import corpus from '../fixtures/reasoningCorpus.json';
import { MOCK_TOOL_CALLS, MOCK_USAGE, sendSse, startMockLlmServer } from '../fixtures/mockLlmServer';
import type { MockLlmServer, SseFrame } from '../fixtures/mockLlmServer';

let server: MockLlmServer;

beforeEach(async () => {
  server = await startMockLlmServer();
});

afterEach(async () => {
  await server.close();
});

function ctx(compat: CompatFlags = {}, overrides: Partial<AdapterContext['config']> = {}, apiKey: string | null = 'sk-test'): AdapterContext {
  return {
    config: {
      id: 'mock',
      label: 'Mock',
      adapter: 'openai-chat',
      baseUrl: `${server.url}/v1`,
      auth: 'bearer',
      local: true,
      compat,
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
  for await (const event of openaiChatAdapter.stream(context, req, signal ?? new AbortController().signal)) events.push(event);
  return events;
}

function textOf(events: StreamEvent[]): string {
  return events.map((event) => (event.type === 'text-delta' ? event.text : '')).join('');
}

/** The text left on the page: every text piece, less what a retract took back, in order. */
function shownAfterRetracts(events: StreamEvent[]): string {
  let shown = '';
  for (const event of events) {
    if (event.type === 'text-delta') shown += event.text;
    else if (event.type === 'text-retract') shown = event.chars === undefined ? '' : shown.slice(0, Math.max(0, shown.length - event.chars));
  }
  return shown;
}

function finishes(events: StreamEvent[]): StreamEvent[] {
  return events.filter((event) => event.type === 'finish');
}

function chunk(delta: Record<string, unknown>, finishReason: string | null = null): SseFrame {
  return { data: { choices: [{ index: 0, delta, finish_reason: finishReason }] } };
}

/** Replies to every request with the given frames. */
function serve(frames: SseFrame[]): void {
  server.setScenario((_req, res: ServerResponse) => sendSse(res, frames));
}

function lastBody(): Record<string, unknown> {
  return server.requests[server.requests.length - 1]?.body as Record<string, unknown>;
}

describe('openaiChatAdapter.stream', () => {
  it('yields ordered text deltas and one finish', async () => {
    const events = await collect(ctx({ supportsUsageInStreaming: false }));
    expect(events).toEqual([
      { type: 'text-delta', text: 'You ' },
      { type: 'text-delta', text: 'said: ' },
      { type: 'text-delta', text: 'hello ' },
      { type: 'text-delta', text: 'there ' },
      { type: 'text-delta', text: 'world' },
      { type: 'finish', reason: 'stop' },
    ]);
    const request = server.requests[0];
    expect(request?.method).toBe('POST');
    expect(request?.path).toBe('/v1/chat/completions');
    expect(request?.headers['content-type']).toBe('application/json');
  });

  it('reassembles a tool call whose arguments are split across chunks', async () => {
    server.setScenario('tool-call');
    const events = await collect(ctx({ supportsUsageInStreaming: false }));
    const call = MOCK_TOOL_CALLS[0];
    expect(events[0]).toEqual({ type: 'tool-call-start', index: 0, id: call.id, name: call.name });
    const deltas = events.filter((event) => event.type === 'tool-call-delta');
    expect(deltas.length).toBeGreaterThan(2);
    expect(deltas.map((event) => event.argsText).join('')).toBe(JSON.stringify(call.args));
    expect(events.slice(-2)).toEqual([
      { type: 'tool-call-end', index: 0, id: call.id, name: call.name, args: call.args },
      { type: 'finish', reason: 'tool-calls' },
    ]);
    expect(events.filter((event) => event.type === 'tool-call-start')).toHaveLength(1);
  });

  it('keeps two interleaved parallel tool calls apart by index', async () => {
    server.setScenario('parallel-tool-calls');
    const events = await collect(ctx());
    expect(events.filter((event) => event.type === 'tool-call-start')).toEqual([
      { type: 'tool-call-start', index: 0, id: MOCK_TOOL_CALLS[0].id, name: MOCK_TOOL_CALLS[0].name },
      { type: 'tool-call-start', index: 1, id: MOCK_TOOL_CALLS[1].id, name: MOCK_TOOL_CALLS[1].name },
    ]);
    expect(events.filter((event) => event.type === 'tool-call-end')).toEqual([
      { type: 'tool-call-end', index: 0, id: MOCK_TOOL_CALLS[0].id, name: MOCK_TOOL_CALLS[0].name, args: MOCK_TOOL_CALLS[0].args },
      { type: 'tool-call-end', index: 1, id: MOCK_TOOL_CALLS[1].id, name: MOCK_TOOL_CALLS[1].name, args: MOCK_TOOL_CALLS[1].args },
    ]);
    for (const index of [0, 1]) {
      const joined = events
        .map((event) => (event.type === 'tool-call-delta' && event.index === index ? event.argsText : ''))
        .join('');
      expect(joined).toBe(JSON.stringify(MOCK_TOOL_CALLS[index === 0 ? 0 : 1].args));
    }
    expect(finishes(events)).toEqual([{ type: 'finish', reason: 'tool-calls' }]);
  });

  it('accepts a whole call in one chunk without ids and finish_reason "stop"', async () => {
    serve([
      chunk({ tool_calls: [{ index: 0, function: { name: 'a', arguments: '{"x":1}' } }] }),
      chunk({ tool_calls: [{ index: 1, function: { name: 'b', arguments: '' } }] }),
      chunk({}, 'stop'),
      { data: '[DONE]' },
    ]);
    const events = await collect(ctx());
    const idA = expect.stringMatching(/^call_0_[0-9a-f]{12}$/) as unknown as string;
    const idB = expect.stringMatching(/^call_1_[0-9a-f]{12}$/) as unknown as string;
    expect(events).toEqual([
      { type: 'tool-call-start', index: 0, id: idA, name: 'a' },
      { type: 'tool-call-delta', index: 0, argsText: '{"x":1}' },
      { type: 'tool-call-start', index: 1, id: idB, name: 'b' },
      { type: 'tool-call-end', index: 0, id: idA, name: 'a', args: { x: 1 } },
      { type: 'tool-call-end', index: 1, id: idB, name: 'b', args: {} },
      { type: 'finish', reason: 'tool-calls' },
    ]);
    // The id a call starts with is the id it ends with.
    const ids = events.flatMap((e) => (e.type === 'tool-call-start' || e.type === 'tool-call-end' ? [`${String(e.index)}:${e.id}`] : []));
    expect(new Set(ids).size).toBe(2);
  });

  it('separates index-less calls by id and accepts object arguments', async () => {
    serve([
      chunk({ tool_calls: [{ id: 'x1', function: { name: 'a', arguments: { q: 'one' } } }] }),
      chunk({ tool_calls: [{ id: 'x2', function: { name: 'b', arguments: '{"q":' } }] }),
      chunk({ tool_calls: [{ function: { arguments: '"two"}' } }] }),
    ]);
    const events = await collect(ctx());
    expect(events.filter((event) => event.type === 'tool-call-end')).toEqual([
      { type: 'tool-call-end', index: 0, id: 'x1', name: 'a', args: { q: 'one' } },
      { type: 'tool-call-end', index: 1, id: 'x2', name: 'b', args: { q: 'two' } },
    ]);
    // No finish_reason and no [DONE]: the calls are still closed and reported.
    expect(finishes(events)).toEqual([{ type: 'finish', reason: 'tool-calls' }]);
  });

  it('reports invalid argument JSON as argsError', async () => {
    serve([
      chunk({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'a', arguments: '{"x":' } }] }),
      chunk({}, 'tool_calls'),
      { data: '[DONE]' },
    ]);
    const end = (await collect(ctx())).find((event) => event.type === 'tool-call-end');
    expect(end).toMatchObject({ index: 0, id: 'c1', name: 'a' });
    expect(end && 'args' in end).toBe(false);
    expect(end?.type === 'tool-call-end' && typeof end.argsError).toBe('string');
  });

  it('handles the legacy function_call delta', async () => {
    serve([
      chunk({ function_call: { name: 'old', arguments: '{"a"' } }),
      chunk({ function_call: { arguments: ':true}' } }),
      chunk({}, 'function_call'),
    ]);
    const events = await collect(ctx());
    expect(events.find((event) => event.type === 'tool-call-end')).toEqual({
      type: 'tool-call-end',
      index: 0,
      id: expect.stringMatching(/^call_0_[0-9a-f]{12}$/) as unknown as string,
      name: 'old',
      args: { a: true },
    });
    expect(finishes(events)).toEqual([{ type: 'finish', reason: 'tool-calls' }]);
  });

  it('emits usage from the final usage chunk', async () => {
    const events = await collect(ctx());
    expect(lastBody()['stream_options']).toEqual({ include_usage: true });
    expect(events.slice(-2)).toEqual([
      { type: 'usage', input: MOCK_USAGE.input, cachedInput: MOCK_USAGE.cachedInput, output: MOCK_USAGE.output },
      { type: 'finish', reason: 'stop' },
    ]);
  });

  it('emits usage once when the server repeats running totals', async () => {
    serve([
      { data: { choices: [{ delta: { content: 'a' } }], usage: { prompt_tokens: 5, completion_tokens: 1 } } },
      { data: { choices: [{ delta: { content: 'b' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } } },
    ]);
    const events = await collect(ctx());
    expect(events.filter((event) => event.type === 'usage')).toEqual([{ type: 'usage', input: 5, output: 2 }]);
  });

  it('emits reasoning deltas and one reasoning-end before the text', async () => {
    server.setScenario('reasoning');
    const events = await collect(ctx({ supportsUsageInStreaming: false }));
    expect(events.slice(0, 4)).toEqual([
      { type: 'reasoning-delta', text: 'Let me ' },
      { type: 'reasoning-delta', text: 'think.' },
      { type: 'reasoning-end' },
      { type: 'text-delta', text: 'You ' },
    ]);
    expect(events.filter((event) => event.type === 'reasoning-end')).toHaveLength(1);
  });

  it('reads reasoning from both field names whatever the preset says (P-006)', async () => {
    // The field name changes with the server version; a preset pinned to one name must not lose the reasoning.
    for (const sent of ['reasoning', 'reasoning_content'] as const) {
      server.setScenario({ name: 'reasoning', reasoningField: sent });
      for (const preset of [undefined, 'reasoning', 'reasoning_content'] as const) {
        const events = await collect(ctx(preset === undefined ? {} : { reasoningField: preset }));
        expect(events.filter((event) => event.type === 'reasoning-delta'), `${sent} read with preset ${String(preset)}`).toHaveLength(2);
        expect(textOf(events)).toBe('You said: hello there world');
      }
    }
  });

  it('tries the field the preset names first when a chunk carries both', async () => {
    serve([
      chunk({ reasoning: 'from reasoning', reasoning_content: 'from reasoning_content' }),
      chunk({ content: 'ok' }, 'stop'),
      { data: '[DONE]' },
    ]);
    const read = async (compat: CompatFlags): Promise<string> =>
      (await collect(ctx(compat))).map((e) => (e.type === 'reasoning-delta' ? e.text : '')).join('');
    expect(await read({ reasoningField: 'reasoning' })).toBe('from reasoning');
    expect(await read({ reasoningField: 'reasoning_content' })).toBe('from reasoning_content');
  });

  it('closes reasoning before a tool call and when the stream finishes without text', async () => {
    serve([
      chunk({ reasoning_content: 'hm' }),
      chunk({ tool_calls: [{ index: 0, id: 'c', function: { name: 'a', arguments: '{}' } }] }),
      chunk({}, 'tool_calls'),
    ]);
    expect((await collect(ctx())).map((event) => event.type)).toEqual([
      'reasoning-delta',
      'reasoning-end',
      'tool-call-start',
      'tool-call-delta',
      'tool-call-end',
      'finish',
    ]);
    serve([chunk({ reasoning: 'only thinking' }), chunk({}, 'length')]);
    expect(await collect(ctx())).toEqual([
      { type: 'reasoning-delta', text: 'only thinking' },
      { type: 'reasoning-end' },
      { type: 'finish', reason: 'length' },
    ]);
  });

  it('maps finish reasons', async () => {
    const cases: [string, string][] = [
      ['stop', 'stop'],
      ['length', 'length'],
      ['content_filter', 'content-filter'],
      ['something_new', 'stop'],
    ];
    for (const [raw, mapped] of cases) {
      serve([chunk({ content: 'x' }), chunk({}, raw), { data: '[DONE]' }]);
      expect(finishes(await collect(ctx())), raw).toEqual([{ type: 'finish', reason: mapped }]);
    }
  });

  it('accepts a non-streamed JSON completion', async () => {
    server.setScenario((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'whole' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        }),
      );
    });
    expect(await collect(ctx())).toEqual([
      { type: 'text-delta', text: 'whole' },
      { type: 'usage', input: 2, output: 1 },
      { type: 'finish', reason: 'stop' },
    ]);
  });

  it('aborts a slow stream promptly and the server sees the disconnect', async () => {
    server.setScenario({ name: 'slow', delayMs: 50, text: 'one two three four five six seven eight nine ten eleven twelve' });
    const controller = new AbortController();
    const events: StreamEvent[] = [];
    let abortedAt = 0;
    for await (const event of openaiChatAdapter.stream(ctx(), hello, controller.signal)) {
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
    await expect.poll(() => server.requests[0]?.clientDisconnected, { timeout: 1000 }).toBe(true);
  });

  it('aborts a stalled stream and a signal that is already aborted', async () => {
    server.setScenario('stall');
    const controller = new AbortController();
    const started = performance.now();
    setTimeout(() => controller.abort(), 60);
    const events = await collect(ctx(), hello, controller.signal);
    expect(performance.now() - started).toBeLessThan(260);
    expect(textOf(events)).toBe('You said: hello there world');
    expect(events[events.length - 1]).toEqual({ type: 'finish', reason: 'aborted' });
    expect(events.some((event) => event.type === 'error')).toBe(false);
    await expect.poll(() => server.requests[0]?.clientDisconnected, { timeout: 1000 }).toBe(true);

    const before = AbortSignal.abort();
    expect(await collect(ctx(), hello, before)).toEqual([{ type: 'finish', reason: 'aborted' }]);
  });

  it('classifies HTTP failures', async () => {
    const cases: { status: number; body?: unknown; headers?: Record<string, string>; kind: string; retryAfterMs?: number }[] = [
      { status: 401, body: { error: { message: 'Incorrect API key provided' } }, kind: 'auth' },
      { status: 402, body: { error: { message: 'Payment required' } }, kind: 'billing' },
      { status: 404, body: { error: { message: 'model "nope" not found' } }, kind: 'model_not_found' },
      { status: 429, headers: { 'retry-after': '3' }, kind: 'rate_limit', retryAfterMs: 3000 },
      { status: 429, body: { error: { code: 'insufficient_quota', message: 'quota' } }, kind: 'billing' },
      { status: 500, kind: 'server_error' },
      { status: 529, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, kind: 'overloaded' },
      { status: 400, body: { error: { code: 'context_length_exceeded', message: 'too long' } }, kind: 'context_overflow' },
      { status: 400, body: { error: { message: 'bad field' } }, kind: 'bad_request' },
    ];
    for (const testCase of cases) {
      server.setScenario({ name: 'http-error', status: testCase.status, body: testCase.body, headers: testCase.headers });
      const events = await collect(ctx());
      expect(events, String(testCase.status)).toHaveLength(2);
      const [first, second] = events;
      expect(first?.type).toBe('error');
      if (first?.type !== 'error') continue;
      expect(first.error.kind, String(testCase.status)).toBe(testCase.kind);
      expect(first.error.status).toBe(testCase.status);
      expect(first.error.retryAfterMs).toBe(testCase.retryAfterMs);
      expect(first.error.message).toContain(String(testCase.status));
      expect(second).toEqual({ type: 'finish', reason: 'error' });
    }
  });

  it('reads Retry-After given as an HTTP date', async () => {
    const at = new Date(Date.now() + 60_000).toUTCString();
    server.setScenario({ name: 'http-error', status: 429, headers: { 'retry-after': at } });
    const [first] = await collect(ctx());
    expect(first?.type).toBe('error');
    if (first?.type !== 'error') return;
    expect(first.error.retryAfterMs).toBeGreaterThan(50_000);
    expect(first.error.retryAfterMs).toBeLessThanOrEqual(60_000);
  });

  it('turns a mid-stream error payload into an error event', async () => {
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

  it('reports a stream that closes cleanly before any finish_reason or [DONE] as a network error', async () => {
    serve([chunk({ content: 'partial ' }), chunk({ content: 'ans' })]);
    expect(await collect(ctx())).toEqual([
      { type: 'text-delta', text: 'partial ' },
      { type: 'text-delta', text: 'ans' },
      { type: 'error', error: { kind: 'network', message: 'The stream ended before the response was complete.' } },
      { type: 'finish', reason: 'error' },
    ]);
  });

  it('reports a 200 answer that is not an OpenAI stream as an error, not an empty reply', async () => {
    server.setScenario((_req, res: ServerResponse) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body>Sign in to the network</body></html>');
    });
    expect(await collect(ctx())).toEqual([
      { type: 'error', error: { kind: 'network', message: 'The stream ended before the response was complete.' } },
      { type: 'finish', reason: 'error' },
    ]);
  });

  it('still accepts [DONE] without a finish_reason and a finish_reason without [DONE]', async () => {
    serve([chunk({ content: 'a' }), { data: '[DONE]' }]);
    expect(await collect(ctx())).toEqual([
      { type: 'text-delta', text: 'a' },
      { type: 'finish', reason: 'stop' },
    ]);
    serve([chunk({ content: 'b' }), chunk({}, 'stop')]);
    expect(await collect(ctx())).toEqual([
      { type: 'text-delta', text: 'b' },
      { type: 'finish', reason: 'stop' },
    ]);
  });

  it('separates parallel calls that all arrive with index 0 by their ids', async () => {
    serve([
      chunk({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'a', arguments: '{"x":1}' } }] }),
      chunk({ tool_calls: [{ index: 0, id: 'c2', function: { name: 'b', arguments: '{"y":' } }] }),
      // An id-less continuation on the reused index belongs to the latest call there.
      chunk({ tool_calls: [{ index: 0, function: { arguments: '2}' } }] }),
      chunk({ tool_calls: [{ index: 0, id: 'c3', function: { name: 'c', arguments: '{}' } }] }),
      chunk({}, 'tool_calls'),
      { data: '[DONE]' },
    ]);
    const events = await collect(ctx());
    expect(events.filter((event) => event.type === 'tool-call-end')).toEqual([
      { type: 'tool-call-end', index: 0, id: 'c1', name: 'a', args: { x: 1 } },
      { type: 'tool-call-end', index: 1, id: 'c2', name: 'b', args: { y: 2 } },
      { type: 'tool-call-end', index: 2, id: 'c3', name: 'c', args: {} },
    ]);
    expect(finishes(events)).toEqual([{ type: 'finish', reason: 'tool-calls' }]);
  });

  it('keeps one call together when the server repeats its id on every fragment', async () => {
    serve([
      chunk({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'a', arguments: '{"x":' } }] }),
      chunk({ tool_calls: [{ index: 0, id: 'c1', function: { arguments: '1}' } }] }),
      chunk({}, 'tool_calls'),
      { data: '[DONE]' },
    ]);
    const events = await collect(ctx());
    expect(events.filter((event) => event.type === 'tool-call-end')).toEqual([
      { type: 'tool-call-end', index: 0, id: 'c1', name: 'a', args: { x: 1 } },
    ]);
  });

  it('reports a refused connection as a network error', async () => {
    const url = server.url;
    await server.close();
    const events = await collect(ctx({}, { baseUrl: `${url}/v1` }));
    expect(events).toHaveLength(2);
    expect(events[0]?.type === 'error' && events[0].error.kind).toBe('network');
    expect(events[1]).toEqual({ type: 'finish', reason: 'error' });
  });

  it('never throws when the injected fetch throws something odd', async () => {
    const context: AdapterContext = { ...ctx(), fetch: () => Promise.reject(new Error('boom')) };
    expect(await collect(context)).toEqual([
      { type: 'error', error: { kind: 'unknown', message: 'boom' } },
      { type: 'finish', reason: 'error' },
    ]);
  });
});

describe('openaiChatAdapter request shape', () => {
  const tools = [{ name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: {} } }];

  it('sends the auth header for each auth kind', async () => {
    await collect(ctx());
    expect(server.requests[0]?.headers['authorization']).toBe('Bearer sk-test');
    await collect(ctx({}, { auth: 'x-api-key' }));
    expect(server.requests[1]?.headers['x-api-key']).toBe('sk-test');
    expect(server.requests[1]?.headers['authorization']).toBeUndefined();
    await collect(ctx({}, { auth: 'none' }));
    expect(server.requests[2]?.headers['authorization']).toBeUndefined();
    expect(server.requests[2]?.headers['x-api-key']).toBeUndefined();
    await collect(ctx({}, { auth: 'bearer' }, null));
    expect(server.requests[3]?.headers['authorization']).toBeUndefined();
  });

  it('tolerates a trailing slash on the base URL', async () => {
    await collect(ctx({}, { baseUrl: `${server.url}/v1/` }));
    expect(server.requests[0]?.path).toBe('/v1/chat/completions');
  });

  it('uses the defaults when no compat flag is set', async () => {
    await collect(ctx(), {
      model: 'm1',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ],
      tools,
      toolChoice: 'required',
      maxOutputTokens: 256,
      temperature: 0.2,
    });
    expect(lastBody()).toEqual({
      model: 'm1',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ],
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 256,
      temperature: 0.2,
      tools: [{ type: 'function', function: { name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: {} } } }],
      tool_choice: 'required',
    });
  });

  it('honours each compat flag', () => {
    const req: ChatRequest = {
      model: 'm1',
      messages: [
        { role: 'system', content: 's' },
        { role: 'user', content: 'u' },
      ],
      tools,
      toolChoice: 'auto',
      maxOutputTokens: 99,
    };
    const body = (compat: CompatFlags): Record<string, unknown> => buildOpenAiChatBody(ctx(compat), req);

    expect(body({ maxTokensField: 'max_completion_tokens' })).toMatchObject({ max_completion_tokens: 99 });
    expect(body({ maxTokensField: 'max_completion_tokens' })).not.toHaveProperty('max_tokens');
    expect(body({ maxTokensField: 'max_tokens' })).toMatchObject({ max_tokens: 99 });

    expect(body({ supportsUsageInStreaming: false })).not.toHaveProperty('stream_options');
    expect(body({ supportsUsageInStreaming: true })).toMatchObject({ stream_options: { include_usage: true } });

    expect((body({ supportsDeveloperRole: true })['messages'] as { role: string }[])[0]?.role).toBe('developer');
    expect((body({ supportsDeveloperRole: false })['messages'] as { role: string }[])[0]?.role).toBe('system');

    expect(body({ supportsToolChoice: false })).not.toHaveProperty('tool_choice');
    expect(body({ supportsToolChoice: false })).toHaveProperty('tools');
    expect(body({ supportsToolChoice: true })).toMatchObject({ tool_choice: 'auto' });

    expect(body({})).not.toHaveProperty('parallel_tool_calls');
    expect(body({ parallelToolCalls: false })).not.toHaveProperty('parallel_tool_calls');
    expect(body({ parallelToolCalls: true })).toMatchObject({ parallel_tool_calls: true });
  });

  it('omits optional fields that were not requested', () => {
    const body = buildOpenAiChatBody(ctx({ parallelToolCalls: true }), hello);
    expect(Object.keys(body).sort()).toEqual(['messages', 'model', 'stream', 'stream_options']);
  });

  it('converts assistant tool calls and tool results', () => {
    const body = buildOpenAiChatBody(ctx(), {
      model: 'm1',
      messages: [
        { role: 'user', content: 'weather?' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'c1', name: 'get_weather', args: { city: 'Paris' } }],
          reasoning: { provider: 'mock', model: 'm1', payload: { secret: true } },
        },
        { role: 'tool', content: '{"temp":20}', toolCallId: 'c1' },
        { role: 'assistant', content: 'It is 20 degrees.' },
      ],
    });
    expect(body['messages']).toEqual([
      { role: 'user', content: 'weather?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: '{"temp":20}' },
      { role: 'assistant', content: 'It is 20 degrees.' },
    ]);
  });
});

describe('openaiChatAdapter.listModels', () => {
  it('lists models with the context length when the server reports one', async () => {
    expect(await openaiChatAdapter.listModels(ctx())).toEqual([
      { id: 'mock-model', contextLength: 131072 },
      { id: 'mock-small' },
    ]);
    expect(server.requests[0]).toMatchObject({ method: 'GET', path: '/v1/models' });
    expect(server.requests[0]?.headers['authorization']).toBe('Bearer sk-test');
  });

  it('reads the context length from other common field names', async () => {
    server.setScenario((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'a', context_window: 8192 },
            { id: 'b', max_model_len: 32768 },
            { id: 'c', context_length: null },
            { nope: true },
          ],
        }),
      );
    });
    expect(await openaiChatAdapter.listModels(ctx())).toEqual([
      { id: 'a', contextLength: 8192 },
      { id: 'b', contextLength: 32768 },
      { id: 'c' },
    ]);
  });

  it('throws a ProviderFailure carrying the classified error', async () => {
    server.setScenario({ name: 'http-error', status: 401, body: { error: { message: 'bad key' } } });
    const failure = await openaiChatAdapter.listModels(ctx()).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(ProviderFailure);
    expect(failure).toMatchObject({ kind: 'auth', status: 401, detail: { kind: 'auth', status: 401, message: 'HTTP 401: bad key' } });

    const url = server.url;
    await server.close();
    const refused = await openaiChatAdapter.listModels(ctx({}, { baseUrl: `${url}/v1` })).catch((err: unknown) => err);
    expect(refused).toMatchObject({ kind: 'network' });
  });
});

describe('stream hardening', () => {
  const reasoningOf = (events: StreamEvent[]): string => events.map((e) => (e.type === 'reasoning-delta' ? e.text : '')).join('');
  const callEnds = (events: StreamEvent[]): Extract<StreamEvent, { type: 'tool-call-end' }>[] => events.filter((e) => e.type === 'tool-call-end');

  it.each(['before-headers', 'mid-stream'] as const)(
    'Stop reaches a server that holds the socket open (%s): it sees the disconnect within 200 ms (P-004)',
    async (hang) => {
      server.setScript([{ text: 'some text first', hang }]);
      const abort = new AbortController();
      const events: StreamEvent[] = [];
      const done = (async () => {
        for await (const event of openaiChatAdapter.stream(ctx(), hello, abort.signal)) events.push(event);
      })();
      await expect.poll(() => server.requests.length, { timeout: 1_000 }).toBe(1);
      if (hang === 'mid-stream') await expect.poll(() => events.length, { timeout: 1_000 }).toBeGreaterThan(0);
      const stopped = Date.now();
      abort.abort();
      await done;
      expect(Date.now() - stopped).toBeLessThan(200);
      await expect.poll(() => server.requests[0]?.clientDisconnected, { timeout: 200, interval: 5 }).toBe(true);
      expect(Date.now() - stopped).toBeLessThan(200);
      expect(events[events.length - 1]).toEqual({ type: 'finish', reason: 'aborted' });
      expect(finishes(events)).toHaveLength(1);
    },
  );

  it('gives an id-less tool call an id that differs from turn to turn (P-005)', async () => {
    server.setScript([{ toolCalls: [{ id: null, name: 'read_file', args: { path: 'a.txt' } }], repeat: 2 }]);
    const first = callEnds(await collect(ctx()));
    const second = callEnds(await collect(ctx()));
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0]?.id).toMatch(/^call_0_[0-9a-f]{12}$/);
    expect(second[0]?.id).toMatch(/^call_0_[0-9a-f]{12}$/);
    // The same id every turn would let a later repair pair a result with a call from another turn.
    expect(first[0]?.id).not.toBe(second[0]?.id);
  });

  it('keeps the id a server did send', async () => {
    server.setScript([{ toolCalls: [{ id: 'call_from_server', name: 'read_file', args: {} }] }]);
    expect(callEnds(await collect(ctx()))[0]?.id).toBe('call_from_server');
  });

  it('routes inline think tags to reasoning (P-007)', async () => {
    const thought = (corpus as { sentences: string[] }).sentences.slice(0, 12).join(' ');
    server.setScript([{ text: `<think>${thought}</think>The answer is 4.` }]);
    const events = await collect(ctx());
    expect(reasoningOf(events)).toBe(thought);
    expect(textOf(events)).toBe('The answer is 4.');
    expect(events.filter((e) => e.type === 'reasoning-end')).toHaveLength(1);
    const kinds = events.map((e) => e.type);
    expect(kinds.lastIndexOf('reasoning-delta')).toBeLessThan(kinds.indexOf('text-delta'));
  });

  it('turns "reasoning…</think>answer" into reasoning for a model family whose template opens the block (P-008)', async () => {
    const thought = 'The user wants a sum. Two plus two is four.';
    server.setScript([{ text: `${thought}</think>It is 4.`, repeat: 3 }]);
    const family: ChatRequest = { ...hello, model: 'deepseek-r1:14b' };
    const events = await collect(ctx(), family);
    expect(reasoningOf(events)).toBe(thought);
    expect(textOf(events)).toBe('It is 4.');
    // Nothing of the thought was ever shown as the answer: the first text event comes after all the reasoning.
    const kinds = events.map((e) => e.type);
    expect(kinds.indexOf('text-delta')).toBeGreaterThan(kinds.lastIndexOf('reasoning-delta'));

    // With thinking switched off the reply is not held back.
    const off = await collect(ctx(), { ...family, thinking: 'off' });
    expect(textOf(off)).toContain('The user wants a sum.');

    // Any other model streams at once. When the tag arrives, what was shown is taken back and said again as reasoning.
    const other = await collect(ctx(), { ...hello, model: 'llama3.2' });
    const retracts = other.filter((e) => e.type === 'text-retract');
    expect(retracts).toHaveLength(1);
    const kindsOther = other.map((e) => e.type);
    const at = kindsOther.indexOf('text-retract');
    // Some of the thought really was shown as the answer before the tag came.
    const shownBefore = other.slice(0, at).map((e) => (e.type === 'text-delta' ? e.text : '')).join('');
    expect(shownBefore.length).toBeGreaterThan(0);
    expect(thought.startsWith(shownBefore)).toBe(true);
    // Exactly that much is taken back, and all of the thought is then reasoning.
    expect(retracts[0]).toEqual({ type: 'text-retract', reason: 'retry', chars: shownBefore.length });
    expect(reasoningOf(other)).toBe(thought);
    expect(kindsOther.indexOf('reasoning-delta')).toBeGreaterThan(at);
    // What stays on the page is the answer alone.
    expect(shownAfterRetracts(other)).toBe('It is 4.');
    expect(textOf(other)).not.toContain('</think>');
  });

  it('a stray closing tag takes nothing back once the server has separated reasoning itself, or after a tool call (P-008)', async () => {
    serve([chunk({ reasoning_content: 'Thinking apart.' }), chunk({ content: 'An answer with a stray' }), chunk({ content: '</think> tag.' }), chunk({}, 'stop')]);
    const separated = await collect(ctx());
    expect(separated.filter((e) => e.type === 'text-retract')).toEqual([]);
    expect(textOf(separated)).toBe('An answer with a stray tag.');
    expect(reasoningOf(separated)).toBe('Thinking apart.');

    // A second closing tag, after one reclaim, is ordinary text: nothing is taken back twice.
    serve([chunk({ content: 'thought one' }), chunk({ content: '</think>answer' }), chunk({ content: ' and </think> more' }), chunk({}, 'stop')]);
    const twice = await collect(ctx());
    expect(twice.filter((e) => e.type === 'text-retract')).toEqual([{ type: 'text-retract', reason: 'retry', chars: 'thought one'.length }]);
    expect(reasoningOf(twice)).toBe('thought one');
    expect(shownAfterRetracts(twice)).toBe('answer and </think> more');
  });

  it('holds back at most THINK_RECLAIM_CHARS characters, and releases a plain answer in full', async () => {
    expect(THINK_RECLAIM_CHARS).toBe(6_000);
    const family: ChatRequest = { ...hello, model: 'qwq-32b' };
    server.setScript([{ text: 'A short plain answer.' }, { text: 'word '.repeat(2_000) }]);
    const short = await collect(ctx(), family);
    expect(textOf(short)).toBe('A short plain answer.');
    expect(reasoningOf(short)).toBe('');
    const long = await collect(ctx(), family);
    expect(textOf(long)).toBe('word '.repeat(2_000));
    // The first text event is the released buffer, just over the limit; the rest streams normally.
    const firstText = long.find((e) => e.type === 'text-delta');
    expect(firstText?.type === 'text-delta' && firstText.text.length).toBeGreaterThan(THINK_RECLAIM_CHARS);
    expect(firstText?.type === 'text-delta' && firstText.text.length).toBeLessThan(THINK_RECLAIM_CHARS + 50);
  });

  it('releases held text when the server sends reasoning in its own field', async () => {
    server.setScript([{ reasoning: 'thinking separately', text: 'Plain answer.' }]);
    const events = await collect(ctx(), { ...hello, model: 'deepseek-r1' });
    expect(reasoningOf(events)).toBe('thinking separately');
    expect(textOf(events)).toBe('Plain answer.');
  });

  it('marks arguments that stop inside a string as truncated even when the server says "stop" (P-011)', async () => {
    const args = JSON.stringify({ path: 'report.md', content: 'x'.repeat(200) });
    server.setScript([{ toolCalls: [{ name: 'write_file', args, cutArgsAt: 120 }], finish: 'stop' }]);
    const call = callEnds(await collect(ctx()))[0];
    expect(call?.truncated).toBe(true);
    expect(call?.argsError).toBeDefined();
    expect(call?.args).toBeUndefined();
  });

  it('marks the call the output limit ended on, and judges earlier calls on their own', async () => {
    server.setScript([
      {
        toolCalls: [
          { name: 'read_file', args: { path: 'a' } },
          { name: 'write_file', args: { path: 'b', content: 'long' }, cutArgsAt: 9 },
        ],
        finish: 'length',
      },
      { toolCalls: [{ name: 'read_file', args: '{"path": [1, 2' }], finish: 'tool_calls' },
      { toolCalls: [{ name: 'read_file', args: '{"path": nope}' }], finish: 'tool_calls' },
    ]);
    const cut = callEnds(await collect(ctx()));
    expect(cut[0]).toMatchObject({ name: 'read_file', args: { path: 'a' } });
    expect(cut[0]?.truncated).toBeUndefined();
    expect(cut[1]).toMatchObject({ name: 'write_file', truncated: true });
    expect(cut[1]?.args).toBeUndefined();
    // An open bracket at the end of input is a cut, whatever the finish reason says.
    expect(callEnds(await collect(ctx()))[0]).toMatchObject({ truncated: true });
    // Closed but wrong is malformed, not cut.
    const malformed = callEnds(await collect(ctx()))[0];
    expect(malformed?.argsError).toBeDefined();
    expect(malformed?.truncated).toBeUndefined();
  });

  it('starts every call to stream() clean: a failed attempt leaves nothing behind (P-013)', async () => {
    server.setScript([
      // Attempt one: text, a think block left open, and a call that dies in the middle of its arguments.
      { text: 'partial <think>unfinished', toolCalls: [{ id: null, name: 'write_file', args: { path: 'a.txt', content: 'first attempt' } }], disconnectAfterFrames: 9 },
      { text: 'clean', toolCalls: [{ id: null, name: 'write_file', args: { path: 'a.txt', content: 'second attempt' } }] },
    ]);
    const context = ctx();
    const failed = await collect(context);
    expect(failed[failed.length - 1]).toEqual({ type: 'finish', reason: 'error' });
    const second = await collect(context);
    expect(textOf(second)).toBe('clean');
    expect(reasoningOf(second)).toBe('');
    const calls = callEnds(second);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual({ path: 'a.txt', content: 'second attempt' });
    expect(calls[0]?.index).toBe(0);
    const raw = second.map((e) => (e.type === 'tool-call-delta' ? e.argsText : '')).join('');
    expect(raw).toBe(JSON.stringify({ path: 'a.txt', content: 'second attempt' }));
  });

  it('decodes one plain JSON body through the same assembler as a stream (P-015)', async () => {
    const step = {
      reasoning: 'separate reasoning',
      text: '<think>inline thought</think>Done.',
      toolCalls: [{ id: null, name: 'read_file', args: { path: 'a.txt' } }],
      usage: { input: 21, output: 9 },
    };
    server.setScript([{ ...step, plainJson: true }, step]);
    const plain = await collect(ctx());
    const streamed = await collect(ctx());
    const summary = (events: StreamEvent[]): unknown => ({
      text: textOf(events),
      reasoning: reasoningOf(events),
      calls: callEnds(events).map((c) => ({ name: c.name, args: c.args, id: /^call_0_[0-9a-f]{12}$/.test(c.id) })),
      usage: events.find((e) => e.type === 'usage'),
      finish: finishes(events),
    });
    expect(summary(plain)).toEqual(summary(streamed));
    expect(summary(plain)).toMatchObject({
      text: 'Done.',
      reasoning: 'separate reasoninginline thought',
      calls: [{ name: 'read_file', args: { path: 'a.txt' }, id: true }],
      finish: [{ type: 'finish', reason: 'tool-calls' }],
    });
    expect((server.requests[0]?.body as { stream?: boolean }).stream).toBe(true);
  });

  it('reports the reasoning tokens a server counts', async () => {
    serve([
      chunk({ content: 'ok' }, 'stop'),
      { data: { choices: [], usage: { prompt_tokens: 10, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 44 } } } },
      { data: '[DONE]' },
    ]);
    expect((await collect(ctx())).find((e) => e.type === 'usage')).toEqual({ type: 'usage', input: 10, output: 50, reasoning: 44 });
  });

  it('ends a thinking runaway: reasoning past the limit with nothing said (P-085)', async () => {
    const sentences = (corpus as { sentences: string[] }).sentences;
    const endless = sentences.join(' ');
    expect(endless.length).toBeGreaterThan(3_000);
    server.setScript([{ reasoning: endless, text: 'never reached', delayMs: 1 }]);
    const events = await collect(ctx(), { ...hello, runawayChars: 400 });
    const types = events.map((e) => e.type);
    expect(types.slice(-2)).toEqual(['error', 'finish']);
    const error = events[events.length - 2];
    expect(error?.type === 'error' && error.error.kind).toBe('timeout');
    expect(error?.type === 'error' && error.error.message.startsWith(RUNAWAY_PREFIX)).toBe(true);
    expect(events[events.length - 1]).toEqual({ type: 'finish', reason: 'error' });
    expect(textOf(events)).toBe('');
    // The request was ended, not read to its end.
    expect(reasoningOf(events).length).toBeLessThan(endless.length);
    await expect.poll(() => server.requests[0]?.clientDisconnected, { timeout: 1_000 }).toBe(true);
  });

  it('does not call it a runaway once an answer or a tool call has started, or without a limit', async () => {
    const long = 'thinking '.repeat(200);
    server.setScript([
      { reasoning: 'short', text: 'answer', repeat: 1 },
      { reasoning: long, text: 'answer' },
      { text: 'A', reasoning: undefined, toolCalls: [{ name: 't', args: {} }] },
    ]);
    expect(finishes(await collect(ctx(), { ...hello, runawayChars: 400 }))).toEqual([{ type: 'finish', reason: 'stop' }]);
    expect(finishes(await collect(ctx(), hello))).toEqual([{ type: 'finish', reason: 'stop' }]);
    expect(finishes(await collect(ctx(), { ...hello, runawayChars: 1 }))).toEqual([{ type: 'finish', reason: 'tool-calls' }]);
    // Inline thinking counts too.
    server.setScript([{ text: `<think>${long}`, delayMs: 1 }]);
    const inline = await collect(ctx(), { ...hello, runawayChars: 400 });
    expect(inline[inline.length - 2]).toMatchObject({ type: 'error', error: { kind: 'timeout' } });
  });
});

describe('request body rules', () => {
  const tools = [{ name: 't', description: 'd', parameters: { type: 'object' } }];
  const full: ChatRequest = {
    model: 'some-model',
    messages: [{ role: 'user', content: 'hi' }],
    maxOutputTokens: 1024,
    tools,
    toolChoice: 'auto',
    thinking: 'on',
    effort: 'xhigh',
  };
  const config = (presetId: string): AdapterContext => ({ config: providerFromPreset(presetId), apiKey: 'k' });

  it('always sends the reply cap under the provider\'s own field name (P-016)', () => {
    expect(buildOpenAiChatBody(config('ollama'), full)).toMatchObject({ max_tokens: 1024 });
    expect(buildOpenAiChatBody(config('openai'), full)).toMatchObject({ max_completion_tokens: 1024 });
    expect(buildOpenAiChatBody(config('openai'), full)).not.toHaveProperty('max_tokens');
    for (const preset of PRESETS.filter((p) => p.adapter === 'openai-chat' && p.baseUrl !== '')) {
      const body = buildOpenAiChatBody(config(preset.id), full);
      expect(body[preset.compat.maxTokensField ?? 'max_tokens'], preset.id).toBe(1024);
    }
  });

  it('sends top_p wherever it was given, and top_k only to a local server (P-338)', () => {
    const sampled: ChatRequest = { ...full, temperature: 0.6, topP: 0.95, topK: 20 };
    for (const preset of PRESETS.filter((p) => p.adapter === 'openai-chat' && p.baseUrl !== '')) {
      const body = buildOpenAiChatBody(config(preset.id), sampled);
      expect(body['top_p'], preset.id).toBe(0.95);
      expect(body['temperature'], preset.id).toBe(0.6);
      expect(body['top_k'], preset.id).toBe(preset.local ? 20 : undefined);
    }
    // Not given, not sent: the server's own defaults stand.
    const plain = buildOpenAiChatBody(config('llamacpp'), full);
    expect(plain).not.toHaveProperty('top_p');
    expect(plain).not.toHaveProperty('top_k');
    // What a server refused before stays out, as for every other field.
    const base = config('llamacpp');
    const learned: AdapterContext = { ...base, config: { ...base.config, learned: { 'some-model': { drop: ['top_k'] } } } };
    expect(buildOpenAiChatBody(learned, sampled)).toMatchObject({ top_p: 0.95 });
    expect(buildOpenAiChatBody(learned, sampled)).not.toHaveProperty('top_k');
  });

  it('never sends local-only fields to a provider that is not marked local (P-018)', () => {
    for (const preset of PRESETS.filter((p) => p.adapter === 'openai-chat' && p.baseUrl !== '')) {
      const body = buildOpenAiChatBody(config(preset.id), full);
      if (!preset.local) {
        expect(body, preset.id).not.toHaveProperty('chat_template_kwargs');
        expect(body, preset.id).not.toHaveProperty('top_k');
        expect(body, preset.id).not.toHaveProperty('min_p');
      }
    }
    // Even when a hosted provider's own flags ask for template variables.
    const hosted: AdapterContext = { config: { ...providerFromPreset('openai'), compat: { supportsThinkingKwargs: true, effortPlacement: 'template-kwargs' } }, apiKey: 'k' };
    expect(buildOpenAiChatBody(hosted, full)).not.toHaveProperty('chat_template_kwargs');
  });

  it('builds this body for each preset (snapshot of the reasoning, cap and usage fields)', () => {
    const shape: Record<string, unknown> = {};
    for (const preset of PRESETS.filter((p) => p.adapter === 'openai-chat' && p.baseUrl !== '')) {
      const { model: _model, messages: _messages, tools: _tools, ...rest } = buildOpenAiChatBody(config(preset.id), full);
      shape[preset.id] = rest;
    }
    expect(shape).toMatchObject({
      ollama: { stream: true, stream_options: { include_usage: true }, max_tokens: 1024, reasoning_effort: 'high' },
      lmstudio: { stream: true, max_tokens: 1024, reasoning_effort: 'high', tool_choice: 'auto' },
      llamacpp: { max_tokens: 1024, chat_template_kwargs: { enable_thinking: true, reasoning_effort: 'high' }, tool_choice: 'auto' },
      vllm: { max_tokens: 1024, chat_template_kwargs: { enable_thinking: true, reasoning_effort: 'high' }, tool_choice: 'auto' },
      openai: { max_completion_tokens: 1024, reasoning_effort: 'high', tool_choice: 'auto', parallel_tool_calls: true },
    });
    // Template variables and a top-level effort are never sent together.
    for (const [id, body] of Object.entries(shape as Record<string, Record<string, unknown>>)) {
      if (body['chat_template_kwargs'] !== undefined) expect(body, id).not.toHaveProperty('reasoning_effort');
    }
    expect(shape['ollama']).not.toHaveProperty('tool_choice');
    expect(shape['ollama']).not.toHaveProperty('chat_template_kwargs');
    expect(shape['lmstudio']).not.toHaveProperty('chat_template_kwargs');
  });

  it('maps an effort the runtime does not know down to one it accepts (P-022)', () => {
    expect(mapEffortDown('xhigh', ['low', 'medium', 'high'])).toBe('high');
    expect(mapEffortDown('medium', ['low', 'high'])).toBe('low');
    expect(mapEffortDown('low', ['medium', 'high'])).toBe('medium');
    expect(mapEffortDown('high', ['low', 'medium', 'high', 'xhigh'])).toBe('high');
    expect(mapEffortDown('high', [])).toBeUndefined();
    // The provider's own flag replaces the table's set.
    const wide: AdapterContext = { config: { ...providerFromPreset('vllm'), compat: { effortValues: ['low', 'medium', 'high', 'xhigh'] } }, apiKey: null };
    expect(buildOpenAiChatBody(wide, full)['chat_template_kwargs']).toEqual({ enable_thinking: true, reasoning_effort: 'xhigh' });
    const narrow: AdapterContext = { config: { ...providerFromPreset('lmstudio'), compat: { effortValues: ['low'] } }, apiKey: null };
    expect(buildOpenAiChatBody(narrow, full)['reasoning_effort']).toBe('low');
    const none: AdapterContext = { config: { ...providerFromPreset('lmstudio'), compat: { effortPlacement: 'none' } }, apiKey: null };
    expect(buildOpenAiChatBody(none, full)).not.toHaveProperty('reasoning_effort');
  });

  it('switches thinking per runtime kind, and sends nothing when the caller sets nothing (P-025, P-026)', () => {
    const plain: ChatRequest = { model: 'qwen3:14b', messages: [{ role: 'user', content: 'hi' }], maxOutputTokens: 10 };
    for (const id of ['ollama', 'lmstudio', 'llamacpp', 'vllm', 'openai']) {
      const body = buildOpenAiChatBody(config(id), plain);
      expect(body, id).not.toHaveProperty('chat_template_kwargs');
      expect(body, id).not.toHaveProperty('reasoning_effort');
      expect(body, id).not.toHaveProperty('think');
    }
    const off: ChatRequest = { ...plain, thinking: 'off', effort: 'high' };
    // Template variable on the template-engine servers; effort is not sent for thinking that will not happen.
    expect(buildOpenAiChatBody(config('vllm'), off)['chat_template_kwargs']).toEqual({ enable_thinking: false });
    expect(buildOpenAiChatBody(config('llamacpp'), off)['chat_template_kwargs']).toEqual({ enable_thinking: false });
    expect(reasoningRequestFields({ preset: 'sglang', local: true, compat: {} }, off).fields).toEqual({ chat_template_kwargs: { enable_thinking: false } });
    // Ollama's compatible API: the effort value that means "do not think".
    expect(buildOpenAiChatBody(config('ollama'), off)['reasoning_effort']).toBe('none');
    // Effort alone, thinking left to the model.
    expect(buildOpenAiChatBody(config('vllm'), { ...plain, effort: 'low' })['chat_template_kwargs']).toEqual({ reasoning_effort: 'low' });
    expect(buildOpenAiChatBody(config('lmstudio'), { ...plain, effort: 'low' })['reasoning_effort']).toBe('low');
  });

  it('asks a Qwen3 template not to think on a copy of the last user message where nothing else works', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'second' },
    ];
    const req: ChatRequest = { model: 'qwen3-14b', messages, thinking: 'off', maxOutputTokens: 10 };
    const body = buildOpenAiChatBody(config('lmstudio'), req);
    expect((body['messages'] as { content: string }[]).map((m) => m.content)).toEqual(['first', 'ok', 'second /no_think']);
    // The conversation itself is untouched.
    expect(messages[2]?.content).toBe('second');
    // Not for other models, not when thinking is on, not on a hosted provider.
    expect((buildOpenAiChatBody(config('lmstudio'), { ...req, model: 'llama3.2' })['messages'] as { content: string }[])[2]?.content).toBe('second');
    expect((buildOpenAiChatBody(config('lmstudio'), { ...req, thinking: 'on' })['messages'] as { content: string }[])[2]?.content).toBe('second');
    expect((buildOpenAiChatBody(config('openai'), req)['messages'] as { content: string }[])[2]?.content).toBe('second');
  });

  it('records the native "think" field as a table entry only (P-023)', () => {
    expect(RUNTIME_REASONING['ollama']?.nativeThink).toBe('boolean-or-level');
    // Nothing sends it: there is no native path.
    expect(JSON.stringify(buildOpenAiChatBody(config('ollama'), full))).not.toContain('"think"');
  });

  it('never replays reasoning to an OpenAI-style endpoint (P-028)', () => {
    const body = buildOpenAiChatBody(ctx(), {
      model: 'm',
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: 'answer',
          reasoning: { provider: 'mock', model: 'm', payload: { thinking: 'SECRET-THOUGHT', signature: 'sig' } },
          toolCalls: [{ id: 'c1', name: 't', args: {} }],
        },
        { role: 'tool', content: 'r', toolCallId: 'c1' },
      ],
    });
    const text = JSON.stringify(body);
    expect(text).not.toContain('SECRET-THOUGHT');
    expect(text).not.toContain('reasoning');
    expect(text).not.toContain('signature');
  });

  it('maps a message that is already in parts form part by part, never wrapping it again (P-031)', () => {
    const parts: ChatMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'what is this?' },
        { type: 'image', mediaType: 'image/png', data: 'AAAA' },
      ],
    };
    const once = buildOpenAiChatBody(ctx(), { model: 'm', messages: [parts] });
    expect(once['messages']).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
    ]);
    // Store, reload, build again: byte-identical.
    const reloaded = JSON.parse(JSON.stringify(parts)) as ChatMessage;
    expect(JSON.stringify(buildOpenAiChatBody(ctx(), { model: 'm', messages: [reloaded] }))).toBe(JSON.stringify(once));
    expect(JSON.stringify(once)).not.toContain('[object Object]');
    expect(JSON.stringify(once).match(/"type":"text"/g)).toHaveLength(1);
  });

  it('leaves out what this model\'s server refused before, and uses the spelling it asked for (P-019)', () => {
    const learned: AdapterContext = {
      config: {
        ...providerFromPreset('vllm'),
        learned: {
          'some-model': { drop: ['stream_options', 'chat_template_kwargs.reasoning_effort', 'tool_choice'], maxTokensField: 'max_completion_tokens' },
          'other-model': { drop: ['temperature'] },
        },
      },
      apiKey: null,
    };
    const body = buildOpenAiChatBody(learned, { ...full, temperature: 0.3 });
    expect(body).not.toHaveProperty('stream_options');
    expect(body).not.toHaveProperty('tool_choice');
    expect(body).not.toHaveProperty('max_tokens');
    expect(body['max_completion_tokens']).toBe(1024);
    expect(body['chat_template_kwargs']).toEqual({ enable_thinking: true });
    // What was learned about another model does not apply.
    expect(body['temperature']).toBe(0.3);
  });
});

describe('model listing ladder (P-035, P-036)', () => {
  it('prefers what was loaded over what the model was trained with', async () => {
    server.setScenario((_req, res: ServerResponse) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'a', owned_by: 'llamacpp', meta: { n_ctx: 163840, n_ctx_train: 1048576 } },
            { id: 'b', meta: { n_ctx_train: 32768 } },
            { id: 'c', context_window: 131072, meta: { n_ctx: 5 } },
            { id: 'd', max_model_len: 262144, context_length: 1 },
            { id: 'e', meta: { n_ctx: 0 } },
          ],
        }),
      );
    });
    expect(await openaiChatAdapter.listModels(ctx())).toEqual([
      { id: 'a', contextLength: 163840 },
      { id: 'b', contextLength: 32768 },
      { id: 'c', contextLength: 131072 },
      { id: 'd', contextLength: 262144 },
      { id: 'e' },
    ]);
  });
});
