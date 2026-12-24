import type { FinishReason, ProviderError, ModelStreamEvent, ToolDefinition } from '../shared/events';
import type { HealthProblem, HealthReport, HealthProgress } from '../shared/models';
import type { SelfCheckRow } from '../shared/providersExtra';
import { MIN_AGENT_CONTEXT, MIN_LOCAL_CONTEXT } from '../shared/settings';
import { MAIN_MODEL_WORDS, ROLE_LABELS } from '../shared/ids';
import type { ModelRef, ModelRole, Settings } from '../shared/settings';
import { classifyThrown } from './errors';
import { estimateTextTokens } from './tokens';
import type { AdapterContext, ChatRequest, WireAdapter } from './types';

export interface HealthCheckDeps {
  adapter: WireAdapter;
  ctx: AdapterContext;
  /** Model id as the endpoint expects it (no provider prefix). */
  modelId: string;
  /** Context window when the caller already knows it (from detection or the model list). */
  knownContext?: number;
  /**
   * Asked once the model has answered, and only while the window is still unknown. A server that loads a model on
   * its first request (Ollama) can say only then how large the window is that it gave it: without this second
   * look, a model that was just downloaded would pass with a window far too small for a bot.
   */
  rereadContext?(): Promise<number | undefined>;
  /** How to enlarge the context on this particular runtime, shown when it is too small. */
  contextFix?: string;
  signal?: AbortSignal;
  /** Upper bound for the check once the model has started answering. Defaults to HEALTH_TIMEOUT_MS. */
  timeoutMs?: number;
  /**
   * How long the model may take to START answering the first question. A model server that was just started
   * loads the model on the first request, which for a large one takes minutes; a check that gave up after
   * seconds called a working model broken. Defaults to `timeoutMs` (no extra patience); the app passes
   * HEALTH_COLD_LOAD_MS for the first check of a model after it starts. Bounded either way, and `signal` ends it.
   */
  coldLoadMs?: number;
  /** After this long without a first word the check says the model may be loading. Defaults to HEALTH_LOADING_HINT_MS. */
  loadingHintMs?: number;
  /** Told where the check is, for the page to show while it waits. */
  onProgress?(progress: HealthProgress): void;
  /** Milliseconds clock, injectable for tests. Defaults to performance.now. */
  now?: () => number;
  /** The speed word shown for this model last time, so a figure inside measurement noise does not change it. */
  previousSpeed?: SpeedBand;
}

/** Tokens per second at or above which replies feel immediate. */
export const FAST_TOKENS_PER_SECOND = 20;
/** Below this a reply is slower than most people read. */
export const USABLE_TOKENS_PER_SECOND = 5;
export const HEALTH_TIMEOUT_MS = 30_000;
/** The longest a model is given to load before its first word: long, because a large model on a slow disk needs it, and bounded. */
export const HEALTH_COLD_LOAD_MS = 5 * 60_000;
export const HEALTH_LOADING_HINT_MS = 8000;
/**
 * Long enough to time: a one-word reply is a single token, which says how
 * long the model took to load and read the prompt but nothing about how fast
 * it writes.
 */
export const HEALTH_PROMPT = 'Count from 1 to 20. Reply with only the numbers, separated by spaces.';
/**
 * Generous on purpose: hidden reasoning counts against the cap on some
 * services, and a model that thinks before it speaks must still have room to
 * answer. The replies themselves stay a few dozen tokens.
 */
export const REPLY_MAX_TOKENS = 512;
export const TOOL_MAX_TOKENS = 1024;
/** Fewer chunks than this, or a shorter spread, is one network burst rather than a writing speed. */
const MIN_RATE_DELTAS = 4;
const MIN_DECODE_WINDOW_MS = 40;
/**
 * A reported output count this many times what was streamed includes work
 * that was never shown (hidden reasoning), which happened before the window
 * being timed.
 */
const HIDDEN_WORK_FACTOR = 4;

/** One required string argument: enough to tell a real call from a call with broken arguments. */
export const HEALTH_PROBE_TOOL: ToolDefinition = {
  name: 'echo',
  description: 'Repeats the given text back.',
  parameters: {
    type: 'object',
    properties: { text: { type: 'string', description: 'The text to repeat.' } },
    required: ['text'],
    additionalProperties: false,
  },
};
const TOOL_PROMPT = 'Call the echo tool with the text "ready". Do not answer in words.';

