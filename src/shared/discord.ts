/** Contract between the Discord integration in the agent host and the page. No token ever appears here. */

export interface DiscordChannelSummary {
  id: string;
  name: string;
}

export interface DiscordGuildSummary {
  id: string;
  name: string;
  /** Text channels the bot can see. */
  channels: DiscordChannelSummary[];
}

/** Someone who messaged the bot directly and is waiting for the owner to approve them. */
export interface DiscordPairing {
  code: string;
  userId: string;
  userName: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface DiscordStatus {
  state: 'off' | 'connecting' | 'online' | 'error';
  botName?: string;
  botUserId?: string;
  applicationId?: string;
  /** Link the owner opens to add the bot to a server. */
  inviteUrl?: string;
  /** Plain-language reason when state is 'error'. */
  error?: string;
  guilds: DiscordGuildSummary[];
  pendingPairings: DiscordPairing[];
}

export interface DiscordTokenCheck {
  ok: boolean;
  botName?: string;
  botUserId?: string;
  applicationId?: string;
  inviteUrl?: string;
  /** Plain-language reason when ok is false. */
  error?: string;
}

/** A fresh "not connected" status; a function so callers never share one mutable object. */
export function discordOff(): DiscordStatus {
  return { state: 'off', guilds: [], pendingPairings: [] };
}

/** Where the bot's token may be sent. Also the origin its vault entry is bound to. */
export const DISCORD_ORIGIN = 'https://discord.com';
export const DISCORD_API_BASE = `${DISCORD_ORIGIN}/api/v10`;
/** Where a bot is created; the first step of setup opens it. */
export const DISCORD_DEVELOPER_PORTAL_URL = `${DISCORD_ORIGIN}/developers/applications`;
