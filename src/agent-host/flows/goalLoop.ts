import type { AgentTurnRequest, TurnResult } from '../contracts';
import { dataNote } from '../tools/guardrails';

/**
 * A goal loop (ledger row P-382): the same bot is given the same goal turn
 * after turn until a check written in code passes, a turn budget is spent,
 * or nothing has changed for a set number of turns. One loop detector lives
 * across all of its turns (`AgentTurnRequest.persistentGuard`), so a bot
 * that repeats itself is caught even when each turn alone looks fine.
 *
 * What the earlier project learned, and what is kept here:
 *
 * - Looping is easy; knowing when to stop is the hard part. The signals, in
 *   order of trust: a check that code runs (a command exits with 0 or it
 *   does not), then a judgement asked for in a turn of its own, then "no
 *   file changed for several turns". A model asked mid-answer whether it is
 *   finished says "Done!" about unfinished work, so the loop never reads the
 *   working turn's own words as a verdict. The judgement in a turn of its
 *   own is the `reviewer` check: where the owner chose it, a model's one
 *   word does end the loop, and the ledger says so (X-40's stated exception).
 * - A long loop that can change files needs hard stops, so every way out
 *   has a name and is reported.
 * - A turn that ran out of steps is told so, or it explores from the start
 *   again and looks exactly like a stuck one.
 * - The detector of repeated calls is one object for the whole loop. With a
 *   new one per turn, a bot that makes the same failing call once a turn is
 *   never caught.
 * - The bot is never told how many turns it has or how many are left: told
 *   it had ten rounds left, a model stopped working and tidied up instead.
 */
export interface GoalLoopInput {
  botId: string;
  sessionId: string;
  /** The owner's goal, the same words every turn. */
  goal: string;
  maxTurns: number;
  /** Turns in a row that changed nothing before the loop gives up. */
  noProgressLimit: number;
  /**
   * The check, run by code after each turn. Absent: the loop ends as met when a turn ends 'done' without
   * having changed anything, after at least one earlier turn did change something. A loop in which no
   * turn ever changed anything is never met: it ends as 'no-progress'.
   */
  check?(result: TurnResult, signal: AbortSignal): Promise<{ passed: boolean; detail: string }>;
  /** One turn. The loop fills in `persistentGuard`; the caller fills in everything else. */
  runTurn(request: Pick<AgentTurnRequest, 'input' | 'persistentGuard'> & { turn: number }, signal: AbortSignal): Promise<TurnResult>;
  /** False ends the loop before the next turn (the flow's own budget of turns is spent). */
  mayStartTurn(): boolean;
  /** The detector's state from an earlier, interrupted run of this loop. */
  savedGuard?: unknown;
  /** Where an interrupted loop had got to, so its turns and its quiet turns are not counted from nothing again. */
  resumeFrom?: { turns: number; idle: number; status?: string };
  /** True when the turn that just ended left something waiting for the owner's yes: asking again would only ask twice. */
  waitingForOwner?(): boolean;
  onTurn?(state: { turn: number; guard: unknown; lastText: string; idle: number; status: string }): void;
  signal: AbortSignal;
}

export interface GoalLoopResult {
  /** 'waiting': a turn left something in the approvals list, and the loop stopped there until the owner answers. */
  status: 'passed' | 'out-of-turns' | 'no-progress' | 'budget' | 'stopped' | 'failed' | 'waiting';
  turns: number;
  /** The last turn's reply. Untrusted. */
  finalText: string;
  /** Plain words: why the loop ended. */
  message: string;
  guard?: unknown;
  /** Quiet turns in a row when the loop ended. */
  idle?: number;
}

/** A ceiling on the ceiling: past this a loop is not working, it is thrashing, on the owner's time and money. */
export const GOAL_HARD_MAX_TURNS = 200;
export const GOAL_HARD_MAX_IDLE = 20;
/** How much of a failed check's output the next turn is shown: the end of it, where the failure usually is. */
export const GOAL_STATUS_TAIL_CHARS = 2000;

/** Said to a bot whose last turn ran out of steps. It carries no number. */
export const CUT_SHORT_NOTE = 'Your previous turn was cut short before it finished. Skip re-exploring and make a concrete change first.';

/**
 * The words of every turn after the first. The goal is the owner's and goes
 * in as written; `status` is composed by the app, with anything that came
 * from a check already inside a data frame. No turn count goes in.
 */
export function continuePrompt(goal: string, status: string): string {
  const middle = status.trim() === '' ? '' : `${status.trim()}\n\n`;
  return `Keep working on this goal:\n\n${goal}\n\n${middle}Continue from where you left off. Do not repeat work that is already done.`;
}

/** What the next turn is told about the check: that it passes, or the end of what it said, as data. */
export function checkStatus(passed: boolean, detail: string): string {
  if (passed) return 'The check now passes.';
  const tail = detail.trim().slice(-GOAL_STATUS_TAIL_CHARS);
  return tail === '' ? 'The check still fails.' : `The check still fails. What it reported:\n\n${dataNote(tail, 'the check')}`;
}

