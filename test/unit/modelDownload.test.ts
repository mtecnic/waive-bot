import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createModelDownloads, ollamaFreeBytes, ollamaHere } from '../../src/agent-host/modelDownload';
import type { ModelDownloadDeps, ModelDownloads } from '../../src/agent-host/modelDownload';
import { probeOllama } from '../../src/providers/local/ollama';
import type { DetectedRuntime } from '../../src/shared/models';
import { findOffer, ModelDownloadStatus } from '../../src/shared/modelOffers';
import type { ModelOfferId } from '../../src/shared/modelOffers';
import { startMockOllama } from '../fixtures/mockRuntimes';
import type { MockOllamaRuntime, MockPullCall } from '../fixtures/mockRuntimes';
import { until } from '../fixtures/waits';

const GIB = 1024 ** 3;
const ID: ModelOfferId = 'qwen3.5-9b';
const SIZE = findOffer(ID)?.downloadBytes ?? 0;

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((work) => work()));
});

async function ollama(onPull?: (call: MockPullCall) => void): Promise<MockOllamaRuntime> {
  const runtime = await startMockOllama({ models: [], ...(onPull !== undefined ? { onPull } : {}) });
  cleanup.push(() => runtime.close());
  return runtime;
}

const look = async (runtime: MockOllamaRuntime): Promise<DetectedRuntime[]> => {
  const found = await probeOllama(runtime.rootUrl, { fetch, signal: AbortSignal.timeout(5000) });
  return found === undefined ? [] : [found];
};

interface Rig {
  downloads: ModelDownloads;
  told: ModelDownloadStatus[];
  audit: Parameters<ModelDownloadDeps['audit']>[0][];
}
function rig(runtime: MockOllamaRuntime | null, more: Partial<ModelDownloadDeps> = {}): Rig {
  const told: ModelDownloadStatus[] = [];
  const audit: Rig['audit'] = [];
  let clock = 0;
  const downloads = createModelDownloads({
    detect: () => (runtime === null ? Promise.resolve([]) : look(runtime)),
    memoryBytes: () => Promise.resolve(16 * GIB),
    freeBytes: () => Promise.resolve(null),
    onStatus: (status) => told.push(status),
    audit: (entry) => audit.push(entry),
    // Every look at the clock is a second later, so no update is held back.
    now: () => (clock += 1000),
    ...more,
  });
  cleanup.push(() => downloads.shutdown());
  return { downloads, told, audit };
}
const ended = (told: ModelDownloadStatus[]): Promise<ModelDownloadStatus> => until(() => told.find((status) => status.state !== 'running' && status.state !== 'none'), 'the end of the download');
const pulls = (runtime: MockOllamaRuntime): number => runtime.requests.filter((path) => path === '/api/pull').length;

