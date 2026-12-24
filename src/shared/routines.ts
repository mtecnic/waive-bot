import { z } from 'zod';
import { BotId, ID_PATTERN, OpaqueId } from './ids';
import { clip, withoutHidden } from './plainText';

/** What a mail trigger looks at. Every field given must match; all are compared by code, never by a model. */
export const MailTriggerMatch = z.object({
  from: z.string().max(200).optional(),
  to: z.string().max(200).optional(),
  subjectContains: z.string().max(200).optional(),
  label: z.string().max(100).optional(),
  hasAttachment: z.boolean().optional(),
});
export type MailTriggerMatch = z.infer<typeof MailTriggerMatch>;

/** A lower-case mail address. Compared whole; display names never count. */
const LowerAddress = z
  .string()
  .min(3)
  .max(320)
  .regex(/^[^\s@<>"]+@[^\s@<>"]+$/)
  .refine((value) => value === value.toLowerCase(), 'Addresses are stored in lower case.');

export const RoutineTrigger = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('cron'),
    /** Five fields: minute hour day-of-month month day-of-week. */
    expression: z.string().min(1).max(200),
    /** IANA name, e.g. "Europe/Berlin". */
    timezone: z.string().min(1).max(64),
  }),
  /** ISO 8601 instant. */
  z.object({ kind: z.literal('once'), at: z.string().min(1).max(64) }),
  /**
   * Starts when a message arrives in a mailbox and matches. It has no clock
   * time: it is never "due", and the scheduler only ever starts it through
   * `fireEvent`. The message is untrusted input to the run it starts.
   */
  z.object({
    kind: z.literal('mail'),
    mailboxId: z.string().regex(ID_PATTERN),
    match: MailTriggerMatch,
    /**
     * "Email your bot": mail from these senders, once its sender is verified
     * by the receiving server's own checks, may start a run with these tools.
     * Without it a mail-started run can read and draft and nothing more.
     */
    trusted: z
      .object({
        senders: z.array(LowerAddress).min(1).max(50),
        tools: z.array(z.string().min(1).max(64)).max(50),
      })
      .optional(),
  }),
  /**
   * Starts when another program on this computer posts to the routine's own
   * loopback address with a valid signature (see shared/webhooks.ts). Never
   * "due". The body is untrusted input; `tools` narrows what the run it
   * starts may use and can never widen the bot's allowlist.
   */
  z.object({
    kind: z.literal('webhook'),
    hookId: OpaqueId,
    tools: z.array(z.string().min(1).max(64)).max(50).optional(),
  }),
  /**
   * Starts when a new file appears in one of a files connector's folders.
   * Never "due". The file is untrusted input to the run it starts.
   */
  z.object({
    kind: z.literal('folder'),
    connectorId: z.string().regex(ID_PATTERN),
    /** File endings that count, e.g. ".csv". Absent means every file. */
    suffixes: z.array(z.string().regex(/^\.[A-Za-z0-9]{1,10}$/)).max(8).optional(),
  }),
]);
export type RoutineTrigger = z.infer<typeof RoutineTrigger>;

/**
 * A scheduled job. Each firing is a fresh session started from `prompt`
 * alone: nothing from an earlier run or from a chat is carried in.
 */
/**
 * A routine's prompt is the whole task: it starts fresh every time and knows
 * nothing else. Shorter than this cannot be a whole task. One number, used by
 * the form in the app and by the tool a bot schedules with.
 */
export const MIN_ROUTINE_PROMPT_CHARS = 20;

/** The longest reminder. It is read on a phone: a sentence or two, not a task. */
export const MAX_REMINDER_CHARS = 500;

/** How late a missed run may still be made up, unless the task says otherwise: a day. */
export const DEFAULT_CATCH_UP_LATE_MINUTES = 24 * 60;
/** Ten minutes is where a run starts to count as late at all, so a smaller limit would mean "never". */
export const MIN_CATCH_UP_LATE_MINUTES = 10;
export const MAX_CATCH_UP_LATE_MINUTES = 31 * 24 * 60;

/**
 * How much of a run's answer its row in the history holds. The whole answer is in the run's own conversation.
 */
export const RUN_SUMMARY_CHARS = 4000;

/**
 * A place outside the app a run's result can also be sent to. 'discord-dm': the owner's own direct messages on
 * Discord; 'telegram-dm': their own private chat with the bot on Telegram (shared/ownerPlaces.ts). A new place is a
 * new name here and needs no change to what is stored.
 */
