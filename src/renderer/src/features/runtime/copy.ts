import type { ManagedRuntimeStatus, RuntimeBackend } from '../../../../shared/runtime';

/**
 * Words of the built-in model runner panel. Plain language for an owner who
 * has never heard of llama.cpp: "model runner" is the program, "model file"
 * is the model, "how much it can keep in mind" is the context window.
 */
export const copy = {
  title: 'Built-in model runner',
  intro:
    'waivebot can start a model runner on this computer for you and look after it: it starts it, checks that it is working, restarts it if it stops, and closes it when you close waivebot. Nothing leaves this computer.',
  untested:
    'Please note: in this version this has only been tried with a stand-in program. It has not yet been tried with a real model runner, a real model or a real graphics card.',

  runnerLabel: 'Model runner',
  runnerNone: 'Not chosen yet',
  runnerInstalled: 'The one waivebot downloaded',
  pickRunner: 'Use a model runner I already have',
  runnerHelp: 'Choose the program called llama-server (on Windows, llama-server.exe) from a llama.cpp download.',
  forgetRunner: 'Forget this choice',

  modelLabel: 'Model file',
  modelNone: 'Not chosen yet',
  pickModel: 'Use a model file I already have',
  modelHelp: 'Choose a model file. Its name ends in .gguf.',

  downloadOff:
    'Downloading a model runner and a model for you is not switched on in this version. For now, choose a model runner and a model file that are already on this computer.',
  installTitle: 'Download a model',
  installButton: 'Download',
  installNote: (hosts: readonly string[]) => `Nothing is downloaded until you press Download. Files come from: ${hosts.join(', ')}.`,
  catalogueDate: (date: string) => `This list was last checked on ${date}. It is not a live list.`,
  fitsThisComputer: 'fits this computer',
  tooBig: 'needs more memory than this computer has',
  cancelDownload: 'Stop the download',
  removeDownloads: 'Remove what waivebot downloaded',

  contextLabel: 'How much it can keep in mind',
  contextHelp:
    'More lets a bot work on longer documents and longer tasks before it has to summarise. It also needs more memory, and the model takes longer to load.',
  parallelLabel: 'Conversations at the same time',
  parallelHelp: 'Each conversation gets the full amount above, so two conversations need about twice the memory for it.',
  backendLabel: 'Graphics card',
  autoStart: 'Start it when waivebot starts',

  start: 'Start',
  stop: 'Stop',
  starting: 'Starting…',
  chooseBothFirst: 'Choose a model runner and a model file first.',
  saveFailed: 'That could not be saved. Try again.',
  actionFailed: 'That did not work. Try again.',
  whereNext: 'It is now in your list of models, under the name of your model file. Choose it wherever you pick a model.',
} as const;

export const BACKEND_WORDS: Readonly<Record<RuntimeBackend, string>> = {
  auto: 'Decide for me',
  cpu: 'Do not use it (processor only)',
  cuda: 'NVIDIA graphics card',
  vulkan: 'AMD or Intel graphics card',
};

const number = (n: number): string => n.toLocaleString('en-US');

/** A size in the unit a person would say it in. */
export function sizeWords(bytes: number): string {
  if (!(bytes > 0)) return '0 MB';
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${gb >= 10 ? Math.round(gb).toString() : gb.toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2)).toString()} MB`;
}

/** Roughly how much text a window holds, so the figure means something. About 600 tokens to a page. */
export function pagesWords(tokens: number): string {
  const pages = Math.round(tokens / 600 / 5) * 5;
  return `about ${number(Math.max(5, pages))} pages of text`;
}

/** One line that says what the runner is doing right now. */
export function statusLine(status: ManagedRuntimeStatus): string {
  switch (status.state) {
    case 'not-set-up':
      return 'Not set up yet.';
    case 'installed':
      return 'Ready to start.';
    case 'downloading':
      return status.progress?.what === 'runner' ? 'Downloading the model runner…' : 'Downloading the model…';
    case 'starting':
      return status.restarts > 0
        ? `It stopped by itself and is being started again (try ${number(status.restarts)} of 3)…`
        : 'Starting and loading the model. A large model can take a few minutes…';
    case 'ready':
      return status.perSlotContext !== undefined
        ? `Running. It can keep ${number(status.perSlotContext)} tokens in mind in each conversation (${pagesWords(status.perSlotContext)}).`
        : 'Running.';
    case 'failed':
      return 'It is not running.';
    case 'stopped':
      return 'Stopped.';
  }
}

export function progressWords(progress: NonNullable<ManagedRuntimeStatus['progress']>): string {
  const what = progress.what === 'runner' ? 'Model runner' : 'Model';
  if (progress.totalBytes === undefined || !(progress.totalBytes > 0)) return `${what}: ${sizeWords(progress.receivedBytes)} so far`;
  const percent = Math.min(100, Math.floor((progress.receivedBytes / progress.totalBytes) * 100));
  return `${what}: ${sizeWords(progress.receivedBytes)} of ${sizeWords(progress.totalBytes)} (${percent.toString()}%)`;
}

/** The loaded window is smaller than bots need: say so, with the two things that fix it. */
export function smallWindowWarning(perSlot: number, needed: number): string {
  return `That is less than the ${number(needed)} tokens bots need to work with tools, so they will only be able to chat. Choose a larger amount above, or a model that supports more, and start it again.`;
}
