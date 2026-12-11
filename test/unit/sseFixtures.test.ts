/**
 * The real adapter run over recorded server bytes. Each recording is served
 * by the mock server exactly as it was captured, chunk boundaries and all,
 * and read through the same `stream()` a model call uses. See
 * test/fixtures/sse/SOURCE.md for where the recordings come from.
 */
import { readdirSync, readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { anthropicMessagesAdapter } from '../../src/providers/adapters/anthropicMessages';
import { openaiChatAdapter } from '../../src/providers/adapters/openaiChat';
import type { AdapterContext, ChatRequest, WireAdapter } from '../../src/providers/types';
import type { ModelStreamEvent } from '../../src/shared/events';
import { startMockLlmServer } from '../fixtures/mockLlmServer';
import type { MockLlmServer } from '../fixtures/mockLlmServer';

const FIXTURES = join(__dirname, '..', 'fixtures', 'sse');

let server: MockLlmServer;
beforeAll(async () => {
  server = await startMockLlmServer();
});
afterAll(async () => {
  await server.close();
});

function ctx(adapter: 'openai-chat' | 'anthropic-messages' = 'openai-chat'): AdapterContext {
  return {
    config: {
      id: 'recorded',
      label: 'Recorded',
      adapter,
      baseUrl: adapter === 'openai-chat' ? `${server.url}/v1` : server.url,
      auth: 'none',
      local: true,
      compat: {},
      enabled: true,
      extraKeyIds: [],
    },
    apiKey: null,
  };
}

const request: ChatRequest = { model: 'recorded-model', messages: [{ role: 'user', content: 'hi' }], maxOutputTokens: 256 };

/** Serves `bytes` as an event stream, cut into pieces of `pieceSize` bytes (the whole body when 0). */
function serveBytes(bytes: Buffer, pieceSize = 0, contentType = 'text/event-stream'): void {
  server.setScenario((_req, res: ServerResponse) => {
    res.writeHead(200, { 'content-type': contentType });
    if (pieceSize <= 0) {
      res.end(bytes);
      return;
    }
    for (let at = 0; at < bytes.length; at += pieceSize) res.write(bytes.subarray(at, at + pieceSize));
    res.end();
  });
}

async function collect(adapter: WireAdapter = openaiChatAdapter, context: AdapterContext = ctx()): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of adapter.stream(context, request, new AbortController().signal)) events.push(event);
  return events;
}

interface Assembled {
  text: string;
  reasoning: string;
  calls: Extract<ModelStreamEvent, { type: 'tool-call-end' }>[];
  finish: string;
  error?: Extract<ModelStreamEvent, { type: 'error' }>['error'];
  usage?: Extract<ModelStreamEvent, { type: 'usage' }>;
  events: ModelStreamEvent[];
}

async function play(name: string, pieceSize = 0): Promise<Assembled> {
  serveBytes(readFileSync(join(FIXTURES, `${name}.sse`)), pieceSize);
  const events = await collect();
  const finishes = events.filter((e) => e.type === 'finish');
  expect(finishes, `${name}: exactly one finish`).toHaveLength(1);
  expect(events[events.length - 1]?.type).toBe('finish');
  const out: Assembled = {
    text: events.map((e) => (e.type === 'text-delta' ? e.text : '')).join(''),
    reasoning: events.map((e) => (e.type === 'reasoning-delta' ? e.text : '')).join(''),
    calls: events.filter((e) => e.type === 'tool-call-end'),
    finish: finishes[0]?.type === 'finish' ? finishes[0].reason : '',
    events,
  };
  const error = events.find((e) => e.type === 'error');
  if (error?.type === 'error') out.error = error.error;
  const usage = events.find((e) => e.type === 'usage');
  if (usage?.type === 'usage') out.usage = usage;
  return out;
}

