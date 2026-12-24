import type { DiscordSettings } from './settings';

/**
 * Who the owner is on Discord, for everything the app sends to them there: requests to answer
 * (main/approvals/discordApprovals.ts) and results of scheduled tasks (main/results/delivery.ts). One place, so
 * the two cannot come to disagree about it. The main process decides with it; the page uses it to say what is
 * missing. telegramOwner.ts answers the same for Telegram, and ownerPlaces.ts names the two side by side.
 */
export interface DiscordOwner {
  /** The account marked "This is me". */
  userId: string;
  /**
   * What a choice to send something there was made for: this account, through this bot on Discord. A choice made
   * under another key does not count for this one.
   */
  key: string;
}

type Owned = Pick<DiscordSettings, 'enabled' | 'ownerUserId' | 'allowedUserIds' | 'applicationId' | 'botUserId'>;

/** The marked account, or null. The mark counts only on somebody who is still on the approved list. */
export function discordOwner(discord: Owned): DiscordOwner | null {
  const owner = discord.ownerUserId;
  if (owner === undefined || !discord.allowedUserIds.includes(owner)) return null;
  return { userId: owner, key: JSON.stringify([owner, discord.applicationId ?? '', discord.botUserId ?? '']) };
}

/** What stands in the way of sending the owner anything on Discord. */
export type DiscordOwnerProblem = 'not-connected' | 'no-owner';

export function discordOwnerProblem(discord: Owned): DiscordOwnerProblem | null {
  if (!discord.enabled) return 'not-connected';
  return discordOwner(discord) === null ? 'no-owner' : null;
}

/** The same in words for the owner, with what to do about it. */
export const DISCORD_OWNER_NEEDS: Record<DiscordOwnerProblem, string> = {
  'not-connected': 'Discord is not connected. Connect your bot on the Messaging page first.',
  'no-owner': 'waivebot does not know which Discord account is yours. On the Messaging page, under Discord, press “This is me” next to your own name.',
};
