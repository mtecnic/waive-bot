import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildOpenAiResponsesBody, openaiResponsesAdapter, toResponsesInput } from '../../../src/providers/adapters/openaiResponses';
import { getAdapter } from '../../../src/providers/registry';
import type { ChatRequest } from '../../../src/providers/types';
import type { ChatMessage } from '../../../src/shared/events';
import { findPreset } from '../../../src/shared/presets';
import { collect, ofType, provider, reasoningOfEvents, serveBytes, textOfEvents } from './helpers';

/**
 * The OpenAI Responses API. The *.sse fixtures are HAND-WRITTEN from the
 * public API reference (PROVENANCE.txt beside them), not recordings; their
 * bytes are served through an injected fetch in small chunks. Nothing here
 * was run against the service.
 */

const NATIVE = join(__dirname, '..', '..', 'fixtures', 'native', 'openai-responses');
const written = (name: string): Uint8Array => new Uint8Array(readFileSync(join(NATIVE, `${name}.sse`)));
const SSE = { 'content-type': 'text/event-stream' };
const config = provider({ id: 'oai', adapter: 'openai-responses', baseUrl: 'https://api.openai.com/v1', auth: 'bearer' });
const ctx = (fetchStub: typeof fetch) => ({ config, apiKey: 'sk-test-key', fetch: fetchStub });
const simple = (over: Partial<ChatRequest> = {}): ChatRequest => ({ model: 'gpt-4.1-mini', messages: [{ role: 'user', content: 'hi' }], ...over });
const sse = (...events: Record<string, unknown>[]): string => events.map((event) => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join('');

describe('OpenAI Responses: streams written from the reference', () => {
  it('is registered for its kind, and its preset says it was not run against the real service', () => {
    expect(getAdapter('openai-responses')).toBe(openaiResponsesAdapter);
    expect(findPreset('openai-responses')?.untested).toMatch(/not been run against the real service/);
  });

  it('text: deltas in order, usage from the closing event, whatever the chunk boundaries', async () => {
    for (const chunkSize of [1, 23, 100_000]) {
      const net = serveBytes(written('streams-text'), { headers: SSE, chunkSize });
      const events = await collect(openaiResponsesAdapter, ctx(net.fetch), simple());
      expect(events).toEqual([
        { type: 'text-delta', text: 'Hello' },
        { type: 'text-delta', text: '!' },
        { type: 'text-delta', text: ' How can' },
        { type: 'text-delta', text: ' I help?' },
        { type: 'usage', input: 36, output: 9, cachedInput: 0, reasoning: 0 },
        { type: 'finish', reason: 'stop' },
      ]);
      expect(net.seen[0]).toMatchObject({ url: 'https://api.openai.com/v1/responses', method: 'POST', headers: { authorization: 'Bearer sk-test-key', accept: 'text/event-stream' } });
    }
  });

  it('two function calls: each starts with its call id and name, takes its fragments and ends parsed', async () => {
    const events = await collect(openaiResponsesAdapter, ctx(serveBytes(written('streams-tool-call'), { headers: SSE, chunkSize: 31 }).fetch), simple());
    expect(ofType(events, 'tool-call-start')).toEqual([
      { type: 'tool-call-start', index: 0, id: 'call_test_paris', name: 'get_weather' },
      { type: 'tool-call-start', index: 1, id: 'call_test_oslo', name: 'get_weather' },
    ]);
    expect(ofType(events, 'tool-call-delta').filter((delta) => delta.index === 0).map((delta) => delta.argsText).join('')).toBe('{"city":"Paris"}');
    expect(ofType(events, 'tool-call-end').map((end) => [end.index, end.id, end.args])).toEqual([[0, 'call_test_paris', { city: 'Paris' }], [1, 'call_test_oslo', { city: 'Oslo' }]]);
    // The whole arguments text on the "done" events is not said a second time.
    expect(ofType(events, 'tool-call-delta').map((delta) => delta.argsText).join('')).toBe('{"city":"Paris"}{"city":"Oslo"}');
    expect(events.slice(-2)).toEqual([{ type: 'usage', input: 61, output: 34, cachedInput: 32, reasoning: 0 }, { type: 'finish', reason: 'tool-calls' }]);
  });

  it('reasoning: summary parts become reasoning, the encrypted item rides on its end, and it is replayed with the next request', async () => {
    const model = 'gpt-5-mini';
    const events = await collect(openaiResponsesAdapter, ctx(serveBytes(written('reasoning-then-text'), { headers: SSE, chunkSize: 64 }).fetch), simple({ model }));
    expect(reasoningOfEvents(events)).toBe('Adding the numbers.\n\nChecking the sum.');
    expect(textOfEvents(events)).toBe('It is 4.');
    const end = ofType(events, 'reasoning-end');
    expect(end).toHaveLength(1);
    expect(end[0]?.opaque).toEqual({
      provider: 'oai',
      model,
      payload: { items: [{ id: 'rs_test_0001', summary: [{ type: 'summary_text', text: 'Adding the numbers.' }, { type: 'summary_text', text: 'Checking the sum.' }], encrypted_content: 'dGVzdC1vcGFxdWUtcmVhc29uaW5nLW5vdC1yZWFs' }] },
    });
    const kinds = events.map((event) => event.type);
    expect(kinds.indexOf('reasoning-end')).toBeLessThan(kinds.indexOf('text-delta'));
    expect(events.at(-2)).toEqual({ type: 'usage', input: 20, output: 150, cachedInput: 0, reasoning: 128 });

    const reply: ChatMessage = { role: 'assistant', content: 'It is 4.', ...(end[0]?.opaque !== undefined ? { reasoning: end[0].opaque } : {}), toolCalls: [{ id: 'call_1', name: 'check', args: { n: 4 } }] };
    expect(toResponsesInput([reply], 'oai', model)).toEqual([
      { type: 'reasoning', id: 'rs_test_0001', summary: [{ type: 'summary_text', text: 'Adding the numbers.' }, { type: 'summary_text', text: 'Checking the sum.' }], encrypted_content: 'dGVzdC1vcGFxdWUtcmVhc29uaW5nLW5vdC1yZWFs' },
      { role: 'assistant', content: 'It is 4.' },
      { type: 'function_call', call_id: 'call_1', name: 'check', arguments: '{"n":4}' },
    ]);
    // Another model or provider cannot read it, so it is left out.
    expect(toResponsesInput([reply], 'oai', 'gpt-5')).toHaveLength(2);
    expect(toResponsesInput([reply], 'elsewhere', model)).toHaveLength(2);
  });

  it('incomplete: a call cut off by the reply cap is an error on that call, and the answer finishes as length', async () => {
    const events = await collect(openaiResponsesAdapter, ctx(serveBytes(written('incomplete-max-output-tokens'), { headers: SSE, chunkSize: 40 }).fetch), simple());
    const end = ofType(events, 'tool-call-end')[0];
    expect(end).toMatchObject({ id: 'call_test_write', name: 'write_file', truncated: true });
    expect(end?.args).toBeUndefined();
    expect(events.slice(-2)).toEqual([{ type: 'usage', input: 40, output: 16, cachedInput: 0, reasoning: 0 }, { type: 'finish', reason: 'length' }]);
  });

  it('failed and error: each ends the answer as an error of the right kind', async () => {
    const failed = await collect(openaiResponsesAdapter, ctx(serveBytes(written('failed'), { headers: SSE }).fetch), simple());
    expect(failed).toEqual([{ type: 'error', error: { kind: 'overloaded', message: 'The model failed to generate a response.' } }, { type: 'finish', reason: 'error' }]);
    const errored = await collect(openaiResponsesAdapter, ctx(serveBytes(written('error-event'), { headers: SSE, chunkSize: 50 }).fetch), simple());
    expect(errored).toEqual([{ type: 'text-delta', text: 'Partial' }, { type: 'error', error: { kind: 'rate_limit', message: 'Rate limit reached for requests.' } }, { type: 'finish', reason: 'error' }]);
  });
});

describe('OpenAI Responses: shapes beside the fixtures', () => {
  it('a content filter stop, a refusal, a context overflow and reasoning text are each read as what they are', async () => {
    const filtered = sse({ type: 'response.output_text.delta', delta: 'I ' }, { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' } } });
    expect((await collect(openaiResponsesAdapter, ctx(serveBytes(filtered, { headers: SSE }).fetch), simple())).at(-1)).toEqual({ type: 'finish', reason: 'content-filter' });

    const refusal = sse({ type: 'response.refusal.delta', delta: "I can't help with that." }, { type: 'response.completed', response: { status: 'completed' } });
    expect(textOfEvents(await collect(openaiResponsesAdapter, ctx(serveBytes(refusal, { headers: SSE }).fetch), simple()))).toBe("I can't help with that.");

    const overflow = sse({ type: 'response.failed', response: { status: 'failed', error: { code: 'context_length_exceeded', message: 'Your input exceeds the context window of this model.' } } });
    expect(ofType(await collect(openaiResponsesAdapter, ctx(serveBytes(overflow, { headers: SSE }).fetch), simple()), 'error')[0]?.error.kind).toBe('context_overflow');

    const raw = sse({ type: 'response.reasoning_text.delta', delta: 'thinking aloud' }, { type: 'response.output_text.delta', delta: 'done' }, { type: 'response.completed', response: {} });
    const rawEvents = await collect(openaiResponsesAdapter, ctx(serveBytes(raw, { headers: SSE }).fetch), simple());
    expect(rawEvents.map((event) => event.type)).toEqual(['reasoning-delta', 'reasoning-end', 'text-delta', 'finish']);
  });

  it('arguments that arrive only whole (no fragments) are used once; a call without a call id gets one', async () => {
    const whole = sse(
      { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', name: 'ping', arguments: '' } },
      { type: 'response.function_call_arguments.done', output_index: 0, arguments: '{"a":1}' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', name: 'ping', arguments: '{"a":1}' } },
      { type: 'response.completed', response: {} },
    );
    const events = await collect(openaiResponsesAdapter, ctx(serveBytes(whole, { headers: SSE }).fetch), simple());
    expect(ofType(events, 'tool-call-delta').map((delta) => delta.argsText)).toEqual(['{"a":1}']);
    expect(ofType(events, 'tool-call-end')[0]).toMatchObject({ name: 'ping', args: { a: 1 } });
    expect(ofType(events, 'tool-call-end')[0]?.id).toMatch(/^call_0_/);
    expect(events.at(-1)).toEqual({ type: 'finish', reason: 'tool-calls' });
  });

  it('a stream that just stops, a body that is not a stream of events, an HTTP refusal and a stop are each handled', async () => {
    const cut = sse({ type: 'response.created', response: {} }, { type: 'response.output_text.delta', delta: 'Half' });
    expect((await collect(openaiResponsesAdapter, ctx(serveBytes(cut, { headers: SSE }).fetch), simple())).slice(-2)).toEqual([
      { type: 'error', error: { kind: 'network', message: 'The stream ended before the response was complete.' } },
      { type: 'finish', reason: 'error' },
    ]);
    const page = await collect(openaiResponsesAdapter, ctx(serveBytes('<html>Welcome</html>', { headers: { 'content-type': 'text/html' } }).fetch), simple());
    expect(page.map((event) => event.type)).toEqual(['error', 'finish']);
    const denied = await collect(openaiResponsesAdapter, ctx(serveBytes('{"error":{"message":"Incorrect API key provided","type":"invalid_request_error","code":"invalid_api_key"}}', { status: 401 }).fetch), simple());
    expect(denied[0]).toMatchObject({ type: 'error', error: { kind: 'auth', status: 401 } });
    const controller = new AbortController();
    controller.abort();
    expect(await collect(openaiResponsesAdapter, ctx((() => Promise.reject(new DOMException('stopped', 'AbortError'))) as typeof fetch), simple(), controller.signal)).toEqual([{ type: 'finish', reason: 'aborted' }]);
    const runaway = sse({ type: 'response.reasoning_summary_text.delta', delta: 'x'.repeat(500) }, { type: 'response.completed', response: {} });
    expect(ofType(await collect(openaiResponsesAdapter, ctx(serveBytes(runaway, { headers: SSE }).fetch), simple({ runawayChars: 100 })), 'error')[0]?.error.message).toMatch(/^thinking-runaway:/);
  });
});

describe('OpenAI Responses: the request', () => {
  const tools = [{ name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }];
  const history: ChatMessage[] = [
    { role: 'system', content: 'Be brief.' },
    { role: 'system', content: 'Use tools.' },
    { role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image', mediaType: 'image/png', data: 'AAAA' }] },
    { role: 'assistant', content: 'Let me look.', toolCalls: [{ id: 'call_a', name: 'get_weather', args: { city: 'Paris' } }] },
    { role: 'tool', toolCallId: 'call_a', content: '22 and sunny' },
    { role: 'user', content: 'Thanks' },
  ];

  it('sends input items, instructions, flat function tools, store false and stream true', () => {
    expect(buildOpenAiResponsesBody(ctx(fetch), { model: 'gpt-4.1-mini', messages: history, tools, toolChoice: 'auto', maxOutputTokens: 800, temperature: 0.3, topP: 0.9, topK: 40 })).toEqual({
      model: 'gpt-4.1-mini',
      instructions: 'Be brief.\n\nUse tools.',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'What is this?' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] },
        { role: 'assistant', content: 'Let me look.' },
        { type: 'function_call', call_id: 'call_a', name: 'get_weather', arguments: '{"city":"Paris"}' },
        { type: 'function_call_output', call_id: 'call_a', output: '22 and sunny' },
        { role: 'user', content: 'Thanks' },
      ],
      store: false,
      stream: true,
      max_output_tokens: 800,
      temperature: 0.3,
      top_p: 0.9,
      tools: [{ type: 'function', name: 'get_weather', description: 'Weather', parameters: tools[0]?.parameters, strict: false }],
      tool_choice: 'auto',
    });
  });

  it('a reasoning model gets an effort and its reasoning back encrypted, and no sampling settings; other models get neither', () => {
    const reasoning = buildOpenAiResponsesBody(ctx(fetch), simple({ model: 'gpt-5-mini', effort: 'xhigh', temperature: 0.3, topP: 0.9, maxOutputTokens: 4 }));
    expect(reasoning).toMatchObject({ reasoning: { effort: 'high', summary: 'auto' }, include: ['reasoning.encrypted_content'], max_output_tokens: 16, store: false });
    expect(reasoning).not.toHaveProperty('temperature');
    expect(reasoning).not.toHaveProperty('top_p');
    expect(buildOpenAiResponsesBody(ctx(fetch), simple({ model: 'o4-mini', thinking: 'off' }))['reasoning']).toEqual({ summary: 'auto', effort: 'low' });
    expect(buildOpenAiResponsesBody(ctx(fetch), simple({ model: 'gpt-5' }))['reasoning']).toEqual({ summary: 'auto' });
    const plain = buildOpenAiResponsesBody(ctx(fetch), simple({ effort: 'high', thinking: 'on' }));
    expect(plain).not.toHaveProperty('reasoning');
    expect(plain).not.toHaveProperty('include');
    expect(plain).not.toHaveProperty('tools');
    expect(plain).not.toHaveProperty('instructions');
  });

  it('lists models the way the same service does for its other interface', async () => {
    const net = serveBytes('{"object":"list","data":[{"id":"gpt-4.1-mini"},{"id":"gpt-5"}]}', { headers: { 'content-type': 'application/json' } });
    expect(await openaiResponsesAdapter.listModels(ctx(net.fetch))).toEqual([{ id: 'gpt-4.1-mini' }, { id: 'gpt-5' }]);
    expect(net.seen[0]?.url).toBe('https://api.openai.com/v1/models');
  });
});