/**
 * How far past a band's edge a new measurement must land before the word
 * changes. The same idle machine measured 69 to 87 tokens a second across
 * five runs in a row, a spread of about a fifth that says nothing about the
 * model, so a difference of that size must not flip a label back and forth.
 */
export const SPEED_HYSTERESIS = 0.2;

export type SpeedBand = 'fast' | 'usable' | 'slow';

/**
 * The band for a writing speed. With `previous` (the band shown last time),
 * the label only changes when the new figure is clearly on the other side of
 * the edge, not merely inside measurement noise around it.
 */
export function classifySpeed(tokensPerSecond: number, previous?: SpeedBand): SpeedBand {
  const plain: SpeedBand =
    tokensPerSecond >= FAST_TOKENS_PER_SECOND ? 'fast' : tokensPerSecond >= USABLE_TOKENS_PER_SECOND ? 'usable' : 'slow';
  if (previous === undefined || previous === plain) return plain;
  const up = 1 + SPEED_HYSTERESIS;
  const down = 1 - SPEED_HYSTERESIS;
  switch (previous) {
    case 'fast':
      // Still fast unless clearly below the edge.
      if (tokensPerSecond >= FAST_TOKENS_PER_SECOND * down) return 'fast';
      return tokensPerSecond >= USABLE_TOKENS_PER_SECOND * down ? 'usable' : 'slow';
    case 'usable':
      if (tokensPerSecond >= FAST_TOKENS_PER_SECOND * up) return 'fast';
      if (tokensPerSecond < USABLE_TOKENS_PER_SECOND * down) return 'slow';
      return 'usable';
    case 'slow':
      if (tokensPerSecond >= FAST_TOKENS_PER_SECOND * up) return 'fast';
      return tokensPerSecond >= USABLE_TOKENS_PER_SECOND * up ? 'usable' : 'slow';
  }
}

interface RunResult {
  events: ModelStreamEvent[];
  /** Clock reading at each event, same index as `events`. */
  times: number[];
  started: number;
  ended: number;
  thrown?: ProviderError;
}

/** Collects one stream to its end. A stream that throws despite the adapter contract is recorded, not rethrown. */
async function run(deps: HealthCheckDeps, req: ChatRequest, signal: AbortSignal, now: () => number, onFirstEvent?: () => void): Promise<RunResult> {
  const result: RunResult = { events: [], times: [], started: now(), ended: 0 };
  try {
    for await (const event of deps.adapter.stream(deps.ctx, req, signal)) {
      if (result.events.length === 0) onFirstEvent?.();
      result.events.push(event);
      result.times.push(now());
      if (event.type === 'finish') break;
    }
  } catch (err) {
    result.thrown = classifyThrown(err);
  }
  result.ended = now();
  return result;
}

function errorOf(result: RunResult): ProviderError | undefined {
  for (const event of result.events) {
    if (event.type === 'error') return event.error;
  }
  return result.thrown;
}

function wasAborted(result: RunResult): boolean {
  return result.events.some((e) => e.type === 'finish' && e.reason === 'aborted');
}

/** Whether a failure of this kind still proves a server is there and answering. */
function provesReachable(error: ProviderError): boolean {
  return error.kind !== 'network' && error.kind !== 'timeout' && !(error.kind === 'unknown' && error.status === undefined);
}

/** "40 seconds", "5 minutes": how long was waited, for a sentence. */
function waitWords(ms: number): string {
  if (ms < 90_000) {
    const seconds = Math.max(1, Math.round(ms / 1000));
    return `${seconds} second${seconds === 1 ? '' : 's'}`;
  }
  const minutes = Math.round(ms / 60_000);
  return `${minutes} minutes`;
}

