import { DISCORD_APPROVAL_TEXT } from '../../../shared/discordApprovals';
import type { DiscordApprovalVerdict, NotPosted } from '../../../shared/discordApprovals';
import { RESULT_KEEP_MS } from '../../../shared/discordResults';
import type { DiscordResultPosted } from '../../../shared/discordResults';
import { isTelegramApprovalData } from '../../../shared/telegramDm';
import type { TelegramApprovalButton, TelegramApprovalEdit, TelegramApprovalPost, TelegramApprovalPosted, TelegramApprovalPress, TelegramResultPost, TelegramText } from '../../../shared/telegramDm';
import type { GatewayAdapterContext } from '../types';
import { TelegramError } from './api';
import type { TelegramApi } from './api';

/**
 * The owner's own private chat with their bot: requests with buttons that answer them, results of scheduled tasks
 * and reminders. All of it is decided in the main process, which hands over an account and a finished text; this
 * posts it, says what became of it, and reports a pressed button as Telegram described it. Nothing a bot or a
 * person writes comes this way, and nothing here is shown to a model.
 */
export interface OwnerDmOptions {
  /** Hands a pressed button to the main process. Without it Telegram is not asked for pressed buttons at all. */
  onApprovalPress?(press: TelegramApprovalPress): Promise<DiscordApprovalVerdict>;
  /** Looked at in the moment of posting a result: may this account be sent one, by the settings as they are now? Absent means no. */
  mayPostResult?(ownerUserId: string): boolean;
  /** The same for a request to answer, for which the owner has a switch of its own. */
  maySendRequest?(ownerUserId: string): boolean;
}

export interface OwnerDm {
  postApproval(message: TelegramApprovalPost): Promise<TelegramApprovalPosted>;
  /** Takes the buttons off one of the bot's messages and, with `content`, replaces its text. False when it was not done. */
  editApproval(edit: TelegramApprovalEdit): Promise<boolean>;
  postResult(message: TelegramResultPost): Promise<DiscordResultPosted>;
}

/** The connection as it stands. */
export interface Connection {
  ctx: GatewayAdapterContext;
  api: TelegramApi;
  /** Telegram answered the last question for new messages. */
  online: boolean;
}

const BUTTONS_IN_A_ROW = 2;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function idOf(value: unknown): string | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : null;
}

const NO_PREVIEW = { link_preview_options: { is_disabled: true } };
/** `entities` instead of `parse_mode`: the text is shown character for character, and what is bold or quoted is said by position. */
const written = ({ text, entities }: TelegramText): Record<string, unknown> => ({ text, entities, ...NO_PREVIEW });

function keyboard(buttons: readonly TelegramApprovalButton[]): Record<string, unknown> {
  const keys = buttons.map(({ label, style, data }) => ({ text: label, callback_data: data, ...(style !== 'secondary' ? { style } : {}) }));
  const rows = [];
  for (let at = 0; at < keys.length; at += BUTTONS_IN_A_ROW) rows.push(keys.slice(at, at + BUTTONS_IN_A_ROW));
  return { reply_markup: { inline_keyboard: rows } };
}
/** The documentation does not say in words that an empty keyboard takes the buttons away; nothing else in it could. */
const NO_BUTTONS = { reply_markup: { inline_keyboard: [] } };

/** Whether the message Telegram says it stored is in the private chat with this one person. */
function whereSent(sent: unknown, ownerUserId: string): TelegramApprovalPosted {
  const message = asRecord(sent);
  const chat = asRecord(message?.chat);
  const messageId = idOf(message?.message_id);
  // Anything else is a message somewhere that nothing here can answer or bring up to date.
  return chat?.type === 'private' && idOf(chat.id) === ownerUserId && messageId !== null ? { ok: true, channelId: ownerUserId, messageId } : { ok: false, why: 'unknown' };
}

/**
 * A pressed button (an update of type `callback_query`). It is handed on exactly as Telegram described it: who
 * pressed, in which chat, on which message, which button. This code decides nothing and is told nothing about the
 * request; it hears back only whether to tell the presser one of two fixed sentences, which only they can see.
 *
 * Every press is answered, whatever it was and whatever became of it: Telegram's apps show a waiting circle on the
 * button until then. The button's data is never logged and never kept.
 */