describe('the fifteen recordings exist and hold nothing that identifies a machine', () => {
  const files = readdirSync(FIXTURES).filter((f) => f.endsWith('.sse'));

  it('has all fifteen', () => {
    expect(files.sort()).toEqual([
      'empty_tool_args.sse',
      'error_event.sse',
      'late_tool_name.sse',
      'malformed_tool_args.sse',
      'mid_stream_disconnect.sse',
      'parallel_tool_calls.sse',
      'reasoning_text_and_tool.sse',
      'reasoning_then_text.sse',
      'single_tool_call.sse',
      'text_only.sse',
      'truncated_by_max_tokens.sse',
      'truncated_tool_args.sse',
      'two_calls_one_chunk.sse',
      'unparseable_line.sse',
      'usage_final_chunk.sse',
    ]);
  });

  it.each(files)('%s carries neutral model and id values and no address', (file) => {
    const text = readFileSync(join(FIXTURES, file), 'utf8');
    for (const match of text.matchAll(/"model":\s?"([^"]*)"/g)) expect(match[1]).toBe('recorded-model');
    expect(text).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
    expect(text).not.toMatch(/https?:\/\//);
    expect(text).not.toMatch(/\/home\/|\/Users\/|\/app\//);
    expect(text).not.toMatch(/"system_fingerprint":\s?"(?!recorded")/);
  });
});

describe('recorded real traffic', () => {
  it('text only', async () => {
    const result = await play('text_only');
    expect(result.text.toLowerCase()).toContain('hello world');
    expect(result.calls).toEqual([]);
    expect(result.finish).toBe('stop');
    expect(result.error).toBeUndefined();
  });

  it('a single tool call keeps the id the server gave it', async () => {
    const result = await play('single_tool_call');
    expect(result.finish).toBe('tool-calls');
    expect(result.calls).toHaveLength(1);
    const call = result.calls[0];
    expect(call?.name).toBe('read_file');
    expect(call?.args).toEqual({ path: '/etc/hostname' });
    expect(call?.argsError).toBeUndefined();
    expect(call?.truncated).toBeUndefined();
    expect(call?.id.startsWith('chatcmpl-tool-')).toBe(true);
  });

  it('both parallel tool calls survive, keyed by index (P-009)', async () => {
    const result = await play('parallel_tool_calls');
    expect(result.calls.map((c) => c.name)).toEqual(['read_file', 'list_dir']);
    expect(result.calls.map((c) => c.index)).toEqual([0, 1]);
    expect(result.calls[0]?.args).toEqual({ path: '/etc/hostname' });
    expect(result.calls[1]?.args).toEqual({ path: '/tmp' });
    expect(new Set(result.calls.map((c) => c.id)).size).toBe(2);
    expect(result.calls.every((c) => c.argsError === undefined)).toBe(true);
  });

  it('argument fragments are joined in order as text and parsed once (P-010)', async () => {
    const result = await play('parallel_tool_calls');
    const fragments = result.events.flatMap((e) => (e.type === 'tool-call-delta' && e.index === 0 ? [e.argsText] : []));
    expect(fragments.length).toBeGreaterThan(1);
    expect(fragments.join('')).toBe('{"path": "/etc/hostname"}');
  });

  it('announces each call once, when its name is first known', async () => {
    const result = await play('parallel_tool_calls');
    const started = result.events.filter((e) => e.type === 'tool-call-start');
    expect(started.map((s) => s.name)).toEqual(['read_file', 'list_dir']);
    expect(started.map((s) => s.index)).toEqual([0, 1]);
  });

  it('reasoning sent in the "reasoning" field is captured and kept out of the text (P-006)', async () => {
    const result = await play('reasoning_then_text');
    expect(result.reasoning.trim()).not.toBe('');
    expect(result.text + result.reasoning).toContain('391');
    expect(result.text).not.toContain(result.reasoning);
    expect(result.events.filter((e) => e.type === 'reasoning-end')).toHaveLength(1);
  });

  it('a reply cut off while still reasoning finishes with "length"', async () => {
    const result = await play('truncated_by_max_tokens');
    expect(result.finish).toBe('length');
    expect(result.text).toBe('');
    expect(result.reasoning).not.toBe('');
  });
});

describe('adversarial recordings', () => {
  it('truncated arguments are an error marked truncated, never an empty object (P-011)', async () => {
    const result = await play('truncated_tool_args');
    expect(result.finish).toBe('length');
    expect(result.calls).toHaveLength(1);
    const call = result.calls[0];
    expect(call?.args).toBeUndefined();
    expect(call?.argsError).toBeDefined();
    expect(call?.truncated).toBe(true);
    const raw = result.events.map((e) => (e.type === 'tool-call-delta' ? e.argsText : '')).join('');
    expect(raw).toBe('{"path": "/very/long/');
  });

  it('malformed arguments are an error that is not marked truncated: the call completed (P-010)', async () => {
    const result = await play('malformed_tool_args');
    const call = result.calls[0];
    expect(call?.args).toBeUndefined();
    expect(call?.argsError).toBeDefined();
    expect(call?.truncated).toBeUndefined();
    expect(result.finish).toBe('tool-calls');
  });

  it('two calls in one chunk both survive', async () => {
    const result = await play('two_calls_one_chunk');
    expect(result.calls.map((c) => c.name)).toEqual(['read_file', 'list_dir']);
    expect(result.calls[1]?.args).toEqual({ path: '/tmp' });
  });

  it('empty arguments are a valid call with no arguments', async () => {
    const result = await play('empty_tool_args');
    const call = result.calls[0];
    expect(call?.name).toBe('list_todos');
    expect(call?.args).toEqual({});
    expect(call?.argsError).toBeUndefined();
  });

  it('reasoning, text and a tool call in one turn arrive in that order', async () => {
    const result = await play('reasoning_text_and_tool');
    expect(result.reasoning).toBe('The user wants the hostname.');
    expect(result.text).toBe('Let me check that file.');
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]?.args).toEqual({ path: '/etc/hostname' });
    const kinds = result.events.map((e) => e.type);
    expect(kinds.indexOf('reasoning-delta')).toBeLessThan(kinds.indexOf('text-delta'));
    expect(kinds.indexOf('text-delta')).toBeLessThan(kinds.indexOf('tool-call-start'));
  });

  it('an unparseable line is skipped, not fatal (P-014)', async () => {
    const result = await play('unparseable_line');
    expect(result.text).toBe('before after');
    expect(result.finish).toBe('stop');
    expect(result.error).toBeUndefined();
  });

  it('a name that arrives after the first arguments still assembles', async () => {
    const result = await play('late_tool_name');
    const call = result.calls[0];
    expect(call?.name).toBe('read_file');
    expect(call?.args).toEqual({ path: '/etc/hostname' });
    expect(call?.argsError).toBeUndefined();
  });

  it('usage arrives in a final chunk with no choices', async () => {
    const result = await play('usage_final_chunk');
    expect(result.usage).toMatchObject({ input: 377 });
    expect((result.usage?.input ?? 0) + (result.usage?.output ?? 0)).toBe(463);
    expect(result.text).toBe('hi');
  });

  it('an error event inside the stream becomes a classified error (P-014)', async () => {
    const result = await play('error_event');
    expect(result.error?.message).toContain('engine died');
    expect(result.finish).toBe('error');
  });

  it('a stream that stops with no finish reason is a network error, not a normal end (P-012)', async () => {
    const result = await play('mid_stream_disconnect');
    expect(result.error?.kind).toBe('network');
    expect(result.finish).toBe('error');
    // Nothing of the half-written call is offered as a call to run.
    expect(result.calls).toEqual([]);
  });
});

