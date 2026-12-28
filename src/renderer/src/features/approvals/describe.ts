import { isDeferredKind } from '../../../../shared/approvals';
import type { ApprovalItem, Grant } from '../../../../shared/approvals';
import type { ConnectorConfig } from '../../../../shared/connectors';
import { dataInFull } from '../../../../shared/googleSheets';
import { HOME_SECURE_WAIT_WORDS } from '../../../../shared/homeAssistant';
import { describeAtoms, describeProgress, learnWarning } from '../../../../shared/learnedTrust';
import type { RunnerCapabilities } from '../../../../shared/sandbox';
import { kindOfSessionId } from '../chat/sessionKinds';
import { APPROVAL_DESCRIBERS } from './describers';
import type { ApprovalDescription, DescribeContext } from './describers';

// The warnings and which answers a card offers follow from the request alone. They live in shared code, because the
// main process writes the same request into a direct message on Discord and must offer exactly what the card does.
export { askedEveryTime, asksAtEveryLevel, EVERY_LEVEL_NOTE, FINDING_LABELS, offersAlways, OUTSIDE_CONTAINER_LABEL, repositoryConcernLabel, SAFETY_GATE_LABEL, warningLabels } from '../../../../shared/approvalCard';
import { GRANT_ALWAYS_WORDS, grantWords } from '../../../../shared/approvalCard';

/**
 * What the card says about learned trust for a request whose pattern the app counts (shared/learnedTrust.ts), or
 * null when there is nothing to say yet: `progress` is how far along the owner's answers are, `offer` what
 * "Allow and stop asking for this" would stop asking for, and `domains` the wider choice where there is one.
 * The words are the app's own; the addresses, the folder and the bot's name are data and are shown as text.
 */
