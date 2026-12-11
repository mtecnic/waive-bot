import { describe, expect, it } from 'vitest';
import { contextNotice, parseTypedWindow, withTypedWindow } from '../../../src/renderer/src/features/chat/contextNotice';
import {
  durationWords,
  insightsCopy,
  LOCAL_PROFILE_CHOICES,
  readinessText,
  repairVerdict,
  roleLine,
  spanLine,
  spanTree,
  tooSmallForRole,
  TOO_SMALL_NOTE,
  traceHead,
} from '../../../src/renderer/src/features/settings/settingsUi';
import type { RoleReadiness } from '../../../src/shared/insights';
import type { DetectedRuntime } from '../../../src/shared/models';
import { Settings } from '../../../src/shared/settings';
import type { TraceSpan } from '../../../src/shared/traces';

function settings(over: { main?: string | null; overrides?: Record<string, number>; localProfile?: string } = {}): Settings {
  return Settings.parse({
    providers: [
      { id: 'ollama', label: 'Ollama', adapter: 'openai-chat', baseUrl: 'http://localhost:11434/v1/', auth: 'none', local: true, ...(over.overrides !== undefined ? { contextOverrides: over.overrides } : {}) },
      { id: 'openai', label: 'OpenAI', adapter: 'openai-chat', baseUrl: 'https://api.openai.com/v1', auth: 'bearer', local: false },
    ],
    roles: over.main === null ? {} : { main: over.main ?? 'ollama/qwen3:8b' },
    ...(over.localProfile !== undefined ? { agent: { localProfile: over.localProfile } } : {}),
  });
}

function runtime(over: Partial<DetectedRuntime> = {}): DetectedRuntime {
  return { kind: 'ollama', rootUrl: 'http://127.0.0.1:11434', openaiBaseUrl: 'http://127.0.0.1:11434/v1', host: '127.0.0.1', location: 'this-pc', models: [], contextSource: 'unknown', warnings: [], ...over };
}

const none = new Set<string>();

describe('P-340 the small-window warning in the chat', () => {
  it('below 16,384 it names the problem and the fix for the program that runs the model', () => {
    const notice = contextNotice({ settings: settings(), runtimes: [runtime({ loadedContext: 8192 })], models: {}, keptGuess: none });
    expect(notice).toMatchObject({ kind: 'small' });
    if (notice?.kind !== 'small') throw new Error('expected the small-window notice');
    expect(notice.problem).toContain('8,192');
    expect(notice.problem).toContain('16,384');
    expect(notice.fix).toContain('OLLAMA_CONTEXT_LENGTH=16384');
    const lm = contextNotice({ settings: settings(), runtimes: [runtime({ kind: 'lmstudio', loadedContext: 4096 })], models: {}, keptGuess: none });
    expect(lm).toMatchObject({ kind: 'small', fix: expect.stringContaining('LM Studio') as string });
  });

  it('between 16,384 and the standard minimum it passes on the gentler warning; at or above the minimum it is silent', () => {
    const short = contextNotice({ settings: settings(), runtimes: [runtime({ loadedContext: 32_768, warnings: ['Ollama has a short memory loaded.'] })], models: {}, keptGuess: none });
    expect(short).toEqual({ kind: 'short', text: 'Ollama has a short memory loaded.' });
    expect(contextNotice({ settings: settings(), runtimes: [runtime({ loadedContext: 64_000 })], models: {}, keptGuess: none })).toBeNull();
  });

  it('says nothing for a hosted model, without an everyday model, or for the app\'s own runner', () => {
    expect(contextNotice({ settings: settings({ main: 'openai/gpt' }), runtimes: [runtime({ loadedContext: 4096 })], models: {}, keptGuess: none })).toBeNull();
    expect(contextNotice({ settings: settings({ main: null }), runtimes: [runtime({ loadedContext: 4096 })], models: {}, keptGuess: none })).toBeNull();
  });
});

