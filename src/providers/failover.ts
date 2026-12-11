import type { ProviderError, ProviderErrorKind, StreamEvent } from '../shared/events';
import type { AdapterKind, LearnedCompat, ModelRef, ModelRole, ProviderConfig } from '../shared/settings';
import { buildOpenAiChatBody } from './adapters/openaiChat';
import { RUNAWAY_PREFIX } from './assembly';
import { alreadyLearned, learnFromError, mergeLearned, sentKeysOf } from './compatLearning';
import { DEFAULT_RETRY, isRetryable, retryCap, retryDelay, sleepCancellable } from './retry';
import type { RetryPolicy } from './retry';
import { timeoutsFor, watchedStream } from './streamWatch';
import type { StreamTimeouts } from './streamWatch';
import { REAL_TIMERS } from './types';
import type { ChatRequest, Timers, WireAdapter } from './types';

/** One place a model call can go: a model on a provider, with one of that provider's credentials. */
export interface Candidate {
  ref: ModelRef;
  provider: ProviderConfig;
  modelId: string;
  /** Vault key of the credential: the provider id or one of its extraKeyIds. */
  keyId: string;
}

export interface CompletionPlan {
  /** Tried in order. Never empty. */
  candidates: Candidate[];
  /** The user chose the model by hand: only its own credentials are tried, no other model. */
  pinned: boolean;
  role: ModelRole;
}

/**
 * Cooldown state per candidate key ("providerId/modelId#keyId"). One
 * instance per host, shared read-mostly: recording a failure never changes
 * what a call already in flight is using.
 */
export interface ProviderHealth {
  isCooling(key: string, now: number): boolean;
  recordFailure(key: string, error: ProviderError, now: number): void;
  recordSuccess(key: string): void;
  snapshot(): Record<string, { failures: number; coolUntil?: number; lastKind?: ProviderErrorKind }>;
}

export function candidateKey(candidate: Candidate): string {
  return `${candidate.ref}#${candidate.keyId}`;
}

/** How long a candidate is left alone after its n-th failure in a row: 30 s, 1 min, 2 min, 4 min, then 5 min. */
export const COOLDOWN_BASE_MS = 30_000;
export const COOLDOWN_CAP_MS = 5 * 60_000;
/** An empty balance does not refill in half a minute. */
export const BILLING_COOLDOWN_MS = 10 * 60_000;
/** The longest a server's own Retry-After can keep a candidate out. */
const RETRY_AFTER_COOLDOWN_CAP_MS = 10 * 60_000;

/** Failures that say the request was wrong, not the server: they tell nothing about the candidate's health. */
const NOT_THE_SERVERS_FAULT: ReadonlySet<ProviderErrorKind> = new Set(['bad_request', 'context_overflow', 'refusal']);

/**
 * The one long-lived table of cooldowns. It has to outlive a request: a
 * table rebuilt per call forgets every failure before the next call could
 * use it, and cooldown then never takes effect.
 */
export function createProviderHealth(): ProviderHealth {
  const table = new Map<string, { failures: number; coolUntil?: number; lastKind?: ProviderErrorKind }>();
  return {
    isCooling(key, now) {
      const entry = table.get(key);
      return entry?.coolUntil !== undefined && now < entry.coolUntil;
    },
    recordFailure(key, error, now) {
      if (NOT_THE_SERVERS_FAULT.has(error.kind)) return;
      const entry = table.get(key) ?? { failures: 0 };
      entry.failures += 1;
      entry.lastKind = error.kind;
      let cool: number;
      if (error.retryAfterMs !== undefined) {
        // The server said how long. Its number beats any guess.
        cool = Math.min(error.retryAfterMs, RETRY_AFTER_COOLDOWN_CAP_MS);
      } else if (error.kind === 'billing') {
        cool = BILLING_COOLDOWN_MS;
      } else {
        cool = Math.min(COOLDOWN_BASE_MS * 2 ** (entry.failures - 1), COOLDOWN_CAP_MS);
      }
      entry.coolUntil = now + cool;
      table.set(key, entry);
    },
    recordSuccess(key) {
      table.delete(key);
    },
    snapshot() {
      const out: Record<string, { failures: number; coolUntil?: number; lastKind?: ProviderErrorKind }> = {};
      for (const [key, entry] of table) out[key] = { ...entry };
      return out;
    },
  };
}

