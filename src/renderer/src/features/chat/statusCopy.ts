import { PRESET_COPY, PRESET_ORDER } from '../bots/botCopy';
import type { StatusKind, TurnExitReason, TurnOutcome } from '../../../../shared/events';
import type { ToolResultStatus, ToolUiPayload } from '../../../../shared/tools';
import type { ToolCallView, TurnEndView } from './model';

/**
 * Every line about a run that the page words itself. The host writes the
 * sentence of a retry or a pause (it knows the numbers); the page adds only
 * the short lead-in, the tool names in plain words and how a turn ended.
 * Kept in one table so the wording can be read and tested in one place.
 */

/** A short lead-in for each kind of notice, so it reads as the app speaking and not the bot. */
export const STATUS_LABELS: Record<StatusKind, string> = {
  retry: 'Trying again',
  failover: 'Using a backup',
  continuing: 'Continuing',
  compacting: 'Making room',
  cutoff: 'Cut short',
  notice: 'Note',
  report: 'Summary',
  interrupted: 'Interrupted',
  budget: 'Limit reached',
  guard: 'Stopped a repeat',
};

/** Notices that are progress chatter; the others stay readable after the run. */
export const PASSING_STATUS: ReadonlySet<StatusKind> = new Set(['retry', 'failover', 'continuing', 'compacting']);

interface ToolWords {
  /** While it runs. */
  doing: string;
  /** After it worked. */
  done: string;
  /** After it did not. */
  failed: string;
  /** What it is after, to follow "Wants to". */
  want: string;
}

