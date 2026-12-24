import { useState } from 'react';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import type { ApprovalAnsweredElsewhere, ApprovalChoice, ApprovalItem } from '../../../../shared/approvals';
import { doneAtOnce, fromCarryingOn } from './describe';

/**
 * What the owner answered in this window, by request, so the place a request
 * was shown can say how it ended once the request itself is gone from the
 * list: "You allowed this once." under the call it was about. It is a note
 * for the page and nothing else: it is written after the main process has
 * taken the answer, and nothing reads it to decide anything.
 */

/** A request that was answered somewhere else, or ran out of time, before this answer arrived. */
export const NOT_WAITING = 'That request was no longer waiting, so nothing was changed.';
export const NOT_SAVED = 'Your answer could not be saved. Nothing was allowed. Please try again.';

/** The answer in a sentence, for the place the request was shown. */
export function outcomeWords(item: Pick<ApprovalItem, 'state' | 'kind'> & Partial<Pick<ApprovalItem, 'sessionId' | 'unattended'>>, choice: ApprovalChoice): string {
  const plan = item.kind === 'plan';
  if (item.state === 'queued') {
    if (choice.decision === 'deny') return 'You dismissed this. Nothing was done.';
    if (choice.learn !== undefined) return 'You allowed this for the next time it runs, and you will not be asked for this again. You can take that back on the Approvals page.';
    if (choice.scope === 'always-allow') return 'You allowed this from now on. Nothing was done this time.';
    if (fromCarryingOn({ ...item, unattended: item.unattended === true })) {
      return doneAtOnce(item) ? 'You allowed this. It is being done now.' : 'You allowed this, once, for the next time the bot tries. Nothing was done yet: to let it go on now, write to it in that conversation.';
    }
    return plan ? 'You allowed this plan for the next time it runs.' : 'You allowed this for the next time it runs.';
  }
  if (choice.decision === 'deny') return plan ? 'You did not allow this plan.' : 'You did not allow this.';
  if (choice.learn !== undefined) return 'You allowed this, and you will not be asked for this again. You can take that back on the Approvals page.';
  if (choice.scope === 'always-allow') return 'You allowed this, and this kind of action from now on.';
  if (choice.scope === 'allow-for-task') return 'You allowed this for the rest of this task.';
  return plan ? 'You allowed this plan.' : 'You allowed this once.';
}

/**
 * The same sentence for an answer the owner gave outside this window, with where. The main process says what
 * the answer was (shared/approvals.ts, ApprovalAnsweredElsewhere), and whether the request was being waited on
 * or had been left for later.
 */
export function elsewhereWords(answer: Pick<ApprovalAnsweredElsewhere, 'kind' | 'choice' | 'state'> & Partial<Pick<ApprovalAnsweredElsewhere, 'from'>>): string {
  return `${outcomeWords({ state: answer.state, kind: answer.kind }, answer.choice)} Answered from ${answer.from === 'telegram' ? 'Telegram' : 'Discord'}.`;
}

/** Answers are only worth remembering while their conversation can still be on screen. */
const MAX_OUTCOMES_KEPT = 200;

interface OutcomeState {
  said: Readonly<Record<string, string>>;
}

export const outcomeStore = createStore<OutcomeState>(() => ({ said: {} }));

/** Remembers how a request ended. The oldest are forgotten first. */
export function noteOutcome(approvalId: string, words: string): void {
  outcomeStore.setState((state) => {
    const entries = Object.entries(state.said).filter(([id]) => id !== approvalId);
    entries.push([approvalId, words]);
    return { said: Object.fromEntries(entries.slice(-MAX_OUTCOMES_KEPT)) };
  });
}

/** How the request with this id ended, when it was answered in this window; otherwise null. */
export function useOutcome(approvalId: string | undefined): string | null {
  return useStore(outcomeStore, (state) => (approvalId === undefined ? null : (state.said[approvalId] ?? null)));
}

/**
 * For a place that shows one request at a time and has no other record of which (the plan card, the notice that
 * a task is paused for its plan): how the request that was last shown there ended, once it is gone. Null while
 * a request is being shown, and when the last one was not answered in this window.
 */
export function useOutcomeOfLast(shownNow: string | undefined): string | null {
  const [last, setLast] = useState(shownNow);
  if (shownNow !== undefined && shownNow !== last) setLast(shownNow);
  return useOutcome(shownNow === undefined ? last : undefined);
}
