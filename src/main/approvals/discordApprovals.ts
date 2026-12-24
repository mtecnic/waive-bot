import { DiscordApprovalPress, discordApprovalCustomId, parseDiscordApprovalCustomId } from '../../shared/discordApprovals';
import type { DiscordApprovalPost, DiscordApprovalPosted } from '../../shared/discordApprovals';
import { OWNER_PLACES } from '../../shared/ownerPlaces';
import { DISCORD_STYLE } from './discordWords';
import { OwnerApprovals } from './ownerApprovals';
import type { AnswerableInbox, ApprovalPlace, OwnerApprovalsDeps } from './ownerApprovals';

/**
 * Answering a bot's request from the owner's own direct messages on Discord: what is Discord's own about it. The
 * rest, and every rule, is in ownerApprovals.ts.
 *
 * A button carries the request's id and its code. Discord names the owner's direct-message channel when a message is
 * posted there, and not before.
 */
export const DISCORD_APPROVALS: ApprovalPlace = {
  id: 'discord',
  who: OWNER_PLACES['discord-dm'],
  style: DISCORD_STYLE,
  settings: ({ integrations: { discord } }) => ({
    on: discord.approvalsInDm,
    ownerUserId: discord.ownerUserId,
    botId: discord.botId,
    ownerBotId: discord.ownerUserId !== undefined ? discord.userPolicies[discord.ownerUserId]?.botId : undefined,
    botName: discord.botName,
  }),
  channelOf: () => null,
  data: discordApprovalCustomId,
  read: (raw) => {
    const parsed = DiscordApprovalPress.safeParse(raw);
    if (!parsed.success) return null;
    const { userId, channelId, messageId, guild, channelType, customId } = parsed.data;
    // A press from a server is never one in a direct message, whatever kind of channel is named with it.
    return { userId, channelId, messageId, direct: !guild && channelType === 1, named: parseDiscordApprovalCustomId(customId) };
  },
};

export type DiscordApprovalsDeps = Omit<OwnerApprovalsDeps, 'post' | 'inbox' | 'decide'> & {
  /** The inbox, asked for when needed: it is made after this and listens to it. */
  inbox(): AnswerableInbox;
  /** Has the agent host post one message into the direct messages of one account. Rejecting counts as not posted. */
  post(message: DiscordApprovalPost): Promise<DiscordApprovalPosted>;
};

export class DiscordApprovals extends OwnerApprovals {
  constructor(deps: DiscordApprovalsDeps) {
    super(DISCORD_APPROVALS, {
      ...deps,
      decide: (id, choice) => deps.inbox().decide(id, choice, 'discord'),
      post: ({ buttons, ...message }) => deps.post({ ...message, buttons: buttons.map(({ label, style, data }) => ({ label, style, customId: data })) }),
    });
  }
}