export const TOOL_WORDS: Record<string, ToolWords> = {
  read_file: { doing: 'Reading a file', done: 'Read a file', failed: 'Could not read a file', want: 'read a file' },
  list_files: { doing: 'Looking in a folder', done: 'Looked in a folder', failed: 'Could not look in a folder', want: 'look in a folder' },
  search_files: { doing: 'Searching the files', done: 'Searched the files', failed: 'Could not search the files', want: 'search the files' },
  write_file: { doing: 'Writing a file', done: 'Changed a file', failed: 'Could not change a file', want: 'write a file' },
  edit_file: { doing: 'Changing a file', done: 'Changed a file', failed: 'Could not change a file', want: 'change a file' },
  delete_file: { doing: 'Deleting a file', done: 'Deleted a file', failed: 'Could not delete a file', want: 'delete a file' },
  run_command: { doing: 'Running a command', done: 'Ran a command', failed: 'The command did not work', want: 'run a command' },
  web_fetch: { doing: 'Opening a web page', done: 'Opened a web page', failed: 'Could not open a web page', want: 'open a web page' },
  manage_todos: { doing: 'Updating its to-do list', done: 'Updated its to-do list', failed: 'Could not update its to-do list', want: 'update its to-do list' },
  notes: { doing: 'Writing itself a note', done: 'Wrote itself a note', failed: 'Could not write a note', want: 'write itself a note' },
  memory_search: { doing: 'Looking in its memory', done: 'Looked in its memory', failed: 'Could not look in its memory', want: 'look in its memory' },
  remember: { doing: 'Suggesting something to remember', done: 'Suggested something to remember', failed: 'Could not suggest a memory', want: 'suggest something to remember' },
  daily_note: { doing: 'Adding to today’s notes', done: 'Added to today’s notes', failed: 'Could not add to today’s notes', want: 'add to today’s notes' },
  delegate: { doing: 'Asking another bot', done: 'Asked another bot', failed: 'The other bot could not help', want: 'ask another bot' },
  schedule_task: { doing: 'Setting up a scheduled task', done: 'Set up a scheduled task', failed: 'Could not set up a scheduled task', want: 'set up a scheduled task' },
  remind_me: { doing: 'Setting a reminder', done: 'Set a reminder', failed: 'Could not set a reminder', want: 'set a reminder' },
  mail_search: { doing: 'Searching your mail', done: 'Searched your mail', failed: 'Could not search your mail', want: 'search your mail' },
  mail_read: { doing: 'Reading a message', done: 'Read a message', failed: 'Could not read a message', want: 'read a message' },
  mail_attachment: { doing: 'Reading an attachment', done: 'Read an attachment', failed: 'Could not read an attachment', want: 'read an attachment' },
  mail_organise: { doing: 'Tidying your mail', done: 'Tidied your mail', failed: 'Could not tidy your mail', want: 'tidy your mail' },
  mail_draft: { doing: 'Writing a draft', done: 'Wrote a draft', failed: 'Could not write a draft', want: 'write a draft' },
  mail_attach: { doing: 'Attaching a file to a draft', done: 'Attached a file to a draft', failed: 'Could not attach a file', want: 'attach a file to a draft' },
  mail_send: { doing: 'Sending a message', done: 'Sent a message', failed: 'The message was not sent', want: 'send a message' },
  calendar_events: { doing: 'Looking at your calendar', done: 'Looked at your calendar', failed: 'Could not look at your calendar', want: 'look at your calendar' },
  calendar_create: { doing: 'Adding a calendar entry', done: 'Added a calendar entry', failed: 'Could not add a calendar entry', want: 'add a calendar entry' },
  write_spreadsheet: { doing: 'Writing an Excel file', done: 'Wrote an Excel file', failed: 'Could not write an Excel file', want: 'write an Excel file' },
  read_document: { doing: 'Reading a document', done: 'Read a document', failed: 'Could not read a document', want: 'read a document' },
  watch_page: { doing: 'Checking a web page', done: 'Checked a web page', failed: 'Could not check a web page', want: 'check a web page' },
  web_search: { doing: 'Searching the web', done: 'Searched the web', failed: 'Could not search the web', want: 'search the web' },
  browser_open: { doing: 'Opening a website', done: 'Opened a website', failed: 'Could not open a website', want: 'open a website' },
  browser_read: { doing: 'Reading a web page', done: 'Read a web page', failed: 'Could not read the web page', want: 'read a web page' },
  browser_click: { doing: 'Following a link', done: 'Followed a link', failed: 'Could not follow the link', want: 'follow a link' },
  browser_type: { doing: 'Filling in a form', done: 'Filled in a form', failed: 'Could not fill in the form', want: 'fill in a form on a website' },
  browser_close: { doing: 'Closing its browser', done: 'Closed its browser', failed: 'Could not close its browser', want: 'close its browser' },
  use_skill: { doing: 'Reading a skill', done: 'Read a skill', failed: 'Could not read a skill', want: 'read a skill' },
  propose_skill: { doing: 'Suggesting a skill', done: 'Suggested a skill', failed: 'Could not suggest a skill', want: 'suggest a skill' },
  delegate_tasks: { doing: 'Handing out tasks and waiting for the helpers', done: 'Got the helpers’ reports back', failed: 'The tasks could not be handed out', want: 'hand out the tasks of a goal' },
  hand_off: { doing: 'Handing work to another bot', done: 'Handed work to another bot', failed: 'Could not hand the work over', want: 'hand work to another bot' },
  check_tasks: { doing: 'Checking on handed-over work', done: 'Checked on handed-over work', failed: 'Could not check on the work', want: 'check on handed-over work' },
  calendar_update: { doing: 'Changing a calendar entry', done: 'Changed a calendar entry', failed: 'Could not change the calendar entry', want: 'change a calendar entry' },
  calendar_cancel: { doing: 'Cancelling a calendar entry', done: 'Cancelled a calendar entry', failed: 'Could not cancel the calendar entry', want: 'cancel a calendar entry' },
  contacts_search: { doing: 'Looking in your contacts', done: 'Looked in your contacts', failed: 'Could not look in your contacts', want: 'look people up in your contacts' },
  run_engine: { doing: 'Working with one of your coding programs', done: 'Used one of your coding programs', failed: 'The coding program did not finish', want: 'use one of your coding programs' },
  desktop_look: { doing: 'Looking at an app on your screen', done: 'Looked at an app on your screen', failed: 'Could not look at the app', want: 'look at an app on your screen' },
  desktop_act: { doing: 'Doing something in an app on your screen', done: 'Did something in an app on your screen', failed: 'Could not do that in the app', want: 'click or type in an app on your screen' },
  research: { doing: 'Researching a topic', done: 'Researched a topic', failed: 'The research did not finish', want: 'research a topic' },
  research_checkpoint: { doing: 'Saving its research so far', done: 'Saved its research so far', failed: 'Could not save its research', want: 'save its research so far' },
};

export const UNKNOWN_TOOL_WORDS: ToolWords = { doing: 'Doing something', done: 'Did something', failed: 'Something did not work', want: 'do something' };

