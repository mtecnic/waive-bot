import { beforeEach, describe, expect, it } from 'vitest';
import { buildOllamaChatBody, forgetOllamaThinkCompat, ollamaChatAdapter, toOllamaMessages } from '../../../src/providers/adapters/ollamaChat';
import { forgetOllamaVersions, ollamaNumCtx, ollamaRoot, ollamaTakesThinkLevels, ollamaVersion, OLLAMA_MAX_AUTO_CONTEXT } from '../../../src/providers/local/ollama';
import { getAdapter } from '../../../src/providers/registry';
import type { ChatRequest } from '../../../src/providers/types';
import { findPreset } from '../../../src/shared/presets';
import { createMockOllamaNative } from '../../fixtures/mockOllamaNative';
import type { MockOllamaNativeOptions } from '../../fixtures/mockOllamaNative';
import { collect, ofType, provider, reasoningOfEvents, textOfEvents } from './helpers';

/**
 * Ollama's own chat API (P-342, P-023), against a stand-in built from
 * Ollama's published API pages. The bytes of every answer go through an
 * injected fetch in small chunks. Nothing here was run against a real Ollama.
 */

const config = (over: Record<string, unknown> = {}) => provider({ id: 'ollama', adapter: 'ollama-chat', baseUrl: 'http://127.0.0.1:11434', auth: 'none', local: true, preset: 'ollama-direct', ...over });
const simple = (over: Partial<ChatRequest> = {}): ChatRequest => ({ model: 'qwen3:8b', messages: [{ role: 'user', content: 'hi' }], ...over });

function world(options: MockOllamaNativeOptions = {}, configOver: Record<string, unknown> = {}) {
  const mock = createMockOllamaNative(options);
  return { mock, ctx: { config: config(configOver), apiKey: null, fetch: mock.fetch } };
}

beforeEach(() => {
  forgetOllamaVersions();
  forgetOllamaThinkCompat();
});

describe('Ollama direct: the request', () => {
  it('is registered for its kind; the preset says it was not run against a real Ollama; detected servers keep the compatible API', () => {
    expect(getAdapter('ollama-chat')).toBe(ollamaChatAdapter);
    expect(findPreset('ollama-direct')).toMatchObject({ adapter: 'ollama-chat', advanced: true });
    expect(findPreset('ollama-direct')?.untested).toMatch(/not been run against a real Ollama/);
    expect(findPreset('ollama')?.adapter).toBe('openai-chat');
  });

  it('posts to /api/chat at the server root, whatever the saved address ends in', async () => {
    for (const baseUrl of ['http://127.0.0.1:11434', 'http://127.0.0.1:11434/', 'http://127.0.0.1:11434/v1', 'http://127.0.0.1:11434/v1/']) {
      const w = world({}, { baseUrl });
      await collect(ollamaChatAdapter, w.ctx, simple());
      expect(w.mock.requests.map((request) => `${request.method} ${request.path}`)).toEqual(['POST /api/chat']);
    }
    expect(ollamaRoot('http://host.test:1234/v1/')).toBe('http://host.test:1234');
  });

  it('asks for the window: the one the owner typed in full, else the detected one up to 32,768, else that ceiling', () => {
    const ctx = world().ctx;
    expect((buildOllamaChatBody(ctx, simple())['options'] as Record<string, unknown>)['num_ctx']).toBe(32_768);
    expect((buildOllamaChatBody(ctx, simple({ numCtx: 8192 }))['options'] as Record<string, unknown>)['num_ctx']).toBe(8192);
    expect((buildOllamaChatBody(ctx, simple({ numCtx: 131_072 }))['options'] as Record<string, unknown>)['num_ctx']).toBe(32_768);
    expect((buildOllamaChatBody(ctx, simple(), { detectedContext: 16_384 })['options'] as Record<string, unknown>)['num_ctx']).toBe(16_384);
    const typed = world({}, { contextOverrides: { 'qwen3:8b': 100_000 } }).ctx;
    // The owner's number is not capped, and another model's number is not this model's.
    expect((buildOllamaChatBody(typed, simple({ numCtx: 8192 }))['options'] as Record<string, unknown>)['num_ctx']).toBe(100_000);
    expect((buildOllamaChatBody(typed, simple({ model: 'other:1b' }))['options'] as Record<string, unknown>)['num_ctx']).toBe(32_768);
    expect([ollamaNumCtx(undefined, undefined), ollamaNumCtx(undefined, 4096), ollamaNumCtx(200_000, 4096), OLLAMA_MAX_AUTO_CONTEXT]).toEqual([32_768, 4096, 200_000, 32_768]);
  });

  it('sends sampling and the reply cap in options, tools as functions, and no tools at all for "none"', () => {
    const ctx = world().ctx;
    const tools = [{ name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }];
    const body = buildOllamaChatBody(ctx, simple({ temperature: 0.6, topP: 0.95, topK: 20, maxOutputTokens: 512, tools, toolChoice: 'auto' }));
    expect(body).toEqual({
      model: 'qwen3:8b',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      keep_alive: '30m',
      options: { temperature: 0.6, top_p: 0.95, top_k: 20, num_ctx: 32_768, num_predict: 512 },
      tools: [{ type: 'function', function: tools[0] }],
    });
    expect(buildOllamaChatBody(ctx, simple({ tools, toolChoice: 'none' }))['tools']).toBeUndefined();
    // Nothing asked about thinking: nothing sent, and the model keeps its own default.
    expect('think' in body).toBe(false);
  });

  it('writes the history the way this wire wants it: object arguments, the tool named on its result, pictures as bare base64', () => {
    expect(
      toOllamaMessages([
        { role: 'system', content: 'sys' },
        { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', mediaType: 'image/png', data: 'AAAA' }] },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'get_weather', args: { city: 'Paris' } }, { id: 'c2', name: 'odd', args: 'text' }] },
        { role: 'tool', toolCallId: 'c1', content: '22 and sunny' },
        { role: 'tool', toolCallId: 'gone', content: 'late' },
        { role: 'assistant', content: 'It is sunny.' },
      ]),
    ).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'look', images: ['AAAA'] },
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'get_weather', arguments: { city: 'Paris' } } }, { function: { name: 'odd', arguments: {} } }] },
      { role: 'tool', content: '22 and sunny', tool_name: 'get_weather' },
      { role: 'tool', content: 'late' },
      { role: 'assistant', content: 'It is sunny.' },
    ]);
  });
});

