import type { DiscordTokenCheck } from '../shared/discord';
import type { GatewayTokenCheck } from '../shared/gateway';
import type { Settings } from '../shared/settings';

type Integrations = Settings['integrations'];

/** A token as the vault has it, before the new one is stored, and the one that connects now. */
export interface TokenPair {
  saved: string | null;
  now: string;
}

/**
 * Whether the bot that connects now is the one the people, the places and the owner's mark in the settings belong to.
 * They are kept only when that is known: the token is the very one that was saved, or both ids are there and equal.
 * An id that is missing on one side says nothing, so it keeps nobody. Settings that came out of a backup never have
 * one (backup/switches.ts): there only the bot's own token brings its people back.
 */
function sameBot(token: TokenPair, saved: string | undefined, now: string | undefined): boolean {
  return (token.saved !== null && token.saved === token.now) || (saved !== undefined && saved === now);
}

/** The Discord section once a checked token is stored. Another bot starts with nobody approved and nowhere to answer: what the owner allowed was allowed for the bot they had then. */
export function connectedDiscord(before: Integrations['discord'], token: TokenPair, check: DiscordTokenCheck): Integrations['discord'] {
  const kept = sameBot(token, before.applicationId, check.applicationId)
    ? before
    : { ...before, allowedUserIds: [], allowedUserNames: {}, allowedChannelIds: [], userPolicies: {}, channelPolicies: {}, allowTools: false, ownerUserId: undefined, approvalsInDm: false, applicationId: undefined, botUserId: undefined, botName: undefined };
  return { ...kept, enabled: true, applicationId: check.applicationId ?? kept.applicationId, botUserId: check.botUserId ?? kept.botUserId, botName: check.botName ?? kept.botName };
}

/** The same for Telegram. */
export function connectedTelegram(before: Integrations['telegram'], token: TokenPair, check: GatewayTokenCheck): Integrations['telegram'] {
  const kept = sameBot(token, before.botUserId, check.botUserId) ? before : { ...before, senders: [], chats: [], allowTools: false, ownerUserId: undefined, approvalsInDm: false, botUserId: undefined, botName: undefined };
  return { ...kept, enabled: true, botUserId: check.botUserId ?? kept.botUserId, botName: check.botName?.slice(0, 100) ?? kept.botName };
}

/** The same for Slack, by its bot token: the app-level token says nothing about which bot it is. */
export function connectedSlack(before: Integrations['slack'], token: TokenPair, check: GatewayTokenCheck): Integrations['slack'] {
  const kept = sameBot(token, before.botUserId, check.botUserId) ? before : { ...before, senders: [], channels: [], allowTools: false, ownerUserId: undefined, botUserId: undefined, botName: undefined, teamId: undefined, teamName: undefined };
  return {
    ...kept,
    enabled: true,
    botUserId: check.botUserId ?? kept.botUserId,
    botName: check.botName?.slice(0, 100) ?? kept.botName,
    // Slack says which workspace the tokens belong to; it is shown to the owner and decides nothing.
    ...(check.teamId !== undefined ? { teamId: check.teamId.slice(0, 64), teamName: check.teamName?.slice(0, 100) } : {}),
  };
}
