import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openaiChatAdapter } from '../../src/providers/adapters/openaiChat';
import { anthropicMessagesAdapter } from '../../src/providers/adapters/anthropicMessages';
import type { AdapterContext } from '../../src/providers/types';
import type { ModelStreamEvent } from '../../src/shared/events';
import { startMockLlmServer } from '../fixtures/mockLlmServer';
import type { MockLlmServer, MockStep } from '../fixtures/mockLlmServer';
import { WAIT } from '../fixtures/waits';

let server: MockLlmServer;

beforeEach(async () => {
  server = await startMockLlmServer();
});
afterEach(async () => {
  await server.close();
});

function openai(): AdapterContext {
  return {
    config: {
      id: 'mock',
      label: 'Mock',
      adapter: 'openai-chat',
      baseUrl: `${server.url}/v1`,
      auth: 'none',
      local: true,
      compat: {},
      enabled: true,
      extraKeyIds: [],
    },
    apiKey: null,
  };
}

function anthropic(): AdapterContext {
  return { config: { ...openai().config, adapter: 'anthropic-messages', baseUrl: server.url, local: false }, apiKey: 'k' };
}

async function run(
  ctx: AdapterContext,
  text = 'hello',
  signal: AbortSignal = new AbortController().signal,
): Promise<ModelStreamEvent[]> {
  const adapter = ctx.config.adapter === 'openai-chat' ? openaiChatAdapter : anthropicMessagesAdapter;
  const events: ModelStreamEvent[] = [];
  for await (const event of adapter.stream(ctx, { model: 'mock-model', messages: [{ role: 'user', content: text }] }, signal)) {
    events.push(event);
  }
  return events;
}

const textOfEvents = (events: ModelStreamEvent[]): string =>
  events.map((e) => (e.type === 'text-delta' ? e.text : '')).join('');
const finishOf = (events: ModelStreamEvent[]): string | undefined =>
  events.flatMap((e) => (e.type === 'finish' ? [e.reason] : [])).at(-1);
const callsOf = (events: ModelStreamEvent[]): Extract<ModelStreamEvent, { type: 'tool-call-end' }>[] =>
  events.flatMap((e) => (e.type === 'tool-call-end' ? [e] : []));

