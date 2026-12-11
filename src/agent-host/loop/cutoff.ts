import type { FinishReason } from '../../shared/events';
import type { Timers } from '../../providers/types';
import type { PendingCall } from '../contracts';
import { refusalText } from '../tools/refusals';

export interface DroppedCall {
  call: PendingCall;
  /** Fixed text given to the model as the call's result. */
  why: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * True when argument text stops in the middle of its JSON: inside a string,
 * or with a bracket still open. This is what a cut-off looks like when the
 * server reports a normal finish, which some do.
 */
export function endsMidJson(argsText: string): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const ch of argsText) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth -= 1;
  }
  return inString || depth > 0;
}

/** The call's arguments arrived as one complete JSON object, exactly as the server sent them. */
function wholeAsReceived(call: PendingCall): boolean {
  if (call.truncated === true || call.argsError !== undefined) return false;
  if (!isPlainObject(call.args)) return false;
  if (call.argsText.trim() === '') return Object.keys(call.args).length === 0;
  try {
    return isPlainObject(JSON.parse(call.argsText));
  } catch {
    return false;
  }
}

/** The call itself was cut: flagged by the adapter, or its argument text stops mid-JSON. */
function isCut(call: PendingCall): boolean {
  return call.truncated === true || (call.argsError !== undefined && endsMidJson(call.argsText));
}

/**
 * Which calls of a step may run. After an output cut-off (finish 'length',
 * or any call that arrived cut) no write tool runs at all, and a read tool
 * runs only when its own arguments arrived whole. A truncated call is never
 * repaired and never run.
 *
 * Writes are refused even when their own arguments look complete: a model
 * that hit its limit may have meant to write more than it managed to send,
 * and a short file written over a long one cannot be told from a mistake.
 * A tool whose effect is unknown is treated as a write.
 */
export function selectRunnableCalls(
  calls: PendingCall[],
  context: { finish: FinishReason; effectOf(name: string): 'read' | 'write' | undefined },
): { run: PendingCall[]; dropped: DroppedCall[] } {
  const cut = context.finish === 'length' || calls.some(isCut);
  if (!cut) return { run: [...calls], dropped: [] };
  const run: PendingCall[] = [];
  const dropped: DroppedCall[] = [];
  for (const call of calls) {
    if (isCut(call) || call.argsError !== undefined) dropped.push({ call, why: refusalText('truncatedCall') });
    else if (context.effectOf(call.name) !== 'read') dropped.push({ call, why: refusalText('writeCutOff') });
    else if (!wholeAsReceived(call)) dropped.push({ call, why: refusalText('truncatedCall') });
    else run.push(call);
  }
  return { run, dropped };
}

export interface EmptyReplyCounter {
  /** Records one reply; true when the cap of empty replies in a row is reached. */
  note(reply: { text: string; calls: number }): boolean;
  reset(): void;
}

/**
 * Counts empty replies in a row, not per turn: one empty reply early in a
 * long task must not count against one that happens an hour later.
 */
export function createEmptyReplyCounter(cap: number): EmptyReplyCounter {
  let inRow = 0;
  return {
    note(reply) {
      if (reply.calls > 0 || reply.text.trim() !== '') {
        inRow = 0;
        return false;
      }
      inRow += 1;
      return inRow >= cap;
    },
    reset() {
      inRow = 0;
    },
  };
}

export interface RunawayLimits {
  /** Share of the reply limit that reasoning alone may fill. */
  fraction: number;
  /** Characters a token is taken to be, for this threshold only. */
  charsPerToken: number;
  /** Never fewer: an ordinary amount of reasoning on a small reply limit is not a runaway. */
  minChars: number;
  /** Never more: on a large reply limit a real runaway is stopped here instead of being paid for to the end. */
  maxChars: number;
}

export interface RunawayPolicy {
  /** Reasoning characters a call may produce before any text or tool call, for the reply limit (max_tokens) it is sent with. */
  limitChars(maxTokens: number, limits: RunawayLimits): number;
  /** What to do after a runaway: first retry with thinking off, then give up. */
  next(): 'retry-thinking-off' | 'give-up';
}

export function createRunawayPolicy(): RunawayPolicy {
  let seen = 0;
  return {
    limitChars(maxTokens, limits) {
      // Three quarters of the reply limit actually sent, between a floor and a ceiling (the earlier
      // project's rule and numbers). Without the floor, a reasoning model on an 8,192-token window was stopped at
      // about 6,000 characters, below what such models think on an ordinary question.
      const tokens = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 16_384;
      const share = Math.round(tokens * limits.charsPerToken * limits.fraction);
      return Math.min(limits.maxChars, Math.max(limits.minChars, share));
    },
    next() {
      seen += 1;
      // One retry without thinking; a model that still only reasons will not stop on a third try either.
      return seen === 1 ? 'retry-thinking-off' : 'give-up';
    },
  };
}

export interface WallClock {
  stop(): void;
}

/** How many checks one cap is divided into. A check that fires late by more than its own interval means the machine slept. */
const WALL_CLOCK_CHECKS = 30;

/**
 * A cap on how long one model call may take, counted in time the machine was
 * awake. A laptop that sleeps for an hour mid-reply must not have the reply
 * killed the moment it wakes: the cap is checked in short intervals, and an
 * interval that took far longer than it was set for is counted as its own
 * length only (the rest was sleep).
 */
export function startWallClock(timers: Timers, capMs: number, onExpire: () => void): WallClock {
  const interval = Math.max(1, Math.ceil(capMs / WALL_CLOCK_CHECKS));
  let left = capMs;
  let stopped = false;
  let handle: unknown;
  const arm = (): void => {
    const planned = Math.min(interval, left);
    const armedAt = timers.now();
    handle = timers.setTimeout(() => {
      if (stopped) return;
      const elapsed = timers.now() - armedAt;
      // Late by more than the interval itself: asleep in between. Only the planned part counts.
      left -= elapsed > planned + interval ? planned : Math.max(elapsed, planned);
      if (left <= 0) {
        stopped = true;
        onExpire();
      } else arm();
    }, planned);
  };
  arm();
  return {
    stop() {
      stopped = true;
      timers.clearTimeout(handle);
    },
  };
}
