import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BILLING_COOLDOWN_MS,
  candidateKey,
  COOLDOWN_BASE_MS,
  COOLDOWN_CAP_MS,
  createProviderHealth,
  failoverAction,
  MIDSTREAM_RETRIES,
  streamCompletion,
} from '../../src/providers/failover';
import type { Candidate, CompletionDeps, CompletionPlan, ProviderHealth } from '../../src/providers/failover';
import { RUNAWAY_PREFIX } from '../../src/providers/assembly';
import { getAdapter } from '../../src/providers/registry';
import { DEFAULT_RETRY } from '../../src/providers/retry';
import type { ChatRequest, Timers } from '../../src/providers/types';
import type { ProviderErrorKind, StreamEvent } from '../../src/shared/events';
import type { LearnedCompat, ProviderConfig } from '../../src/shared/settings';
import { startMockLlmServer } from '../fixtures/mockLlmServer';
import type { MockLlmServer, MockStep } from '../fixtures/mockLlmServer';

let a: MockLlmServer;
let b: MockLlmServer;

beforeEach(async () => {
  [a, b] = await Promise.all([startMockLlmServer(), startMockLlmServer()]);
});
afterEach(async () => {
  await Promise.all([a.close(), b.close()]);
});

function provider(id: string, server: MockLlmServer, over: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id,
    label: id.toUpperCase(),
    adapter: 'openai-chat',
    baseUrl: `${server.url}/v1`,
    auth: 'bearer',
    local: false,
    compat: {},
    enabled: true,
    extraKeyIds: [],
    ...over,
  };
}

function candidate(p: ProviderConfig, modelId: string, keyId = p.id): Candidate {
  return { ref: `${p.id}/${modelId}`, provider: p, modelId, keyId };
}

/**
 * Timers for these tests: a pause (a retry wait) is recorded and passes at
 * once; the long stream watchdogs run on the real clock and are cleared when
 * the stream ends.
 */
function recordingTimers(): Timers & { sleeps: number[]; clock: number } {
  const timers = {
    sleeps: [] as number[],
    clock: 1_000_000,
    setTimeout(fn: () => void, ms: number): unknown {
      if (ms >= 200_000) return setTimeout(fn, ms);
      timers.sleeps.push(ms);
      timers.clock += ms;
      return setTimeout(fn, 0);
    },
    clearTimeout(handle: unknown): void {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
    now: (): number => timers.clock,
  };
  return timers;
}

interface Harness {
  deps: CompletionDeps;
  timers: ReturnType<typeof recordingTimers>;
  health: ProviderHealth;
  learned: { providerId: string; modelId: string; learned: LearnedCompat }[];
  logs: string[];
  secrets: Record<string, string | null>;
}

function harness(over: Partial<CompletionDeps> = {}): Harness {
  const timers = recordingTimers();
  const health = createProviderHealth();
  const learned: Harness['learned'] = [];
  const logs: string[] = [];
  const secrets: Record<string, string | null> = {};
  const deps: CompletionDeps = {
    getAdapter,
    resolveSecret: (c) => Promise.resolve(c.keyId in secrets ? (secrets[c.keyId] ?? null) : `key-of-${c.keyId}`),
    health,
    timers,
    random: () => 0.5,
    retry: DEFAULT_RETRY,
    // Far above any pause, so the recording timers can tell a watchdog from a retry wait.
    timeoutOverride: { firstOutputMs: 300_000, stallMs: 300_000 },
    onLearned: (providerId, modelId, l) => learned.push({ providerId, modelId, learned: l }),
    log: (message) => logs.push(message),
    ...over,
  };
  return { deps, timers, health, learned, logs, secrets };
}

const request: ChatRequest = { model: 'ignored-by-the-plan', messages: [{ role: 'user', content: 'hello' }], maxOutputTokens: 256 };

async function run(h: Harness, plan: CompletionPlan, req: ChatRequest = request, signal = new AbortController().signal): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of streamCompletion(h.deps, plan, req, signal)) events.push(event);
  // The contract of the one model-call path: exactly one finish, and it is last.
  expect(events.filter((e) => e.type === 'finish')).toHaveLength(1);
  expect(events[events.length - 1]?.type).toBe('finish');
  return events;
}

const text = (events: StreamEvent[]): string => events.map((e) => (e.type === 'text-delta' ? e.text : '')).join('');
const statuses = (events: StreamEvent[]): Extract<StreamEvent, { type: 'status' }>[] => events.filter((e) => e.type === 'status');
const errors = (events: StreamEvent[]): Extract<StreamEvent, { type: 'error' }>[] => events.filter((e) => e.type === 'error');
const finish = (events: StreamEvent[]): string => {
  const last = events[events.length - 1];
  return last?.type === 'finish' ? last.reason : '';
};
// 'overloaded' in the body: a 503 that names anything else is a server fault, which is retried once only.
const fail = (status: number, message = 'mock failure: overloaded', headers?: Record<string, string>): MockStep => ({
  status,
  errorBody: { error: { message } },
  ...(headers ? { headers } : {}),
});
const single = (h: Harness, server: MockLlmServer = a): CompletionPlan => {
  void h;
  return { candidates: [candidate(provider('alpha', server), 'model-a')], pinned: false, role: 'main' };
};
const pair = (pinned = false): CompletionPlan => ({
  candidates: [candidate(provider('alpha', a), 'model-a'), candidate(provider('beta', b), 'model-b')],
  pinned,
  role: 'main',
});

