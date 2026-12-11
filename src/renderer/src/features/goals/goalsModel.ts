import { DelegationSettings, LIVE_GOAL_STATES, LIVE_TASK_STATES, MIN_GOAL_CHARS } from '../../../../shared/goals';
import type { DelegatedLabel, Goal, GoalCost, GoalState, GoalTask, GoalTaskState } from '../../../../shared/goals';

/**
 * What the Team page shows of goals, worked out from the agent host's list
 * and nothing else. Everything here is words and rows: no decision about
 * what a bot may do is made on the page.
 */
export const GOAL_COPY = {
  title: 'Goals',
  intro: 'Give the lead bot a goal. It splits the work into tasks, hands them to your other bots or to copies of itself, and writes the final answer. You see the plan and how each task is getting on here.',
  noLead: 'No bot is marked as the lead yet. Open a bot on the Bots page and tick "This is the lead bot".',
  leadIs: (name: string): string => `The lead bot is ${name}.`,
  newGoal: 'Give the lead bot a goal',
  prompt: 'What do you want done?',
  promptHint:
    'Say what you want in the end. The lead bot plans the steps itself. Before it hands out tasks it asks for your OK on the Approvals page, and so does a helper before anything that changes, deletes or sends.',
  start: 'Start the goal',
  cancel: 'Cancel',
  tooShort: 'Describe the goal in at least a sentence.',
  startFailed: 'The goal could not be started. Try again in a moment.',
  empty: 'No goals yet.',
  failed: 'The goals could not be loaded. Try again in a moment.',
  stopAll: 'Stop everything',
  stopTask: 'Stop this task',
  resume: 'Continue the goal',
  dismiss: 'Remove from the list',
  open: 'Open conversation',
  showAnswer: 'Show the answer',
  hideAnswer: 'Hide the answer',
  showResult: 'Show the result',
  hideResult: 'Hide the result',
  toApprovals: 'Go to its request',
  answerTitle: 'Final answer',
  helperWords: 'This is what the helper wrote, not something waivebot checked.',
  untrusted: 'Read material from outside (web pages, mail or the like): the lead bot is told to treat this result as untrusted.',
  noTasksYet: 'No task has been handed out yet.',
  limitsTitle: 'Limits for goals',
  limitsMayDelegate: 'A helper may hand part of its task on to another helper (one level only)',
  limitsMayDelegateHint: 'Off: only the lead bot hands out tasks. On: a helper that has "Hand out the tasks of a goal" ticked may split its own task once more; a task handed on that way cannot.',
  limitsSave: 'Save the limits',
  limitsSaved: 'Saved. The new limits apply to tasks that have not started yet.',
  limitsBad: 'One of the values is missing or out of range. Use whole numbers: at least 1 everywhere, and at least 1,000 for tokens.',
  limitsSaveFailed: 'The limits could not be saved. Try again.',
} as const;

const GOAL_STATE: Record<GoalState, string> = {
  queued: 'Waiting its turn',
  running: 'Working',
  done: 'Finished',
  failed: 'Did not finish',
  stopped: 'Stopped',
  interrupted: 'Interrupted: the app was closed',
};

const TASK_STATE: Record<GoalTaskState, string> = {
  queued: 'Waiting its turn',
  running: 'Working',
  'waiting-approval': 'Waiting for your OK',
  done: 'Finished',
  failed: 'Did not finish',
  stopped: 'Stopped',
  interrupted: 'Interrupted: the app was closed',
};

/** Interrupted by "Pause all bots", not by the app closing: on hold until the owner continues it. */
const HELD_STATE = 'On hold: all bots were paused';

const whole = (n: number): string => Math.max(0, Math.round(n)).toLocaleString('en-US');

/**
 * What something has used so far. Tokens are always counted; money only
 * where a price is known, and then beside the tokens: "$0.00" for a model
 * with no price would read as "free". A total with an unpriced call in it is
 * a lower bound, and says so.
 */