/** `loadWaitMs` is set when the check waited, with extra patience, for a model that never said a first word. */
function timeoutProblem(loadWaitMs?: number): HealthProblem {
  if (loadWaitMs !== undefined) {
    return {
      code: 'timeout',
      message: `The model did not start answering within ${waitWords(loadWaitMs)}.`,
      fix: 'A model that takes this long to load is too large for this computer, or its server is stuck. Look at the model server\'s own window for what it is doing, or choose a smaller model.',
    };
  }
  return {
    code: 'timeout',
    message: 'The model took too long to answer.',
    fix: 'If the model is still loading, wait a minute and check again. If it is always this slow, choose a smaller model.',
  };
}

function problemFor(error: ProviderError, deps: HealthCheckDeps): HealthProblem {
  const { config } = deps.ctx;
  switch (error.kind) {
    case 'auth':
      return config.auth === 'none'
        ? {
            code: 'auth',
            message: `${config.label} asked for a key, but none is set up for it.`,
            fix: 'Open Settings, add the key for this provider, then check again.',
          }
        : {
            code: 'auth',
            message: `${config.label} did not accept the key.`,
            fix: 'Open Settings and paste the key again. Make sure all of it was copied and that it has not been cancelled.',
          };
    case 'network':
      return config.local
        ? {
            code: 'unreachable',
            message: `waivebot could not reach ${config.label}.`,
            fix: 'Check that the model server is running, then check again. If it runs on another computer, make sure that computer is on and on the same network.',
          }
        : {
            code: 'unreachable',
            message: `waivebot could not reach ${config.label}.`,
            fix: 'Check your internet connection, then check again.',
          };
    case 'timeout':
      return timeoutProblem();
    case 'model_not_found':
      return {
        code: 'model-not-found',
        message: `${config.label} does not have a model called "${deps.modelId}".`,
        fix: config.local
          ? 'Download or load this model on the model server, or pick another model from the list.'
          : 'Pick another model from the list.',
      };
    case 'billing':
      return {
        code: 'billing',
        message: `The account for ${config.label} has no credit left.`,
        fix: 'Add credit on the provider’s website, then check again.',
      };
    case 'rate_limit':
      return {
        code: 'rate-limit',
        message: `${config.label} is receiving too many requests right now.`,
        fix: 'Wait a minute, then check again.',
      };
    case 'overloaded':
      return {
        code: 'overloaded',
        message: `${config.label} is busy or had a problem of its own.`,
        fix: config.local
          ? 'Check that the model has finished loading and the computer has enough free memory, then check again.'
          : 'Wait a minute, then check again.',
      };
    case 'server_error':
      return {
        code: 'server-error',
        message: `${config.label} reported an error of its own${error.serverSaid !== undefined ? `: ${error.serverSaid}` : ''}.`,
        fix: "Checking again is unlikely to help. Look at the model server's log, or choose another model.",
      };
    case 'context_overflow':
      return {
        code: 'context-too-small',
        message: 'The model could not fit even a short message in its memory.',
        fix: deps.contextFix ?? 'Load the model with a larger context length, or choose another model.',
      };
    case 'refusal':
      return {
        code: 'refusal',
        message: 'The model declined to answer a simple test message.',
        fix: 'Check again. If it keeps happening, choose another model.',
      };
    case 'bad_request':
      return {
        code: 'bad-request',
        message: `${config.label} did not understand the test message.`,
        fix: 'Check the provider type and address in Settings, or choose another model.',
      };
    default:
      return {
        code: 'unknown',
        message: `Something went wrong while talking to ${config.label}.`,
        fix: 'Check again. If it keeps happening, restart the model server or choose another model.',
      };
  }
}

function replyText(events: ModelStreamEvent[]): string {
  let text = '';
  for (const event of events) {
    if (event.type === 'text-delta' || event.type === 'reasoning-delta') text += event.text;
  }
  return text;
}

function textLength(events: ModelStreamEvent[]): number {
  let chars = 0;
  for (const event of events) {
    if (event.type === 'text-delta' || event.type === 'reasoning-delta') chars += event.text.length;
  }
  return chars;
}

/**
 * Fills ttftMs, tokensPerSecond and speed from one finished reply.
 *
 * Speed is the writing rate between the first and last streamed chunk, so the
 * time a model spends loading or reading the prompt (reported as ttftMs) does
 * not decide the word. When the reply arrived in one burst there is no such
 * window; the whole-reply time then gives a rate the model is at least as
 * fast as, which can confirm "fast" or "usable" but never prove "slow".
 */
