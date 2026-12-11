import { isEventTrigger } from '../../../../shared/routines';
import type { RoutineRun, RoutineTrigger } from '../../../../shared/routines';

/** The simple choices of the routine form. "cron" is the advanced one: the five fields typed by hand. */
export type WhenKind = 'daily' | 'weekly' | 'once' | 'cron' | 'mail' | 'webhook' | 'folder';

/** The fields of "When another app calls in". */
export interface WebhookWhen {
  /** The last part of the address the other app posts to. Made once, when the choice is first picked, and kept. */
  hookId: string;
  /** What a run started this way may use: some of the bot's own tools, never more. Empty means none. */
  tools: string[];
}

/** The fields of "When a new file arrives". */
export interface FolderWhen {
  /** Which shared folders (a connection of kind 'files'). */
  connectorId: string;
  /** As typed: file endings separated by commas or spaces, e.g. ".csv, .xlsx". Empty means every file. */
  suffixes: string;
}

export const EMPTY_FOLDER_WHEN: FolderWhen = { connectorId: '', suffixes: '' };

/** The fields of "When mail arrives". Empty text fields mean "any". */
export interface MailWhen {
  mailboxId: string;
  from: string;
  to: string;
  subject: string;
  label: string;
  hasAttachment: boolean;
  /** "Only from these people": the message itself becomes the task, for these senders only. */
  trustedOn: boolean;
  /** As typed: addresses separated by commas, spaces or new lines. */
  trustedSenders: string;
  /** The tools a run started by one of these people may use. */
  trustedTools: string[];
}

export const EMPTY_MAIL_WHEN: MailWhen = { mailboxId: '', from: '', to: '', subject: '', label: '', hasAttachment: false, trustedOn: false, trustedSenders: '', trustedTools: [] };

export interface WhenForm {
  kind: WhenKind;
  /** "HH:MM", 24-hour, for daily and weekly. */
  time: string;
  /** 0 (Sunday) to 6, for weekly. */
  weekday: number;
  /** The value of a datetime-local input, for once. */
  onceAt: string;
  /** Five fields, for the advanced choice. */
  cron: string;
  /** For "when mail arrives". Left out by callers that only know times. */
  mail?: MailWhen;
  /** For "when another app calls in". */
  webhook?: WebhookWhen;
  /** For "when a new file arrives". */
  folder?: FolderWhen;
}

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

export const EMPTY_WHEN: WhenForm = { kind: 'daily', time: '09:00', weekday: 1, onceAt: '', cron: '0 9 * * 1-5' };

/** The prompt of a scheduled task has to be a whole task. The same limit the scheduling tool applies. */
export { MIN_ROUTINE_PROMPT_CHARS as MIN_PROMPT_CHARS } from '../../../../shared/routines';

function parseTime(time: string): { hour: number; minute: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (match === null) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return hour <= 23 && minute <= 59 ? { hour, minute } : null;
}

export type TriggerResult = { ok: true; trigger: RoutineTrigger } | { ok: false; error: string };

const ADDRESS = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

/** The addresses typed into "only from these people": lower case, each once, and what could not be read as an address. */
export function parseSenders(text: string): { senders: string[]; bad: string[] } {
  const senders: string[] = [];
  const bad: string[] = [];
  for (const piece of text.split(/[\s,;]+/)) {
    const value = piece.trim().replace(/^<|>$/g, '').toLowerCase();
    if (value === '') continue;
    if (!ADDRESS.test(value) || value.length > 320) bad.push(piece.trim());
    else if (!senders.includes(value)) senders.push(value);
  }
  return { senders, bad };
}

