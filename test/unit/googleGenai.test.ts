import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildGoogleGenaiBody,
  cleanSchema,
  geminiThinkingTraits,
  googleGenaiAdapter,
  thinkingConfig,
  versionedBase,
} from '../../src/providers/adapters/googleGenai';
import { RUNAWAY_PREFIX } from '../../src/providers/assembly';
import { ProviderFailure } from '../../src/providers/errors';
import { getAdapter } from '../../src/providers/registry';
import type { AdapterContext, ChatRequest } from '../../src/providers/types';
import type { ChatMessage, ModelStreamEvent } from '../../src/shared/events';

// Recorded traffic (see NOTICE.txt beside the files). The adapter has been
// checked against these recordings only, never against the live service.
const FIXTURES = join(__dirname, '../fixtures/native/gemini');
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');
const recordedRequest = (name: string): Record<string, unknown> => JSON.parse(fixture(`${name}.request.json`)) as Record<string, unknown>;

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeFetch(reply: (sent: Sent) => Response | Promise<Response>): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const impl = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[key.toLowerCase()] = value;
    const entry: Sent = { url: String(input), method: init?.method ?? 'GET', headers, body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined };
    sent.push(entry);
    return reply(entry);
  };
  return { fetch: impl as typeof fetch, sent };
}

const sse = (body: string): Response => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
const chunk = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

function ctx(fetchImpl: typeof fetch, overrides: Partial<AdapterContext['config']> = {}, apiKey: string | null = 'test-key'): AdapterContext {
  return {
    config: {
      id: 'google',
      label: 'Google',
      adapter: 'google-genai',
      baseUrl: 'https://generativelanguage.googleapis.com',
      auth: 'x-goog-api-key',
      local: false,
      ...overrides,
    } as AdapterContext['config'],
    apiKey,
    fetch: fetchImpl,
  };
}

async function collect(context: AdapterContext, req: Partial<ChatRequest> = {}, signal: AbortSignal = new AbortController().signal): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  const request: ChatRequest = { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hi' }], ...req };
  for await (const event of googleGenaiAdapter.stream(context, request, signal)) events.push(event);
  return events;
}

/** Every key path of a JSON value, with array positions folded together: the shape, without the values. */
function shape(value: unknown, path = '', out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value as unknown[]) shape(item, `${path}[]`, out);
  else if (typeof value === 'object' && value !== null) {
    for (const [key, inner] of Object.entries(value)) {
      out.add(`${path}.${key}`);
      shape(inner, `${path}.${key}`, out);
    }
  }
  return out;
}