describe('decision table (P-122)', () => {
  const ALL: ProviderErrorKind[] = [
    'auth', 'rate_limit', 'overloaded', 'server_error', 'timeout', 'billing', 'model_not_found', 'context_overflow', 'bad_request', 'refusal', 'network', 'unknown',
  ];

  it('has an answer for every kind of error', () => {
    const table = Object.fromEntries(ALL.map((kind) => [kind, failoverAction(kind)]));
    expect(table).toEqual({
      auth: 'advance',
      billing: 'advance',
      model_not_found: 'advance',
      unknown: 'advance',
      rate_limit: 'retry-same',
      overloaded: 'retry-same',
      server_error: 'retry-same',
      timeout: 'retry-same',
      network: 'retry-same',
      bad_request: 'fail',
      refusal: 'fail',
      context_overflow: 'fail',
    });
  });

  it.each([
    [400, 'the messages array is malformed', 'bad_request'],
    [400, "This model's maximum context length is 4096 tokens.", 'context_overflow'],
    [422, 'unprocessable', 'bad_request'],
  ] as const)('a %i (%s) is neither retried nor sent to another model', async (status, message, kind) => {
    const h = harness();
    a.setScript([fail(status, message)]);
    const events = await run(h, pair());
    expect(errors(events)[0]?.error.kind).toBe(kind);
    expect(finish(events)).toBe('error');
    expect(a.requests).toHaveLength(1);
    expect(b.requests).toHaveLength(0);
    expect(h.timers.sleeps).toEqual([]);
    expect(statuses(events)).toEqual([]);
  });

  it.each([
    [401, 'auth'],
    [402, 'billing'],
    [404, 'model_not_found'],
  ] as const)('a %i advances to the next model without waiting, and is not retried on a single endpoint', async (status, kind) => {
    const h = harness();
    a.setScript([fail(status), fail(status)]);
    const moved = await run(h, pair());
    expect(text(moved)).toContain('You said');
    expect(a.requests).toHaveLength(1);
    expect(b.requests).toHaveLength(1);
    expect(h.timers.sleeps).toEqual([]);

    const alone = await run(harness(), single(h));
    expect(errors(alone)[0]?.error.kind).toBe(kind);
    expect(a.requests).toHaveLength(2);
  });

  it.each([
    [429, 'rate_limit'],
    [503, 'overloaded'],
    [504, 'timeout'],
  ] as const)('a %i moves on first, and is retried after a pause when nothing else answered', async (status, kind) => {
    const h = harness();
    a.setScript([fail(status)]);
    const moved = await run(h, pair());
    expect(text(moved)).toContain('You said');
    expect(h.timers.sleeps).toEqual([]);
    expect(b.requests).toHaveLength(1);

    const h2 = harness();
    a.setScript([fail(status)]);
    const alone = await run(h2, single(h2));
    expect(text(alone)).toContain('You said');
    expect(h2.timers.sleeps).toEqual([2_000]);
    expect(statuses(alone)[0]?.data).toMatchObject({ errorKind: kind });
  });
});

describe('a fault the server names (a 500 with an error in it)', () => {
  const fault = (status = 500): MockStep => ({ status, errorBody: { error: { message: 'MissingTritonVariant', type: 'server_error' } } });

  it('is asked about once more and then reported, not retried on the whole schedule', async () => {
    const h = harness();
    a.setScript([{ ...fault(), repeat: 9 }]);
    const events = await run(h, single(h));
    expect(a.requests).toHaveLength(2);
    expect(h.timers.sleeps).toEqual([2_000]);
    expect(statuses(events).map((s) => s.text)).toEqual(['The model server reported an error (500). Trying again, 1 of 1, in 2 seconds.']);
    expect(statuses(events)[0]?.data).toMatchObject({ attempt: 1, of: 1, errorKind: 'server_error' });
    expect(errors(events)).toHaveLength(1);
    expect(errors(events)[0]?.error).toEqual({ kind: 'server_error', status: 500, message: 'HTTP 500: MissingTritonVariant', serverSaid: 'MissingTritonVariant' });
    expect(finish(events)).toBe('error');
  });

  it('is answered when the one retry works', async () => {
    const h = harness();
    a.setScript([fault()]);
    const events = await run(h, single(h));
    expect(a.requests).toHaveLength(2);
    expect(text(events)).toBe('You said: hello');
    expect(finish(events)).toBe('stop');
    expect(errors(events)).toEqual([]);
  });

  it('moves on to a backup model at once, as a busy server does', async () => {
    const h = harness();
    a.setScript([fault()]);
    const events = await run(h, pair());
    expect(a.requests).toHaveLength(1);
    expect(b.requests).toHaveLength(1);
    expect(h.timers.sleeps).toEqual([]);
    expect(statuses(events)[0]).toMatchObject({ kind: 'failover', text: 'The model server reported an error (500). Trying another model.' });
    expect(text(events)).toBe('You said: hello');
    expect(finish(events)).toBe('stop');
  });

  it('removes the key from the name of the fault as well as from the message', async () => {
    const h = harness();
    a.setScript([{ status: 500, errorBody: { error: { message: 'bad key key-of-alpha in variant' } }, repeat: 9 }]);
    const events = await run(h, single(h));
    const error = errors(events)[0]?.error;
    expect(error?.kind).toBe('server_error');
    expect(JSON.stringify(error)).not.toContain('key-of-alpha');
    expect(error?.serverSaid).toBe('bad key [key removed] in variant');
  });
});

