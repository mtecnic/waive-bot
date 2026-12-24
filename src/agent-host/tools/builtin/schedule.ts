import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { MIN_ROUTINE_PROMPT_CHARS, Routine } from '../../../shared/routines';
import type { RoutineTrigger } from '../../../shared/routines';
import type { ApprovalDescriptor, ToolOutput, ToolRunContext, ToolSpec } from '../../contracts';
import { takenInBy } from '../../runs/turnState';
import { CronError, formatInZone, isValidTimezone, localTimezone, nextRun, parseCron } from '../../scheduler/cron';
import { statusLine } from '../guardrails';
import { REFUSAL_PREFIX, RETRY_NOTE, RefusedBeforeAsking, refusalText } from '../refusals';

/** A prompt shorter than this cannot be the whole of a task. The number itself is shared with the form in the app. */
export const MIN_PROMPT_CHARS = MIN_ROUTINE_PROMPT_CHARS;

/**
 * Said in the schema, in the refusal and on the routine form. A scheduled
 * run starts with no chat history at all; the earlier project learned this from
 * tasks whose whole prompt was "do it as discussed", which ran every morning
 * and did nothing.
 */
export const STANDALONE_RULE =
  'The run starts fresh, with NO chat history: write the complete instructions. State the goal, the files, folders or addresses involved, what to compare against, and where to save or how to report the result. Never write "as discussed" or refer to this conversation.';

/** Words that point back at a conversation the scheduled run will not have. */
const REFERS_TO_CHAT = /\b(as (we )?(discussed|agreed|mentioned|said|described)|as (above|before|usual)|like (before|last time)|see above|the same as (before|last time|above)|from (this|our) (chat|conversation)|what we (talked|spoke) about|you know what to do)\b/i;

const Args = z.object({
  name: z.string().trim().min(1).max(120).describe('A short name the user will recognise in the list of scheduled tasks.'),
  prompt: z
    .string()
    .trim()
    .min(MIN_PROMPT_CHARS, `The prompt is too short to be a whole task. ${STANDALONE_RULE}`)
    .max(20_000)
    .describe(STANDALONE_RULE),
  cron: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe('For a repeating task: five fields, "minute hour day-of-month month day-of-week", e.g. "0 9 * * 1-5" for weekdays at 09:00. Give this or run_once_at, not both.'),
  timezone: z.string().trim().max(64).optional().describe('IANA time zone for the cron times, e.g. "Europe/Berlin". Left out, the time zone of this computer.'),
  run_once_at: z.string().trim().max(64).optional().describe('For a task that runs once: the date and time with a UTC offset, e.g. "2026-03-01T09:00:00+01:00". Give this or cron, not both.'),
  heartbeat: z
    .boolean()
    .optional()
    .describe('True for a recurring check that should stay quiet when there is nothing to tell the user: the run then replies with exactly NOTHING_TO_REPORT and no notification is shown.'),
});
type Args = z.infer<typeof Args>;

/** What the user approves: the scheduled task exactly as it would be saved, without the id it gets afterwards. */
export interface ScheduleTaskPayload {
  tool: 'schedule_task';
  botId: string;
  name: string;
  prompt: string;
  trigger: RoutineTrigger;
  heartbeat: boolean;
}

export const SCHEDULE_REFUSALS = {
  refersToChat: `${REFUSAL_PREFIX}The prompt refers to a conversation the scheduled run will not have, so nothing was scheduled. ${RETRY_NOTE} ${STANDALONE_RULE}`,
  bothOrNeither: `${REFUSAL_PREFIX}Nothing was scheduled: give either "cron" (a repeating task) or "run_once_at" (a single run), exactly one of them. ${RETRY_NOTE} Send the call again with one of the two.`,
  inThePast: `${REFUSAL_PREFIX}Nothing was scheduled: that date and time has already passed. ${RETRY_NOTE} Send a time in the future, with its UTC offset.`,
  badTime: `${REFUSAL_PREFIX}Nothing was scheduled: the date and time could not be read. ${RETRY_NOTE} Write it like "2026-03-01T09:00:00+01:00".`,
  notForThisRun: `${REFUSAL_PREFIX}Scheduled tasks can only be created in a conversation with the user, not by a helper or by a scheduled run. This will not change if you try again. Say in your reply what you would have scheduled instead, so the user can set it up.`,
} as const;

type Prepared = { kind: 'refused'; output: ToolOutput } | { kind: 'ready'; payload: ScheduleTaskPayload; next: Date; timezone: string };

function refused(text: string, status: NonNullable<ToolOutput['status']>, summary: string): Prepared {
  return { kind: 'refused', output: { ok: false, status, modelText: text, summary } };
}