describe('the Google adapter against recorded traffic (P-307)', () => {
  it('is the adapter registered for google-genai', () => {
    expect(getAdapter('google-genai')).toBe(googleGenaiAdapter);
  });

  it('streams-text: builds the request the service accepted and reads the reply', async () => {
    const { fetch, sent } = fakeFetch(() => sse(fixture('streams-text.sse')));
    const events = await collect(ctx(fetch), {
      messages: [
        { role: 'system', content: 'You are concise.' },
        { role: 'user', content: 'Reply with exactly: Hello!' },
      ],
      maxOutputTokens: 80,
      temperature: 0,
    });
    expect(sent[0]?.body).toEqual(recordedRequest('streams-text'));
    expect(sent[0]?.method).toBe('POST');
    expect(sent[0]?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
    expect(sent[0]?.headers['x-goog-api-key']).toBe('test-key');
    expect(sent[0]?.headers['authorization']).toBeUndefined();
    // The key never travels in the address.
    expect(sent[0]?.url).not.toContain('test-key');
    expect(events).toEqual([
      { type: 'text-delta', text: 'Hello!' },
      // 2 answer tokens and 16 of thinking: both are output.
      { type: 'usage', input: 11, output: 18, reasoning: 16 },
      { type: 'finish', reason: 'stop' },
    ]);
  });

  it('streams-tool-call: the same structure as the accepted request, a locally made call id, and STOP read as a tool call', async () => {
    const { fetch, sent } = fakeFetch(() => sse(fixture('streams-tool-call.sse')));
    const events = await collect(ctx(fetch), {
      messages: [
        { role: 'system', content: 'Call tools exactly as requested.' },
        { role: 'user', content: 'Call get_weather with city exactly Paris.' },
      ],
      tools: [
        {
          name: 'get_weather',
          description: 'Get current weather for a city.',
          parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false, $schema: 'x' },
        },
      ],
      toolChoice: 'required',
      maxOutputTokens: 80,
      temperature: 0,
    });
    const recorded = recordedRequest('streams-tool-call');
    const built = sent[0]?.body as Record<string, unknown>;
    expect(built['contents']).toEqual(recorded['contents']);
    expect(built['systemInstruction']).toEqual(recorded['systemInstruction']);
    expect(built['tools']).toEqual(recorded['tools']);
    expect(built['generationConfig']).toEqual(recorded['generationConfig']);
    // The recording also names the one allowed function; the adapter sends the mode alone. Nothing it sends is outside the accepted shape.
    expect(built['toolConfig']).toEqual({ functionCallingConfig: { mode: 'ANY' } });
    const accepted = shape(recorded);
    for (const path of shape(built)) expect(accepted.has(path), path).toBe(true);

    const start = events[0];
    expect(start).toMatchObject({ type: 'tool-call-start', index: 0, name: 'get_weather' });
    const id = start?.type === 'tool-call-start' ? start.id : '';
    expect(id).toMatch(/^call_0_[0-9a-f]{12}$/);
    expect(events.slice(1)).toEqual([
      { type: 'tool-call-delta', index: 0, argsText: '{"city":"Paris"}' },
      { type: 'tool-call-end', index: 0, id, name: 'get_weather', args: { city: 'Paris' } },
      {
        type: 'reasoning-end',
        opaque: {
          provider: 'google',
          model: 'gemini-2.5-flash',
          payload: { parts: [{ call: id, signature: 'bmV1dHJhbC10aG91Z2h0LXNpZ25hdHVyZS1mb3ItdGVzdHM=' }], issued: [] },
        },
      },
      { type: 'usage', input: 55, output: 60, reasoning: 45 },
      { type: 'finish', reason: 'tool-calls' },
    ]);
  });

  it('image-input: a picture goes as inline data, exactly as in the accepted request', async () => {
    const recorded = recordedRequest('image-input') as {
      contents: { parts: [{ text: string }, { inlineData: { mimeType: 'image/png'; data: string } }] }[];
      systemInstruction: { parts: { text: string }[] };
    };
    const parts = recorded.contents[0]?.parts;
    const { fetch, sent } = fakeFetch(() => sse(fixture('image-input.sse')));
    const events = await collect(ctx(fetch), {
      messages: [
        { role: 'system', content: recorded.systemInstruction.parts[0]?.text ?? '' },
        {
          role: 'user',
          content: [
            { type: 'text', text: parts?.[0].text ?? '' },
            { type: 'image', mediaType: 'image/png', data: parts?.[1].inlineData.data ?? '' },
          ],
        },
      ],
      maxOutputTokens: 160,
      temperature: 0,
    });
    expect(sent[0]?.body).toEqual(recorded);
    expect(events).toEqual([
      { type: 'text-delta', text: 'jiggling restroom prison' },
      { type: 'usage', input: 291, output: 111, reasoning: 106 },
      { type: 'finish', reason: 'stop' },
    ]);
  });
});

