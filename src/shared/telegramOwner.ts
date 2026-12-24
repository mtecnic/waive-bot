import type { TelegramSettings } from './gateway';
import type { DiscordOwner, DiscordOwnerProblem } from './discordOwner';

/**
 * Who the owner is on Telegram, for everything the app sends to them there. The same three answers as for Discord
 * (discordOwner.ts), and the same rules: the mark "This is me" counts only on somebody who is still on the approved
 * list, and what is chosen for one account and one bot counts for no other.
 */
type Owned = Pick<TelegramSettings, 'enabled' | 'ownerUserId' | 'senders' | 'botUserId'>;

/** A Telegram account is a number of at most 52 bits (core.telegram.org/bots/api, User). In a private chat it is the chat's number too. */
const ACCOUNT = /^\d{1,16}$/;

/** The marked account and what a choice for it is made for: this account, through this bot. Null when there is none. */
export function telegramOwner(telegram: Owned): DiscordOwner | null {
  const owner = telegram.ownerUserId;
  if (owner === undefined || !ACCOUNT.test(owner) || !telegram.senders.some((sender) => sender.userId === owner)) return null;
  return { userId: owner, key: JSON.stringify([owner, telegram.botUserId ?? '']) };
}

export function telegramOwnerProblem(telegram: Owned): DiscordOwnerProblem | null {
  if (!telegram.enabled) return 'not-connected';
  return telegramOwner(telegram) === null ? 'no-owner' : null;
}

export const TELEGRAM_OWNER_NEEDS: Record<DiscordOwnerProblem, string> = {
  'not-connected': 'Telegram is not connected. Connect your bot on the Messaging page first.',
  'no-owner': 'waivebot does not know which Telegram account is yours. On the Messaging page, under Telegram, press “This is me” next to your own name.',
};
