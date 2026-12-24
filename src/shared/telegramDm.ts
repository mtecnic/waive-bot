import { z } from 'zod';
import { ANSWER_BY_LETTER, ANSWER_LETTERS, DISCORD_APPROVAL_PREFIX } from './discordApprovals';
import type { DiscordApprovalAnswer } from './discordApprovals';

/**
 * What travels between the main process and the agent host for the owner's own private chat with their bot on
 * Telegram: requests to answer, results of scheduled tasks and reminders. The same cut as for Discord
 * (discordApprovals.ts, discordResults.ts): main decides, writes the text and makes the buttons; the host is told an
 * account and a finished message, posts it, and reports a pressed button as Telegram described it.
 *
 * The limits on how many are sent, the four answers, the verdict on a press and what became of a posted result are
 * those of Discord and are read from there.
 */

/** "1-4096 characters after entities parsing" (core.telegram.org/bots/api, sendMessage). */
export const TELEGRAM_CONTENT_MAX = 4096;
/** "Data to be sent in a callback query to the bot when the button is pressed, 1-64 bytes" (InlineKeyboardButton). */
export const TELEGRAM_CALLBACK_DATA_MAX = 64;

/**
 * `wba:<answer>:<code>`. A request's id does not fit beside the code in 64 bytes, so a button names no request: the
 * main process finds it by the code, which is as long as Discord's (24 random bytes, 32 characters).
 */
const DATA = /^wba:([oatd]):([A-Za-z0-9_-]{32})$/;

/** Whether a button's data is one of this feature's at all. The host relays only those. */
export function isTelegramApprovalData(data: string): boolean {
  return data.startsWith(`${DISCORD_APPROVAL_PREFIX}:`) && data.length <= TELEGRAM_CALLBACK_DATA_MAX;
}

export function telegramApprovalData(answer: DiscordApprovalAnswer, code: string): string {
  return `${DISCORD_APPROVAL_PREFIX}:${ANSWER_LETTERS[answer]}:${code}`;
}

export function parseTelegramApprovalData(data: string): { answer: DiscordApprovalAnswer; code: string } | null {
  const match = DATA.exec(data);
  const answer = match === null ? undefined : ANSWER_BY_LETTER[match[1] ?? ''];
  return match === null || answer === undefined ? null : { answer, code: match[2] ?? '' };
}

/** A person's number; in a private chat the chat's number is the same. */
const AccountId = z.string().regex(/^\d{1,16}$/);
/** A chat's number. That of a group is negative. */
const ChatId = z.string().regex(/^-?\d{1,16}$/);
const MessageId = z.string().regex(/^\d{1,16}$/);

/**
 * A text and what is bold, a value or a quotation in it, by position (MessageEntity: offset and length in UTF-16
 * units). Nothing written in the text itself makes formatting or ends it.
 */
export const TelegramText = z
  .object({
    text: z.string().min(1).max(TELEGRAM_CONTENT_MAX),
    entities: z.array(z.object({ type: z.enum(['bold', 'code', 'pre', 'blockquote']), offset: z.number().int().min(0), length: z.number().int().min(1) })).max(50),
  })
  .refine(({ text, entities }) => entities.every((entity) => entity.offset + entity.length <= text.length));
export type TelegramText = z.infer<typeof TelegramText>;

export const TelegramApprovalButton = z.object({
  label: z.string().min(1).max(64),
  style: z.enum(['primary', 'secondary', 'success', 'danger']),
  data: z.string().min(1).max(TELEGRAM_CALLBACK_DATA_MAX),
});
export type TelegramApprovalButton = z.infer<typeof TelegramApprovalButton>;

/** main -> host: post one message into the private chat with this one account. */
export const TelegramApprovalPost = z.object({ ownerUserId: AccountId, content: TelegramText, buttons: z.array(TelegramApprovalButton).max(5) });
export type TelegramApprovalPost = z.infer<typeof TelegramApprovalPost>;

/** main -> host: take the buttons off one of the bot's own messages and, when `content` is given, replace its text. */
export const TelegramApprovalEdit = z.object({ channelId: AccountId, messageId: MessageId, content: TelegramText.optional() });
export type TelegramApprovalEdit = z.infer<typeof TelegramApprovalEdit>;

/** What the host answers: where the message is, or that it was not posted. */
export const TelegramApprovalPosted = z.union([z.object({ ok: z.literal(true), channelId: AccountId, messageId: MessageId }), z.object({ ok: z.literal(false) })]);
export type TelegramApprovalPosted = z.infer<typeof TelegramApprovalPosted>;

/** host -> main: a button was pressed. Everything in it is what Telegram reported for the press. */
export const TelegramApprovalPress = z.object({
  userId: AccountId,
  chatId: ChatId,
  /** The kind of chat Telegram named ("private", "group", ...). */
  chatType: z.string().max(40),
  messageId: MessageId,
  data: z.string().min(1).max(TELEGRAM_CALLBACK_DATA_MAX),
});
export type TelegramApprovalPress = z.infer<typeof TelegramApprovalPress>;

/** main -> host: post one message of a result, or a reminder, into the private chat with this one account. */
export const TelegramResultPost = z.strictObject({ ownerUserId: AccountId, content: TelegramText });
export type TelegramResultPost = z.infer<typeof TelegramResultPost>;
