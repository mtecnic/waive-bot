import { gatedPolicy } from '../../shared/gateway';
import type { GatewayPlatform, GatewayTier, GatewayToolPolicy } from '../../shared/gateway';
import type { Settings } from '../../shared/settings';
import type { GatewayInbound } from './types';

/**
 * Who is answered on a messaging platform, by which bot and with what. The
 * single place tiers are decided, and a pure function of the owner's
 * settings and the message's envelope (who, where, what kind): the text of
 * the message and the sender's name are never looked at, so nothing typed on
 * a platform can change the answer (SEC6, DC7).
 *
 * Tools are offered only when all of these hold: the platform's `allowTools`
 * switch is on; the sender is a person the owner approved, with a tier above
 * 'chat' and the tool named in their policy; the place (when it is not a
 * direct message) allows that tier too, the lower of the two winning; and
 * the tool is on the answering bot's own allowlist. 'read' keeps only tools
 * that change nothing.
 */

export interface PolicyInput {
  settings: Settings;
  platform: GatewayPlatform;
  inbound: Pick<GatewayInbound, 'kind' | 'sender' | 'conversationId' | 'target'> & Pick<Partial<GatewayInbound>, 'direct'>;
  /** People approved during this run whose approval has not come back through settings yet. */
  pairedNow?: ReadonlySet<string>;
  defaultBotId: string;
  /** The answering bot's allowlist, to narrow against. Empty for a bot that only talks. */
  botTools(botId: string): readonly string[];
  toolEffect(name: string): 'read' | 'write' | undefined;
  /** Whether a bot with this id still exists. Absent means every id is taken as given. */
  botExists?(botId: string): boolean;
}

export interface EffectivePolicy {
  /** False when this sender is not answered here at all. */
  allowed: boolean;
  /** Why not, as a short code for the log: 'not-paired', 'channel-not-allowed', 'dms-off', 'mentions-off', 'bot-sender', 'not-addressed'. */
  reason?: 'not-paired' | 'channel-not-allowed' | 'dms-off' | 'mentions-off' | 'bot-sender' | 'not-addressed';
  botId: string;
  tier: GatewayTier;
  toolNames: string[];
}

const TIER_RANK: Record<GatewayTier, number> = { chat: 0, read: 1, act: 2 };
const CHAT_ONLY: GatewayToolPolicy = { tier: 'chat', tools: [] };

export function lowerTier(a: GatewayTier, b: GatewayTier): GatewayTier {
  return TIER_RANK[a] <= TIER_RANK[b] ? a : b;
}

/** The parts of one platform's settings that decide who is answered, read the same way for all three. */
interface PlatformRules {
  respondToDms: boolean;
  /** Mentions in shared places (servers, groups, channels). */
  respondInPlaces: boolean;
  people: readonly string[];
  places: readonly string[];
  /** The bot the owner chose for the whole platform. */
  botId?: string;
}

function rulesOf(settings: Settings, platform: GatewayPlatform): PlatformRules {
  const integrations = settings.integrations;
  if (platform === 'discord') {
    const d = integrations.discord;
    return { respondToDms: d.respondToDms, respondInPlaces: d.respondToMentions, people: d.allowedUserIds, places: d.allowedChannelIds, ...(d.botId !== undefined ? { botId: d.botId } : {}) };
  }
  if (platform === 'telegram') {
    const t = integrations.telegram;
    return { respondToDms: t.respondToDms, respondInPlaces: t.respondInGroups, people: t.senders.map((s) => s.userId), places: t.chats.map((c) => c.channelId), ...(t.botId !== undefined ? { botId: t.botId } : {}) };
  }
  const s = integrations.slack;
  return { respondToDms: s.respondToDms, respondInPlaces: s.respondToMentions, people: s.senders.map((p) => p.userId), places: s.channels.map((c) => c.channelId), ...(s.botId !== undefined ? { botId: s.botId } : {}) };
}

/** The people whose direct messages are answered, as settings list them. */
export function approvedPeople(settings: Settings, platform: GatewayPlatform): readonly string[] {
  return rulesOf(settings, platform).people;
}

/** The shared places the owner allowed. */
export function allowedPlaces(settings: Settings, platform: GatewayPlatform): readonly string[] {
  return rulesOf(settings, platform).places;
}