/** The trigger for "when mail arrives". Only what was filled in becomes part of the match. */
export function toMailTrigger(mail: MailWhen): TriggerResult {
  if (mail.mailboxId.trim() === '') return { ok: false, error: 'Choose which mailbox this task watches.' };
  const match: Extract<RoutineTrigger, { kind: 'mail' }>['match'] = {};
  const from = mail.from.trim();
  const to = mail.to.trim();
  const subject = mail.subject.trim();
  const label = mail.label.trim();
  for (const value of [from, to]) {
    if (value !== '' && /\s/.test(value)) return { ok: false, error: 'Write one address (name@example.com) or one domain (example.com), without spaces.' };
  }
  if (from !== '') match.from = from.slice(0, 200);
  if (to !== '') match.to = to.slice(0, 200);
  if (subject !== '') match.subjectContains = subject.slice(0, 200);
  if (label !== '') match.label = label.slice(0, 100);
  if (mail.hasAttachment) match.hasAttachment = true;
  if (!mail.trustedOn) return { ok: true, trigger: { kind: 'mail', mailboxId: mail.mailboxId, match } };
  const { senders, bad } = parseSenders(mail.trustedSenders);
  if (bad.length > 0) return { ok: false, error: `This is not an email address: ${bad[0] ?? ''}. Write whole addresses, like name@example.com.` };
  if (senders.length === 0) return { ok: false, error: 'Add at least one address under “Only from these people”, or switch that part off.' };
  if (senders.length > 50) return { ok: false, error: 'At most 50 people can be listed here.' };
  return { ok: true, trigger: { kind: 'mail', mailboxId: mail.mailboxId, match, trusted: { senders, tools: [...new Set(mail.trustedTools)].slice(0, 50) } } };
}

const HOOK_ID = /^[a-zA-Z0-9_.:-]{1,96}$/;

/** The trigger for "when another app calls in". The tools are always written out, so "none" is said, not implied. */
export function toWebhookTrigger(hook: WebhookWhen | undefined): TriggerResult {
  if (hook === undefined || !HOOK_ID.test(hook.hookId)) return { ok: false, error: 'This task has no address yet. Choose “When another app calls in” again to give it one.' };
  return { ok: true, trigger: { kind: 'webhook', hookId: hook.hookId, tools: [...new Set(hook.tools)].slice(0, 50) } };
}

/** File endings as typed, tidied: each starts with a dot, each once. `bad` holds what is not a file ending. */
export function parseSuffixes(text: string): { suffixes: string[]; bad: string[] } {
  const suffixes: string[] = [];
  const bad: string[] = [];
  for (const piece of text.split(/[\s,;]+/)) {
    const raw = piece.trim().replace(/^\*/, '');
    if (raw === '') continue;
    const value = (raw.startsWith('.') ? raw : `.${raw}`).toLowerCase();
    if (!/^\.[a-z0-9]{1,10}$/.test(value)) bad.push(piece.trim());
    else if (!suffixes.includes(value)) suffixes.push(value);
  }
  return { suffixes, bad };
}

/** The trigger for "when a new file arrives". */
export function toFolderTrigger(folder: FolderWhen | undefined): TriggerResult {
  const connectorId = folder?.connectorId.trim() ?? '';
  if (connectorId === '') return { ok: false, error: 'Choose which shared folders this task watches. You add them under “Your data”.' };
  const { suffixes, bad } = parseSuffixes(folder?.suffixes ?? '');
  if (bad.length > 0) return { ok: false, error: `This is not a file ending: ${bad[0] ?? ''}. Write endings like .csv or .xlsx, separated by commas.` };
  if (suffixes.length > 8) return { ok: false, error: 'At most 8 file endings can be listed. Leave the field empty to mean every file.' };
  return { ok: true, trigger: { kind: 'folder', connectorId, ...(suffixes.length > 0 ? { suffixes } : {}) } };
}

