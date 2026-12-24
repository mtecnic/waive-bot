import { z } from 'zod';
import { BotId, ModelRef } from './ids';

/**
 * Contract for the messaging gateway: the platforms a bot can be reached on,
 * who may talk to it there and what they may make it do. No token ever
 * appears in these types: tokens live in the vault only.
 *
 * Everything that arrives through a gateway is untrusted input. A sender can
 * be given more than plain chat only by the owner, in the app's own window,
 * and only after the per-platform `allowTools` switch was turned on.
 */
export const GatewayPlatform = z.enum(['discord', 'telegram', 'slack']);
export type GatewayPlatform = z.infer<typeof GatewayPlatform>;

/**
 * What a sender or a channel may make the bot do. 'chat': talk only, no tool
 * is offered. 'read': tools that change nothing. 'act': the tools named in
 * the policy, each still subject to the bot's own approval rules.
 */
export const GatewayTier = z.enum(['chat', 'read', 'act']);
export type GatewayTier = z.infer<typeof GatewayTier>;

export const GatewayToolPolicy = z.object({
  tier: GatewayTier.default('chat'),
  /** The bot that answers here. Unset means the platform's bot, then the default bot. */
  botId: BotId.optional(),
  /** Narrows the answering bot's allowlist. Can never widen it. */
  tools: z.array(z.string().min(1).max(64)).max(50).default([]),
});
export type GatewayToolPolicy = z.infer<typeof GatewayToolPolicy>;

const GatewayPeerId = z.string().min(1).max(64);

export const GatewayChannelRule = z.object({
  channelId: GatewayPeerId,
  /** The channel's name as it was when added. Shown, never used to decide anything. */
  label: z.string().max(100).optional(),
  policy: GatewayToolPolicy.prefault({}),
});
export type GatewayChannelRule = z.infer<typeof GatewayChannelRule>;

export const GatewaySender = z.object({
  userId: GatewayPeerId,
  /** The person's display name when approved. Chosen by them: shown, never used to decide anything. */
  name: z.string().max(100),
  policy: GatewayToolPolicy.prefault({}),
  /** ISO 8601. */
  approvedAt: z.string().max(64),
});
export type GatewaySender = z.infer<typeof GatewaySender>;

/** How many messages of a conversation are kept when the owner has not chosen a number. */
export const GATEWAY_KEEP_MESSAGES_DEFAULT = 20;
export const GATEWAY_KEEP_MESSAGES_MIN = 2;
export const GATEWAY_KEEP_MESSAGES_MAX = 40;
export const GATEWAY_INSTRUCTION_MAX = 1000;

/**
 * 'nothing': the bot is told nothing from this computer. 'bot-memory': the
 * answering bot's saved memory is read into the prompt (never written from
 * a platform). 'memory-and-latest-chat': as before, and the owner alone, in
 * a direct message, also gets a short recap of their latest chat in the app.
 */
export const GatewayKnows = z.enum(['nothing', 'bot-memory', 'memory-and-latest-chat']);
export type GatewayKnows = z.infer<typeof GatewayKnows>;

/** 'direct': direct messages, mentions and the command. 'all-in-channels': also every message in the places the owner ticked. */
export const GatewayAnswers = z.enum(['direct', 'all-in-channels']);
export type GatewayAnswers = z.infer<typeof GatewayAnswers>;

export const GatewayBehaviourPreset = z.enum(['custom', 'just-me', 'approved-people', 'public']);
export type GatewayBehaviourPreset = z.infer<typeof GatewayBehaviourPreset>;

export const GatewayConversations = z.object({
  /** 'channel': one conversation per place. 'person': in a shared place each person has a conversation of their own. */
  scope: z.enum(['channel', 'person']).default('channel'),
  /** How many messages of a conversation are sent back to the model. */
  keepMessages: z.number().int().min(GATEWAY_KEEP_MESSAGES_MIN).max(GATEWAY_KEEP_MESSAGES_MAX).default(GATEWAY_KEEP_MESSAGES_DEFAULT),
  /** Keep conversations in a file on this computer so that closing the app does not end them. */
  remember: z.boolean().default(false),
});
export type GatewayConversations = z.infer<typeof GatewayConversations>;

/**
 * How the bot behaves on one platform. The defaults are what the bot did
 * before these settings existed: it knows nothing from this computer,
 * answers when spoken to, keeps one conversation per place in memory only,
 * and has no extra instruction.
 *
 * None of this can widen what a sender may make the bot do: tiers and tools
 * are decided elsewhere (gateway/policy.ts) and are not read from here.
 */
export const GatewayBehaviour = z.object({
  /** Which preset the owner picked last. A label for the page: the fields below are what decides. */
  preset: GatewayBehaviourPreset.default('custom'),
  knows: GatewayKnows.default('nothing'),
  answers: GatewayAnswers.default('direct'),
  conversations: GatewayConversations.prefault({}),
  /** The owner's own instruction for this platform, added to the bot's rules there. */
  instruction: z.string().max(GATEWAY_INSTRUCTION_MAX).optional(),
  replyLength: z.enum(['normal', 'short']).default('normal'),
});
export type GatewayBehaviour = z.infer<typeof GatewayBehaviour>;