describe('retry with back-off, on a single endpoint too (P-110, P-112)', () => {
  it('is wired: the retry policy decides how often the one path tries again', async () => {
    // Fails if streamCompletion never consults the policy: with no retries allowed, one request; with one, two.
    a.setScript([fail(503), fail(503), fail(503)]);
    const none = harness({ retry: { ...DEFAULT_RETRY, maxRetries: 0 } });
    expect(finish(await run(none, single(none)))).toBe('error');
    expect(a.requests).toHaveLength(1);
    const one = harness({ retry: { ...DEFAULT_RETRY, maxRetries: 1, fixedDelaysMs: [7] } });
    expect(finish(await run(one, single(one)))).toBe('error');
    expect(a.requests).toHaveLength(3);
    expect(one.timers.sleeps).toEqual([7]);
  });

  it('retries three times on 2 s, 8 s and 30 s, saying so in plain words each time', async () => {
    const h = harness();
    a.setScript([fail(503), fail(503), fail(503)]);
    const events = await run(h, single(h));
    expect(h.timers.sleeps).toEqual([2_000, 8_000, 30_000]);
    expect(statuses(events).map((s) => s.text)).toEqual([
      'The model server is busy (503). Trying again, 1 of 3, in 2 seconds.',
      'The model server is busy (503). Trying again, 2 of 3, in 8 seconds.',
      'The model server is busy (503). Trying again, 3 of 3, in 30 seconds.',
    ]);
    expect(statuses(events).every((s) => s.kind === 'retry')).toBe(true);
    expect(text(events)).toBe('You said: hello');
    expect(finish(events)).toBe('stop');
    expect(a.requests).toHaveLength(4);
    // Nothing of the failed attempts reaches the caller as an error.
    expect(errors(events)).toEqual([]);
  });

  it('gives up after the third retry and reports the failure', async () => {
    const h = harness();
    a.setScript([{ ...fail(503), repeat: 9 }]);
    const events = await run(h, single(h));
    expect(a.requests).toHaveLength(4);
    expect(errors(events)).toHaveLength(1);
    expect(errors(events)[0]?.error).toMatchObject({ kind: 'overloaded', status: 503 });
    expect(finish(events)).toBe('error');
  });

  /** A harness whose first-output watchdog really runs, 60 ms long, while retry pauses still pass at once. */
  function withShortWatchdog(over: Partial<CompletionDeps> = {}): Harness {
    const h = harness(over);
    h.deps.timeoutOverride = { firstOutputMs: 60, stallMs: 300_000 };
    h.deps.timers = { ...h.timers, setTimeout: (fn, ms) => (ms === 60 ? setTimeout(fn, 60) : h.timers.setTimeout(fn, ms)) };
    return h;
  }

  it('never names a company in what it tells the user', async () => {
    const h = withShortWatchdog();
    a.setScript([fail(429), fail(503), { hang: 'before-headers' }]);
    const plan: CompletionPlan = { candidates: [candidate(provider('alpha', a, { label: 'Acme Cloud AI' }), 'acme-large')], pinned: false, role: 'main' };
    const events = await run(h, plan);
    expect(statuses(events)).toHaveLength(3);
    for (const status of statuses(events)) {
      expect(status.text).not.toMatch(/acme|alpha|openai|anthropic|ollama/i);
      expect(status.text).toMatch(/^The model server /);
    }
    expect(text(events)).toBe('You said: hello');
  });

  it('retries a server that accepts the request and never answers (the first-output watchdog feeds the same path)', async () => {
    const h = withShortWatchdog();
    a.setScript([{ hang: 'before-headers' }]);
    const events = await run(h, single(h));
    expect(statuses(events).map((s) => s.text)).toEqual(['The model server took too long to answer. Trying again, 1 of 3, in 2 seconds.']);
    expect(text(events)).toBe('You said: hello');
    await expect.poll(() => a.requests[0]?.clientDisconnected, { timeout: 1_000 }).toBe(true);
  });
});