describe('the Google adapter: request building', () => {
  const body = (req: Partial<ChatRequest>, model = 'gemini-2.5-flash'): Record<string, unknown> =>
    buildGoogleGenaiBody(ctx(fetch), { model, messages: [{ role: 'user', content: 'hi' }], ...req });

  it('reduces tool schemas at every depth and leaves the original untouched', () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      $defs: { thing: { type: 'string' } },
      properties: {
        mode: { const: 'fast' },
        nested: {
          type: 'object',
          additionalProperties: { type: 'string' },
          properties: { ref: { $ref: '#/$defs/thing' }, list: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { k: { const: 1 } } } } },
        },
        either: { oneOf: [{ type: 'string' }], description: 'kept' },
      },
    };
    const copy = JSON.stringify(schema);
    expect(cleanSchema(schema)).toEqual({
      type: 'object',
      properties: {
        mode: { enum: ['fast'] },
        nested: { type: 'object', properties: { ref: {}, list: { type: 'array', items: { type: 'object', properties: { k: { enum: [1] } } } } } },
        either: { description: 'kept' },
      },
    });
    expect(JSON.stringify(schema)).toBe(copy);
    const text = JSON.stringify(body({ tools: [{ name: 't', description: 'd', parameters: schema }] }));
    for (const banned of ['additionalProperties', '$defs', '$ref', '"const"', 'oneOf']) expect(text).not.toContain(banned);
    // A tool with no parameters still gets an object schema.
    expect(body({ tools: [{ name: 't', description: 'd', parameters: {} }] })['tools']).toEqual([
      { functionDeclarations: [{ name: 't', description: 'd', parameters: { type: 'object', properties: {} } }] },
    ]);
  });

  it('puts function responses in a user turn, by name, and never echoes an id it made up itself', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'weather?' },
      { role: 'assistant', content: 'Checking.', toolCalls: [{ id: 'call_0_abc', name: 'get_weather', args: { city: 'Paris' } }, { id: 'call_1_def', name: 'get_time', args: 'not an object' }] },
      { role: 'tool', toolCallId: 'call_0_abc', content: 'Sunny' },
      { role: 'tool', toolCallId: 'call_1_def', content: [{ type: 'text', text: 'Noon' }, { type: 'image', mediaType: 'image/png', data: 'AAAA' }] },
      { role: 'tool', toolCallId: 'gone', content: 'orphan' },
      { role: 'user', content: 'thanks' },
    ];
    const built = body({ messages });
    expect(built['contents']).toEqual([
      { role: 'user', parts: [{ text: 'weather?' }] },
      {
        role: 'model',
        parts: [{ text: 'Checking.' }, { functionCall: { name: 'get_weather', args: { city: 'Paris' } } }, { functionCall: { name: 'get_time', args: {} } }],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'get_weather', response: { output: 'Sunny' } } },
          { functionResponse: { name: 'get_time', response: { output: 'Noon' } } },
          { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
          { text: '[Result of an earlier tool call]\norphan' },
          { text: 'thanks' },
        ],
      },
    ]);
    expect(JSON.stringify(built)).not.toContain('call_0_abc');
  });

  it('replays signatures and API-issued ids only to the provider and model that produced them', () => {
    const reasoning = { provider: 'google', model: 'gemini-3-flash', payload: { parts: [{ call: 'api-1', signature: 'SIG' }, { text: true, signature: 'TSIG' }], issued: ['api-1'] } };
    const messages: ChatMessage[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'On it.', toolCalls: [{ id: 'api-1', name: 'a', args: {} }], reasoning },
      { role: 'tool', toolCallId: 'api-1', content: 'done' },
    ];
    const same = body({ messages }, 'gemini-3-flash')['contents'] as { parts: unknown[] }[];
    expect(same[1]?.parts).toEqual([{ text: 'On it.', thoughtSignature: 'TSIG' }, { functionCall: { name: 'a', args: {}, id: 'api-1' }, thoughtSignature: 'SIG' }]);
    expect(same[2]?.parts).toEqual([{ functionResponse: { name: 'a', response: { output: 'done' }, id: 'api-1' } }]);
    const other = JSON.stringify(body({ messages }, 'gemini-2.5-pro'));
    expect(other).not.toContain('SIG');
    expect(other).not.toContain('api-1');
  });

  it('never sends an empty user turn, and folds several system messages into one instruction', () => {
    const built = body({ messages: [{ role: 'system', content: 'A' }, { role: 'system', content: 'B' }, { role: 'user', content: '' }] });
    expect(built['systemInstruction']).toEqual({ parts: [{ text: 'A\n\nB' }] });
    expect(built['contents']).toEqual([{ role: 'user', parts: [{ text: '(no content)' }] }]);
    expect(body({})['systemInstruction']).toBeUndefined();
    expect(body({})['generationConfig']).toEqual({ maxOutputTokens: 4096 });
  });

  it('maps tool choice and leaves it out with no tools', () => {
    const tools = [{ name: 't', description: 'd', parameters: { type: 'object', properties: {} } }];
    expect(body({ tools, toolChoice: 'auto' })['toolConfig']).toEqual({ functionCallingConfig: { mode: 'AUTO' } });
    expect(body({ tools, toolChoice: 'none' })['toolConfig']).toEqual({ functionCallingConfig: { mode: 'NONE' } });
    expect(body({ tools })['toolConfig']).toBeUndefined();
    expect(body({ toolChoice: 'required' })['toolConfig']).toBeUndefined();
  });

  it('thinking is a budget on one generation and a level that cannot be switched off on the next', () => {
    expect(geminiThinkingTraits('gemini-2.5-flash')).toEqual({ dial: 'budget' });
    expect(geminiThinkingTraits('gemini-3-flash-preview')).toEqual({ dial: 'level', floor: 'MINIMAL' });
    expect(geminiThinkingTraits('gemini-3.1-pro')).toEqual({ dial: 'level', floor: 'LOW' });

    expect(thinkingConfig('gemini-2.5-flash', undefined, undefined)).toBeUndefined();
    expect(thinkingConfig('gemini-2.5-flash', 'off', undefined)).toEqual({ thinkingBudget: 0 });
    expect(thinkingConfig('gemini-2.5-flash', 'on', undefined)).toEqual({ includeThoughts: true });
    expect(thinkingConfig('gemini-2.5-pro', 'on', 'medium')).toEqual({ includeThoughts: true, thinkingBudget: 8192 });
    // The large 2.5 model cannot switch thinking off: "off" is its smallest budget, never 0.
    expect(thinkingConfig('gemini-2.5-pro', 'off', undefined)).toEqual({ thinkingBudget: 128 });
    expect(thinkingConfig('gemini-2.5-pro-preview-06-05', 'off', 'high')).toEqual({ thinkingBudget: 128 });
    expect(thinkingConfig('gemini-2.5-flash-lite', 'off', undefined)).toEqual({ thinkingBudget: 0 });
    expect(thinkingConfig('gemini-2.5-pro', 'on', 'xhigh')).toEqual({ includeThoughts: true, thinkingBudget: 24576 });

    expect(thinkingConfig('gemini-3-flash', 'off', 'high')).toEqual({ thinkingLevel: 'MINIMAL' });
    expect(thinkingConfig('gemini-3-pro', 'off', undefined)).toEqual({ thinkingLevel: 'LOW' });
    expect(thinkingConfig('gemini-3-pro', 'on', 'low')).toEqual({ includeThoughts: true, thinkingLevel: 'LOW' });
    expect(thinkingConfig('gemini-3-flash', undefined, 'high')).toEqual({ includeThoughts: true, thinkingLevel: 'HIGH' });

    expect(body({ thinking: 'off' })['generationConfig']).toEqual({ maxOutputTokens: 4096, thinkingConfig: { thinkingBudget: 0 } });
  });

  it('adds the API version to a bare host and keeps one that is already there', () => {
    expect(versionedBase('https://generativelanguage.googleapis.com/')).toBe('https://generativelanguage.googleapis.com/v1beta');
    expect(versionedBase('http://127.0.0.1:9/v1beta')).toBe('http://127.0.0.1:9/v1beta');
    expect(versionedBase('http://127.0.0.1:9/v1')).toBe('http://127.0.0.1:9/v1');
  });
});