/** The fields each preset sets. Everything it does not name (how many messages are kept, the instruction) stays as it was. */
const PRESET_FIELDS: Record<Exclude<GatewayBehaviourPreset, 'custom'>, { knows: GatewayKnows; scope: GatewayConversations['scope']; remember: boolean; replyLength: GatewayBehaviour['replyLength'] }> = {
  'just-me': { knows: 'memory-and-latest-chat', scope: 'channel', remember: true, replyLength: 'normal' },
  'approved-people': { knows: 'bot-memory', scope: 'channel', remember: true, replyLength: 'normal' },
  public: { knows: 'nothing', scope: 'person', remember: false, replyLength: 'short' },
};

/**
 * The behaviour after the owner picks a preset. Every preset answers when
 * spoken to ('direct'). No preset touches tools: whether anyone may use
 * them is the owner's separate switch, and it is never changed from here.
 */
export function applyBehaviourPreset(current: GatewayBehaviour, preset: GatewayBehaviourPreset): GatewayBehaviour {
  if (preset === 'custom') return { ...current, preset: 'custom' };
  const fields = PRESET_FIELDS[preset];
  return {
    ...current,
    preset,
    knows: fields.knows,
    answers: 'direct',
    conversations: { ...current.conversations, scope: fields.scope, remember: fields.remember },
    replyLength: fields.replyLength,
  };
}

/** The behaviour after the owner changes one setting by hand: it is then their own mix, so the preset label goes. */
export function editBehaviour(current: GatewayBehaviour, change: Partial<Omit<GatewayBehaviour, 'preset' | 'conversations'>> & { conversations?: Partial<GatewayConversations> }): GatewayBehaviour {
  const { conversations, ...rest } = change;
  const next: GatewayBehaviour = { ...current, ...rest, conversations: { ...current.conversations, ...conversations }, preset: 'custom' };
  // An emptied instruction is no instruction.
  if (next.instruction !== undefined && next.instruction.trim() === '') delete next.instruction;
  return next;
}

/** A fresh default behaviour; a function so callers never share one mutable object. */
export function defaultBehaviour(): GatewayBehaviour {
  return GatewayBehaviour.parse({});
}

/**
 * What a turn on a platform may be told from this computer. Decided from the
 * owner's settings and the envelope of the message only (who sent it, and
 * whether it came in a direct message): never from its text.
 *
 * The rules, in one place so they cannot drift apart:
 * - nothing unless the owner chose it for this platform;
 * - the "about you" notes only for the person the owner marked as themselves,
 *   and only in a direct message with them;
 * - the recap of a chat in the app under exactly the same condition, and
 *   only when the owner chose it;
 * - a marked owner counts only while they are still on the approved list.
 */
export interface GatewayKnowledge {
  botMemory: boolean;
  aboutOwner: boolean;
  latestChat: boolean;
}

export function gatewayKnowledge(input: {
  behaviour: Pick<GatewayBehaviour, 'knows'>;
  ownerUserId: string | undefined;
  /** People the owner's settings list as approved. */
  approved: readonly string[];
  senderId: string;
  /** A direct message (or a command typed in one). */
  direct: boolean;
  /** Several people can read the conversation. */
  shared: boolean;
}): GatewayKnowledge {
  const { knows } = input.behaviour;
  if (knows === 'nothing') return { botMemory: false, aboutOwner: false, latestChat: false };
  const ownerDm = input.direct && !input.shared && input.ownerUserId !== undefined && input.ownerUserId !== '' && input.senderId === input.ownerUserId && input.approved.includes(input.senderId);
  return { botMemory: true, aboutOwner: ownerDm, latestChat: ownerDm && knows === 'memory-and-latest-chat' };
}

/** The bot token is deliberately not here: it lives in the vault only. */
export const TelegramSettings = z.object({
  enabled: z.boolean().default(false),
  /** The owner's explicit switch. While false every sender and chat is chat-only, whatever its policy says. */
  allowTools: z.boolean().default(false),
  botUserId: GatewayPeerId.optional(),
  botName: z.string().max(100).optional(),
  /** Group chats the bot may answer in. Empty means none. */
  chats: z.array(GatewayChannelRule).max(100).default([]),
  /** People whose direct messages are answered (approved pairings). */
  senders: z.array(GatewaySender).max(200).default([]),
  respondInGroups: z.boolean().default(false),
  respondToDms: z.boolean().default(true),
  /** Model the bot answers with; roles.main when unset. */
  model: ModelRef.optional(),
  /** The bot that answers on Telegram. Unset means the default bot. */
  botId: BotId.optional(),
  /** The approved person the owner marked as themselves ("This is me"). Decides who may be told about the owner. */
  ownerUserId: GatewayPeerId.optional(),
  /**
   * "Send approval requests from all my bots to my Telegram": when any bot of the app needs the owner's OK, a short
   * form of the request goes to the marked account's private chat with the bot, with buttons that answer it
   * (shared/telegramDm.ts). Off unless the owner switches it on, and it says nothing about Discord's own switch.
   */
  approvalsInDm: z.boolean().default(false),
  behaviour: GatewayBehaviour.prefault({}),
});
export type TelegramSettings = z.infer<typeof TelegramSettings>;

