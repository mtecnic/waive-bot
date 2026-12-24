import { afterEach, describe, expect, it } from 'vitest';
import { MAX_PULL_LINE, MAX_PULL_PARTS, pullFailureOf, pullOllamaModel } from '../../src/providers/local/ollamaPull';
import type { PullInput, PullOutcome, PullProgress } from '../../src/providers/local/ollamaPull';
import { getDeadPort, mockDigest, startMockOllama } from '../fixtures/mockRuntimes';
import type { MockOllamaRuntime, MockPullCall } from '../fixtures/mockRuntimes';
import { until } from '../fixtures/waits';

// Everything here runs against the stand-in in test/fixtures/mockRuntimes.ts. None of it was run against a real Ollama.

const open: MockOllamaRuntime[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((runtime) => runtime.close()));
});

async function ollama(onPull?: (call: MockPullCall) => void): Promise<MockOllamaRuntime> {
  const runtime = await startMockOllama({ models: [], ...(onPull !== undefined ? { onPull } : {}) });
  open.push(runtime);
  return runtime;
}

interface Pull {
  outcome: Promise<PullOutcome>;
  seen: PullProgress[];
  stop: AbortController;
}
function pull(rootUrl: string, more: Partial<PullInput> = {}): Pull {
  const seen: PullProgress[] = [];
  const stop = new AbortController();
  const outcome = pullOllamaModel({ rootUrl, tag: 'qwen3.5:9b', expectedBytes: 1000, signal: stop.signal, onProgress: (progress) => seen.push(progress), ...more });
  return { outcome, seen, stop };
}
const pullPosts = (runtime: MockOllamaRuntime): unknown[] => runtime.posts.filter((post) => post.path === '/api/pull').map((post) => post.body);

describe('asking Ollama to download a model', () => {
  it('names the model and asks for nothing else, and ends when it is there', async () => {
    const runtime = await ollama();
    const { outcome, seen } = pull(runtime.rootUrl);
    expect(await outcome).toEqual({ state: 'done' });
    // No `insecure`, no other option.
    expect(pullPosts(runtime)).toEqual([{ model: 'qwen3.5:9b', stream: true }]);
    expect(runtime.installed()).toEqual(['qwen3.5:9b']);
    expect(seen).toEqual([
      { phase: 'downloading', doneBytes: 900, totalBytes: 1000 },
      { phase: 'downloading', doneBytes: 1000, totalBytes: 1000 },
      { phase: 'checking', doneBytes: 1000, totalBytes: 1000 },
    ]);
  });

  it('adds up the parts, and neither figure ever goes back', async () => {
    const runtime = await ollama((call) => {
      call.line({ status: 'pulling manifest' });
      call.part(1, 0, 600);
      call.part(1, 300, 600);
      // A piece of the part is fetched again: Ollama then reports less than before.
      call.part(1, 100, 600);
      call.part(1, 600, 600);
      // More parts than the list's size had room for: the whole grows, what is done stays.
      call.part(2, 0, 800);
      call.part(2, 800, 800);
      // The checking begins, and a late line about a part does not take that back.
      call.line({ status: 'verifying sha256 digest' });
      call.part(2, 800, 800);
      call.success();
    });
    const { outcome, seen } = pull(runtime.rootUrl);
    expect(await outcome).toEqual({ state: 'done' });
    expect(seen.map((step) => [step.phase, step.doneBytes, step.totalBytes])).toEqual([
      ['downloading', 0, 1000],
      ['downloading', 300, 1000],
      ['downloading', 600, 1000],
      ['downloading', 1400, 1400],
      ['checking', 1400, 1400],
    ]);
  });

  it('reads lines however they are cut up on the way', async () => {
    const runtime = await ollama((call) => {
      const text = `{"status":"pulling \u00e9","digest":"${mockDigest(1)}","total":10,"completed":10}\n\n{"status":"success"}`;
      call.raw(text.slice(0, 25));
      setImmediate(() => {
        call.raw(text.slice(25));
        call.end();
      });
    });
    const { outcome, seen } = pull(runtime.rootUrl);
    // The last line had no line break of its own.
    expect(await outcome).toEqual({ state: 'done' });
    expect(seen).toHaveLength(1);
  });

  it('goes on after an interruption when it is asked again', async () => {
    let calls = 0;
    const runtime = await ollama((call) => {
      calls += 1;
      if (calls === 1) {
        call.part(1, 400, 900);
        // Cut only once the first part of the answer was read.
        void until(() => first.seen.length > 0).then(() => call.cut());
        return;
      }
      call.part(1, 400, 900);
      call.part(1, 900, 900);
      call.success();
    });
    const first = pull(runtime.rootUrl);
    expect(await first.outcome).toEqual({ state: 'failed', reason: 'cut-off' });
    const second = pull(runtime.rootUrl);
    expect(await second.outcome).toEqual({ state: 'done' });
    expect(second.seen[0]).toEqual({ phase: 'downloading', doneBytes: 400, totalBytes: 1000 });
    expect(pullPosts(runtime)).toHaveLength(2);
  });
});

