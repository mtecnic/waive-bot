import { z } from 'zod';
import { DISCORD_CONTENT_MAX } from './discordApprovals';

/**
 * The result of a scheduled task in the owner's own direct messages on Discord: what travels between the main
 * process, which decides whether and to whom and writes the text, and the agent host, which holds the Discord
 * connection and only posts. The host is told an account and a text and nothing else: a message like this has no
 * buttons, no files and no other place to go, and there is no field to ask for one.
 */

/** A long result is cut after this many messages; the rest is read in the app. */
export const RESULT_MAX_MESSAGES = 4;
/** At most this many results are sent in any one hour, all tasks together. The rest stay in the app and are counted in one line. */
export const RESULT_MAX_PER_HOUR = 12;
/**
 * Of those, at most this many from tasks that something from outside starts (new mail, a webhook, a new file), all
 * of them together. Somebody who can set such a task off as often as they like must not be able to push the
 * results of the owner's other tasks out of the hour.
 */
export const RESULT_MAX_PER_HOUR_OUTSIDE = 6;
/** Reminders have a limit of their own, so a morning full of results never keeps one back, nor the other way round. */
export const REMINDER_MAX_PER_HOUR = 20;
/** Of those, at most this many that a bot wrote, so that a bot that sets many cannot keep back the ones the owner wrote. */
export const REMINDER_MAX_PER_HOUR_BOT = 15;
/** A result that could not be sent for this long is not sent any more: old news, and it is in the app. */
export const RESULT_KEEP_MS = 24 * 60 * 60 * 1000;

/** main -> host: post one message into the direct-message conversation with this one account. */
export const DiscordResultPost = z.strictObject({
  ownerUserId: z.string().regex(/^\d{5,25}$/),
  content: z.string().min(1).max(DISCORD_CONTENT_MAX),
});
export type DiscordResultPost = z.infer<typeof DiscordResultPost>;

/**
 * What became of it. The main process never sends the same message twice, so it has to know more than "no":
 * 'later': nothing was posted, and it may work another time (the bot is not online, Discord asked it to slow down
 * for `waitMs`, or the message was not wanted any more when its turn came);
 * 'refused': nothing was posted, and trying again will not help;
 * 'unknown': it may have been posted (the connection broke before Discord answered).
 *
 * The host never waits by itself: while it did, the owner could pause the bots or take the choice back, and the
 * message would still go. Whoever waits is the main process, which looks at everything again afterwards.
 */
export const DiscordResultPosted = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), why: z.enum(['later', 'refused', 'unknown']), waitMs: z.number().int().min(0).optional() }),
]);
export type DiscordResultPosted = z.infer<typeof DiscordResultPosted>;
