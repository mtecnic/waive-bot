import { MODEL_OFFERS_DATE, findOffer } from '../../../../shared/modelOffers';
import type { DownloadId, ModelDownloadFailure, ModelDownloadStatus, ModelOffer } from '../../../../shared/modelOffers';

/**
 * Words of the model download, for the guide, Settings and the line below every page. Held to the same plain
 * language as the guide (test/unit/onboardingCopy.test.ts).
 */

/** The size of a download, as Ollama's own pages write it (1 GB = 1,000,000,000 bytes). */
export function sizeWords(bytes: number): string {
  const gb = Math.max(0, bytes) / 1_000_000_000;
  if (gb >= 9.95) return `${String(Math.round(gb))} GB`;
  if (gb >= 0.95) return `${gb.toFixed(1)} GB`;
  return `${String(Math.round(gb * 1000))} MB`;
}

/** Memory, as computers are sold with it ("16 GB" is 16 times 1024 x 1024 x 1024 bytes). What a model needs is rounded up. */
export function memoryWords(bytes: number, round: 'nearest' | 'up' = 'nearest'): string {
  const gb = bytes / 1024 ** 3;
  return `${String(round === 'up' ? Math.ceil(gb) : Math.round(gb))} GB`;
}

/** "2026-12-24" as "24 December 2026". */
export function dayWords(day: string): string {
  const [year, month, date] = day.split('-').map(Number);
  const names = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return `${String(date)} ${names[(month ?? 1) - 1] ?? ''} ${String(year)}`;
}

export function labelOf(id: DownloadId): string {
  return findOffer(id)?.label ?? id;
}

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

export const copy = {
  title: 'Download a model for me',
  another: 'Download another model',
  hideList: 'Close the list',
  intro: 'Choose a model and Ollama downloads it for you. It comes from Ollama\u2019s own library on the internet, and Ollama checks that every file arrived unchanged. Nothing is downloaded until you press a button.',
  /** Which one to take: the order means "largest first", and that has two sides. */
  order: 'Larger models usually answer better, and more slowly. Without a strong graphics card, a smaller one is often the nicer choice.',
  fits: 'fits this PC',
  offerHint: (row: Pick<ModelOffer, 'downloadBytes' | 'leastMemoryBytes' | 'readsPictures'>): string =>
    `${sizeWords(row.downloadBytes)} to download. Needs about ${memoryWords(row.leastMemoryBytes, 'up')} of memory. ${row.readsPictures ? 'Can read pictures.' : 'Reads text only.'}`,
  download: (label: string): string => `Download ${label}`,
  tooLarge: (count: number, memory: string): string => `${String(count)} larger ${plural(count, 'model', 'models')} on the list ${plural(count, 'needs', 'need')} more memory than this PC has (${memory}).`,
  /** Said wherever the list is shown. */
  untested: `This list was made on ${dayWords(MODEL_OFFERS_DATE)} from what Ollama\u2019s own pages say. Whether a model fits is an estimate. We have not tried any of these models with waivebot.`,
  reading: 'Checking how much memory this PC has\u2026',
  nothingFits: (memory: string): string => `This PC has ${memory} of memory. None of the models on this list fits in that. An online AI service is the better choice for this PC.`,
  memoryUnknown: 'waivebot could not read how much memory this PC has, so it cannot say which model fits. You can add a model in Ollama yourself, or use an online AI service.',

  busy: 'A model is being downloaded already. One at a time.',
  noOllama: 'Ollama did not answer. Start Ollama, then try again.',
  tooBig: 'That model needs more memory than this PC has.',
  notStarted: 'The download could not be started. Please try again.',
  /** "normally": Ollama can have been told to keep its models somewhere else, which the app cannot see. */
  lowDisk: (free: number, needed: number): string =>
    `The drive where Ollama normally keeps its models has ${sizeWords(free)} free, and this download needs about ${sizeWords(needed)}. Make room first. If your Ollama keeps its models on another drive, you can go ahead.`,
  anyway: 'Download anyway',

  starting: 'Asking Ollama to start\u2026',
  progress: (done: number, total: number): string => `${sizeWords(done)} of about ${sizeWords(total)} (${String(percentOf(done, total))}%)`,
  checking: 'Everything has arrived. Ollama is checking the files, which can take a few minutes.',
  running: (label: string): string => `Ollama is downloading ${label}.`,
  goesOn: 'You can do something else meanwhile: the download goes on. If you quit waivebot, it stops. Ollama keeps what has arrived, and usually goes on from there when you ask for the same model again.',
  stop: 'Stop the download',

  cancelled: 'You stopped the download.',
  failed: {
    'not-running': 'Ollama is not running any more, so the download stopped. Start Ollama, then go on.',
    'disk-full': 'The disk is full, so the download stopped. Make room, then go on.',
    'no-internet': 'Ollama could not reach the internet. Check your connection, then go on.',
    'too-old': 'This model needs a newer version of Ollama. Update Ollama, then try again.',
    'not-in-library': 'Ollama does not offer this model any more. Please choose another one.',
    'cut-off': 'The download stopped half way.',
    stalled: 'Nothing has arrived for a long time, so waivebot stopped the download. Check your internet connection, then go on.',
    damaged: 'What arrived was damaged, and Ollama threw it away. Please try again.',
    'bad-answer': 'Ollama gave an answer that waivebot does not understand. Updating Ollama may help.',
    other: 'Ollama had a problem and stopped the download.',
  } satisfies Record<ModelDownloadFailure, string>,
  /** Ollama's own words, clipped, for the one case that has no sentence of ours. */
  said: (text: string): string => `Ollama says: ${text}`,
  goOn: 'Go on with the download',
  tryAgain: 'Try again',
  chooseOther: 'Choose another model',

  done: (label: string): string => `${label} is on this PC now.`,
  looking: 'Looking for it in Ollama\u2026',
  use: (label: string): string => `Use ${label}`,
  useHint: 'It becomes the everyday model, and waivebot checks that it works.',
  notUsed: 'That could not be saved. Please try again.',
  notFound: 'It does not show up in Ollama yet.',
  lookAgain: 'Look again',
  show: 'Show',
  setUp: 'Set it up',
  close: 'OK',
} as const;

/** Never "100%" while something is still on its way. */
export function percentOf(done: number, total: number): number {
  if (!(total > 0)) return 0;
  return Math.min(99, Math.max(0, Math.floor((done / total) * 100)));
}

/** How a download that is over ended, in one sentence. */
export function endedWords(status: Extract<ModelDownloadStatus, { state: 'failed' | 'cancelled' }>): string {
  return status.state === 'cancelled' ? copy.cancelled : copy.failed[status.reason];
}

/** Whether asking for the same model again goes on with what is there, rather than starting over or failing the same way. */
export function canGoOn(status: Extract<ModelDownloadStatus, { state: 'failed' | 'cancelled' }>): boolean {
  return status.doneBytes > 0 && (status.state === 'cancelled' || status.reason !== 'damaged');
}

/** The one line below every page, without the figures. */
export function lineWords(status: Exclude<ModelDownloadStatus, { state: 'none' }>): string {
  const label = labelOf(status.offerId);
  if (status.state === 'running') return copy.running(label);
  return status.state === 'done' ? copy.done(label) : `${label}: ${endedWords(status)}`;
}
