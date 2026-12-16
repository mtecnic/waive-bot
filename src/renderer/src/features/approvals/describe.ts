import type { ApprovalItem, Grant } from '../../../../shared/approvals';
import { describeAtoms, describeProgress, LEARN_HELD_WORDS } from '../../../../shared/learnedTrust';
import type { RunnerCapabilities } from '../../../../shared/sandbox';
import type { ShellFinding } from '../../../../shared/tools';
import { kindOfSessionId } from '../chat/sessionKinds';
import { APPROVAL_DESCRIBERS } from './describers';
import type { ApprovalDescription, DescribeContext } from './describers';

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

/** Whether a request is asked about every single time, with no "for this task" and no "always": the main process honours neither for it. */
export function askedEveryTime(item: Pick<ApprovalItem, 'kind' | 'facts'>): boolean {
  return item.kind === 'engine-run' || item.kind === 'desktop' || item.facts?.outsideContainer === true;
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
  [/^state-(modules|worktrees)|^submodules$|^repository-inside$/, 'there is another repository inside this one, which Git would run under its own settings'],
  [/^hooks-present$/, 'this repository holds a program that Git would normally start by itself (a hook); the app switches hooks off, but it is there'],
  [/^lfs-settings$|^attributes-filter$/, 'files in this repository are handed to another program on their way in or out (a filter, such as Git LFS)'],
  [/^attributes-/, 'this repository marks files to be handled in a way the app does not know to be harmless'],
  [/^folder-laid-out-as-a-repository$|^git-folder-is-not-a-folder$/, 'the folder this command starts in is not an ordinary repository: Git would take its settings from another place than it seems'],
  [/^home-ssh-settings$/, 'the private home folder commands are given holds settings for connections (ssh), which a bot could have written'],
  [/^home-/, 'the private home folder commands are given holds Git settings a bot could have written'],
  [/^working-folder-too-large$/, 'this folder is too large for the app to look through for repositories inside it'],
];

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
    // Kept short: on a card in a conversation every warning has to fit above the answers.
    return `Look before you allow this: ${where} has a Git setting the app does not know to be harmless (${setting[1] as string}${setting[2] !== undefined ? ', with an unusual value' : ''}). A setting can make Git start a program or go to another address`;
  }
  const known = REPOSITORY_CONCERNS.find(([pattern]) => pattern.test(code));
  return `Look before you allow this: ${known !== undefined ? known[1] : 'the app could not read this repository\u2019s settings, so it cannot say what Git would do in it'}`;
}

/**
 * What the card says about learned trust for a request whose pattern the app counts (shared/learnedTrust.ts), or
 * null when there is nothing to say yet: `progress` is how far along the owner's answers are, `offer` what
 * "Allow and stop asking for this" would stop asking for, and `domains` the wider choice where there is one.
 * The words are the app's own; the addresses, the folder and the bot's name are data and are shown as text.
 */
export function learnWords(item: Pick<ApprovalItem, 'learn' | 'botName' | 'state'>, context: DescribeContext = {}): { progress: string; offer: string | null; domains: string | null } | null {
  const learn = item.learn;
  if (learn === undefined || (item.state !== 'pending' && item.state !== 'queued')) return null;
  if (!learn.offered && learn.count < 1) return null;
  const names = { botName: item.botName, ...(context.mailboxAddress !== undefined ? { mailboxAddress: context.mailboxAddress } : {}) };
  return {
    progress: describeProgress(learn),
    offer: learn.offered ? describeAtoms(learn.atoms, names) : null,
    domains: learn.offered && learn.domains !== undefined && learn.domains.length > 0 ? learn.domains.join(', ') : null,
  };
}

