import type { LocalRuntimeKind } from '../../shared/models';
import { MIN_LOCAL_CONTEXT } from '../../shared/settings';

/**
 * What to tell the owner when a model on their own computer is loaded with
 * too little room for a bot that uses tools (requirement D5): the problem in
 * one plain sentence, and the fix for the program that runs the model.
 *
 * Every request carries the bot's instructions and the descriptions of its
 * tools and keeps room for the reply. When what is left for the conversation
 * is too small, the conversation is summarised on almost every turn, replies
 * are cut and the model loses track of the task. So a window below the
 * minimum is always worth saying, before the first message and not after the
 * first failure.
 */

/** Suggested sizes are rounded up to a multiple of this (the sizes local programs offer). */
const WINDOW_STEP = 8192;
/** Tokens the conversation itself needs after the instructions, the tools and the reply. A design value. */
const MIN_HISTORY_TOKENS = 6000;
/** What the trimmed instructions and a capped tool list take when nothing was measured yet. A design value. */
const DEFAULT_OVERHEAD = 5000;

const count = (n: number): string => Math.round(n).toLocaleString('en-US');

/**
 * The smallest window (a multiple of 8,192, never below the minimum) that
 * leaves the conversation enough room beside `overhead` tokens of
 * instructions and tools and a reply reserve of a quarter of the window.
 */
export function suggestedWindow(overhead: number = DEFAULT_OVERHEAD): number {
  const fixed = Number.isFinite(overhead) && overhead > 0 ? overhead : DEFAULT_OVERHEAD;
  let window = Math.ceil(MIN_LOCAL_CONTEXT / WINDOW_STEP) * WINDOW_STEP;
  // The reserve is a quarter of the window, so this ends; the cap is for a nonsense overhead.
  while (window < 1 << 20 && window - fixed - Math.floor(window / 4) < MIN_HISTORY_TOKENS) window += WINDOW_STEP;
  return window;
}

const HOW_TO_RAISE: Record<LocalRuntimeKind | 'unknown', (n: string) => string> = {
  ollama: (n) =>
    `Ollama loads models with a small context length unless told otherwise. Open Ollama's settings and move "Context length" to ${n} or more, or start Ollama with the setting OLLAMA_CONTEXT_LENGTH=${n.replace(/,/g, '')}. Then send a message again so the model is loaded afresh.`,
  lmstudio: (n) => `In LM Studio, open the model's load settings, set "Context Length" to ${n} or more and load the model again.`,
  llamacpp: (n) => `Start llama-server again with a larger context, for example by adding -c ${n.replace(/,/g, '')} to the command that starts it.`,
  'openai-compatible': (n) =>
    `Start the program that runs this model again with a context length of ${n} or more. For vLLM that is the option --max-model-len; other programs name it "context length" or "context size".`,
  unknown: (n) => `In the program that runs this model, set the context length (sometimes called context size or window) to ${n} or more and load the model again.`,
};

/** True when this window is too small even for the careful way of working. An unknown window is not evidence of a small one. */
export function windowTooSmall(window: number | undefined): boolean {
  return window !== undefined && Number.isFinite(window) && window > 0 && window < MIN_LOCAL_CONTEXT;
}

export function smallWindowAdvice(kind: LocalRuntimeKind | 'unknown', window: number, overhead?: number): { problem: string; fix: string } {
  const wanted = count(suggestedWindow(overhead));
  return {
    problem: `This model is loaded with room for about ${count(window)} tokens, which is too little for a bot that uses tools. A bot needs at least ${count(MIN_LOCAL_CONTEXT)}.`,
    fix: HOW_TO_RAISE[kind](wanted),
  };
}