export const ResultPlace = z.enum(['discord-dm', 'telegram-dm']);
export type ResultPlace = z.infer<typeof ResultPlace>;

/** A name this version does not know (written by a newer one) is dropped, so the task itself still loads and runs. */
const ResultPlaces = z
  .array(z.string().max(40))
  .max(8)
  .transform((names): ResultPlace[] => ResultPlace.options.filter((place) => names.includes(place)));

export const Routine = z.object({
  id: OpaqueId,
  botId: BotId,
  name: z.string().min(1).max(120),
  enabled: z.boolean(),
  trigger: RoutineTrigger,
  prompt: z.string().min(1).max(20_000),
  /**
   * A reminder: when it is due, `prompt` is told to the owner as it stands. No bot runs and no model is asked, so
   * it also works while none can be reached. The value says whose words they are: the owner's, from their form, or
   * a bot's (`botId`), and whoever is shown them is told which. The scheduler refuses one that is longer than
   * `MAX_REMINDER_CHARS` or that something other than the clock would start.
   */
  remind: z.enum(['owner', 'bot']).optional(),
  /** At most `maxRuns` starts in any window of `perMs`. */
  rateCap: z
    .object({
      maxRuns: z.number().int().min(1).max(1000).default(6),
      perMs: z.number().int().min(60_000).max(7 * 24 * 3_600_000).default(3_600_000),
    })
    .prefault({}),
  /** Tokens one run may spend before it is stopped. */
  tokenBudget: z.number().int().min(1_000).max(100_000_000).default(200_000),
  /** A heartbeat run that finds nothing to do stays quiet instead of reporting. */
  heartbeat: z.boolean().default(false),
  /**
   * What happens when a time passed while the app was not running or the
   * computer was asleep. Left out, the defaults of `catchUpPolicy` apply:
   * the task runs once, late, unless it is more than a day late.
   */
  catchUp: z
    .object({
      /** Run once, late, when the app is back. Off: a time that passed is only recorded as missed. */
      enabled: z.boolean().default(true),
      /** Later than this the run is not worth making up; it is recorded as missed instead. */
      maxLateMinutes: z.number().int().min(MIN_CATCH_UP_LATE_MINUTES).max(MAX_CATCH_UP_LATE_MINUTES).default(DEFAULT_CATCH_UP_LATE_MINUTES),
    })
    .optional(),
  /**
   * Where the result goes besides the app. Left out or empty: in the app only.
   *
   * This is the owner's choice and theirs alone. The page's form sends it with the task, the main process keeps
   * it in a file of its own (main/results/delivery.ts) and adds it to the list it gives the page. The agent
   * host, where the bots and their tools are, is never sent it, and drops it if it is handed one: what the host
   * stores or says about it counts for nothing.
   */
  alsoSendTo: ResultPlaces.optional(),
  /**
   * Whether a sleeping computer is woken for it (Windows only, main/background/waker.ts). Set on the page's form
   * alone: the tools a bot schedules with have no field for it and only ever make new tasks. It means nothing for
   * a task that has no time of its own, and the scheduler leaves it out there.
   */
  wakeComputer: z.boolean().optional(),
  /**
   * A bot made this task in a conversation that had read words other people wrote, so its prompt may be theirs.
   * Every run then starts as one that has read such words (learned trust, `ToolRunContext.outsideInput`): without
   * it a bot could leave that behind by scheduling the same thing for a minute later. Set by the tool a bot
   * schedules with, from what the app recorded and not from anything the model says. It stays for as long as the
   * task is there, whoever saves it again and whatever they send; it can only make a request ask.
   */
  othersWords: z.boolean().optional(),
});
export type Routine = z.infer<typeof Routine>;

/** A reminder is shown on this many lines at most; what is below them follows on the last one. */
const MAX_REMINDER_LINES = 8;

/**
 * The words of a reminder as they are kept, shown and sent: nothing hidden in them, no empty lines, and not so many
 * lines that whose words they are, or the buttons, would be pushed out of sight. Empty when there is nothing to see.
 */
export function reminderText(text: string): string {
  const lines = withoutHidden(text)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return [...lines.slice(0, MAX_REMINDER_LINES - 1), lines.slice(MAX_REMINDER_LINES - 1).join(' ')].filter((line) => line !== '').join('\n');
}

