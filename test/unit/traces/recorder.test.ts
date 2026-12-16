import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTraceRecorder, spansOfLine, traceIdOf } from '../../../src/agent-host/traces/recorder';
import type { UsageEvent } from '../../../src/shared/budgets';
import type { RunSummary } from '../../../src/shared/runs';
import { TraceSettings } from '../../../src/shared/traces';
import type { TraceSpan } from '../../../src/shared/traces';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** A stand-in for an OpenTelemetry collector on this computer: keeps what was posted to it. */
async function collector(status = 200): Promise<{ url: string; bodies: unknown[]; paths: string[]; headers: Record<string, unknown>[] }> {
  const bodies: unknown[] = [];
  const paths: string[] = [];
  const headers: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
    req.on('end', () => {
      paths.push(`${req.method ?? ''} ${req.url ?? ''}`);
      headers.push(req.headers);
      try {
        bodies.push(JSON.parse(text));
      } catch {
        bodies.push(text);
      }
      res.statusCode = status;
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/traces`, bodies, paths, headers };
}

function clock(start = '2026-05-01T08:00:00Z'): { now: () => Date; tick: (ms: number) => void; set: (iso: string) => void } {
  let at = Date.parse(start);
  return { now: () => new Date(at), tick: (ms) => void (at += ms), set: (iso) => void (at = Date.parse(iso)) };
}

const run = (over: Partial<RunSummary & { taskId: string }> = {}): RunSummary & { taskId: string } => ({
  id: 'run-1',
  kind: 'chat',
  botId: 'assistant',
  botName: 'Assistant',
  sessionId: 'session-1',
  depth: 0,
  startedAt: '2026-05-01T08:00:00.000Z',
  state: 'running',
  step: 0,
  title: 'SECRET-PROMPT please pay invoice 4411',
  taskId: 'task-1',
  ...over,
});

const usage = (over: Partial<UsageEvent> = {}): UsageEvent => ({
  at: '2026-05-01T08:00:05.000Z',
  runId: 'run-1',
  taskId: 'task-1',
  botId: 'assistant',
  sessionId: 'session-1',
  role: 'main',
  provider: 'ollama',
  model: 'qwen3:8b',
  input: 1200,
  cachedInput: 800,
  output: 90,
  reasoning: 40,
  durationMs: 4000,
  outcome: 'tool-calls',
  ...over,
});

async function recorder(settings: Record<string, unknown> = {}, fetchImpl: typeof fetch | undefined = undefined, exportDelayMs = 10) {
  const dir = join(await mkdtemp(join(tmpdir(), 'wb-traces-')), 'traces');
  const time = clock();
  const logs: string[] = [];
  const traces = createTraceRecorder({
    dir,
    settings: () => TraceSettings.parse(settings),
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
    now: time.now,
    log: (message) => void logs.push(message),
    exportDelayMs,
  });
  return { dir, time, logs, traces };
}

/** A task in which the bot asks the model, reads a file, hands a part to a helper and finishes. */
async function taskWithHelper(r: Awaited<ReturnType<typeof recorder>>): Promise<void> {
  const { traces, time } = r;
  traces.runStarted(run());
  time.tick(5000);
  traces.modelCall({ ...usage(), costUsd: 0.002, requestModel: 'qwen3:latest' } as UsageEvent);
  traces.toolCall({ runId: 'run-1', taskId: 'task-1', botId: 'assistant', name: 'read_file', status: 'ok', startedAtMs: time.now().getTime(), durationMs: 30 });
  time.tick(1000);
  traces.runStarted(run({ id: 'run-2', kind: 'subagent', botId: 'researcher', botName: 'Researcher', parentId: 'run-1', depth: 1, sessionId: 'sub-1' }));
  time.tick(2000);
  traces.modelCall(usage({ runId: 'run-2', botId: 'researcher', at: time.now().toISOString(), input: 300, cachedInput: 0, output: 20, outcome: 'stop' }));
  traces.toolCall({ runId: 'run-2', taskId: 'task-1', botId: 'researcher', name: 'web_fetch', status: 'error', startedAtMs: time.now().getTime(), durationMs: 900 });
  traces.runEnded('run-2', 'done');
  time.tick(1000);
  traces.runEnded('run-1', 'done');
  await traces.flush();
}

describe('S13 one trace per task, as spans in local files', () => {
  it('derives the trace id from the task id', () => {
    expect(traceIdOf('task-1')).toMatch(/^[0-9a-f]{32}$/);
    expect(traceIdOf('task-1')).toBe(traceIdOf('task-1'));
    expect(traceIdOf('task-2')).not.toBe(traceIdOf('task-1'));
  });

  it('builds the span tree of a task with a helper: task > run > model and tool calls, helper run under its parent run', async () => {
    const r = await recorder();
    await taskWithHelper(r);
    const spans = await r.traces.read(traceIdOf('task-1'));
    const byKind = (kind: TraceSpan['kind']): TraceSpan[] => spans.filter((span) => span.kind === kind);
    expect(spans).toHaveLength(7);
    const [task] = byKind('task');
    const runs = byKind('run');
    const main = runs.find((span) => span.attributes['waivebot.run.id'] === 'run-1');
    const helper = runs.find((span) => span.attributes['waivebot.run.id'] === 'run-2');
    expect(task?.parentSpanId).toBeUndefined();
    expect(main?.parentSpanId).toBe(task?.spanId);
    expect(helper?.parentSpanId).toBe(main?.spanId);
    expect(helper?.name).toBe('helper run');
    const parents = (kind: TraceSpan['kind']): (string | undefined)[] => byKind(kind).map((span) => span.parentSpanId).sort();
    expect(parents('model-call')).toEqual([main?.spanId, helper?.spanId].sort());
    expect(parents('tool-call')).toEqual([main?.spanId, helper?.spanId].sort());
    expect(new Set(spans.map((span) => span.traceId))).toEqual(new Set([traceIdOf('task-1')]));
    expect(new Set(spans.map((span) => span.spanId)).size).toBe(7);

    // Times come from the clock and the durations, never from guessing.
    expect(task?.endUnixMs).toBe(Date.parse('2026-05-01T08:00:09Z'));
    expect((main?.endUnixMs ?? 0) - (main?.startUnixMs ?? 0)).toBe(9000);
    expect((helper?.endUnixMs ?? 0) - (helper?.startUnixMs ?? 0)).toBe(2000);

    const call = byKind('model-call').find((span) => span.parentSpanId === main?.spanId);
    expect(call?.attributes).toMatchObject({
      'gen_ai.provider.name': 'ollama',
      'gen_ai.request.model': 'qwen3:latest',
      'gen_ai.response.model': 'qwen3:8b',
      'gen_ai.usage.input_tokens': 1200,
      'gen_ai.usage.cached_input_tokens': 800,
      'gen_ai.usage.output_tokens': 90,
      'gen_ai.usage.reasoning_tokens': 40,
      'waivebot.cost_usd': 0.002,
      'waivebot.duration_ms': 4000,
    });
    expect((call?.endUnixMs ?? 0) - (call?.startUnixMs ?? 0)).toBe(4000);
    const failedTool = byKind('tool-call').find((span) => span.status === 'error');
    expect(failedTool?.attributes).toMatchObject({ 'gen_ai.tool.name': 'web_fetch', 'waivebot.tool.status': 'error', 'waivebot.duration_ms': 900 });

    const [summary] = await r.traces.list(10);
    expect(summary).toMatchObject({
      traceId: traceIdOf('task-1'),
      taskId: 'task-1',
      botId: 'assistant',
      title: 'Chat · Assistant',
      startedAt: '2026-05-01T08:00:00.000Z',
      durationMs: 9000,
      spans: 7,
      tokens: { input: 1500, cached: 800, output: 110 },
      cost: 0.002,
    });
  });

  it('writes OTLP-JSON lines to a file named for the day, one span per line', async () => {
    const r = await recorder();
    await taskWithHelper(r);
    expect(await readdir(r.dir)).toEqual(['traces-2026-05-01.jsonl']);
    const lines = (await readFile(join(r.dir, 'traces-2026-05-01.jsonl'), 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(7);
    const first = JSON.parse(lines[0] ?? '') as { resourceSpans: { resource: { attributes: unknown[] }; scopeSpans: { scope: { name: string }; spans: Record<string, unknown>[] }[] }[] };
    const span = first.resourceSpans[0]?.scopeSpans[0]?.spans[0];
    expect(first.resourceSpans[0]?.resource.attributes).toEqual([{ key: 'service.name', value: { stringValue: 'waivebot' } }]);
    expect(span).toMatchObject({ traceId: traceIdOf('task-1'), name: 'model call', kind: 3, status: { code: 1 } });
    expect(span?.startTimeUnixNano).toMatch(/^\d{19}$/);
    expect(span?.attributes).toContainEqual({ key: 'gen_ai.usage.input_tokens', value: { intValue: '1200' } });
    for (const line of lines) expect(spansOfLine(line)).toHaveLength(1);
    expect(spansOfLine('not json')).toEqual([]);
    expect(spansOfLine('{"resourceSpans":[{"scopeSpans":[{"spans":[{"traceId":"zz","spanId":"1","name":"x"}]}]}]}')).toEqual([]);
  });

  it('SEC11: no prompt, title, argument, path, reply or address reaches a trace file', async () => {
    const r = await recorder();
    r.traces.runStarted(run({ title: 'SECRET-PROMPT pay invoice 4411', botName: 'Assistant\nSECRET-SECOND-LINE-IS-FLATTENED' }));
    r.traces.modelCall({ ...usage({ provider: 'ollama', model: 'qwen3:8b' }), prompt: 'SECRET-PROMPT', messages: ['SECRET-MESSAGE'], apiKey: 'sk-SECRET-KEY', baseUrl: 'https://user:SECRET-PASSWORD@example.com' } as unknown as UsageEvent);
    r.traces.toolCall({ runId: 'run-1', taskId: 'task-1', botId: 'assistant', name: 'write_file', status: 'ok', startedAtMs: r.time.now().getTime(), durationMs: 5, args: { path: 'SECRET-PATH' }, modelText: 'SECRET-RESULT' } as never);
    r.traces.runEnded('run-1', 'failed');
    await r.traces.flush();
    const text = await readFile(join(r.dir, 'traces-2026-05-01.jsonl'), 'utf8');
    for (const secret of ['SECRET-PROMPT', 'invoice 4411', 'SECRET-MESSAGE', 'sk-SECRET-KEY', 'SECRET-PASSWORD', 'SECRET-PATH', 'SECRET-RESULT', 'example.com']) {
      expect(text).not.toContain(secret);
    }
    // Every attribute key is one the recorder wrote itself.
    const keys = new Set<string>();
    for (const line of text.trim().split('\n')) for (const span of spansOfLine(line)) for (const key of Object.keys(span.attributes)) keys.add(key);
    for (const key of keys) expect(key).toMatch(/^(gen_ai\.(operation\.name|provider\.name|request\.model|response\.(model|finish_reason)|usage\.[a-z_]+|tool\.name)|waivebot\.[a-z_.]+|session\.id)$/);
    const [summary] = await r.traces.list(5);
    expect(summary?.title).not.toContain('SECRET-PROMPT');
    expect((await r.traces.read(traceIdOf('task-1'))).find((span) => span.kind === 'run')?.status).toBe('error');
  });

  it('records nothing when the owner switched the record off', async () => {
    const r = await recorder({ enabled: false });
    await taskWithHelper(r);
    expect(await readdir(r.dir).catch(() => [])).toEqual([]);
    expect(await r.traces.list(10)).toEqual([]);
  });

  it('deletes files older than the retention time and leaves other files alone', async () => {
    const r = await recorder({ retentionDays: 3 });
    r.time.set('2026-05-10T12:00:00Z');
    r.traces.runStarted(run());
    r.traces.runEnded('run-1', 'done');
    await r.traces.flush();
    for (const name of ['traces-2026-05-01.jsonl', 'traces-2026-05-07.jsonl', 'traces-2026-05-08.jsonl', 'notes.txt', 'traces-old.jsonl']) await writeFile(join(r.dir, name), '');
    // The next day's first write prunes.
    r.time.set('2026-05-11T09:00:00Z');
    r.traces.runStarted(run({ id: 'run-9', taskId: 'task-9' }));
    r.traces.runEnded('run-9', 'done');
    await r.traces.flush();
    expect((await readdir(r.dir)).sort()).toEqual(['notes.txt', 'traces-2026-05-10.jsonl', 'traces-2026-05-11.jsonl', 'traces-old.jsonl']);
  });

  it('a task that is continued later is still one trace with one outer span', async () => {
    const r = await recorder();
    r.traces.runStarted(run());
    r.time.tick(1000);
    r.traces.runEnded('run-1', 'stopped');
    r.time.tick(60_000);
    r.traces.runStarted(run({ id: 'run-3' }));
    r.time.tick(2000);
    r.traces.runEnded('run-3', 'done');
    await r.traces.flush();
    const spans = await r.traces.read(traceIdOf('task-1'));
    expect(spans.filter((span) => span.kind === 'task')).toHaveLength(1);
    expect(spans.filter((span) => span.kind === 'run')).toHaveLength(2);
    expect((await r.traces.list(5))[0]?.durationMs).toBe(63_000);
    expect(await r.traces.read('not-a-trace-id')).toEqual([]);
  });

  it('never throws at a caller, whatever it is handed', async () => {
    const r = await recorder();
    expect(() => r.traces.runEnded('never-started', 'done')).not.toThrow();
    expect(() => r.traces.modelCall(undefined as unknown as UsageEvent)).not.toThrow();
    expect(() => r.traces.toolCall(null as never)).not.toThrow();
    await expect(r.traces.flush()).resolves.toBeUndefined();
    expect(r.logs.length).toBeGreaterThan(0);
  });
});

describe('sending traces elsewhere is off unless the owner turns it on and names where', () => {
  it('sends nothing by default, and nothing with an address but the switch off, or the switch on without an address', async () => {
    const mock = await collector();
    for (const settings of [{}, { otlpEndpoint: mock.url }, { exportEnabled: true }, { enabled: false, exportEnabled: true, otlpEndpoint: mock.url }]) {
      const r = await recorder(settings, (input, init) => fetch(input, init));
      // Ends with the recorder's own flush, which sends whatever is waiting and returns when the collector has
      // answered: after it, anything that was going to be sent has arrived. No length of time is needed.
      await taskWithHelper(r);
    }
    expect(mock.bodies).toEqual([]);
  });

  it('posts OTLP/HTTP JSON batches to the address when enabled, and what is sent is what is on disk', async () => {
    const mock = await collector();
    const r = await recorder({ exportEnabled: true, otlpEndpoint: mock.url }, (input, init) => fetch(input, init));
    await taskWithHelper(r);
    expect(mock.paths.every((path) => path === 'POST /v1/traces')).toBe(true);
    expect(mock.headers[0]?.['content-type']).toBe('application/json');
    expect(mock.headers[0]?.authorization).toBeUndefined();
    const sent = (mock.bodies as { resourceSpans: { scopeSpans: { spans: { spanId: string }[] }[] }[] }[]).flatMap((body) => body.resourceSpans.flatMap((res) => res.scopeSpans.flatMap((scope) => scope.spans)));
    const onDisk = await r.traces.read(traceIdOf('task-1'));
    expect(sent.map((span) => span.spanId).sort()).toEqual(onDisk.map((span) => span.spanId).sort());
    expect(JSON.stringify(mock.bodies)).not.toContain('SECRET-PROMPT');
  });

  it('a collector that refuses or is not there never blocks or fails recording: the spans are logged as dropped and stay on disk', async () => {
    const refusing = await collector(500);
    const r = await recorder({ exportEnabled: true, otlpEndpoint: refusing.url }, (input, init) => fetch(input, init));
    await taskWithHelper(r);
    expect(r.logs.some((line) => line.includes('not accepted'))).toBe(true);
    expect(await r.traces.read(traceIdOf('task-1'))).toHaveLength(7);

    let calls = 0;
    const down = await recorder({ exportEnabled: true, otlpEndpoint: 'http://127.0.0.1:9/v1/traces' }, () => {
      calls += 1;
      return Promise.reject(new TypeError('connect ECONNREFUSED http://user:SECRET@127.0.0.1:9'));
    });
    const started = Date.now();
    down.traces.runStarted(run());
    down.traces.runEnded('run-1', 'done');
    // The caller got control back at once: nothing waited for the network. (A second, not 50 ms: the two calls
    // take no time at all, and a slow machine's hiccup between two lines must not read as "waited".)
    expect(Date.now() - started).toBeLessThan(1000);
    await down.traces.flush();
    expect(calls).toBeGreaterThan(0);
    expect(down.logs.some((line) => line.includes('could not be sent'))).toBe(true);
    expect(down.logs.join('\n')).not.toContain('SECRET');
    expect(await down.traces.read(traceIdOf('task-1'))).toHaveLength(2);
  });

  it('keeps a bounded queue: with a collector that never answers, old spans are dropped, not kept for ever', async () => {
    let pending = 0;
    const r = await recorder({ exportEnabled: true, otlpEndpoint: 'http://127.0.0.1:9/v1/traces' }, () => {
      pending += 1;
      return new Promise<Response>(() => undefined);
    }, 60_000);
    for (let i = 0; i < 1500; i += 1) r.traces.toolCall({ runId: 'run-1', taskId: 'task-1', botId: 'assistant', name: 'read_file', status: 'ok', startedAtMs: 0, durationMs: 1 });
    expect(r.logs.some((line) => line.includes('oldest are dropped'))).toBe(true);
    // Nothing was sent yet (the batch timer has not fired) and the turn was never held up.
    expect(pending).toBe(0);
  });
});