/** The labels that are about this one action: what the command classifier noticed, and what makes a delete special. */
function cautionLabels(item: Pick<ApprovalItem, 'findings' | 'facts'>): string[] {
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

/** Where the request came from, in words. Session ids say which kind of conversation it was. */
export function describeSource(item: Pick<ApprovalItem, 'sessionId' | 'unattended'>, titles: ReadonlyMap<string, string>): string {
  const id = item.sessionId;
  if (id === undefined) return item.unattended ? 'a scheduled task' : 'a chat';
  const title = titles.get(id);
  const named = title !== undefined && title !== '' ? ` “${title}”` : '';
  if (id.startsWith('routine-')) return `the scheduled task${named}`;
  if (id.startsWith('sub-')) return `a helper bot's task${named}`;
  if (id.startsWith('discord-')) return `a Discord conversation${named}`;
  return `the chat${named}`;
}

/**
 * Who asked, as a sentence. A send the owner asked for themselves from the
 * Drafts page is filed under a bot (the one whose permission to send it
 * uses), but it was not that bot asking in a chat, and the card must not
 * say so.
 */
export function describeAsker(item: Pick<ApprovalItem, 'kind' | 'runId' | 'sessionId' | 'unattended' | 'botName'>, titles: ReadonlyMap<string, string>): string {
  if (item.kind === 'mail-send' && item.sessionId === undefined && item.runId.startsWith('mail-send:')) {
    return item.unattended ? `A draft was left to be sent while nobody was there. It would go out with ${item.botName}\u2019s permission to send.` : 'You asked for this yourself, from Mail, then Drafts.';
  }
  return `${item.botName} asked, in ${describeSource(item, titles)}.`;
}

export function formatWhen(iso: string | undefined): string {
  if (iso === undefined) return '';
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** One sentence about how long the request waits. */
export function describeExpiry(item: Pick<ApprovalItem, 'expiresAt' | 'state'>): string {
  const when = formatWhen(item.expiresAt);
  if (when === '') return item.state === 'queued' ? 'This stays here until you decide.' : 'This waits until you answer.';
  return item.state === 'queued' ? `This stays here until ${when}. After that it is removed and nothing is done.` : `Waiting for your answer until ${when}. With no answer, it is skipped and nothing is done.`;
}

/**
 * The request as its own feature words it, or null for a kind that has no
 * describer (the older kinds are worded by `actionFields` itself). A
 * describer that throws on an odd payload is treated as having nothing to say.
 */
export function describeApproval(item: Pick<ApprovalItem, 'payload' | 'kind'>, context?: DescribeContext): ApprovalDescription | null {
  const describer = APPROVAL_DESCRIBERS[item.kind];
  if (describer === undefined) return null;
  try {
    return describer(item.payload, context);
  } catch {
    return null;
  }
}

/** Standing permissions for the built-in tools, said as what the bot may do. */
const TOOL_GRANT_WORDS: Record<string, string> = {
  write_file: 'Create and replace files in the folders it may use',
  edit_file: 'Change files in the folders it may use',
  delete_file: 'Delete files in the folders it may use (they go to Recently deleted)',
  delegate_tasks: 'Hand out the tasks of a goal to helpers',
};

export interface PayloadField {
  name: string;
  /** The whole value. A string as it is, anything else as indented JSON. */
  text: string;
}

/**
 * The complete action, split by field so a long text (the body of a file, a
 * command) reads as it will be used, with its line breaks. Nothing is
 * shortened. Anything that is not a plain object is shown as the full text
 * the main process prepared.
 */
export function payloadFields(item: Pick<ApprovalItem, 'payload' | 'payloadText'>): PayloadField[] {
  const payload = item.payload;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return [{ name: '', text: item.payloadText }];
  const fields: PayloadField[] = [];
  for (const name of Object.keys(payload).sort()) {
    const value = (payload as Record<string, unknown>)[name];
    if (value === undefined) continue;
    fields.push({ name, text: typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? '') });
  }
  return fields.length === 0 ? [{ name: '', text: item.payloadText }] : fields;
}

export interface ActionField {
  /** A plain label, such as "Command" or "What will be written". */
  label: string;
  /** The whole value, never shortened. */
  text: string;
  /** Shown in fixed-width type: commands, file contents, addresses. */
  exact: boolean;
}

const asRecord = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const asText = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

function sizeWords(bytes: unknown): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function durationWords(ms: unknown): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  const hours = Math.round(minutes / 60);
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
}

function internetWords(network: unknown): string | null {
  const policy = asRecord(network);
  if (policy === null) return null;
  if (policy['mode'] === 'off') return 'Off: this command cannot use the internet';
  if (policy['mode'] === 'unrestricted') return 'On: this command can use the internet';
  if (policy['mode'] === 'allowlist') {
    const hosts = Array.isArray(policy['hosts']) ? policy['hosts'].filter((host): host is string => typeof host === 'string') : [];
    return hosts.length === 0 ? 'Off: no sites are on this bot\u2019s list' : `Only these sites: ${hosts.join(', ')}`;
  }
  return null;
}

function editWords(edit: Record<string, unknown>, index: number, total: number): ActionField[] {
  const n = total === 1 ? '' : ` ${index + 1}`;
  const fields: ActionField[] = [];
  const oldText = asText(edit['old_string']);
  const newText = typeof edit['new_string'] === 'string' ? edit['new_string'] : '';
  const start = edit['start_line'];
  const end = edit['end_line'];
  if (oldText !== null) {
    fields.push({ label: `Change${n}: this text${edit['replace_all'] === true ? ' (everywhere it appears)' : ''}`, text: oldText, exact: true });
    fields.push({ label: newText === '' ? 'is removed' : 'is replaced with', text: newText === '' ? '(nothing)' : newText, exact: newText !== '' });
  } else if (typeof start === 'number') {
    fields.push({ label: `Change${n}: lines ${start} to ${typeof end === 'number' ? end : start} are replaced with`, text: newText === '' ? '(nothing)' : newText, exact: newText !== '' });
  } else {
    const after = asText(edit['insert_after']);
    const line = edit['insert_after_line'];
    const where = after !== null ? `after the line containing \u201c${after}\u201d` : typeof line === 'number' ? (line === 0 ? 'at the top of the file' : `after line ${line}`) : 'into the file';
    fields.push({ label: `Change${n}: this is added ${where}`, text: newText, exact: true });
  }
  return fields;
}

