import type { ApprovalItem } from './approvals';
import { nameInQuotes } from './googleSheets';
import { LEARN_HELD_WORDS } from './learnedTrust';
import type { ShellFinding } from './tools';

/**
 * What a request's card says and offers, as far as it follows from the request alone: the warnings and which
 * answers exist. Pure, and in `shared` because two places must agree on it word for word: the app's own window,
 * which draws the card, and the main process, which writes the same request into a direct message for the
 * owner (main/approvals/discordApprovals.ts). Neither decides anything here: the main process judges every
 * answer again when it arrives.
 */

/**
 * Plain labels for what the app noticed about a command. Fixed sentences
 * chosen by the app: they never contain text from the command or the bot.
 */
export const FINDING_LABELS: Record<ShellFinding, string> = {
  destructive: 'This deletes things',
  publishes: 'This sends something off this PC',
  'fetches-and-executes': 'This downloads and runs something',
  'protected-path': 'This touches a protected place, such as saved passwords or keys',
  'environment-injection': 'This changes the settings the command runs with',
  'opaque-shell': 'Part of this command could not be checked',
  'outside-workspace': "This reaches outside the bot's own folder",
  network: 'This uses the internet',
};

/** Said on the card of a command that leaves the container on the owner's yes (a Git command on Windows). */
export const OUTSIDE_CONTAINER_LABEL = 'This runs outside the protective container, so it can read and change whatever your account can';

export const EVERY_LEVEL_NOTE = 'No level lets a command like this run without asking you, \u201cFull auto\u201d included.';
/** For a script or a delete by command that "Full auto" runs (`facts.folderWork`), and for the two reasons why it does not here. */
export const FOLDER_WORK_NOTES: Readonly<Record<'held' | 'internet' | 'folders', string>> = {
  held: 'Only the level \u201cFull auto\u201d runs a command like this without asking you, and only while the protective container is in force and nobody on a messaging platform is being answered. What it deletes or overwrites does not go to Recently deleted.',
  internet:
    'No level lets this run without asking you while this bot may open any website: the app cannot see what a script downloads or sends. With the bot\u2019s internet switched off, or limited to sites you list, its commands have none, and \u201cFull auto\u201d runs a script like this without asking.',
  folders: 'No level lets this run without asking you while this bot may also change files in another folder than its own.',
};

/**
 * What the card of a command with a warning sign says about the levels (main/approvals/rules.ts, `mustAlwaysAsk`
 * and `isFolderWork`, which decide; this only chooses words), or null. Said because an owner who has just picked a
 * looser level otherwise only sees that it still asks. Not said of a Git command that leaves the container: that
 * asks at every level too, but the owner can teach the app to stop asking for one.
 */
export function levelNote(item: Pick<ApprovalItem, 'findings' | 'facts'>): string | null {
  if ((item.findings ?? []).length === 0 || item.facts?.outsideContainer === true) return null;
  const work = item.facts?.folderWork;
  return work !== undefined ? FOLDER_WORK_NOTES[work] : EVERY_LEVEL_NOTE;
}

/** Whether a request is asked about every single time, with no "for this task" and no "always": the main process honours neither for it. */
export function askedEveryTime(item: Pick<ApprovalItem, 'kind' | 'facts'> & { action?: ApprovalItem['action'] }): boolean {
  return item.kind === 'engine-run' || item.kind === 'desktop' || item.action === 'home-secure' || item.action === 'sheet-write' || item.facts?.outsideContainer === true;
}

const MANY_FILES = 200;
const MANY_BYTES = 500 * 1024 * 1024;

/**
 * Said on the card of a request that this bot's level would have run without asking, and that is put to the
 * owner only because the rule on risky combinations holds the bot back. The main process sets the fact; the
 * words are the app's own.
 */
export const SAFETY_GATE_LABEL =
  'It asks because this bot reads things written by strangers, can see your private information and has a way to send things out. While it can do all three, nothing that reaches outside this PC runs without your OK, whatever level the bot is set to';

