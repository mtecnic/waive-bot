import { z } from 'zod';
import { OpaqueId } from './ids';
import type { OwnerProblem } from './ownerPlaces';

/**
 * Reminders that came due and that the owner has not dealt with yet: what the bar in the window shows. The
 * reminder itself is a scheduled task (`Routine.remind`); this is only that its moment has come.
 */
export const DueReminder = z.object({
  /** The id of the scheduler's run, so the same moment is never shown twice. */
  id: OpaqueId,
  text: z.string().min(1).max(500),
  /** Whose words they are. The bar says so when they are a bot's. */
  by: z.enum(['owner', 'bot']),
  botId: OpaqueId,
  /** The time it was set for, ISO 8601. */
  dueAt: z.string().max(40),
  /** Told clearly later than that, because the app was closed or the bots were paused. */
  late: z.boolean(),
});
export type DueReminder = z.infer<typeof DueReminder>;

/** From this on a reminder is said to be late. The scheduler looks every half minute, so a little is normal. */
export const REMINDER_LATE_MS = 5 * 60_000;
/** "Remind me again in ...": the longest is a week. */
export const MAX_SNOOZE_MINUTES = 7 * 24 * 60;
export const ReminderIdReq = z.strictObject({ id: OpaqueId });
export const ReminderLaterReq = z.strictObject({ id: OpaqueId, minutes: z.number().int().min(1).max(MAX_SNOOZE_MINUTES) });
/** The switch for one of the two places. */
export const RemindersToOwnerReq = z.strictObject({ on: z.boolean() });

/** Whether reminders also go to the owner's direct messages on Discord, or on Telegram, and what is in the way if they cannot. */
export interface RemindersToOwner {
  on: boolean;
  problem: OwnerProblem | null;
}
