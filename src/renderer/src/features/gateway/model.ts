import type { BotDefinition } from '../../../../shared/bots';
import { DEFAULT_BOT_ID } from '../../../../shared/bots';
import { applyBehaviourPreset, editBehaviour, gatedPolicy } from '../../../../shared/gateway';
import type { GatewayBehaviour, GatewayBehaviourPreset, GatewayPlatform, GatewayStatus, GatewayTier, GatewayToolPolicy } from '../../../../shared/gateway';
import type { Settings } from '../../../../shared/settings';

/**
 * The Messaging page's view of settings: the same questions asked of all
 * three platforms, and the edits the page can make. Pure functions, so what
 * the page shows and writes can be tested without a window.
 *
 * The page only ever writes settings. Whether a person is really offered a
 * tool is decided again in the agent host, from these settings, for every
 * message (gateway/policy.ts).
 */

export const PLATFORMS: readonly GatewayPlatform[] = ['discord', 'telegram', 'slack'];
export const TIERS: readonly GatewayTier[] = ['chat', 'read', 'act'];

const CHAT_ONLY: GatewayToolPolicy = { tier: 'chat', tools: [] };

export interface PersonRow {
  userId: string;
  name: string;
  /** The approved person the owner marked as themselves. */
  isOwner: boolean;
  /** As stored. `effective` is what applies today. */
  policy: GatewayToolPolicy;
  effective: GatewayToolPolicy;
}

export interface PlaceRow {
  id: string;
  label: string;
  /** The server or workspace it belongs to, where the platform has one. */
  group?: string;
  allowed: boolean;
  policy: GatewayToolPolicy;
}

export function allowToolsOf(settings: Settings, platform: GatewayPlatform): boolean {
  return settings.integrations[platform].allowTools;
}

export function enabledOf(settings: Settings, platform: GatewayPlatform): boolean {
  return settings.integrations[platform].enabled;
}

export function savedBotName(settings: Settings, platform: GatewayPlatform): string | undefined {
  return settings.integrations[platform].botName;
}

/** People whose direct messages are answered, in the order they were approved. */
export function peopleOf(settings: Settings, platform: GatewayPlatform): PersonRow[] {
  const allowTools = allowToolsOf(settings, platform);
  const owner = settings.integrations[platform].ownerUserId;
  const row = (userId: string, name: string, policy: GatewayToolPolicy | undefined): PersonRow => ({ userId, name, isOwner: owner === userId, policy: policy ?? CHAT_ONLY, effective: gatedPolicy(allowTools, policy) });
  if (platform === 'discord') {
    const d = settings.integrations.discord;
    return d.allowedUserIds.map((id) => row(id, d.allowedUserNames[id] ?? 'Someone you approved earlier', d.userPolicies[id]));
  }
  return settings.integrations[platform].senders.map((s) => row(s.userId, s.name === '' ? s.userId : s.name, s.policy));
}

/**
 * Shared places: the ones the owner allowed, then the others the bot has
 * seen (`seen` comes from the running bot and may be empty).
 */
export function placesOf(settings: Settings, platform: GatewayPlatform, seen: GatewayStatus['channels']): PlaceRow[] {
  const rows: PlaceRow[] = [];
  const known = new Map(seen.map((c) => [c.id, c]));
  if (platform === 'discord') {
    const d = settings.integrations.discord;
    for (const id of d.allowedChannelIds) {
      const live = known.get(id);
      rows.push({ id, label: live !== undefined ? `#${live.name}` : 'A channel you allowed earlier', ...(live?.group !== undefined ? { group: live.group } : {}), allowed: true, policy: d.channelPolicies[id] ?? CHAT_ONLY });
    }
  } else {
    const rules = platform === 'telegram' ? settings.integrations.telegram.chats : settings.integrations.slack.channels;
    for (const rule of rules) rows.push({ id: rule.channelId, label: known.get(rule.channelId)?.name ?? rule.label ?? rule.channelId, allowed: true, policy: rule.policy });
  }
  const listed = new Set(rows.map((r) => r.id));
  for (const c of seen) {
    if (listed.has(c.id)) continue;
    rows.push({ id: c.id, label: platform === 'discord' ? `#${c.name}` : c.name, ...(c.group !== undefined ? { group: c.group } : {}), allowed: false, policy: CHAT_ONLY });
  }
  return rows;
}

/** The bot that answers a person on a platform, as the host would choose it. */
export function answeringBot(settings: Settings, platform: GatewayPlatform, policy: GatewayToolPolicy): BotDefinition | undefined {
  const wanted = policy.botId ?? settings.integrations[platform].botId ?? DEFAULT_BOT_ID;
  return settings.bots.find((b) => b.id === wanted) ?? settings.bots.find((b) => b.id === DEFAULT_BOT_ID);
}

