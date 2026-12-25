import type { ToolOutput } from '../contracts';

export interface Refusal {
  /** What the model is told. Fixed text: nothing from the request is echoed into it. */
  text: string;
  /** True when trying again cannot help; the loop then stops the model from repeating the call. */
  permanent: boolean;
  /** What to do instead. Never empty: a refusal with no way forward is what a model retries for ever. */
  alternative: string;
  /**
   * The user's settings or the user decided this. The model is then also told
   * not to get the same result another way. 'list' adds that the action
   * belongs under "Needs your approval" in the final reply; a plain "no"
   * from the user ('final') is not something to ask about again.
   */
  policy?: 'list' | 'final';
}

/**
 * Every refusal a tool or the executor can give, in one place. The texts are
 * the app's own fixed strings; a model never writes one and nothing from a
 * request is echoed into one.
 *
 * A refusal is read by something that will act on it, so each one says three
 * things: what was not done, whether trying again can help, and what to do
 * instead. Refusals that only stated a fact ("no terminal is available")
 * were retried dozens of times in the earlier projects, because nothing in
 * them said the answer would be the same next time.
 *
 * Where one outcome has several causes (a call can be refused by policy
 * because the settings say so, because there is no policy at all, because the
 * approval did not match, ...) each cause has its own entry, so the model is
 * told the real one. The keys are the contract; entries may be added.
 */