describe('X-19 a local model whose size nobody knows', () => {
  it('asks, and says plainly that it is working with a guess', () => {
    const notice = contextNotice({ settings: settings(), runtimes: [runtime({ warnings: ['No model is loaded in Ollama.'] })], models: {}, keptGuess: none });
    expect(notice).toMatchObject({ kind: 'unknown', providerId: 'ollama', modelId: 'qwen3:8b', why: 'No model is loaded in Ollama.' });
    if (notice?.kind !== 'unknown') throw new Error('expected the unknown-window notice');
    expect(notice.text).toContain('guess of 64,000 tokens');
    expect(notice.text).toContain('a guess, not a measurement');
  });

  it('also when the server was not recognised but its model list came back without a size', () => {
    const listed = { ollama: { models: [{ id: 'qwen3:8b' }] } };
    expect(contextNotice({ settings: settings(), runtimes: [], models: listed, keptGuess: none })).toMatchObject({ kind: 'unknown' });
    // A size in the model list is a size.
    expect(contextNotice({ settings: settings(), runtimes: [], models: { ollama: { models: [{ id: 'qwen3:8b', contextLength: 131_072 }] } }, keptGuess: none })).toBeNull();
    expect(contextNotice({ settings: settings(), runtimes: [], models: { ollama: { models: [{ id: 'qwen3:8b', contextLength: 4096 }] } }, keptGuess: none })).toMatchObject({ kind: 'small' });
  });

  it('is silent before anything was looked at, and after the owner chose to carry on with the guess', () => {
    expect(contextNotice({ settings: settings(), runtimes: [], models: {}, keptGuess: none })).toBeNull();
    expect(contextNotice({ settings: settings(), runtimes: [runtime()], models: {}, keptGuess: new Set(['ollama/qwen3:8b']) })).toBeNull();
    // The choice is per model: another model is asked about again.
    expect(contextNotice({ settings: settings({ main: 'ollama/other' }), runtimes: [runtime()], models: {}, keptGuess: new Set(['ollama/qwen3:8b']) })).toMatchObject({ kind: 'unknown', modelId: 'other' });
  });

  it('a size the owner typed is stored on the provider for that model and outranks what the server says', () => {
    const typed = withTypedWindow(settings(), 'ollama', 'qwen3:8b', 32_768);
    expect(typed.providers[0]?.contextOverrides).toEqual({ 'qwen3:8b': 32_768 });
    expect(typed.providers[1]?.contextOverrides).toBeUndefined();
    expect(Settings.safeParse(typed).success).toBe(true);
    // Typed and large enough for the careful way of working: nothing more to say, whatever the server claims.
    expect(contextNotice({ settings: typed, runtimes: [runtime({ loadedContext: 4096 })], models: {}, keptGuess: none })).toBeNull();
    // Typed and too small: the owner is told, with the fix.
    const small = withTypedWindow(settings(), 'ollama', 'qwen3:8b', 8192);
    expect(contextNotice({ settings: small, runtimes: [runtime({ loadedContext: 131_072 })], models: {}, keptGuess: none })).toMatchObject({ kind: 'small' });
  });

  it('reads what an owner might type and refuses what is not a size', () => {
    expect(parseTypedWindow('16384')).toBe(16_384);
    expect(parseTypedWindow(' 16,384 ')).toBe(16_384);
    expect(parseTypedWindow('32k')).toBe(32_768);
    expect(parseTypedWindow('8K')).toBe(8192);
    for (const bad of ['', 'big', '-5', '12', '1023', '2000001', '1e9', '16384 tokens', '0x4000']) expect(parseTypedWindow(bad), bad).toBeNull();
  });
});

describe('P-340 a model that is too small is not offered for a role', () => {
  const local = { local: true } as const;
  it('leaves out a local model known to be below 16,384, and only that', () => {
    expect(tooSmallForRole(local, { id: 'a', contextLength: 8192 })).toBe(true);
    expect(tooSmallForRole(local, { id: 'a', contextLength: 16_384 })).toBe(false);
    expect(tooSmallForRole(local, { id: 'a' })).toBe(false);
    expect(tooSmallForRole({ local: false }, { id: 'a', contextLength: 4096 })).toBe(false);
    // The owner's own figure outranks the listing, both ways.
    expect(tooSmallForRole({ local: true, contextOverrides: { a: 32_768 } }, { id: 'a', contextLength: 4096 })).toBe(false);
    expect(tooSmallForRole({ local: true, contextOverrides: { a: 4096 } }, { id: 'a', contextLength: 131_072 })).toBe(true);
    expect(TOO_SMALL_NOTE(1)).toMatch(/^1 model is not listed/);
    expect(TOO_SMALL_NOTE(3)).toMatch(/^3 models are not listed/);
  });
});