describe('when it does not work', () => {
  it.each([
    ['open C:\\models\\x: There is not enough space on the disk.', 'disk-full'],
    ['write /models/x: no space left on device', 'disk-full'],
    ['pull model manifest: Get "https://library.invalid/v2/": dial tcp: lookup library.invalid: no such host', 'no-internet'],
    ['max retries exceeded: unexpected EOF', 'no-internet'],
    ['pull model manifest: 412: The model you are attempting to pull requires a newer version of Ollama.', 'too-old'],
    ['pull model manifest: file does not exist', 'not-in-library'],
    ['digest mismatch, file must be downloaded again: want sha256:a, got sha256:b', 'damaged'],
  ] as const)('knows "%s"', async (error, reason) => {
    expect(pullFailureOf(error)).toBe(reason);
    const runtime = await ollama((call) => {
      call.line({ status: 'pulling manifest' });
      call.line({ error });
      call.end();
    });
    // The reason alone: Ollama's own words are not needed for it, and not passed on.
    expect(await pull(runtime.rootUrl).outcome).toEqual({ state: 'failed', reason });
  });

  it('passes on what else Ollama says only as one short plain line', async () => {
    const runtime = await ollama((call) => {
      call.line({ error: `<b>something</b>\n\u202eodd\u0000 ${'x'.repeat(5000)}` });
      call.end();
    });
    const outcome = await pull(runtime.rootUrl).outcome;
    if (outcome.state !== 'failed') throw new Error('expected a failure');
    expect(outcome.reason).toBe('other');
    expect(outcome.said).toMatch(/^<b>something<\/b> odd x+$/);
    expect(outcome.said).toHaveLength(200);
  });

  it('reads the reason from a refusal too', async () => {
    const old = await ollama((call) => call.refuse(500, { error: 'this model requires a newer version of Ollama' }));
    expect(await pull(old.rootUrl).outcome).toEqual({ state: 'failed', reason: 'too-old' });
    const odd = await ollama((call) => call.refuse(404, 'nothing here'));
    expect(await pull(odd.rootUrl).outcome).toEqual({ state: 'failed', reason: 'bad-answer' });
  });

  it('does not follow Ollama anywhere else', async () => {
    const elsewhere = await ollama();
    const runtime = await ollama((call) => call.refuse(307, { location: elsewhere.rootUrl }));
    expect(await pull(runtime.rootUrl).outcome).toEqual({ state: 'failed', reason: 'bad-answer' });
    expect(elsewhere.requests).toEqual([]);
  });

  it('says Ollama is not running when nothing answers', async () => {
    const port = await getDeadPort();
    expect(await pull(`http://127.0.0.1:${String(port)}`).outcome).toEqual({ state: 'failed', reason: 'not-running' });
  });

  it('tells Ollama going away from a connection that was cut', async () => {
    const runtime = await startMockOllama({ models: [], onPull: (call) => call.part(1, 5, 900) });
    const running = pull(runtime.rootUrl);
    await until(() => running.seen.length > 0, 'the first progress');
    await runtime.close();
    expect(await running.outcome).toEqual({ state: 'failed', reason: 'not-running' });
  });

  it('does not take an answer that just ends for a finished download', async () => {
    const runtime = await ollama((call) => {
      call.part(1, 900, 900);
      call.line({ status: 'writing manifest' });
      call.end();
    });
    expect(await pull(runtime.rootUrl).outcome).toEqual({ state: 'failed', reason: 'cut-off' });
  });

  it('gives up when nothing moves, also while Ollama repeats itself', async () => {
    let repeat: NodeJS.Timeout | undefined;
    let closed: Promise<void> | undefined;
    const runtime = await ollama((call) => {
      closed = call.closed;
      repeat = setInterval(() => call.part(1, 5, 900), 10);
    });
    try {
      expect(await pull(runtime.rootUrl, { stallMs: 200 }).outcome).toEqual({ state: 'failed', reason: 'stalled' });
      // The connection is closed with it, so Ollama stops as well.
      await closed;
    } finally {
      clearInterval(repeat);
    }
  });

  it('is not stuck while a piece is fetched a second time, and the other parts go on counting', async () => {
    let step: NodeJS.Timeout | undefined;
    const runtime = await ollama((call) => {
      call.part(1, 500, 600);
      call.part(2, 0, 400);
      let again = 0;
      // For twice as long as the limit, part 1 comes in again below what was counted already.
      step = setInterval(() => {
        again += 1;
        call.part(1, again, 600);
        if (again < 50) return;
        clearInterval(step);
        call.part(2, 100, 400);
        call.success();
      }, 40);
    });
    try {
      const { outcome, seen } = pull(runtime.rootUrl, { stallMs: 1000 });
      expect(await outcome).toEqual({ state: 'done' });
      expect(seen.map((progress) => progress.doneBytes)).toEqual([500, 600]);
    } finally {
      clearInterval(step);
    }
  });

  it('is more patient while the files are being checked', async () => {
    const runtime = await ollama((call) => {
      call.part(1, 900, 900);
      call.line({ status: 'verifying sha256 digest' });
      setTimeout(() => call.success(), 400);
    });
    expect(await pull(runtime.rootUrl, { stallMs: 100, checkStallMs: 60_000 }).outcome).toEqual({ state: 'done' });
  });

  it('stops when it is cancelled, and closes the connection', async () => {
    let closed: Promise<void> | undefined;
    const runtime = await ollama((call) => {
      closed = call.closed;
      call.part(1, 5, 900);
    });
    const running = pull(runtime.rootUrl);
    await until(() => running.seen.length > 0, 'the first progress');
    running.stop.abort();
    expect(await running.outcome).toEqual({ state: 'cancelled' });
    await closed;
    expect(runtime.installed()).toEqual([]);

    // Stopped before it began: nothing is asked for.
    const before = pullPosts(runtime).length;
    const never = new AbortController();
    never.abort();
    expect(await pull(runtime.rootUrl, { signal: never.signal }).outcome).toEqual({ state: 'cancelled' });
    expect(pullPosts(runtime)).toHaveLength(before);
  });
});