function prepare(args: Args, ctx: ToolRunContext): Prepared {
  // Offered only to a chat with the user; checked again here because the offer and the call are different moments.
  if (ctx.unattended || ctx.depth > 0 || ctx.runKind !== 'chat') return refused(SCHEDULE_REFUSALS.notForThisRun, 'policy_refused', 'Not scheduled: only a conversation with the user can schedule tasks');
  let status;
  try {
    status = ctx.services.scheduler.status();
  } catch {
    return refused(refusalText('schedulerUnavailable'), 'policy_refused', 'Not scheduled: scheduling is not available');
  }
  if (!status.available) return refused(refusalText('schedulerUnavailable'), 'policy_refused', 'Not scheduled: scheduling is not available');
  if (REFERS_TO_CHAT.test(args.prompt)) return refused(SCHEDULE_REFUSALS.refersToChat, 'invalid_args', 'Not scheduled: the prompt must stand alone');

  const hasCron = args.cron !== undefined && args.cron !== '';
  const hasOnce = args.run_once_at !== undefined && args.run_once_at !== '';
  if (hasCron === hasOnce) return refused(SCHEDULE_REFUSALS.bothOrNeither, 'invalid_args', 'Not scheduled: give a repeating schedule or a single time');

  const now = ctx.services.now();
  let trigger: RoutineTrigger;
  let next: Date;
  const timezone = args.timezone !== undefined && args.timezone !== '' ? args.timezone : localTimezone();
  if (hasCron) {
    try {
      if (!isValidTimezone(timezone)) throw new CronError('That time zone is not known. Use a name like "Europe/Berlin" or "America/New_York".');
      const found = nextRun(parseCron(args.cron as string), now, timezone);
      if (found === null) throw new CronError('That schedule never comes round (for example the 30th of February).');
      next = found;
    } catch (err) {
      const why = err instanceof CronError ? err.message : 'The schedule could not be read.';
      return refused(`${REFUSAL_PREFIX}Nothing was scheduled. ${why} ${RETRY_NOTE} Correct the schedule and send the call again.`, 'invalid_args', 'Not scheduled: the schedule could not be read');
    }
    trigger = { kind: 'cron', expression: args.cron as string, timezone };
  } else {
    const at = Date.parse(args.run_once_at as string);
    if (!Number.isFinite(at)) return refused(SCHEDULE_REFUSALS.badTime, 'invalid_args', 'Not scheduled: the time could not be read');
    if (at <= now.getTime()) return refused(SCHEDULE_REFUSALS.inThePast, 'invalid_args', 'Not scheduled: the time has passed');
    next = new Date(at);
    // Stored as one exact instant, so the approval is for a moment and not for a string that could be read two ways.
    trigger = { kind: 'once', at: next.toISOString() };
  }
  return {
    kind: 'ready',
    payload: { tool: 'schedule_task', botId: ctx.botId, name: args.name, prompt: args.prompt, trigger, heartbeat: args.heartbeat === true },
    next,
    timezone,
  };
}

/**
 * Lets a bot set up a scheduled task for itself, in a conversation with the
 * user and only with the user's yes each time: a schedule is a standing
 * permission to act later, when nobody is watching.
 */
export const scheduleTool: ToolSpec<Args> = {
  name: 'schedule_task',
  description: `Schedules a task for this bot to run later, once or repeatedly. Each run is a fresh session that starts from the prompt alone. ${STANDALONE_RULE} Scheduled tasks run only while the app is open; a time that passes while it is closed is recorded as missed. The user is asked before anything is scheduled.`,
  category: 'schedule',
  effect: 'write',
  schema: Args,
  timeoutMs: 10_000,
  maxInputBytes: 65_536,
  maxOutputBytes: 8192,
  network: 'none',
  contentKind: 'other',
  // A helper or an unattended run that could schedule would be a way to keep running without anyone having agreed to it.
  available: (offer) => offer.configured.scheduler && !offer.unattended && !offer.chatOnly && offer.depth === 0 && offer.runKind === 'chat',

  approval(args, ctx): Promise<ApprovalDescriptor | null> {
    const prepared = prepare(args, ctx);
    // The refusal is the call's result; `run` is not reached.
    if (prepared.kind === 'refused') return Promise.reject(new RefusedBeforeAsking(prepared.output));
    const { payload, next, timezone } = prepared;
    const when = payload.trigger.kind === 'cron' ? `on the schedule "${payload.trigger.expression}" (${timezone}), next at ${formatInZone(next, timezone)}` : `once, at ${formatInZone(next, timezone)} (${timezone})`;
    return Promise.resolve({
      kind: 'tool-call',
      action: 'schedule',
      ruleKey: 'tool:schedule_task',
      summary: `Schedule a task: ${payload.name}`,
      payload,
      reason: `The bot wants to run this task ${when}. Each run starts from the prompt shown here and nothing else, without you watching. Scheduled tasks run only while the app is open.`,
      // Every schedule is its own decision; there is no "always allow" for creating standing work.
      alwaysAllowOffered: false,
    });
  },

  async run(args, ctx): Promise<ToolOutput> {
    const prepared = prepare(args, ctx);
    if (prepared.kind === 'refused') return prepared.output;
    const { payload, next, timezone } = prepared;
    let routine: Routine;
    try {
      // Looked at now and not when the owner was asked: the conversation may have read something meanwhile.
      const read = takenInBy(ctx);
      const othersWords = read.other || read.mailFrom.length > 0;
      routine = Routine.parse({ id: `routine-${randomUUID()}`, botId: payload.botId, name: payload.name, enabled: true, trigger: payload.trigger, prompt: payload.prompt, heartbeat: payload.heartbeat, ...(othersWords ? { othersWords } : {}) });
      await ctx.services.scheduler.save(routine);
    } catch (err) {
      const why = err instanceof CronError ? ` ${err.message}` : '';
      return { ok: false, status: 'error', modelText: statusLine(false, `the task could not be saved.${why}`), summary: 'The task could not be saved' };
    }
    const summary = `Scheduled "${routine.name}"; next run ${formatInZone(next, timezone)} (${timezone})`;
    return {
      ok: true,
      modelText: [
        statusLine(true, summary),
        'It runs only while the app is open. A time that passes while the app is closed is recorded as missed and shown to the user; the next run is then told it is late.',
        'Tell the user what was scheduled and when it will first run.',
      ].join('\n'),
      summary,
      ui: { kind: 'text', text: summary },
    };
  },
};