/** The name of a reminder in the list of tasks: the start of its words, on one line. */
export function reminderName(text: string): string {
  const line = text.trim().replace(/\s+/g, ' ');
  return line.length <= 80 ? line : `${clip(line, 79).trimEnd()}…`;
}

/** A task's catch-up rule with the defaults filled in. A reminder is told however late, after any time away: that it was forgotten is just what must not happen. */
export function catchUpPolicy(routine: Pick<Routine, 'catchUp' | 'remind'>): { enabled: boolean; maxLateMs: number } {
  if (routine.remind !== undefined) return { enabled: true, maxLateMs: Number.POSITIVE_INFINITY };
  return { enabled: routine.catchUp?.enabled ?? true, maxLateMs: (routine.catchUp?.maxLateMinutes ?? DEFAULT_CATCH_UP_LATE_MINUTES) * 60_000 };
}

export const RoutineRunStatus = z.enum([
  'running',
  'success',
  'partial',
  'error',
  'interrupted',
  'stale',
  'missed',
  'rate-limited',
  'over-budget',
]);
export type RoutineRunStatus = z.infer<typeof RoutineRunStatus>;

export const RoutineRun = z.object({
  id: z.string(),
  routineId: z.string(),
  /** ISO 8601 instant the run was due. */
  scheduledFor: z.string(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  status: RoutineRunStatus,
  lateByMs: z.number().optional(),
  summary: z.string().optional(),
  sessionId: z.string().optional(),
  /**
   * True only where the bot itself wrote `summary`: without it the text is the app's own (a report of the steps
   * that were made, an error). Said once, when the run ends, and not kept in the history.
   */
  answered: z.boolean().optional(),
  /** A reminder that came due: `summary` is its words, and this is whose they are. Said once, when it is due, and not kept in the history. */
  reminder: z.object({ by: z.enum(['owner', 'bot']), botId: OpaqueId }).optional(),
  /** Whether the user has been told about this run (missed and failed runs are surfaced once). */
  notified: z.boolean(),
  /** For a run started by an event: what identifies the event, so the same one never starts two runs. */
  eventKey: z.string().max(200).optional(),
  /** One plain line saying what started the run, e.g. the subject of the message. Shown, never acted on. */
  eventLabel: z.string().max(200).optional(),
});
export type RoutineRun = z.infer<typeof RoutineRun>;

/**
 * Something that happened and may start a routine (a message arrived).
 * `promptBlock` is appended to the routine's own prompt, already framed as
 * untrusted data by whoever built it. `toolNames` can only narrow what the
 * bot may use in that run.
 */
export const RoutineEvent = z.object({
  key: z.string().min(1).max(200),
  label: z.string().max(200),
  promptBlock: z.string().max(20_000),
  toolNames: z.array(z.string().min(1).max(64)).max(200).optional(),
});
export type RoutineEvent = z.infer<typeof RoutineEvent>;

/** What firing an event did. `duplicate`: this event already started a run of this routine. */
export interface FireResult {
  state: 'started' | 'queued' | 'duplicate' | 'disabled' | 'unavailable';
  runId?: string;
}

/**
 * `onlyWhileOpen` is a fixed fact of this version, stated so the page cannot
 * forget to say it: routines run from the agent host and stop when the app
 * quits. The app can stay running in the notification area after its window
 * is closed (see shared/background.ts); there is no service that outlives
 * the app itself.
 */
export interface SchedulerStatus {
  available: boolean;
  /** Plain-language reason when unavailable. */
  reason?: string;
  /** ISO 8601. */
  nextRunAt?: string;
  /** The same, among the tasks the computer is to be woken for (`Routine.wakeComputer`). */
  nextWakeAt?: string;
  onlyWhileOpen: true;
}

/** What "run now" answers: it only starts the run; the outcome arrives as a run-finished event. */
export interface RunNowResult {
  started: boolean;
  runId?: string;
  reason?: string;
}

/** Trigger kinds with a clock time. Every other kind is started only by an event (`fireEvent`). */
export const CLOCK_TRIGGER_KINDS = ['cron', 'once'] as const;
export type ClockTriggerKind = (typeof CLOCK_TRIGGER_KINDS)[number];

/** True for a trigger the scheduler never finds "due": it starts only when something happens. */
export function isEventTrigger(trigger: Pick<RoutineTrigger, 'kind'>): boolean {
  return !(CLOCK_TRIGGER_KINDS as readonly string[]).includes(trigger.kind);
}