const ACTIONS: Readonly<Record<ProviderErrorKind, 'retry-same' | 'advance' | 'fail'>> = {
  // Another key or another model may well work; waiting on this one will not.
  auth: 'advance',
  billing: 'advance',
  model_not_found: 'advance',
  unknown: 'advance',
  // Passing trouble: go on to the next candidate now, and come back to this one after a pause.
  rate_limit: 'retry-same',
  overloaded: 'retry-same',
  // The server's own fault: a backup model may well answer, and this one is asked once more at most (see retryDelay).
  server_error: 'retry-same',
  timeout: 'retry-same',
  network: 'retry-same',
  // The request itself is at fault. The same body is refused the same way everywhere.
  bad_request: 'fail',
  refusal: 'fail',
  context_overflow: 'fail',
};

/**
 * What an error class means for the plan. 'retry-same': wait and call the
 * same candidate again. 'advance': move to the next candidate. 'fail': stop;
 * no other candidate would do better. `bad_request` and `context_overflow`
 * always 'fail': the request itself is wrong, and sending it elsewhere only
 * spends money.
 */
export function failoverAction(kind: ProviderErrorKind): 'retry-same' | 'advance' | 'fail' {
  return ACTIONS[kind];
}

export interface CompletionDeps {
  getAdapter(kind: AdapterKind): WireAdapter;
  /** The candidate's secret from the vault, or null. Asked per attempt and never kept. */
  resolveSecret(candidate: Candidate): Promise<string | null>;
  health: ProviderHealth;
  timers?: Timers;
  random?: () => number;
  /** Epoch milliseconds. */
  now?: () => number;
  retry?: RetryPolicy;
  /** Test builds only. */
  timeoutOverride?: Partial<StreamTimeouts> & { wallClockMs?: number };
  /** Called when a refusal taught something about a model's server; the caller reports it to the main process. */
  onLearned?(providerId: string, modelId: string, learned: LearnedCompat): void;
  /**
   * The `fetch` this candidate's request is made with. Lets the caller send
   * a hosted provider's request through the main process, which attaches the
   * real credential at the network boundary; `resolveSecret` then returns a
   * handle that is useless anywhere else. Undefined means the ordinary fetch.
   */
  fetchFor?(candidate: Candidate): typeof fetch | undefined;
  log?: (message: string, err?: unknown) => void;
}

/** After output started, the same candidate is asked again this many times, pausing 1 s then 2 s. */
export const MIDSTREAM_RETRIES = 2;
const MIDSTREAM_PAUSE_MS = 1_000;
/** One request can teach several things (two unsupported fields); a server that keeps finding new ones is cut off here. */
const MAX_LESSONS_PER_CALL = 6;

function seconds(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  return s === 1 ? '1 second' : `${String(s)} seconds`;
}

/** What went wrong, for the person waiting. Harness text: never model text, and no company names. */
function reasonText(error: ProviderError): string {
  const code = error.status !== undefined ? ` (${String(error.status)})` : '';
  switch (error.kind) {
    case 'overloaded':
      return `The model server is busy${code}.`;
    case 'server_error':
      return `The model server reported an error${code}.`;
    case 'rate_limit':
      return `The model server asked to slow down${code}.`;
    case 'timeout':
      return 'The model server took too long to answer.';
    case 'network':
      return 'The connection to the model server was lost.';
    case 'auth':
      return `The model server did not accept the key${code}.`;
    case 'billing':
      return 'The account for this model has no credit left.';
    case 'model_not_found':
      return 'The model server does not have this model.';
    default:
      return 'The model server had a problem.';
  }
}