/** Neither the bot token nor the app-level token is here: both live in the vault only. */
export const SlackSettings = z.object({
  enabled: z.boolean().default(false),
  /** The owner's explicit switch. While false every sender and channel is chat-only, whatever its policy says. */
  allowTools: z.boolean().default(false),
  teamId: GatewayPeerId.optional(),
  teamName: z.string().max(100).optional(),
  botUserId: GatewayPeerId.optional(),
  botName: z.string().max(100).optional(),
  channels: z.array(GatewayChannelRule).max(100).default([]),
  senders: z.array(GatewaySender).max(200).default([]),
  respondToMentions: z.boolean().default(true),
  respondToDms: z.boolean().default(true),
  model: ModelRef.optional(),
  /** The bot that answers on Slack. Unset means the default bot. */
  botId: BotId.optional(),
  /** The approved person the owner marked as themselves ("This is me"). Decides who may be told about the owner. */
  ownerUserId: GatewayPeerId.optional(),
  behaviour: GatewayBehaviour.prefault({}),
});
export type SlackSettings = z.infer<typeof SlackSettings>;

/** Someone who messaged the bot directly and is waiting for the owner to approve them. */
export interface GatewayPairing {
  platform: GatewayPlatform;
  code: string;
  userId: string;
  userName: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface GatewayStatus {
  platform: GatewayPlatform;
  state: 'off' | 'connecting' | 'online' | 'error';
  botName?: string;
  /** Plain-language reason when state is 'error'. */
  error?: string;
  /** Link the owner opens to add the bot somewhere, where the platform has one. */
  inviteUrl?: string;
  /** Places the bot can see. `group` is the server or workspace a channel belongs to. */
  channels: { id: string; name: string; group?: string }[];
  pendingPairings: GatewayPairing[];
}

export interface GatewayTokenCheck {
  ok: boolean;
  botName?: string;
  botUserId?: string;
  /** Slack: the workspace the tokens belong to. */
  teamId?: string;
  teamName?: string;
  /** Plain-language reason when ok is false. */
  error?: string;
}

/** Telegram: digits, a colon and the secret part. The bound only rejects obvious junk. */
export const TelegramToken = z.string().trim().regex(/^\d{6,12}:[A-Za-z0-9_-]{30,50}$/);
/** Slack bot token (used for the Web API). */
export const SlackBotToken = z.string().trim().regex(/^xoxb-[A-Za-z0-9-]{10,250}$/);
/** Slack app-level token (opens the Socket Mode connection). */
export const SlackAppToken = z.string().trim().regex(/^xapp-[A-Za-z0-9-]{10,250}$/);

/**
 * What the owner pastes to connect a platform. `app` is Slack's second
 * token. Checked per platform (see gatewayTokensValid): the shape here only
 * bounds the strings.
 */
export const GatewayTokens = z.object({
  bot: z.string().trim().min(1).max(256),
  app: z.string().trim().min(1).max(256).optional(),
});
export type GatewayTokens = z.infer<typeof GatewayTokens>;

/** Whether these look like the tokens of that platform. Says nothing about whether the service accepts them. */
export function gatewayTokensValid(platform: GatewayPlatform, tokens: GatewayTokens): boolean {
  if (platform === 'telegram') return TelegramToken.safeParse(tokens.bot).success && tokens.app === undefined;
  if (platform === 'slack') return SlackBotToken.safeParse(tokens.bot).success && SlackAppToken.safeParse(tokens.app).success;
  // Discord bot tokens are three dot-separated base64url parts.
  return /^[A-Za-z0-9._-]{20,256}$/.test(tokens.bot) && tokens.app === undefined;
}

/** Where each platform's token may be sent. Also the origin its vault entry is bound to. */
export const TELEGRAM_ORIGIN = 'https://api.telegram.org';
export const SLACK_ORIGIN = 'https://slack.com';

/** A fresh "not connected" status; a function so callers never share one mutable object. */
export function gatewayOff(platform: GatewayPlatform): GatewayStatus {
  return { platform, state: 'off', channels: [], pendingPairings: [] };
}

/**
 * The policy that really applies: chat-only unless the owner turned the
 * platform's switch on. One function, so the host that offers tools and the
 * page that describes them can never disagree.
 */
export function gatedPolicy(allowTools: boolean, policy: GatewayToolPolicy | undefined): GatewayToolPolicy {
  if (policy === undefined) return { tier: 'chat', tools: [] };
  if (!allowTools || policy.tier === 'chat') return { tier: 'chat', tools: [], ...(policy.botId !== undefined ? { botId: policy.botId } : {}) };
  return policy;
}