async function post(body: unknown): Promise<Response> {
  return fetch(`${server.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('scripted mock model server', () => {
  it('answers with the steps in order, then falls back to the default reply', async () => {
    server.setScript([{ text: 'first' }, { text: 'second' }]);
    expect(server.remainingSteps()).toBe(2);
    expect(textOfEvents(await run(openai()))).toBe('first');
    expect(textOfEvents(await run(openai()))).toBe('second');
    expect(server.remainingSteps()).toBe(0);
    expect(textOfEvents(await run(openai(), 'again'))).toBe('You said: again');
    expect(server.stepLog().map((entry) => entry.step)).toEqual([0, 1, -1]);
    expect(server.stepLog()[0]?.request.path).toBe('/v1/chat/completions');
  });

  it('takes the script from the options and can replace it', async () => {
    await server.close();
    server = await startMockLlmServer({ script: [{ text: 'from options' }] });
    expect(textOfEvents(await run(openai()))).toBe('from options');
    server.setScript([{ text: 'replaced' }]);
    expect(server.stepLog()).toEqual([]);
    expect(textOfEvents(await run(openai()))).toBe('replaced');
  });

  it('skips a step whose `when` refuses the request and repeats a step that asks for it', async () => {
    const hasTools = (body: unknown): boolean => Array.isArray((body as { tools?: unknown }).tools);
    server.setScript([{ when: hasTools, text: 'with tools' }, { text: 'plain', repeat: 2 }]);
    expect(textOfEvents(await run(openai()))).toBe('plain');
    expect(textOfEvents(await run(openai()))).toBe('plain');
    expect(server.remainingSteps()).toBe(1);
    expect(textOfEvents(await run(openai()))).toBe('You said: hello');
  });

  it('streams reasoning, text and tool calls, and reports the scripted usage', async () => {
    server.setScript([
      {
        reasoning: 'thinking it over',
        reasoningField: 'reasoning',
        text: 'On it.',
        toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.txt' } }, { name: 'list_files', args: { path: '.' } }],
        usage: { input: 100, cachedInput: 40, output: 9 },
      },
    ]);
    const events = await run(openai());
    expect(events.map((e) => (e.type === 'reasoning-delta' ? e.text : '')).join('')).toBe('thinking it over');
    expect(textOfEvents(events)).toBe('On it.');
    expect(callsOf(events).map((c) => [c.id, c.name, c.args])).toEqual([
      ['c1', 'read_file', { path: 'a.txt' }],
      ['call_mock_2', 'list_files', { path: '.' }],
    ]);
    expect(finishOf(events)).toBe('tool-calls');
    expect(events.find((e) => e.type === 'usage')).toMatchObject({ input: 100, cachedInput: 40, output: 9 });
  });

  it('can leave out tool-call ids, send malformed arguments and cut them off', async () => {
    server.setScript([
      {
        toolCalls: [
          { id: null, name: 'write_file', args: '{"path": "a.txt", "content": "unfinished' },
          { id: 'cut', name: 'write_file', args: { path: 'b.txt', content: 'a long body' }, cutArgsAt: 20 },
        ],
        finish: 'length',
      },
    ]);
    const res = await post({ model: 'mock-model', stream: true, messages: [] });
    const raw = await res.text();
    const headers = raw
      .split('\n\n')
      .map((frame) => frame.replace(/^data: /, ''))
      .filter((data) => data.includes('"name":"write_file"'))
      .map((data) => (JSON.parse(data) as { choices: { delta: { tool_calls: Record<string, unknown>[] } }[] }).choices[0]?.delta.tool_calls[0]);
    expect(headers[0]).not.toHaveProperty('id');
    expect(headers[1]).toHaveProperty('id', 'cut');
    expect(raw).toContain('"finish_reason":"length"');

    server.setScript([{ toolCalls: [{ id: 'x', name: 'write_file', args: '{"path": "a.txt", "content": "unfinished' }] }]);
    const call = callsOf(await run(openai()))[0];
    expect(call?.args).toBeUndefined();
    expect(call?.argsError).toBeTruthy();
  });

  it('writes a tool call as text when asked to', async () => {
    server.setScript([{ text: 'Sure. ', textFormCalls: '<tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>' }]);
    const events = await run(openai());
    expect(textOfEvents(events)).toBe('Sure. <tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>');
    expect(callsOf(events)).toEqual([]);
  });

  it('answers with an HTTP error, its headers and its body', async () => {
    server.setScript([{ status: 429, headers: { 'retry-after': '7' }, errorBody: { error: { message: 'slow down', type: 'rate_limit_error' } } }]);
    const events = await run(openai());
    const error = events.find((e) => e.type === 'error');
    expect(error).toMatchObject({ error: { kind: 'rate_limit', status: 429, retryAfterMs: 7000 } });
    expect(finishOf(events)).toBe('error');
  });

  it('sends an error inside the stream after the content', async () => {
    server.setScript([{ text: 'partial', inStreamError: { error: { message: 'boom', type: 'server_error' } } }]);
    const events = await run(openai());
    expect(textOfEvents(events)).toBe('partial');
    expect(events.some((e) => e.type === 'error')).toBe(true);
    expect(finishOf(events)).toBe('error');
  });

  it('ends a stream with no finish reason when the step says null', async () => {
    server.setScript([{ text: 'cut short', finish: null }]);
    const res = await post({ model: 'mock-model', stream: true, messages: [] });
    const raw = await res.text();
    expect(raw).toContain('cut');
    expect(raw).not.toContain('[DONE]');
    expect(raw).not.toMatch(/"finish_reason":"(stop|length|tool_calls)"/);

    server.setScript([{ text: 'cut short', finish: null }]);
    const events = await run(openai());
    // Ending without a finish reason is a failure, not a normal end.
    expect(finishOf(events)).toBe('error');
  });

  it('drops the connection after the frames it was told to send', async () => {
    server.setScript([{ text: 'one two three four five', disconnectAfterFrames: 3 }]);
    const events = await run(openai());
    expect(textOfEvents(events)).toBe('one two ');
    expect(finishOf(events)).toBe('error');
    expect(server.requests.at(-1)?.completed).toBe(false);
  });

  it('hangs before the headers until the client gives up', async () => {
    server.setScript([{ hang: 'before-headers' }]);
    const controller = new AbortController();
    const pending = run(openai(), 'hello', controller.signal);
    await vi.waitFor(() => expect(server.requests).toHaveLength(1), WAIT);
    controller.abort();
    expect(finishOf(await pending)).toBe('aborted');
  });

  it('hangs mid-stream after the content', async () => {
    server.setScript([{ text: 'so far', hang: 'mid-stream' }]);
    const controller = new AbortController();
    const events: ModelStreamEvent[] = [];
    const pending = (async () => {
      for await (const event of openaiChatAdapter.stream(openai(), { model: 'm', messages: [{ role: 'user', content: 'x' }] }, controller.signal)) {
        events.push(event);
        if (textOfEvents(events) === 'so far') setTimeout(() => controller.abort(), 50);
      }
    })();
    await pending;
    expect(textOfEvents(events)).toBe('so far');
    expect(finishOf(events)).toBe('aborted');
  });

  it('delays each frame by the step delay', async () => {
    server.setScript([{ text: 'a b c', delayMs: 30 }]);
    const started = Date.now();
    await run(openai());
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
  });

  it('answers a streaming request with one plain JSON body', async () => {
    const step: MockStep = { text: 'whole reply', toolCalls: [{ id: 'j1', name: 'read_file', args: { path: 'a' } }], plainJson: true };
    server.setScript([step]);
    const res = await post({ model: 'mock-model', stream: true, messages: [] });
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as { object: string; choices: { message: { content: string; tool_calls: unknown[] }; finish_reason: string }[] };
    expect(body.object).toBe('chat.completion');
    expect(body.choices[0]?.message.content).toBe('whole reply');
    expect(body.choices[0]?.message.tool_calls).toHaveLength(1);
    expect(body.choices[0]?.finish_reason).toBe('tool_calls');
  });

  it('serves text, tool calls and errors on the Anthropic path too', async () => {
    server.setScript([
      { text: 'Looking.', toolCalls: [{ id: 'toolu_1', name: 'read_file', args: { path: 'a.txt' } }] },
      { status: 529, errorBody: { type: 'error', error: { type: 'overloaded_error', message: 'busy' } } },
      { text: 'too long', finish: 'length' },
    ]);
    const first = await run(anthropic());
    expect(textOfEvents(first)).toBe('Looking.');
    expect(callsOf(first).map((c) => [c.id, c.name, c.args])).toEqual([['toolu_1', 'read_file', { path: 'a.txt' }]]);
    expect(finishOf(first)).toBe('tool-calls');

    const second = await run(anthropic());
    expect(second.find((e) => e.type === 'error')).toMatchObject({ error: { kind: 'overloaded' } });
    expect(finishOf(await run(anthropic()))).toBe('length');
    expect(server.stepLog().map((entry) => [entry.step, entry.route])).toEqual([
      [0, 'messages'],
      [1, 'messages'],
      [2, 'messages'],
    ]);
  });

  it('leaves every earlier scenario working when no script is loaded', async () => {
    server.setScenario('tool-call');
    expect(callsOf(await run(openai()))).toHaveLength(1);
    server.setScenario({ name: 'http-error', status: 401 });
    expect((await run(openai())).find((e) => e.type === 'error')).toMatchObject({ error: { kind: 'auth' } });
  });
});