/** The bot the owner put on a platform, as the host would choose it for somebody with no bot of their own: that bot, else the default one. */
export function platformBot(settings: Settings, platform: GatewayPlatform): BotDefinition | undefined {
  return answeringBot(settings, platform, CHAT_ONLY);
}

/** Puts a bot on a platform. The default bot is stored as "no choice", so a later change of default follows. */
export function withPlatformBot(settings: Settings, platform: GatewayPlatform, botId: string): Settings {
  const known = settings.bots.some((b) => b.id === botId);
  const set = <T extends { botId?: string }>(current: T): T => {
    const { botId: _dropped, ...rest } = current;
    return (known && botId !== DEFAULT_BOT_ID ? { ...rest, botId } : rest) as T;
  };
  if (platform === 'discord') return withIntegration(settings, 'discord', set);
  if (platform === 'telegram') return withIntegration(settings, 'telegram', set);
  return withIntegration(settings, 'slack', set);
}

/** The tools that can be ticked for a person: the answering bot's own list, nothing more. */
export function grantableTools(settings: Settings, platform: GatewayPlatform, policy: GatewayToolPolicy): string[] {
  const bot = answeringBot(settings, platform, policy);
  return bot === undefined || bot.chatOnly ? [] : [...bot.tools];
}

function withIntegration<P extends GatewayPlatform>(settings: Settings, platform: P, change: (current: Settings['integrations'][P]) => Settings['integrations'][P]): Settings {
  return { ...settings, integrations: { ...settings.integrations, [platform]: change(settings.integrations[platform]) } };
}

export function withAllowTools(settings: Settings, platform: GatewayPlatform, on: boolean): Settings {
  if (platform === 'discord') return withIntegration(settings, 'discord', (d) => ({ ...d, allowTools: on }));
  if (platform === 'telegram') return withIntegration(settings, 'telegram', (t) => ({ ...t, allowTools: on }));
  return withIntegration(settings, 'slack', (s) => ({ ...s, allowTools: on }));
}

/** Changes what one approved person may do. Someone who is not approved is left alone: this never approves anyone. */
export function withPersonPolicy(settings: Settings, platform: GatewayPlatform, userId: string, change: (policy: GatewayToolPolicy) => GatewayToolPolicy): Settings {
  if (platform === 'discord') {
    return withIntegration(settings, 'discord', (d) => (d.allowedUserIds.includes(userId) ? { ...d, userPolicies: { ...d.userPolicies, [userId]: change(d.userPolicies[userId] ?? CHAT_ONLY) } } : d));
  }
  const edit = <T extends { userId: string; policy: GatewayToolPolicy }>(senders: T[]): T[] => senders.map((s) => (s.userId === userId ? { ...s, policy: change(s.policy) } : s));
  if (platform === 'telegram') return withIntegration(settings, 'telegram', (t) => ({ ...t, senders: edit(t.senders) }));
  return withIntegration(settings, 'slack', (s) => ({ ...s, senders: edit(s.senders) }));
}

export function withPersonTier(settings: Settings, platform: GatewayPlatform, userId: string, tier: GatewayTier): Settings {
  return withPersonPolicy(settings, platform, userId, (policy) => ({ ...policy, tier }));
}

export function withPersonTool(settings: Settings, platform: GatewayPlatform, userId: string, tool: string, on: boolean): Settings {
  return withPersonPolicy(settings, platform, userId, (policy) => {
    const tools = policy.tools.filter((name) => name !== tool);
    return { ...policy, tools: on ? [...tools, tool].slice(0, 50) : tools };
  });
}

/**
 * Discord's settings without one approved person: their name and their
 * permissions go with them (approved again later, they start from chat
 * only), and so does the "this is me" mark when it was theirs. The one
 * function for both screens that can remove somebody.
 */
export function discordWithoutPerson(d: Settings['integrations']['discord'], userId: string): Settings['integrations']['discord'] {
  if (!d.allowedUserIds.includes(userId)) return d;
  const { [userId]: _name, ...names } = d.allowedUserNames;
  const { [userId]: _policy, ...policies } = d.userPolicies;
  const { ownerUserId, ...rest } = d;
  const stillOwner = ownerUserId !== undefined && ownerUserId !== userId;
  // With the owner gone, the switch that sent them requests to answer goes too: whoever is marked next opts in afresh.
  return { ...rest, ...(stillOwner ? { ownerUserId } : { approvalsInDm: false }), allowedUserIds: d.allowedUserIds.filter((id) => id !== userId), allowedUserNames: names, userPolicies: policies };
}

