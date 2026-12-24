import type { FleetBotCard, FleetTask } from '../../../../shared/fleet';
import { GROUP_MAX_MEMBERS, GROUP_MIN_MEMBERS } from '../../../../shared/fleet';
import type { RunSummary } from '../../../../shared/runs';

/**
 * Every word the Team page shows, in one place and in plain language: an
 * owner should never have to know what a "run", a "task id" or an "agent"
 * is to read their own board.
 */
export const COPY = {
  title: 'Team',
  intro: 'Everything your bots are doing, in one place.',
  loading: 'Looking at what your bots are doing…',
  loadFailed: 'The Team page could not be loaded. Try again in a moment.',
  noBots: 'You have no bots yet. Add one on the Bots page.',

  state: { working: 'Working', waiting: 'Waiting for you', idle: 'Resting' } satisfies Record<FleetBotCard['state'], string>,
  restingToggle: (count: number, open: boolean): string => `${open ? 'Hide' : 'Show'} ${String(count)} resting ${count === 1 ? 'bot' : 'bots'}`,

  stop: 'Stop',
  stopping: 'Stopping…',
  open: 'Open conversation',
  sideChat: 'Side chat',
  sideChatHint: 'Talk to this bot about the work without interrupting it.',
  sideChatAbout: 'Side chat about',
  sideChatAboutUnknown: 'Side chat about a piece of work that is running',
  sideChatHow: 'Ask about this work here. Nothing you write here changes or stops it; to stop it, use the Team page.',
  message: 'Message',
  nothingRunning: 'Nothing running.',
  approvals: (count: number): string => `${String(count)} ${count === 1 ? 'request is' : 'requests are'} waiting for your OK`,

  inboxTitle: 'Results',
  inboxEmpty: 'No results are waiting.',
  inboxHint: (carryOn: boolean): string =>
    carryOn
      ? 'What bots finished in the background. When a bot handed the job out in a conversation with you, it reads the result there and carries on by itself. The rest waits here for you: a result that belongs to a conversation is handed to its bot with your next message there.'
      : 'What bots finished in the background. A result that belongs to a conversation is handed to its bot with your next message there.',
  continueWith: 'Continue with this',
  dismiss: 'Dismiss',
  reported: (name: string): string => `What ${name} reported`,
  otherBotsWords: 'This is what the other bot wrote, not something waivebot checked.',
  carriesOnSoon: 'The bot reads this in a moment and carries on by itself.',
  continueArmed: 'This result will be handed to the bot with your next message. Type what you want done with it.',

  tasksTitle: 'Background tasks',
  tasksEmpty: 'No background tasks yet.',
  newTask: 'Give a bot a task',
  taskBot: 'Which bot',
  taskTitle: 'Name of the task',
  taskPrompt: 'What should it do?',
  taskPromptHint: 'Write the whole task: the bot starts fresh and cannot ask you questions while it works. Anything that needs your OK will wait on the Approvals page.',
  taskStart: 'Start in the background',
  taskTooShort: 'Describe the task in at least a sentence.',
  cancel: 'Cancel',
  taskNeedsOk: 'Stopped: it needs your OK',
  taskNeedsRerun: 'Stopped: it needed your OK. Run it again',
  taskNeedsOkHint: 'This task stopped because it wanted to do something that needs your yes. Answer on the Approvals page; the task then starts again by itself.',
  taskNeedsRerunHint: 'You have answered what this task asked. It has not been done yet: run the task again and it carries on from the start.',
  taskAnswer: 'Go to its request',
  taskAgain: 'Run again',
  taskAgainStarted: 'The task was started again.',

  groupsTitle: 'Group chats',
  groupsEmpty: 'No group chats yet.',
  newGroup: 'New group chat',
  groupName: 'Name of the group',
  groupMembers: `Pick ${String(GROUP_MIN_MEMBERS)} to ${String(GROUP_MAX_MEMBERS)} bots`,
  groupCreate: 'Create and open',
  groupOpen: 'New conversation',
  groupRemove: 'Remove group',
  groupNeedsTwo: 'A group needs at least two bots. Add another on the Bots page.',
  groupRemoveAsk: (name: string): string => `Remove the group "${name}"? Its conversations stay in your list to read, but cannot be continued.`,
  groupRemoveYes: 'Yes, remove it',
  groupRemoveNo: 'Keep it',
  groupNeedsName: 'Give the group a name.',
  groupTooFew: `Pick at least ${String(GROUP_MIN_MEMBERS)} bots.`,
  groupTooMany: `A group can have at most ${String(GROUP_MAX_MEMBERS)} bots.`,
  groupTooManyGroups: 'You have as many groups as the app keeps. Remove one first.',
  groupHow: (first: string): string => `Write @ and a name to ask one of them. With no name, ${first} answers.`,
  groupBotsTalk: 'Bots can pass a question to each other a couple of times, then they wait for you.',
  saveFailed: 'That could not be saved. Try again.',
} as const;

const RUN_KIND: Record<RunSummary['kind'], string> = {
  chat: 'In a conversation',
  scheduled: 'Scheduled task',
  subagent: 'Helping another bot',
  gateway: 'Answering a message',
  background: 'Background task',
  workflow: 'Step of a workflow',
};

/** What kind of work a running piece is, in the owner's words. */
export function runKindLabel(kind: RunSummary['kind']): string {
  return RUN_KIND[kind];
}

/** The same for one running piece: a turn in a conversation that nobody asked for just now says so. */
export function runLabel(run: Pick<RunSummary, 'kind' | 'carryOn'>): string {
  return run.carryOn !== undefined ? 'Carrying on by itself in a conversation' : runKindLabel(run.kind);
}

/** Where a running piece of work stands: its step, or what it is waiting for. */
export function runStepLabel(run: Pick<RunSummary, 'state' | 'step'>): string {
  if (run.state === 'stopping') return COPY.stopping;
  if (run.state === 'waiting-approval') return 'Waiting for your OK';
  return run.step > 0 ? `Step ${String(run.step)}` : 'Starting';
}

const TASK_STATE: Record<FleetTask['state'], string> = {
  queued: 'Waiting for its turn',
  running: 'Working',
  'waiting-approval': 'Waiting for you',
  done: 'Finished',
  failed: 'Did not finish',
  stopped: 'Stopped',
};

export function taskStateLabel(state: FleetTask['state']): string {
  return TASK_STATE[state];
}
