import { z } from 'zod';
import { MIN_AGENT_CONTEXT } from './settings';

/**
 * Models the app can ask Ollama to download, for an owner who has none yet (docs/ARCHITECTURE.md, section 24).
 *
 * A dated table, not a live listing: names, sizes, windows and what a model reads are copied from Ollama's own
 * library pages on the day below (the ordinary download of each name). The page shows that day. The app never
 * fetches a model file itself: it gives Ollama one of these names, and Ollama downloads the files from its own
 * library and checks each against its SHA-256 fingerprint. That is why no fingerprint is pinned here, and why
 * the catalogue of the built-in model runner (providers/local/managed/catalogue.ts), which would need one, is a
 * different list and stays empty.
 *
 * None of these models was run with this app by us, and the page says so (features/modelDownload/copy.ts, `untested`).
 */
export const MODEL_OFFERS_DATE = '2026-12-24';

export const ModelOfferId = z.enum(['qwen3.5-4b', 'qwen3.5-9b', 'gemma4-12b', 'gpt-oss-20b', 'qwen3.8-27b', 'qwen4-35b']);
export type ModelOfferId = z.infer<typeof ModelOfferId>;

/**
 * Everything that can be downloaded: the chat models of the table, and the one small model that finds memory by
 * meaning (`MEANING_OFFER`). Two lists, because the second is never offered as a model to talk to.
 */
export const DownloadId = z.enum([...ModelOfferId.options, 'embeddinggemma-2-270m']);
export type DownloadId = z.infer<typeof DownloadId>;

export interface DownloadRow {
  /** What the page sends. The name Ollama is asked for is looked up from it, in main's and the agent host's own copy of this table. */
  id: DownloadId;
  /** The model's name in Ollama's library. */
  tag: string;
  label: string;
  /** Size of the download as Ollama's page states it (its GB are 1,000,000,000 bytes). */
  downloadBytes: number;
  /** The least memory a computer should have for it: `leastMemory(downloadBytes)`, an estimate. */
  leastMemoryBytes: number;
}

export interface ModelOffer extends DownloadRow {
  id: ModelOfferId;
  /** The most text the model can keep in mind, in tokens, as Ollama's page states it. */
  window: number;
  readsPictures: boolean;
}

const GB = 1_000_000_000;
const GIB = 1024 ** 3;

/** Room for the window bots need (MIN_AGENT_CONTEXT, 64,000 tokens) at 64 KiB for each token: a round assumption of ours, not a published figure. About 4.2 GB. */
export const WINDOW_ROOM_BYTES = MIN_AGENT_CONTEXT * 64 * 1024;
/** Room for Windows and the programs that are open. */
export const SYSTEM_ROOM_BYTES = 4 * GIB;

/**
 * The least memory for a model. An ESTIMATE, never measured with any of these models:
 *
 *     size of the download + room for a window of 64,000 tokens + room for Windows
 *
 * The whole model is counted against the computer's ordinary memory. A graphics card with memory of its own can
 * only make that easier, and the app cannot read how much such a card has.
 */
export function leastMemory(downloadBytes: number): number {
  return downloadBytes + WINDOW_ROOM_BYTES + SYSTEM_ROOM_BYTES;
}

function offer(id: ModelOfferId, tag: string, label: string, downloadGb: number, window: number, readsPictures: boolean): ModelOffer {
  const downloadBytes = Math.round(downloadGb * GB);
  return { id, tag, label, downloadBytes, window, readsPictures, leastMemoryBytes: leastMemory(downloadBytes) };
}

/** Smallest first. */
export const MODEL_OFFERS: readonly ModelOffer[] = [
  offer('qwen3.5-4b', 'qwen3.5:4b', 'Qwen 3.5 (4B)', 3.3, 256_000, true),
  offer('qwen3.5-9b', 'qwen3.5:9b', 'Qwen 3.5 (9B)', 6.6, 256_000, true),
  offer('gemma4-12b', 'gemma4:12b', 'Gemma 4 (12B)', 7.7, 256_000, true),
  offer('gpt-oss-20b', 'gpt-oss:20b', 'gpt-oss (20B)', 14, 128_000, false),
  offer('qwen3.8-27b', 'qwen3.8:27b', 'Qwen 3.8 (27B)', 18, 256_000, true),
  offer('qwen4-35b', 'qwen4:35b-a3b', 'Qwen 4 (35B)', 37, 1_000_000, true),
];

/** The day the row below was copied from Ollama's page. */
export const MEANING_OFFER_DATE = '2026-12-25';