export function costText(cost: GoalCost): string {
  const tokens = `${whole(cost.tokens)} tokens`;
  if (cost.costUsd === undefined || cost.costUsd <= 0) return tokens;
  return `${tokens} · ${cost.costKnown ? '' : 'at least '}$${cost.costUsd.toFixed(2)}`;
}

export interface GoalTaskRow {
  id: string;
  title: string;
  /** Who does it: a bot's name, or "a copy of <lead>". */
  who: string;
  state: GoalTaskState;
  stateLabel: string;
  cost: string;
  /** One line: who, state and cost. */
  line: string;
  summary?: string;
  notes: string[];
  untrusted: boolean;
  canStop: boolean;
  waiting: boolean;
  sessionId: string;
  /** Whether the task ever started: one that did not has no conversation to open. */
  started: boolean;
  /** 0 for a task the lead handed out, 1 for one a task handed on. Only used to indent. */
  indent: number;
}

export interface GoalRow {
  id: string;
  title: string;
  lead: string;
  state: GoalState;
  stateLabel: string;
  cost: string;
  /** One line: lead, state, tasks finished, cost. */
  line: string;
  note?: string;
  answer?: string;
  canStop: boolean;
  canResume: boolean;
  canDismiss: boolean;
  waiting: boolean;
  sessionId: string;
  tasks: GoalTaskRow[];
}

/** Tasks in the order of the tree: each task is followed by the tasks it handed on. */
function treeOrder(tasks: readonly GoalTask[]): GoalTask[] {
  const out: GoalTask[] = [];
  const known = new Set(tasks.map((task) => task.id));
  const walk = (parentId: string | undefined, depth: number): void => {
    // A ring cannot be built by the host; the bound is for a damaged file.
    if (depth > 8) return;
    for (const task of tasks) {
      // A task whose parent is no longer listed is shown at the top rather than lost.
      const parent = task.parentTaskId !== undefined && known.has(task.parentTaskId) ? task.parentTaskId : undefined;
      if (parent !== parentId) continue;
      out.push(task);
      walk(task.id, depth + 1);
    }
  };
  walk(undefined, 0);
  return out;
}

export function goalRows(goals: readonly Goal[]): GoalRow[] {
  return goals.map((goal) => {
    const live = LIVE_GOAL_STATES.has(goal.state);
    const tasks = treeOrder(goal.tasks).map((task): GoalTaskRow => {
      const who = task.copy ? `a copy of ${task.botName}` : task.botName;
      const cost = costText(task.cost);
      const stateLabel = task.state === 'interrupted' && task.heldByPause === true ? HELD_STATE : TASK_STATE[task.state];
      return {
        id: task.id,
        title: task.title,
        who,
        state: task.state,
        stateLabel,
        cost,
        line: `${who} · ${stateLabel}${task.startedAt === undefined ? '' : ` · ${cost}`}`,
        ...(task.summary !== undefined && task.summary.trim() !== '' ? { summary: task.summary } : {}),
        notes: task.narrowed,
        untrusted: task.readUntrusted,
        canStop: live && LIVE_TASK_STATES.has(task.state),
        waiting: task.state === 'waiting-approval',
        sessionId: task.sessionId,
        started: task.startedAt !== undefined,
        indent: Math.max(0, task.depth - 1),
      };
    });
    const done = goal.tasks.filter((task) => task.state === 'done').length;
    const stateLabel =
      goal.waitingApproval === true ? 'Waiting for your OK' : goal.state === 'running' && goal.tasks.length === 0 ? 'Planning' : goal.state === 'interrupted' && goal.heldByPause === true ? HELD_STATE : GOAL_STATE[goal.state];
    const cost = costText(goal.cost);
    const progress = goal.tasks.length === 0 ? '' : ` · ${String(done)} of ${String(goal.tasks.length)} ${goal.tasks.length === 1 ? 'task' : 'tasks'} finished`;
    return {
      id: goal.id,
      title: goal.title,
      lead: goal.leadBotName,
      state: goal.state,
      stateLabel,
      cost,
      line: `Lead: ${goal.leadBotName} · ${stateLabel}${progress} · ${cost} so far`,
      ...(goal.note !== undefined ? { note: goal.note } : {}),
      ...(goal.answer !== undefined && goal.answer.trim() !== '' ? { answer: goal.answer } : {}),
      canStop: live,
      canResume: goal.state === 'interrupted',
      canDismiss: !live,
      waiting: goal.waitingApproval === true,
      sessionId: goal.sessionId,
      tasks,
    };
  });
}

