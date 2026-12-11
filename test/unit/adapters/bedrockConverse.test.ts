import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bedrockConverseAdapter, buildBedrockConverseBody, controlPlaneBase, converseUrl, toConverseMessages } from '../../../src/providers/adapters/bedrockConverse';
import { encodeEventStreamMessage } from '../../../src/providers/aws/eventStream';
import { getAdapter } from '../../../src/providers/registry';
import type { ChatRequest } from '../../../src/providers/types';
import type { ChatMessage } from '../../../src/shared/events';
import { findPreset } from '../../../src/shared/presets';
import { collect, ofType, provider, reasoningOfEvents, serveBytes, textOfEvents } from './helpers';

/**
 * Bedrock Converse (P-309). The *.bin fixtures are the binary event streams
 * the real service sent (NOTICE.txt beside them), checksums and all; they
 * are served through an injected fetch into the real frame decoder and the
 * real assembler. Nothing here was run against the service itself.
 */

const NATIVE = join(__dirname, '..', '..', 'fixtures', 'native', 'bedrock');
const recorded = (name: string): Uint8Array => new Uint8Array(readFileSync(join(NATIVE, `${name}.bin`)));
const recordedRequest = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(NATIVE, `${name}.request.json`), 'utf8')) as Record<string, unknown>;

/** The published example credentials of AWS's SigV4 test suite: nobody's keys. */
const PAIR = 'AKIDEXAMPLE0000000:wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';
const config = provider({ id: 'aws', adapter: 'bedrock-converse', baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com', auth: 'aws-sigv4' });
const ctx = (fetchStub: typeof fetch, apiKey: string | null = PAIR) => ({ config, apiKey, fetch: fetchStub });
const STREAM = { 'content-type': 'application/vnd.amazon.eventstream' };

const frame = (kind: string, payload: unknown): Uint8Array => encodeEventStreamMessage({ ':event-type': kind, ':content-type': 'application/json', ':message-type': 'event' }, JSON.stringify(payload));
const exception = (kind: string, payload: string): Uint8Array => encodeEventStreamMessage({ ':exception-type': kind, ':content-type': 'application/json', ':message-type': 'exception' }, payload);
const join2 = (...parts: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts));

const WEATHER_TOOL = { name: 'get_weather', description: 'Get current weather for a city.', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false } };
const simple = (over: Partial<ChatRequest> = {}): ChatRequest => ({ model: 'us.amazon.nova-micro-v1:0', messages: [{ role: 'user', content: 'hi' }], maxOutputTokens: 80, ...over });