/** Why the app is asking, as a list of fixed labels: one per finding, what makes a delete special, and the rule on risky combinations. */
export function warningLabels(item: Pick<ApprovalItem, 'findings' | 'facts'> & { learn?: ApprovalItem['learn']; repositoryConcern?: string }): string[] {
  const labels = cautionLabels(item);
  if (item.facts?.safetyGate === true) labels.push(SAFETY_GATE_LABEL);
  // What the app's own look at the repository found, for a Git command that runs outside the container.
  if (item.repositoryConcern !== undefined) labels.push(repositoryConcernLabel(item.repositoryConcern));
  // A learned rule covers this and it asks all the same: the card says which limit it is.
  const held = item.learn?.held;
  if (held !== undefined) labels.push(LEARN_HELD_WORDS[held]);
  return labels;
}

/** What each thing the app can find in a repository means, in its own fixed words. */
const REPOSITORY_CONCERNS: readonly (readonly [RegExp, string])[] = [
  [/^state-(rebase|sequencer|merge|cherry|revert|bisect)/, 'Git is in the middle of a step in this folder (a rebase, a merge or the like), and the rest of that step is written in a file a bot could have changed'],
  [/^state-(commondir|objects|info)|^link-in-git-folder$/, 'this repository is set up to read its settings or its contents from another folder'],
  [/^link-in-working-folder$/, 'this folder holds a link to another place, which Git would follow: files from there could be read into the repository or shown'],
  [/^state-(config-worktree|remotes|branches)/, 'this repository holds a file that can name another address than the one its settings name'],
  [/^state-(modules|worktrees)|^submodules$|^repository-inside$/, 'there is another repository inside this one, which Git would run under its own settings'],
  [/^hooks-present$/, 'this repository holds a program that Git would normally start by itself (a hook); the app switches hooks off, but it is there'],
  [/^lfs-settings$|^attributes-filter$/, 'files in this repository are handed to another program on their way in or out (a filter, such as Git LFS)'],
  [/^attributes-/, 'this repository marks files to be handled in a way the app does not know to be harmless'],
  [/^head-not-as-git-writes-it$/, 'Git may not take this folder for a repository, because its file HEAD is not as Git writes it, and would then use the next repository above it, with that one’s settings'],
  [/^folder-laid-out-as-a-repository$|^git-folder-is-not-a-folder$/, 'the folder this command starts in is not an ordinary repository: Git would take its settings from another place than it seems'],
  [/^home-ssh-settings$/, 'the private home folder commands are given holds settings for connections (ssh), which a bot could have written'],
  [/^home-gnupg-settings$/, 'the private home folder commands are given holds settings for GnuPG, the program Git checks signatures with. A bot could have written them, and they can start another program'],
  [/^home-sign-in$/, 'the private home folder commands are given holds a saved sign-in for a server, which a bot could have written'],
  [/^home-/, 'the private home folder commands are given holds Git settings a bot could have written'],
  [/^working-folder-too-large$/, 'this folder is too large for the app to look through for repositories inside it'],
  [/^push-sends-tags$/, 'this repository is set up to send its tags along with every push'],
  [/^push-name-not-one-branch$/, 'this repository holds something else with the name of the branch this push names (a tag, for example, or the same name in other letters), so the push can land on another branch'],
  [/^push-lands-on-another-branch$/, 'this repository is set up so that this push can land on another branch than the one it names'],
  [/^git-folder-too-large$/, 'this repository holds more files of its own than the app looks through for links to other places'],
];

/** The longest name of a setting that a warning shows. Git's own are far shorter. */
const SETTING_NAME_SHOWN_MAX = 40;