export async function relayPress(connection: Connection, query: Record<string, unknown>, options: OwnerDmOptions, current: () => boolean): Promise<void> {
  const { api, ctx } = connection;
  const queryId = typeof query.id === 'string' && query.id !== '' ? query.id : null;
  if (queryId === null) return;
  const from = asRecord(query.from);
  const message = asRecord(query.message);
  const chat = asRecord(message?.chat);
  const userId = idOf(from?.id);
  // An old message comes without its text, and still with its number and its chat.
  const messageId = idOf(message?.message_id);
  const chatId = idOf(chat?.id);
  const { data } = query;
  let verdict: DiscordApprovalVerdict = 'ignored';
  if (options.onApprovalPress !== undefined && from?.is_bot !== true && userId !== null && messageId !== null && chatId !== null && typeof chat?.type === 'string' && typeof data === 'string' && isTelegramApprovalData(data)) {
    try {
      verdict = await options.onApprovalPress({ userId, chatId, chatType: chat.type.slice(0, 40), messageId, data });
    } catch {
      // No answer is "say nothing": the press changed nothing.
      if (current()) ctx.log('telegram could not hand on a pressed button');
    }
  }
  if (!current()) return;
  const words = verdict === 'not-yours' ? DISCORD_APPROVAL_TEXT.notYours : verdict === 'in-app' ? DISCORD_APPROVAL_TEXT.inApp : null;
  try {
    await api.call('answerCallbackQuery', { callback_query_id: queryId, ...(words !== null ? { text: words, show_alert: true } : {}) }, { obeyRateLimit: true });
  } catch (err) {
    // One that waited while the app was closed is too old to be answered, and then nobody looks at a waiting circle either.
    if (current()) ctx.log(`telegram could not answer a pressed button (${err instanceof TelegramError ? err.kind : 'unknown'})`);
  }
}

export function createOwnerDm(options: OwnerDmOptions, connected: () => Connection | null): OwnerDm {
  /** An error here is one of the client's own sentences, and the message itself is never logged. */
  const failed = (mine: Connection, what: string, err: unknown): Pick<TelegramError, 'kind' | 'retryAfterMs'> => {
    const known = err instanceof TelegramError ? err : { kind: 'network' as const, retryAfterMs: undefined };
    if (connected() === mine) mine.ctx.log(`telegram could not ${what} (${known.kind})`);
    return known;
  };

  /**
   * Posts one message into the private chat with one account: now, or not at all. Only while updates arrive: a message
   * whose buttons nobody would hear is worse than none. The main process looked before it handed this over; the owner
   * may have paused the bots, moved the mark, switched this off or disconnected the bot since.
   */
  const post = async <T extends { ok: boolean }>(ownerUserId: string, what: string, may: ((ownerUserId: string) => boolean) | undefined, body: Record<string, unknown>, sent: (answer: unknown) => T): Promise<T | NotPosted> => {
    const mine = connected();
    if (mine === null || !mine.online || may?.(ownerUserId) !== true) return { ok: false, why: 'later' };
    try {
      return sent(await mine.api.call('sendMessage', { chat_id: Number(ownerUserId), ...body }));
    } catch (err) {
      const { kind, retryAfterMs } = failed(mine, `send ${what}`, err);
      // Told to slow down: Telegram did not take it. Longer than a day is as good as never: by then the main process has let go of the message.
      if (kind === 'rate_limit') return { ok: false, why: 'later', ...(retryAfterMs !== undefined ? { waitMs: Math.min(retryAfterMs, RESULT_KEEP_MS) } : {}) };
      // A broken connection or a fault on their side: it may have been posted. Anything else is a no (403: the owner blocked the bot).
      return { ok: false, why: kind === 'network' || kind === 'server' ? 'unknown' : 'refused' };
    }
  };

  return {
    postApproval: ({ ownerUserId, content, buttons }) =>
      post<TelegramApprovalPosted>(ownerUserId, 'an approval message', options.maySendRequest, { ...written(content), ...(buttons.length > 0 ? keyboard(buttons) : {}) }, (sent) => whereSent(sent, ownerUserId)),

    async editApproval({ channelId, messageId, content }) {
      const mine = connected();
      if (mine === null) return false;
      const message = { chat_id: Number(channelId), message_id: Number(messageId), ...NO_BUTTONS };
      try {
        if (content === undefined) await mine.api.call('editMessageReplyMarkup', message, { obeyRateLimit: true });
        else await mine.api.call('editMessageText', { ...message, ...written(content) }, { obeyRateLimit: true });
        return true;
      } catch (err) {
        // Telegram refuses an edit that changes nothing; the message already says what it should.
        if (err instanceof TelegramError && err.kind === 'bad_request' && /not modified/i.test(err.message)) return true;
        failed(mine, 'update an approval message', err);
        return false;
      }
    },

    postResult: ({ ownerUserId, content }) => post<DiscordResultPosted>(ownerUserId, 'a result', options.mayPostResult, written(content), () => ({ ok: true })),
  };
}