describe('the one model download', () => {
  it('starts on request, tells how it goes and ends with the model there', async () => {
    const runtime = await ollama();
    const { downloads, told, audit } = rig(runtime);
    expect(downloads.status()).toEqual({ state: 'none' });
    // Nothing begins by itself.
    expect(runtime.requests).toEqual([]);
    expect(await downloads.start({ offerId: ID })).toEqual({ ok: true });
    expect(await ended(told)).toMatchObject({ state: 'done', offerId: ID });
    expect(told[0]).toMatchObject({ state: 'running', phase: 'starting', doneBytes: 0, totalBytes: SIZE });
    expect(runtime.installed()).toEqual(['qwen3.5:9b']);
    expect(runtime.posts.map((post) => post.body)).toEqual([{ model: 'qwen3.5:9b', stream: true }]);
    expect(new Set(told.map((status) => (status.state === 'none' ? '' : status.run))).size).toBe(1);
    for (const status of told) expect(ModelDownloadStatus.safeParse(status).success).toBe(true);
    expect(audit.map((entry) => [entry.action, entry.status, entry.resource])).toEqual([
      ['model-download', 'started', 'qwen3.5:9b'],
      ['model-download', 'done', 'qwen3.5:9b'],
    ]);
  });

  it('refuses an id that is not on the list and a model that does not fit, and asks nobody', async () => {
    const runtime = await ollama();
    const { downloads } = rig(runtime);
    expect(await downloads.start({ offerId: 'llama3:8b' as ModelOfferId })).toEqual({ ok: false, reason: 'too-big' });
    expect(await downloads.start({ offerId: 'qwen4-35b' })).toEqual({ ok: false, reason: 'too-big' });
    const unknown = rig(runtime, { memoryBytes: () => Promise.reject(new Error('no answer')) });
    expect(await unknown.downloads.start({ offerId: 'qwen3.5-4b' })).toEqual({ ok: false, reason: 'too-big' });
    expect(runtime.requests).toEqual([]);
  });

  it('asks only an Ollama on this computer', async () => {
    const runtime = await ollama();
    const [here] = await look(runtime);
    if (here === undefined) throw new Error('the stand-in was not recognised');
    const others: DetectedRuntime[] = [
      { ...here, location: 'network', host: '192.168.1.20', rootUrl: 'http://192.168.1.20:11434' },
      // Says it is here, by an address that is not.
      { ...here, rootUrl: 'http://192.168.1.20:11434' },
      { ...here, kind: 'openai-compatible' },
      { ...here, kind: 'lmstudio' },
    ];
    expect(ollamaHere(others)).toBeUndefined();
    expect(ollamaHere([...others, here])).toBe(here);
    const { downloads, told } = rig(runtime, { detect: () => Promise.resolve(others) });
    expect(await downloads.start({ offerId: ID })).toEqual({ ok: false, reason: 'no-ollama' });
    expect(await rig(null).downloads.start({ offerId: ID })).toEqual({ ok: false, reason: 'no-ollama' });
    expect(told).toEqual([]);
    expect(pulls(runtime)).toBe(0);
  });

  it('runs one at a time, also for two clicks in the same moment', async () => {
    const calls: MockPullCall[] = [];
    const runtime = await ollama((call) => calls.push(call));
    const { downloads, told } = rig(runtime);
    const answers = await Promise.all([downloads.start({ offerId: ID }), downloads.start({ offerId: 'qwen3.5-4b' })]);
    expect(answers).toEqual([{ ok: true }, { ok: false, reason: 'busy' }]);
    await until(() => calls.length > 0, 'the request');
    expect(await downloads.start({ offerId: 'qwen3.5-4b' })).toEqual({ ok: false, reason: 'busy' });
    calls[0]?.success();
    await ended(told);
    expect(pulls(runtime)).toBe(1);
    // Free again afterwards.
    expect(await downloads.start({ offerId: 'qwen3.5-4b' })).toEqual({ ok: true });
  });

  it('stops on request, and goes on when asked again', async () => {
    const calls: MockPullCall[] = [];
    const runtime = await ollama((call) => {
      calls.push(call);
      call.part(1, 4_000_000_000, SIZE);
    });
    const { downloads, told } = rig(runtime);
    await downloads.start({ offerId: ID });
    await until(() => told.some((status) => status.state === 'running' && status.phase === 'downloading'), 'the first progress');
    downloads.cancel();
    expect(await ended(told)).toMatchObject({ state: 'cancelled', offerId: ID, doneBytes: 4_000_000_000 });
    await calls[0]?.closed;

    told.length = 0;
    expect(await downloads.start({ offerId: ID })).toEqual({ ok: true });
    await until(() => calls.length === 2, 'the second request');
    calls[1]?.success();
    expect(await ended(told)).toMatchObject({ state: 'done' });
  });

  it('says why it failed, with nothing but the reason in the record', async () => {
    const runtime = await ollama((call) => {
      call.line({ error: 'something of its own at C:\\Users\\owner' });
      call.end();
    });
    const { downloads, told, audit } = rig(runtime);
    await downloads.start({ offerId: ID });
    expect(await ended(told)).toMatchObject({ state: 'failed', reason: 'other', said: 'something of its own at C:\\Users\\owner' });
    expect(audit.at(-1)).toEqual({ action: 'model-download', status: 'failed', resource: 'qwen3.5:9b', detail: 'other' });
  });

  it('gives up a download that stands still', async () => {
    const runtime = await ollama((call) => call.part(1, 5, SIZE));
    const { downloads, told } = rig(runtime, { stallMs: 100 });
    await downloads.start({ offerId: ID });
    expect(await ended(told)).toMatchObject({ state: 'failed', reason: 'stalled' });
  });

  it('closes the connection when the app closes, and starts nothing after that', async () => {
    const calls: MockPullCall[] = [];
    const runtime = await ollama((call) => {
      calls.push(call);
      call.part(1, 5, SIZE);
    });
    const { downloads } = rig(runtime);
    await downloads.start({ offerId: ID });
    await until(() => calls.length > 0, 'the request');
    await downloads.shutdown();
    await calls[0]?.closed;
    expect(downloads.status()).toMatchObject({ state: 'cancelled' });
    expect(await downloads.start({ offerId: ID })).toEqual({ ok: false, reason: 'busy' });
    expect(pulls(runtime)).toBe(1);
  });

  it('holds the page back from a flood of updates, but never the last word', async () => {
    const runtime = await ollama((call) => {
      for (let done = 1; done <= 500; done += 1) call.part(1, done, SIZE);
      call.success();
    });
    const { downloads, told } = rig(runtime, { now: () => 0 });
    await downloads.start({ offerId: ID });
    expect(await ended(told)).toMatchObject({ state: 'done' });
    // The start, the change to downloading, and the end.
    expect(told.map((status) => (status.state === 'running' ? status.phase : status.state))).toEqual(['starting', 'downloading', 'done']);
  });
});