describe('every recording, however the bytes are cut', () => {
  const names = readdirSync(FIXTURES)
    .filter((f) => f.endsWith('.sse'))
    .map((f) => f.replace(/\.sse$/, ''));

  it.each(names)('%s gives the same events in one piece, in 1-byte pieces and in 7-byte pieces', async (name) => {
    const strip = (r: Assembled): unknown => ({ text: r.text, reasoning: r.reasoning, calls: r.calls, finish: r.finish, error: r.error, usage: r.usage });
    const whole = strip(await play(name));
    expect(strip(await play(name, 7))).toEqual(whole);
    expect(strip(await play(name, 1))).toEqual(whole);
  });
});

describe('random bytes always end in exactly one finish (P-014)', () => {
  function randomBytes(seed: number, length: number): Buffer {
    let state = seed;
    const next = (): number => (state = (state * 1664525 + 1013904223) >>> 0);
    const out = Buffer.alloc(length);
    for (let i = 0; i < length; i++) out[i] = next() & 0xff;
    return out;
  }

  /** Bytes that look enough like a stream to reach every branch: real frames with random damage. */
  function damaged(seed: number): Buffer {
    const sources = ['parallel_tool_calls', 'reasoning_text_and_tool', 'usage_final_chunk', 'error_event', 'truncated_tool_args'];
    const base = Buffer.from(readFileSync(join(FIXTURES, `${sources[seed % sources.length] ?? 'text_only'}.sse`)));
    let state = seed * 7919 + 1;
    const next = (): number => (state = (state * 1664525 + 1013904223) >>> 0);
    for (let i = 0; i < 12; i++) base[next() % base.length] = next() & 0xff;
    return base.subarray(0, 1 + (next() % base.length));
  }

  const cases: [string, Buffer][] = [];
  for (let seed = 1; seed <= 20; seed++) cases.push([`noise ${String(seed)}`, randomBytes(seed, 64 + seed * 37)]);
  for (let seed = 1; seed <= 30; seed++) cases.push([`damaged recording ${String(seed)}`, damaged(seed)]);
  cases.push(['nothing at all', Buffer.alloc(0)]);
  cases.push(['only newlines', Buffer.from('\n\n\r\n\n')]);
  cases.push(['data lines that are not objects', Buffer.from('data: 1\n\ndata: "x"\n\ndata: null\n\ndata: [1,2]\n\n')]);
  cases.push(['odd shapes in the right places', Buffer.from('data: {"choices":[{"delta":{"tool_calls":[1,null,{"index":"x","function":7}],"content":5},"finish_reason":9}],"usage":"no"}\n\n')]);

  it.each(cases)('openai-style adapter: %s', async (_name, bytes) => {
    for (const contentType of ['text/event-stream', 'application/json']) {
      serveBytes(bytes, 0, contentType);
      const events = await collect(openaiChatAdapter);
      expect(events.filter((e) => e.type === 'finish')).toHaveLength(1);
      expect(events[events.length - 1]?.type).toBe('finish');
      // An error is always followed by the error finish, and nothing comes after a finish.
      if (events.some((e) => e.type === 'error')) expect(events[events.length - 1]).toEqual({ type: 'finish', reason: 'error' });
    }
  });

  it.each(cases)('messages adapter: %s', async (_name, bytes) => {
    serveBytes(bytes);
    const events = await collect(anthropicMessagesAdapter, ctx('anthropic-messages'));
    expect(events.filter((e) => e.type === 'finish')).toHaveLength(1);
    expect(events[events.length - 1]?.type).toBe('finish');
  });
});
