import type { ApprovalChoice, ApprovalItem } from '../../../../shared/approvals';
import { useAppStore } from '../../state/appStore';
import { againRequest } from '../fleet/model';
import { fromBackgroundTask } from './describe';
import { NOT_SAVED, NOT_WAITING, noteOutcome, outcomeWords } from './outcomes';

/**
 * The one way an answer leaves the page, wherever the request was shown: on
 * the Approvals page, beside a call in a conversation, or in the bar at the
 * bottom of the window. It names a request and a choice and nothing else,
 * and hands them to the main process through the app's own bridge. What is
 * approved is the action the main process stored when the bot asked; the
 * page cannot supply or change it, from any of the three places.
 */

export interface Answered {
  /** False when the request was no longer waiting, or the answer could not be handed over. */
  accepted: boolean;
  /** Something the owner should read about this answer, or null. */
  notice: string | null;
}

export async function answerRequest(item: ApprovalItem, choice: ApprovalChoice): Promise<Answered> {
  try {
    const accepted = await window.waivebot.approvals.decide(item.id, choice);
    const next = await window.waivebot.approvals.list();
    useAppStore.getState().acceptApprovals(next);
    if (!accepted) return { accepted, notice: NOT_WAITING };
    // A background task has no "next time" of its own: it ran once and ended when it had to ask. A yes to what
    // it asked is only worth something if the task then runs again, so that is done here, once the last of its
    // requests has been answered.
    const notice = choice.decision === 'allow' && fromBackgroundTask(item) ? await runTaskAgain(item, next) : null;
    noteOutcome(item.id, notice ?? outcomeWords(item, choice));
    return { accepted, notice };
  } catch {
    return { accepted: false, notice: NOT_SAVED };
  }
}

/**
 * Starts the task a request belonged to once more, after the owner allowed the request. Returns the sentence
 * shown to the owner. While other requests of the same task still wait, nothing is started: the task would only
 * stop at the next one again.
 */
async function runTaskAgain(item: ApprovalItem, approvals: readonly ApprovalItem[]): Promise<string> {
  const left = approvals.filter((other) => other.sessionId === item.sessionId && other.state === 'queued').length;
  if (left > 0) return `Allowed. This task has ${left === 1 ? 'one more request' : `${String(left)} more requests`} waiting below. It starts again when you have answered ${left === 1 ? 'it' : 'the last one'}.`;
  const manual = 'Allowed. The task could not be started again from here: open the Team page and press "Run again" on it.';
  try {
    const board = await window.waivebot.fleet.board();
    const task = board.tasks.find((candidate) => candidate.sessionId === item.sessionId);
    if (task === undefined) return manual;
    const started = await window.waivebot.fleet.startTask(againRequest(task));
    return started.ok ? `Allowed. ${item.botName} has started the task "${task.title}" again and will now do what you allowed. Its result appears on the Team page.` : `Allowed, but the task was not started again: ${started.message} You can start it from the Team page with "Run again".`;
  } catch {
    return manual;
  }
}
