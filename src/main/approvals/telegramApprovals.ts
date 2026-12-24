import { OWNER_PLACES } from '../../shared/ownerPlaces';
import { TelegramApprovalPress, parseTelegramApprovalData, telegramApprovalData } from '../../shared/telegramDm';
import type { TelegramApprovalEdit, TelegramApprovalPost, TelegramApprovalPosted } from '../../shared/telegramDm';
import { OwnerApprovals } from './ownerApprovals';
import type { AnswerableInbox, ApprovalPlace, OwnerApprovalsDeps } from './ownerApprovals';
import { TELEGRAM_STYLE, telegramText } from './telegramWords';

/**
 * Answering a bot's request from the owner's own private chat with their bot on Telegram: what is Telegram's own
 * about it. The rest, and every rule, is in ownerApprovals.ts.
 *
 * A button has room for 64 bytes, so it carries the code and no request's id, and the request is found by the code.
 * In a private chat the chat's number is the person's, so the owner's conversation is known before anything was
 * posted in it, and a press in a chat with another number is not one in the owner's own chat.
 *
 * Telegram keeps a press for up to a day while the app is closed. It then arrives after a restart, when the code it
 * carries belongs to nothing here: it answers nothing, and its message loses its buttons.
 */
export const TELEGRAM_APPROVALS: ApprovalPlace = {
  id: 'telegram',
  who: OWNER_PLACES['telegram-dm'],
  style: TELEGRAM_STYLE,
  settings: ({ integrations: { telegram } }) => ({
    on: telegram.approvalsInDm,
    ownerUserId: telegram.ownerUserId,
    botId: telegram.botId,
    ownerBotId: telegram.senders.find((sender) => sender.userId === telegram.ownerUserId)?.policy.botId,
    botName: telegram.botName,
  }),
  channelOf: (ownerUserId) => ownerUserId,
  data: (answer, _approvalId, code) => telegramApprovalData(answer, code),
  read: (raw) => {
    const parsed = TelegramApprovalPress.safeParse(raw);
    if (!parsed.success) return null;
    const { userId, chatId, chatType, messageId, data } = parsed.data;
    return { userId, channelId: chatId, messageId, direct: chatType === 'private' && chatId === userId, named: parseTelegramApprovalData(data) };
  },
};

export type TelegramApprovalsDeps = Omit<OwnerApprovalsDeps, 'post' | 'edit' | 'inbox' | 'decide'> & {
  /** The inbox, asked for when needed: it is made after this and listens to it. */
  inbox(): AnswerableInbox;
  /** Has the agent host post one message into the private chat with one account. Rejecting counts as not posted. */
  post(message: TelegramApprovalPost): Promise<TelegramApprovalPosted>;
  /** Has the agent host take the buttons off one of the bot's messages. False or rejecting counts as not done. */
  edit(edit: TelegramApprovalEdit): Promise<boolean>;
};

export class TelegramApprovals extends OwnerApprovals {
  constructor(deps: TelegramApprovalsDeps) {
    super(TELEGRAM_APPROVALS, {
      ...deps,
      decide: (id, choice) => deps.inbox().decide(id, choice, 'telegram'),
      post: ({ ownerUserId, content, buttons }) => deps.post({ ownerUserId, content: telegramText(content), buttons }),
      edit: ({ channelId, messageId, content }) => deps.edit({ channelId, messageId, ...(content !== undefined ? { content: telegramText(content) } : {}) }),
    });
  }
}