export const REFUSALS = {
  outsideWorkspace: {
    text: 'That path is outside the folders this bot may use.',
    permanent: true,
    alternative: 'Use a path inside the workspace folder instead. If the task really needs that location, say so in your reply so the user can add the folder in the bot settings.',
  },
  protectedPath: {
    text: 'That location is protected and cannot be read or changed by a bot.',
    permanent: true,
    alternative: 'Work with files in the workspace folder instead.',
    policy: 'list',
  },
  notFound: {
    text: 'No file or folder exists at that path.',
    permanent: false,
    alternative: 'List the folder with list_files to see the exact names, then use one of them.',
  },
  isDirectory: {
    text: 'That path is a folder, not a file.',
    permanent: true,
    alternative: 'Use list_files on it instead, then read a file inside it.',
  },
  tooLarge: {
    text: 'The file is too large to read in one go.',
    permanent: true,
    alternative: 'Read a range of lines instead, or use search_files to find the part you need.',
  },
  binaryFile: {
    text: 'The file is not text, so its content cannot be shown.',
    permanent: true,
    alternative: 'Work from its name and size instead, or tell the user what you would need from it.',
  },
  mustReadFirst: {
    text: 'A file has to be read before it is changed, and this one has not been read in this task.',
    permanent: false,
    alternative: 'Call read_file on it, then send the change again.',
  },
  staleRead: {
    text: 'The file changed on disk after it was last read, so the change was not made.',
    permanent: false,
    alternative: 'Read it again with read_file, then make the change against what it holds now.',
  },
  writeCutOff: {
    text: 'The reply was cut off, so nothing that changes files or runs commands was done.',
    permanent: false,
    alternative: 'Send the call again, in smaller pieces if it was long.',
  },
  truncatedCall: {
    text: 'This call arrived incomplete and was not run.',
    permanent: false,
    alternative: 'Send it again, in smaller pieces if it was long.',
  },
  invalidArgs: {
    text: 'The arguments did not fit what this tool takes, so it was not run.',
    permanent: false,
    alternative: 'Correct the fields named below and send the call again. Sending the same arguments will fail the same way.',
  },
  inputTooLarge: {
    text: 'The arguments were larger than this tool accepts, so it was not run.',
    permanent: true,
    alternative: 'Send less in one call instead: split the content over several calls.',
  },
  unknownTool: {
    text: 'There is no tool with that name in this conversation.',
    permanent: true,
    alternative: 'Use one of the tools that were offered instead, or say in your reply what you could not do.',
  },
  approvalDenied: {
    text: 'The user said no to this, so it was not done.',
    permanent: true,
    alternative: 'Continue with the rest of the task without it, or ask the user what they would prefer instead.',
    policy: 'final',
  },
  approvalQueued: {
    text: 'This needs the user to say yes and nobody is here to answer, so it was put in the approvals list for the owner and was not run.',
    permanent: true,
    alternative: 'Finish what can be done without it instead.',
    policy: 'list',
  },
  approvalNoAnswer: {
    text: 'This needed the user to say yes and nobody answered, so it was skipped.',
    permanent: false,
    alternative: 'Continue with what does not need it instead; the user can ask for it again later.',
    policy: 'list',
  },
  approvalUnavailable: {
    text: 'The app could not ask the user about this just now, so it was not done.',
    permanent: false,
    alternative: 'Continue with what does not need it instead.',
    policy: 'list',
  },
  approvalMismatch: {
    text: 'What was about to run was no longer exactly what was approved, so it was not run.',
    permanent: false,
    alternative: 'Send the call again so the user can be asked about the action as it now stands.',
  },
  folderBusy: {
    text: 'Something else this bot is doing, or another bot in this folder, is not finished, and this command goes without asking only when it has the folder to itself, so it was not run.',
    permanent: false,
    alternative: 'Send the call again when that has finished; if it is still going on then, the user is asked.',
  },
  folderHeld: {
    text: 'A Git command has had this folder to itself for several minutes, and nothing else may change something there until it has ended, so this was not done.',
    permanent: false,
    alternative: 'Tell the user, and send the call again later.',
  },
  policyRefused: {
    text: 'The settings for this bot do not allow that.',
    permanent: true,
    alternative: 'Continue with what the settings do allow instead.',
    policy: 'list',
  },
  gitNeedsRule: {
    text: 'This Git command was not run: nobody is here to allow it, and it is not one the user has stopped being asked about in this folder, or something about the folder or this conversation makes it ask this time.',
    permanent: true,
    alternative: 'Go on without Git instead, and say in your reply which Git command the user would need to allow in a chat.',
    policy: 'list',
  },
  homeNeedsOwner: {
    text: 'Locks, doors, blinds, alarms and scripts of the home are only worked from an ordinary chat in the app or from the user\'s own direct messages, where they say yes at that moment. This conversation is neither, or nobody is there.',
    permanent: true,
    alternative: 'Say in your reply what you would have done instead, so that the user can do it or ask for it in a chat.',
    policy: 'list',
  },
  connectionChanged: {
    text: 'The connection this was for has been removed, or points to another address now, so the request was closed and nothing was sent.',
    permanent: true,
    alternative: 'Continue with what does not need it instead, and say in your reply what was not done.',
    policy: 'list',
  },
  connectionNarrowed: {
    text: 'The user has taken this out of the connection while the request was waiting, so the request was closed and nothing was sent.',
    permanent: true,
    alternative: 'Continue with what the connection still offers instead, and say in your reply what was not done.',
    policy: 'list',
  },
  calendarRemoved: {
    text: 'The calendar this was for is no longer one the owner lets bots use, so the request was closed and nothing was written.',
    permanent: true,
    alternative: 'Continue with what does not need it instead, and say in your reply what was not done.',
    policy: 'list',
  },
  noPolicy: {
    text: 'This run has no permission settings, so nothing that needs them can be done in it.',
    permanent: true,
    alternative: 'Answer from what you already have instead, and say what could not be done.',
    policy: 'final',
  },
  noApprovalRule: {
    text: 'This tool changes things but has no approval rule in this build, so it is not run.',
    permanent: true,
    alternative: 'Use another tool for the job instead, or say in your reply what could not be done.',
    policy: 'final',
  },
  secretInRequest: {
    text: 'The request contained a saved secret, and secrets are never sent as part of a request.',
    permanent: true,
    alternative: 'Send the request without it instead; saved credentials are added by the app, never by you.',
    policy: 'final',
  },
  rateLimited: {
    text: 'This tool has been called too often for now. It is a pause, not a failure of the task.',
    permanent: false,
    alternative: 'Carry on with the other steps and try again later in this task.',
  },
  blockedRepeat: {
    text: 'This exact call was already made and nothing has changed since, so it was not run again.',
    permanent: true,
    alternative: 'Use the earlier result instead, or try a different approach.',
  },
  toolPaused: {
    text: 'This tool failed several times in a row and is paused for the next few steps.',
    permanent: false,
    alternative: 'Look at its last errors and carry on with other steps meanwhile; the same call would fail the same way.',
  },
  cancelled: {
    text: 'The user stopped this run before the action finished.',
    permanent: true,
    alternative: 'Do not start it again; say briefly where things stand instead.',
  },
  timeout: {
    text: 'It took too long and was stopped. What it had done up to then may be incomplete.',
    permanent: false,
    alternative: 'Check the current state, then try something smaller instead.',
  },
  internalError: {
    text: 'The tool hit an internal error and did not finish. This is a fault in the app, not in your call.',
    permanent: false,
    alternative: 'Check the current state before trying once more, or use another way instead.',
  },
  runnerUnavailable: {
    text: 'Commands cannot be run safely on this computer.',
    permanent: true,
    alternative: 'Use the file tools instead.',
  },
  networkOff: {
    text: 'This bot has no network access.',
    permanent: true,
    alternative: 'Work from the files in the workspace and what you already know instead.',
    policy: 'list',
  },
  hostNotAllowed: {
    text: 'That address is not on the list this bot may reach.',
    permanent: true,
    alternative: 'Use an address that is allowed instead.',
    policy: 'list',
  },
  privateAddress: {
    text: 'That address is on a private network and cannot be fetched.',
    permanent: true,
    alternative: 'Use a public address instead, or say in your reply what you could not reach.',
    policy: 'final',
  },
  unsupportedScheme: {
    text: 'Only http and https addresses can be fetched.',
    permanent: true,
    alternative: 'Use an http or https address instead; for a file in the workspace use read_file.',
  },
  redirectBlocked: {
    text: 'The page redirected somewhere that cannot be fetched.',
    permanent: true,
    alternative: 'Look for the same information at another address instead.',
  },
  responseTooLarge: {
    text: 'The page was too large and only the first part was kept.',
    permanent: true,
    alternative: 'Work from the part that was kept instead, or fetch a more specific page.',
  },
  depthExceeded: {
    text: 'A helper cannot hand work on to another helper.',
    permanent: true,
    alternative: 'Do the work directly instead.',
  },
  workersExceeded: {
    text: 'Too much is running at once to start another helper.',
    permanent: false,
    alternative: 'Do the work directly instead, or try again later in this task.',
  },
  cannotDelegateTo: {
    text: 'This bot may not hand work to that bot.',
    permanent: true,
    alternative: 'Do the work directly instead, or hand it to a bot it is allowed to use.',
    policy: 'list',
  },
  budgetExceeded: {
    text: 'The limit set for this task has been reached.',
    permanent: true,
    alternative: 'Stop starting new work and say what was finished and what is left instead.',
    policy: 'final',
  },
  schedulerUnavailable: {
    text: 'Scheduling is not available right now.',
    permanent: true,
    alternative: 'Tell the user what you would have scheduled instead, so they can set it up.',
  },
  memoryOff: {
    text: 'This bot has no memory.',
    permanent: true,
    alternative: 'Keep what you need in your reply or in a file in the workspace instead.',
  },
  secretUnavailable: {
    text: 'No saved secret with that name can be used for that address.',
    permanent: true,
    alternative: 'Continue without it instead, and say in your reply which secret the user would need to save.',
    policy: 'list',
  },
} as const satisfies Record<string, Refusal>;