function measure(result: RunResult, report: HealthReport, previous?: SpeedBand): void {
  const tokenTimes: number[] = [];
  result.events.forEach((event, i) => {
    const at = result.times[i];
    if (at !== undefined && (event.type === 'text-delta' || event.type === 'reasoning-delta') && event.text.length > 0) {
      tokenTimes.push(at);
    }
  });
  const first = tokenTimes[0];
  const last = tokenTimes[tokenTimes.length - 1];
  if (first === undefined || last === undefined) return;
  report.ttftMs = Math.max(0, Math.round(first - result.started));

  let reported: number | undefined;
  for (const event of result.events) {
    if (event.type === 'usage' && event.output > 0) reported = event.output;
  }
  const deltas = tokenTimes.length;
  const streamed = Math.max(deltas, estimateTextTokens(replyText(result.events)));
  const tokens = reported !== undefined && reported <= streamed * HIDDEN_WORK_FACTOR ? reported : streamed;

  const decodeMs = last - first;
  if (deltas >= MIN_RATE_DELTAS && decodeMs >= MIN_DECODE_WINDOW_MS) {
    // The first chunk marks the start of the window, so its share was not produced inside it.
    const rate = ((tokens * (deltas - 1)) / deltas / decodeMs) * 1000;
    report.tokensPerSecond = Math.round(rate * 10) / 10;
    report.speed = classifySpeed(rate, previous);
    return;
  }
  const totalMs = result.ended - result.started;
  if (totalMs <= 0) return;
  const atLeast = (tokens / totalMs) * 1000;
  if (atLeast >= USABLE_TOKENS_PER_SECOND) report.speed = classifySpeed(atLeast, previous);
}

