import { afterEach, describe, expect, it } from 'vitest';
import { FAST_TOKENS_PER_SECOND, HEALTH_PROBE_TOOL, HEALTH_PROMPT, REPLY_MAX_TOKENS, TOOL_MAX_TOKENS, USABLE_TOKENS_PER_SECOND, checkModelHealth, createHealthChecker, classifySpeed, looksLikeToolCallText, SPEED_HYSTERESIS, toolTemplateFix, HEALTH_COLD_LOAD_MS, HEALTH_TIMEOUT_MS } from '../../src/providers/health';
import { openaiChatAdapter } from '../../src/providers/adapters/openaiChat';
import type { AdapterContext, ChatRequest, WireAdapter } from '../../src/providers/types';
import type { ProviderErrorKind, ModelStreamEvent } from '../../src/shared/events';
import { MIN_AGENT_CONTEXT } from '../../src/shared/settings';
import { providerFromPreset } from '../../src/shared/presets';
import { startMockLlmServer, type MockLlmServer } from '../fixtures/mockLlmServer';

/** One scripted step: let `wait` milliseconds of fake time pass, then deliver the event. */
type Step = [wait: number, event: ModelStreamEvent];

interface Fake {
  adapter: WireAdapter;
  requests: ChatRequest[];
  now: () => number;
}

const localCtx: AdapterContext = { config: providerFromPreset('ollama'), apiKey: null };
const onlineCtx: AdapterContext = { config: providerFromPreset('openai'), apiKey: 'sk-test' };

/** An adapter that replays a script per request against a fake clock, so timings are exact. */
function fake(script: (req: ChatRequest, call: number) => Step[]): Fake {
  let clock = 1000;
  const requests: ChatRequest[] = [];
  const adapter: WireAdapter = {
    async *stream(_ctx, req) {
      requests.push(req);
      for (const [wait, event] of script(req, requests.length)) {
        await Promise.resolve();
        clock += wait;
        yield event;
      }
    },
    listModels: () => Promise.resolve([]),
  };
  return { adapter, requests, now: () => clock };
}

const text = (t: string): ModelStreamEvent => ({ type: 'text-delta', text: t });
const stop: ModelStreamEvent = { type: 'finish', reason: 'stop' };
const failure = (kind: ProviderErrorKind, status?: number): Step[] => [
  [5, { type: 'error', error: { kind, message: `HTTP ${String(status ?? 0)}: raw detail`, ...(status ? { status } : {}) } }],
  [0, { type: 'finish', reason: 'error' }],
];

/** A plain reply of `tokens` tokens: first token after `ttft` ms, the rest `gap` ms apart. */
function reply(tokens: number, ttft: number, gap: number, withUsage = true): Step[] {
  const steps: Step[] = [];
  for (let i = 0; i < tokens; i++) steps.push([i === 0 ? ttft : gap, text(i === 0 ? 'read' : 'y...')]);
  if (withUsage) steps.push([0, { type: 'usage', input: 12, output: tokens }]);
  steps.push([0, stop]);
  return steps;
}

const goodToolCall: Step[] = [
  [50, { type: 'tool-call-start', index: 0, id: 'c1', name: 'echo' }],
  [10, { type: 'tool-call-delta', index: 0, argsText: '{"text":"ready"}' }],
  [0, { type: 'tool-call-end', index: 0, id: 'c1', name: 'echo', args: { text: 'ready' } }],
  [0, { type: 'finish', reason: 'tool-calls' }],
];

const isToolProbe = (req: ChatRequest): boolean => (req.tools?.length ?? 0) > 0;

async function check(f: Fake, extra: Partial<Parameters<typeof checkModelHealth>[0]> = {}) {
  return checkModelHealth({ adapter: f.adapter, ctx: localCtx, modelId: 'qwen3:14b', now: f.now, ...extra });
}

describe('classifySpeed', () => {
  it('uses the named thresholds', () => {
    expect(FAST_TOKENS_PER_SECOND).toBe(20);
    expect(USABLE_TOKENS_PER_SECOND).toBe(5);
    expect(classifySpeed(20)).toBe('fast');
    expect(classifySpeed(19.9)).toBe('usable');
    expect(classifySpeed(5)).toBe('usable');
    expect(classifySpeed(4.9)).toBe('slow');
  });
});

