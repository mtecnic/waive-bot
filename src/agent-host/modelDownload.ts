import { randomUUID } from 'node:crypto';
import { stat, statfs } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pullOllamaModel } from '../providers/local/ollamaPull';
import type { PullOutcome, PullProgress } from '../providers/local/ollamaPull';
import type { DetectedRuntime } from '../shared/models';
import { findOffer, fitsMemory } from '../shared/modelOffers';
import type { DownloadRow, ModelDownloadStatus, StartModelDownloadReq, StartModelDownloadResult } from '../shared/modelOffers';
import { isLoopbackUrl } from '../shared/url';

/**
 * The one model download there can be at a time (docs/ARCHITECTURE.md, section 24).
 *
 * It starts from `start()` alone, which only the owner's click in the app's window reaches: no tool, no bot, no
 * routine and nothing a model wrote leads here. It runs in the agent host, so it goes on whatever page is open,
 * and it ends with the app: the connection is closed, and Ollama stops.
 *
 * The page names a row of the app's list and nothing else. Which server is asked is decided here, at the moment
 * of the click, by looking: an Ollama that answers as one, on this computer.
 */

/** The page needs no more than a few updates a second. */
const PUBLISH_EVERY_MS = 250;
/** Free space wanted beyond the model itself. */
const SPACE_MARGIN_BYTES = 500_000_000;
const DISK_LOOK_TIMEOUT_MS = 2000;

export interface ModelDownloadDeps {
  detect(): Promise<DetectedRuntime[]>;
  /** The computer's memory; 0 when it cannot be read. */
  memoryBytes(): Promise<number>;
  /** Free space where Ollama keeps its models, or null when that is not known. */
  freeBytes(): Promise<number | null>;
  onStatus(status: ModelDownloadStatus): void;
  audit(entry: { action: string; status: string; resource: string; detail?: string }): void;
  now(): number;
  stallMs?: number;
}

export interface ModelDownloads {
  status(): ModelDownloadStatus;
  start(req: StartModelDownloadReq): Promise<StartModelDownloadResult>;
  /** Stops the running download. What Ollama has fetched stays with Ollama. */
  cancel(): void;
  shutdown(): Promise<void>;
}

/** The Ollama on this computer among what a look found. Never one on the network, whatever it calls itself. */
export function ollamaHere(runtimes: readonly DetectedRuntime[]): DetectedRuntime | undefined {
  return runtimes.find((rt) => rt.kind === 'ollama' && rt.location === 'this-pc' && isLoopbackUrl(rt.rootUrl));
}

/**
 * Free space on the drive where Ollama keeps its models: `modelsDir` (its variable OLLAMA_MODELS, which main reads
 * and hands over at the start), else `.ollama` in the owner's own folder. Null when neither is there. Ollama can
 * have been told another place in its own window, which nothing here can see: that is why the page says "normally"
 * and lets the owner go ahead.
 */
export async function ollamaFreeBytes(modelsDir: string | undefined, home: string = homedir()): Promise<number | null> {
  // Ollama itself drops blanks and quotes around the value.
  const chosen = (modelsDir ?? '').trim().replace(/^["']+|["']+$/g, '');
  if (chosen !== '' && !isAbsolute(chosen)) return null;
  const folders = chosen !== '' ? [chosen] : [join(home, '.ollama', 'models'), join(home, '.ollama')];
  const look = async (): Promise<number | null> => {
    for (const folder of folders) {
      try {
        if (!(await stat(folder)).isDirectory()) continue;
        const disk = await statfs(folder);
        return disk.bavail * disk.bsize;
      } catch {
        /* not there, or not readable: the next one */
      }
    }
    return null;
  };
  let timer: NodeJS.Timeout | undefined;
  // A drive on the network that does not answer must not hold up the click.
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), DISK_LOOK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([look(), late]);
  } finally {
    clearTimeout(timer);
  }
}