describe('Ollama direct: think (P-023)', () => {
  it('a server before 0.11 is sent a boolean only; from 0.11 the level goes to the family that reads levels', async () => {
    const cases: [string | undefined, string, Partial<ChatRequest>, unknown][] = [
      ['0.9.6', 'gpt-oss:20b', { effort: 'high' }, true],
      ['0.10.1', 'gpt-oss:20b', { thinking: 'on', effort: 'low' }, true],
      ['0.11.0', 'gpt-oss:20b', { effort: 'high' }, 'high'],
      ['0.12.3', 'gpt-oss:20b', { thinking: 'on', effort: 'xhigh' }, 'high'],
      ['1.0.0', 'gpt-oss:20b', { effort: 'low' }, 'low'],
      // No version answer: treated as an old server.
      [undefined, 'gpt-oss:20b', { effort: 'medium' }, true],
      // Every other model takes true or false, on any version.
      ['0.12.3', 'qwen3:8b', { thinking: 'on', effort: 'high' }, true],
      ['0.12.3', 'qwen3:8b', { thinking: 'off', effort: 'high' }, false],
      ['0.9.6', 'qwen3:8b', { thinking: 'off' }, false],
    ];
    for (const [version, model, request, expected] of cases) {
      forgetOllamaVersions();
      const w = world({ ...(version !== undefined ? { version } : {}), models: [{ name: model }] });
      await collect(ollamaChatAdapter, w.ctx, simple({ model, ...request }));
      expect(w.mock.chats()[0]?.['think']).toEqual(expected);
    }
  });

  it('reads the version once per server and remembers it; with nothing asked about thinking it is not read at all', async () => {
    const w = world({ version: '0.12.0', models: [{ name: 'gpt-oss:20b' }] });
    await collect(ollamaChatAdapter, w.ctx, simple({ model: 'gpt-oss:20b' }));
    expect(w.mock.requests.filter((request) => request.path === '/api/version')).toHaveLength(0);
    await collect(ollamaChatAdapter, w.ctx, simple({ model: 'gpt-oss:20b', effort: 'low' }));
    await collect(ollamaChatAdapter, w.ctx, simple({ model: 'gpt-oss:20b', effort: 'high' }));
    expect(w.mock.requests.filter((request) => request.path === '/api/version')).toHaveLength(1);
    // Ten minutes later it is asked again.
    expect(await ollamaVersion('http://127.0.0.1:11434/v1', w.mock.fetch, undefined, Date.now() + 11 * 60 * 1000)).toBe('0.12.0');
    expect(w.mock.requests.filter((request) => request.path === '/api/version')).toHaveLength(2);
    expect(['0.10.9', '0.11.0', '0.11.0-rc1', '1.2.3', 'dev', undefined].map((version) => ollamaTakesThinkLevels(version))).toEqual([false, true, true, true, false, false]);
  });

  it('a server that refuses the level anyway is asked again with a boolean, once, and that is remembered', async () => {
    // It says 0.11 (a fork, a proxy) and still takes booleans only.
    const w = world({ version: '0.11.2', thinkBooleanOnly: true, models: [{ name: 'gpt-oss:20b' }] });
    const events = await collect(ollamaChatAdapter, w.ctx, simple({ model: 'gpt-oss:20b', effort: 'high' }));
    expect(w.mock.chats().map((body) => body['think'])).toEqual(['high', true]);
    expect(textOfEvents(events)).toBe('Hello');
    await collect(ollamaChatAdapter, w.ctx, simple({ model: 'gpt-oss:20b', effort: 'high' }));
    expect(w.mock.chats().map((body) => body['think'])).toEqual(['high', true, true]);
  });

  it('a model that cannot think is asked again without the field', async () => {
    const w = world({ version: '0.12.0', models: [{ name: 'llama3:8b' }], noThinkModels: ['llama3:8b'] });
    const events = await collect(ollamaChatAdapter, w.ctx, simple({ model: 'llama3:8b', thinking: 'off' }));
    expect(w.mock.chats().map((body) => 'think' in body)).toEqual([true, false]);
    expect(events.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
  });
});

describe('Ollama direct: the answer, from bytes', () => {
  it('turns the lines into text, with usage from the closing line, whatever the chunk boundaries', async () => {
    for (const chunkBytes of [1, 5, 17, 100_000]) {
      const w = world({ replies: [{ text: 'Hello there, wörld.', promptTokens: 25, outputTokens: 6 }], chunkBytes });
      const events = await collect(ollamaChatAdapter, w.ctx, simple());
      expect(textOfEvents(events)).toBe('Hello there, wörld.');
      expect(events.slice(-2)).toEqual([{ type: 'usage', input: 25, output: 6 }, { type: 'finish', reason: 'stop' }]);
    }
  });

  it('separates thinking from the answer, both from its own field and from inline tags of an older template', async () => {
    const own = world({ replies: [{ thinking: 'Let me see.', text: 'Four.' }] });
    const ownEvents = await collect(ollamaChatAdapter, own.ctx, simple());
    expect([reasoningOfEvents(ownEvents), textOfEvents(ownEvents)]).toEqual(['Let me see.', 'Four.']);
    // Reasoning is closed before the answer starts.
    const types = ownEvents.map((event) => event.type);
    expect(types.indexOf('reasoning-end')).toBeLessThan(types.indexOf('text-delta'));

    const inline = world({ replies: [{ text: '<think>Hmm, two plus two.</think>Four.' }], pieceChars: 3 });
    const inlineEvents = await collect(ollamaChatAdapter, inline.ctx, simple());
    expect([reasoningOfEvents(inlineEvents), textOfEvents(inlineEvents)]).toEqual(['Hmm, two plus two.', 'Four.']);
  });

  it('a closing think tag with no opener takes back the text already shown and re-labels it, unless the server separated thinking itself (P-008)', async () => {
    const w = world({ replies: [{ text: 'Two plus two.</think>Four.' }, { thinking: 'Apart.', text: 'An answer</think> with a stray tag.' }], pieceChars: 5 });
    const events = (await collect(ollamaChatAdapter, w.ctx, simple())) as unknown as ({ type: string; text?: string; chars?: number; reason?: string })[];
    const at = events.findIndex((event) => event.type === 'text-retract');
    const shownBefore = events.slice(0, at).map((event) => (event.type === 'text-delta' ? event.text : '')).join('');
    expect(shownBefore.length).toBeGreaterThan(0);
    expect(events[at]).toEqual({ type: 'text-retract', reason: 'retry', chars: shownBefore.length });
    expect(events.map((event) => (event.type === 'reasoning-delta' ? event.text : '')).join('')).toBe('Two plus two.');
    expect(events.slice(at).map((event) => (event.type === 'text-delta' ? event.text : '')).join('')).toBe('Four.');

    const separated = await collect(ollamaChatAdapter, w.ctx, simple());
    expect(separated.some((event) => (event as { type: string }).type === 'text-retract')).toBe(false);
    expect([reasoningOfEvents(separated), textOfEvents(separated)]).toEqual(['Apart.', 'An answer with a stray tag.']);
  });

  it('takes whole tool calls with object arguments, and gives each an id of its own', async () => {
    const w = world({ replies: [{ text: 'Checking.', toolCalls: [{ name: 'get_weather', arguments: { city: 'Paris' } }, { name: 'get_time', arguments: '{"zone":"CET"}' }, { name: 'ping', arguments: {} }] }] });
    const events = await collect(ollamaChatAdapter, w.ctx, simple());
    const ends = ofType(events, 'tool-call-end');
    expect(ends.map((end) => [end.index, end.name, end.args])).toEqual([[0, 'get_weather', { city: 'Paris' }], [1, 'get_time', { zone: 'CET' }], [2, 'ping', {}]]);
    expect(new Set(ends.map((end) => end.id)).size).toBe(3);
    expect(ofType(events, 'tool-call-start').map((start) => start.id)).toEqual(ends.map((end) => end.id));
    // The server says "stop" after tool calls; the reason is taken from what was sent.
    expect(events.at(-1)).toEqual({ type: 'finish', reason: 'tool-calls' });
  });

  it('a reply cut by the limit finishes as length', async () => {
    const w = world({ replies: [{ text: 'Half an ans', doneReason: 'length' }] });
    expect((await collect(ollamaChatAdapter, w.ctx, simple())).at(-1)).toEqual({ type: 'finish', reason: 'length' });
  });

  it('an error line in the stream, a refusal, a missing model and a body that just stops are errors, each of its kind', async () => {
    const mid = world({ replies: [{ text: 'So far', streamError: 'an error was encountered while running the model: CUDA error: out of memory' }] });
    const midEvents = await collect(ollamaChatAdapter, mid.ctx, simple());
    expect(midEvents.slice(-2).map((event) => event.type)).toEqual(['error', 'finish']);
    expect(ofType(midEvents, 'error')[0]?.error.message).toContain('out of memory');

    const overflow = world({ replies: [{ status: 400, error: 'prompt too long; exceeded max context length by 4 tokens' }] });
    expect(ofType(await collect(ollamaChatAdapter, overflow.ctx, simple()), 'error')[0]?.error).toMatchObject({ kind: 'context_overflow', status: 400 });

    const missing = world();
    expect(ofType(await collect(ollamaChatAdapter, missing.ctx, simple({ model: 'nope:1b' })), 'error')[0]?.error).toMatchObject({ kind: 'model_not_found', status: 404 });

    const dropped = world({ replies: [{ text: 'Half', noDone: true }] });
    const droppedEvents = await collect(ollamaChatAdapter, dropped.ctx, simple());
    expect(droppedEvents.slice(-2)).toEqual([{ type: 'error', error: { kind: 'network', message: 'The stream ended before the response was complete.' } }, { type: 'finish', reason: 'error' }]);

    // A last line without its line break is still read; lines that are not JSON are skipped.
    const ragged = world({ replies: [{ rawLines: ['not json', '{"message":{"content":"ok"},"done":false}', '{"message":{"content":""},"done":true,"prompt_eval_count":3,"eval_count":1}'] }] });
    const raggedEvents = await collect(ollamaChatAdapter, ragged.ctx, simple());
    expect(raggedEvents).toEqual([{ type: 'text-delta', text: 'ok' }, { type: 'usage', input: 3, output: 1 }, { type: 'finish', reason: 'stop' }]);
  });

  it('stops when told to, a network failure is an error, and thinking that never ends is cut', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await collect(ollamaChatAdapter, world().ctx, simple(), controller.signal)).toEqual([{ type: 'finish', reason: 'aborted' }]);
    const down = await collect(ollamaChatAdapter, { config: config(), apiKey: null, fetch: (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch }, simple());
    expect(down.map((event) => event.type)).toEqual(['error', 'finish']);
    const runaway = world({ replies: [{ thinking: 'x'.repeat(400), text: 'never reached' }] });
    const events = await collect(ollamaChatAdapter, runaway.ctx, simple({ runawayChars: 100 }));
    expect(ofType(events, 'error')[0]?.error.message).toMatch(/^thinking-runaway:/);
    expect(textOfEvents(events)).toBe('');
  });

  it('sends a key as a bearer token only where the connection has one', async () => {
    const keyed = createMockOllamaNative();
    await collect(ollamaChatAdapter, { config: config({ auth: 'bearer' }), apiKey: 'proxy-key', fetch: keyed.fetch }, simple());
    expect(keyed.requests[0]?.headers['authorization']).toBe('Bearer proxy-key');
    const open = world();
    await collect(ollamaChatAdapter, open.ctx, simple());
    expect(open.mock.requests[0]?.headers['authorization']).toBeUndefined();
  });
});