export type RefusalKey = keyof typeof REFUSALS;

/** What the page says under a call that `homeNeedsOwner` refused. */
export const HOME_NEEDS_OWNER_SUMMARY = 'Not done: locks, doors and alarms need you to say yes in a chat, there and then';

/** Said after every refusal that trying again cannot change. */
export const PERMANENT_NOTE = 'This will not change if you try again.';
/** Said after every refusal that a different or later call can get past. */
export const RETRY_NOTE = 'This is not final: a corrected or later call can work.';
/** Said after refusals that come from the user's settings or the user's answer. */
export const NO_OTHER_WAY_NOTE = 'Do not try to get the same result another way (with a command, another tool or a different path).';
export const LIST_IT_NOTE = 'Carry on with the rest of the task and list this under "Needs your approval" in your final reply.';

/** The opening words of every refusal, so a model can never read one as a result. */
export const REFUSAL_PREFIX = 'NOT DONE: ';

/**
 * The text a model receives for a refusal: what was refused, whether that can
 * change, and what to do instead. It opens with the same words every time.
 */
export function refusalText(key: RefusalKey): string {
  const refusal: Refusal = REFUSALS[key];
  const parts = [`${REFUSAL_PREFIX}${refusal.text}`, refusal.permanent ? PERMANENT_NOTE : RETRY_NOTE];
  if (refusal.policy !== undefined) parts.push(NO_OTHER_WAY_NOTE);
  parts.push(refusal.alternative);
  if (refusal.policy === 'list') parts.push(LIST_IT_NOTE);
  return parts.join(' ');
}

/**
 * Thrown by a tool's `approval` step when the call is refused before there
 * is anything to ask about (a path that cannot be used, a command that could
 * not be checked). The executor returns `output` as the call's result and
 * never calls `run`.
 *
 * It exists because "nothing to ask" and "refused" must not look alike. When
 * both were a bare null, the executor went on to `run`, the tool looked at
 * the world a second time, and a refusal at the asking step could turn into
 * an action nobody was asked about if a folder changed in between.
 */
export class RefusedBeforeAsking extends Error {
  constructor(readonly output: ToolOutput) {
    super('refused before asking');
    this.name = 'RefusedBeforeAsking';
  }
}

/** The summary of an action that was waiting for an answer when the app was closed. The page shows it as it is. */
export const WAITING_WHEN_CLOSED = 'Not done: waivebot was closed while this was waiting for your OK';
