import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { PreparedImage } from '../../shared/ipc';
import { planImage, readImageHeader } from './imageHeader';
import { writeFileAtomic } from '../fsRetry';

/** The hidden window the image worker runs in, as far as this service uses it. */
export interface ImageWorkerWindow {
  /** Hands the page one job. */
  send(payload: unknown): void;
  /** Whatever the page answers. Untrusted: the page has just handled a stranger's picture. */
  onResult(listener: (payload: unknown) => void): void;
  /** The page crashed or its window was closed. */
  onGone(listener: () => void): void;
  isDestroyed(): boolean;
  destroy(): void;
}

export interface ImageServiceOptions {
  /** attachments/quarantine under the profile folder: where a picture named by hash is read from. */
  quarantineDir: string;
  /**
   * Creates the hidden, sandboxed, network-less window that decodes and
   * scales pictures. Created on first use, never at start-up: the app's
   * first window must be the one the owner sees.
   */
  createWindow?: () => Promise<ImageWorkerWindow>;
  /** Injectable for tests. */
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
  log(message: string, err?: unknown): void;
}

export type ImageSource = { bytes: Uint8Array } | { sha256: string };

/** A job the page has not answered in this long is given up, and the page with it: a decoder that hangs must not hold the queue. */
export const JOB_TIMEOUT_MS = 15_000;
/** The window is closed after this long with nothing to do; it holds a renderer process otherwise. */
export const IDLE_CLOSE_MS = 60_000;
/** Scaled copies kept on disk. They can all be made again, so the oldest go first. */
export const CACHE_MAX_FILES = 400;

const SHA256 = /^[0-9a-f]{64}$/;
const REAL_TIMERS: NonNullable<ImageServiceOptions['timers']> = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Checks and shrinks pictures. Decoding happens only inside the image
 * worker's sandboxed page, never in the main process or the agent host: a
 * picture from a stranger is the classic way into a decoder bug.
 *
 * Here only the first bytes are read (./imageHeader). A picture that is
 * already small goes through untouched; an enormous one is refused before
 * any decoder sees it; the rest are handed to the page one at a time.
 */
export class ImageService {
  private readonly cacheDir: string;
  private readonly timers: NonNullable<ImageServiceOptions['timers']>;
  private readonly createWindow: () => Promise<ImageWorkerWindow>;
  private window: ImageWorkerWindow | null = null;
  private opening: Promise<ImageWorkerWindow> | null = null;
  /** The tail of the queue: one job at a time. */
  private queue: Promise<unknown> = Promise.resolve();
  private idle: unknown = null;
  private nextId = 1;
  private waiting: { id: number; settle(payload: unknown): void } | null = null;
  private disposed = false;

  constructor(private readonly options: ImageServiceOptions) {
    // attachments/images beside attachments/quarantine.
    this.cacheDir = join(dirname(options.quarantineDir), 'images');
    this.timers = options.timers ?? REAL_TIMERS;
    // Loaded only when a window is really needed: that file is the one here that touches Electron.
    this.createWindow = options.createWindow ?? (async () => (await import('./workerWindow')).createImageWorkerWindow());
  }

  async prepare(source: ImageSource, opts: { maxEdge: number; maxBytes: number }): Promise<PreparedImage> {
    if (this.disposed) return { ok: false, reason: 'unavailable' };
    let bytes: Uint8Array;
    let sha256: string;
    if ('sha256' in source) {
      // A hash names a file in quarantine and nothing else: it can never be made to point at another path.
      if (!SHA256.test(source.sha256)) return { ok: false, reason: 'not-found' };
      try {
        bytes = await readFile(join(this.options.quarantineDir, source.sha256));
      } catch {
        return { ok: false, reason: 'not-found' };
      }
      sha256 = source.sha256;
    } else {
      bytes = source.bytes;
      sha256 = createHash('sha256').update(bytes).digest('hex');
    }

    const plan = planImage(bytes, opts);
    if (plan.action === 'refuse') return { ok: false, reason: plan.reason };
    if (plan.action === 'pass') {
      return { ok: true, mediaType: plan.mediaType, dataBase64: Buffer.from(bytes).toString('base64'), width: plan.header.width, height: plan.header.height };
    }

    const cached = await this.readCache(sha256, opts);
    if (cached !== null) return cached;
    const run = this.queue.then(() => this.scale(bytes, `image/${plan.header.type}`, opts));
    this.queue = run.catch(() => undefined);
    let result: PreparedImage;
    try {
      result = await run;
    } catch (err) {
      this.options.log('[images] the picture worker failed', err instanceof Error ? err.name : typeof err);
      result = { ok: false, reason: 'failed' };
    }
    if (result.ok) await this.writeCache(sha256, opts.maxEdge, result);
    return result;
  }

  dispose(): void {
    this.disposed = true;
    this.closeWindow();
  }

  // ----- The worker ----------------------------------------------------------