/**
 * The one model offered for finding memory by meaning (docs/ARCHITECTURE.md, section 28), and why this one: it is
 * the smallest in Ollama's library that is made for many languages (its page says more than 100), it reads text and
 * nothing else, and it is current. The older small ones know mostly English; the other multilingual ones are two to
 * four times the size. Ollama's page gives 304 to 378 MB, depending on the computer: the larger figure stands here.
 *
 * It needs no window of 64,000 tokens (lines of memory are short), so only the file itself and room for Windows are
 * counted. Like the table above, an estimate, and not tried by us.
 */
export const MEANING_OFFER: DownloadRow = {
  id: 'embeddinggemma-2-270m',
  tag: 'embeddinggemma-2:270m',
  label: 'EmbeddingGemma 2 (270M)',
  downloadBytes: 378_000_000,
  leastMemoryBytes: 378_000_000 + SYSTEM_ROOM_BYTES,
};

/** The row for an id, or undefined. Takes any string, so what arrives from outside can be looked up as it is. */
export function findOffer(id: string): DownloadRow | undefined {
  return id === MEANING_OFFER.id ? MEANING_OFFER : MODEL_OFFERS.find((row) => row.id === id);
}

/** Whether a model fits a computer with this much memory. Unknown memory (0, or no number) fits nothing. */
export function fitsMemory(row: Pick<ModelOffer, 'leastMemoryBytes'>, memoryBytes: number): boolean {
  return Number.isFinite(memoryBytes) && memoryBytes >= row.leastMemoryBytes;
}

/**
 * What to offer on a computer with this much memory: only what fits, largest download first. A larger model of the
 * same day usually answers better, and more slowly. The page says both before the list and recommends none.
 */
export function offersFor(memoryBytes: number): ModelOffer[] {
  return MODEL_OFFERS.filter((row) => fitsMemory(row, memoryBytes)).sort((a, b) => b.downloadBytes - a.downloadBytes);
}

// ---------------------------------------------------------------------------
// The download itself, as the page sees it
// ---------------------------------------------------------------------------

/**
 * Why a download ended without a model. The page has one sentence for each; nothing Ollama wrote is needed to
 * tell them apart there.
 */
export const ModelDownloadFailure = z.enum([
  /** Ollama did not answer, or went away meanwhile. */
  'not-running',
  'disk-full',
  'no-internet',
  /** This Ollama is too old for the model. */
  'too-old',
  /** Ollama's library no longer has it under this name. */
  'not-in-library',
  /** The connection ended before the last word; Ollama is still there. */
  'cut-off',
  /** Nothing arrived for a long time. */
  'stalled',
  /** What arrived did not match its fingerprint. Ollama found that and threw it away. */
  'damaged',
  /** The answer was not what Ollama's interface describes. */
  'bad-answer',
  /** Ollama reported something else (`said`). */
  'other',
]);
export type ModelDownloadFailure = z.infer<typeof ModelDownloadFailure>;

/** The longest piece of Ollama's own words that is passed on, for 'other' only. */
export const MAX_SAID_LENGTH = 200;

const Bytes = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const Run = z.string().min(1).max(64);

/** The one download there can be. `run` tells one from the next. */
export const ModelDownloadStatus = z.discriminatedUnion('state', [
  z.object({ state: z.literal('none') }).strict(),
  z
    .object({
      state: z.literal('running'),
      run: Run,
      offerId: DownloadId,
      phase: z.enum(['starting', 'downloading', 'checking']),
      doneBytes: Bytes,
      /** Never less than the size in the table, and larger once the parts Ollama has named add up to more. */
      totalBytes: Bytes,
    })
    .strict(),
  z.object({ state: z.literal('done'), run: Run, offerId: DownloadId }).strict(),
  z.object({ state: z.literal('cancelled'), run: Run, offerId: DownloadId, doneBytes: Bytes }).strict(),
  z.object({ state: z.literal('failed'), run: Run, offerId: DownloadId, doneBytes: Bytes, reason: ModelDownloadFailure, said: z.string().max(MAX_SAID_LENGTH).optional() }).strict(),
]);
export type ModelDownloadStatus = z.infer<typeof ModelDownloadStatus>;

/** An id of the table and nothing else: no name, no address, no option for Ollama. */
export const StartModelDownloadReq = z
  .object({
    offerId: DownloadId,
    /** The owner saw that the disk looks too full and pressed "Download anyway". */
    anyway: z.literal(true).optional(),
  })
  .strict();
export type StartModelDownloadReq = z.infer<typeof StartModelDownloadReq>;

export type StartModelDownloadResult =
  | { ok: true }
  /** 'busy': one is running already. 'no-ollama': none answers on this computer. 'too-big': it does not fit this computer's memory, or that is not known. */
  | { ok: false; reason: 'busy' | 'no-ollama' | 'too-big' }
  /** The drive where Ollama keeps its models unless told otherwise has less room than the download needs. */
  | { ok: false; reason: 'low-disk'; freeBytes: number; neededBytes: number };
