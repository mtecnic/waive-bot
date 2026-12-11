import type { ModelStreamEvent } from '../shared/events';

/**
 * Pieces every wire adapter uses to turn a stream into events. They hold no
 * state of their own: each `stream()` call builds what it needs, so nothing
 * from a failed attempt can leak into the next one.
 */

/**
 * An id for a tool call the server sent without one. The random part makes
 * it unique across turns: a plain `call_0` repeated in every turn, and a
 * later repair that pairs results with calls by id would join a result to a
 * call from another turn.
 */
export function mintCallId(index: number): string {
  return `call_${String(index)}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/**
 * Whether JSON text stops before it is finished: inside a string, or with a
 * bracket still open. This is how a cut-off tool call is recognised when the
 * server reports an ordinary stop. It looks only at structure, never at the
 * wording of a parser's error message, which differs between engines and
 * changes between versions.
 */
export function isUnterminatedJson(text: string): boolean {
  let inString = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === 92) escaped = true;
      else if (ch === 34) inString = false;
      continue;
    }
    if (ch === 34) inString = true;
    else if (ch === 123 || ch === 91) depth++;
    else if (ch === 125 || ch === 93) depth--;
  }
  return inString || depth > 0;
}

export interface FinishedCall {
  index: number;
  id: string;
  name: string;
  argsText: string;
}

/**
 * The closing event of one tool call. Argument fragments were concatenated
 * as text and are parsed here, once. Text that does not parse is reported as
 * `argsError`, never replaced by `{}`: running a tool with silently emptied
 * arguments is the most dangerous failure this layer can produce.
 *
 * `cutByLimit` is true for the call the output limit ended on.
 */
export function toolCallEnd(call: FinishedCall, cutByLimit: boolean): ModelStreamEvent {
  const base = { type: 'tool-call-end' as const, index: call.index, id: call.id, name: call.name };
  const text = call.argsText.trim();
  if (text === '') {
    // A tool without parameters is commonly sent with empty arguments; a call the limit ended on is not that.
    return cutByLimit ? { ...base, argsError: 'The tool call was cut off before its arguments arrived.', truncated: true } : { ...base, args: {} };
  }
  try {
    const args = JSON.parse(text) as unknown;
    return cutByLimit ? { ...base, args, truncated: true } : { ...base, args };
  } catch (err) {
    const argsError = err instanceof Error ? err.message : 'Invalid JSON in tool arguments';
    return cutByLimit || isUnterminatedJson(text) ? { ...base, argsError, truncated: true } : { ...base, argsError };
  }
}

/** Prefix of the error message for a thinking runaway; the agent loop recognises the case by it. */
export const RUNAWAY_PREFIX = 'thinking-runaway:';

export interface RunawayGuard {
  /** Counts reasoning text. True once the limit is passed with nothing said and no tool called. */
  onReasoning(text: string): boolean;
  /** An answer or a tool call started: thinking led somewhere, so it is no runaway. */
  onOutput(): void;
  chars(): number;
}

export function createRunawayGuard(limitChars: number | undefined): RunawayGuard {
  let chars = 0;
  let produced = false;
  return {
    onReasoning(text) {
      chars += text.length;
      return limitChars !== undefined && !produced && chars > limitChars;
    },
    onOutput() {
      produced = true;
    },
    chars: () => chars,
  };
}

export function runawayError(chars: number): ModelStreamEvent {
  return {
    type: 'error',
    error: {
      kind: 'timeout',
      message: `${RUNAWAY_PREFIX} the model wrote ${chars.toLocaleString('en-US')} characters of thinking without starting an answer.`,
    },
  };
}

/** A controller that aborts when `outer` does, so one request can also be ended from the inside. */
export function linkedAbort(outer: AbortSignal): { controller: AbortController; dispose(): void } {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (outer.aborted) controller.abort();
  else outer.addEventListener('abort', onAbort, { once: true });
  return { controller, dispose: () => outer.removeEventListener('abort', onAbort) };
}
