import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkAnswer, IDLE_CLOSE_MS, ImageService, JOB_TIMEOUT_MS } from '../../../src/main/images/imageService';
import type { ImageWorkerWindow } from '../../../src/main/images/imageService';
import { gifBytes, jpegBytes, pngBytes } from './samples';
import { WAIT_MS, quiet } from '../../fixtures/waits';

const LIMITS = { maxEdge: 1568, maxBytes: 4 * 1024 * 1024 };
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

interface Job {
  id: number;
  bytes: Uint8Array;
  mediaType: string;
  maxEdge: number;
  maxBytes: number;
}

class FakeWindow implements ImageWorkerWindow {
  jobs: Job[] = [];
  destroyed = false;
  private result: ((payload: unknown) => void)[] = [];
  private gone: (() => void)[] = [];
  send(payload: unknown): void {
    this.jobs.push(payload as Job);
  }
  onResult(listener: (payload: unknown) => void): void {
    this.result.push(listener);
  }
  onGone(listener: () => void): void {
    this.gone.push(listener);
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const listener of this.gone) listener();
  }
  answer(payload: unknown): void {
    for (const listener of this.result) listener(payload);
  }
  crash(): void {
    this.destroy();
  }
}

class FakeTimers {
  private next = 1;
  pending = new Map<number, { fn: () => void; ms: number }>();
  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = this.next++;
    this.pending.set(id, { fn, ms });
    return id;
  };
  clearTimeout = (handle: unknown): void => {
    this.pending.delete(handle as number);
  };
  fire(ms: number): void {
    for (const [id, timer] of [...this.pending]) {
      if (timer.ms !== ms) continue;
      this.pending.delete(id);
      timer.fn();
    }
  }
  count(ms: number): number {
    return [...this.pending.values()].filter((timer) => timer.ms === ms).length;
  }
}

let dir: string;
let quarantineDir: string;
let windows: FakeWindow[];
let timers: FakeTimers;
let service: ImageService;
const logged: string[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waivebot-images-'));
  quarantineDir = join(dir, 'attachments', 'quarantine');
  await mkdir(quarantineDir, { recursive: true });
  windows = [];
  timers = new FakeTimers();
  logged.length = 0;
  service = new ImageService({
    quarantineDir,
    createWindow: () => {
      const created = new FakeWindow();
      windows.push(created);
      return Promise.resolve(created);
    },
    timers,
    log: (message) => logged.push(message),
  });
});

afterEach(async () => {
  service.dispose();
  await rm(dir, { recursive: true, force: true });
});

/** Waits until the newest window has been handed `count` jobs. */
async function jobs(count: number, windowIndex = windows.length - 1): Promise<Job[]> {
  // By the clock, not by a count of turns: the service reads the disk first, and that takes as long as it takes.
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const got = windows[Math.max(0, windowIndex)]?.jobs ?? [];
    if (got.length >= count) return got;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`the worker was not handed ${String(count)} job(s)`);
}