function triggerWords(trigger: unknown): string | null {
  const t = asRecord(trigger);
  if (t === null) return null;
  if (t['kind'] === 'once' && typeof t['at'] === 'string') return `Once, on ${formatWhen(t['at']) || t['at']}`;
  if (t['kind'] === 'cron' && typeof t['expression'] === 'string') return `Repeating, on the schedule \u201c${t['expression']}\u201d${typeof t['timezone'] === 'string' ? ` (${t['timezone']})` : ''}`;
  return null;
}

/**
 * The action in plain words and in reading order: what an owner has to read
 * to say yes or no (the command, the file and its content, the address),
 * then the conditions it runs under. Returns null for an action whose shape
 * this page does not know; the caller then lists every field as it is.
 *
 * This is presentation only. The approval stays bound to the hash of the
 * whole payload, and the page shows that whole payload, unshortened, under
 * "Technical details": nothing is hidden, the bookkeeping is just moved out
 * of the way of the part a person needs to read.
 */
export function actionFields(item: Pick<ApprovalItem, 'payload' | 'kind'>, context?: DescribeContext): ActionField[] | null {
  const payload = asRecord(item.payload);
  if (payload === null) return null;
  const fields: ActionField[] = [];
  const add = (label: string, text: string | null, exact = false): void => {
    if (text !== null && text !== '') fields.push({ label, text, exact });
  };
  // Mail, calendar and connector requests are worded by the feature that knows their payload.
  const described = describeApproval(item, context);
  if (described !== null) {
    for (const line of described.lines) add(line.label, line.value, true);
    if (described.body !== undefined) add('Text', described.body, true);
    // A describer with nothing to say leaves the request to be listed field by field, complete.
    return fields.length > 0 ? fields : null;
  }
  switch (payload['tool']) {
    case 'run_command': {
      if (asText(payload['command']) === null) return null;
      add('Command', asText(payload['command']), true);
      if (payload['outsideContainer'] === true) add('Where it runs', 'Outside the protective container, as an ordinary program under your account');
      add('Runs in folder', asText(payload['cwd']), true);
      add('Typed into the command when it asks', asText(payload['stdin']), true);
      add('Internet', internetWords(payload['network']));
      const limit = durationWords(payload['timeoutMs']);
      add('Time limit', limit === null ? null : `Stopped after ${limit} if it has not finished`);
      return fields;
    }
    case 'write_file': {
      if (asText(payload['path']) === null || typeof payload['content'] !== 'string') return null;
      add('File', asText(payload['path']), true);
      add('Size', sizeWords(payload['bytes']));
      fields.push({ label: 'What will be written', text: payload['content'] === '' ? '(an empty file)' : payload['content'], exact: payload['content'] !== '' });
      return fields;
    }
    case 'edit_file': {
      const edits = Array.isArray(payload['edits']) ? payload['edits'].map(asRecord).filter((edit): edit is Record<string, unknown> => edit !== null) : [];
      if (asText(payload['path']) === null || edits.length === 0) return null;
      add('File', asText(payload['path']), true);
      edits.forEach((edit, index) => fields.push(...editWords(edit, index, edits.length)));
      return fields;
    }
    case 'delete_file': {
      if (asText(payload['path']) === null) return null;
      add(payload['kind'] === 'directory' ? 'Folder to delete' : payload['kind'] === 'link' ? 'Link to delete (what it points to stays)' : 'File to delete', asText(payload['path']), true);
      const count = payload['fileCount'];
      const size = sizeWords(payload['totalBytes']);
      if (typeof count === 'number' && count > 1) add('Holds', `${count} files${size === null ? '' : `, ${size} in all`}`);
      else add('Size', size);
      return fields;
    }
    case 'web_fetch': {
      if (asText(payload['url']) === null) return null;
      add('Web address', asText(payload['url']), true);
      add('Signs in with the saved login', asText(payload['credential']));
      return fields;
    }
    case 'schedule_task': {
      if (asText(payload['prompt']) === null) return null;
      add('Name', asText(payload['name']));
      add('What the bot will be told each time', asText(payload['prompt']), true);
      add('When', triggerWords(payload['trigger']));
      if (payload['heartbeat'] === true) add('Notices', 'Only when there is something to report');
      return fields;
    }
    case 'remember':
    case 'daily_note': {
      const facts = Array.isArray(payload['facts']) ? payload['facts'].filter((fact): fact is string => typeof fact === 'string') : [];
      if (facts.length === 0) return null;
      add(payload['tool'] === 'remember' ? 'Facts to suggest for memory' : 'Notes for today', facts.map((fact) => `- ${fact}`).join('\n'));
      return fields;
    }
    default:
      break;
  }
  if (item.kind === 'plan' && Array.isArray(payload['steps'])) {
    const steps = payload['steps'].map(asRecord).filter((step): step is Record<string, unknown> => step !== null && typeof step['text'] === 'string');
    if (steps.length === 0) return null;
    add('The plan', steps.map((step, index) => `${typeof step['n'] === 'number' ? step['n'] : index + 1}. ${String(step['text'])}`).join('\n'));
    return fields;
  }
  if (typeof payload['bot'] === 'string' && typeof payload['task'] === 'string') {
    add('Helper bot', payload['bot']);
    add('What it is asked to do', payload['task'], true);
    if (payload['read_only'] === true) add('Limits', 'It may only look things up; it cannot change anything');
    return fields;
  }
  return null;
}