describe('Bedrock Converse on recorded answers of the service', () => {
  it('is the adapter registered for the kind, and its preset says it was not run against the real service', () => {
    expect(getAdapter('bedrock-converse')).toBe(bedrockConverseAdapter);
    expect(findPreset('bedrock')?.untested).toMatch(/not been run against the real service/);
  });

  it('streams text, signed to the converse-stream path, with usage', async () => {
    for (const chunkSize of [1, 13, 4096]) {
      const net = serveBytes(recorded('streams-text'), { headers: STREAM, chunkSize });
      const events = await collect(bedrockConverseAdapter, ctx(net.fetch), simple());
      expect(net.seen[0]?.url).toBe('https://bedrock-runtime.us-east-1.amazonaws.com/model/us.amazon.nova-micro-v1%3A0/converse-stream');
      expect(net.seen[0]?.method).toBe('POST');
      expect(net.seen[0]?.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE0000000\/\d{8}\/us-east-1\/bedrock\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
      expect(net.seen[0]?.headers['x-amz-date']).toMatch(/^\d{8}T\d{6}Z$/);
      // The secret half of the key pair is used, never sent.
      expect(JSON.stringify(net.seen[0])).not.toContain('wJalrXUtnFEMI');
      expect(events).toEqual([{ type: 'text-delta', text: 'Hello' }, { type: 'usage', input: 12, output: 2 }, { type: 'finish', reason: 'stop' }]);
    }
  });

  it('assembles a tool call from its fragment', async () => {
    const net = serveBytes(recorded('streams-a-tool-call'), { headers: STREAM, chunkSize: 7 });
    const events = await collect(bedrockConverseAdapter, ctx(net.fetch), simple({ tools: [WEATHER_TOOL], toolChoice: 'required' }));
    expect(events).toEqual([
      { type: 'tool-call-start', index: 0, id: 'tooluse_6a1pPvnc99GLKO3KGkUA2N', name: 'get_weather' },
      { type: 'tool-call-delta', index: 0, argsText: '{"city":"Paris"}' },
      { type: 'tool-call-end', index: 0, id: 'tooluse_6a1pPvnc99GLKO3KGkUA2N', name: 'get_weather', args: { city: 'Paris' } },
      { type: 'usage', input: 419, output: 16 },
      { type: 'finish', reason: 'tool-calls' },
    ]);
  });

  it('routes a model\'s inline <thinking> to reasoning, and the request for the next leg is the one the service accepted', async () => {
    const net = serveBytes(recorded('drives-a-tool-loop--0'), { headers: STREAM, chunkSize: 50 });
    const events = await collect(bedrockConverseAdapter, ctx(net.fetch), simple({ tools: [WEATHER_TOOL] }));
    expect(reasoningOfEvents(events).trim()).toMatch(/^To determine the weather in Paris/);
    expect(textOfEvents(events)).not.toContain('thinking>');
    expect(textOfEvents(events).trim()).toBe('');
    const end = ofType(events, 'tool-call-end')[0];
    expect(end).toMatchObject({ name: 'get_weather', args: { city: 'Paris' } });
    expect(events.at(-1)).toEqual({ type: 'finish', reason: 'tool-calls' });

    // The second leg: what this adapter builds for the same conversation has the structure of the recorded, accepted request.
    const accepted = recordedRequest('drives-a-tool-loop--1');
    const acceptedMessages = accepted['messages'] as { role: string; content: Record<string, unknown>[] }[];
    const history: ChatMessage[] = [
      { role: 'system', content: 'Use the get_weather tool, then answer in one short sentence.' },
      { role: 'user', content: 'What is the weather in Paris?' },
      { role: 'assistant', content: '', toolCalls: [{ id: end?.id ?? '', name: 'get_weather', args: { city: 'Paris' } }] },
      { role: 'tool', toolCallId: end?.id ?? '', content: '{"temperature":22,"condition":"sunny"}' },
    ];
    const built = buildBedrockConverseBody(ctx(net.fetch), { model: 'us.amazon.nova-micro-v1:0', messages: history, tools: [WEATHER_TOOL], maxOutputTokens: 80, temperature: 0 });
    expect(built['system']).toEqual(accepted['system']);
    expect(built['inferenceConfig']).toEqual(accepted['inferenceConfig']);
    expect(built['toolConfig']).toEqual(accepted['toolConfig']);
    const builtMessages = built['messages'] as { role: string; content: Record<string, unknown>[] }[];
    expect(builtMessages.map((m) => m.role)).toEqual(acceptedMessages.map((m) => m.role));
    expect(builtMessages[0]).toEqual(acceptedMessages[0]);
    // The call id the service issued pairs the call and its result, as in the recording.
    expect(builtMessages[1]?.content.at(-1)).toEqual(acceptedMessages[1]?.content.at(-1));
    expect((builtMessages[2]?.content[0]?.['toolResult'] as Record<string, unknown>)['toolUseId']).toBe((acceptedMessages[2]?.content[0]?.['toolResult'] as Record<string, unknown>)['toolUseId']);
    expect((builtMessages[2]?.content[0]?.['toolResult'] as Record<string, unknown>)['status']).toBe('success');
  });

  it('answers the second leg of the loop', async () => {
    const net = serveBytes(recorded('drives-a-tool-loop--1'), { headers: STREAM, chunkSize: 200 });
    const events = await collect(bedrockConverseAdapter, ctx(net.fetch), simple());
    expect(textOfEvents(events)).toMatch(/sunny/i);
    expect(ofType(events, 'tool-call-start')).toEqual([]);
    expect(events.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
    expect(ofType(events, 'usage')[0]).toEqual({ type: 'usage', input: 510, output: 16 });
  });

  it('builds the first request as the service accepted it', () => {
    const accepted = recordedRequest('streams-a-tool-call');
    const built = buildBedrockConverseBody(ctx(fetch), {
      model: 'm',
      messages: [{ role: 'system', content: 'Call tools exactly as requested.' }, { role: 'user', content: 'Call get_weather with city exactly Paris.' }],
      tools: [WEATHER_TOOL],
      maxOutputTokens: 80,
      temperature: 0,
    });
    // The recording forces one named tool, which this app never asks for; everything else is the same request.
    const { toolChoice: _forced, ...acceptedTools } = accepted['toolConfig'] as Record<string, unknown>;
    expect(built).toEqual({ messages: accepted['messages'], system: accepted['system'], inferenceConfig: accepted['inferenceConfig'], toolConfig: acceptedTools });
    // The model is named in the address, not in the body.
    expect(built['modelId']).toBeUndefined();
  });
});

describe('Bedrock Converse: who signs', () => {
  it('with a broker handle it signs nothing and sends the handle where the signature goes: the main process signs', async () => {
    const handle = `wbh_${'b'.repeat(43)}`;
    const net = serveBytes(recorded('streams-text'), { headers: STREAM });
    const events = await collect(bedrockConverseAdapter, ctx(net.fetch, handle), simple());
    expect(net.seen[0]?.headers.authorization).toBe(handle);
    expect(net.seen[0]?.headers['x-amz-date']).toBeUndefined();
    expect(textOfEvents(events)).toBe('Hello');
  });

  it('a key that is not a pair is sent as a bearer token, and no key at all is an error before anything is sent', async () => {
    const net = serveBytes(recorded('streams-text'), { headers: STREAM });
    await collect(bedrockConverseAdapter, ctx(net.fetch, 'bedrock-api-key-example'), simple());
    expect(net.seen[0]?.headers.authorization).toBe('Bearer bedrock-api-key-example');
    expect(net.seen[0]?.headers['x-amz-date']).toBeUndefined();

    const none = serveBytes(recorded('streams-text'), { headers: STREAM });
    const events = await collect(bedrockConverseAdapter, ctx(none.fetch, null), simple());
    expect(events).toEqual([{ type: 'error', error: { kind: 'auth', message: expect.stringContaining('ACCESS_KEY_ID:SECRET_ACCESS_KEY') as string } }, { type: 'finish', reason: 'error' }]);
    expect(none.seen).toHaveLength(0);
  });
});

describe('Bedrock Converse: answers that go wrong', () => {
  it('a damaged frame ends the answer with an error, never with half a message', async () => {
    const data = recorded('streams-text').slice();
    data[40] = (data[40] ?? 0) ^ 0xff;
    const events = await collect(bedrockConverseAdapter, ctx(serveBytes(data, { headers: STREAM, chunkSize: 16 }).fetch), simple());
    expect(events).toEqual([{ type: 'error', error: { kind: 'network', message: expect.stringContaining('checksum') as string } }, { type: 'finish', reason: 'error' }]);
  });

  it('a stream cut inside a frame, or ended without messageStop, is a network error', async () => {
    const cut = await collect(bedrockConverseAdapter, ctx(serveBytes(recorded('streams-text').slice(0, -30), { headers: STREAM }).fetch), simple());
    expect(cut.slice(-2)).toEqual([{ type: 'error', error: { kind: 'network', message: expect.stringContaining('middle') as string } }, { type: 'finish', reason: 'error' }]);
    const body = join2(frame('messageStart', { role: 'assistant' }), frame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'par' } }));
    const open = await collect(bedrockConverseAdapter, ctx(serveBytes(body, { headers: STREAM }).fetch), simple());
    expect(open).toEqual([{ type: 'text-delta', text: 'par' }, { type: 'error', error: { kind: 'network', message: 'The stream ended before the response was complete.' } }, { type: 'finish', reason: 'error' }]);
  });

  it.each([
    ['throttlingException', '{"message":"Too many requests"}', 'rate_limit'],
    ['serviceUnavailableException', '{"message":"busy"}', 'overloaded'],
    ['internalServerException', '{"message":"oops"}', 'overloaded'],
    ['modelStreamErrorException', '{"message":"the model broke"}', 'overloaded'],
    ['modelTimeoutException', '{"message":"too slow"}', 'timeout'],
    ['validationException', '{"message":"The provided model identifier is invalid."}', 'bad_request'],
    ['validationException', '{"message":"Input is too long for requested model."}', 'context_overflow'],
    ['accessDeniedException', '{"Message":"not allowed"}', 'auth'],
    ['somethingNewException', 'not json', 'overloaded'],
  ])('an exception frame %s %s is the error kind %s', async (kind, payload, expected) => {
    const body = join2(frame('messageStart', { role: 'assistant' }), exception(kind, payload), frame('messageStop', { stopReason: 'end_turn' }));
    const events = await collect(bedrockConverseAdapter, ctx(serveBytes(body, { headers: STREAM, chunkSize: 9 }).fetch), simple());
    expect(events.map((event) => event.type)).toEqual(['error', 'finish']);
    expect(events[0]).toMatchObject({ error: { kind: expected } });
    expect(events[1]).toEqual({ type: 'finish', reason: 'error' });
  });

  it.each([
    [429, '{"message":"Too many requests, please wait before trying again."}', 'rate_limit'],
    [403, '{"message":"The security token included in the request is invalid."}', 'auth'],
    [404, '{"message":"Could not resolve the foundation model"}', 'model_not_found'],
    [400, '{"message":"Input is too long for requested model."}', 'context_overflow'],
    [400, '{"message":"Malformed input request"}', 'bad_request'],
    [503, '{"message":"Service unavailable"}', 'overloaded'],
  ])('an HTTP %i refusal is classified', async (status, text, expected) => {
    const events = await collect(bedrockConverseAdapter, ctx(serveBytes(text, { status, headers: { 'content-type': 'application/json' } }).fetch), simple());
    expect(events[0]).toMatchObject({ type: 'error', error: { kind: expected, status } });
    expect(events.at(-1)).toEqual({ type: 'finish', reason: 'error' });
  });

  it('a call cut off by the output limit is an error on that call, never empty arguments', async () => {
    const body = join2(
      frame('messageStart', { role: 'assistant' }),
      frame('contentBlockStart', { contentBlockIndex: 0, start: { toolUse: { toolUseId: 't1', name: 'write_file' } } }),
      frame('contentBlockDelta', { contentBlockIndex: 0, delta: { toolUse: { input: '{"path": "a", "content": "x' } } }),
      frame('messageStop', { stopReason: 'max_tokens' }),
      frame('metadata', { usage: { inputTokens: 1, outputTokens: 2 } }),
    );
    const events = await collect(bedrockConverseAdapter, ctx(serveBytes(body, { headers: STREAM }).fetch), simple());
    const end = ofType(events, 'tool-call-end')[0];
    expect(end).toMatchObject({ id: 't1', name: 'write_file', truncated: true });
    expect(end?.args).toBeUndefined();
    expect(end?.argsError).toBeDefined();
    expect(events.at(-1)).toEqual({ type: 'finish', reason: 'length' });
  });

  it('stops when told to, and a network failure is an error', async () => {
    const controller = new AbortController();
    controller.abort();
    const aborted = await collect(bedrockConverseAdapter, ctx((() => Promise.reject(new DOMException('stopped', 'AbortError'))) as typeof fetch), simple(), controller.signal);
    expect(aborted).toEqual([{ type: 'finish', reason: 'aborted' }]);
    const down = await collect(bedrockConverseAdapter, ctx((() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch), simple());
    expect(down.map((event) => event.type)).toEqual(['error', 'finish']);
  });
});