describe('ImageService (P-101, P-314): untrusted pictures are decoded only in the worker', () => {
  it('passes a small picture through with no window and no decoding', async () => {
    const bytes = pngBytes(630, 138, 500);
    expect(await service.prepare({ bytes }, LIMITS)).toEqual({ ok: true, mediaType: 'image/png', dataBase64: Buffer.from(bytes).toString('base64'), width: 630, height: 138 });
    expect(windows).toHaveLength(0);
  });

  it('refuses an oversized or impossible picture before any window exists', async () => {
    expect(await service.prepare({ bytes: pngBytes(20_000, 20_000) }, LIMITS)).toEqual({ ok: false, reason: 'too-many-pixels' });
    expect(await service.prepare({ bytes: pngBytes(10, 10, 10 * 1024 * 1024 + 1) }, LIMITS)).toEqual({ ok: false, reason: 'too-large' });
    expect(await service.prepare({ bytes: new TextEncoder().encode('MZ not a picture') }, LIMITS)).toEqual({ ok: false, reason: 'not-an-image' });
    expect(windows).toHaveLength(0);
  });

  it('reads a picture named by hash from quarantine and from nowhere else', async () => {
    const bytes = jpegBytes(640, 480, 300);
    await writeFile(join(quarantineDir, sha(bytes)), bytes);
    expect(await service.prepare({ sha256: sha(bytes) }, LIMITS)).toMatchObject({ ok: true, mediaType: 'image/jpeg', width: 640, height: 480 });
    expect(await service.prepare({ sha256: 'f'.repeat(64) }, LIMITS)).toEqual({ ok: false, reason: 'not-found' });
    await writeFile(join(dir, 'attachments', 'outside.png'), pngBytes(10, 10));
    for (const name of ['../outside.png', '..%2foutside.png', 'A'.repeat(64), '']) {
      expect(await service.prepare({ sha256: name }, LIMITS)).toEqual({ ok: false, reason: 'not-found' });
    }
    expect(windows).toHaveLength(0);
  });

  it('hands a large picture to the worker, checks the answer and caches it by hash and edge', async () => {
    const bytes = pngBytes(4032, 3024, 2000);
    const scaled = jpegBytes(1568, 1176, 900);
    const first = service.prepare({ bytes }, LIMITS);
    const [job] = await jobs(1);
    expect(job).toMatchObject({ mediaType: 'image/png', maxEdge: 1568, maxBytes: LIMITS.maxBytes });
    expect(Buffer.from(job?.bytes ?? []).equals(Buffer.from(bytes))).toBe(true);
    windows[0]?.answer({ id: job?.id, ok: true, mediaType: 'image/jpeg', bytes: scaled, width: 1, height: 1 });
    // The size comes from the returned bytes' own header, not from what the page claims.
    expect(await first).toEqual({ ok: true, mediaType: 'image/jpeg', dataBase64: Buffer.from(scaled).toString('base64'), width: 1568, height: 1176 });

    const cached = join(dir, 'attachments', 'images', `${sha(bytes)}-1568.jpg`);
    expect(Buffer.from(await readFile(cached)).equals(Buffer.from(scaled))).toBe(true);
    // The same picture again: answered from the cache, the worker is not asked.
    expect(await service.prepare({ bytes }, LIMITS)).toMatchObject({ ok: true, width: 1568, height: 1176 });
    expect(windows[0]?.jobs).toHaveLength(1);
    // A different edge is a different copy.
    const smaller = service.prepare({ bytes }, { maxEdge: 512, maxBytes: LIMITS.maxBytes });
    const again = await jobs(2);
    windows[0]?.answer({ id: again[1]?.id, ok: true, mediaType: 'image/png', bytes: pngBytes(512, 384, 400) });
    expect(await smaller).toMatchObject({ ok: true, mediaType: 'image/png', width: 512, height: 384 });
    expect((await readdir(join(dir, 'attachments', 'images'))).sort()).toEqual([`${sha(bytes)}-1568.jpg`, `${sha(bytes)}-512.png`]);
  });

  it('re-encodes a GIF even when it is small', async () => {
    const pending = service.prepare({ bytes: gifBytes(20, 20) }, LIMITS);
    const [job] = await jobs(1);
    expect(job?.mediaType).toBe('image/gif');
    windows[0]?.answer({ id: job?.id, ok: true, mediaType: 'image/png', bytes: pngBytes(20, 20) });
    expect(await pending).toMatchObject({ ok: true, mediaType: 'image/png' });
  });

  it('treats what the page answers as untrusted', async () => {
    const opts = { maxEdge: 1568, maxBytes: 1000 };
    expect(checkAnswer({ ok: true, mediaType: 'image/jpeg', bytes: jpegBytes(1568, 100, 1001) }, opts)).toEqual({ ok: false, reason: 'failed' });
    expect(checkAnswer({ ok: true, mediaType: 'image/jpeg', bytes: jpegBytes(1569, 100) }, opts)).toEqual({ ok: false, reason: 'failed' });
    expect(checkAnswer({ ok: true, mediaType: 'image/jpeg', bytes: pngBytes(10, 10) }, opts)).toEqual({ ok: false, reason: 'failed' });
    expect(checkAnswer({ ok: true, mediaType: 'image/svg+xml', bytes: pngBytes(10, 10) }, opts)).toEqual({ ok: false, reason: 'failed' });
    expect(checkAnswer({ ok: true, mediaType: 'image/png', bytes: 'iVBORw0KGgo=' }, opts)).toEqual({ ok: false, reason: 'failed' });
    expect(checkAnswer({ ok: true, mediaType: 'image/png', bytes: new Uint8Array(0) }, opts)).toEqual({ ok: false, reason: 'failed' });
    expect(checkAnswer('<script>', opts)).toEqual({ ok: false, reason: 'failed' });
    expect(checkAnswer({ ok: false, reason: 'x'.repeat(500) }, opts)).toEqual({ ok: false, reason: 'x'.repeat(40) });
    expect(checkAnswer({ ok: false }, opts)).toEqual({ ok: false, reason: 'failed' });

    const pending = service.prepare({ bytes: pngBytes(3000, 3000) }, LIMITS);
    const [job] = await jobs(1);
    windows[0]?.answer({ id: job?.id, ok: true, mediaType: 'image/jpeg', bytes: jpegBytes(3000, 3000) });
    expect(await pending).toEqual({ ok: false, reason: 'failed' });
    // A bad answer is not cached.
    await expect(readdir(join(dir, 'attachments', 'images'))).rejects.toThrow();
  });

  it('runs one job at a time', async () => {
    const a = service.prepare({ bytes: pngBytes(3000, 2000, 100) }, LIMITS);
    const b = service.prepare({ bytes: pngBytes(2000, 3000, 101) }, LIMITS);
    const first = await jobs(1);
    // A real wait: the second job would be handed over after its own look at the disk, and while the first is
    // still being worked on nothing later shows that it was held back.
    await quiet();
    expect(windows).toHaveLength(1);
    expect(windows[0]?.jobs).toHaveLength(1);
    // An answer for a job that is not the one waiting is ignored.
    windows[0]?.answer({ id: 999, ok: true, mediaType: 'image/jpeg', bytes: jpegBytes(10, 10) });
    await quiet();
    expect(windows[0]?.jobs).toHaveLength(1);
    // Which of the two reached the worker first is not fixed (each looks in the cache first); only one is there at a time.
    windows[0]?.answer({ id: first[0]?.id, ok: true, mediaType: 'image/jpeg', bytes: jpegBytes(1568, 1045) });
    const second = await jobs(2);
    expect(second[1]?.id).not.toBe(first[0]?.id);
    windows[0]?.answer({ id: second[1]?.id, ok: true, mediaType: 'image/jpeg', bytes: jpegBytes(1045, 1568) });
    const sizes = (await Promise.all([a, b])).map((result) => (result.ok ? `${String(result.width)}x${String(result.height)}` : result.reason));
    expect(sizes.sort()).toEqual(['1045x1568', '1568x1045']);
  });

  it('gives a job 15 seconds, then destroys the window; the next job gets a fresh one', async () => {
    expect(JOB_TIMEOUT_MS).toBe(15_000);
    const stuck = service.prepare({ bytes: pngBytes(3000, 2000, 100) }, LIMITS);
    const [job] = await jobs(1);
    timers.fire(JOB_TIMEOUT_MS);
    expect(await stuck).toEqual({ ok: false, reason: 'timeout' });
    expect(windows[0]?.destroyed).toBe(true);
    // The late answer of the abandoned job changes nothing.
    windows[0]?.answer({ id: job?.id, ok: true, mediaType: 'image/jpeg', bytes: jpegBytes(10, 10) });

    const next = service.prepare({ bytes: pngBytes(3000, 2000, 102) }, LIMITS);
    const [fresh] = await jobs(1, 1);
    expect(windows).toHaveLength(2);
    windows[1]?.answer({ id: fresh?.id, ok: true, mediaType: 'image/jpeg', bytes: jpegBytes(1568, 1045) });
    expect(await next).toMatchObject({ ok: true });
  });

  it('fails only that picture when the page crashes', async () => {
    const pending = service.prepare({ bytes: pngBytes(3000, 2000, 100) }, LIMITS);
    await jobs(1);
    windows[0]?.crash();
    expect(await pending).toEqual({ ok: false, reason: 'crashed' });
    expect(timers.count(JOB_TIMEOUT_MS)).toBe(0);
    const next = service.prepare({ bytes: pngBytes(3000, 2000, 103) }, LIMITS);
    const [fresh] = await jobs(1, 1);
    windows[1]?.answer({ id: fresh?.id, ok: false, reason: 'undecodable' });
    expect(await next).toEqual({ ok: false, reason: 'undecodable' });
  });

  it('closes the window after a minute with nothing to do, and not while there is work', async () => {
    expect(IDLE_CLOSE_MS).toBe(60_000);
    const one = service.prepare({ bytes: pngBytes(3000, 2000, 100) }, LIMITS);
    const [job] = await jobs(1);
    expect(timers.count(IDLE_CLOSE_MS)).toBe(0);
    windows[0]?.answer({ id: job?.id, ok: true, mediaType: 'image/jpeg', bytes: jpegBytes(1568, 1045) });
    await one;
    expect(timers.count(IDLE_CLOSE_MS)).toBe(1);
    // Another job arrives: the countdown is dropped and starts again afterwards.
    const two = service.prepare({ bytes: pngBytes(3000, 2000, 104) }, LIMITS);
    const second = await jobs(2);
    expect(timers.count(IDLE_CLOSE_MS)).toBe(0);
    windows[0]?.answer({ id: second[1]?.id, ok: true, mediaType: 'image/jpeg', bytes: jpegBytes(1568, 1045) });
    await two;
    expect(windows[0]?.destroyed).toBe(false);
    timers.fire(IDLE_CLOSE_MS);
    expect(windows[0]?.destroyed).toBe(true);
  });

  it('reports a window that cannot be created as that picture failing', async () => {
    const broken = new ImageService({ quarantineDir, createWindow: () => Promise.reject(new Error('no display')), timers, log: (message) => logged.push(message) });
    expect(await broken.prepare({ bytes: pngBytes(3000, 2000) }, LIMITS)).toEqual({ ok: false, reason: 'failed' });
    expect(await broken.prepare({ bytes: pngBytes(100, 100) }, LIMITS)).toMatchObject({ ok: true });
    expect(logged.join('\n')).not.toContain('no display');
  });

  it('does nothing after dispose', async () => {
    service.dispose();
    expect(await service.prepare({ bytes: pngBytes(10, 10) }, LIMITS)).toEqual({ ok: false, reason: 'unavailable' });
    expect(windows).toHaveLength(0);
  });
});