describe('Retry-After (P-111)', () => {
  it('waits what the server asked, and at least half a second', async () => {
    const h = harness();
    a.setScript([fail(429, 'slow down', { 'retry-after': '3' }), fail(429, 'slow down', { 'retry-after': '0' })]);
    const events = await run(h, single(h));
    expect(h.timers.sleeps).toEqual([3_000, 500]);
    expect(statuses(events)[0]?.text).toBe('The model server asked to slow down (429). Trying again, 1 of 3, in 3 seconds.');
    expect(finish(events)).toBe('stop');
  });

  it('does not sleep on a wait above a minute: it fails on a single endpoint', async () => {
    const h = harness();
    a.setScript([fail(429, 'slow down', { 'retry-after': '600' })]);
    const events = await run(h, single(h));
    expect(h.timers.sleeps).toEqual([]);
    expect(errors(events)[0]?.error).toMatchObject({ kind: 'rate_limit', retryAfterMs: 600_000 });
    expect(a.requests).toHaveLength(1);
  });

  it('and fails over when there is somewhere else to go', async () => {
    const h = harness();
    a.setScript([fail(429, 'slow down', { 'retry-after': '600' })]);
    const events = await run(h, pair());
    expect(h.timers.sleeps).toEqual([]);
    expect(text(events)).toContain('You said');
    expect(b.requests).toHaveLength(1);
  });

  it('can be cancelled while waiting', async () => {
    const abort = new AbortController();
    const h = harness();
    // A pause that never passes by itself.
    h.deps.timers = { ...h.timers, setTimeout: (fn, ms) => (ms === 30_000 ? setTimeout(fn, 1_000_000) : h.timers.setTimeout(fn, ms)) };
    a.setScript([fail(503, 'busy', { 'retry-after': '30' })]);
    const events: StreamEvent[] = [];
    const done = (async () => {
      for await (const event of streamCompletion(h.deps, single(h), request, abort.signal)) {
        events.push(event);
        if (event.type === 'status') setTimeout(() => abort.abort(), 20);
      }
    })();
    const started = Date.now();
    await done;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(events.map((e) => e.type)).toEqual(['status', 'finish']);
    expect(finish(events)).toBe('aborted');
    expect(a.requests).toHaveLength(1);
  });
});