/** How a result that is not a plain success or failure is put: nothing broke, the action just did not happen. */
export const RESULT_WORDS: Partial<Record<ToolResultStatus, string>> = {
  denied: 'You said no',
  skipped: 'Skipped',
  policy_refused: 'Not allowed by this bot’s settings',
  rate_limited: 'Slowed down: too many in a short time',
  blocked: 'Stopped: it kept repeating the same thing',
  cancelled: 'Stopped',
  unknown_tool: 'It asked for something it cannot do',
  invalid_args: 'It asked in a way that could not be understood',
  timeout: 'Took too long',
  truncated: 'Done, shortened to fit',
};

export const TOOL_COPY = {
  writing: 'Getting ready…',
  waitingApproval: 'Waiting for your OK',
  openApproval: 'Open Approvals',
  notRun: 'Not run',
  showDetails: 'Show details',
  asked: 'What it asked for',
  output: 'What came back',
  badArgs: 'The request was not complete.',
  fromTheApp: 'From waivebot',
};

function pathOf(ui: ToolUiPayload | undefined): string | null {
  if (ui === undefined) return null;
  switch (ui.kind) {
    case 'file':
      return ui.path;
    case 'web':
      return ui.url;
    case 'command':
      return null;
    default:
      return null;
  }
}

/** What the card's result payload adds in a few plain words (which file, which page), or null. */
export function toolSubject(call: ToolCallView): string | null {
  return pathOf(call.result?.ui);
}

export type ToolCardState = 'writing' | 'waiting' | 'running' | 'done' | 'failed' | 'neutral' | 'not-run';

/**
 * `turnOver` is true once the turn the call belongs to has ended. `asked` is true while the main process holds a
 * request for this call that a person has to answer: the call is then waiting, whatever else is known about it
 * (a conversation read back from the host shows its turns as over and carries no word about waiting).
 */
export function toolCardState(call: ToolCallView, turnOver: boolean, asked = false): ToolCardState {
  if (call.result !== undefined) {
    if (call.result.ok) return 'done';
    return RESULT_WORDS[call.result.status] !== undefined && call.result.status !== 'invalid_args' && call.result.status !== 'timeout'
      ? 'neutral'
      : 'failed';
  }
  if (asked) return 'waiting';
  // Not allowed to run; the result itself comes with the rest of its step.
  if (turnOver || call.phase === 'not-run') return 'not-run';
  if (call.phase === 'waiting-approval') return 'waiting';
  if (call.phase === 'running') return 'running';
  return call.done ? 'running' : 'writing';
}

/** The card's one line: what was done, in plain words. */
export function toolLine(call: ToolCallView, state: ToolCardState): string {
  const words = TOOL_WORDS[call.name] ?? UNKNOWN_TOOL_WORDS;
  switch (state) {
    case 'done':
      return words.done;
    case 'failed':
      return words.failed;
    case 'waiting':
      return `Wants to ${words.want}`;
    case 'neutral':
    case 'not-run':
      // Nothing happened: say what was wanted, not that it was done.
      return `Wanted to ${words.want}`;
    default:
      return `${words.doing}…`;
  }
}

/** Why a turn stopped before the work was finished, for each way that can happen. */
export const EXIT_WHY: Record<TurnExitReason, string> = {
  completed: '',
  completed_finalized: '',
  stalled: 'it stopped with work still open. Reply to it, or continue',
  max_iterations_final_text: 'it used all the steps it is allowed for one go',
  max_iterations_forced_summary: 'it used all the steps it is allowed for one go',
  loop_halt: 'it kept repeating the same action without getting anywhere',
  empty_reply_forced_summary: 'the model stopped answering',
  truncated: 'the reply was cut off before it was complete',
  thinking_runaway: 'the model kept thinking without getting to an answer',
  llm_error: 'the model could not be reached',
  round_end: 'it used all the steps it is allowed for one go',
  forced_summary_failed: 'the model stopped answering',
  cancelled_pre_iteration: '',
  cancelled_pre_tools: '',
  cancelled_stream: '',
  budget_stop: 'it reached a limit you set',
  awaiting_plan_approval: 'it is waiting for you to look at its plan',
};

export const END_COPY = {
  pausedTitle: 'Paused',
  stopped: 'Stopped.',
  appClosed: 'This task was interrupted when waivebot was closed. Send a message to carry on.',
  stoppedWithWork: 'Stopped with work left.',
  error: 'This did not work. Nothing more was done.',
  continue: 'Continue',
  continuePlan: 'Continue with the plan',
  openLimits: 'Change limits',
  openApprovals: 'Look at the plan',
  cutOff: 'The reply was cut off before it was complete.',
  filtered: 'The model’s provider held this reply back.',
  hostLost: 'Showing what was saved before the interruption.',
};