describe('checkModelHealth', () => {
  it('reports a healthy model: reachable, timed, fast, tools yes, no problems', async () => {
    // 9 tokens; 8 of them arrive over 8 x 20 ms after the first, which is 50 tokens a second.
    const f = fake((req) => (isToolProbe(req) ? goodToolCall : reply(9, 300, 20)));
    const report = await check(f, { knownContext: 131072 });
    expect(report).toEqual({
      ok: true,
      reachable: true,
      ttftMs: 300,
      tokensPerSecond: 50,
      speed: 'fast',
      contextLength: 131072,
      contextOk: true,
      toolCalls: 'yes',
      problems: [],
    });

    expect(f.requests).toHaveLength(2);
    const [first, second] = f.requests;
    expect(first?.model).toBe('qwen3:14b');
    expect(first?.messages).toEqual([{ role: 'user', content: HEALTH_PROMPT }]);
    // No sampling settings: hosted reasoning models refuse anything but their defaults.
    expect(first?.temperature).toBeUndefined();
    expect(first?.maxOutputTokens).toBe(REPLY_MAX_TOKENS);
    expect(REPLY_MAX_TOKENS).toBeGreaterThanOrEqual(256);
    expect(first?.tools).toBeUndefined();
    expect(second?.tools).toEqual([HEALTH_PROBE_TOOL]);
    expect(second?.temperature).toBeUndefined();
    expect(second?.maxOutputTokens).toBe(TOOL_MAX_TOKENS);
    expect(TOOL_MAX_TOKENS).toBeGreaterThanOrEqual(512);
  });

  it('calls a model slow or usable from the measured rate', async () => {
    // 4 tokens after the first, 500 ms apart: 2 tokens a second.
    const slow = await check(fake((req) => (isToolProbe(req) ? goodToolCall : reply(5, 4000, 500))));
    expect(slow).toMatchObject({ ok: true, ttftMs: 4000, tokensPerSecond: 2, speed: 'slow' });
    // 100 ms apart: 10 tokens a second.
    const usable = await check(fake((req) => (isToolProbe(req) ? goodToolCall : reply(5, 800, 100))));
    expect(usable).toMatchObject({ ok: true, tokensPerSecond: 10, speed: 'usable' });
  });

  it('estimates tokens from the text when the server reports no usage', async () => {
    // 5 chunks of 4 characters, counted by the shared estimator (which counts digits and punctuation
    // more densely than letters, X-36); four fifths of them written over 4 x 100 ms.
    const report = await check(fake((req) => (isToolProbe(req) ? goodToolCall : reply(5, 200, 100, false))));
    expect(report).toMatchObject({ tokensPerSecond: 18, speed: 'usable' });
  });

  it('asks for a reply long enough to time', () => {
    expect(HEALTH_PROMPT).toMatch(/1 to 20/);
  });

  it('does not let loading time decide the speed word', async () => {
    // 12 seconds to the first token (a cold model), then 30 tokens 10 ms apart: 100 tokens a second.
    const cold = await check(fake((req) => (isToolProbe(req) ? goodToolCall : reply(30, 12_000, 10))));
    expect(cold).toMatchObject({ ok: true, ttftMs: 12_000, tokensPerSecond: 100, speed: 'fast' });
    // Quick to start, then 3 tokens a second.
    const crawl = await check(fake((req) => (isToolProbe(req) ? goodToolCall : reply(8, 300, 333))));
    expect(crawl).toMatchObject({ ok: true, ttftMs: 300, speed: 'slow' });
  });

  it('claims no rate for a reply that arrived in one burst, only what the total time proves', async () => {
    // 30 tokens at once after half a second: at least 60 a second, however they were produced.
    const quick = await check(fake((req) => (isToolProbe(req) ? goodToolCall : reply(30, 500, 0))));
    expect(quick.ok).toBe(true);
    expect(quick.tokensPerSecond).toBeUndefined();
    expect(quick.speed).toBe('fast');
    // The same burst after 15 seconds could be a slow writer or a slow loader: no word at all.
    const unclear = await check(fake((req) => (isToolProbe(req) ? goodToolCall : reply(30, 15_000, 0))));
    expect(unclear.ok).toBe(true);
    expect(unclear.ttftMs).toBe(15_000);
    expect(unclear.tokensPerSecond).toBeUndefined();
    expect(unclear.speed).toBeUndefined();
    // Two chunks with a tiny gap are one network packet, not a writing speed.
    const pair = await check(fake((req) => (isToolProbe(req) ? goodToolCall : reply(2, 100, 1))));
    expect(pair.tokensPerSecond).toBeUndefined();
  });

  it('ignores a token count that includes work that was never streamed', async () => {
    // 10 chunks over 9 x 100 ms, but the server counts 900 output tokens of hidden reasoning.
    const steps = reply(10, 2000, 100, false);
    steps.splice(steps.length - 1, 0, [0, { type: 'usage', input: 12, output: 900 }]);
    const report = await check(fake((req) => (isToolProbe(req) ? goodToolCall : steps)));
    // The 40 characters streamed are counted by the estimator; the reported 900 is ignored.
    expect(report).toMatchObject({ ok: true, tokensPerSecond: 18, speed: 'usable' });
  });

  it('counts a thinking model as having replied', async () => {
    const f = fake((req) =>
      isToolProbe(req)
        ? goodToolCall
        : [
            [100, { type: 'reasoning-delta', text: 'The user wants one word.' }],
            [100, { type: 'reasoning-end' }],
            [100, text('ready')],
            [0, stop],
          ],
    );
    const report = await check(f);
    expect(report).toMatchObject({ ok: true, reachable: true, ttftMs: 100 });
  });

  it('explains a rejected key and does not run the tool check', async () => {
    const f = fake(() => failure('auth', 401));
    const report = await checkModelHealth({ adapter: f.adapter, ctx: onlineCtx, modelId: 'gpt-x', now: f.now });
    expect(report.ok).toBe(false);
    // The server answered, so it is there; it just said no.
    expect(report.reachable).toBe(true);
    expect(report.toolCalls).toBe('unknown');
    expect(report.speed).toBeUndefined();
    expect(f.requests).toHaveLength(1);
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]?.code).toBe('auth');
    expect(report.problems[0]?.message).toContain('did not accept the key');
    expect(report.problems[0]?.fix).toMatch(/key/i);
    // Raw provider text and status codes stay out of what the user reads.
    expect(JSON.stringify(report.problems)).not.toMatch(/HTTP|401|raw detail/);
  });

  it('tells a keyless local server that wants a key apart from a wrong key', async () => {
    const report = await check(fake(() => failure('auth', 401)));
    expect(report.problems[0]?.message).toContain('asked for a key');
    expect(report.problems[0]?.fix).toMatch(/add the key/i);
  });

  it('explains an unreachable server', async () => {
    const local = await check(fake(() => failure('network')));
    expect(local).toMatchObject({ ok: false, reachable: false, toolCalls: 'unknown' });
    expect(local.problems[0]?.code).toBe('unreachable');
    expect(local.problems[0]?.fix).toMatch(/model server is running/);

    const f = fake(() => failure('network'));
    const online = await checkModelHealth({ adapter: f.adapter, ctx: onlineCtx, modelId: 'gpt-x', now: f.now });
    expect(online.reachable).toBe(false);
    expect(online.problems[0]?.fix).toMatch(/internet connection/);
  });

  it('explains a missing model', async () => {
    const report = await check(fake(() => failure('model_not_found', 404)));
    expect(report).toMatchObject({ ok: false, reachable: true });
    expect(report.problems[0]?.code).toBe('model-not-found');
    expect(report.problems[0]?.message).toContain('qwen3:14b');
    expect(report.problems[0]?.fix).toBeTruthy();
  });

  it('gives every kind of failure a plain message and a next step', async () => {
    const kinds: ProviderErrorKind[] = [
      'auth', 'rate_limit', 'overloaded', 'server_error', 'timeout', 'billing', 'model_not_found',
      'context_overflow', 'bad_request', 'refusal', 'network', 'unknown',
    ];
    for (const kind of kinds) {
      const report = await check(fake(() => failure(kind, 500)));
      expect(report.ok, kind).toBe(false);
      expect(report.problems, kind).toHaveLength(1);
      expect(report.problems[0]?.message.length, kind).toBeGreaterThan(10);
      expect(report.problems[0]?.fix, kind).toBeTruthy();
      expect(JSON.stringify(report.problems), kind).not.toMatch(/HTTP|500|raw detail|undefined/);
    }
  });

  it('reports an empty reply', async () => {
    const report = await check(fake(() => [[10, stop]]));
    expect(report).toMatchObject({ ok: false, reachable: true });
    expect(report.problems[0]?.code).toBe('empty-reply');
  });

  it('passes a model that was cut off while thinking, instead of calling its reply empty', async () => {
    // Hidden reasoning used the whole cap: nothing streamed, finish reason "length".
    const f = fake((req) => (isToolProbe(req) ? goodToolCall : [[900, { type: 'finish', reason: 'length' }]]));
    const report = await check(f);
    expect(report).toMatchObject({ ok: true, reachable: true, toolCalls: 'yes' });
    expect(report.speed).toBeUndefined();
    expect(report.problems.map((p) => p.code)).toEqual(['reply-cut-short']);
    expect(report.problems[0]?.fix).toBeTruthy();
  });

  it('does not say "no tools" about a model that ran out of room while thinking', async () => {
    const thinking: Step[] = [
      [50, { type: 'reasoning-delta', text: 'The user wants me to call the echo tool. Let me think about' }],
      [400, { type: 'finish', reason: 'length' }],
    ];
    const cut = await check(fake((req) => (isToolProbe(req) ? thinking : reply(6, 100, 20))));
    expect(cut.ok).toBe(true);
    expect(cut.toolCalls).toBe('unknown');
    expect(cut.problems.map((p) => p.code)).toEqual(['tool-check-incomplete']);

    // Thought, then stopped without a word or a call: still no evidence either way.
    const silent: Step[] = [
      [50, { type: 'reasoning-delta', text: 'Hmm.' }],
      [0, { type: 'reasoning-end' }],
      [10, stop],
    ];
    const quiet = await check(fake((req) => (isToolProbe(req) ? silent : reply(6, 100, 20))));
    expect(quiet.toolCalls).toBe('unknown');

    // Text cut off by the cap is not a refusal to use tools either.
    const wordy: Step[] = [[50, text('Sure, I will')], [0, { type: 'finish', reason: 'length' }]];
    const long = await check(fake((req) => (isToolProbe(req) ? wordy : reply(6, 100, 20))));
    expect(long.toolCalls).toBe('unknown');
  });

  it('says no to tools when the model answers in words', async () => {
    const f = fake((req) => (isToolProbe(req) ? [[40, text('I would call echo with ready.')], [0, stop]] : reply(6, 100, 20)));
    const report = await check(f);
    // Still fine for chatting: a warning, not a failure.
    expect(report.ok).toBe(true);
    expect(report.toolCalls).toBe('no');
    expect(report.problems).toEqual([
      {
        code: 'no-tool-calls',
        message: 'This model can chat but cannot use tools.',
        fix: 'Choose a model trained for tool use.',
      },
    ]);
  });

  it('says no to tools when the arguments are malformed', async () => {
    const cases: ModelStreamEvent[] = [
      { type: 'tool-call-end', index: 0, id: 'c1', name: 'echo', argsError: 'Unexpected end of JSON input' },
      { type: 'tool-call-end', index: 0, id: 'c1', name: 'echo', args: 'ready' },
      { type: 'tool-call-end', index: 0, id: 'c1', name: 'echo', args: {} },
      { type: 'tool-call-end', index: 0, id: 'c1', name: 'shout', args: { text: 'ready' } },
    ];
    for (const end of cases) {
      const f = fake((req) =>
        isToolProbe(req)
          ? [[20, { type: 'tool-call-start', index: 0, id: 'c1', name: 'echo' }], [0, end], [0, { type: 'finish', reason: 'tool-calls' }]]
          : reply(6, 100, 20),
      );
      const report = await check(f);
      expect(report.ok).toBe(true);
      expect(report.toolCalls).toBe('no');
      expect(report.problems.map((p) => p.code)).toEqual(['no-tool-calls']);
    }
  });

  it('says no when the server rejects the tools request, unknown when the failure proves nothing', async () => {
    const rejected = await check(fake((req) => (isToolProbe(req) ? failure('bad_request', 400) : reply(6, 100, 20))));
    expect(rejected).toMatchObject({ ok: true, toolCalls: 'no' });

    for (const kind of ['overloaded', 'rate_limit', 'network', 'timeout'] as const) {
      const report = await check(fake((req) => (isToolProbe(req) ? failure(kind, 503) : reply(6, 100, 20))));
      expect(report.ok, kind).toBe(true);
      expect(report.toolCalls, kind).toBe('unknown');
      expect(report.problems.map((p) => p.code), kind).toEqual(['tool-check-incomplete']);
    }
  });

  it('warns about a small context with the caller’s fix, without failing the check', async () => {
    const f = fake((req) => (isToolProbe(req) ? goodToolCall : reply(6, 100, 20)));
    const report = await check(f, { knownContext: 4096, contextFix: 'Set OLLAMA_CONTEXT_LENGTH to 64000.' });
    expect(report).toMatchObject({ ok: true, contextLength: 4096, contextOk: false, toolCalls: 'yes' });
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]).toMatchObject({ code: 'context-too-small', fix: 'Set OLLAMA_CONTEXT_LENGTH to 64000.' });
    expect(report.problems[0]?.message).toContain('4,096');
    expect(report.problems[0]?.message).toContain('64,000');

    // P-340: below the least a bot with tools can use, the report says so in those words, with that figure.
    expect(report.problems[0]?.message).toContain('16,384');
    expect(report.problems[0]?.message).toContain('too little for a bot that uses tools');
    const middling = await check(fake((req) => (isToolProbe(req) ? goodToolCall : reply(6, 100, 20))), { knownContext: 32_768 });
    expect(middling.problems[0]?.message).not.toContain('16,384');
    expect(middling.problems[0]?.message).toContain('64,000');

    const generic = await check(fake((req) => (isToolProbe(req) ? goodToolCall : reply(6, 100, 20))), { knownContext: 4096 });
    expect(generic.problems[0]?.fix).toBeTruthy();

    const edge = await check(fake((req) => (isToolProbe(req) ? goodToolCall : reply(6, 100, 20))), {
      knownContext: MIN_AGENT_CONTEXT,
    });
    expect(edge.contextOk).toBe(true);
    expect(edge.problems).toEqual([]);

    const unknown = await check(fake((req) => (isToolProbe(req) ? goodToolCall : reply(6, 100, 20))));
    expect(unknown.contextOk).toBeUndefined();
    expect(unknown.contextLength).toBeUndefined();
  });

  it('asks for the window again once the model has answered, when it was unknown before', async () => {
    // Ollama loads a model on its first request, and can say only then how large the window is that it gave it.
    const answers = (): ReturnType<typeof fake> => fake((req) => (isToolProbe(req) ? goodToolCall : reply(6, 100, 20)));
    let asked = 0;
    const reread = (context: number | undefined) => () => {
      asked += 1;
      return Promise.resolve(context);
    };
    const small = await check(answers(), { rereadContext: reread(4096), contextFix: 'One tap.' });
    expect(small).toMatchObject({ ok: true, contextLength: 4096, contextOk: false });
    expect(small.problems).toEqual([expect.objectContaining({ code: 'context-too-small', fix: 'One tap.' })]);
    expect((await check(answers(), { rereadContext: reread(MIN_AGENT_CONTEXT) })).contextOk).toBe(true);
    expect((await check(answers(), { rereadContext: reread(undefined) })).contextOk).toBeUndefined();
    expect((await check(answers(), { rereadContext: () => Promise.reject(new Error('gone')) })).ok).toBe(true);
    expect(asked).toBe(3);
    // Not when it is known already, and not when the model did not answer.
    expect((await check(answers(), { knownContext: 65_536, rereadContext: reread(1) })).contextLength).toBe(65_536);
    await check(fake(() => failure('network')), { rereadContext: reread(1) });
    expect(asked).toBe(3);
  });

  it('still reports the context when the model cannot be reached', async () => {
    const report = await check(fake(() => failure('network')), { knownContext: 2048 });
    expect(report.ok).toBe(false);
    expect(report.problems.map((p) => p.code)).toEqual(['unreachable', 'context-too-small']);
  });

  /** An adapter that honours the contract on abort but otherwise never answers. */
  function stalled(afterText = false): { adapter: WireAdapter; aborted: () => boolean } {
    let aborted = false;
    const adapter: WireAdapter = {
      async *stream(_ctx, _req, signal) {
        if (afterText) yield text('rea');
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
        aborted = true;
        yield { type: 'finish', reason: 'aborted' };
      },
      listModels: () => Promise.resolve([]),
    };
    return { adapter, aborted: () => aborted };
  }

  it('gives up after the time limit and aborts the request', async () => {
    const s = stalled();
    const started = Date.now();
    const report = await checkModelHealth({ adapter: s.adapter, ctx: localCtx, modelId: 'm', timeoutMs: 60 });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(s.aborted()).toBe(true);
    expect(report).toMatchObject({ ok: false, reachable: false, toolCalls: 'unknown' });
    expect(report.problems.map((p) => p.code)).toEqual(['timeout']);
    expect(report.problems[0]?.fix).toBeTruthy();

    // Some text arrived before the cut-off: the server is there, just too slow.
    const partial = await checkModelHealth({ adapter: stalled(true).adapter, ctx: localCtx, modelId: 'm', timeoutMs: 60 });
    expect(partial).toMatchObject({ ok: false, reachable: true });
    expect(partial.problems[0]?.code).toBe('timeout');
  });

  it('keeps the reply result when only the tool check runs out of time', async () => {
    const s = stalled();
    const f = fake(() => reply(6, 100, 20));
    const adapter: WireAdapter = {
      stream: (ctx, req, signal) => (isToolProbe(req) ? s.adapter.stream(ctx, req, signal) : f.adapter.stream(ctx, req, signal)),
      listModels: () => Promise.resolve([]),
    };
    const report = await checkModelHealth({ adapter, ctx: localCtx, modelId: 'm', timeoutMs: 80 });
    expect(report).toMatchObject({ ok: true, reachable: true, toolCalls: 'unknown' });
    expect(report.problems.map((p) => p.code)).toEqual(['tool-check-incomplete']);
  });

  it('stops when the caller aborts', async () => {
    const s = stalled();
    const controller = new AbortController();
    const pending = checkModelHealth({ adapter: s.adapter, ctx: localCtx, modelId: 'm', signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    const report = await pending;
    expect(report.ok).toBe(false);
    expect(report.problems.map((p) => p.code)).toEqual(['cancelled']);

    const already = await checkModelHealth({ adapter: s.adapter, ctx: localCtx, modelId: 'm', signal: AbortSignal.abort() });
    expect(already.problems.map((p) => p.code)).toEqual(['cancelled']);
  });

  /** A model server that loads the model on the first request: nothing for `loadMs` (real time), then a normal reply. */
  function loading(loadMs: number): WireAdapter {
    return {
      async *stream(_ctx, req, signal) {
        if (!isToolProbe(req)) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, loadMs);
            signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
          });
          if (signal.aborted) {
            yield { type: 'finish', reason: 'aborted' };
            return;
          }
          yield text('ready');
          yield text(' now');
          yield { type: 'usage', input: 12, output: 2 };
          yield stop;
          return;
        }
        for (const [, event] of goodToolCall) yield event;
      },
      listModels: () => Promise.resolve([]),
    };
  }

  it('a model that is still loading: the short limit calls it broken, the patience for a first check waits and passes it', async () => {
    // As it was: the whole check had one short limit, and a model that needed longer to load "took too long".
    const impatient = await checkModelHealth({ adapter: loading(250), ctx: localCtx, modelId: 'm', timeoutMs: 60 });
    expect(impatient).toMatchObject({ ok: false, reachable: false });
    expect(impatient.problems.map((p) => p.code)).toEqual(['timeout']);

    // With patience for the load, the same model passes, and the limit for the check itself is unchanged.
    const phases: string[] = [];
    const patient = await checkModelHealth({
      adapter: loading(250),
      ctx: localCtx,
      modelId: 'm',
      timeoutMs: 60,
      coldLoadMs: 5000,
      loadingHintMs: 40,
      onProgress: (progress) => {
        phases.push(progress.phase);
        expect(progress.maxWaitMs).toBe(5000);
      },
    });
    expect(patient).toMatchObject({ ok: true, reachable: true, toolCalls: 'yes', problems: [] });
    // What the page was told, in order: sent, probably loading, answering, checking tools.
    expect(phases).toEqual(['waiting', 'loading', 'answering', 'tools']);
  });

  it('the wait for a loading model is bounded, says how long it waited, and can be stopped', async () => {
    const s = stalled();
    const started = Date.now();
    const report = await checkModelHealth({ adapter: s.adapter, ctx: localCtx, modelId: 'm', timeoutMs: 40, coldLoadMs: 200 });
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(190);
    expect(took).toBeLessThan(2000);
    expect(s.aborted()).toBe(true);
    expect(report.problems.map((p) => p.code)).toEqual(['timeout']);
    expect(report.problems[0]?.message).toBe('The model did not start answering within 1 second.');
    expect(report.problems[0]?.fix).toContain('choose a smaller model');
    // The real figures: five minutes of patience, said in minutes.
    expect(HEALTH_COLD_LOAD_MS).toBe(300_000);
    expect(HEALTH_COLD_LOAD_MS).toBeGreaterThan(HEALTH_TIMEOUT_MS);

    // The owner stops it while it waits: that is "stopped", not "too slow", and it ends at once.
    const controller = new AbortController();
    const waiting = stalled();
    const begun = Date.now();
    const pending = checkModelHealth({ adapter: waiting.adapter, ctx: localCtx, modelId: 'm', coldLoadMs: 60_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    const stoppedReport = await pending;
    expect(Date.now() - begun).toBeLessThan(2000);
    expect(stoppedReport.problems.map((p) => p.code)).toEqual(['cancelled']);
    expect(waiting.aborted()).toBe(true);
  });

  it('patience for the load is not patience for the answer: once the first word is there the short limit counts from it', async () => {
    // Loads for a moment, says one word, then never finishes.
    const adapter: WireAdapter = {
      async *stream(_ctx, _req, signal) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        yield text('partial');
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        yield { type: 'finish', reason: 'aborted' };
      },
      listModels: () => Promise.resolve([]),
    };
    const started = Date.now();
    const report = await checkModelHealth({ adapter, ctx: localCtx, modelId: 'm', timeoutMs: 60, coldLoadMs: 30_000 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(report).toMatchObject({ ok: false, reachable: true });
    // Too slow to answer, not "never started".
    expect(report.problems[0]).toMatchObject({ code: 'timeout', message: 'The model took too long to answer.' });
  });

  it('a progress listener that throws does not break the check', async () => {
    const f = fake((req) => (isToolProbe(req) ? goodToolCall : reply(6, 100, 20)));
    const report = await check(f, {
      onProgress: () => {
        throw new Error('page gone');
      },
    });
    expect(report.ok).toBe(true);
  });

  it('never rejects, even when the adapter breaks its contract', async () => {
    const adapter: WireAdapter = {
      // eslint-disable-next-line require-yield -- the point is a stream that fails before yielding
      async *stream() {
        throw new Error('adapter exploded');
      },
      listModels: () => Promise.resolve([]),
    };
    const report = await checkModelHealth({ adapter, ctx: localCtx, modelId: 'm' });
    expect(report.ok).toBe(false);
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]?.fix).toBeTruthy();
    expect(JSON.stringify(report.problems)).not.toContain('exploded');
  });
});