/** The parts Git's settings are divided into (the word before the first dot). A name from any other part is not shown. */
const GIT_SETTING_SECTIONS: ReadonlySet<string> = new Set([
  'add', 'advice', 'alias', 'am', 'apply', 'blame', 'branch', 'browser', 'bundle', 'checkout', 'clean', 'clone', 'color', 'column', 'commit', 'commitgraph', 'core',
  'credential', 'diff', 'difftool', 'extensions', 'fastimport', 'feature', 'fetch', 'filter', 'format', 'fsck', 'gc', 'gpg', 'grep', 'gui', 'guitool', 'help', 'http',
  'i18n', 'include', 'includeif', 'index', 'init', 'instaweb', 'interactive', 'lfs', 'log', 'mailinfo', 'mailmap', 'maintenance', 'man', 'merge', 'mergetool', 'notes',
  'pack', 'pager', 'pretty', 'protocol', 'pull', 'push', 'rebase', 'receive', 'remote', 'remotes', 'repack', 'rerere', 'revert', 'safe', 'sendemail', 'sequence',
  'showbranch', 'sparse', 'splitindex', 'ssh', 'stash', 'status', 'submodule', 'tag', 'tar', 'trace2', 'transfer', 'uploadarchive', 'uploadpack', 'url', 'user',
  'versionsort', 'web', 'worktree',
]);

/** How every warning about a repository begins: the app's own words, the same on the card and in a direct message. */
export const REPOSITORY_CONCERN_LEAD = 'Look before you allow this';

/**
 * Said on the card of a Git command that runs outside the container when the app's own look at the repository
 * found something through which Git could start a program, read another folder or go to another address. The
 * words are the app's own. The name of a setting is shown where that is what was found: it is made of letters,
 * digits, dots and dashes only (the app's reader takes no other name).
 */
export function repositoryConcernLabel(code: string): string {
  const setting = /^(?:home-)?config-([a-z0-9.-]{1,80})( \(its value\))?$/.exec(code);
  if (setting !== null && setting[1] !== 'unreadable') {
    const where = code.startsWith('home-') ? 'the private home folder commands are given' : 'this repository';
    // The name is whatever stands in the file, and a bot that can write the file chooses it. It is shown only
    // when it is short and belongs to a part of Git's settings that exists; anything else is "a setting" with no
    // name, so a made-up name cannot put words of its own into the app's warning.
    const name = setting[1] as string;
    const shown = name.length <= SETTING_NAME_SHOWN_MAX && GIT_SETTING_SECTIONS.has(name.split('.')[0] ?? '') ? name : null;
    const unusual = setting[2] !== undefined;
    const aside = shown !== null ? ` (${shown}${unusual ? ', with an unusual value' : ''})` : unusual ? ' (with an unusual value)' : '';
    // Kept short: on a card in a conversation every warning has to fit above the answers.
    return `${REPOSITORY_CONCERN_LEAD}: ${where} has a Git setting the app does not know to be harmless${aside}. A setting can make Git start a program or go to another address`;
  }
  const known = REPOSITORY_CONCERNS.find(([pattern]) => pattern.test(code));
  return `${REPOSITORY_CONCERN_LEAD}: ${known !== undefined ? known[1] : 'the app could not read this repository\u2019s settings, so it cannot say what Git would do in it'}`;
}

/** The labels that are about this one action: what the command classifier noticed, and what makes a delete special. */
export function cautionLabels(item: Pick<ApprovalItem, 'findings' | 'facts'>): string[] {
  const labels: string[] = [];
  for (const finding of item.findings ?? []) {
    const label = FINDING_LABELS[finding];
    if (!labels.includes(label)) labels.push(label);
  }
  const facts = item.facts;
  if (facts?.outsideContainer === true) labels.push(OUTSIDE_CONTAINER_LABEL);
  if (facts?.isWorkspaceRoot === true) labels.push("This deletes the bot's whole folder");
  if (facts?.isTrash === true) labels.push('This deletes from Recently deleted and cannot be undone');
  if (facts?.trashFailed === true) labels.push('It could not be moved to Recently deleted, so allowing this deletes it for good');
  if ((facts?.fileCount ?? 0) > MANY_FILES) labels.push(`This deletes more than ${MANY_FILES} files`);
  if ((facts?.totalBytes ?? 0) > MANY_BYTES) labels.push('This deletes more than 500 MB');
  return labels;
}