/** What a standing permission covers, in words. The key is shown as text; it is exact and covers nothing else. */
export function describeGrant(grant: Pick<Grant, 'ruleKey' | 'scope' | 'expiresAt'>): { what: string; howLong: string } {
  const key = grant.ruleKey;
  let what: string;
  if (key.startsWith('tool:')) what = TOOL_GRANT_WORDS[key.slice(5)] ?? (key.startsWith('tool:delegate:') ? `Hand work to the bot “${key.slice('tool:delegate:'.length)}”` : `Use “${key.slice(5).replace(/_/g, ' ')}”`);
  else if (key.startsWith('shell:')) what = `Run the command “${key.slice(6)}”`;
  else if (key.startsWith('net:')) what = `Open pages on ${key.slice(4)}`;
  else if (key.startsWith('mcp:')) what = `Use the connected tool “${key.slice(4)}”`;
  else what = `Do “${key}”`;
  const until = formatWhen(grant.expiresAt);
  let howLong: string;
  if (grant.scope === 'always-allow') howLong = 'Always, without asking';
  else if (grant.scope === 'allow-for-task') howLong = 'For the task it is working on now';
  else howLong = `Once, the next time it asks for exactly what you saw${until !== '' ? ` (until ${until})` : ''}`;
  return { what, howLong };
}

/** One sentence on how commands are contained on this PC, from what the command runner measured. */
export function describeContainment(capabilities: RunnerCapabilities | null): string {
  // Nothing is known yet, or the protective container is still being checked (right after the app's first start on a PC).
  if (capabilities === null || capabilities.checking === true) return 'Checking how commands are kept contained on this PC…';
  if (!capabilities.available) {
    return 'Bots cannot run commands on this PC at the moment, because nothing is available to run them safely.';
  }
  const tested = capabilities.verifiedHere ? '' : ' This has not been tested on this kind of PC.';
  if (capabilities.fsWriteConfined && capabilities.fsReadDenied && capabilities.networkOff) {
    // Measured by the Windows container's check: what does not work inside it on this PC is said with the rest.
    const nul =
      capabilities.nulDeviceClosed === true
        ? ' One exception: a Git command. Windows does not let a program inside the container open its "NUL" device, which Git needs, so a Git command runs outside the container, where it can reach what your account can. It does that only after you allow that one command, or, while you are at the app, for a kind of Git command in one folder that you chose to stop being asked about after allowing it several times in a row; there is no "Always allow" for it, and scheduled tasks cannot use Git.'
        : '';
    return `On this PC, a command a bot runs can only change files in the bot's own folder, cannot open protected places such as saved passwords, and has no internet unless that bot is allowed to open any website.${tested}${nul}`;
  }
  if (capabilities.fsWriteConfined) {
    return `On this PC, a command a bot runs can only change files in the bot's own folder, but other limits are not all in force, so every command still asks first.${tested}`;
  }
  // A container exists for this kind of PC but is not in force here: the runner's own reason is said as it is.
  const why = capabilities.fallbackReason !== undefined && capabilities.fallbackReason !== '' ? ` ${capabilities.fallbackReason}` : '';
  return `On this PC, commands are not held inside a sandbox: a command a bot runs could reach any file your account can open, so every command asks you first and "Always allow" is not offered for commands.${tested}${why}`;
}

/**
 * A request put aside by a background task (started from the Team page, by
 * naming a bot in a chat, or handed over by a bot). Such a task ran once and
 * ended when it had to ask, so "next time" means nothing for it: allowing
 * its request starts the task again.
 */
export function fromBackgroundTask(item: Pick<ApprovalItem, 'sessionId'>): boolean {
  return item.sessionId !== undefined && kindOfSessionId(item.sessionId) === 'background';
}