describe('failover only before the first event of an attempt (P-115, P-116, P-120, P-121)', () => {
  it('moves to the next model at once and says who actually answers', async () => {
    const h = harness();
    a.setScript([fail(503)]);
    const events = await run(h, pair());
    expect(events[0]).toMatchObject({ type: 'status', kind: 'failover', text: 'The model server is busy (503). Trying another model.' });
    expect(events[1]).toEqual({ type: 'start', turnId: '', provider: 'beta', model: 'model-b', requested: 'alpha/model-a', attempt: 2 });
    expect(text(events)).toBe('You said: hello');
    expect(h.timers.sleeps).toEqual([]);
    // Each entry of the chain is asked for the model it serves, not for the first one's.
    expect((a.requests[0]?.body as { model: string }).model).toBe('model-a');
    expect((b.requests[0]?.body as { model: string }).model).toBe('model-b');
  });

  it('names the requested model as the one serving when nothing went wrong', async () => {
    const h = harness();
    const events = await run(h, pair());
    expect(events[0]).toEqual({ type: 'start', turnId: '', provider: 'alpha', model: 'model-a', requested: 'alpha/model-a', attempt: 1 });
    expect(events.filter((e) => e.type === 'start')).toHaveLength(1);
    expect(b.requests).toHaveLength(0);
  });

  it('goes round the whole chain again, after a pause, only when every entry refused', async () => {
    const h = harness();
    a.setScript([fail(503), fail(503)]);
    b.setScript([fail(429)]);
    const events = await run(h, pair());
    // One pass (alpha, beta), one pause, then alpha again and beta answers.
    expect(h.timers.sleeps).toEqual([2_000]);
    expect(a.requests).toHaveLength(2);
    expect(b.requests).toHaveLength(2);
    expect(text(events)).toBe('You said: hello');
    expect(statuses(events).map((s) => s.kind)).toEqual(['failover', 'retry', 'failover']);
  });

  it('never calls a second provider once output has started: the same one is asked again (P-114)', async () => {
    const h = harness();
    a.setScript([{ text: 'half an answer that will be lost', disconnectAfterFrames: 3 }, { text: 'the whole answer' }]);
    const events = await run(h, pair());
    expect(b.requests).toHaveLength(0);
    expect(a.requests).toHaveLength(2);
    const retract = events.find((e) => e.type === 'text-retract');
    expect(retract).toMatchObject({ type: 'text-retract', reason: 'retry' });
    const lost = text(events.slice(0, events.indexOf(retract as StreamEvent)));
    expect(lost.length).toBeGreaterThan(0);
    expect(retract?.type === 'text-retract' && retract.chars).toBe(lost.length);
    // Retract, then the status, then a fresh start.
    const after = events.slice(events.indexOf(retract as StreamEvent)).map((e) => e.type);
    expect(after.slice(0, 3)).toEqual(['text-retract', 'status', 'start']);
    expect(text(events.slice(events.indexOf(retract as StreamEvent)))).toBe('the whole answer');
    expect(h.timers.sleeps).toEqual([1_000]);
    expect(statuses(events)[0]?.text).toBe(
      'The connection to the model server was lost. The reply was cut short, so it is being asked for again, 1 of 2, in 1 second.',
    );
    expect(finish(events)).toBe('stop');
  });

  it('asks the same provider again twice at most, after 1 s then 2 s, then reports the failure', async () => {
    expect(MIDSTREAM_RETRIES).toBe(2);
    const h = harness();
    a.setScript([{ text: 'part one of something long', disconnectAfterFrames: 2, repeat: 5 }]);
    const events = await run(h, pair());
    expect(a.requests).toHaveLength(3);
    expect(b.requests).toHaveLength(0);
    expect(h.timers.sleeps).toEqual([1_000, 2_000]);
    expect(events.filter((e) => e.type === 'text-retract')).toHaveLength(2);
    expect(errors(events)).toHaveLength(1);
    expect(errors(events)[0]?.error.kind).toBe('network');
    expect(finish(events)).toBe('error');
  });

  it('gives a retry a fresh assembler: a call that died mid-arguments leaves nothing behind (P-013)', async () => {
    const h = harness();
    const args = { path: 'notes.md', content: 'the complete content of the file' };
    a.setScript([
      { text: 'Writing. ', toolCalls: [{ id: null, name: 'write_file', args }], disconnectAfterFrames: 6 },
      { text: 'Writing. ', toolCalls: [{ id: null, name: 'write_file', args }] },
    ]);
    const events = await run(h, single(h));
    const retract = events.findIndex((e) => e.type === 'text-retract');
    expect(retract).toBeGreaterThan(0);
    const second = events.slice(retract);
    expect(text(second)).toBe('Writing. ');
    const ends = second.filter((e) => e.type === 'tool-call-end');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ name: 'write_file', args, index: 0 });
    expect(second.map((e) => (e.type === 'tool-call-delta' ? e.argsText : '')).join('')).toBe(JSON.stringify(args));
    // The failed attempt produced no finished call at all.
    expect(events.slice(0, retract).filter((e) => e.type === 'tool-call-end')).toEqual([]);
  });

  it('does not resample an error that waiting cannot cure, or a thinking runaway', async () => {
    const h = harness();
    a.setScript([{ text: 'so far', inStreamError: { error: { message: 'prompt is too long', type: 'invalid_request_error' } } }]);
    const overflow = await run(h, pair());
    expect(errors(overflow)[0]?.error.kind).toBe('context_overflow');
    expect(a.requests).toHaveLength(1);
    expect(b.requests).toHaveLength(0);
    expect(overflow.some((e) => e.type === 'text-retract')).toBe(false);

    const h2 = harness();
    a.setScript([{ reasoning: 'on and on '.repeat(200), text: 'never', delayMs: 1 }]);
    const runaway = await run(h2, pair(), { ...request, runawayChars: 200 });
    expect(errors(runaway)[0]?.error.message.startsWith(RUNAWAY_PREFIX)).toBe(true);
    expect(a.requests).toHaveLength(2);
    expect(b.requests).toHaveLength(0);
    expect(h2.timers.sleeps).toEqual([]);
    // Not the server's fault: it does not start a cooldown.
    expect(h2.health.snapshot()).toEqual({});
  });
});

describe('credential rotation, stage one', () => {
  it("tries a provider's other keys before the next model", async () => {
    const h = harness();
    const alpha = provider('alpha', a, { extraKeyIds: ['alpha-second'] });
    const plan: CompletionPlan = {
      candidates: [candidate(alpha, 'model-a'), candidate(alpha, 'model-a', 'alpha-second'), candidate(provider('beta', b), 'model-b')],
      pinned: false,
      role: 'main',
    };
    a.setScript([fail(401, 'invalid api key')]);
    const events = await run(h, plan);
    expect(a.requests.map((r) => r.headers['authorization'])).toEqual(['Bearer key-of-alpha', 'Bearer key-of-alpha-second']);
    expect(b.requests).toHaveLength(0);
    expect(statuses(events)[0]).toMatchObject({ kind: 'failover', text: 'The model server did not accept the key (401). Trying another saved key.' });
    expect(events.find((e) => e.type === 'start')).toMatchObject({ provider: 'alpha', model: 'model-a', attempt: 2 });
    // The cooldown belongs to the key that failed, not to the provider.
    expect(Object.keys(h.health.snapshot())).toEqual(['alpha/model-a#alpha']);
  });

  it('treats a missing key as an auth failure without contacting the server, and never keeps a key', async () => {
    const h = harness();
    h.secrets['alpha'] = null;
    const events = await run(h, pair());
    expect(a.requests).toHaveLength(0);
    expect(b.requests).toHaveLength(1);
    const alone = harness();
    alone.secrets['alpha'] = null;
    const failed = await run(alone, single(alone));
    expect(errors(failed)[0]?.error).toMatchObject({ kind: 'auth' });
    expect(errors(failed)[0]?.error.message).toContain('No API key is saved');
    void events;
  });

  it('asks for the key again on every attempt', async () => {
    const asked: string[] = [];
    const h = harness({
      resolveSecret: (c) => {
        asked.push(c.keyId);
        return Promise.resolve(`k${String(asked.length)}`);
      },
    });
    a.setScript([fail(503)]);
    await run(h, single(h));
    expect(asked).toEqual(['alpha', 'alpha']);
    expect(a.requests.map((r) => r.headers['authorization'])).toEqual(['Bearer k1', 'Bearer k2']);
  });

  it('scrubs the key from an error message that echoes it', async () => {
    const h = harness();
    a.setScript([fail(400, 'Incorrect value near key-of-alpha in header')]);
    const events = await run(h, single(h));
    expect(errors(events)[0]?.error.message).not.toContain('key-of-alpha');
    expect(errors(events)[0]?.error.message).toContain('[key removed]');
  });
});