describe('the Google adapter: reading replies', () => {
  const text = (value: string, extra: Record<string, unknown> = {}): unknown => ({ candidates: [{ content: { parts: [{ text: value }], role: 'model' }, ...extra }] });

  it('turns thought parts into reasoning, closed when the answer starts', async () => {
    const { fetch } = fakeFetch(() =>
      sse(
        chunk({ candidates: [{ content: { parts: [{ text: 'Let me ', thought: true }] } }] }) +
          chunk({ candidates: [{ content: { parts: [{ text: 'think.', thought: true }] } }] }) +
          chunk(text('Four')) +
          chunk({ ...(text('.', { finishReason: 'STOP' }) as object), usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, cachedContentTokenCount: 4 } }),
      ),
    );
    expect(await collect(ctx(fetch))).toEqual([
      { type: 'reasoning-delta', text: 'Let me ' },
      { type: 'reasoning-delta', text: 'think.' },
      { type: 'reasoning-end' },
      { type: 'text-delta', text: 'Four' },
      { type: 'text-delta', text: '.' },
      { type: 'usage', input: 10, output: 2, cachedInput: 4 },
      { type: 'finish', reason: 'stop' },
    ]);
  });

  it('keeps an id the API issued and remembers that it did; numbers parallel calls from zero', async () => {
    const { fetch } = fakeFetch(() =>
      sse(
        chunk({
          candidates: [
            {
              content: { parts: [{ functionCall: { name: 'a', args: { x: 1 }, id: 'api-7' }, thoughtSignature: 'S1' }, { functionCall: { name: 'b' } }, { functionCall: { name: 'c', args: [1] } }] },
              finishReason: 'STOP',
            },
          ],
        }),
      ),
    );
    const events = await collect(ctx(fetch), { model: 'gemini-3-flash' });
    const ends = events.filter((event) => event.type === 'tool-call-end');
    expect(ends[0]).toEqual({ type: 'tool-call-end', index: 0, id: 'api-7', name: 'a', args: { x: 1 } });
    expect(ends[1]).toMatchObject({ index: 1, name: 'b', args: {} });
    // Arguments that are not an object are an error on the call, never an empty object.
    expect(ends[2]).toMatchObject({ index: 2, name: 'c', argsError: expect.any(String) as string });
    expect(ends[2] && 'args' in ends[2]).toBe(false);
    const end = events.find((event) => event.type === 'reasoning-end');
    expect(end).toEqual({ type: 'reasoning-end', opaque: { provider: 'google', model: 'gemini-3-flash', payload: { parts: [{ call: 'api-7', signature: 'S1' }], issued: ['api-7'] } } });
    expect(events.at(-1)).toEqual({ type: 'finish', reason: 'tool-calls' });
  });

  it('an unfamiliar finish reason with nothing said is an error, not an empty reply; with text it is an ordinary end', async () => {
    for (const reason of ['OTHER', 'SOMETHING_NEW']) {
      const empty = fakeFetch(() => sse(chunk({ candidates: [{ finishReason: reason }] })));
      const events = await collect(ctx(empty.fetch));
      expect(events.map((event) => event.type), reason).toEqual(['error', 'finish']);
      expect(events[0]).toMatchObject({ type: 'error', error: { kind: 'unknown', message: expect.stringContaining(reason) as never } });
      expect(events.at(-1)).toEqual({ type: 'finish', reason: 'error' });
    }
    const withText = fakeFetch(() => sse(chunk(text('Here it is.', { finishReason: 'OTHER' }))));
    expect((await collect(ctx(withText.fetch))).at(-1)).toEqual({ type: 'finish', reason: 'stop' });
    const plain = fakeFetch(() => sse(chunk({ candidates: [{ finishReason: 'STOP' }] })));
    expect((await collect(ctx(plain.fetch))).at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });

  it('maps finish reasons: the limit, and a safety block reported as a refusal', async () => {
    const length = fakeFetch(() => sse(chunk(text('cut', { finishReason: 'MAX_TOKENS' }))));
    expect((await collect(ctx(length.fetch))).at(-1)).toEqual({ type: 'finish', reason: 'length' });
    for (const reason of ['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII']) {
      const blocked = fakeFetch(() => sse(chunk({ candidates: [{ finishReason: reason }] })));
      const events = await collect(ctx(blocked.fetch));
      expect(events).toEqual([{ type: 'finish', reason: 'content-filter' }]);
    }
    // A prompt that was blocked has no candidate at all.
    const prompt = fakeFetch(() => sse(chunk({ promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 5 } })));
    expect(await collect(ctx(prompt.fetch))).toEqual([
      { type: 'usage', input: 5, output: 0 },
      { type: 'finish', reason: 'content-filter' },
    ]);
  });

  it('reports a function call the service could not form as an error', async () => {
    const { fetch } = fakeFetch(() => sse(chunk({ candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' }] })));
    const events = await collect(ctx(fetch));
    expect(events.map((event) => event.type)).toEqual(['error', 'finish']);
    expect(events.at(-1)).toEqual({ type: 'finish', reason: 'error' });
  });

  it('classifies HTTP failures, errors inside the stream and a stream that just stops', async () => {
    const denied = fakeFetch(() => new Response(JSON.stringify({ error: { code: 403, message: 'API key not valid.', status: 'PERMISSION_DENIED' } }), { status: 403 }));
    expect(await collect(ctx(denied.fetch))).toEqual([{ type: 'error', error: expect.objectContaining({ kind: 'auth', status: 403 }) as never }, { type: 'finish', reason: 'error' }]);
    const limited = fakeFetch(() => new Response('{"error":{"code":429,"message":"slow down","status":"RESOURCE_EXHAUSTED"}}', { status: 429, headers: { 'retry-after': '3' } }));
    expect((await collect(ctx(limited.fetch)))[0]).toMatchObject({ type: 'error', error: { kind: 'rate_limit', retryAfterMs: 3000 } });
    const inside = fakeFetch(() => sse(chunk(text('par')) + chunk({ error: { code: 503, message: 'The model is overloaded.', status: 'UNAVAILABLE' } })));
    const events = await collect(ctx(inside.fetch));
    expect(events.map((event) => event.type)).toEqual(['text-delta', 'error', 'finish']);
    const cut = fakeFetch(() => sse(chunk(text('par'))));
    expect((await collect(ctx(cut.fetch))).slice(-2)).toEqual([
      { type: 'error', error: { kind: 'network', message: 'The stream ended before the response was complete.' } },
      { type: 'finish', reason: 'error' },
    ]);
    const thrown = fakeFetch(() => Promise.reject(new TypeError('fetch failed')));
    expect((await collect(ctx(thrown.fetch))).at(-1)).toEqual({ type: 'finish', reason: 'error' });
  });

  it('ends as aborted when the caller (or a watchdog above) cancels, before and during the stream', async () => {
    const before = new AbortController();
    before.abort();
    const never = fakeFetch((): Promise<Response> => Promise.reject(new DOMException('aborted', 'AbortError')));
    expect(await collect(ctx(never.fetch), {}, before.signal)).toEqual([{ type: 'finish', reason: 'aborted' }]);

    const during = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const hanging = async (_input: unknown, init?: RequestInit): Promise<Response> => {
      seenSignal = init?.signal ?? undefined;
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(chunk({ candidates: [{ content: { parts: [{ text: 'par' }] } }] })));
          init?.signal?.addEventListener('abort', () => {
            controller.error(new DOMException('aborted', 'AbortError'));
          });
        },
      });
      return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    };
    const events: ModelStreamEvent[] = [];
    for await (const event of googleGenaiAdapter.stream(ctx(hanging as typeof fetch), { model: 'm', messages: [{ role: 'user', content: 'hi' }] }, during.signal)) {
      events.push(event);
      if (event.type === 'text-delta') during.abort();
    }
    expect(events).toEqual([{ type: 'text-delta', text: 'par' }, { type: 'finish', reason: 'aborted' }]);
    // The stalled-stream watchdogs work by aborting this signal, so the request must be tied to it.
    expect(seenSignal?.aborted).toBe(true);
  });

  it('ends a thinking runaway itself', async () => {
    const { fetch } = fakeFetch(() => sse(chunk({ candidates: [{ content: { parts: [{ text: 'x'.repeat(50), thought: true }] } }] }) + chunk(text('late', { finishReason: 'STOP' }))));
    const events = await collect(ctx(fetch), { runawayChars: 10 });
    expect(events.at(-2)).toMatchObject({ type: 'error', error: { kind: 'timeout', message: expect.stringContaining(RUNAWAY_PREFIX) as string } });
    expect(events.at(-1)).toEqual({ type: 'finish', reason: 'error' });
  });

  it('reads a whole reply sent as one JSON body through the same decoder', async () => {
    const { fetch } = fakeFetch(() => new Response(JSON.stringify(text('Hello', { finishReason: 'STOP' })), { status: 200, headers: { 'content-type': 'application/json' } }));
    expect(await collect(ctx(fetch))).toEqual([{ type: 'text-delta', text: 'Hello' }, { type: 'finish', reason: 'stop' }]);
  });
});

