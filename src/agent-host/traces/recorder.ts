import { createHash } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { UsageEvent } from '../../shared/budgets';
import type { FinishedRun } from '../../shared/fleet';
import type { RunSummary } from '../../shared/runs';
import type { ToolResultStatus } from '../../shared/tools';
import type { TraceSettings, TraceSpan, TraceSummary } from '../../shared/traces';
import type { Log, TraceRecorder } from '../contracts';

export interface TraceRecorderDeps {
  /** `<userData>/traces`. One file per day, one span per line. */
  dir: string;
  settings(): TraceSettings;
  /** Used only when the owner switched sending on and named an address. */
  fetch?: typeof fetch;
  now(): Date;
  log: Log;
  /** How long spans wait to be sent together. Tests shorten it. */
  exportDelayMs?: number;
}

/**
 * What a span may say. A span is a name, some counts and two times. It never
 * holds a prompt, a reply, a tool's arguments or result, a file path, a web
 * address or an error's text: that is what makes the files safe to keep and,
 * when the owner asks for it, to send. The earlier project
 * recorded "the first 200 characters of the failure" on failed spans, and
 * that was a command's output and a file's content. So nothing here takes
 * free text from a caller: every string attribute is an id, a model or tool
 * name, or one of a fixed set of words.
 */
type AttributeValue = string | number | boolean;

const FILE_RE = /^traces-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const SCOPE = 'waivebot';
const MAX_NAME_CHARS = 120;
/** Spans waiting to be sent. When the address does not answer, the oldest are dropped rather than kept for ever. */
const EXPORT_QUEUE_MAX = 512;
const EXPORT_BATCH_MAX = 64;
const EXPORT_DELAY_MS = 5000;
const EXPORT_TIMEOUT_MS = 10_000;
/** Reading the files back for the page stops here; a longer history is still on disk. */
const READ_MAX_BYTES = 16 * 1024 * 1024;
const MS_PER_DAY = 86_400_000;

/** Ids are derived, not random: the same task always lands in the same trace, also after a restart. */
export function traceIdOf(taskId: string): string {
  return createHash('sha256').update(`trace\n${taskId}`).digest('hex').slice(0, 32);
}

function spanIdOf(kind: string, id: string): string {
  return createHash('sha256').update(`${kind}\n${id}`).digest('hex').slice(0, 16);
}

/** A name as an attribute: one short line. Names come from settings and tool definitions, never from content. */
function nameOf(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, MAX_NAME_CHARS);
}

const RUN_KIND_WORDS: Record<RunSummary['kind'], string> = {
  chat: 'Chat',
  scheduled: 'Routine',
  subagent: 'Helper task',
  gateway: 'Message from outside',
  background: 'Background task',
  workflow: 'Workflow step',
};

const OTLP_KIND = { task: 1, run: 1, 'tool-call': 1, 'model-call': 3 } as const;
const OTLP_STATUS = { unset: 0, ok: 1, error: 2 } as const;

function toOtlpValue(value: AttributeValue): Record<string, unknown> {
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'number') return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  return { stringValue: value };
}

function toOtlpSpan(span: TraceSpan): Record<string, unknown> {
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId !== undefined ? { parentSpanId: span.parentSpanId } : {}),
    name: span.name,
    kind: OTLP_KIND[span.kind],
    // Nanoseconds as decimal strings, as OTLP's JSON form has them.
    startTimeUnixNano: `${Math.round(span.startUnixMs)}000000`,
    endTimeUnixNano: `${Math.round(span.endUnixMs)}000000`,
    attributes: [
      { key: 'waivebot.span.kind', value: { stringValue: span.kind } },
      ...Object.entries(span.attributes).map(([key, value]) => ({ key, value: toOtlpValue(value) })),
    ],
    status: { code: OTLP_STATUS[span.status] },
  };
}