/** Takes back an approval: the person's direct messages are no longer answered and their permissions are forgotten. */
export function withoutPerson(settings: Settings, platform: GatewayPlatform, userId: string): Settings {
  // Somebody who is removed is no longer "me" either: the mark must not wait for whoever gets that id approved next.
  const cleared = settings.integrations[platform].ownerUserId === userId ? withOwner(settings, platform, undefined) : settings;
  if (platform === 'discord') return withIntegration(settings, 'discord', (d) => discordWithoutPerson(d, userId));
  if (platform === 'telegram') return withIntegration(cleared, 'telegram', (t) => ({ ...t, senders: t.senders.filter((s) => s.userId !== userId) }));
  return withIntegration(cleared, 'slack', (s) => ({ ...s, senders: s.senders.filter((p) => p.userId !== userId) }));
}

// ---- how the bot behaves ----------------------------------------------------

export const PRESETS: readonly Exclude<GatewayBehaviourPreset, 'custom'>[] = ['just-me', 'approved-people', 'public'];

export function behaviourOf(settings: Settings, platform: GatewayPlatform): GatewayBehaviour {
  return settings.integrations[platform].behaviour;
}

/** The approved person marked as the owner, or undefined: a mark on somebody who is no longer approved counts for nothing. */
export function ownerOf(settings: Settings, platform: GatewayPlatform): PersonRow | undefined {
  return peopleOf(settings, platform).find((person) => person.isOwner);
}

/**
 * Marks one approved person as the owner ("This is me"), or nobody. Only
 * somebody on the approved list can be marked, and there is one at most.
 */
export function withOwner(settings: Settings, platform: GatewayPlatform, userId: string | undefined): Settings {
  if (userId !== undefined && !peopleOf(settings, platform).some((person) => person.userId === userId)) return settings;
  const set = <T extends { ownerUserId?: string }>(current: T): T => {
    const { ownerUserId: _dropped, ...rest } = current;
    return (userId !== undefined ? { ...rest, ownerUserId: userId } : rest) as T;
  };
  // On Discord and Telegram the mark also decides who is sent requests to answer. That was switched on for one account: marking
  // another, or nobody, switches it off, so it is never carried over to somebody the owner did not choose it for.
  if (platform === 'discord') return withIntegration(settings, 'discord', (d) => (d.ownerUserId === userId ? d : { ...set(d), approvalsInDm: false }));
  if (platform === 'telegram') return withIntegration(settings, 'telegram', (t) => (t.ownerUserId === userId ? t : { ...set(t), approvalsInDm: false }));
  return withIntegration(settings, 'slack', set);
}

/** The services on which the owner can be sent requests to answer. Each has a switch of its own. */
export type AnswerPlatform = 'discord' | 'telegram';

/** Whether "Send approval requests from all my bots to my Discord DMs", or the same for Telegram, is on. */
export function approvalsInDmOf(settings: Settings, platform: AnswerPlatform = 'discord'): boolean {
  return settings.integrations[platform].approvalsInDm;
}

/** Switches it. It can only be switched on while somebody on the approved list there is marked as the owner. */
export function withApprovalsInDm(settings: Settings, on: boolean, platform: AnswerPlatform = 'discord'): Settings {
  if (on && ownerOf(settings, platform) === undefined) return settings;
  if (platform === 'telegram') return withIntegration(settings, 'telegram', (t) => (t.approvalsInDm === on ? t : { ...t, approvalsInDm: on }));
  return withIntegration(settings, 'discord', (d) => (d.approvalsInDm === on ? d : { ...d, approvalsInDm: on }));
}

function withBehaviour(settings: Settings, platform: GatewayPlatform, change: (current: GatewayBehaviour) => GatewayBehaviour): Settings {
  if (platform === 'discord') return withIntegration(settings, 'discord', (d) => ({ ...d, behaviour: change(d.behaviour) }));
  if (platform === 'telegram') return withIntegration(settings, 'telegram', (t) => ({ ...t, behaviour: change(t.behaviour) }));
  return withIntegration(settings, 'slack', (s) => ({ ...s, behaviour: change(s.behaviour) }));
}

/** Picks a preset. It fills in the behaviour settings and nothing else: the tools switch and everybody's permissions stay as they are. */
export function withPreset(settings: Settings, platform: GatewayPlatform, preset: Exclude<GatewayBehaviourPreset, 'custom'>): Settings {
  return withBehaviour(settings, platform, (current) => applyBehaviourPreset(current, preset));
}

/** Changes one behaviour setting by hand; the preset label then reads "your own mix". */
export function withBehaviourEdit(settings: Settings, platform: GatewayPlatform, change: Parameters<typeof editBehaviour>[1]): Settings {
  return withBehaviour(settings, platform, (current) => editBehaviour(current, change));
}

