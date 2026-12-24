import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { MAX_REMINDER_CHARS, reminderName, reminderText, Routine } from '../../../shared/routines';
import type { RoutineTrigger } from '../../../shared/routines';
import type { ApprovalDescriptor, ToolOutput, ToolRunContext, ToolSpec } from '../../contracts';
import { CronError, formatInZone, isValidTimezone, localTimezone, nextRun, parseCron } from '../../scheduler/cron';
import type { CronSpec } from '../../scheduler/cron';
import { statusLine } from '../guardrails';
import { REFUSAL_PREFIX, RETRY_NOTE, RefusedBeforeAsking, refusalText } from '../refusals';

/** Waiting reminders of all bots together. More than this is a bot in a loop, not a person with a lot to do. */
export const MAX_WAITING_REMINDERS = 200;
/** A reminder of a bot's that repeats faster than this is noise. The owner may set one for every minute if they like. */
const MIN_REPEAT_MS = 15 * 60_000;
const MAX_MINUTES = 366 * 24 * 60;
/**
 * A chat in the app (a group chat too, where a member may answer what another bot wrote), and the owner's own direct
 * messages on a messaging platform. A turn there counts as attended
 * only where the owner said that they answer requests there; everybody else's stays unattended and gets nothing.
 */
const WITH_THE_USER: ReadonlySet<string> = new Set(['chat', 'gateway']);

const Args = z.object({
  text: z
    .string()
    .trim()
    .min(1)
    .max(MAX_REMINDER_CHARS)
    .describe('The words the user is shown, written to them, such as "Call Ada about the invoice". They are shown exactly like this: nothing is looked up or worked out when the time comes.'),
  at: z.string().trim().max(64).optional().describe('When, as the date and time on the user\'s clock, such as "2026-03-14T17:00". For a time that is over today, use tomorrow.'),
  in_minutes: z.number().int().min(1).max(MAX_MINUTES).optional().describe('Or: in how many minutes from now, such as 20. Use this when the user says "in ...".'),
  cron: z.string().trim().max(200).optional().describe('Or, to repeat: five fields "minute hour day-of-month month day-of-week", such as "0 9 * * 1" for every Monday at 09:00.'),
});
type Args = z.infer<typeof Args>;

const DAY_MINUTES = 24 * 60;
/**
 * Whether two times of one schedule can be closer together than `MIN_REPEAT_MS`: within a day for every time there
 * is, and across midnight and between days for the next few. Only looking at the next few would let one through that
 * is an hour apart in the morning and five minutes apart in the evening.
 */
function tooOften(spec: CronSpec, first: Date, timezone: string): boolean {
  const times = spec.hours.flatMap((hour) => spec.minutes.map((minute) => hour * 60 + minute)).sort((a, b) => a - b);
  if (times.some((time, index) => index > 0 && (time - (times[index - 1] ?? 0)) * 60_000 < MIN_REPEAT_MS)) return true;
  // What is left is the last time of one day and the first of the next, where both days are meant.
  if ((DAY_MINUTES + (times[0] ?? 0) - (times.at(-1) ?? 0)) * 60_000 >= MIN_REPEAT_MS) return false;
  for (let here: Date | null = first, looked = 0; here !== null && looked < times.length * 8; looked += 1) {
    const after = nextRun(spec, here, timezone);
    if (after !== null && after.getTime() - here.getTime() < MIN_REPEAT_MS) return true;
    here = after;
  }
  return false;
}

type When = { at: string } | { inMinutes: number } | { cron: string; timezone: string };

/** What the user approves. "In 20 minutes" stays that: it counts from their yes, not from when the bot asked. */
export interface RemindPayload {
  tool: 'remind_me';
  botId: string;
  text: string;
  when: When;
}