function envelope(spans: TraceSpan[]): Record<string, unknown> {
  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: SCOPE } }] },
        scopeSpans: [{ scope: { name: SCOPE }, spans: spans.map(toOtlpSpan) }],
      },
    ],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fromOtlpValue(value: unknown): AttributeValue | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.stringValue === 'string') return value.stringValue;
  if (typeof value.boolValue === 'boolean') return value.boolValue;
  if (typeof value.doubleValue === 'number') return value.doubleValue;
  if (typeof value.intValue === 'string' || typeof value.intValue === 'number') {
    const n = Number(value.intValue);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

const SPAN_KINDS = new Set<TraceSpan['kind']>(['task', 'run', 'model-call', 'tool-call']);

/** Reads the spans of one stored line back. A line that is not ours is skipped, never trusted. */
export function spansOfLine(line: string): TraceSpan[] {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return [];
  }
  const out: TraceSpan[] = [];
  if (!isRecord(raw) || !Array.isArray(raw.resourceSpans)) return out;
  for (const resource of raw.resourceSpans as unknown[]) {
    if (!isRecord(resource) || !Array.isArray(resource.scopeSpans)) continue;
    for (const scope of resource.scopeSpans as unknown[]) {
      if (!isRecord(scope) || !Array.isArray(scope.spans)) continue;
      for (const item of scope.spans as unknown[]) {
        if (!isRecord(item)) continue;
        const { traceId, spanId, parentSpanId, name } = item;
        if (typeof traceId !== 'string' || !/^[0-9a-f]{32}$/.test(traceId)) continue;
        if (typeof spanId !== 'string' || !/^[0-9a-f]{16}$/.test(spanId) || typeof name !== 'string') continue;
        const attributes: Record<string, AttributeValue> = {};
        let kind: TraceSpan['kind'] | undefined;
        for (const pair of Array.isArray(item.attributes) ? (item.attributes as unknown[]) : []) {
          if (!isRecord(pair) || typeof pair.key !== 'string') continue;
          const value = fromOtlpValue(pair.value);
          if (value === undefined) continue;
          if (pair.key === 'waivebot.span.kind') {
            if (typeof value === 'string' && SPAN_KINDS.has(value as TraceSpan['kind'])) kind = value as TraceSpan['kind'];
          } else attributes[pair.key] = value;
        }
        if (kind === undefined) continue;
        const start = Number(String(item.startTimeUnixNano).slice(0, -6));
        const end = Number(String(item.endTimeUnixNano).slice(0, -6));
        if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
        const code = isRecord(item.status) ? item.status.code : 0;
        out.push({
          traceId,
          spanId,
          ...(typeof parentSpanId === 'string' && /^[0-9a-f]{16}$/.test(parentSpanId) ? { parentSpanId } : {}),
          name: name.slice(0, MAX_NAME_CHARS),
          kind,
          startUnixMs: start,
          endUnixMs: end,
          status: code === 1 ? 'ok' : code === 2 ? 'error' : 'unset',
          attributes,
        });
      }
    }
  }
  return out;
}

interface OpenRun {
  runId: string;
  taskId: string;
  traceId: string;
  spanId: string;
  parentSpanId: string;
  startUnixMs: number;
  attributes: Record<string, AttributeValue>;
  name: string;
}

interface OpenTask {
  taskId: string;
  botId: string;
  botName: string;
  kind: RunSummary['kind'];
  startUnixMs: number;
  openRuns: number;
  failed: boolean;
}

/**
 * Writes what each task did as spans in the OpenTelemetry shape to local
 * files (requirements S13 and SEC11): one trace per task, a span per run
 * under it (a helper's run under the run that started it), and under each
 * run a span per model call and per tool call.
 *
 * Every line of `traces-YYYY-MM-DD.jsonl` is a complete OTLP/JSON document
 * with one span, so any OpenTelemetry tool can read the files as they are.
 * Files older than the owner's retention time are deleted.
 *
 * Sending is off unless the owner turned it on and named an address. When it
 * is on, the same spans are posted there in batches from a bounded queue. A
 * send that fails is logged and dropped: recording must never slow or break
 * the work it describes, so no caller ever waits for the network.
 *
 * NOT VERIFIED against a real OpenTelemetry collector in this build
 * environment; the sending is tested against a local stand-in only.
 */