describe('Bedrock Converse: reasoning, stop reasons and the request', () => {
  it('Claude reasoning carries its signature, and is replayed to the same provider and model only', async () => {
    const body = join2(
      frame('messageStart', { role: 'assistant' }),
      frame('contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { text: 'Think ' } } }),
      frame('contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { text: 'hard.' } } }),
      frame('contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { signature: 'sig1' } } }),
      frame('contentBlockStop', { contentBlockIndex: 0 }),
      frame('contentBlockDelta', { contentBlockIndex: 1, delta: { text: 'Done.' } }),
      frame('contentBlockStop', { contentBlockIndex: 1 }),
      frame('messageStop', { stopReason: 'end_turn' }),
      frame('metadata', { usage: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 100, cacheWriteInputTokens: 20 } }),
    );
    const model = 'us.anthropic.claude-sonnet-4-5';
    const events = await collect(bedrockConverseAdapter, ctx(serveBytes(body, { headers: STREAM, chunkSize: 11 }).fetch), simple({ model }));
    const opaque = { provider: 'aws', model, payload: { blocks: [{ text: 'Think hard.', signature: 'sig1' }] } };
    expect(events).toEqual([
      { type: 'reasoning-delta', text: 'Think ' },
      { type: 'reasoning-delta', text: 'hard.' },
      { type: 'reasoning-end', opaque },
      { type: 'text-delta', text: 'Done.' },
      // The whole prompt: what was read from the cache and written to it counts as input.
      { type: 'usage', input: 130, output: 5, cachedInput: 100 },
      { type: 'finish', reason: 'stop' },
    ]);
    const reply: ChatMessage = { role: 'assistant', content: 'Done.', reasoning: opaque, toolCalls: [{ id: 't', name: 'x', args: {} }] };
    expect((toConverseMessages([reply], 'aws', model, false)[0]?.['content'] as unknown[])[0]).toEqual({ reasoningContent: { reasoningText: { text: 'Think hard.', signature: 'sig1' } } });
    // Another model, or another provider: the signed block is left out.
    expect((toConverseMessages([reply], 'aws', 'other-model', false)[0]?.['content'] as unknown[])[0]).toEqual({ text: 'Done.' });
    expect((toConverseMessages([reply], 'elsewhere', model, false)[0]?.['content'] as unknown[])[0]).toEqual({ text: 'Done.' });
  });

  it.each([
    ['end_turn', 'stop'],
    ['stop_sequence', 'stop'],
    ['max_tokens', 'length'],
    ['model_context_window_exceeded', 'length'],
    ['guardrail_intervened', 'content-filter'],
    ['content_filtered', 'content-filter'],
    ['something_new', 'stop'],
  ])('stop reason %s finishes as %s', async (stopReason, expected) => {
    const body = join2(frame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'x' } }), frame('messageStop', { stopReason }));
    const events = await collect(bedrockConverseAdapter, ctx(serveBytes(body, { headers: STREAM }).fetch), simple());
    expect(events.at(-1)).toEqual({ type: 'finish', reason: expected });
  });

  it('folds the conversation into turns Converse accepts', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', mediaType: 'image/png', data: 'AAAA' }] },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'a', args: { x: 1 } }, { id: 'c2', name: 'b', args: 'not an object' }] },
      { role: 'tool', toolCallId: 'c1', content: 'one' },
      { role: 'tool', toolCallId: 'c2', content: '' },
      { role: 'user', content: 'and now?' },
      // An assistant message with nothing in it is dropped; a result with no visible call becomes text.
      { role: 'assistant', content: '' },
      { role: 'tool', toolCallId: 'ghost', content: 'late' },
      { role: 'user', content: '' },
    ];
    expect(toConverseMessages(messages, 'aws', 'm', false)).toEqual([
      { role: 'user', content: [{ text: 'look' }, { image: { format: 'png', source: { bytes: 'AAAA' } } }] },
      { role: 'assistant', content: [{ toolUse: { toolUseId: 'c1', name: 'a', input: { x: 1 } } }, { toolUse: { toolUseId: 'c2', name: 'b', input: {} } }] },
      {
        role: 'user',
        content: [
          { toolResult: { toolUseId: 'c1', content: [{ text: 'one' }], status: 'success' } },
          { toolResult: { toolUseId: 'c2', content: [{ text: '(no content)' }], status: 'success' } },
          { text: 'and now?' },
          { text: '[tool result for ghost]\nlate' },
          { text: '(no content)' },
        ],
      },
    ]);
  });

  it('places the reply cap, sampling, tools and Claude\'s own fields where Converse reads them', () => {
    const base: ChatRequest = { model: 'amazon.nova-lite-v1:0', messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }], tools: [{ name: 't', description: '', parameters: { type: 'object' } }] };
    expect(buildBedrockConverseBody(ctx(fetch), base)).toEqual({
      messages: [{ role: 'user', content: [{ text: 'u' }] }],
      system: [{ text: 's' }],
      inferenceConfig: { maxTokens: 4096 },
      toolConfig: { tools: [{ toolSpec: { name: 't', description: 't', inputSchema: { json: { type: 'object' } } } }] },
    });
    expect(buildBedrockConverseBody(ctx(fetch), { ...base, toolChoice: 'required', temperature: 0.2, topP: 0.9, topK: 20, maxOutputTokens: 100 })).toMatchObject({
      inferenceConfig: { maxTokens: 100, temperature: 0.2, topP: 0.9 },
      toolConfig: { toolChoice: { any: {} } },
    });
    expect(buildBedrockConverseBody(ctx(fetch), { ...base, toolChoice: 'auto' })['toolConfig']).toMatchObject({ toolChoice: { auto: {} } });
    // "none" has no word here: the tools are simply not offered.
    expect(buildBedrockConverseBody(ctx(fetch), { ...base, toolChoice: 'none' })['toolConfig']).toBeUndefined();

    const claude = buildBedrockConverseBody(ctx(fetch), { ...base, model: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', thinking: 'on', effort: 'low', temperature: 0.5, maxOutputTokens: 8000 });
    expect(claude['system']).toEqual([{ text: 's' }, { cachePoint: { type: 'default' } }]);
    expect((claude['messages'] as { content: unknown[] }[])[0]?.content.at(-1)).toEqual({ cachePoint: { type: 'default' } });
    expect(claude['additionalModelRequestFields']).toMatchObject({ thinking: { type: 'enabled' } });
    // No temperature together with thinking.
    expect(claude['inferenceConfig']).toEqual({ maxTokens: 8000 });
    expect(buildBedrockConverseBody(ctx(fetch), { ...base, model: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0' })['additionalModelRequestFields']).toBeUndefined();
  });

  it('lists the text models that can stream, from the control-plane host, signed the same way', async () => {
    const listing = JSON.stringify({
      modelSummaries: [
        { modelId: 'amazon.nova-lite-v1:0', outputModalities: ['TEXT'], responseStreamingSupported: true },
        { modelId: 'amazon.titan-image', outputModalities: ['IMAGE'] },
        { modelId: 'old.model', outputModalities: ['TEXT'], responseStreamingSupported: false },
        { nothing: true },
      ],
    });
    const net = serveBytes(listing, { headers: { 'content-type': 'application/json' } });
    expect(await bedrockConverseAdapter.listModels(ctx(net.fetch))).toEqual([{ id: 'amazon.nova-lite-v1:0' }]);
    expect(net.seen[0]?.url).toBe('https://bedrock.us-east-1.amazonaws.com/foundation-models?byOutputModality=TEXT');
    expect(net.seen[0]?.headers.authorization).toMatch(/SignedHeaders=host;x-amz-date/);
    await expect(bedrockConverseAdapter.listModels(ctx(serveBytes('{"message":"no"}', { status: 403 }).fetch))).rejects.toMatchObject({ kind: 'auth' });
    await expect(bedrockConverseAdapter.listModels(ctx(serveBytes('[]').fetch))).rejects.toMatchObject({ kind: 'unknown' });
    expect(controlPlaneBase('https://proxy.example.test/aws/')).toBe('https://proxy.example.test/aws');
    expect(converseUrl('https://h.example.test/', 'a:b/c')).toBe('https://h.example.test/model/a%3Ab%2Fc/converse-stream');
  });
});