describe('Ollama direct: the model list', () => {
  it('comes from /api/tags, /api/ps and /api/show: what is loaded, what each can do, and the window a request will ask for', async () => {
    const w = world(
      {
        models: [
          { name: 'qwen3:8b', maxContext: 40_960, loaded: true, capabilities: ['completion', 'tools', 'thinking'] },
          { name: 'llava:7b', maxContext: 4096, capabilities: ['completion', 'vision'] },
          { name: 'typed:1b', maxContext: 8192 },
          { name: 'old:1b' },
        ],
      },
      { contextOverrides: { 'typed:1b': 65_536 } },
    );
    expect(await ollamaChatAdapter.listModels(w.ctx)).toEqual([
      { id: 'qwen3:8b', loaded: true, contextLength: 32_768, supportsTools: true, supportsVision: false },
      { id: 'llava:7b', loaded: false, contextLength: 4096, supportsTools: false, supportsVision: true },
      { id: 'typed:1b', loaded: false, contextLength: 65_536 },
      { id: 'old:1b', loaded: false, contextLength: 32_768 },
    ]);
    expect(w.mock.requests.map((request) => request.path).sort()).toEqual(['/api/ps', '/api/show', '/api/show', '/api/show', '/api/show', '/api/tags']);
    // What the listing found is what the next request asks for: the small model is not asked for more than it has.
    await collect(ollamaChatAdapter, w.ctx, simple({ model: 'llava:7b' }));
    expect((w.mock.chats()[0]?.['options'] as Record<string, unknown>)['num_ctx']).toBe(4096);
  });

  it('a server that does not answer is a failure, and one that is not Ollama is not understood', async () => {
    await expect(ollamaChatAdapter.listModels({ config: config(), apiKey: null, fetch: (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch })).rejects.toMatchObject({ kind: 'network' });
    const notOllama = (() => Promise.resolve(new Response('{"data":[]}', { status: 200 }))) as typeof fetch;
    await expect(ollamaChatAdapter.listModels({ config: config(), apiKey: null, fetch: notOllama })).rejects.toMatchObject({ kind: 'unknown' });
  });

  it('the same answers come over a real port', async () => {
    const mock = createMockOllamaNative({ version: '0.12.0', replies: [{ text: 'Over the wire.' }] });
    const server = await mock.listen();
    try {
      const events = await collect(ollamaChatAdapter, { config: config({ baseUrl: `${server.rootUrl}/v1` }), apiKey: null }, simple({ thinking: 'off' }));
      expect(textOfEvents(events)).toBe('Over the wire.');
      expect(mock.requests.map((request) => request.path)).toEqual(['/api/version', '/api/chat']);
    } finally {
      await server.close();
    }
  });
});