export function createTraceRecorder(deps: TraceRecorderDeps): TraceRecorder {
  const runs = new Map<string, OpenRun>();
  const tasks = new Map<string, OpenTask>();
  let writes: Promise<void> = Promise.resolve();
  let dirReady = false;
  let prunedOn = '';
  const queue: TraceSpan[] = [];
  let exportTimer: ReturnType<typeof setTimeout> | null = null;
  let sending: Promise<void> = Promise.resolve();
  let droppedSinceLog = 0;

  const enabled = (): boolean => {
    try {
      return deps.settings().enabled;
    } catch {
      return false;
    }
  };

  const exportTarget = (): string | undefined => {
    try {
      const settings = deps.settings();
      return settings.enabled && settings.exportEnabled && deps.fetch !== undefined ? settings.otlpEndpoint : undefined;
    } catch {
      return undefined;
    }
  };

  const prune = async (today: string): Promise<void> => {
    if (prunedOn === today) return;
    prunedOn = today;
    const keepDays = deps.settings().retentionDays;
    const cutoff = Date.parse(`${today}T00:00:00Z`) - (keepDays - 1) * MS_PER_DAY;
    const names = await readdir(deps.dir).catch(() => [] as string[]);
    for (const name of names) {
      const day = FILE_RE.exec(name)?.[1];
      if (day === undefined) continue;
      const at = Date.parse(`${day}T00:00:00Z`);
      if (Number.isFinite(at) && at < cutoff) await rm(join(deps.dir, name), { force: true }).catch(() => undefined);
    }
  };

  const sendBatch = async (endpoint: string, batch: TraceSpan[]): Promise<void> => {
    const doFetch = deps.fetch;
    if (doFetch === undefined) return;
    try {
      const response = await doFetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(envelope(batch)),
        signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
        // The owner named one address; being sent on to another is not what they agreed to.
        redirect: 'error',
        credentials: 'omit',
      });
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok) deps.log(`traces were not accepted by the address they are sent to (status ${response.status}); ${batch.length} dropped`);
    } catch {
      // No detail from the error: it can quote the address, and an address can carry a key.
      deps.log(`traces could not be sent; ${batch.length} dropped`);
    }
  };

  const drain = (): void => {
    if (exportTimer !== null) clearTimeout(exportTimer);
    exportTimer = null;
    const endpoint = exportTarget();
    if (endpoint === undefined) {
      // Switched off while spans were waiting: they are not sent later either.
      queue.length = 0;
      return;
    }
    const batch = queue.splice(0, EXPORT_BATCH_MAX);
    if (batch.length === 0) return;
    sending = sending.then(() => sendBatch(endpoint, batch));
    if (queue.length > 0) scheduleExport();
  };

  const scheduleExport = (): void => {
    if (exportTimer !== null) return;
    exportTimer = setTimeout(drain, deps.exportDelayMs ?? EXPORT_DELAY_MS);
    exportTimer.unref();
  };

  const offer = (span: TraceSpan): void => {
    if (exportTarget() === undefined) return;
    queue.push(span);
    if (queue.length > EXPORT_QUEUE_MAX) {
      queue.splice(0, queue.length - EXPORT_QUEUE_MAX);
      droppedSinceLog += 1;
      if (droppedSinceLog === 1 || droppedSinceLog % 100 === 0) deps.log('traces are waiting to be sent faster than they can be; the oldest are dropped');
    }
    scheduleExport();
  };

  const write = (span: TraceSpan): void => {
    const day = new Date(span.endUnixMs).toISOString().slice(0, 10);
    const line = `${JSON.stringify(envelope([span]))}\n`;
    writes = writes
      .then(async () => {
        if (!dirReady) {
          await mkdir(deps.dir, { recursive: true });
          dirReady = true;
        }
        await prune(deps.now().toISOString().slice(0, 10));
        await appendFile(join(deps.dir, `traces-${day}.jsonl`), line, 'utf8');
      })
      .catch((err: unknown) => {
        dirReady = false;
        deps.log('a trace line could not be written', err);
      });
    offer(span);
  };

  const guarded = (what: string, work: () => void): void => {
    try {
      if (enabled()) work();
    } catch (err) {
      deps.log(`trace: ${what} could not be recorded`, err);
    }
  };

  const readAll = async (): Promise<TraceSpan[]> => {
    await writes;
    const names = (await readdir(deps.dir).catch(() => [] as string[])).filter((name) => FILE_RE.test(name)).sort().reverse();
    const byId = new Map<string, TraceSpan>();
    let budget = READ_MAX_BYTES;
    for (const name of names) {
      const file = join(deps.dir, name);
      const info = await stat(file).catch(() => null);
      if (info === null || info.size > budget) break;
      budget -= info.size;
      const text = await readFile(file, 'utf8').catch(() => '');
      for (const line of text.split('\n')) {
        if (line === '') continue;
        for (const span of spansOfLine(line)) {
          const key = `${span.traceId}:${span.spanId}`;
          const known = byId.get(key);
          if (known === undefined) byId.set(key, span);
          else {
            // A task that was continued later wrote its outer span again: the two are one span.
            known.startUnixMs = Math.min(known.startUnixMs, span.startUnixMs);
            known.endUnixMs = Math.max(known.endUnixMs, span.endUnixMs);
            if (span.status === 'error') known.status = 'error';
          }
        }
      }
    }
    return [...byId.values()];
  };

  const num = (value: AttributeValue | undefined): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  const str = (value: AttributeValue | undefined): string => (typeof value === 'string' ? value : '');

  return {
    runStarted(run) {
      guarded('the start of a run', () => {
        const startUnixMs = deps.now().getTime();
        const traceId = traceIdOf(run.taskId);
        let task = tasks.get(run.taskId);
        if (task === undefined) {
          task = { taskId: run.taskId, botId: run.botId, botName: nameOf(run.botName), kind: run.kind, startUnixMs, openRuns: 0, failed: false };
          tasks.set(run.taskId, task);
        }
        task.openRuns += 1;
        runs.set(run.id, {
          runId: run.id,
          taskId: run.taskId,
          traceId,
          spanId: spanIdOf('run', run.id),
          parentSpanId: run.parentId !== undefined ? spanIdOf('run', run.parentId) : spanIdOf('task', run.taskId),
          startUnixMs,
          name: run.kind === 'subagent' ? 'helper run' : 'run',
          attributes: {
            'waivebot.run.id': run.id,
            'waivebot.run.kind': run.kind,
            'waivebot.run.depth': run.depth,
            'waivebot.bot.id': run.botId,
            'waivebot.bot.name': nameOf(run.botName),
            'session.id': run.sessionId,
          },
        });
      });
    },

    runEnded(runId, outcome: FinishedRun['outcome']) {
      guarded('the end of a run', () => {
        const run = runs.get(runId);
        if (run === undefined) return;
        runs.delete(runId);
        const endUnixMs = Math.max(run.startUnixMs, deps.now().getTime());
        write({
          traceId: run.traceId,
          spanId: run.spanId,
          parentSpanId: run.parentSpanId,
          name: run.name,
          kind: 'run',
          startUnixMs: run.startUnixMs,
          endUnixMs,
          status: outcome === 'failed' ? 'error' : 'ok',
          attributes: { ...run.attributes, 'waivebot.run.outcome': outcome },
        });
        const task = tasks.get(run.taskId);
        if (task === undefined) return;
        task.openRuns -= 1;
        if (outcome === 'failed') task.failed = true;
        if (task.openRuns > 0) return;
        tasks.delete(run.taskId);
        write({
          traceId: run.traceId,
          spanId: spanIdOf('task', task.taskId),
          name: 'task',
          kind: 'task',
          startUnixMs: task.startUnixMs,
          endUnixMs,
          status: task.failed ? 'error' : 'ok',
          attributes: { 'waivebot.task.id': task.taskId, 'waivebot.bot.id': task.botId, 'waivebot.bot.name': task.botName, 'waivebot.run.kind': task.kind },
        });
      });
    },

    modelCall(e: UsageEvent & { durationMs?: number }) {
      guarded('a model call', () => {
        const parsed = Date.parse(e.at);
        const endUnixMs = Number.isFinite(parsed) ? parsed : deps.now().getTime();
        const duration = Number.isFinite(e.durationMs) && e.durationMs > 0 ? e.durationMs : 0;
        // The loop adds which model was asked for; the usage event itself only knows who answered.
        const asked = (e as { requestModel?: unknown }).requestModel;
        const attributes: Record<string, AttributeValue> = {
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': nameOf(e.provider),
          'gen_ai.request.model': nameOf(typeof asked === 'string' && asked !== '' ? asked : e.model),
          'gen_ai.response.model': nameOf(e.model),
          'gen_ai.usage.input_tokens': e.input,
          'gen_ai.usage.output_tokens': e.output,
          'gen_ai.response.finish_reason': e.outcome,
          'waivebot.model.role': e.role,
          'waivebot.duration_ms': Math.round(duration),
        };
        if (e.cachedInput !== undefined) attributes['gen_ai.usage.cached_input_tokens'] = e.cachedInput;
        if (e.reasoning !== undefined) attributes['gen_ai.usage.reasoning_tokens'] = e.reasoning;
        if (e.costUsd !== undefined && Number.isFinite(e.costUsd)) attributes['waivebot.cost_usd'] = e.costUsd;
        write({
          traceId: traceIdOf(e.taskId),
          spanId: spanIdOf('model', `${e.runId}\n${e.at}\n${endUnixMs}\n${e.input}\n${e.output}\n${Math.random()}`),
          parentSpanId: spanIdOf('run', e.runId),
          name: 'model call',
          kind: 'model-call',
          startUnixMs: endUnixMs - duration,
          endUnixMs,
          status: e.outcome === 'error' ? 'error' : 'ok',
          attributes,
        });
      });
    },

    toolCall(e: { runId: string; taskId: string; botId: string; name: string; status: ToolResultStatus; startedAtMs: number; durationMs: number }) {
      guarded('a tool call', () => {
        const duration = Number.isFinite(e.durationMs) && e.durationMs > 0 ? e.durationMs : 0;
        const start = Number.isFinite(e.startedAtMs) ? e.startedAtMs : deps.now().getTime() - duration;
        write({
          traceId: traceIdOf(e.taskId),
          spanId: spanIdOf('tool', `${e.runId}\n${e.name}\n${start}\n${Math.random()}`),
          parentSpanId: spanIdOf('run', e.runId),
          name: 'tool call',
          kind: 'tool-call',
          startUnixMs: start,
          endUnixMs: start + duration,
          status: e.status === 'ok' ? 'ok' : e.status === 'error' || e.status === 'timeout' ? 'error' : 'unset',
          attributes: {
            'gen_ai.tool.name': nameOf(e.name),
            'waivebot.tool.status': e.status,
            'waivebot.duration_ms': Math.round(duration),
            'waivebot.bot.id': e.botId,
          },
        });
      });
    },

    async list(limit) {
      const spans = await readAll().catch(() => [] as TraceSpan[]);
      const byTrace = new Map<string, TraceSpan[]>();
      for (const span of spans) {
        const list = byTrace.get(span.traceId);
        if (list === undefined) byTrace.set(span.traceId, [span]);
        else list.push(span);
      }
      const out: TraceSummary[] = [];
      for (const [traceId, list] of byTrace) {
        const root = list.find((span) => span.kind === 'task') ?? list.find((span) => span.kind === 'run');
        // A trace without its run yet (the task is still going) is listed once the run has ended.
        if (root === undefined) continue;
        const start = Math.min(...list.map((span) => span.startUnixMs));
        const end = Math.max(...list.map((span) => span.endUnixMs));
        const tokens = { input: 0, cached: 0, output: 0 };
        let cost: number | undefined;
        for (const span of list) {
          if (span.kind !== 'model-call') continue;
          tokens.input += num(span.attributes['gen_ai.usage.input_tokens']);
          tokens.cached += num(span.attributes['gen_ai.usage.cached_input_tokens']);
          tokens.output += num(span.attributes['gen_ai.usage.output_tokens']);
          const price = span.attributes['waivebot.cost_usd'];
          if (typeof price === 'number') cost = (cost ?? 0) + price;
        }
        const kind = str(root.attributes['waivebot.run.kind']);
        const botName = str(root.attributes['waivebot.bot.name']);
        const words = RUN_KIND_WORDS[kind as RunSummary['kind']] as string | undefined;
        out.push({
          traceId,
          taskId: str(root.attributes['waivebot.task.id']),
          botId: str(root.attributes['waivebot.bot.id']),
          // Made from the kind of work and the bot's name. What the owner typed is not in a trace, so it cannot be the title.
          title: [words ?? 'Task', botName].filter((part) => part !== '').join(' · '),
          startedAt: new Date(start).toISOString(),
          durationMs: Math.max(0, end - start),
          spans: list.length,
          tokens,
          ...(cost !== undefined ? { cost } : {}),
        });
      }
      out.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
      return out.slice(0, Math.max(0, Math.floor(limit)));
    },

    async read(traceId) {
      if (!/^[0-9a-f]{32}$/.test(traceId)) return [];
      const spans = await readAll().catch(() => [] as TraceSpan[]);
      return spans.filter((span) => span.traceId === traceId).sort((a, b) => a.startUnixMs - b.startUnixMs || a.endUnixMs - b.endUnixMs);
    },

    async spansSince(sinceUnixMs) {
      const spans = await readAll().catch(() => [] as TraceSpan[]);
      return spans.filter((span) => span.startUnixMs >= sinceUnixMs).sort((a, b) => a.startUnixMs - b.startUnixMs || a.endUnixMs - b.endUnixMs);
    },

    async flush() {
      await writes;
      if (exportTimer !== null) {
        clearTimeout(exportTimer);
        exportTimer = null;
      }
      // One last attempt for what is waiting; whatever is refused is dropped like any other.
      while (queue.length > 0 && exportTarget() !== undefined) drain();
      await sending;
    },
  };
}
