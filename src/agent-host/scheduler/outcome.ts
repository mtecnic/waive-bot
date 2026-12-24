import { RUN_SUMMARY_CHARS } from '../../shared/routines';
import type { TurnResult } from '../contracts';
import type { RoutineOutcome } from './engine';

/**
 * What a finished turn means for the scheduled task it ran for. The row in the history always has something to
 * read: the bot's answer or, where it gave none, the app's own report of the steps that were made. The two are
 * told apart by `answered`, because only the first may leave this computer as "the bot wrote": the report names
 * the files that were changed and the sites that were opened, and no bot chose those words.
 */
export function routineOutcome(result: Pick<TurnResult, 'exit' | 'outcome' | 'finalText' | 'report'>): Omit<RoutineOutcome, 'sessionId'> {
  const answered = result.finalText.trim() !== '';
  const summary = (answered ? result.finalText : (result.report ?? '')).slice(0, RUN_SUMMARY_CHARS);
  const status =
    result.exit === 'budget_stop'
      ? 'over-budget'
      : result.outcome === 'done'
        ? 'success'
        : result.outcome === 'paused'
          ? 'partial'
          : result.outcome === 'stopped'
            ? 'interrupted'
            : 'error';
  return { status, ...(summary !== '' ? { summary } : {}), ...(answered ? { answered: true as const } : {}) };
}