describe('free disk space', () => {
  it('stops before the start when there is too little, and lets the owner go ahead', async () => {
    const runtime = await ollama();
    const { downloads, told } = rig(runtime, { freeBytes: () => Promise.resolve(SIZE) });
    const answer = await downloads.start({ offerId: ID });
    expect(answer).toEqual({ ok: false, reason: 'low-disk', freeBytes: SIZE, neededBytes: SIZE + 500_000_000 });
    expect(pulls(runtime)).toBe(0);
    expect(await downloads.start({ offerId: ID, anyway: true })).toEqual({ ok: true });
    expect(await ended(told)).toMatchObject({ state: 'done' });
  });

  it('counts what an interrupted download already fetched', async () => {
    const runtime = await ollama((call) => {
      call.part(1, 6_000_000_000, SIZE);
      call.line({ error: 'max retries exceeded' });
      call.end();
    });
    let free = SIZE * 2;
    const { downloads, told } = rig(runtime, { freeBytes: () => Promise.resolve(free) });
    await downloads.start({ offerId: ID });
    await ended(told);
    free = 2_000_000_000;
    expect(await downloads.start({ offerId: ID })).toEqual({ ok: true });
  });

  it('is read where Ollama keeps its models, and is unknown when that folder is not there', async () => {
    const home = await mkdtemp(join(tmpdir(), 'waivebot-disk-'));
    cleanup.push(() => rm(home, { recursive: true, force: true }));
    expect(await ollamaFreeBytes(undefined, home)).toBeNull();
    await mkdir(join(home, '.ollama'));
    expect(await ollamaFreeBytes(undefined, home)).toBeGreaterThan(0);
    // A folder of the owner's choice is the only one looked at, and is written as Ollama itself reads it.
    const chosen = join(home, 'elsewhere');
    expect(await ollamaFreeBytes(chosen, home)).toBeNull();
    await mkdir(chosen);
    expect(await ollamaFreeBytes(` "${chosen}" `, home)).toBeGreaterThan(0);
    await writeFile(join(home, 'file'), '');
    expect(await ollamaFreeBytes(join(home, 'file'), home)).toBeNull();
    expect(await ollamaFreeBytes('models', home)).toBeNull();
  });
});
