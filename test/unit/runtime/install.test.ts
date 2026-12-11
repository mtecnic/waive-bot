import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { downloadVerified, insideDir, readCatalogueFile, readRecord, unpackRunner } from '../../../src/agent-host/runtime/install';
import type { DownloadInput } from '../../../src/agent-host/runtime/install';
import { fixtureBytes, makeZip, sha256Hex, startMockDownloads } from '../../fixtures/mockRuntimeDownloads';
import type { MockDownloadServer } from '../../fixtures/mockRuntimeDownloads';
import { alive, makeRig, until } from './harness';
import type { Rig } from './harness';

/** Against the stand-in download server only. No real download site was contacted. */
let dir: string;
let server: MockDownloadServer;
let rig: Rig | undefined;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waivebot-install-'));
  server = await startMockDownloads();
});
afterEach(async () => {
  await rig?.cleanup();
  rig = undefined;
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

const input = (path: string, body: Buffer, over: Partial<DownloadInput> = {}): DownloadInput & { progress: number[] } => {
  const progress: number[] = [];
  return {
    url: `${server.url}${path}`,
    dest: join(dir, 'out', 'file.bin'),
    bytes: body.length,
    sha256: sha256Hex(body),
    allowed: (url) => url.origin === server.url,
    fetch: (i, init) => fetch(i, init),
    signal: new AbortController().signal,
    onProgress: (n) => progress.push(n),
    progress,
    ...over,
  };
};

describe('downloading one file', () => {
  it('fetches it, reports progress up to the full size, and moves it into place only after the hash matched', async () => {
    const body = fixtureBytes(200_000);
    server.setFile('/model.gguf', { body });
    const job = input('/model.gguf', body);
    expect(await downloadVerified(job)).toEqual({ ok: true, resumedFrom: 0 });
    expect((await readFile(job.dest)).equals(body)).toBe(true);
    expect(await exists(`${job.dest}.part`)).toBe(false);
    expect(job.progress[0]).toBe(0);
    expect(job.progress[job.progress.length - 1]).toBe(body.length);
    expect(job.progress.length).toBeGreaterThanOrEqual(2);
    expect([...job.progress].sort((a, b) => a - b)).toEqual(job.progress);
  });

  it('a download that was cut off is kept and continued from where it stopped', async () => {
    const body = fixtureBytes(300_000, 7);
    server.setFile('/model.gguf', { body, cutAfterBytes: 120_000 });
    const job = input('/model.gguf', body);
    expect(await downloadVerified(job)).toEqual({ ok: false, reason: 'network' });
    expect(await exists(job.dest)).toBe(false);
    const kept = (await stat(`${job.dest}.part`)).size;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThanOrEqual(120_000);

    const again = input('/model.gguf', body);
    expect(await downloadVerified(again)).toEqual({ ok: true, resumedFrom: kept });
    expect(server.requests).toEqual(['GET /model.gguf', `GET /model.gguf bytes=${String(kept)}-`]);
    expect((await readFile(job.dest)).equals(body)).toBe(true);
    // Progress of the second try starts where the first stopped.
    expect(again.progress[0]).toBe(kept);
  });

  it('a server that ignores the request for the rest is read from the start, not appended to', async () => {
    const body = fixtureBytes(100_000, 3);
    server.setFile('/model.gguf', { body, ignoreRange: true });
    const job = input('/model.gguf', body);
    await mkdir(join(dir, 'out'), { recursive: true });
    await writeFile(`${job.dest}.part`, body.subarray(0, 40_000));
    expect(await downloadVerified(job)).toMatchObject({ ok: true });
    expect((await readFile(job.dest)).equals(body)).toBe(true);
  });

  it('a partial file that is not the start of the server\'s file ends in a mismatch and is deleted', async () => {
    const body = fixtureBytes(100_000, 3);
    server.setFile('/model.gguf', { body });
    const job = input('/model.gguf', body);
    await mkdir(join(dir, 'out'), { recursive: true });
    await writeFile(`${job.dest}.part`, fixtureBytes(40_000, 99));
    expect(await downloadVerified(job)).toEqual({ ok: false, reason: 'mismatch' });
    expect(await exists(`${job.dest}.part`)).toBe(false);
    expect(await exists(job.dest)).toBe(false);
    // The next try starts clean and succeeds.
    expect(await downloadVerified(input('/model.gguf', body))).toEqual({ ok: true, resumedFrom: 0 });
  });

  it('a hash mismatch deletes the download and puts nothing in place', async () => {
    const body = fixtureBytes(50_000);
    const tampered = Buffer.from(body);
    tampered[1234] = (tampered[1234] ?? 0) ^ 0xff;
    server.setFile('/runner.zip', { body: tampered });
    const job = input('/runner.zip', body);
    expect(await downloadVerified(job)).toEqual({ ok: false, reason: 'mismatch' });
    expect(await readdir(join(dir, 'out'))).toEqual([]);
  });

  it('a file longer than the catalogue states is stopped and deleted; a shorter one is not installed', async () => {
    const body = fixtureBytes(50_000);
    server.setFile('/big', { body: Buffer.concat([body, fixtureBytes(200_000, 5)]) });
    expect(await downloadVerified(input('/big', body))).toEqual({ ok: false, reason: 'too-large' });
    expect(await readdir(join(dir, 'out'))).toEqual([]);

    server.setFile('/short', { body: body.subarray(0, 10_000) });
    expect((await downloadVerified(input('/short', body))).ok).toBe(false);
    expect(await exists(join(dir, 'out', 'file.bin'))).toBe(false);
  });

  it('an address off the list is not contacted, and neither is a redirect that leaves it', async () => {
    const body = fixtureBytes(1000);
    const other = await startMockDownloads({ '/model.gguf': { body } });
    try {
      expect(await downloadVerified(input('/model.gguf', body, { url: `${other.url}/model.gguf` }))).toEqual({ ok: false, reason: 'refused-address' });
      server.setRedirect('/moved', `${other.url}/model.gguf`);
      expect(await downloadVerified(input('/moved', body))).toEqual({ ok: false, reason: 'refused-address' });
      expect(other.requests).toEqual([]);
      // A redirect that stays on the list is followed.
      server.setFile('/model.gguf', { body });
      server.setRedirect('/here', '/model.gguf');
      expect(await downloadVerified(input('/here', body))).toMatchObject({ ok: true });
    } finally {
      await other.close();
    }
  });

  it('a missing file and a stopped download say so', async () => {
    const body = fixtureBytes(400_000);
    expect(await downloadVerified(input('/nothing', body))).toEqual({ ok: false, reason: 'http' });
    server.setFile('/slow', { body, chunkDelayMs: 20 });
    const stop = new AbortController();
    const job = input('/slow', body, { signal: stop.signal, onProgress: (n) => n > 30_000 && stop.abort() });
    expect(await downloadVerified(job)).toEqual({ ok: false, reason: 'aborted' });
    // What arrived is kept for the next try.
    expect((await stat(`${job.dest}.part`)).size).toBeGreaterThan(0);
  });
});

describe('unpacking a runner archive', () => {
  it('writes the files under the folder and makes the program runnable', async () => {
    const archive = join(dir, 'runner.zip');
    await writeFile(archive, makeZip({ 'build/bin/llama-server': '#!/bin/sh\n', 'build/bin/libllama.so': fixtureBytes(5000), 'LICENSE': 'MIT' }));
    const folder = join(dir, 'bin', 'b1-cpu');
    expect(await unpackRunner(archive, folder, 'build/bin/llama-server')).toEqual({ ok: true });
    expect(await readFile(join(folder, 'build/bin/llama-server'), 'utf8')).toBe('#!/bin/sh\n');
    // Windows has no "may be run" mark on a file; there the name alone decides.
    if (process.platform !== 'win32') expect(((await stat(join(folder, 'build/bin/llama-server'))).mode & 0o111) !== 0).toBe(true);
    expect((await stat(join(folder, 'build/bin/libllama.so'))).size).toBe(5000);
  });

  it.each(['../outside', '/abs/llama-server', 'a/../../b', 'C:/x', 'a//b'])('refuses the whole archive for the entry name %s', async (name) => {
    const archive = join(dir, 'runner.zip');
    await writeFile(archive, makeZip({ 'llama-server': 'ok', [name]: 'escape' }));
    const folder = join(dir, 'bin', 'b1-cpu');
    expect((await unpackRunner(archive, folder, 'llama-server')).ok).toBe(false);
    expect(await exists(folder)).toBe(false);
    expect(await exists(join(dir, 'outside'))).toBe(false);
    expect(await exists(join(dir, 'bin', 'outside'))).toBe(false);
  });

  it('refuses an archive without the program it should hold, and a file that is not an archive', async () => {
    const archive = join(dir, 'runner.zip');
    await writeFile(archive, makeZip({ 'readme.txt': 'no program here' }));
    expect(await unpackRunner(archive, join(dir, 'bin', 'x'), 'llama-server')).toMatchObject({ ok: false });
    await writeFile(archive, fixtureBytes(3000));
    expect(await unpackRunner(archive, join(dir, 'bin', 'x'), 'llama-server')).toMatchObject({ ok: false });
  });

  it('paths in the record stay inside the runtime folder', () => {
    expect(insideDir('/data/runtime', 'models/a.gguf')).toBe(join('/data/runtime', 'models', 'a.gguf'));
    for (const bad of ['', '../x', '/etc/passwd', 'a/../../x', 'C:\\x', '\\\\server\\share', 'a\0b']) expect(insideDir('/data/runtime', bad)).toBeNull();
  });
});

describe('install through the supervisor, with a catalogue and a download site supplied by the test', () => {
  const GIB = 1024 ** 3;
  const mockBinarySource = (): Promise<string> => readFile(join(__dirname, '../../fixtures/mockLlamaBinary.mjs'), 'utf8');

  const setUp = async (options: { tamperModel?: boolean; modelDelayMs?: number } = {}): Promise<{ model: Buffer; zip: Buffer; cataloguePath: string }> => {
    const zip = makeZip({ 'bin/llama-server.mjs': await mockBinarySource(), 'bin/LICENSE': 'stand-in' });
    const model = fixtureBytes(250_000, 11);
    const served = Buffer.from(model);
    if (options.tamperModel === true) served[10] = (served[10] ?? 0) ^ 1;
    server.setFile('/builds/runner.zip', { body: zip });
    server.setFile('/models/tiny-q4.gguf', { body: served, ...(options.modelDelayMs !== undefined ? { chunkDelayMs: options.modelDelayMs } : {}) });
    const cataloguePath = join(dir, 'catalogue.json');
    await writeFile(
      cataloguePath,
      JSON.stringify({
        date: '2026-12-01',
        builds: [{ platform: process.platform, arch: process.arch, backend: 'cpu', version: 'b1', path: 'builds/runner.zip', sha256: sha256Hex(zip), bytes: zip.length, binary: 'bin/llama-server.mjs' }],
        models: [
          {
            id: 'tiny',
            label: 'Tiny stand-in',
            note: 'For tests.',
            trainedContext: 32_768,
            quants: [
              { quant: 'q4', bytes: model.length, minRamBytes: 4 * GIB },
              { quant: 'q8', bytes: model.length * 2, minRamBytes: 512 * GIB },
            ],
            files: [{ quant: 'q4', path: 'models/tiny-q4.gguf', sha256: sha256Hex(model), bytes: model.length }],
          },
        ],
      }),
    );
    return { model, zip, cataloguePath };
  };

  const installRig = async (cataloguePath: string): Promise<Rig> =>
    makeRig({
      settings: { binaryPath: undefined, modelPath: undefined, catalogueModelId: 'tiny', quant: 'q4' },
      deps: { overrides: { nodeBinary: true, cataloguePath, downloadBase: server.url } },
    });

  it('the catalogue shows the test\'s model with the size that fits this computer', async () => {
    const { cataloguePath } = await setUp();
    rig = await installRig(cataloguePath);
    const catalogue = await rig.runtime.catalogue();
    expect(catalogue.date).toBe('2026-12-01');
    expect(catalogue.models).toHaveLength(1);
    // 32 GiB in the test's hardware: q8 states a need it cannot meet.
    expect(catalogue.models[0]).toMatchObject({ id: 'tiny', recommendedQuant: 'q4', trainedContext: 32_768 });
    expect(catalogue.models[0]).not.toHaveProperty('files');
  });

  it('downloads the runner and the model with progress, verifies both, records them, and the runner then starts', async () => {
    const { cataloguePath, model } = await setUp();
    rig = await installRig(cataloguePath);
    expect(rig.runtime.status().state).toBe('not-set-up');
    expect(await rig.runtime.install({ modelId: 'tiny', quant: 'q4' })).toEqual({ ok: true });

    const downloading = rig.statuses.filter((s) => s.state === 'downloading');
    expect(downloading.some((s) => s.progress?.what === 'runner')).toBe(true);
    expect(downloading.some((s) => s.progress?.what === 'model' && s.progress.receivedBytes === model.length && s.progress.totalBytes === model.length)).toBe(true);
    expect(rig.runtime.status().state).toBe('installed');

    const runtimeDir = join(rig.dir, 'runtime');
    const record = await readRecord(runtimeDir);
    expect(record.runner).toMatchObject({ version: 'b1', backend: 'cpu', folder: 'bin/b1-cpu', binary: 'bin/llama-server.mjs' });
    expect(record.models).toEqual([{ id: 'tiny', quant: 'q4', file: 'models/tiny-q4.gguf', sha256: sha256Hex(model), bytes: model.length }]);
    expect((await readFile(join(runtimeDir, 'models', 'tiny-q4.gguf'))).equals(model)).toBe(true);
    // The archive is not kept once it is unpacked.
    expect(await readdir(join(runtimeDir, 'downloads'))).toEqual([]);

    const status = await rig.runtime.start();
    expect(status).toMatchObject({ state: 'ready', model: 'tiny-q4.gguf', perSlotContext: 16_384 });
    expect(rig.specs[0]?.args[0]).toBe(join(runtimeDir, 'bin', 'b1-cpu', 'bin', 'llama-server.mjs'));

    // A second install of the same things fetches nothing.
    await rig.runtime.stop();
    const before = server.requests.length;
    expect(await rig.runtime.install({ modelId: 'tiny', quant: 'q4' })).toEqual({ ok: true });
    expect(server.requests.length).toBe(before);
  });

  it('a model whose hash does not match is deleted, nothing is recorded for it, and the status says so in words', async () => {
    const { cataloguePath } = await setUp({ tamperModel: true });
    rig = await installRig(cataloguePath);
    const result = await rig.runtime.install({ modelId: 'tiny', quant: 'q4' });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/is not the file that was expected, so it was deleted and nothing was installed/);
    expect(rig.runtime.status()).toMatchObject({ state: 'failed', error: result.message });
    const runtimeDir = join(rig.dir, 'runtime');
    expect(await readdir(join(runtimeDir, 'models'))).toEqual([]);
    expect((await readRecord(runtimeDir)).models).toEqual([]);
    expect((await rig.runtime.start()).error).toMatch(/No model file has been chosen yet/);
  });

  it('a download can be stopped, leaves the runner as it was, and continues from where it stopped', async () => {
    const { cataloguePath, model } = await setUp({ modelDelayMs: 15 });
    rig = await installRig(cataloguePath);
    const pending = rig.runtime.install({ modelId: 'tiny', quant: 'q4' });
    await until(() => rig?.statuses.some((s) => s.progress?.what === 'model' && s.progress.receivedBytes > 20_000) === true);
    // While a download runs the runner is not started and a second download is refused.
    expect((await rig.runtime.install({ modelId: 'tiny', quant: 'q4' })).ok).toBe(false);
    rig.runtime.cancelInstall();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/was stopped/);
    expect(rig.runtime.status().state).not.toBe('failed');
    const part = join(rig.dir, 'runtime', 'models', 'tiny-q4.gguf.part');
    const kept = (await stat(part)).size;
    expect(kept).toBeGreaterThan(0);

    server.setFile('/models/tiny-q4.gguf', { body: model });
    expect(await rig.runtime.install({ modelId: 'tiny', quant: 'q4' })).toEqual({ ok: true });
    expect(server.requests[server.requests.length - 1]).toBe(`GET /models/tiny-q4.gguf bytes=${String(kept)}-`);
  });

  it('a long download answers within the reply window and finishes as status', async () => {
    const { cataloguePath } = await setUp({ modelDelayMs: 10 });
    rig = await makeRig({
      settings: { binaryPath: undefined, modelPath: undefined },
      deps: { overrides: { nodeBinary: true, cataloguePath, downloadBase: server.url }, tuning: { replyWaitMs: 60, progressEveryMs: 0, stopGraceMs: 20, healthPollMs: 25 } },
    });
    const answer = await rig.runtime.install({ modelId: 'tiny', quant: 'q4' });
    expect(answer.ok).toBe(true);
    expect(answer.message).toMatch(/download is running/);
    expect(rig.runtime.status().state).toBe('downloading');
    expect(await rig.runtime.installOutcome()).toEqual({ ok: true });
    expect((await rig.runtime.settled()).state).toBe('installed');
  });

  it('remove stops a runner the app installed and deletes what it downloaded; with nothing downloaded it says so', async () => {
    const { cataloguePath } = await setUp();
    rig = await installRig(cataloguePath);
    expect(await rig.runtime.remove()).toMatchObject({ ok: false, message: expect.stringMatching(/nothing the app downloaded/) as string });
    await rig.runtime.install({ modelId: 'tiny', quant: 'q4' });
    await rig.runtime.start();
    const pid = rig.procs[0]?.pid as number;
    expect(await rig.runtime.remove()).toEqual({ ok: true });
    expect(alive(pid)).toBe(false);
    const runtimeDir = join(rig.dir, 'runtime');
    for (const name of ['bin', 'models', 'runtime.json']) expect(await exists(join(runtimeDir, name))).toBe(false);
    expect(rig.runtime.status().state).toBe('not-set-up');
  });

  it('remove does not touch a model file the owner chose', async () => {
    const { cataloguePath } = await setUp();
    rig = await makeRig({ deps: { overrides: { nodeBinary: true, cataloguePath, downloadBase: server.url } } });
    await rig.runtime.remove();
    expect(await exists(rig.modelPath)).toBe(true);
    expect((await rig.runtime.start()).state).toBe('ready');
  });

  it('nothing but the stand-in site is contacted, and a model the catalogue does not hold is refused', async () => {
    const { cataloguePath } = await setUp();
    rig = await installRig(cataloguePath);
    const result = await rig.runtime.install({ modelId: 'something-else', quant: 'q4' });
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/not available in this version/) as string });
    expect(server.requests).toEqual([]);
    expect(rig.runtime.status().state).toBe('not-set-up');
  });
});