/**
 * Whether "Always allow" is shown. The main process decides again when the
 * answer arrives; this only keeps the page from offering a button that would
 * be treated as "Allow once".
 */
export function offersAlways(item: Pick<ApprovalItem, 'alwaysAllowOffered' | 'findings' | 'facts' | 'state'>): boolean {
  // Also on a request a scheduled task left behind: "next time" is for exactly the content shown, and a task
  // that writes something new on every run would otherwise wait for the owner for ever.
  // The rule on risky combinations is a reason for asking, not a warning about this action: where the main
  // process still offers "always" for a request it holds, so does the card.
  return (item.state === 'pending' || item.state === 'queued') && item.alwaysAllowOffered && cautionLabels(item).length === 0;
}

/** Standing permissions for the built-in tools, said as what the bot may do. */
const TOOL_GRANT_WORDS: Record<string, string> = {
  write_file: 'Create and replace files in the folders it may use',
  edit_file: 'Change files in the folders it may use',
  write_spreadsheet: 'Create and replace Excel files in the folders it may use',
  delete_file: 'Delete files in the folders it may use (they go to Recently deleted)',
  delegate_tasks: 'Hand out the tasks of a goal to helpers',
};

/**
 * What a standing permission for this rule key covers, in words. The key is shown as text; it is exact and covers
 * nothing else. One wording for the list of standing permissions on the Approvals page and for the line that
 * says, before "Always" is pressed, what that answer would allow from then on. `sheetName` gives the name of a
 * spreadsheet, which the key holds by its id.
 */
export function grantWords(ruleKey: string, sheetName?: (connectorId: string, spreadsheetId: string) => string | undefined): string {
  const key = ruleKey;
  if (key.startsWith('tool:')) return TOOL_GRANT_WORDS[key.slice(5)] ?? (key.startsWith('tool:delegate:') ? `Hand work to the bot “${key.slice('tool:delegate:'.length)}”` : `Use “${key.slice(5).replace(/_/g, ' ')}”`);
  if (key.startsWith('shell:')) return `Run the command “${key.slice(6)}”`;
  if (key.startsWith('net:')) return `Open pages on ${key.slice(4)}`;
  if (key.startsWith('mcp:')) return `Use the connected tool “${key.slice(4)}”`;
  // For a Google spreadsheet (sheetRuleKey in ./googleSheets). There is no "always" for one, only "the next time".
  const [, sheets, change, sheet] = /^connector:([^:]+):(add_rows|change_cells):([^:]+)$/.exec(key) ?? [];
  if (sheets !== undefined && sheet !== undefined) {
    const named = sheetName?.(sheets, sheet);
    return `${change === 'add_rows' ? 'Add rows to' : 'Change cells in'} the Google spreadsheet ${nameInQuotes(named ?? sheet, 200)}`;
  }
  // Only given for a smart home: for a kind of action, or for one device or scene (homeRuleKey in ./homeAssistant).
  const [, connection, action, device] = /^connector:([^:]+):([^:]+)(?::([^:]+))?$/.exec(key) ?? [];
  if (connection !== undefined && action !== undefined) return `Do “${action.replace(/_/g, ' ')}” through the connection “${connection}”, ${device !== undefined ? `for “${device}” only` : 'for every device of that kind'}`;
  const [, mailbox, place] = /^calendar_create:([^:]+)(?::([0-9a-f]{16}))?$/.exec(key) ?? [];
  if (mailbox !== undefined) return `Add entries that invite nobody to ${place !== undefined ? `one calendar of the mailbox “${mailbox}”, the one the request named` : `the calendar of the mailbox “${mailbox}”`}`;
  return `Do “${key}”`;
}

/** How long a standing "always" lasts, as the Approvals page says it. */
export const GRANT_ALWAYS_WORDS = 'Always, without asking';