export function learnWords(item: Pick<ApprovalItem, 'learn' | 'botName' | 'state'>, context: DescribeContext = {}): { progress: string; offer: string | null; domains: string | null; warning?: string } | null {
  const learn = item.learn;
  if (learn === undefined || (item.state !== 'pending' && item.state !== 'queued')) return null;
  if (!learn.offered && learn.count < 1) return null;
  const warning = learn.offered ? learnWarning(learn.atoms) : null;
  const names = { botName: item.botName, ...(context.mailboxAddress !== undefined ? { mailboxAddress: context.mailboxAddress } : {}) };
  return {
    progress: describeProgress(learn),
    offer: learn.offered ? describeAtoms(learn.atoms, names) : null,
    domains: learn.offered && learn.domains !== undefined && learn.domains.length > 0 ? learn.domains.join(', ') : null,
    ...(warning !== null ? { warning } : {}),
  };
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

/** How long the request waits, in a sentence or two. */
export function describeExpiry(item: Pick<ApprovalItem, 'expiresAt' | 'state'> & { action?: ApprovalItem['action'] }): string {
  const when = formatWhen(item.expiresAt);
  if (when === '') return item.state === 'queued' ? 'This stays here until you decide.' : 'This waits until you answer.';
  // The owner set how long requests wait. For a lock or a door the app decides otherwise, so the card says it.
  if (item.action === 'home-secure') return `Waiting for your answer until ${when}: a request for a lock, a door, an alarm or a script waits ${HOME_SECURE_WAIT_WORDS}. With no answer, it is skipped and nothing is done.`;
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
  // Cells, headings and tab names are other people's text: what cannot be seen in them is written as a code here too.
  const fromSheet = 'spreadsheet' in payload && 'tab' in payload;
  for (const name of Object.keys(payload).sort()) {
    const value = (payload as Record<string, unknown>)[name];
    if (value === undefined) continue;
    fields.push({ name, text: fromSheet ? dataInFull(value) : typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? '') });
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
  /** Shown as a table; `text` holds the same rows as plain lines. */
  table?: { columns: string[]; rows: string[][] };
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

/** One sheet of a workbook as a table in fixed-width type: every cell whole, a line break in one shown as a sign. */
function sheetWords(sheet: Record<string, unknown>, total: number): ActionField {
  const columns = (Array.isArray(sheet['columns']) ? sheet['columns'] : []).map(asRecord);
  const rows = (Array.isArray(sheet['rows']) ? sheet['rows'] : []).filter((row): row is unknown[] => Array.isArray(row));
  const cell = (value: unknown): string => (value === null || value === undefined ? '' : typeof value === 'boolean' ? (value ? 'TRUE' : 'FALSE') : String(value as string | number).replace(/\r?\n/g, ' \u21b5 '));
  const table = [columns.map((column) => cell(column?.['header'])), ...rows.map((row) => columns.map((_column, c) => cell(row[c])))];
  const width = columns.map((_column, c) => Math.min(32, Math.max(...table.map((line) => (line[c] ?? '').length))));
  const summed = columns.filter((column) => column?.['total'] === true).map((column) => cell(column?.['header']));
  const lines = table.map((line) => line.map((text, c) => (c === line.length - 1 ? text : text.padEnd(width[c] ?? 0))).join('  ').trimEnd());
  if (summed.length > 0) lines.push('', `Below it, a total of: ${summed.join(', ')}`);
  const name = asText(sheet['name']) ?? '';
  return { label: `${total === 1 ? 'What will be written' : 'Sheet'}: \u201c${name}\u201d, ${rows.length} ${rows.length === 1 ? 'row' : 'rows'}`, text: lines.join('\n'), exact: true };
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
    if (described.table !== undefined) {
      const { label, columns, rows } = described.table;
      fields.push({ label, text: [columns, ...rows].map((row) => row.join(' | ')).join('\n'), exact: true, table: { columns, rows } });
    }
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
    case 'write_spreadsheet': {
      const sheets = Array.isArray(payload['sheets']) ? payload['sheets'].map(asRecord).filter((sheet): sheet is Record<string, unknown> => sheet !== null) : [];
      if (asText(payload['path']) === null || sheets.length === 0) return null;
      add('File', asText(payload['path']), true);
      for (const sheet of sheets) fields.push(sheetWords(sheet, sheets.length));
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
    case 'remind_me': {
      const when = asRecord(payload['when']);
      if (asText(payload['text']) === null || when === null) return null;
      add('You will be shown', asText(payload['text']), true);
      const minutes = when['inMinutes'];
      add(
        'When',
        typeof minutes === 'number'
          ? `${minutes} minute${minutes === 1 ? '' : 's'} after your answer`
          : typeof when['cron'] === 'string'
            ? triggerWords({ kind: 'cron', expression: when['cron'], timezone: when['timezone'] })
            : triggerWords({ kind: 'once', at: when['at'] }),
      );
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
export function describeGrant(grant: Pick<Grant, 'ruleKey' | 'scope' | 'expiresAt'>, connectors: readonly ConnectorConfig[] = []): { what: string; howLong: string } {
  const what = grantWords(grant.ruleKey, (connectorId, id) => {
    const connector = connectors.find((entry) => entry.id === connectorId);
    return connector?.kind === 'google-sheets' ? connector.spreadsheets.find((sheet) => sheet.id === id)?.name : undefined;
  });
  const until = formatWhen(grant.expiresAt);
  let howLong: string;
  if (grant.scope === 'always-allow') howLong = GRANT_ALWAYS_WORDS;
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
        ? ' One exception: a Git command. Windows does not let a program inside the container open its "NUL" device, which Git needs, so a Git command runs outside the container, where it can reach what your account can. It does that only after you allow that one command, or, while you are at the app, for a kind of Git command in one folder that you chose to stop being asked about after allowing it several times in a row; there is no "Always allow" for it, and scheduled tasks cannot use Git, unless you switched on in Settings that Git goes on while you are away.'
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

/** A message or a calendar entry that was left for later is sent, or made, by the app the moment it is allowed; no bot has to ask again. */
export function doneAtOnce(item: Pick<ApprovalItem, 'kind' | 'state'>): boolean {
  return item.state === 'queued' && isDeferredKind(item.kind);
}

/**
 * A request put aside in a conversation of the owner's own: the bot had carried on there by itself when a
 * background job came back. It has no "next time it runs" either; the owner's next message there is what
 * makes it try again.
 */
export function fromCarryingOn(item: Pick<ApprovalItem, 'sessionId' | 'state' | 'unattended'>): boolean {
  return item.state === 'queued' && item.unattended && item.sessionId !== undefined && kindOfSessionId(item.sessionId) === 'chat';
}
