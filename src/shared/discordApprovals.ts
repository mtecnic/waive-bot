import { z } from 'zod';

/**
 * Answering a bot's request from the owner's own direct messages on Discord: what travels between the main
 * process, which writes the message, holds the single-use code and decides, and the agent host, which holds the
 * Discord connection and only carries things across.
 *
 * The host is told what to post and where (the direct-message conversation with one account, never a channel).
 * When a button is pressed it reports who pressed, where and which button, and nothing else: it cannot name a
 * request's content, and it decides nothing. Nothing here ever reaches a model.
 */

/** The four answers a message can offer. The learned-trust answer is not among them: it exists in the app only. */
export const DiscordApprovalAnswer = z.enum(['once', 'always', 'task', 'deny']);
export type DiscordApprovalAnswer = z.infer<typeof DiscordApprovalAnswer>;

/** Every button of this feature starts like this, so the host can tell them from anything else at a glance. */
export const DISCORD_APPROVAL_PREFIX = 'wba';
/** How many random bytes the single-use code of one request has (192 bits). */
export const DISCORD_APPROVAL_CODE_BYTES = 24;
/** At most this many requests of the bot have a message with buttons at one time; the rest are counted in one line. */
export const DISCORD_APPROVAL_MAX_OPEN = 5;
/**
 * At most this many approval messages are posted in any one hour, whatever asks. With the limit on open
 * messages this bounds what can land in the owner's direct messages: five with buttons at a time, twenty new
 * ones an hour, and one line that counts the rest and is edited, not sent again.
 */
export const DISCORD_APPROVAL_MAX_PER_HOUR = 20;
/**
 * The part of both limits that requests set in motion by other people may use: requests left for later by a
 * turn that answered somebody else on a messaging platform. Two such messages open at a time and five made in
 * an hour, so that the people the owner gave tools to cannot use up the room the owner's own bots need.
 */
export const DISCORD_APPROVAL_OTHERS_MAX_OPEN = 2;
export const DISCORD_APPROVAL_OTHERS_MAX_PER_HOUR = 5;
/**
 * How many requests of one turn in the owner's own direct messages are waited on. A further request of that
 * turn is left for later, as with nobody there, and the turn says so. With the wait for each (below) this
 * bounds how long one turn can be kept going by asking again and again.
 */
export const OWNER_DM_WAITS_PER_TURN = 3;
/**
 * How long a turn that answers the owner in their own direct messages waits for the owner's answer to one
 * request. The one number for it: the inbox ends the request when it has passed (nobody answered, nothing is
 * done, the turn carries on and says so), and the gateway does not count the wait against the turn's own limit.
 */
export const OWNER_DM_WAIT_MS = 10 * 60 * 1000;
/** Discord's limit for the text of one message (resources/message.mdx, Create Message). */
export const DISCORD_CONTENT_MAX = 2000;
/** Discord's limit for a button's `custom_id` (components/reference.mdx, Button). */
export const DISCORD_CUSTOM_ID_MAX = 100;