function scrub(error: ProviderError, secret: string | null): ProviderError {
  if (secret === null || secret.length < 4) return error;
  const clean = (text: string): string => (text.includes(secret) ? text.split(secret).join('[key removed]') : text);
  const said = error.serverSaid;
  if (!error.message.includes(secret) && !(said?.includes(secret) ?? false)) return error;
  // The short name of a server fault is shown too, so it is cleaned with the message it was taken from.
  return { ...error, message: clean(error.message), ...(said !== undefined ? { serverSaid: clean(said) } : {}) };
}

type AttemptResult =
  | { outcome: 'finished' }
  | { outcome: 'aborted' }
  | { outcome: 'failed'; error: ProviderError; outputStarted: boolean; textChars: number; body?: Record<string, unknown> };

/**
 * The one path every model call takes. Composes the watchdogs, a fresh
 * assembler per attempt, failover before any output, retry with back-off, a
 * re-send after a mid-stream failure, and compatibility learning.
 *
 * Emits `start` once per attempt that reaches a server (naming who answers),
 * `status` for retries and failover, `text-retract` before re-sending a call
 * whose text was already shown, and exactly one `finish` last. Never throws.
 * Secrets are scrubbed from every error message.
 *
 * Order of remedies: failover first, retry second. Trying the next candidate
 * costs nothing, so a busy first choice never makes the caller wait; only
 * when every candidate has refused, and at least one for a passing reason,
 * does the call pause and go round again. On a single endpoint that second
 * round is the only retry there is.
 *
 * Failover happens only before the first event of an attempt was passed on.
 * Once output has reached the caller, another candidate would splice two
 * answers together, so the partial answer is retracted and the same
 * candidate is asked again.
 *
 * The `start` event carries an empty `turnId`: this layer does not know the
 * turn, and the caller stamps it.
 */