describe('a model the user chose by hand (P-123)', () => {
  it('reports the failure instead of answering from another model', async () => {
    const h = harness();
    a.setScript([fail(404, 'no such model')]);
    const events = await run(h, pair(true));
    expect(b.requests).toHaveLength(0);
    expect(errors(events)[0]?.error.kind).toBe('model_not_found');
    expect(finish(events)).toBe('error');
    expect(statuses(events)).toEqual([]);
  });

  it('still retries the chosen model, and still rotates its own keys', async () => {
    const h = harness();
    const alpha = provider('alpha', a);
    const plan: CompletionPlan = {
      candidates: [candidate(alpha, 'model-a'), candidate(alpha, 'model-a', 'alpha-2'), candidate(provider('beta', b), 'model-b')],
      pinned: true,
      role: 'main',
    };
    a.setScript([fail(401), fail(503)]);
    const events = await run(h, plan);
    expect(text(events)).toBe('You said: hello');
    expect(a.requests).toHaveLength(3);
    expect(b.requests).toHaveLength(0);
  });
});

describe('the long-lived health table (P-117, P-118, P-119)', () => {
  const key = 'alpha/model-a#alpha';
  const busy = { kind: 'overloaded' as const, status: 503, message: 'busy' };

  it('grows cooldowns 30 s, 1 min, 2 min, 4 min and stops at 5 min', () => {
    const health = createProviderHealth();
    const lengths: number[] = [];
    for (let i = 0; i < 7; i++) {
      health.recordFailure(key, busy, 0);
      lengths.push(health.snapshot()[key]?.coolUntil ?? 0);
    }
    expect(COOLDOWN_BASE_MS).toBe(30_000);
    expect(COOLDOWN_CAP_MS).toBe(300_000);
    expect(lengths).toEqual([30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000]);
    expect(health.snapshot()[key]).toMatchObject({ failures: 7, lastKind: 'overloaded' });
    expect(health.isCooling(key, 299_999)).toBe(true);
    expect(health.isCooling(key, 300_000)).toBe(false);
    expect(health.isCooling('someone/else#x', 0)).toBe(false);
  });

  it('cools an empty balance for ten minutes, and lets a server Retry-After win', () => {
    const health = createProviderHealth();
    health.recordFailure(key, { kind: 'billing', message: 'no credit' }, 1_000);
    expect(health.snapshot()[key]?.coolUntil).toBe(1_000 + BILLING_COOLDOWN_MS);
    expect(BILLING_COOLDOWN_MS).toBe(600_000);
    health.recordFailure(key, { kind: 'rate_limit', message: 'slow', retryAfterMs: 7_000 }, 1_000);
    expect(health.snapshot()[key]?.coolUntil).toBe(8_000);
    health.recordFailure(key, { kind: 'billing', message: 'no credit', retryAfterMs: 2_000 }, 1_000);
    expect(health.snapshot()[key]?.coolUntil).toBe(3_000);
  });

  it('forgets failures on success, and records none for a request that was itself at fault', () => {
    const health = createProviderHealth();
    health.recordFailure(key, busy, 0);
    health.recordSuccess(key);
    expect(health.snapshot()).toEqual({});
    for (const kind of ['bad_request', 'context_overflow', 'refusal'] as const) health.recordFailure(key, { kind, message: 'x' }, 0);
    expect(health.snapshot()).toEqual({});
  });

  it('outlives a call: a model that just failed is skipped by the next call until its cooldown ends', async () => {
    const h = harness();
    a.setScript([fail(503)]);
    await run(h, pair());
    expect(a.requests).toHaveLength(1);
    expect(h.health.isCooling(candidateKey(pair().candidates[0] as Candidate), h.timers.clock)).toBe(true);

    const second = await run(h, pair());
    // Straight to the second model: the first is not contacted at all.
    expect(a.requests).toHaveLength(1);
    expect(b.requests).toHaveLength(2);
    expect(second[0]).toMatchObject({ type: 'start', provider: 'beta', requested: 'alpha/model-a' });

    h.timers.clock += 30_001;
    const third = await run(h, pair());
    expect(a.requests).toHaveLength(2);
    expect(third[0]).toMatchObject({ type: 'start', provider: 'alpha' });
    // Answering clears the record.
    expect(h.health.snapshot()).toEqual({});
  });

  it('tries the whole chain anyway when every entry is cooling down', async () => {
    const h = harness();
    for (const c of pair().candidates) h.health.recordFailure(candidateKey(c), busy, h.timers.clock);
    const events = await run(h, pair());
    expect(a.requests).toHaveLength(1);
    expect(text(events)).toBe('You said: hello');
    // A single endpoint is the common case of this rule.
    const alone = harness();
    alone.health.recordFailure('alpha/model-a#alpha', busy, alone.timers.clock);
    expect(text(await run(alone, single(alone)))).toBe('You said: hello');
  });

  it('credits success at the finish, not at the first token', async () => {
    const h = harness({ retry: { ...DEFAULT_RETRY, fixedDelaysMs: [1] } });
    a.setScript([{ text: 'starts well and then dies', disconnectAfterFrames: 3, repeat: 3 }]);
    const events = await run(h, single(h));
    expect(finish(events)).toBe('error');
    // Three attempts each produced output; none finished, so each counts as a failure.
    expect(h.health.snapshot()['alpha/model-a#alpha']).toMatchObject({ failures: 3, lastKind: 'network' });
  });
});