const clamp = (value: number, low: number, high: number): number => (Number.isFinite(value) ? Math.max(low, Math.min(high, Math.floor(value))) : low);
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

export async function runGoalLoop(input: GoalLoopInput): Promise<GoalLoopResult> {
  const maxTurns = clamp(input.maxTurns, 1, GOAL_HARD_MAX_TURNS);
  const noProgressLimit = clamp(input.noProgressLimit, 1, GOAL_HARD_MAX_IDLE);
  let turns = clamp(input.resumeFrom?.turns ?? 0, 0, GOAL_HARD_MAX_TURNS);
  let idle = clamp(input.resumeFrom?.idle ?? 0, 0, GOAL_HARD_MAX_IDLE);
  let status = input.resumeFrom?.status ?? '';
  let guard: unknown = input.savedGuard;
  let finalText = '';
  // `idle` counts the quiet turns since the last one that wrote, so more turns than that means one of them wrote.
  let everWrote = turns > idle;

  const end = (how: GoalLoopResult['status'], message: string): GoalLoopResult => ({
    status: how,
    turns,
    finalText,
    message,
    idle,
    ...(guard !== undefined ? { guard } : {}),
  });

  while (turns < maxTurns) {
    if (input.signal.aborted) return end('stopped', 'Stopped.');
    // Checked first, counted by the caller when the turn starts: a spent budget never starts one more.
    if (!input.mayStartTurn()) return end('budget', 'This workflow reached a limit before the goal was met.');

    const turn = turns + 1;
    const text = turn === 1 ? input.goal : continuePrompt(input.goal, status);
    let result: TurnResult;
    try {
      result = await input.runTurn(
        {
          turn,
          input: { text },
          // One detector for the whole loop: each turn starts from what the turn before left, and hands its own on.
          persistentGuard: {
            ...(guard !== undefined ? { saved: guard } : {}),
            save: (state) => {
              guard = state;
            },
          },
        },
        input.signal,
      );
    } catch (err) {
      turns = turn;
      if (input.signal.aborted) return end('stopped', 'Stopped.');
      return end('failed', `A turn could not be run: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500));
    }
    turns = turn;
    finalText = result.finalText;

    if (result.outcome === 'stopped' || input.signal.aborted) return end('stopped', 'Stopped.');
    if (result.exit === 'budget_stop') return end('budget', 'A spending or token limit was reached before the goal was met.');
    if (result.outcome === 'error') return end('failed', 'The model could not be reached or stopped answering.');
    if (input.waitingForOwner?.() === true) return end('waiting', 'Something is waiting for your OK in Approvals.');

    // A turn that ran out of road is told so; one that ended by itself is not.
    const cutShort = result.outcome === 'paused' ? `${CUT_SHORT_NOTE}\n\n` : '';
    const wroteSomething = result.filesWritten.length > 0;

    if (input.check !== undefined) {
      let verdict: { passed: boolean; detail: string };
      try {
        verdict = await input.check(result, input.signal);
      } catch (err) {
        if (input.signal.aborted) return end('stopped', 'Stopped.');
        // A check that cannot be run has not passed.
        verdict = { passed: false, detail: `The check could not be run: ${err instanceof Error ? err.message : String(err)}` };
      }
      if (input.signal.aborted) return end('stopped', 'Stopped.');
      if (verdict.passed) {
        idle = 0;
        input.onTurn?.({ turn, guard, lastText: finalText, idle, status: '' });
        return end('passed', `The check passed after ${plural(turns, 'turn')}.`);
      }
      status = cutShort + checkStatus(false, verdict.detail);
    } else {
      // With no check, the only thing code can tell is that the bot ended its turn by itself and changed nothing
      // more: there is nothing left that it wants to do. Its words about being finished are not read.
      //
      // That only means something after real work. A bot that never changed anything (it could only read, it
      // answered with a question, it said it could not) has not met a goal by stopping; in the earlier project
      // such a turn counted towards "no progress", which is a failure, and it does here.
      if (result.outcome === 'done' && !wroteSomething && everWrote) {
        input.onTurn?.({ turn, guard, lastText: finalText, idle, status: '' });
        return end('passed', `The bot finished and had nothing more to change after ${plural(turns, 'turn')}.`);
      }
      status = cutShort.trim();
    }

    idle = wroteSomething ? 0 : idle + 1;
    everWrote ||= wroteSomething;
    input.onTurn?.({ turn, guard, lastText: finalText, idle, status });
    if (idle >= noProgressLimit) {
      return end('no-progress', everWrote || input.check !== undefined ? `Nothing changed for ${plural(idle, 'turn')} in a row, so this was stopped.` : `The bot did not change anything in ${plural(turns, 'turn')}, so the goal was not met.`);
    }
  }
  return end('out-of-turns', `The goal was not met within ${plural(maxTurns, 'turn')}.`);
}