describe('without a catalogue from a test (the shipped state)', () => {
  it('install refuses in words, fetches nothing, and the catalogue is empty', async () => {
    const calls: string[] = [];
    rig = await makeRig({
      settings: { binaryPath: undefined, modelPath: undefined },
      deps: {
        overrides: { nodeBinary: true },
        fetch: (i) => {
          calls.push(String(i));
          return Promise.reject(new Error('must not be called'));
        },
      },
    });
    expect(await rig.runtime.catalogue()).toMatchObject({ models: [], downloadHosts: ['github.com', 'objects.githubusercontent.com', 'huggingface.co'] });
    const result = await rig.runtime.install({ modelId: 'qwen3-8b', quant: 'q4_k_m' });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/Automatic download is not available in this version/);
    expect(calls).toEqual([]);
    expect(rig.runtime.status()).toEqual({ state: 'not-set-up', restarts: 0 });
  });

  it('a catalogue file that is not a catalogue offers nothing', async () => {
    const path = join(dir, 'bad.json');
    await writeFile(path, JSON.stringify({ date: '2026-12-01', builds: [{ sha256: 'short' }], models: [] }));
    expect(await readCatalogueFile(path)).toBeNull();
    expect(await readCatalogueFile(join(dir, 'missing.json'))).toBeNull();
    await writeFile(path, 'not json');
    expect(await readCatalogueFile(path)).toBeNull();
  });
});