describe('the Google adapter: model listing', () => {
  it('lists chat models with their input limits, following pages, with the key in a header', async () => {
    const { fetch, sent } = fakeFetch((request) =>
      request.url.includes('pageToken=next%2F1')
        ? Response.json({ models: [{ name: 'models/gemini-b', inputTokenLimit: 32768, supportedGenerationMethods: ['generateContent'] }] })
        : Response.json({
            models: [
              { name: 'models/gemini-a', inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: ['generateContent', 'countTokens'] },
              { name: 'models/embedding-1', inputTokenLimit: 2048, supportedGenerationMethods: ['embedContent'] },
              { name: 'models/no-limit' },
              { displayName: 'nameless' },
            ],
            nextPageToken: 'next/1',
          }),
    );
    expect(await googleGenaiAdapter.listModels(ctx(fetch))).toEqual([{ id: 'gemini-a', contextLength: 1048576 }, { id: 'no-limit' }, { id: 'gemini-b', contextLength: 32768 }]);
    expect(sent.map((entry) => entry.url)).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=next%2F1',
    ]);
    expect(sent.every((entry) => entry.headers['x-goog-api-key'] === 'test-key' && entry.method === 'GET')).toBe(true);
  });

  it('uses a bearer token when configured and nothing for auth none', async () => {
    const bearer = fakeFetch(() => Response.json({ models: [] }));
    await googleGenaiAdapter.listModels(ctx(bearer.fetch, { auth: 'bearer' }));
    expect(bearer.sent[0]?.headers['authorization']).toBe('Bearer test-key');
    expect(bearer.sent[0]?.headers['x-goog-api-key']).toBeUndefined();
    const none = fakeFetch(() => Response.json({ models: [] }));
    await googleGenaiAdapter.listModels(ctx(none.fetch, { auth: 'none' }));
    expect(none.sent[0]?.headers['x-goog-api-key']).toBeUndefined();
  });

  it('throws a classified failure for a refusal, an unreadable list and a network fault', async () => {
    const denied = fakeFetch(() => new Response('{"error":{"message":"API key not valid"}}', { status: 401 }));
    await expect(googleGenaiAdapter.listModels(ctx(denied.fetch))).rejects.toMatchObject({ kind: 'auth' });
    await expect(googleGenaiAdapter.listModels(ctx(denied.fetch))).rejects.toBeInstanceOf(ProviderFailure);
    const odd = fakeFetch(() => Response.json({ data: [] }));
    await expect(googleGenaiAdapter.listModels(ctx(odd.fetch))).rejects.toMatchObject({ kind: 'unknown' });
    const down = fakeFetch(() => Promise.reject(new TypeError('fetch failed')));
    await expect(googleGenaiAdapter.listModels(ctx(down.fetch))).rejects.toBeInstanceOf(ProviderFailure);
  });
});