describe('no state shared between callers except the health table (P-055)', () => {
  it('a failure recorded by another caller does not change the order of a turn already running', async () => {
    const h = harness();
    const plan = pair();
    // The first model is slow to refuse; meanwhile a background run marks the second one as down.
    a.setScript([{ ...fail(503), delayMs: 80 }]);
    const running = run(h, plan);
    await expect.poll(() => a.requests.length, { timeout: 1_000 }).toBe(1);
    h.health.recordFailure(candidateKey(plan.candidates[1] as Candidate), { kind: 'overloaded', message: 'background run' }, h.timers.clock);
    const events = await running;
    // This turn decided its round before that: it still goes to the second model, without pausing.
    expect(b.requests).toHaveLength(1);
    expect(text(events)).toBe('You said: hello');
    expect(h.timers.sleeps).toEqual([]);
    // A turn that starts afterwards does see it (and, with the first also cooling, tries everything).
    expect(h.health.snapshot()).not.toEqual({});
  });

  it('two calls at once do not see each other\'s lessons, retries or request', async () => {
    const h = harness();
    a.setScript([
      { when: (body) => (body as { temperature?: number }).temperature !== undefined, ...fail(400, 'temperature is not supported by this model'), repeat: 2 },
    ]);
    const plan = single(h);
    const before = JSON.stringify(plan);
    const [first, second] = await Promise.all([run(h, plan, { ...request, temperature: 0.3 }), run(h, plan, { ...request, temperature: 0.3 })]);
    expect(text(first)).toBe('You said: hello');
    expect(text(second)).toBe('You said: hello');
    // The plan and its provider settings are exactly as they were: what was learned lives in each call.
    expect(JSON.stringify(plan)).toBe(before);
    expect(plan.candidates[0]?.provider.learned).toBeUndefined();
    expect(request).not.toHaveProperty('temperature');
  });
});