describe('P-044 the readiness line is there without pressing anything', () => {
  const s = settings({ main: 'ollama/qwen3:8b' });
  const live = (state: RoleReadiness['state'], model = 'ollama/qwen3:8b'): RoleReadiness[] => [
    { role: 'main', model, state, ...(state === 'unreachable' ? { detail: 'Ollama did not answer.' } : {}) },
    { role: 'vision', model, state },
  ];

  it('uses what the app found out by itself when nobody ran a check', () => {
    expect(roleLine('main', s, [], {})).toMatchObject({ state: 'unknown', text: 'qwen3:8b: not checked yet.' });
    expect(roleLine('main', s, [], {}, live('checking'))).toMatchObject({ state: 'unknown', text: 'qwen3:8b: checking…' });
    expect(roleLine('main', s, [], {}, live('ready'))).toMatchObject({ state: 'ready', text: 'qwen3:8b: its server is answering.' });
    expect(roleLine('main', s, [], {}, live('unreachable'))).toMatchObject({ state: 'down', text: 'qwen3:8b: not answering right now. Ollama did not answer.' });
    expect(roleLine('vision', s, [], {}, live('ready'))).toMatchObject({ state: 'ready', resolvedFrom: 'main' });
  });

  it('a server that is down now outranks an older test that passed; an answer about another model is ignored', () => {
    const passed = [{ service: 'role:main', label: 'Everyday model', state: 'pass' as const, detail: '' }];
    expect(roleLine('main', s, passed, {}, live('unreachable'))).toMatchObject({ state: 'down' });
    expect(roleLine('main', s, passed, {}, live('unreachable', 'ollama/other'))).toMatchObject({ state: 'ready', text: 'qwen3:8b: answering.' });
  });

  it('says each row in plain words', () => {
    expect(readinessText({ role: 'main', model: 'ollama/qwen3:8b', state: 'ready' })).toBe('Everyday model: qwen3:8b, its server is answering.');
    expect(readinessText({ role: 'fast', model: 'ollama/qwen3:8b', state: 'unreachable', detail: 'Ollama did not answer.' })).toBe('Quick-job model: qwen3:8b, not answering. Ollama did not answer.');
    expect(readinessText({ role: 'main', state: 'not-set' })).toBe('Everyday model: no model chosen yet.');
    expect(readinessText({ role: 'planner', state: 'not-set' })).toBe('Planning model: uses the everyday model.');
    expect(readinessText({ role: 'main', model: 'ollama/qwen3:8b', state: 'checking' })).toBe('Everyday model: qwen3:8b, checking…');
  });
});

describe('how the models are doing, in words', () => {
  const row = (calls: number, promotions = 0, jsonRepairs = 0, shapeRepairs = 0) => ({ model: 'ollama/qwen3:8b', calls, promotions, jsonRepairs, shapeRepairs, since: '' });
  it('gives a verdict a person can read, and no percentage from a handful of calls', () => {
    expect(repairVerdict(row(0))).toBe('No tool use counted yet.');
    expect(repairVerdict(row(40))).toBe('Needed no help.');
    expect(repairVerdict(row(4, 1, 1))).toBe('Needed help with 2 of 4.');
    expect(repairVerdict(row(200, 10, 20, 10))).toBe('Needed help with about 20 in every 100.');
    expect(repairVerdict(row(1000, 1))).toBe('Needed help very rarely.');
    expect(repairVerdict(row(10, 30))).toBe('Needed help with about 100 in every 100.');
  });

  it('offers the three choices for the careful way of working, the default first', () => {
    expect(LOCAL_PROFILE_CHOICES.map((c) => c.value)).toEqual(['auto', 'on', 'off']);
    expect(Settings.parse({}).agent.localProfile).toBe('auto');
  });

  it('the copy avoids jargon and names no model maker', () => {
    const all = JSON.stringify({ ...insightsCopy, tracesIntro: insightsCopy.tracesIntro(14, false) + insightsCopy.tracesIntro(1, true) });
    expect(all).not.toMatch(/JSON|schema|OTLP|span|inference|LLM|prompt cache|OpenAI|Anthropic|Claude|GPT|Qwen/);
    expect(insightsCopy.tracesIntro(14, false)).toContain('Nothing is sent anywhere.');
    expect(insightsCopy.tracesIntro(1, true)).toContain('for 1 day.');
    expect(insightsCopy.tracesIntro(1, true)).toContain('also sent to the address you chose');
  });
});