  private async openWindow(): Promise<ImageWorkerWindow> {
    if (this.window !== null && !this.window.isDestroyed()) return this.window;
    this.window = null;
    this.opening ??= this.createWindow().finally(() => {
      this.opening = null;
    });
    const created = await this.opening;
    if (this.disposed) {
      created.destroy();
      throw new Error('disposed');
    }
    if (this.window === created) return created;
    this.window = created;
    created.onResult((payload) => {
      // An answer to a job that is no longer waiting (it timed out) is dropped.
      if (isRecord(payload) && this.waiting !== null && payload['id'] === this.waiting.id) this.waiting.settle(payload);
    });
    created.onGone(() => {
      if (this.window === created) this.window = null;
      this.waiting?.settle({ ok: false, reason: 'crashed' });
    });
    return created;
  }

  private closeWindow(): void {
    if (this.idle !== null) this.timers.clearTimeout(this.idle);
    this.idle = null;
    const open = this.window;
    this.window = null;
    if (open !== null && !open.isDestroyed()) open.destroy();
  }

  private async scale(bytes: Uint8Array, mediaType: string, opts: { maxEdge: number; maxBytes: number }): Promise<PreparedImage> {
    if (this.disposed) return { ok: false, reason: 'unavailable' };
    if (this.idle !== null) this.timers.clearTimeout(this.idle);
    this.idle = null;
    const worker = await this.openWindow();
    const id = this.nextId++;
    const answer = await new Promise<unknown>((resolve) => {
      const timer = this.timers.setTimeout(() => {
        // The page may be stuck inside a decoder: it is thrown away, and the next job gets a fresh one.
        this.waiting = null;
        this.closeWindow();
        resolve({ ok: false, reason: 'timeout' });
      }, JOB_TIMEOUT_MS);
      this.waiting = {
        id,
        settle: (payload) => {
          this.timers.clearTimeout(timer);
          this.waiting = null;
          resolve(payload);
        },
      };
      worker.send({ id, bytes, mediaType, maxEdge: opts.maxEdge, maxBytes: opts.maxBytes });
    });
    if (this.window !== null && !this.disposed) {
      this.idle = this.timers.setTimeout(() => {
        this.idle = null;
        this.closeWindow();
      }, IDLE_CLOSE_MS);
    }
    return checkAnswer(answer, opts);
  }

  // ----- The cache -----------------------------------------------------------

  private cachePath(sha256: string, maxEdge: number, extension: 'jpg' | 'png'): string {
    return join(this.cacheDir, `${sha256}-${String(maxEdge)}.${extension}`);
  }

  private async readCache(sha256: string, opts: { maxEdge: number; maxBytes: number }): Promise<PreparedImage | null> {
    for (const extension of ['jpg', 'png'] as const) {
      let bytes: Uint8Array;
      try {
        bytes = await readFile(this.cachePath(sha256, opts.maxEdge, extension));
      } catch {
        continue;
      }
      // A copy made under a larger byte cap, or a damaged file, is not used; the picture is simply made again.
      const result = checkAnswer({ ok: true, mediaType: extension === 'jpg' ? 'image/jpeg' : 'image/png', bytes }, opts);
      if (result.ok) return result;
    }
    return null;
  }

  private async writeCache(sha256: string, maxEdge: number, result: Extract<PreparedImage, { ok: true }>): Promise<void> {
    try {
      await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
      const path = this.cachePath(sha256, maxEdge, result.mediaType === 'image/png' ? 'png' : 'jpg');
      await writeFileAtomic(path, Buffer.from(result.dataBase64, 'base64'), { mode: 0o600 });
      await this.prune();
    } catch (err) {
      // The cache is a convenience; the picture itself is already in hand.
      this.options.log('[images] a scaled picture could not be cached', err instanceof Error ? err.name : typeof err);
    }
  }

  private async prune(): Promise<void> {
    const names = await readdir(this.cacheDir);
    if (names.length <= CACHE_MAX_FILES) return;
    const aged = await Promise.all(
      names.map(async (name) => ({ name, at: await stat(join(this.cacheDir, name)).then((s) => s.mtimeMs, () => 0) })),
    );
    aged.sort((a, b) => a.at - b.at);
    for (const entry of aged.slice(0, names.length - CACHE_MAX_FILES)) await unlink(join(this.cacheDir, entry.name)).catch(() => undefined);
  }
}

/**
 * What the page answered, checked as the untrusted input it is: the right
 * shape, a type we send, within the byte cap, and a header that agrees with
 * what was asked for. Anything else is a failed picture.
 */
export function checkAnswer(answer: unknown, opts: { maxEdge: number; maxBytes: number }): PreparedImage {
  if (!isRecord(answer)) return { ok: false, reason: 'failed' };
  if (answer['ok'] !== true) return { ok: false, reason: typeof answer['reason'] === 'string' ? answer['reason'].slice(0, 40) : 'failed' };
  const { bytes, mediaType } = answer;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > opts.maxBytes) return { ok: false, reason: 'failed' };
  if (mediaType !== 'image/png' && mediaType !== 'image/jpeg') return { ok: false, reason: 'failed' };
  const header = readImageHeader(bytes);
  if (header === null || `image/${header.type}` !== mediaType || Math.max(header.width, header.height) > opts.maxEdge) return { ok: false, reason: 'failed' };
  return { ok: true, mediaType, dataBase64: Buffer.from(bytes).toString('base64'), width: header.width, height: header.height };
}