describe('compatibility learning inside the one path (P-019)', () => {
  it('drops the field the refusal names and asks once more, without counting it as a retry', async () => {
    const h = harness();
    a.setScript([{ when: (body) => 'temperature' in (body as object), ...fail(400, "Unsupported value: 'temperature' does not support 0.3 with this model."), repeat: 5 }]);
    const events = await run(h, single(h), { ...request, temperature: 0.3 });
    expect(text(events)).toBe('You said: hello');
    expect(a.requests).toHaveLength(2);
    expect(a.requests[0]?.body).toHaveProperty('temperature', 0.3);
    expect(a.requests[1]?.body).not.toHaveProperty('temperature');
    expect(h.learned).toEqual([{ providerId: 'alpha', modelId: 'model-a', learned: { drop: ['temperature'] } }]);
    // Not a retry: no pause, no status, no cooldown.
    expect(h.timers.sleeps).toEqual([]);
    expect(statuses(events)).toEqual([]);
    expect(errors(events)).toEqual([]);
    expect(h.health.snapshot()).toEqual({});
  });

  it('learns several things in one call, each once', async () => {
    const h = harness();
    a.setScript([
      { when: (body) => 'stream_options' in (body as object), ...fail(400, 'stream_options is not supported'), repeat: 5 },
      { when: (body) => 'temperature' in (body as object), ...fail(422, 'temperature: extra inputs are not permitted'), repeat: 5 },
    ]);
    const events = await run(h, single(h), { ...request, temperature: 0.3 });
    expect(text(events)).toBe('You said: hello');
    expect(h.learned.map((l) => l.learned)).toEqual([{ drop: ['stream_options'] }, { drop: ['temperature'] }]);
    expect(a.requests).toHaveLength(3);
  });

  it('reads back what was learned before from the provider settings, and does not learn it again', async () => {
    const h = harness();
    const alpha = provider('alpha', a, { learned: { 'model-a': { drop: ['temperature'] } } });
    a.setScript([{ when: (body) => 'temperature' in (body as object), ...fail(400, 'temperature is not supported'), repeat: 5 }]);
    const events = await run(h, { candidates: [candidate(alpha, 'model-a')], pinned: false, role: 'main' }, { ...request, temperature: 0.3 });
    expect(text(events)).toBe('You said: hello');
    expect(a.requests).toHaveLength(1);
    expect(h.learned).toEqual([]);
  });

  it('does not loop on a server that refuses whatever is sent', async () => {
    const h = harness();
    a.setScript([{ ...fail(400, 'temperature is not supported'), repeat: 20 }]);
    const events = await run(h, single(h), { ...request, temperature: 0.3 });
    // Learned once, asked once more, then the refusal stands.
    expect(a.requests).toHaveLength(2);
    expect(errors(events)[0]?.error.kind).toBe('bad_request');
    expect(h.learned).toHaveLength(1);
  });

  it('learns nothing from a refusal that only names the model', async () => {
    const h = harness();
    const plan: CompletionPlan = { candidates: [candidate(provider('alpha', a), 'phi4-mini-temperature')], pinned: false, role: 'main' };
    a.setScript([fail(400, 'model phi4-mini-temperature does not support tools')]);
    const events = await run(h, plan, { ...request, temperature: 0.3 });
    expect(h.learned).toEqual([]);
    expect(a.requests).toHaveLength(1);
    expect(errors(events)).toHaveLength(1);
  });
});

describe('other guarantees of the one path', () => {
  it('stops at once when aborted mid-stream, without retrying', async () => {
    const h = harness();
    const abort = new AbortController();
    a.setScript([{ text: 'a long answer that keeps coming for a while', delayMs: 30 }]);
    const events: StreamEvent[] = [];
    for await (const event of streamCompletion(h.deps, pair(), request, abort.signal)) {
      events.push(event);
      if (event.type === 'text-delta') abort.abort();
    }
    expect(finish(events)).toBe('aborted');
    expect(events.filter((e) => e.type === 'finish')).toHaveLength(1);
    expect(a.requests).toHaveLength(1);
    expect(b.requests).toHaveLength(0);
    expect(h.health.snapshot()).toEqual({});
    await expect.poll(() => a.requests[0]?.clientDisconnected, { timeout: 1_000 }).toBe(true);
  });

  it('answers an already-aborted signal with a single aborted finish', async () => {
    const h = harness();
    const abort = new AbortController();
    abort.abort();
    const events = await run(h, pair(), request, abort.signal);
    expect(events).toEqual([{ type: 'finish', reason: 'aborted' }]);
    expect(a.requests).toHaveLength(0);
  });

  it('never throws, even when the vault or a callback does', async () => {
    const h = harness({
      resolveSecret: () => Promise.reject(new Error('vault closed')),
      onLearned: () => {
        throw new Error('listener broke');
      },
    });
    const events = await run(h, single(h));
    expect(errors(events)[0]?.error.kind).toBe('auth');
    const empty = await run(harness(), { candidates: [], pinned: false, role: 'main' });
    expect(finish(empty)).toBe('error');
  });

  it('says so when a caller sends no reply cap (P-016)', async () => {
    const h = harness();
    await run(h, single(h), { model: 'x', messages: request.messages });
    expect(h.logs.some((line) => line.includes('maxOutputTokens'))).toBe(true);
    const capped = harness();
    await run(capped, single(capped));
    expect(capped.logs).toEqual([]);
    expect(a.requests[1]?.body).toHaveProperty('max_tokens', 256);
  });

  it('passes usage and tool calls through, and works for the other protocol', async () => {
    const h = harness();
    const claude = provider('gamma', a, { adapter: 'anthropic-messages', baseUrl: a.url, auth: 'x-api-key' });
    a.setScript([fail(529, 'overloaded'), { text: 'Looking.', toolCalls: [{ name: 'read_file', args: { path: 'a' } }], usage: { input: 30, output: 8 } }]);
    const events = await run(h, { candidates: [candidate(claude, 'some-model')], pinned: false, role: 'main' });
    expect(h.timers.sleeps).toEqual([2_000]);
    expect(text(events)).toBe('Looking.');
    expect(events.find((e) => e.type === 'tool-call-end')).toMatchObject({ name: 'read_file', args: { path: 'a' } });
    expect(events.find((e) => e.type === 'usage')).toMatchObject({ input: 30, output: 8 });
    expect(finish(events)).toBe('tool-calls');
    expect(a.requests[1]?.headers['x-api-key']).toBe('key-of-gamma');
  });
});