function finishReason(result: RunResult): FinishReason | undefined {
  for (const event of result.events) {
    if (event.type === 'finish') return event.reason;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A tool call written out as text: the call tags a chat template uses, or the
 * bare JSON of a call naming the probe tool. It means the model knows how to
 * call tools and the server did not turn its output into a call, which is a
 * server setting, not a weak model.
 */
const CALL_AS_TEXT: readonly RegExp[] = [
  /<tool_call>/i,
  /<function=/i,
  /<\|tool_call\|>|\[TOOL_CALLS\]|<\|python_tag\|>/,
  /"name"\s*:\s*"echo"/,
  /\becho\s*\(\s*(?:text\s*=\s*)?["']ready["']\s*\)/,
];

export function looksLikeToolCallText(text: string): boolean {
  return CALL_AS_TEXT.some((pattern) => pattern.test(text));
}

/** What to change on the server when tool calls come back as text. */
export function toolTemplateFix(config: Pick<AdapterContext['config'], 'preset' | 'local'>): string {
  switch (config.preset) {
    case 'llamacpp':
      return 'Restart llama-server with the --jinja option so that it uses the model\u2019s own template for tool calls, then check again.';
    case 'vllm':
      return 'Restart vLLM with --enable-auto-tool-choice and the --tool-call-parser that matches this model, then check again.';
    case 'ollama':
    case 'lmstudio':
      return 'Choose a model that this app marks as able to use tools, or update the model server and download the model again.';
    default:
      return config.local
        ? 'Turn on tool calling on the model server (llama-server: --jinja; vLLM: --enable-auto-tool-choice with a --tool-call-parser for this model), then check again.'
        : 'Choose a model that supports tool use.';
  }
}

function judgeToolProbe(result: RunResult): 'yes' | 'no' | 'unknown' | 'as-text' {
  const calls = result.events.filter((e) => e.type === 'tool-call-end');
  const wellFormed = calls.some(
    (c) => c.name === HEALTH_PROBE_TOOL.name && c.argsError === undefined && isRecord(c.args) && typeof c.args['text'] === 'string',
  );
  if (wellFormed) return 'yes';
  // A call with the wrong name or unreadable arguments is an answer too: the model tried and could not.
  if (calls.length > 0) return 'no';
  const error = errorOf(result);
  if (error) {
    // The same server just accepted a plain message, so rejecting this one is about the tools.
    return error.kind === 'bad_request' ? 'no' : 'unknown';
  }
  if (wasAborted(result)) return 'unknown';
  const reason = finishReason(result);
  // Cut off by the token cap: the model may have been about to call the tool.
  if (reason === undefined || reason === 'length') return 'unknown';
  // Only "no" when the model chose to answer in words. Thinking and then
  // stopping with nothing said shows neither that it can nor that it cannot.
  const said = result.events.map((e) => (e.type === 'text-delta' ? e.text : '')).join('');
  if (looksLikeToolCallText(said)) return 'as-text';
  return said.trim() !== '' ? 'no' : 'unknown';
}

function contextProblem(context: number, fix: string | undefined): HealthProblem {
  return {
    code: 'context-too-small',
    message:
      context < MIN_LOCAL_CONTEXT
        ? // Below the least the careful way of working can use: say that tools will not work, not merely that long tasks suffer.
          `This model can keep about ${context.toLocaleString('en-US')} tokens in mind at once. ` +
          `That is too little for a bot that uses tools: it needs at least ${MIN_LOCAL_CONTEXT.toLocaleString('en-US')}, ` +
          `and ${MIN_AGENT_CONTEXT.toLocaleString('en-US')} or more for longer tasks. Until then it can only answer in words.`
        : `This model can keep about ${context.toLocaleString('en-US')} tokens in mind at once. ` +
          `Longer tasks need at least ${MIN_AGENT_CONTEXT.toLocaleString('en-US')}, so it may lose track of them.`,
    fix: fix ?? 'Load the model with a larger context length, or choose a model with a larger one.',
  };
}

/**
 * Sends a short real prompt and reports, in terms a non-technical user can
 * act on, whether the model answers, how fast, how much it can remember and
 * whether it can use tools. Never rejects: every failure becomes an entry in
 * `problems` with a fix where one exists.
 *
 * `ok` means the model can be chatted with. A small context or missing tool
 * use is listed in `problems` but leaves `ok` true: the model still works,
 * just not for everything.
 */
export async function checkModelHealth(deps: HealthCheckDeps): Promise<HealthReport> {
  const now = deps.now ?? (() => performance.now());
  const report: HealthReport = { ok: false, reachable: false, toolCalls: 'unknown', problems: [] };

  const noteContext = (context: number | undefined): void => {
    if (context === undefined) return;
    report.contextLength = context;
    report.contextOk = context >= MIN_AGENT_CONTEXT;
  };
  noteContext(deps.knownContext);

  const deadline = new AbortController();
  let timedOut = false;
  const answerMs = deps.timeoutMs ?? HEALTH_TIMEOUT_MS;
  // Two clocks. Until the model's first word: the patience for a model that is still loading. From then on: the
  // ordinary limit for the check itself, counted from that first word, so a slow start does not eat the test's time.
  const firstWordMs = Math.max(answerMs, deps.coldLoadMs ?? answerMs);
  // Only where extra patience was given is its running out worth a sentence of its own.
  let waitedForFirstWord: number | undefined = firstWordMs > answerMs ? firstWordMs : undefined;
  const expire = (): void => {
    timedOut = true;
    deadline.abort();
  };
  let timer = setTimeout(expire, firstWordMs);
  const progress = (phase: HealthProgress['phase']): void => {
    try {
      deps.onProgress?.({ phase, maxWaitMs: firstWordMs });
    } catch {
      /* What the page shows never decides the check. */
    }
  };
  const hint = setTimeout(() => progress('loading'), deps.loadingHintMs ?? HEALTH_LOADING_HINT_MS);
  const onFirstWord = (): void => {
    // What an adapter sends after it was stopped ("aborted") is not the model starting to answer.
    if (deadline.signal.aborted) return;
    clearTimeout(hint);
    clearTimeout(timer);
    waitedForFirstWord = undefined;
    timer = setTimeout(expire, answerMs);
    progress('answering');
  };
  const onAbort = (): void => deadline.abort();
  deps.signal?.addEventListener('abort', onAbort, { once: true });
  if (deps.signal?.aborted === true) deadline.abort();

  const stopped = (): HealthProblem =>
    timedOut
      ? timeoutProblem(waitedForFirstWord)
      : { code: 'cancelled', message: 'The check was stopped before it finished.', fix: 'Check again.' };

  try {
    progress('waiting');
    const reply = await run(
      deps,
      {
        model: deps.modelId,
        messages: [{ role: 'user', content: HEALTH_PROMPT }],
        // No sampling settings: some hosted models reject anything but their defaults.
        maxOutputTokens: REPLY_MAX_TOKENS,
      },
      deadline.signal,
      now,
      onFirstWord,
    );

    const gotText = textLength(reply.events) > 0;
    const replyError = errorOf(reply);
    if (deadline.signal.aborted || wasAborted(reply)) {
      // Something streamed before the cut-off, so the server is there; it is just too slow.
      report.reachable = gotText;
      report.problems.push(stopped());
    } else if (replyError) {
      report.reachable = gotText || provesReachable(replyError);
      report.problems.push(problemFor(replyError, deps));
    } else if (!gotText && finishReason(reply) === 'length') {
      // The provider accepted the key, the model and the message, and the
      // model was working when the cap cut it off (reasoning that is not
      // streamed counts against the cap). That is not a broken model.
      report.reachable = true;
      report.ok = true;
      report.problems.push({
        code: 'reply-cut-short',
        message: 'The model was still thinking when the short test ended, so its speed could not be measured.',
        fix: 'Nothing to fix. Send it a message to see how it answers.',
      });
    } else if (!gotText) {
      report.reachable = true;
      report.problems.push({
        code: 'empty-reply',
        message: 'The model answered, but with nothing in the reply.',
        fix: 'Check again. If it keeps happening, choose another model.',
      });
    } else {
      report.reachable = true;
      report.ok = true;
      measure(reply, report, deps.previousSpeed);
    }

    if (report.ok) {
      if (report.contextLength === undefined) noteContext(await deps.rereadContext?.().catch(() => undefined));
      progress('tools');
      const probe = await run(
        deps,
        {
          model: deps.modelId,
          messages: [{ role: 'user', content: TOOL_PROMPT }],
          tools: [HEALTH_PROBE_TOOL],
          toolChoice: 'auto',
          maxOutputTokens: TOOL_MAX_TOKENS,
        },
        deadline.signal,
        now,
      );
      const verdict = deadline.signal.aborted ? 'unknown' : judgeToolProbe(probe);
      report.toolCalls = verdict === 'as-text' ? 'no' : verdict;
      if (verdict === 'as-text') {
        report.problems.push({
          code: 'tool-calls-as-text',
          message: 'This model tried to use a tool, but the model server passed the attempt on as plain text, so tools will not work yet.',
          fix: toolTemplateFix(deps.ctx.config),
        });
      } else if (report.toolCalls === 'no') {
        report.problems.push({
          code: 'no-tool-calls',
          message: 'This model can chat but cannot use tools.',
          fix: 'Choose a model trained for tool use.',
        });
      } else if (report.toolCalls === 'unknown') {
        report.problems.push({
          code: 'tool-check-incomplete',
          message: 'waivebot could not find out whether this model can use tools.',
          fix: 'Check again in a moment.',
        });
      }
    }
  } catch (err) {
    report.problems.push(problemFor(classifyThrown(err), deps));
  } finally {
    clearTimeout(timer);
    clearTimeout(hint);
    deps.signal?.removeEventListener('abort', onAbort);
    // Releases anything a misbehaving adapter left running.
    deadline.abort();
  }

  if (report.contextOk === false && report.contextLength !== undefined) report.problems.push(contextProblem(report.contextLength, deps.contextFix));
  return report;
}

export interface SelfCheckDeps {
  settings: Settings;
  /** Runs the ordinary health check for one model. */
  checkModel(ref: ModelRef, signal: AbortSignal): Promise<HealthReport>;
  /** Rows contributed by other subsystems (the command runner today; search, mail and the browser later). */
  extra?: (() => Promise<SelfCheckRow>)[];
  signal: AbortSignal;
}

const ROLES: readonly ModelRole[] = ['main', 'planner', 'fast', 'vision'];

function rowFor(role: ModelRole, ref: ModelRef, report: HealthReport): SelfCheckRow {
  const base = { service: `role:${role}`, label: ROLE_LABELS[role] };
  if (report.ok) {
    const speed = report.speed === undefined ? '' : report.speed === 'fast' ? ' It answers quickly.' : report.speed === 'usable' ? ' It answers at a readable pace.' : ' It answers slowly.';
    // A model that works but has a limit worth knowing still passes; the limit is said.
    const note = report.problems[0];
    return {
      ...base,
      state: 'pass',
      detail: `${ref} answered.${speed}${note ? ` ${note.message}` : ''}`,
      ...(note?.fix !== undefined ? { fix: note.fix } : {}),
    };
  }
  const problem = report.problems[0];
  return {
    ...base,
    state: 'fail',
    detail: problem?.message ?? `${ref} did not answer.`,
    ...(problem?.fix !== undefined ? { fix: problem.fix } : {}),
  };
}

/**
 * One live call per configured service, as a pass / fail / skip table. Never rejects.
 *
 * It exists because a part that quietly stopped working is otherwise found
 * by accident, weeks later: each row is a real call made now, not a setting
 * read back. A role with no model of its own is a skip, not a pass; roles
 * that share a model share one call.
 */
export async function runSelfCheck(deps: SelfCheckDeps): Promise<SelfCheckRow[]> {
  const checks = new Map<ModelRef, Promise<HealthReport>>();
  const check = (ref: ModelRef): Promise<HealthReport> => {
    let pending = checks.get(ref);
    if (pending === undefined) {
      pending = Promise.resolve()
        .then(() => deps.checkModel(ref, deps.signal))
        .catch(
          (err: unknown): HealthReport => ({
            ok: false,
            reachable: false,
            problems: [{ code: 'unknown', message: `The check could not be run: ${classifyThrown(err).message}`, fix: 'Check again.' }],
          }),
        );
      checks.set(ref, pending);
    }
    return pending;
  };

  const roleRows = ROLES.map(async (role): Promise<SelfCheckRow> => {
    const ref = deps.settings.roles[role];
    if (ref === undefined) {
      const base = { service: `role:${role}`, label: ROLE_LABELS[role], state: 'skip' as const };
      if (role === 'main') return { ...base, detail: 'No everyday model has been chosen yet.', fix: 'Choose a model at the top of the chat.' };
      // With no everyday model there is nothing for the role to fall back on; that is said by the first row.
      if (deps.settings.roles.main === undefined) return { ...base, detail: 'Not set. It will use the everyday model once one is chosen.' };
      return { ...base, detail: `It has no model of its own, so ${MAIN_MODEL_WORDS} does this work. Nothing needs setting up.`, inherits: true };
    }
    if (deps.signal.aborted) {
      return { service: `role:${role}`, label: ROLE_LABELS[role], state: 'skip', detail: 'The check was stopped before this was tried.' };
    }
    return rowFor(role, ref, await check(ref));
  });

  const extraRows = (deps.extra ?? []).map(async (make, i): Promise<SelfCheckRow> => {
    try {
      return await make();
    } catch (err) {
      return { service: `extra:${String(i)}`, label: 'Other check', state: 'fail', detail: `The check could not be run: ${classifyThrown(err).message}` };
    }
  });
  return Promise.all([...roleRows, ...extraRows]);
}

/**
 * A health check that remembers the speed word it last gave each provider and model, and hands it to the next
 * check as `previousSpeed` (P-045). Without the memory the 20 % band is never applied: the running app would
 * judge every measurement against the bare thresholds, and 19.9 then 20.1 tokens a second would change the word.
 * The memory lives as long as its owner (the agent host), keyed by provider, address and model.
 */
export function createHealthChecker(check: (deps: HealthCheckDeps) => Promise<HealthReport> = checkModelHealth): (deps: HealthCheckDeps) => Promise<HealthReport> {
  const lastSpeed = new Map<string, SpeedBand>();
  return async (deps) => {
    const key = `${deps.ctx.config.id}\n${deps.ctx.config.baseUrl}\n${deps.modelId}`;
    const previous = deps.previousSpeed ?? lastSpeed.get(key);
    const report = await check({ ...deps, ...(previous !== undefined ? { previousSpeed: previous } : {}) });
    if (report.speed !== undefined) lastSpeed.set(key, report.speed);
    return report;
  };
}