export const REMIND_REFUSALS = {
  oneTime: `${REFUSAL_PREFIX}No reminder was set: give exactly one of "at", "in_minutes" and "cron". ${RETRY_NOTE}`,
  noWords: `${REFUSAL_PREFIX}No reminder was set: there is nothing to read in "text". ${RETRY_NOTE}`,
  badTime: `${REFUSAL_PREFIX}No reminder was set: the date and time could not be read. ${RETRY_NOTE} Write it like "2026-03-14T17:00".`,
  inThePast: `${REFUSAL_PREFIX}No reminder was set: that time has already passed.`,
  tooFar: `${REFUSAL_PREFIX}No reminder was set: that is more than a year away. ${RETRY_NOTE} Check the year.`,
  tooOften: `${REFUSAL_PREFIX}No reminder was set: it would come more often than every 15 minutes. ${RETRY_NOTE} Ask the user for a time between two of them that is longer.`,
  tooMany: `${REFUSAL_PREFIX}No reminder was set: ${MAX_WAITING_REMINDERS} are waiting already. Tell the user that they can delete some on the Scheduled tasks page.`,
  notForThisRun: `${REFUSAL_PREFIX}A reminder can only be set in a conversation with the user, not by a helper or by a scheduled run. This will not change if you try again. Put what the user should think of in your reply instead.`,
} as const;

type Prepared = { ok: true; payload: RemindPayload; next: Date } | { ok: false; output: ToolOutput };

const refused = (text: string, status: NonNullable<ToolOutput['status']>, summary: string): Prepared => ({ ok: false, output: { ok: false, status, modelText: text, summary } });

function prepare(args: Args, ctx: ToolRunContext): Prepared {
  // Offered only to a chat with the user; checked again here because the offer and the call are different moments.
  if (ctx.unattended || ctx.depth > 0 || !WITH_THE_USER.has(ctx.runKind)) return refused(REMIND_REFUSALS.notForThisRun, 'policy_refused', 'No reminder: only a conversation with the user can set one');
  let available = false;
  try {
    available = ctx.services.scheduler.status().available;
  } catch {
    // Not available, then.
  }
  if (!available) return refused(refusalText('schedulerUnavailable'), 'policy_refused', 'No reminder: scheduling is not available');

  // As it will be kept: the owner says yes to the very words they will be shown.
  const text = reminderText(args.text);
  if (text === '') return refused(REMIND_REFUSALS.noWords, 'invalid_args', 'No reminder: it had no words');
  const ready = (when: When, next: Date): Prepared => ({ ok: true, payload: { tool: 'remind_me', botId: ctx.botId, text, when }, next });
  const now = ctx.services.now();
  const at = args.at !== undefined && args.at !== '' ? args.at : undefined;
  const cron = args.cron !== undefined && args.cron !== '' ? args.cron : undefined;
  if ([at, args.in_minutes, cron].filter((given) => given !== undefined).length !== 1) return refused(REMIND_REFUSALS.oneTime, 'invalid_args', 'No reminder: give one time');

  if (args.in_minutes !== undefined) return ready({ inMinutes: args.in_minutes }, new Date(now.getTime() + args.in_minutes * 60_000));
  if (at !== undefined) {
    // Without an offset it is the time on this computer's clock, by the language's own rule; a day alone would be midnight in Greenwich.
    const time = /T\d{2}:\d{2}/.test(at) ? Date.parse(at) : Number.NaN;
    if (!Number.isFinite(time)) return refused(REMIND_REFUSALS.badTime, 'invalid_args', 'No reminder: the time could not be read');
    const clock = formatInZone(now, localTimezone());
    if (time <= now.getTime()) return refused(`${REMIND_REFUSALS.inThePast} It is ${clock} now. ${RETRY_NOTE} Send a time in the future; if the user meant tomorrow, use tomorrow.`, 'invalid_args', 'No reminder: the time has passed');
    if (time - now.getTime() > MAX_MINUTES * 60_000) return refused(`${REMIND_REFUSALS.tooFar} It is ${clock} now.`, 'invalid_args', 'No reminder: more than a year away');
    return ready({ at: new Date(time).toISOString() }, new Date(time));
  }
  const timezone = localTimezone();
  try {
    if (!isValidTimezone(timezone)) throw new CronError('The time zone of this computer is not known.');
    const spec = parseCron(cron as string);
    const first = nextRun(spec, now, timezone);
    if (first === null) throw new CronError('That schedule never comes round (for example the 30th of February).');
    if (tooOften(spec, first, timezone)) return refused(REMIND_REFUSALS.tooOften, 'invalid_args', 'No reminder: it would come too often');
    return ready({ cron: cron as string, timezone }, first);
  } catch (err) {
    const why = err instanceof CronError ? err.message : 'The schedule could not be read.';
    return refused(`${REFUSAL_PREFIX}No reminder was set. ${why} ${RETRY_NOTE} Correct the schedule and send the call again.`, 'invalid_args', 'No reminder: the schedule could not be read');
  }
}