/** Whether the recap of the owner's latest chat can reach anyone: it needs somebody marked as the owner. */
export function recapNeedsOwner(settings: Settings, platform: GatewayPlatform): boolean {
  return behaviourOf(settings, platform).knows === 'memory-and-latest-chat' && ownerOf(settings, platform) === undefined;
}

/** Adds or removes a shared place. A removed place loses its permissions with it. */
export function withPlaceAllowed(settings: Settings, platform: GatewayPlatform, place: { id: string; label: string }, allowed: boolean): Settings {
  if (platform === 'discord') {
    return withIntegration(settings, 'discord', (d) => {
      const has = d.allowedChannelIds.includes(place.id);
      if (has === allowed) return d;
      if (allowed) return { ...d, allowedChannelIds: [...d.allowedChannelIds, place.id] };
      const { [place.id]: _policy, ...policies } = d.channelPolicies;
      return { ...d, allowedChannelIds: d.allowedChannelIds.filter((id) => id !== place.id), channelPolicies: policies };
    });
  }
  const edit = <T extends { channelId: string }>(rules: T[], fresh: T): T[] => {
    const without = rules.filter((r) => r.channelId !== place.id);
    if (!allowed) return without;
    return without.length === rules.length ? [...rules, fresh].slice(0, 100) : rules;
  };
  const fresh = { channelId: place.id, label: place.label.slice(0, 100), policy: { ...CHAT_ONLY } };
  if (platform === 'telegram') return withIntegration(settings, 'telegram', (t) => ({ ...t, chats: edit(t.chats, fresh) }));
  return withIntegration(settings, 'slack', (s) => ({ ...s, channels: edit(s.channels, fresh) }));
}

export function withPlaceTier(settings: Settings, platform: GatewayPlatform, id: string, tier: GatewayTier): Settings {
  if (platform === 'discord') {
    return withIntegration(settings, 'discord', (d) => (d.allowedChannelIds.includes(id) ? { ...d, channelPolicies: { ...d.channelPolicies, [id]: { ...(d.channelPolicies[id] ?? CHAT_ONLY), tier } } } : d));
  }
  const edit = <T extends { channelId: string; policy: GatewayToolPolicy }>(rules: T[]): T[] => rules.map((r) => (r.channelId === id ? { ...r, policy: { ...r.policy, tier } } : r));
  if (platform === 'telegram') return withIntegration(settings, 'telegram', (t) => ({ ...t, chats: edit(t.chats) }));
  return withIntegration(settings, 'slack', (s) => ({ ...s, channels: edit(s.channels) }));
}

/** Whether the bot answers in shared places at all (groups on Telegram, mentions elsewhere). */
export function answersInPlaces(settings: Settings, platform: GatewayPlatform): boolean {
  if (platform === 'telegram') return settings.integrations.telegram.respondInGroups;
  return settings.integrations[platform].respondToMentions;
}

export function withAnswersInPlaces(settings: Settings, platform: GatewayPlatform, on: boolean): Settings {
  if (platform === 'telegram') return withIntegration(settings, 'telegram', (t) => ({ ...t, respondInGroups: on }));
  if (platform === 'slack') return withIntegration(settings, 'slack', (s) => ({ ...s, respondToMentions: on }));
  return withIntegration(settings, 'discord', (d) => ({ ...d, respondToMentions: on }));
}

/**
 * What a platform's card says under its name: who answers there, how many people may write to it, and whether
 * they may use tools. The same facts as `summaryLine`, without the name and the on or off the card already shows.
 */
export function cardFacts(settings: Settings, platform: GatewayPlatform): string {
  const people = peopleOf(settings, platform);
  const more = people.some((p) => p.effective.tier !== 'chat');
  const bot = platformBot(settings, platform);
  const allowed = `${people.length} ${people.length === 1 ? 'person' : 'people'} allowed; tools for people there ${allowToolsOf(settings, platform) ? 'on' : 'off'}${more ? ' (some may do more than chat)' : ''}`;
  return bot === undefined ? allowed : `Answered by ${bot.name}; ${allowed}`;
}

/** One line per platform, with its name and whether it is switched on. */
export function summaryLine(settings: Settings, platform: GatewayPlatform, name: string): string {
  const people = peopleOf(settings, platform);
  const more = people.some((p) => p.effective.tier !== 'chat');
  const bot = platformBot(settings, platform);
  const who = bot === undefined ? '' : `, answered by ${bot.name}`;
  return `${name}: ${enabledOf(settings, platform) ? 'on' : 'off'}${who}; ${people.length} ${people.length === 1 ? 'person' : 'people'} allowed; tools for people there ${allowToolsOf(settings, platform) ? 'on' : 'off'}${more ? ' (some may do more than chat)' : ''}`;
}