export function createModelDownloads(deps: ModelDownloadDeps): ModelDownloads {
  let status: ModelDownloadStatus = { state: 'none' };
  /** Taken before the first wait, so two quick clicks cannot start two. */
  let busy = false;
  let closing = false;
  const isClosing = (): boolean => closing;
  let running: { controller: AbortController; ended: Promise<void> } | undefined;

  const publish = (next: ModelDownloadStatus): void => {
    status = next;
    if (!closing) deps.onStatus(next);
  };

  /** What an earlier try in this run of the app already fetched of the same model. */
  const kept = (row: DownloadRow): number =>
    (status.state === 'failed' || status.state === 'cancelled') && status.offerId === row.id ? status.doneBytes : 0;

  function launch(row: DownloadRow, rootUrl: string): void {
    const run = randomUUID();
    const controller = new AbortController();
    const about = { run, offerId: row.id };
    let latest: PullProgress = { phase: 'starting', doneBytes: 0, totalBytes: row.downloadBytes };
    let publishedAt = deps.now();
    let publishedPhase = latest.phase;
    publish({ state: 'running', ...about, ...latest });
    deps.audit({ action: 'model-download', status: 'started', resource: row.tag });

    const settle = (outcome: PullOutcome): void => {
      const doneBytes = latest.doneBytes;
      busy = false;
      running = undefined;
      deps.audit({ action: 'model-download', status: outcome.state, resource: row.tag, ...(outcome.state === 'failed' ? { detail: outcome.reason } : {}) });
      if (outcome.state === 'done') publish({ state: 'done', ...about });
      else if (outcome.state === 'cancelled') publish({ state: 'cancelled', ...about, doneBytes });
      else publish({ state: 'failed', ...about, doneBytes, reason: outcome.reason, ...(outcome.said !== undefined ? { said: outcome.said } : {}) });
    };
    const ended = pullOllamaModel({
      rootUrl,
      tag: row.tag,
      expectedBytes: row.downloadBytes,
      signal: controller.signal,
      ...(deps.stallMs !== undefined ? { stallMs: deps.stallMs, checkStallMs: deps.stallMs } : {}),
      onProgress: (progress) => {
        latest = progress;
        const at = deps.now();
        if (progress.phase === publishedPhase && at - publishedAt < PUBLISH_EVERY_MS) return;
        publishedAt = at;
        publishedPhase = progress.phase;
        publish({ state: 'running', ...about, ...progress });
      },
    }).then(settle, () => settle({ state: 'failed', reason: 'other' }));
    running = { controller, ended };
  }

  return {
    status: () => status,

    async start(req) {
      if (busy || isClosing()) return { ok: false, reason: 'busy' };
      busy = true;
      let launched = false;
      try {
        const row = findOffer(req.offerId);
        // The page offers only what fits; a request for anything else is not from its buttons.
        if (row === undefined || !fitsMemory(row, await deps.memoryBytes().catch(() => 0))) return { ok: false, reason: 'too-big' };
        const server = ollamaHere(await deps.detect().catch(() => []));
        if (server === undefined) return { ok: false, reason: 'no-ollama' };
        if (req.anyway !== true) {
          const freeBytes = await deps.freeBytes().catch(() => null);
          const neededBytes = Math.max(0, row.downloadBytes - kept(row)) + SPACE_MARGIN_BYTES;
          if (freeBytes !== null && freeBytes < neededBytes) return { ok: false, reason: 'low-disk', freeBytes, neededBytes };
        }
        // The app may have begun to close while this was looked up.
        if (isClosing()) return { ok: false, reason: 'busy' };
        launch(row, server.rootUrl);
        launched = true;
        return { ok: true };
      } finally {
        if (!launched) busy = false;
      }
    },

    cancel() {
      running?.controller.abort();
    },

    async shutdown() {
      closing = true;
      const current = running;
      current?.controller.abort();
      await current?.ended;
    },
  };
}