/** How a button says which answer it is. The same letters on Telegram (telegramDm.ts). */
export const ANSWER_LETTERS: Record<DiscordApprovalAnswer, string> = { once: 'o', always: 'a', task: 't', deny: 'd' };
export const ANSWER_BY_LETTER: Record<string, DiscordApprovalAnswer> = { o: 'once', a: 'always', t: 'task', d: 'deny' };
/** `wba:<answer>:<request id>:<code>`. The request id is the inbox's own (`ap-` and a UUID); the code is base64url. */
const CUSTOM_ID = /^wba:([oatd]):(ap-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([A-Za-z0-9_-]{22,64})$/;

/** Whether a `custom_id` is one of this feature's at all. The host relays only those. */
export function isDiscordApprovalCustomId(customId: string): boolean {
  return customId.startsWith(`${DISCORD_APPROVAL_PREFIX}:`) && customId.length <= DISCORD_CUSTOM_ID_MAX;
}

export function discordApprovalCustomId(answer: DiscordApprovalAnswer, approvalId: string, code: string): string {
  return `${DISCORD_APPROVAL_PREFIX}:${ANSWER_LETTERS[answer]}:${approvalId}:${code}`;
}

/** The three parts of a button's id, or null when it is not one this app could have made. */
export function parseDiscordApprovalCustomId(customId: string): { answer: DiscordApprovalAnswer; approvalId: string; code: string } | null {
  if (customId.length > DISCORD_CUSTOM_ID_MAX) return null;
  const match = CUSTOM_ID.exec(customId);
  const answer = match === null ? undefined : ANSWER_BY_LETTER[match[1] ?? ''];
  if (match === null || answer === undefined) return null;
  return { answer, approvalId: match[2] ?? '', code: match[3] ?? '' };
}

const Snowflake = z.string().regex(/^\d{5,25}$/);

export const DiscordApprovalButton = z.object({
  label: z.string().min(1).max(80),
  style: z.enum(['primary', 'secondary', 'success', 'danger']),
  customId: z.string().min(1).max(DISCORD_CUSTOM_ID_MAX),
});
export type DiscordApprovalButton = z.infer<typeof DiscordApprovalButton>;

/** main -> host: post one message into the direct-message conversation with this one account. */
export const DiscordApprovalPost = z.object({
  ownerUserId: Snowflake,
  content: z.string().min(1).max(DISCORD_CONTENT_MAX),
  /** One row of buttons at most (Discord allows five in a row). Empty for a message that only says something. */
  buttons: z.array(DiscordApprovalButton).max(5),
});
export type DiscordApprovalPost = z.infer<typeof DiscordApprovalPost>;

/** main -> host: take the buttons off one of the bot's own messages and, when `content` is given, replace its text. */
export const DiscordApprovalEdit = z.object({
  channelId: Snowflake,
  messageId: Snowflake,
  content: z.string().min(1).max(DISCORD_CONTENT_MAX).optional(),
});
export type DiscordApprovalEdit = z.infer<typeof DiscordApprovalEdit>;

/**
 * What the host answers when a message is not known to have been posted. The main process does something else in each case:
 * 'later': nothing was posted, and it may work another time (the bot is not online, the service asked it to slow down
 * for `waitMs`, or the settings the host has do not allow it at this moment);
 * 'refused': nothing was posted, and trying again will not help;
 * 'unknown': it may have been posted (the connection broke before the service answered).
 *
 * The host never waits by itself before it posts: while it did, the owner could pause the bots, move the mark or
 * switch this off, and the message would still go. Whoever waits is the main process, which looks at everything again
 * afterwards.
 */
export const NotPosted = z.object({ ok: z.literal(false), why: z.enum(['later', 'refused', 'unknown']), waitMs: z.number().int().min(0).optional() });
export type NotPosted = z.infer<typeof NotPosted>;

/** What the host answers: where the message is, or why it is not there. Main reads it through this, like everything the host says. */
export const DiscordApprovalPosted = z.union([z.object({ ok: z.literal(true), channelId: Snowflake, messageId: Snowflake }), NotPosted]);
export type DiscordApprovalPosted = z.infer<typeof DiscordApprovalPosted>;

/**
 * host -> main: a button was pressed. Everything in it is what Discord reported for the interaction; the host
 * adds nothing and leaves nothing out. `guild` is true when the press came from a server. `channelType` is the
 * type Discord gave for the channel (1 is a direct message), or null when it gave none.
 */
export const DiscordApprovalPress = z.object({
  userId: Snowflake,
  channelId: Snowflake,
  messageId: Snowflake,
  guild: z.boolean(),
  channelType: z.number().int().min(0).max(100).nullable(),
  customId: z.string().min(1).max(DISCORD_CUSTOM_ID_MAX),
});
export type DiscordApprovalPress = z.infer<typeof DiscordApprovalPress>;

/**
 * main -> host: what to tell the person who pressed, if anything. 'accepted': the answer was taken, and the
 * message is edited by a separate call. 'not-yours' and 'in-app' are each one fixed sentence shown to the
 * presser alone. 'ignored': say nothing. None of them carries anything about the request.
 */
export const DiscordApprovalVerdict = z.enum(['accepted', 'not-yours', 'in-app', 'ignored']);
export type DiscordApprovalVerdict = z.infer<typeof DiscordApprovalVerdict>;

/** The two sentences a presser can be shown. Fixed text, said by the host to that one person. */
export const DISCORD_APPROVAL_TEXT = {
  notYours: 'This is not yours to answer.',
  inApp: 'This request has to be answered in waivebot.',
} as const;