describe('a task, step by step', () => {
  const span = (over: Partial<TraceSpan>): TraceSpan => ({ traceId: 'a'.repeat(32), spanId: '1'.repeat(16), name: 'x', kind: 'run', startUnixMs: 0, endUnixMs: 1000, status: 'ok', attributes: {}, ...over });
  const task = span({ spanId: 'task000000000000', kind: 'task', endUnixMs: 9000 });
  const run = span({ spanId: 'run0000000000000', parentSpanId: task.spanId, endUnixMs: 9000, attributes: { 'waivebot.bot.name': 'Assistant', 'waivebot.run.kind': 'chat' } });
  const model = span({ spanId: 'model00000000000', parentSpanId: run.spanId, kind: 'model-call', startUnixMs: 1000, endUnixMs: 5000, attributes: { 'gen_ai.response.model': 'qwen3:8b', 'gen_ai.usage.input_tokens': 1200, 'gen_ai.usage.output_tokens': 90 } });
  const toolSpan = span({ spanId: 'tool000000000000', parentSpanId: run.spanId, kind: 'tool-call', startUnixMs: 5000, endUnixMs: 5030, attributes: { 'gen_ai.tool.name': 'read_file' } });
  const helper = span({ spanId: 'helper0000000000', parentSpanId: run.spanId, startUnixMs: 6000, endUnixMs: 8000, status: 'error', attributes: { 'waivebot.bot.name': 'Researcher', 'waivebot.run.kind': 'subagent' } });
  const helperTool = span({ spanId: 'helpertool000000', parentSpanId: helper.spanId, kind: 'tool-call', startUnixMs: 6500, endUnixMs: 7400, status: 'error', attributes: { 'gen_ai.tool.name': 'web_fetch' } });

  it('orders spans as a tree, each run followed by what happened inside it', () => {
    const tree = spanTree([helperTool, toolSpan, helper, model, run, task]);
    expect(tree.map((entry) => [entry.span.spanId, entry.depth])).toEqual([
      [task.spanId, 0],
      [run.spanId, 1],
      [model.spanId, 2],
      [toolSpan.spanId, 2],
      [helper.spanId, 2],
      [helperTool.spanId, 3],
    ]);
    // A span whose parent is missing is still shown; a loop in a damaged file does not hang the page.
    expect(spanTree([model]).map((entry) => entry.depth)).toEqual([0]);
    const a = span({ spanId: 'a'.repeat(16), parentSpanId: 'b'.repeat(16) });
    const b = span({ spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16) });
    expect(spanTree([a, b]).length).toBeLessThanOrEqual(2);
  });

  it('says each step in plain words; simple mode leaves the token counts out', () => {
    expect(spanLine(model, false)).toBe('Asked qwen3:8b: it answered (4 seconds, 1,200 tokens read, 90 written)');
    expect(spanLine(model, true)).toBe('Asked qwen3:8b: it answered (4 seconds)');
    expect(spanLine(toolSpan, true)).toBe('Read a file (under a second)');
    expect(spanLine(helperTool, true)).toBe('Could not open a web page (under a second)');
    // A tool the page has no words for is not shown by its internal name.
    expect(spanLine({ ...toolSpan, attributes: { ...toolSpan.attributes, 'gen_ai.tool.name': 'mcp-files__delete_all' } }, true)).toBe('Did something (under a second)');
    expect(spanLine(run, true)).toBe('Assistant worked on it: finished (9 seconds)');
    expect(spanLine(helper, true)).toBe('Researcher helped with a part of it: it failed (2 seconds)');
    expect(spanLine(task, true)).toBe('The whole task (9 seconds)');
  });

  it('heads a task with its kind, the bot, how long it took, and tokens and cost only in advanced mode', () => {
    const summary = { traceId: 'a'.repeat(32), taskId: 't', botId: 'assistant', title: 'Chat · Assistant', startedAt: '2026-05-01T08:00:00.000Z', durationMs: 125_000, spans: 6, tokens: { input: 1500, cached: 800, output: 110 }, cost: 0.0021 };
    expect(traceHead(summary, true)).toMatch(/^Chat · Assistant, .+ \(2 minutes\)$/);
    expect(traceHead(summary, false)).toMatch(/\(2 minutes, 1,610 tokens, about \$0\.002\)$/);
    expect(durationWords(400)).toBe('under a second');
    expect(durationWords(1000)).toBe('1 second');
    expect(durationWords(60_000)).toBe('1 minute');
    expect(durationWords(5_400_000)).toBe('1.5 hours');
    expect(durationWords(-1)).toBe('');
  });
});