export async function* streamCompletion(
  deps: CompletionDeps,
  plan: CompletionPlan,
  req: ChatRequest,
  signal: AbortSignal,
): AsyncGenerator<StreamEvent, void, undefined> {
  const timers = deps.timers ?? REAL_TIMERS;
  const now = deps.now ?? (() => timers.now());
  const policy = deps.retry ?? DEFAULT_RETRY;
  const log = deps.log ?? (() => undefined);
  const first = plan.candidates[0];
  if (first === undefined) {
    yield { type: 'error', error: { kind: 'bad_request', message: 'No model is set up for this.' } };
    yield { type: 'finish', reason: 'error' };
    return;
  }
  // The user chose this model by hand: its other keys may be tried, another model never.
  const order = plan.pinned ? plan.candidates.filter((c) => c.ref === first.ref) : plan.candidates;
  if (req.maxOutputTokens === undefined) {
    // A request without a cap lets a server write its whole window, or stop at its own small default.
    log('model call without maxOutputTokens: the caller should always set a reply cap');
  }

  /** What this call learned about each model's server. Local on purpose: no other caller's request changes under it. */
  const learnedHere = new Map<string, LearnedCompat>();
  let attemptNo = 0;
  let midstreamRetries = 0;
  let lessons = 0;
  let round = 0;

  const attempt = async function* (candidate: Candidate): AsyncGenerator<StreamEvent, AttemptResult, undefined> {
    attemptNo += 1;
    let secret: string | null = null;
    try {
      secret = await deps.resolveSecret(candidate);
    } catch (err) {
      log('could not read the key for a model call', err);
    }
    if (signal.aborted) return { outcome: 'aborted' };
    if (candidate.provider.auth !== 'none' && (secret === null || secret === '')) {
      return {
        outcome: 'failed',
        error: { kind: 'auth', message: `No API key is saved for ${candidate.provider.label}. Add the key in Settings, then try again.` },
        outputStarted: false,
        textChars: 0,
      };
    }
    const learnedKey = `${candidate.provider.id}/${candidate.modelId}`;
    const extra = learnedHere.get(learnedKey);
    const provider: ProviderConfig =
      extra === undefined
        ? candidate.provider
        : {
            ...candidate.provider,
            learned: { ...candidate.provider.learned, [candidate.modelId]: mergeLearned(candidate.provider.learned?.[candidate.modelId], extra) },
          };
    const via = deps.fetchFor?.(candidate);
    const ctx = { config: provider, apiKey: secret, ...(via !== undefined ? { fetch: via } : {}) };
    const request: ChatRequest = { ...req, model: candidate.modelId };
    const adapter = deps.getAdapter(provider.adapter);
    const { wallClockMs, ...streamOverride } = deps.timeoutOverride ?? {};
    // A fresh stream, and with it a fresh assembler, for every attempt.
    const stream = watchedStream((inner) => adapter.stream(ctx, request, inner), timeoutsFor(provider, streamOverride), {
      signal,
      timers,
      ...(wallClockMs !== undefined ? { wallClockMs } : {}),
    });

    let started = false;
    let textChars = 0;
    let error: ProviderError | undefined;
    for await (const event of stream) {
      if (event.type === 'start') continue;
      // An adapter's keep-alive while it holds text back (P-008): it has reset the watchdog and carries nothing.
      if (event.type === 'reasoning-delta' && event.text === '') continue;
      if (event.type === 'error') {
        // Held back: whether the caller sees it depends on what can still be done about it.
        error = scrub(event.error, secret);
        continue;
      }
      if (event.type === 'finish') {
        if (event.reason === 'aborted') return { outcome: 'aborted' };
        if (event.reason === 'error' || error !== undefined) break;
        if (!started) {
          yield { type: 'start', turnId: '', provider: provider.id, model: candidate.modelId, requested: first.ref, attempt: attemptNo };
        }
        // Credited at the finish, not at the first token: a server that starts and then dies must not look healthy.
        deps.health.recordSuccess(candidateKey(candidate));
        yield event;
        return { outcome: 'finished' };
      }
      if (!started) {
        started = true;
        yield { type: 'start', turnId: '', provider: provider.id, model: candidate.modelId, requested: first.ref, attempt: attemptNo };
      }
      if (event.type === 'text-delta') textChars += event.text.length;
      yield event;
    }
    if (signal.aborted) return { outcome: 'aborted' };
    const failure = error ?? { kind: 'unknown' as const, message: 'The model stream ended without completing.' };
    const result: AttemptResult = { outcome: 'failed', error: failure, outputStarted: started, textChars };
    if (!started && provider.adapter === 'openai-chat' && (failure.status === 400 || failure.status === 422)) {
      try {
        result.body = buildOpenAiChatBody(ctx, request);
      } catch {
        /* without the body nothing is learned; the error stands */
      }
    }
    return result;
  };

  for (;;) {
    // Decided once per round: a failure another caller records meanwhile never reorders a round already under way.
    const at = now();
    let pass = order.filter((c) => !deps.health.isCooling(candidateKey(c), at));
    // Everything is cooling down: try the whole list anyway rather than turn a passing outage into a hard failure.
    if (pass.length === 0) pass = order;

    const errors: ProviderError[] = [];
    let index = 0;
    while (index < pass.length) {
      const candidate = pass[index];
      if (candidate === undefined) break;
      const result = yield* attempt(candidate);
      if (result.outcome === 'finished') return;
      if (result.outcome === 'aborted' || signal.aborted) {
        yield { type: 'finish', reason: 'aborted' };
        return;
      }
      const { error } = result;

      if (error.message.startsWith(RUNAWAY_PREFIX)) {
        // The model is thinking in circles, which is not the server's failure and not cured by asking
        // again the same way. The agent loop decides what to do (it retries with thinking switched off).
        yield { type: 'error', error };
        yield { type: 'finish', reason: 'error' };
        return;
      }

      if (result.outputStarted) {
        deps.health.recordFailure(candidateKey(candidate), error, now());
        if (!isRetryable(error.kind) || midstreamRetries >= Math.min(MIDSTREAM_RETRIES, retryCap(error.kind, policy))) {
          yield { type: 'error', error };
          yield { type: 'finish', reason: 'error' };
          return;
        }
        const midstreamCap = Math.min(MIDSTREAM_RETRIES, retryCap(error.kind, policy));
        midstreamRetries += 1;
        // Nothing of the failed attempt is kept: the caller drops its text, reasoning and tool calls.
        yield { type: 'text-retract', reason: 'retry', chars: result.textChars };
        const pause = policy.fixedDelaysMs?.[midstreamRetries - 1] ?? MIDSTREAM_PAUSE_MS * midstreamRetries;
        yield {
          type: 'status',
          kind: 'retry',
          text: `${reasonText(error)} The reply was cut short, so it is being asked for again, ${String(midstreamRetries)} of ${String(midstreamCap)}, in ${seconds(pause)}.`,
          data: { attempt: midstreamRetries, of: midstreamCap, delayMs: pause, errorKind: error.kind, midStream: true },
        };
        if (!(await sleepCancellable(pause, signal, timers))) {
          yield { type: 'finish', reason: 'aborted' };
          return;
        }
        continue;
      }

      // A refusal that names a request field: leave the field out and ask once more. Not counted as a retry.
      if (result.body !== undefined && lessons < MAX_LESSONS_PER_CALL) {
        const learnedKey = `${candidate.provider.id}/${candidate.modelId}`;
        const lesson = learnFromError(error, { modelId: candidate.modelId, sentKeys: sentKeysOf(result.body) });
        const known = mergeLearned(candidate.provider.learned?.[candidate.modelId], learnedHere.get(learnedKey) ?? { drop: [] });
        if (lesson !== null && !alreadyLearned(known, lesson)) {
          lessons += 1;
          learnedHere.set(learnedKey, mergeLearned(learnedHere.get(learnedKey), lesson));
          try {
            deps.onLearned?.(candidate.provider.id, candidate.modelId, lesson);
          } catch (err) {
            log('could not report what was learned about a model server', err);
          }
          continue;
        }
      }

      deps.health.recordFailure(candidateKey(candidate), error, now());
      if (failoverAction(error.kind) === 'fail') {
        yield { type: 'error', error };
        yield { type: 'finish', reason: 'error' };
        return;
      }
      errors.push(error);
      index += 1;
      const next = pass[index];
      if (next !== undefined) {
        yield {
          type: 'status',
          kind: 'failover',
          text:
            next.ref === candidate.ref
              ? `${reasonText(error)} Trying another saved key.`
              : `${reasonText(error)} Trying another model.`,
          data: { errorKind: error.kind, sameModel: next.ref === candidate.ref },
        };
      }
    }

    // Every candidate refused before any output. Worth another round only if a reason might pass.
    const shown = errors[0] ?? { kind: 'unknown' as const, message: 'No model could be reached.' };
    round += 1;
    let delay: number | undefined;
    let because: ProviderError | undefined;
    for (const error of errors) {
      const wait = retryDelay(error, round, policy, deps.random);
      if (wait !== 'give-up' && (delay === undefined || wait < delay)) {
        delay = wait;
        because = error;
      }
    }
    if (delay === undefined || because === undefined) {
      yield { type: 'error', error: shown };
      yield { type: 'finish', reason: 'error' };
      return;
    }
    yield {
      type: 'status',
      kind: 'retry',
      text: `${reasonText(because)} Trying again, ${String(round)} of ${String(retryCap(because.kind, policy))}, in ${seconds(delay)}.`,
      data: { attempt: round, of: retryCap(because.kind, policy), delayMs: delay, errorKind: because.kind },
    };
    if (!(await sleepCancellable(delay, signal, timers))) {
      yield { type: 'finish', reason: 'aborted' };
      return;
    }
  }
}