/** "3 of 7 left", or '' when nothing is known to be open. */
export function workLeft(open: { done: number; total: number } | undefined): string {
  if (open === undefined || !(open.total > 0)) return '';
  const left = open.total - open.done;
  if (!(left > 0)) return '';
  return `${String(left)} of ${String(open.total)} left`;
}

/**
 * The paused banner's sentence: what is left and why it stopped, for example
 * "3 of 7 left: it used all the steps it is allowed for one go". A limit is
 * named in the host's own words, because only the host knows which one it was.
 */
export function pausedText(end: Pick<TurnEndView, 'exit' | 'open' | 'reason'>): string {
  const left = workLeft(end.open);
  const named = end.exit === 'budget_stop' && end.reason !== undefined && end.reason.trim() !== '' ? lowerFirst(end.reason.trim().replace(/\.$/, '')) : '';
  const why = named !== '' ? named : EXIT_WHY[end.exit];
  if (left !== '' && why !== '') return `${left}: ${why}.`;
  if (left !== '') return `${left}.`;
  return why === '' ? '' : `${why.charAt(0).toUpperCase()}${why.slice(1)}.`;
}

function lowerFirst(text: string): string {
  // "The daily limit…" reads on after a colon; a name or an acronym keeps its capital.
  return /^[A-Z][a-z]/.test(text) ? `${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;
}

/** The one line under a turn that ended any other way than done or paused, or null. */
export function endingLine(outcome: TurnOutcome, end: Pick<TurnEndView, 'open' | 'appClosed'> | undefined): string | null {
  // "Stopped" is what the Stop button does. A task the app's closing cut short says so, and what to do next.
  if (outcome === 'stopped' && end?.appClosed === true) return END_COPY.appClosed;
  if (outcome === 'stopped') return workLeft(end?.open) === '' ? END_COPY.stopped : `${END_COPY.stoppedWithWork} ${workLeft(end?.open)}.`;
  if (outcome === 'error') return END_COPY.error;
  return null;
}

/**
 * The round indicator, for the user only: which step the bot is on, and from
 * the second go on, that it carried on by itself. `extraRounds` is how many
 * times it may do that.
 */
export function roundText(progress: { step: number; round: number } | undefined, extraRounds: number): string | null {
  if (progress === undefined || progress.step < 1) return null;
  const step = `Step ${String(progress.step)}`;
  if (progress.round <= 1) return step;
  const of = Math.max(progress.round, 1 + Math.max(0, extraRounds));
  return `${step} · carrying on by itself, go ${String(progress.round)} of ${String(of)}`;
}

/** While the bot carries on by itself in the open conversation: the box stays open, and what the owner sends goes first. */
export const CARRY_ON_COPY = {
  running: 'The bot is carrying on by itself with work that came back. You can write at any time: your message goes first.',
} as const;

export const STEER_COPY = {
  added: 'Added to the current task',
  waiting: 'Will be added to the current task at its next step',
  missed: 'The task ended before this could be added. Send it again to start from here.',
  placeholder: 'Add something to the current task',
};

export const SERVED_BY = (name: string): string => `Answered by ${name}`;
export const SERVED_BY_HINT = 'The model you chose did not answer, so a backup model did.';

/** The same words, in the same order, as on the Bots page: it is the same setting, changed for one chat. */
export const PERMISSION_LABELS = PRESET_COPY;
export const PERMISSION_ORDER = PRESET_ORDER;

export const THINKING_LABELS = {
  off: { label: 'Quick', hint: 'Answers straight away.' },
  auto: { label: 'Balanced', hint: 'Thinks as much as the model usually does.' },
  on: { label: 'Careful', hint: 'Thinks before it answers. Slower.' },
} as const;

export const READ_ONLY_COPY = {
  scheduled: 'A scheduled task ran this conversation. You can read it here; to carry on, start a new chat.',
  subagent: 'A bot did this work for another bot. You can read it here.',
  gateway: 'This conversation happened outside the app. You can read it here.',
  background: 'A bot did this work in the background. You can read it here; to talk about it, open a side chat from the Team page.',
  generic: 'This conversation can be read here, not continued.',
};

/** Under a conversation whose reviewed bot has changes waiting: where they are, and that the folder is as it was. */
export function reviewWaitingText(pending: number): string {
  return `${String(pending)} changed ${pending === 1 ? 'file is' : 'files are'} waiting under "Changes to review". Nothing in your folder has changed yet.`;
}