export function goalDraftError(prompt: string): string | null {
  return prompt.trim().length < MIN_GOAL_CHARS ? GOAL_COPY.tooShort : null;
}

/** The line an approval carries when the request comes from work on a goal. */
export function goalLabelLine(label: DelegatedLabel): string {
  const goal = `Part of the goal "${label.goalTitle}"`;
  return label.taskTitle !== undefined ? `${goal}, task "${label.taskTitle}".` : `${goal}: asked by the lead bot.`;
}

/** Said under a request from a helper whose rights are held to the bots above it. Null when it is held to nobody else. */
export function goalChainLine(label: DelegatedLabel, names: ReadonlyMap<string, string>): string | null {
  if (label.chain.length === 0) return null;
  const above = label.chain.map((id) => names.get(id) ?? id).join(' and ');
  const they = label.chain.length === 1 ? 'that bot has' : 'those bots have';
  return `This helper is held to what ${above} may do as well: an earlier "always allow" or a sending rule only counts here when ${they} it too. An "always allow" given now is for this helper alone, so in a goal it is asked again until ${they} it as well.`;
}

export interface LimitField {
  key: Exclude<keyof DelegationSettings, 'tasksMayDelegate'>;
  label: string;
  hint: string;
}

/** The limits for goals, in the owner's words and in the order they are shown. */
export const LIMIT_FIELDS: readonly LimitField[] = [
  { key: 'parallelLocal', label: 'Tasks at once on a model on this computer or network', hint: 'Most local model servers answer one request at a time. More than 1 only helps if yours really serves several.' },
  { key: 'parallelHosted', label: 'Tasks at once on an online model service', hint: 'The rest wait their turn.' },
  { key: 'taskTokens', label: 'Tokens one task may use', hint: 'A task that reaches this is stopped and reports what it has.' },
  { key: 'taskMinutes', label: 'Minutes one task may take', hint: 'After this it is asked for a report of what it has.' },
  { key: 'taskSteps', label: 'Model calls one task may make', hint: 'Each look at a file or a page and each reply is one call.' },
  { key: 'goalTokens', label: 'Tokens a whole goal may use', hint: 'The lead bot and all tasks together. Your limit per task under Limits applies as well.' },
  { key: 'goalSteps', label: 'Model calls a whole goal may make', hint: 'The lead bot and all tasks together. When this is reached, no more tasks are started and tasks still going are asked to wrap up.' },
  { key: 'goalMinutes', label: 'Minutes a whole goal may take', hint: 'When the time is up, tasks still going are stopped and the lead bot writes its answer from what it has.' },
  { key: 'maxTasks', label: 'Tasks one goal may hand out', hint: 'Counts every task, finished or not.' },
];

export type LimitsDraft = Record<LimitField['key'], string> & { tasksMayDelegate: boolean };

export function toLimitsDraft(settings: DelegationSettings): LimitsDraft {
  const out = { tasksMayDelegate: settings.tasksMayDelegate } as LimitsDraft;
  for (const field of LIMIT_FIELDS) out[field.key] = String(settings[field.key]);
  return out;
}

/** The limits as typed, or null when a value is not a whole number in range. */
export function parseLimitsDraft(draft: LimitsDraft): DelegationSettings | null {
  const raw: Record<string, unknown> = { tasksMayDelegate: draft.tasksMayDelegate };
  for (const field of LIMIT_FIELDS) {
    const text = draft[field.key].trim().replace(/,/g, '');
    if (!/^\d+$/.test(text)) return null;
    raw[field.key] = Number(text);
  }
  const parsed = DelegationSettings.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