describe('an answer that is not to be trusted', () => {
  const bad = async (onPull: (call: MockPullCall) => void): Promise<PullOutcome> => pull((await ollama(onPull)).rootUrl).outcome;

  it('ends on anything that is not a line of the interface', async () => {
    for (const text of ['<html>hello</html>\n', '"success"\n', '[1,2]\n', 'null\n', '{"error":{"deep":"thing"}}\n']) {
      expect(await bad((call) => call.raw(text)), text).toEqual({ state: 'failed', reason: 'bad-answer' });
    }
  });

  it('reads no line without end, with or without its line break', async () => {
    const long = JSON.stringify({ status: 'x'.repeat(MAX_PULL_LINE) });
    expect(await bad((call) => call.raw(long))).toEqual({ state: 'failed', reason: 'bad-answer' });
    expect(await bad((call) => call.raw(`${long}\n{"status":"success"}\n`))).toEqual({ state: 'failed', reason: 'bad-answer' });
    expect(await bad((call) => call.refuse(500, { error: 'x'.repeat(MAX_PULL_LINE) }))).toEqual({ state: 'failed', reason: 'bad-answer' });
  });

  it('keeps no list of parts without end', async () => {
    expect(
      await bad((call) => {
        for (let part = 0; part <= MAX_PULL_PARTS; part += 1) call.part(part, 1, 2);
        call.success();
      }),
    ).toEqual({ state: 'failed', reason: 'bad-answer' });
  });

  it('counts only figures that can be a size, and parts that are named as one', async () => {
    const runtime = await ollama((call) => {
      for (const total of ['900', -5, 1.5, 1e300, null]) call.line({ status: 'pulling x', digest: mockDigest(1), total, completed: 5 });
      call.line({ status: 'pulling x', digest: '../../etc', total: 900, completed: 900 });
      call.line({ status: 'pulling x', digest: mockDigest(2), total: 100, completed: 1e15 });
      call.line({ status: 7 });
      // More than the whole of a part is the whole of it.
      call.line({ status: 'pulling x', digest: mockDigest(3), total: 100, completed: 500 });
      call.success();
    });
    const { outcome, seen } = pull(runtime.rootUrl);
    expect(await outcome).toEqual({ state: 'done' });
    // An impossible figure counts as nothing yet; one larger than its part counts as the part.
    expect(seen).toEqual([
      { phase: 'downloading', doneBytes: 0, totalBytes: 1000 },
      { phase: 'downloading', doneBytes: 100, totalBytes: 1000 },
    ]);
  });
});

describe('where it may be asked', () => {
  it('refuses any address that is not this computer, before anything is sent', async () => {
    const runtime = await ollama();
    for (const rootUrl of ['http://192.168.1.20:11434', 'http://ollama.example:11434', 'https://127.0.0.1:11434', `http://127.0.0.1.example:${String(runtime.port)}`, 'not an address']) {
      await expect(pull(rootUrl).outcome, rootUrl).rejects.toThrow(/on this computer/);
    }
    expect(runtime.requests).toEqual([]);
  });
});
