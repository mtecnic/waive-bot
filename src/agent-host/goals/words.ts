import type { Goal, GoalTask } from '../../shared/goals';

/**
 * What the owner is told about a goal on a messaging platform: how it is
 * going when they ask, and how it ended. Composed by the app from the goal's
 * own record. A helper's report is never quoted here: only the lead's final
 * answer, which is the lead bot's own reply to the owner, is passed on.
 */

const TASK_WORDS: Record<GoalTask['state'], string> = {
  queued: 'waiting its turn',
  running: 'working',
  'waiting-approval': 'waiting for your OK in the app',
  done: 'finished',
  failed: 'did not finish',
  stopped: 'stopped',
  interrupted: 'interrupted when the app closed',
};

const GOAL_WORDS: Record<Goal['state'], string> = {
  queued: 'waiting its turn',
  running: 'being worked on',
  done: 'finished',
  failed: 'not finished',
  stopped: 'stopped',
  interrupted: 'interrupted when the app closed; continue it on the Team page',
};

/** A goal that "Pause all bots" put on hold. */
const HELD_WORDS = 'on hold since all bots were paused; resume the bots, then continue it on the Team page';

const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const tokens = (n: number): string => Math.max(0, Math.round(n)).toLocaleString('en-US');

/** How a goal is going, as a short list. */
export function progressText(goal: Goal | undefined): string {
  if (goal === undefined) return 'No goal has been started from here yet. Send "goal: " followed by what you want done.';
  const held = goal.state === 'interrupted' && goal.heldByPause === true;
  const lines = [`Goal "${oneLine(goal.title, 100)}": ${goal.waitingApproval === true ? 'waiting for your OK in the app' : held ? HELD_WORDS : GOAL_WORDS[goal.state]}.`];
  if (goal.tasks.length === 0) lines.push(goal.state === 'running' ? 'The lead bot is still planning; no task has been handed out yet.' : 'No task was handed out.');
  for (const task of goal.tasks.slice(0, 24)) {
    const how = task.state === 'interrupted' && task.heldByPause === true ? 'on hold since all bots were paused' : TASK_WORDS[task.state];
    lines.push(`- ${oneLine(task.title, 80)} (${task.copy ? 'a copy of the lead bot' : oneLine(task.botName, 40)}): ${how}`);
  }
  if (goal.tasks.length > 24) lines.push(`…and ${String(goal.tasks.length - 24)} more.`);
  lines.push(`Used so far: ${tokens(goal.cost.tokens)} tokens${goal.cost.costUsd !== undefined && goal.cost.costUsd > 0 ? `, ${goal.cost.costKnown ? '' : 'at least '}$${goal.cost.costUsd.toFixed(2)}` : ''}.`);
  return lines.join('\n');
}

/** What is said where a goal was started, once it has ended. */
export function endedText(goal: Goal, maxChars = 6000): string {
  const head = `Goal "${oneLine(goal.title, 100)}" ${goal.state === 'done' ? 'is finished' : goal.state === 'stopped' ? 'was stopped' : goal.state === 'interrupted' ? (goal.heldByPause === true ? 'was put on hold because all bots were paused' : 'was interrupted when the app closed') : 'did not finish'}.`;
  const parts = [head];
  if (goal.note !== undefined && goal.note.trim() !== '') parts.push(oneLine(goal.note, 400));
  const answer = (goal.answer ?? '').trim();
  if (answer !== '') {
    const room = Math.max(200, maxChars - parts.join('\n\n').length - 80);
    parts.push(answer.length > room ? `${answer.slice(0, room)}\n\n(Shortened. The whole answer is on the Team page in the app.)` : answer);
  } else if (goal.state !== 'done') {
    parts.push('There is no answer. The Team page in the app shows what each task did.');
  }
  return parts.join('\n\n');
}

/** What is said in place of starting a goal while the lead bot is held back for a risky combination of abilities. */
export const GOAL_HELD_BACK_TEXT =
  'A goal cannot be started from here: the lead bot may read content from strangers, reach private data and send things out, all at once, so it only answers in words on messaging. Start the goal on the Team page in the app.';

/** What is said when a goal has just been started from a platform. */
export const STARTED_TEXT = 'Started. I will reply here when the goal has ended. Anything that needs your OK waits on the Approvals page in the app. Send "progress" to see how it is going.';
