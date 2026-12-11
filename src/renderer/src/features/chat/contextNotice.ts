import type { DetectedRuntime, LocalRuntimeKind } from '../../../../shared/models';
import { MIN_AGENT_CONTEXT, MIN_LOCAL_CONTEXT, splitModelRef, UNKNOWN_WINDOW } from '../../../../shared/settings';
import type { Settings } from '../../../../shared/settings';
import { sameEndpoint } from '../../../../shared/url';

/**
 * The banner text for the main model's runtime, or null when there is nothing
 * to say: no main model, a hosted provider, a runtime that was not detected,
 * or a loaded context that is large enough.
 */
export function contextWarningText(settings: Settings, runtimes: readonly DetectedRuntime[]): string | null {
  const main = settings.roles.main;
  if (main === undefined) return null;
  const { providerId } = splitModelRef(main);
  const provider = settings.providers.find((p) => p.id === providerId);
  if (provider === undefined || !provider.local) return null;
  const runtime = runtimes.find((r) => sameEndpoint(r.openaiBaseUrl, provider.baseUrl));
  if (runtime === undefined) return null;

  if (runtime.loadedContext === undefined) {
    // An unknown context is not evidence of a small one, so there is no
    // warning of our own; but when the runtime explains why it cannot be read
    // (typically: no model loaded yet), that is worth saying before the first
    // message loads a model at the runtime's small default.
    return runtime.warnings.length > 0 ? runtime.warnings.join(' ') : null;
  }
  if (runtime.loadedContext >= MIN_AGENT_CONTEXT) return null;
  return runtime.warnings.length > 0
    ? runtime.warnings.join(' ')
    : `${provider.label} has ${runtime.loadedContext.toLocaleString()} tokens of context loaded. Agents need at least ${MIN_AGENT_CONTEXT.toLocaleString()}.`;
}

// ---------------------------------------------------------------------------
// The small-window and unknown-window notices of the local profile
// ---------------------------------------------------------------------------

/**
 * How to give a model more room, per kind of program that runs it. The same
 * words as the agent host's `localProfile/advice.ts` (a test holds the two
 * together): the page cannot import host code, and the host cannot draw.
 */
const HOW_TO_RAISE: Record<LocalRuntimeKind | 'unknown', (n: string) => string> = {
  ollama: (n) =>
    `Ollama loads models with a small context length unless told otherwise. Open Ollama's settings and move "Context length" to ${n} or more, or start Ollama with the setting OLLAMA_CONTEXT_LENGTH=${n.replace(/,/g, '')}. Then send a message again so the model is loaded afresh.`,
  lmstudio: (n) => `In LM Studio, open the model's load settings, set "Context Length" to ${n} or more and load the model again.`,
  llamacpp: (n) => `Start llama-server again with a larger context, for example by adding -c ${n.replace(/,/g, '')} to the command that starts it.`,
  'openai-compatible': (n) =>
    `Start the program that runs this model again with a context length of ${n} or more. For vLLM that is the option --max-model-len; other programs name it "context length" or "context size".`,
  unknown: (n) => `In the program that runs this model, set the context length (sometimes called context size or window) to ${n} or more and load the model again.`,
};

const count = (n: number): string => Math.round(n).toLocaleString('en-US');

/** The size suggested when a window is too small: the least a bot with tools can use (see the host's `suggestedWindow`). */
export const SUGGESTED_WINDOW = MIN_LOCAL_CONTEXT;

export function smallWindowAdvice(kind: LocalRuntimeKind | 'unknown', window: number): { problem: string; fix: string } {
  return {
    problem: `This model is loaded with room for about ${count(window)} tokens, which is too little for a bot that uses tools. A bot needs at least ${count(MIN_LOCAL_CONTEXT)}.`,
    fix: HOW_TO_RAISE[kind](count(SUGGESTED_WINDOW)),
  };
}

/** The smallest and largest size the owner may type (the settings contract's own bounds). */
export const TYPED_WINDOW_MIN = 1024;
export const TYPED_WINDOW_MAX = 2_000_000;