/** What the form's choice means as a trigger. Times are on the wall clock of `timezone`. */
export function toTrigger(form: WhenForm, timezone: string, now: Date): TriggerResult {
  if (form.kind === 'mail') return toMailTrigger(form.mail ?? EMPTY_MAIL_WHEN);
  if (form.kind === 'webhook') return toWebhookTrigger(form.webhook);
  if (form.kind === 'folder') return toFolderTrigger(form.folder);
  if (form.kind === 'cron') {
    const expression = form.cron.trim();
    if (expression.split(/\s+/).length !== 5) return { ok: false, error: 'An advanced schedule has five parts: minute, hour, day of the month, month and day of the week.' };
    return { ok: true, trigger: { kind: 'cron', expression, timezone } };
  }
  if (form.kind === 'once') {
    const at = new Date(form.onceAt);
    if (form.onceAt.trim() === '' || Number.isNaN(at.getTime())) return { ok: false, error: 'Choose the date and time for this task.' };
    if (at.getTime() <= now.getTime()) return { ok: false, error: 'That time has already passed. Choose a time in the future.' };
    return { ok: true, trigger: { kind: 'once', at: at.toISOString() } };
  }
  const time = parseTime(form.time);
  if (time === null) return { ok: false, error: 'Choose the time of day for this task.' };
  if (form.kind === 'daily') return { ok: true, trigger: { kind: 'cron', expression: `${time.minute} ${time.hour} * * *`, timezone } };
  const weekday = Number.isInteger(form.weekday) && form.weekday >= 0 && form.weekday <= 6 ? form.weekday : 1;
  return { ok: true, trigger: { kind: 'cron', expression: `${time.minute} ${time.hour} * * ${weekday}`, timezone } };
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** The value a datetime-local input shows for an instant, on this computer's clock. */
export function toLocalInput(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The form's choice for a saved trigger. A schedule the simple choices cannot express opens as the advanced one. */
export function fromTrigger(trigger: RoutineTrigger): WhenForm {
  if (trigger.kind === 'mail') {
    return {
      ...EMPTY_WHEN,
      kind: 'mail',
      mail: {
        mailboxId: trigger.mailboxId,
        from: trigger.match.from ?? '',
        to: trigger.match.to ?? '',
        subject: trigger.match.subjectContains ?? '',
        label: trigger.match.label ?? '',
        hasAttachment: trigger.match.hasAttachment === true,
        trustedOn: trigger.trusted !== undefined,
        trustedSenders: trigger.trusted?.senders.join('\n') ?? '',
        trustedTools: [...(trigger.trusted?.tools ?? [])],
      },
    };
  }
  if (trigger.kind === 'webhook') return { ...EMPTY_WHEN, kind: 'webhook', webhook: { hookId: trigger.hookId, tools: [...(trigger.tools ?? [])] } };
  if (trigger.kind === 'folder') return { ...EMPTY_WHEN, kind: 'folder', folder: { connectorId: trigger.connectorId, suffixes: (trigger.suffixes ?? []).join(', ') } };
  if (trigger.kind === 'once') {
    const at = new Date(trigger.at);
    return { ...EMPTY_WHEN, kind: 'once', onceAt: Number.isNaN(at.getTime()) ? '' : toLocalInput(at) };
  }
  const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(trigger.expression.trim());
  if (daily !== null) return { ...EMPTY_WHEN, kind: 'daily', time: `${pad(Number(daily[2]))}:${pad(Number(daily[1]))}` };
  const weekly = /^(\d{1,2}) (\d{1,2}) \* \* ([0-7])$/.exec(trigger.expression.trim());
  if (weekly !== null) return { ...EMPTY_WHEN, kind: 'weekly', time: `${pad(Number(weekly[2]))}:${pad(Number(weekly[1]))}`, weekday: Number(weekly[3]) % 7 };
  return { ...EMPTY_WHEN, kind: 'cron', cron: trigger.expression };
}

/** A trigger in a sentence, for the list. */
export function describeTrigger(trigger: RoutineTrigger, localTimezone: string, mailboxName?: (id: string) => string | undefined, foldersName?: (connectorId: string) => string | undefined): string {
  if (trigger.kind === 'mail') return describeMailTrigger(trigger, mailboxName?.(trigger.mailboxId));
  if (trigger.kind === 'webhook') return 'When another app calls in';
  if (trigger.kind === 'folder') {
    const where = foldersName?.(trigger.connectorId);
    const place = where !== undefined ? `the shared folders “${where}”` : 'a shared folder';
    return trigger.suffixes !== undefined && trigger.suffixes.length > 0 ? `When a new ${trigger.suffixes.join(' or ')} file arrives in ${place}` : `When a new file arrives in ${place}`;
  }
  if (trigger.kind === 'once') {
    const at = new Date(trigger.at);
    return Number.isNaN(at.getTime()) ? 'Once' : `Once, on ${at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`;
  }
  const zone = trigger.timezone === localTimezone ? '' : ` (${trigger.timezone} time)`;
  const form = fromTrigger(trigger);
  if (form.kind === 'daily') return `Every day at ${form.time}${zone}`;
  if (form.kind === 'weekly') return `Every ${WEEKDAYS[form.weekday] ?? 'week'} at ${form.time}${zone}`;
  // The shapes the app itself makes (a watcher set to "every hour" or "every six hours") are said in words: the
  // owner chose a sentence and must not be shown the expression it became.
  const expression = trigger.expression.trim();
  const hourly = /^(\d{1,2}) \* \* \* \*$/.exec(expression);
  if (hourly !== null) return Number(hourly[1]) === 0 ? 'Every hour' : `Every hour, at ${Number(hourly[1])} minutes past`;
  const everyHours = /^(\d{1,2}) \*\/(\d{1,2}) \* \* \*$/.exec(expression);
  if (everyHours !== null && Number(everyHours[2]) >= 2 && Number(everyHours[2]) <= 12) {
    const words = ['', '', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'][Number(everyHours[2])] ?? everyHours[2];
    return `Every ${words} hours${zone}`;
  }
  return `Advanced schedule: ${trigger.expression}${zone}`;
}

/** True for a task that runs by the clock, false for one that something happening starts (a message, a file, another program). */
export function isTimed(trigger: RoutineTrigger): boolean {
  return !isEventTrigger(trigger);
}

function describeMailTrigger(trigger: Extract<RoutineTrigger, { kind: 'mail' }>, mailboxName?: string): string {
  const { from, to, subjectContains, label, hasAttachment } = trigger.match;
  const parts: string[] = [];
  if (from !== undefined && from !== '') parts.push(`from ${from}`);
  if (to !== undefined && to !== '') parts.push(`sent to ${to}`);
  if (subjectContains !== undefined && subjectContains !== '') parts.push(`with \u201c${subjectContains}\u201d in the subject`);
  if (label !== undefined && label !== '') parts.push(`labelled ${label}`);
  if (hasAttachment === true) parts.push('with an attachment');
  const which = parts.length === 0 ? 'any new message' : `a message ${parts.join(', ')}`;
  const trusted = trigger.trusted !== undefined ? ` Mail from ${trigger.trusted.senders.length === 1 ? 'one trusted sender' : `${trigger.trusted.senders.length} trusted senders`} may ask for more.` : '';
  return `When ${which} arrives in the mailbox ${mailboxName ?? trigger.mailboxId}.${trusted}`;
}

export function durationWords(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`;
  return `${Math.round(hours / 24)} days`;
}

const STATUS_LABELS: Record<RoutineRun['status'], string> = {
  running: 'Running now',
  success: 'Finished',
  partial: 'Stopped before it was finished',
  error: 'Failed',
  interrupted: 'Interrupted',
  stale: 'Did not finish (the app stopped unexpectedly)',
  missed: 'Missed (the app was not open)',
  'rate-limited': 'Skipped (it had already run as often as allowed)',
  'over-budget': 'Stopped at its spending limit',
};

/** How one run is named in the history. A run that started late says so, next to how it ended. */
export function runLabel(run: RoutineRun): string {
  const label = run.status === 'rate-limited' && run.eventKey !== undefined ? 'Waiting (it has started as often as allowed for now)' : STATUS_LABELS[run.status];
  if (run.status !== 'missed' && run.lateByMs !== undefined && run.lateByMs > 0) return `${label}. Ran ${durationWords(run.lateByMs)} late`;
  return label;
}

/** Runs the user should be told about at the top of the page: missed, or cut off by a crash, within the last week. */
export function needsAttention(run: RoutineRun, now: Date): boolean {
  if (run.status !== 'missed' && run.status !== 'stale') return false;
  const at = Date.parse(run.scheduledFor);
  return Number.isFinite(at) && now.getTime() - at < 7 * 24 * 3_600_000;
}

/** The message of an error that crossed from the app's background process, without the wrapping the bridge adds. */
export function plainError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const stripped = message.replace(/^Error invoking remote method '[^']*':\s*/i, '').replace(/^(\w*Error):\s*/, '');
  return stripped.trim() === '' || /^\[|^\{/.test(stripped.trim()) ? 'That did not work. Check the fields and try again.' : stripped;
}

/** What a quiet check-in is recorded as when it had nothing to tell. The scheduler's own word; shown as a plain sentence. */
export const QUIET_REPLY = 'NOTHING_TO_REPORT';

/** A scheduled run the owner is told about wherever they are in the app, not only on the Scheduled tasks page. */
export interface RoutineNotice {
  /** The run's id: one notice per run. */
  id: string;
  routineId: string;
  text: string;
  tone: 'ok' | 'warn';
  /** The conversation the run happened in, to count what it left waiting for a yes. */
  sessionId?: string;
}

function firstLine(text: string | undefined, max: number): string {
  const line = (text ?? '').trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
  return line.length > max ? `${line.slice(0, max).trimEnd()}…` : line;
}

/**
 * One plain sentence about how a scheduled run ended. The summary is what a
 * model wrote: it is quoted as text after the app's own words and never used
 * for anything else.
 */
export function routineNotice(routineName: string, run: RoutineRun): RoutineNotice {
  const name = `“${routineName}”`;
  const said = firstLine(run.summary, 160);
  const base = { id: run.id, routineId: run.routineId, ...(run.sessionId !== undefined ? { sessionId: run.sessionId } : {}) };
  switch (run.status) {
    case 'success':
      return { ...base, tone: 'ok', text: said === '' ? `${name} finished.` : `${name} finished: ${said}` };
    case 'missed':
      return { ...base, tone: 'warn', text: `${name} was missed while waivebot was closed.` };
    case 'stale':
      return { ...base, tone: 'warn', text: `${name} did not finish, because the app stopped unexpectedly.` };
    case 'rate-limited':
      // For a task that mail starts nothing is lost: the messages wait. The row's own text says which limit it was.
      if (run.eventKey !== undefined) return { ...base, tone: 'warn', text: `${name} has mail waiting: it has started as often as its limit allows for now.` };
      return { ...base, tone: 'warn', text: `${name} was skipped, because it had already run as often as allowed.` };
    case 'over-budget':
      return { ...base, tone: 'warn', text: `${name} stopped at its spending limit.` };
    case 'partial':
      return { ...base, tone: 'warn', text: said === '' ? `${name} stopped before it was finished.` : `${name} stopped before it was finished: ${said}` };
    case 'interrupted':
      return { ...base, tone: 'warn', text: `${name} was interrupted.` };
    case 'error':
      return { ...base, tone: 'warn', text: said === '' ? `${name} failed.` : `${name} failed: ${said}` };
    default:
      return { ...base, tone: 'ok', text: `${name} is running.` };
  }
}

/** When a run's row was written: for a missed time that is when the app noticed, not when it was due. */
export function recordedAt(run: RoutineRun): number {
  const finished = run.finishedAt === undefined ? Number.NaN : Date.parse(run.finishedAt);
  if (Number.isFinite(finished)) return finished;
  const due = Date.parse(run.scheduledFor);
  return Number.isFinite(due) ? due + (run.lateByMs ?? 0) : Number.NaN;
}

/** "Finished", or "Finished, 1 thing waiting for your OK" when the run left requests in the approvals list. */
export function runLabelWithWaiting(run: RoutineRun, waiting: number): string {
  const label = runLabel(run);
  if (waiting <= 0) return label;
  return `${label}, ${waiting} ${waiting === 1 ? 'thing' : 'things'} waiting for your OK`;
}