/** The owner's switch and the stored policy for one platform, read the same way for all three. */
export function platformPolicy(settings: Settings, platform: GatewayPlatform, kind: 'sender' | 'channel', id: string): GatewayToolPolicy {
  const integrations = settings.integrations;
  if (platform === 'discord') {
    const d = integrations.discord;
    return gatedPolicy(d.allowTools, kind === 'sender' ? d.userPolicies[id] : d.channelPolicies[id]);
  }
  if (platform === 'telegram') {
    const t = integrations.telegram;
    return gatedPolicy(t.allowTools, kind === 'sender' ? t.senders.find((s) => s.userId === id)?.policy : t.chats.find((c) => c.channelId === id)?.policy);
  }
  const s = integrations.slack;
  return gatedPolicy(s.allowTools, kind === 'sender' ? s.senders.find((p) => p.userId === id)?.policy : s.channels.find((c) => c.channelId === id)?.policy);
}

export function effectivePolicy(input: PolicyInput): EffectivePolicy {
  const { settings, platform, inbound } = input;
  const deny = (reason: NonNullable<EffectivePolicy['reason']>): EffectivePolicy => ({ allowed: false, reason, botId: input.defaultBotId, tier: 'chat', toolNames: [] });
  // Another program's messages are never answered: two bots answering each other never stop.
  if (inbound.sender.isBot) return deny('bot-sender');

  const rules = rulesOf(settings, platform);
  const direct = inbound.kind === 'dm' || inbound.direct === true;
  const inSettings = rules.people.includes(inbound.sender.id);
  const approved = inSettings || input.pairedNow?.has(inbound.sender.id) === true;
  // A thread is allowed when it is ticked itself or sits in a channel that is.
  const placeIds = [inbound.target.threadId, inbound.target.channelId].filter((id): id is string => id !== undefined);

  if (direct) {
    if (!rules.respondToDms) return deny('dms-off');
    if (!approved) return deny('not-paired');
  } else {
    // A message nobody addressed to the bot is answered only when the owner chose that for this platform, and
    // then only in a place on the owner's list, like a mention.
    if (inbound.kind === 'message' && settings.integrations[platform].behaviour.answers !== 'all-in-channels') return deny('not-addressed');
    if (!rules.respondInPlaces) return deny('mentions-off');
    if (!placeIds.some((id) => rules.places.includes(id))) return deny('channel-not-allowed');
  }

  // Only a person the owner's settings list has a policy. Someone approved a moment ago, and anyone who is merely
  // present in an allowed place, is chat-only until the owner says otherwise in the app.
  const senderPolicy = inSettings ? platformPolicy(settings, platform, 'sender', inbound.sender.id) : CHAT_ONLY;
  const placeId = placeIds.find((id) => rules.places.includes(id));
  const placePolicy = direct || placeId === undefined ? undefined : platformPolicy(settings, platform, 'channel', placeId);

  const wanted = (direct ? senderPolicy.botId : (placePolicy?.botId ?? senderPolicy.botId)) ?? rules.botId ?? input.defaultBotId;
  const botId = input.botExists === undefined || input.botExists(wanted) ? wanted : input.defaultBotId;

  let tier = placePolicy === undefined ? senderPolicy.tier : lowerTier(senderPolicy.tier, placePolicy.tier);
  let toolNames: string[] = [];
  if (tier !== 'chat') {
    const onBot = new Set(input.botTools(botId));
    const inPlace = placePolicy !== undefined && placePolicy.tools.length > 0 ? new Set(placePolicy.tools) : null;
    toolNames = [...new Set(senderPolicy.tools)].filter((name) => {
      if (!onBot.has(name)) return false;
      if (inPlace !== null && !inPlace.has(name)) return false;
      const effect = input.toolEffect(name);
      // A name that is not a registered tool is never offered, whatever a list says.
      if (effect === undefined) return false;
      return tier === 'act' || effect === 'read';
    });
    // A tier with nothing to use is plain chat, and is described to the model as such.
    if (toolNames.length === 0) tier = 'chat';
  }
  return { allowed: true, botId, tier, toolNames };
}
