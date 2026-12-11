import { runInNewContext } from 'node:vm';
import type { FlowCheck } from '../../shared/flows';

/**
 * The checks a `verify` step and a goal loop run. Each is decided by code.
 * Where a model is asked (the reviewer), its reply is reduced here to pass
 * or fail and a reason to show: nothing else in it is acted on, and a reply
 * that is not clearly PASS is a fail.
 */
export type CheckOutcome =
  | { kind: 'passed' | 'failed'; detail: string }
  /** The check itself could not go ahead: a limit was reached, the run was stopped, or it needs the owner's yes. */
  | { kind: 'budget' | 'stopped' | 'waiting'; detail: string };

export interface CheckContext {
  /** The bot whose folder a path or a command is taken in. */
  botId: string;
  fileExists(botId: string, path: string): Promise<{ exists: boolean; detail: string }>;
  command(botId: string, command: string, signal: AbortSignal): Promise<CheckOutcome>;
  reviewer(botId: string, question: string, subject: string, signal: AbortSignal): Promise<CheckOutcome>;
  signal: AbortSignal;
}

/** A pattern is matched against at most this much text, so a long result cannot be made into a long wait. */
export const MAX_MATCH_SUBJECT_CHARS = 20_000;
export const MAX_PATTERN_CHARS = 200;
/** A pattern that has not answered in this long is stopped and counts as not matching. */
export const MATCH_TIME_LIMIT_MS = 250;

export type MatchResult = { ok: true; matched: boolean } | { ok: false; reason: 'too-long' | 'invalid' | 'too-slow' };

/**
 * Runs an owner-written pattern. Some patterns take longer than the age of
 * the universe on the wrong text, and a regular expression cannot be
 * interrupted from the same thread, so it runs in a separate context with a
 * time limit that the engine enforces.
 */
export function matchPattern(pattern: string, subject: string, timeLimitMs: number = MATCH_TIME_LIMIT_MS): MatchResult {
  if (pattern.length > MAX_PATTERN_CHARS) return { ok: false, reason: 'too-long' };
  try {
    new RegExp(pattern, 'm');
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  try {
    const matched: unknown = runInNewContext('new RegExp(pattern, "m").test(subject)', { pattern, subject: subject.slice(0, MAX_MATCH_SUBJECT_CHARS) }, { timeout: Math.max(1, timeLimitMs) });
    return { ok: true, matched: matched === true };
  } catch {
    return { ok: false, reason: 'too-slow' };
  }
}

/**
 * Reads a reviewer's reply. The first line that has anything on it must
 * start with the word PASS or the word FAIL. Anything else is a fail:
 * reading an unclear answer as a pass is how a run ends with the work half
 * done. The reason is kept to show the owner and is never acted on.
 */
export function parseVerdict(text: string): { passed: boolean; detail: string } {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const first = lines[0];
  if (first === undefined) return { passed: false, detail: 'The reviewer gave no answer.' };
  const why = (lines[1] ?? '').slice(0, 500);
  // Plain emphasis around the word is common and means nothing; anything else in front of it is not the word.
  const word = first.replace(/^[*_`#\s]+/, '');
  const passes = /^PASS(?![A-Za-z])/.test(word);
  const fails = /^FAIL(?![A-Za-z])/.test(word);
  if (passes && !/\bFAIL/i.test(first)) return { passed: true, detail: why };
  if (fails) return { passed: false, detail: why === '' ? 'The reviewer answered FAIL.' : why };
  return { passed: false, detail: `The reviewer did not answer PASS or FAIL, so this counts as not passed. It said: ${first.slice(0, 200)}` };
}

/** True for the checks that look at a result's text and so can be run on each item of a fan-out step by itself. */
export function checksText(check: FlowCheck): boolean {
  return check.kind === 'not-empty' || check.kind === 'contains' || check.kind === 'matches' || check.kind === 'json';
}

/** JSON as bots write it: the whole reply, or the one fenced block in it. */
function parsesAsJson(text: string): boolean {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(trimmed);
  try {
    JSON.parse(fenced?.[1] ?? trimmed);
    return true;
  } catch {
    return false;
  }
}

/** The checks that need nothing but the text. */
export function checkText(check: Extract<FlowCheck, { kind: 'not-empty' | 'contains' | 'matches' | 'json' }>, subject: string): { passed: boolean; detail: string } {
  switch (check.kind) {
    case 'not-empty':
      return subject.trim() !== '' ? { passed: true, detail: '' } : { passed: false, detail: 'The result is empty.' };
    case 'contains':
      return subject.includes(check.text) ? { passed: true, detail: '' } : { passed: false, detail: `The result does not contain "${check.text.slice(0, 80)}".` };
    case 'json':
      return parsesAsJson(subject) ? { passed: true, detail: '' } : { passed: false, detail: 'The result is not valid JSON.' };
    case 'matches': {
      const result = matchPattern(check.pattern, subject);
      if (!result.ok) {
        const why = result.reason === 'invalid' ? 'The pattern is not a valid one.' : result.reason === 'too-long' ? 'The pattern is too long.' : 'The pattern took too long to check and was stopped.';
        return { passed: false, detail: why };
      }
      return result.matched ? { passed: true, detail: '' } : { passed: false, detail: 'The result does not match the pattern.' };
    }
  }
}

export async function evaluateCheck(check: FlowCheck, subject: string, ctx: CheckContext): Promise<CheckOutcome> {
  if (ctx.signal.aborted) return { kind: 'stopped', detail: 'Stopped.' };
  switch (check.kind) {
    case 'not-empty':
    case 'contains':
    case 'matches':
    case 'json': {
      const result = checkText(check, subject);
      return { kind: result.passed ? 'passed' : 'failed', detail: result.detail };
    }
    case 'file-exists': {
      const found = await ctx.fileExists(ctx.botId, check.path);
      return { kind: found.exists ? 'passed' : 'failed', detail: found.detail };
    }
    case 'command':
      return ctx.command(ctx.botId, check.command, ctx.signal);
    case 'reviewer':
      return ctx.reviewer(check.botId, check.question, subject, ctx.signal);
  }
}