describe('checkModelHealth against a real HTTP server', () => {
  let server: MockLlmServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  const ctxFor = (url: string): AdapterContext => ({
    config: providerFromPreset('custom', { id: 'mock', label: 'Mock server', baseUrl: `${url}/v1`, auth: 'none', local: true }),
    apiKey: null,
  });

  it('measures a streamed reply and sees a tool call', async () => {
    server = await startMockLlmServer({ scenario: 'tool-call' });
    const s = server;
    // First request is the plain reply, second the tool probe.
    let calls = 0;
    const adapter: WireAdapter = {
      stream: (ctx, req, signal) => {
        s.setScenario(++calls === 1 ? { name: 'usage', delayMs: 5 } : 'tool-call');
        return openaiChatAdapter.stream(ctx, req, signal);
      },
      listModels: openaiChatAdapter.listModels,
    };
    const report = await checkModelHealth({ adapter, ctx: ctxFor(s.url), modelId: 'mock-model', knownContext: 131072 });
    expect(report.ok).toBe(true);
    expect(report.reachable).toBe(true);
    expect(report.ttftMs).toBeGreaterThanOrEqual(0);
    expect(report.speed).toBeDefined();
    expect(report.contextOk).toBe(true);
    expect(s.requests).toHaveLength(2);
    const body = s.requests[1]?.body as { tools?: Array<{ function: { name: string } }> };
    expect(body.tools?.[0]?.function.name).toBe('echo');
    // The mock's canned call is for a different tool, so it must not count as a well-formed echo call.
    expect(report.toolCalls).toBe('no');
  });

  it('passes a hosted reasoning model that refuses sampling settings and thinks before it writes', async () => {
    // Refuses any temperature but the default, and spends 200 tokens on reasoning that is never streamed.
    server = await startMockLlmServer({ strictSampling: true, hiddenReasoningTokens: 200, callsEchoTool: true });
    const config = providerFromPreset('openai', { baseUrl: `${server.url}/v1` });
    const report = await checkModelHealth({ adapter: openaiChatAdapter, ctx: { config, apiKey: 'sk-test' }, modelId: 'mock-model' });
    expect(report.problems).toEqual([]);
    expect(report).toMatchObject({ ok: true, reachable: true, toolCalls: 'yes' });
    for (const request of server.requests) {
      const body = request.body as { temperature?: unknown; max_completion_tokens?: number };
      expect(body.temperature).toBeUndefined();
      expect(body.max_completion_tokens).toBeGreaterThan(200);
    }
  });

  it('the mock refuses a non-default temperature, so sending one again would be caught', async () => {
    server = await startMockLlmServer({ strictSampling: true });
    const res = await fetch(`${server.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-model', temperature: 0, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.status).toBe(400);
  });

  it('reports a rejected key and a dead server', async () => {
    server = await startMockLlmServer({ scenario: { name: 'http-error', status: 401, body: { error: { message: 'bad key' } } } });
    const denied = await checkModelHealth({ adapter: openaiChatAdapter, ctx: ctxFor(server.url), modelId: 'mock-model' });
    expect(denied).toMatchObject({ ok: false, reachable: true });
    expect(denied.problems[0]?.code).toBe('auth');

    const url = server.url;
    await server.close();
    server = undefined;
    const gone = await checkModelHealth({ adapter: openaiChatAdapter, ctx: ctxFor(url), modelId: 'mock-model' });
    expect(gone).toMatchObject({ ok: false, reachable: false });
    expect(gone.problems[0]?.code).toBe('unreachable');
  });
});

describe('speed bands with hysteresis (P-045)', () => {
  it('keeps the plain bands when there is no earlier label', () => {
    expect(classifySpeed(20)).toBe('fast');
    expect(classifySpeed(19.9)).toBe('usable');
    expect(classifySpeed(5)).toBe('usable');
    expect(classifySpeed(4.9)).toBe('slow');
  });

  it('does not change a label for a difference inside measurement noise (about a fifth)', () => {
    expect(SPEED_HYSTERESIS).toBe(0.2);
    // The same idle machine measured between 69 and 87: around an edge that must not flip the word.
    expect(classifySpeed(17, 'fast')).toBe('fast');
    expect(classifySpeed(16, 'fast')).toBe('fast');
    expect(classifySpeed(15.9, 'fast')).toBe('usable');
    expect(classifySpeed(22, 'usable')).toBe('usable');
    expect(classifySpeed(23.9, 'usable')).toBe('usable');
    expect(classifySpeed(24, 'usable')).toBe('fast');
    expect(classifySpeed(4.2, 'usable')).toBe('usable');
    expect(classifySpeed(3.9, 'usable')).toBe('slow');
    expect(classifySpeed(5.5, 'slow')).toBe('slow');
    expect(classifySpeed(6, 'slow')).toBe('usable');
  });

  it('still follows a clear change, even across two bands', () => {
    expect(classifySpeed(2, 'fast')).toBe('slow');
    expect(classifySpeed(40, 'slow')).toBe('fast');
    expect(classifySpeed(10, 'fast')).toBe('usable');
    expect(classifySpeed(10, 'slow')).toBe('usable');
  });

  it('uses the earlier label in the check, and reports time to first token apart from writing speed', async () => {
    // 9 tokens, 8 of them over 8 x 55 ms: about 18 a second, just under the "fast" edge.
    const steps = (req: ChatRequest): Step[] => (isToolProbe(req) ? goodToolCall : reply(11, 9_000, 55));
    const fresh = await check(fake(steps));
    expect(fresh.tokensPerSecond).toBeGreaterThan(16);
    expect(fresh.tokensPerSecond).toBeLessThan(20);
    expect(fresh.speed).toBe('usable');
    const wasFast = await check(fake(steps), { previousSpeed: 'fast' });
    expect(wasFast.speed).toBe('fast');
    expect(wasFast.tokensPerSecond).toBe(fresh.tokensPerSecond);
    // Nine seconds before the first token (loading, reading the prompt) changed neither figure's meaning.
    expect(fresh.ttftMs).toBe(9_000);
  });
  it('the checker the host uses remembers the last label per model, so two measurements around an edge keep it (P-045)', async () => {
    // About 21.6 a second, then about 18: either side of the "fast" edge, both inside the band.
    const faster = (req: ChatRequest): Step[] => (isToolProbe(req) ? goodToolCall : reply(11, 300, 46));
    const slower = (req: ChatRequest): Step[] => (isToolProbe(req) ? goodToolCall : reply(11, 300, 55));
    const run = (checker: ReturnType<typeof createHealthChecker>, f: Fake, modelId = 'qwen3:14b') => checker({ adapter: f.adapter, ctx: localCtx, modelId, now: f.now });

    const up = createHealthChecker();
    expect((await run(up, fake(faster))).speed).toBe('fast');
    const second = await run(up, fake(slower));
    expect(second.tokensPerSecond).toBeLessThan(20);
    expect(second.speed).toBe('fast');
    // Another model starts with no memory, and so does a checker of its own.
    expect((await run(up, fake(slower), 'other:7b')).speed).toBe('usable');

    const down = createHealthChecker();
    expect((await run(down, fake(slower))).speed).toBe('usable');
    const after = await run(down, fake(faster));
    expect(after.tokensPerSecond).toBeGreaterThan(20);
    expect(after.speed).toBe('usable');
  });
});

describe('a warning only when something is wrong (P-046)', () => {
  it('stays silent on a healthy model, including one whose context is unknown', async () => {
    const healthy = await check(fake((req) => (isToolProbe(req) ? goodToolCall : reply(9, 300, 20))));
    expect(healthy.problems).toEqual([]);
    expect(healthy.contextOk).toBeUndefined();
    const roomy = await check(fake((req) => (isToolProbe(req) ? goodToolCall : reply(9, 300, 20))), { knownContext: MIN_AGENT_CONTEXT });
    expect(roomy.problems).toEqual([]);
    expect(roomy.contextOk).toBe(true);
  });
});

describe('tool call returned as text (P-047)', () => {
  const saying = (reply: string): ((req: ChatRequest) => Step[]) => (req) =>
    isToolProbe(req) ? [[50, text(reply)], [0, stop]] : reply_(9);
  const reply_ = (n: number): Step[] => reply(n, 300, 20);

  it.each([
    '<tool_call>\n{"name": "echo", "arguments": {"text": "ready"}}\n</tool_call>',
    '{"name": "echo", "arguments": {"text": "ready"}}',
    '```json\n{"name":"echo","parameters":{"text":"ready"}}\n```',
    '<function=echo>{"text": "ready"}</function>',
    '[TOOL_CALLS] [{"name": "echo", "arguments": {"text": "ready"}}]',
    'echo(text="ready")',
  ])('recognises %s', (said) => {
    expect(looksLikeToolCallText(said)).toBe(true);
  });

  it('does not mistake an answer in words for one', () => {
    expect(looksLikeToolCallText('ready')).toBe(false);
    expect(looksLikeToolCallText('I cannot call tools, but the text is "ready".')).toBe(false);
    expect(looksLikeToolCallText('Sure! Here you go: ready')).toBe(false);
  });

  it('reports it as a server setting, with the fix for that runtime', async () => {
    const call = '<tool_call>\n{"name": "echo", "arguments": {"text": "ready"}}\n</tool_call>';
    const cases: [string, RegExp][] = [
      ['llamacpp', /--jinja/],
      ['vllm', /--enable-auto-tool-choice.*--tool-call-parser/],
      ['ollama', /able to use tools/],
    ];
    for (const [preset, fix] of cases) {
      const report = await checkModelHealth({ ...fakeDeps(saying(call)), ctx: { config: providerFromPreset(preset), apiKey: null }, modelId: 'm' });
      expect(report.ok, preset).toBe(true);
      expect(report.toolCalls, preset).toBe('no');
      const problem = report.problems.find((p) => p.code === 'tool-calls-as-text');
      expect(problem?.message, preset).toContain('plain text');
      expect(problem?.fix, preset).toMatch(fix);
      // Not also the generic "cannot use tools" line: the model can, the server did not pass it on.
      expect(report.problems.some((p) => p.code === 'no-tool-calls'), preset).toBe(false);
    }
  });

  it('names both server options for a local server of unknown kind, and neither for a hosted one', () => {
    expect(toolTemplateFix({ local: true })).toMatch(/--jinja.*--enable-auto-tool-choice.*--tool-call-parser/);
    expect(toolTemplateFix({ local: false, preset: 'openai' })).toBe('Choose a model that supports tool use.');
  });

  it('still says "cannot use tools" for a model that just answers in words', async () => {
    const report = await check(fake(saying('The text is ready.')));
    expect(report.toolCalls).toBe('no');
    expect(report.problems.map((p) => p.code)).toEqual(['no-tool-calls']);
  });

  function fakeDeps(script: (req: ChatRequest) => Step[]): { adapter: WireAdapter; now: () => number } {
    const f = fake(script);
    return { adapter: f.adapter, now: f.now };
  }
});