const words = (payload: RemindPayload, next: Date): string => {
  const zone = localTimezone();
  if ('cron' in payload.when) return `repeating, next on ${formatInZone(next, zone)}`;
  return `on ${formatInZone(next, zone)}${'inMinutes' in payload.when ? ` (in ${payload.when.inMinutes} minute${payload.when.inMinutes === 1 ? '' : 's'})` : ''}`;
};

/**
 * "Remind me at five to call Ada." The words go to the owner when the time
 * comes, as they stand, by the app itself: no bot runs then and no model is
 * asked. Saying yes to it is saying yes to a sentence on the owner's own
 * screen, so it can be allowed for good.
 */
export const remindTool: ToolSpec<Args> = {
  name: 'remind_me',
  description:
    'Reminds the user of something at a time, once or repeatedly. The app shows them your words then, and sends them to their phone if they set that up. Use it when the user says "remind me". For work a bot should do at a time, this is the wrong tool: a reminder does nothing but show its words.',
  category: 'schedule',
  effect: 'write',
  schema: Args,
  timeoutMs: 10_000,
  maxInputBytes: 8192,
  maxOutputBytes: 4096,
  network: 'none',
  contentKind: 'other',
  available: (offer) => offer.configured.scheduler && !offer.unattended && !offer.chatOnly && offer.depth === 0 && WITH_THE_USER.has(offer.runKind),

  approval(args, ctx): Promise<ApprovalDescriptor | null> {
    const prepared = prepare(args, ctx);
    if (!prepared.ok) return Promise.reject(new RefusedBeforeAsking(prepared.output));
    return Promise.resolve({
      kind: 'tool-call',
      action: 'schedule',
      ruleKey: 'tool:remind_me',
      summary: `Remind you ${words(prepared.payload, prepared.next)}: ${reminderName(prepared.payload.text)}`,
      payload: prepared.payload,
      reason: 'The bot wants to set a reminder for you. When the time comes the app shows you these words and does nothing else. If you send your reminders to Discord or Telegram, the words go there too. Reminders come only while the app is open; one that came due while it was closed is shown when it is back.',
      alwaysAllowOffered: true,
    });
  },

  async run(args, ctx): Promise<ToolOutput> {
    const prepared = prepare(args, ctx);
    if (!prepared.ok) return prepared.output;
    const { payload, next } = prepared;
    const trigger: RoutineTrigger = 'cron' in payload.when ? { kind: 'cron', expression: payload.when.cron, timezone: payload.when.timezone } : { kind: 'once', at: next.toISOString() };
    try {
      const waiting = (await ctx.services.scheduler.list()).filter((routine) => routine.remind !== undefined && routine.enabled).length;
      if (waiting >= MAX_WAITING_REMINDERS) return { ok: false, status: 'policy_refused', modelText: REMIND_REFUSALS.tooMany, summary: 'No reminder: too many are waiting' };
      await ctx.services.scheduler.save(
        Routine.parse({
          id: `routine-${randomUUID()}`,
          botId: payload.botId,
          name: reminderName(payload.text),
          enabled: true,
          trigger,
          prompt: payload.text,
          remind: 'bot',
        }),
      );
    } catch (err) {
      const why = err instanceof CronError ? ` ${err.message}` : '';
      return { ok: false, status: 'error', modelText: statusLine(false, `the reminder could not be saved.${why}`), summary: 'The reminder could not be saved' };
    }
    const summary = `Reminder set, ${words(payload, next)}: ${reminderName(payload.text)}`;
    return { ok: true, modelText: [statusLine(true, summary), 'Tell the user the time in a few words. You cannot change or cancel it, and another one does not replace it: for that the user opens the Scheduled tasks page.'].join('\n'), summary, ui: { kind: 'text', text: summary } };
  },
};