export type ContextNotice =
  /** Nothing to say. */
  | null
  /** Known and too small even for the careful way of working: the problem and how to fix it in that program. */
  | { kind: 'small'; problem: string; fix: string }
  /** Known, enough for the careful way of working, short for long jobs. */
  | { kind: 'short'; text: string }
  /** The size is not known: the app works with a guess and says so, and the owner can type the real size. */
  | { kind: 'unknown'; providerId: string; modelId: string; text: string; why: string };

export interface ContextNoticeInput {
  settings: Settings;
  runtimes: readonly DetectedRuntime[];
  /** What the model lists say, by provider id. A provider that was not listed yet is absent. */
  models: Readonly<Record<string, { models: readonly { id: string; contextLength?: number }[] } | undefined>>;
  /** Models ("providerId/modelId") for which the owner chose to carry on with the guess. */
  keptGuess: ReadonlySet<string>;
}

/** The window the app assumes when it knows nothing: the host's own `UNKNOWN_WINDOW`, imported, not copied. Shown so the guess is not passed off as a fact. */
export const GUESSED_WINDOW = UNKNOWN_WINDOW;

/**
 * What the chat says about the everyday model's room to work in.
 *
 * A size the owner typed counts as stated and outranks what the server
 * says. A local model whose size nobody knows is not treated as fine: the
 * owner is asked, once, to type it or to carry on with the guess. In the
 * earlier project an 8,192-token guess was used as if it were
 * a fact, and nobody could tell why long tasks kept losing their start.
 */
export function contextNotice(input: ContextNoticeInput): ContextNotice {
  const { settings, runtimes } = input;
  const main = settings.roles.main;
  if (main === undefined) return null;
  const { providerId, modelId } = splitModelRef(main);
  const provider = settings.providers.find((p) => p.id === providerId);
  if (provider === undefined || !provider.local || provider.managed === true) return null;
  const runtime = runtimes.find((r) => sameEndpoint(r.openaiBaseUrl, provider.baseUrl));
  const kind: LocalRuntimeKind | 'unknown' = runtime?.kind ?? 'unknown';

  const typed = provider.contextOverrides?.[modelId];
  const listing = input.models[providerId];
  const listed = listing?.models.find((m) => m.id === modelId)?.contextLength;
  const known = typed ?? runtime?.loadedContext ?? listed;

  if (known !== undefined) {
    if (known < MIN_LOCAL_CONTEXT) return { kind: 'small', ...smallWindowAdvice(kind, known) };
    if (known >= MIN_AGENT_CONTEXT) return null;
    // A size the owner typed needs no reminder; they have just told us.
    if (typed !== undefined) return null;
    const text = contextWarningText(settings, runtimes);
    return text === null ? null : { kind: 'short', text };
  }

  // Not known. Only said once the server or its model list has been looked at, so the banner does not flash at start-up.
  if (runtime === undefined && listing === undefined) return null;
  if (input.keptGuess.has(main)) return null;
  return {
    kind: 'unknown',
    providerId,
    modelId,
    text: `${provider.label} does not say how much this model can keep in mind at once. waivebot is working with a guess of ${count(GUESSED_WINDOW)} tokens, which is what most model servers offer today. That is a guess, not a measurement: if the real figure is smaller, long tasks may lose their start until the server says so, and if it is larger the bot could do more.`,
    why: runtime !== undefined && runtime.warnings.length > 0 ? runtime.warnings.join(' ') : '',
  };
}

/** The typed size as a whole number inside the allowed range, or null. Accepts "16384", "16,384" and "16k". */
export function parseTypedWindow(text: string): number | null {
  const cleaned = text.trim().toLowerCase().replace(/[,\s_]/g, '');
  const match = /^(\d+(?:\.\d+)?)(k?)$/.exec(cleaned);
  if (match === null) return null;
  const value = Math.round(Number(match[1]) * (match[2] === 'k' ? 1024 : 1));
  return Number.isSafeInteger(value) && value >= TYPED_WINDOW_MIN && value <= TYPED_WINDOW_MAX ? value : null;
}

/** Settings with the owner's figure for one model stored on its provider. It is used as a stated size, never as a measured one. */
export function withTypedWindow(settings: Settings, providerId: string, modelId: string, window: number): Settings {
  return {
    ...settings,
    providers: settings.providers.map((p) => (p.id === providerId ? { ...p, contextOverrides: { ...(p.contextOverrides ?? {}), [modelId]: window } } : p)),
  };
}
