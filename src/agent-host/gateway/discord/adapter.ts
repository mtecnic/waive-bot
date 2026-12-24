import { DISCORD_API_BASE } from '../../../shared/discord';
import type { DiscordGuildSummary, DiscordTokenCheck } from '../../../shared/discord';
import { DISCORD_APPROVAL_TEXT, isDiscordApprovalCustomId } from '../../../shared/discordApprovals';
import type { DiscordApprovalEdit, DiscordApprovalPost, DiscordApprovalPosted, DiscordApprovalPress, DiscordApprovalVerdict, NotPosted } from '../../../shared/discordApprovals';
import { RESULT_KEEP_MS } from '../../../shared/discordResults';
import type { DiscordResultPost, DiscordResultPosted } from '../../../shared/discordResults';
import type { GatewayTokenCheck } from '../../../shared/gateway';
import type { GatewayAdapter, GatewayAdapterContext, GatewayInbound, GatewayTarget } from '../types';
import { createGatewayClient, GATEWAY_INTENTS, MESSAGE_CONTENT_INTENT } from './gatewayClient';
import type { GatewayClient, GatewayClock, GatewayStatus as SocketStatus } from './gatewayClient';
import { buildInviteUrl, DiscordRest, DiscordRestError, THREAD_CHANNEL_TYPES } from './rest';
import { DISCORD_MESSAGE_LIMIT } from './split';

/**
 * Discord as an adapter of the gateway core: one gateway connection for
 * events, REST calls for replies. Everything that is the same on every
 * platform (pairing, policy, queueing, pacing, splitting) lives in the core;
 * this file only speaks Discord.
 *
 * It reports direct messages, messages that mention the bot, and the /ask
 * command. None of these needs the privileged Message Content intent:
 * Discord's documentation (developers/events/gateway.mdx, "Message Content
 * Intent") says apps without it still receive "Content in DMs with the app"
 * and "Content in which the app is mentioned". So setup needs no switch in
 * the developer portal beyond creating the bot.
 *
 * The one exception is the owner's choice to have the bot answer every
 * message in the channels they ticked. Only then is the Message Content
 * intent asked for, when connecting, and other people's messages in a
 * server are reported (as kind 'message'; the core answers them only in a
 * ticked channel). The owner has to switch that intent on for the bot in
 * the developer portal first. When Discord refuses it (close code 4014,
 * "Disallowed intent(s)", marked "Reconnect: false" in
 * topics/opcodes-and-status-codes.mdx) the bot stops and says so in plain
 * words; it does not try again by itself.
 *
 * NOT TESTED AGAINST THE REAL SERVICE: every test runs against the stand-in
 * server in test/fixtures/mockDiscord.ts, written from Discord's public
 * documentation.
 *
 * The token: REST calls take `fetch` and the token from the context, so both
 * can be a broker's fetch and a handle. The gateway's Identify frame is the
 * one documented exception: it carries the token inside a WebSocket message,
 * where nothing at the network boundary can put it, so the host still needs
 * the real token for that frame (`identifyToken`).
 */

const SNOWFLAKE = /^\d{5,25}$/;

/** Discord allows roughly five edits per five seconds per channel; this stays well inside it. */
const EDIT_INTERVAL_MS = 1200;
/** The typing indicator lasts 10 seconds (developers/resources/channel.mdx). */
const TYPING_REPEAT_MS = 8000;
const START_WAIT_MS = 20_000;
const GUILD_REFRESH_DELAY_MS = 1500;
const MAX_GUILDS_LISTED = 50;
const MAX_KNOWN_THREADS = 2000;
/** Interaction tokens work for 15 minutes; this many are remembered at once. */
const MAX_OPEN_INTERACTIONS = 200;

/** DEFAULT (0) and REPLY (19) are the message types a person types (developers/resources/message.mdx). */
const HUMAN_MESSAGE_TYPES = new Set([0, 19]);
const GUILD_LIST_EVENTS = new Set(['GUILD_CREATE', 'GUILD_UPDATE', 'GUILD_DELETE', 'CHANNEL_CREATE', 'CHANNEL_UPDATE', 'CHANNEL_DELETE']);
const THREAD_EVENTS = new Set(['THREAD_CREATE', 'THREAD_UPDATE']);
const ROLE_EVENTS = new Set(['GUILD_ROLE_CREATE', 'GUILD_ROLE_UPDATE']);

const ORIGINAL = '@original';
/** Marks a reply target as the answer to a command; the rest is the interaction's id. */
const INTERACTION = 'i:';

export const DISCORD_TEXT = {
  badToken: "Discord did not accept that bot token. Open your bot's page in Discord, choose Reset Token, and paste the new token here.",
  notABot: 'That token is not a bot token. Copy the token from the Bot page of your Discord application.',
  malformedToken: 'That does not look like a bot token. Copy it again from the Bot page of your Discord application.',
  intents: "Discord refused the connection because of the bot's settings. Disconnect the bot here, then connect it again with a new token.",
  // Shown when the owner chose "every message in the ticked channels" and Discord closed with 4014.
  messageContent:
    'Discord refused the connection: the bot asked to read every message in its channels, and that is not switched on for it at Discord. Open the Discord Developer Portal, choose your application, then Bot, switch on "Message Content Intent" and save. Then connect again here. Or set "When it answers" back to direct messages and mentions.',
  fatalOther: 'Discord closed the connection and will not let the bot back in. Disconnect the bot here, then connect it again.',
  unreachable: 'Could not reach Discord. Check your internet connection and try again.',
  // Without the Message Content intent Discord blanks a message that mentions
  // only the bot's role, so the question itself never arrives.
  roleMention: 'I could not read that, because it mentioned my role and not me. Type @ and pick my name from the list of people, or use /ask.',
} as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function snowflake(value: unknown): string | null {
  return typeof value === 'string' && SNOWFLAKE.test(value) ? value : null;
}

interface Person {
  id: string;
  name: string;
  bot: boolean;
}

function person(value: unknown): Person | null {
  const u = asRecord(value);
  const id = snowflake(u?.id);
  if (u === null || id === null) return null;
  const raw = typeof u.global_name === 'string' && u.global_name !== '' ? u.global_name : typeof u.username === 'string' ? u.username : 'Someone';
  // A display name is chosen by its owner: keep it on one line and short wherever it is shown.
  const name =
    raw
      .replace(/[\r\n\t]+/g, ' ')
      .trim()
      .slice(0, 40) || 'Someone';
  return { id, name, bot: u.bot === true };
}

function describeRestError(err: unknown): string {
  if (err instanceof DiscordRestError) {
    if (err.kind === 'auth') return DISCORD_TEXT.badToken;
    return err.message;
  }
  return DISCORD_TEXT.unreachable;
}

interface Run {
  ctx: GatewayAdapterContext;
  rest: DiscordRest;
  gateway: GatewayClient | null;
  abort: AbortController;
  botUserId: string;
  applicationId: string;
  /** The owner's "every message in the ticked channels", as it was when this connection was made. */
  allMessages: boolean;
  /** The gateway connection is up: events arrive, so a pressed button would be heard. */
  online: boolean;
}

export interface DiscordAdapterOptions {
  /** Between 0 and 1; spreads the heartbeat and reconnects. Tests fix it. */
  random?: () => number;
  /**
   * The real token for the gateway's Identify frame, when `resolveToken`
   * hands out a broker handle for REST. Absent means one token serves both.
   */
  identifyToken?: () => Promise<string | null>;
  /**
   * A button under one of the bot's approval messages was pressed (shared/discordApprovals.ts). The adapter
   * acknowledges the press to Discord and reports it here exactly as Discord described it; whoever is behind
   * this (the main process) decides what it means, and answers only with what to tell the presser. Absent
   * means such a press is dropped: nothing in the agent host can answer a request.
   */
  onApprovalPress?: (press: DiscordApprovalPress) => Promise<DiscordApprovalVerdict>;
  /**
   * Whether a task's result may go to this account right now: the bots are not paused, and the account is still
   * the owner's. Asked in the moment of posting. Absent means nothing of the kind is posted.
   */
  mayPostResult?: (ownerUserId: string) => boolean;
  /** The same for a request to answer, for which the owner has a switch of its own. */
  maySendRequest?: (ownerUserId: string) => boolean;
}

export interface DiscordAdapter extends GatewayAdapter {
  /** Servers and their text channels, as the Discord screens show them. */
  guilds(): DiscordGuildSummary[];
  /** Asks Discord who a token belongs to. Rejects with a DiscordRestError when Discord cannot be asked. */
  identify(token: string, ctx: Pick<GatewayAdapterContext, 'fetch' | 'apiBase' | 'log'>): Promise<DiscordTokenCheck>;
  /**
   * Posts one message, written by the main process, into the direct-message conversation with one account and
   * nowhere else. Says where it is, or why it is not there (`NotPosted`). Nothing of the message is kept or
   * logged here.
   */
  postApproval(message: DiscordApprovalPost): Promise<DiscordApprovalPosted>;
  /** Takes the buttons off one of the bot's own messages and, when a text is given, replaces its text. */
  editApproval(edit: DiscordApprovalEdit): Promise<boolean>;
  /**
   * Posts one message of a scheduled task's result, written by the main process, into the direct-message
   * conversation with one account and nowhere else. Says whether it was posted, was certainly not posted, or
   * may have been: the main process must not send it a second time. Nothing of it is kept or logged here.
   */
  postResult(message: DiscordResultPost): Promise<DiscordResultPosted>;
  /** The message `postResult` is busy with is not wanted any more: it is not posted if that has not begun. */
  withdrawResult(): void;
}

export function createDiscordAdapter(options: DiscordAdapterOptions = {}): DiscordAdapter {
  let run: Run | null = null;
  let guilds: DiscordGuildSummary[] = [];
  /** Thread -> the channel it was started in; null for a channel that is not a thread. */
  const threadParents = new Map<string, string | null>();
  /** Server -> the role Discord created for this bot when it was invited. */
  const botRoles = new Map<string, string>();
  /** Commands waiting for their answer: Discord wants the first reply through the interaction itself. */
  const interactions = new Map<string, { token: string; state: 'new' | 'deferred' | 'answered' }>();
  let guildTimer: unknown = null;
  let guildRefresh: Promise<void> | null = null;
  let guildRefreshAgain = false;
  let startWaiter: (() => void) | null = null;
  /** The result being posted; the main process hands over one at a time. */
  let resultUnderWay: { withdrawn: boolean } | null = null;

  /**
   * Posts one message into the direct-message conversation with one account: `send` with the conversation's id. Only
   * while events arrive: a message whose buttons nobody would hear is worse than none. The conversation is asked for
   * by the account's id each time, and only a direct message (type 1) will do: this never posts into a server channel
   * or a thread, whatever it is handed.
   */
  async function postToOwner<T extends { ok: boolean }>(ownerUserId: string, what: string, wanted: () => boolean, send: (rest: DiscordRest, channelId: string) => Promise<T>): Promise<T | NotPosted> {
    const mine = run;
    if (mine === null || !mine.online) return { ok: false, why: 'later' };
    const failed = (err: unknown): Pick<DiscordRestError, 'kind' | 'retryAfterMs'> => {
      // The error is one of the client's own fixed sentences; the message itself is never logged.
      if (run === mine) mine.ctx.log(`discord could not send ${what}`, err);
      return err instanceof DiscordRestError ? err : { kind: 'network', retryAfterMs: undefined };
    };
    // Longer than a day is as good as never: by then the main process has let go of the message.
    const later = (waitMs?: number): NotPosted => ({ ok: false, why: 'later', ...(waitMs !== undefined ? { waitMs: Math.min(waitMs, RESULT_KEEP_MS) } : {}) });
    let channelId: string | null;
    try {
      const dm = await mine.rest.createDm(ownerUserId, { wait: false });
      channelId = dm.type === 1 ? snowflake(dm.id) : null;
    } catch (err) {
      // Nothing has been posted yet, whatever went wrong here.
      const { kind, retryAfterMs } = failed(err);
      return ['network', 'server', 'rate_limit'].includes(kind) ? later(retryAfterMs) : { ok: false, why: 'refused' };
    }
    // Discord may have taken its time. The main process looked before it handed this over; the owner may have
    // paused the bots, moved the mark or switched this off since. Nothing waits between here and the post.
    if (run !== mine || !wanted()) return later();
    if (channelId === null) return { ok: false, why: 'refused' };
    try {
      return await send(mine.rest, channelId);
    } catch (err) {
      const { kind, retryAfterMs } = failed(err);
      // Told to slow down: Discord did not take it. A broken connection or a fault on their side: it may have.
      if (kind === 'rate_limit') return later(retryAfterMs);
      return { ok: false, why: kind === 'network' || kind === 'server' ? 'unknown' : 'refused' };
    }
  }

  function restFor(token: string, ctx: Pick<GatewayAdapterContext, 'fetch' | 'apiBase' | 'log'> & Partial<Pick<GatewayAdapterContext, 'now' | 'timers'>>, signal?: AbortSignal): DiscordRest {
    const timers = ctx.timers;
    return new DiscordRest({
      apiBase: (ctx.apiBase ?? DISCORD_API_BASE).replace(/\/+$/, ''),
      token,
      fetch: ctx.fetch,
      log: ctx.log,
      ...(ctx.now !== undefined ? { now: ctx.now } : {}),
      ...(timers !== undefined ? { sleep: (ms: number) => new Promise<void>((resolve) => timers.setTimeout(resolve, ms)) } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
  }

  async function identify(rest: DiscordRest): Promise<DiscordTokenCheck> {
    const user = await rest.getCurrentUser();
    const botUserId = snowflake(user.id);
    if (user.bot !== true || botUserId === null) return { ok: false, error: DISCORD_TEXT.notABot };
    // For a bot the application id normally equals its user id; ask anyway, since older bots differ.
    const app = await rest.getCurrentApplication().catch(() => null);
    const applicationId = snowflake(app?.id) ?? botUserId;
    const botName = String(user.global_name ?? user.username ?? 'Bot').slice(0, 100);
    return { ok: true, botName, botUserId, applicationId, inviteUrl: buildInviteUrl(applicationId) };
  }

  /**
   * The bot token is sent to whatever address the gateway lives at, so only
   * Discord's own hosts are accepted. With a test server, only that server.
   */
  function isAllowedGatewayUrl(apiBase: string, url: string): boolean {
    try {
      const u = new URL(url);
      if (apiBase === DISCORD_API_BASE) return u.protocol === 'wss:' && (u.hostname === 'discord.gg' || u.hostname.endsWith('.discord.gg'));
      return (u.protocol === 'ws:' || u.protocol === 'wss:') && u.hostname === new URL(apiBase).hostname;
    } catch {
      return false;
    }
  }

  /** Records what a channel object says about threads. Anything that is not a thread is recorded as such. */
  function noteChannel(value: unknown): void {
    const c = asRecord(value);
    const channelId = snowflake(c?.id);
    if (c === null || channelId === null || typeof c.type !== 'number') return;
    const parent = THREAD_CHANNEL_TYPES.has(c.type) ? snowflake(c.parent_id) : null;
    if (threadParents.size >= MAX_KNOWN_THREADS) threadParents.clear();
    threadParents.set(channelId, parent);
  }

  /** A thread known as such is reported with the channel it belongs to: the owner allows channels, and threads follow their channel. */
  function placeOf(channelId: string): GatewayTarget {
    const parent = threadParents.get(channelId);
    return parent !== undefined && parent !== null ? { channelId: parent, threadId: channelId } : { channelId };
  }

  function noteRoles(guildId: unknown, roles: unknown, botUserId: string): void {
    const guild = snowflake(guildId);
    if (guild === null) return;
    for (const value of Array.isArray(roles) ? roles : [roles]) {
      const role = asRecord(value);
      const roleId = snowflake(role?.id);
      // The role made for a bot carries the bot's id in its tags (topics/permissions.mdx, role tags).
      if (roleId !== null && asRecord(role?.tags)?.bot_id === botUserId) botRoles.set(guild, roleId);
    }
  }

  function onMessage(active: Run, data: unknown): void {
    const m = asRecord(data);
    if (m === null) return;
    const channelId = snowflake(m.channel_id);
    const messageId = snowflake(m.id);
    const author = person(m.author);
    if (channelId === null || messageId === null || author === null) return;
    // Its own messages and webhooks are never reported; other bots are, marked as such, and the policy refuses them.
    if (author.id === active.botUserId || m.webhook_id !== undefined) return;
    if (typeof m.type === 'number' && !HUMAN_MESSAGE_TYPES.has(m.type)) return;
    const content = typeof m.content === 'string' ? m.content : '';
    const sender = { id: author.id, name: author.name, isBot: author.bot };

    if (m.guild_id === undefined || m.guild_id === null) {
      active.ctx.onInbound({ platform: 'discord', conversationId: channelId, kind: 'dm', sender, text: content, target: { channelId }, messageId });
      return;
    }

    const mentions = Array.isArray(m.mentions) ? m.mentions : [];
    const mentioned = mentions.some((u) => asRecord(u)?.id === active.botUserId);
    // Discord offers the bot's own role next to the bot when someone types @;
    // the two look the same, but a role mention carries no message text.
    const botRole = botRoles.get(snowflake(m.guild_id) ?? '');
    const roleMentioned = !mentioned && botRole !== undefined && Array.isArray(m.mention_roles) && m.mention_roles.includes(botRole);
    if (!mentioned && !roleMentioned) {
      // Somebody talking in a server, not to the bot. Reported only on a connection that asked to read such
      // messages and while the owner still wants them; a message without text (a picture) is nothing to answer.
      if (!active.allMessages || active.ctx.allMessages?.() !== true || content.trim() === '') return;
      active.ctx.onInbound({ platform: 'discord', conversationId: channelId, kind: 'message', sender, text: content, target: { ...placeOf(channelId), replyTo: messageId }, messageId, shared: true });
      return;
    }
    const inbound: GatewayInbound = {
      platform: 'discord',
      conversationId: channelId,
      kind: 'mention',
      sender,
      text: content.replace(new RegExp(`<@!?${active.botUserId}>`, 'g'), ' '),
      target: { ...placeOf(channelId), replyTo: messageId },
      messageId,
      shared: true,
      ...(roleMentioned ? { unreadable: DISCORD_TEXT.roleMention } : {}),
    };
    active.ctx.onInbound(inbound);
  }

  /**
   * A pressed button (interaction type 3, MESSAGE_COMPONENT; component type 2 is a button). Only the buttons of
   * the owner's approval messages exist, so anything else is dropped.
   *
   * The press is acknowledged to Discord at once (a deferred update: the message stays as it is and nothing is
   * shown), because the first answer is due within three seconds whatever happens next. Then it is handed on
   * exactly as Discord described it: who pressed, in which channel, on which message, which button. This code
   * decides nothing and is told nothing about the request; it hears back only whether to tell the presser one
   * of two fixed sentences, which only they can see. The button's id is never logged and never kept.
   */
  function onButton(active: Run, i: Record<string, unknown>): void {
    const relay = options.onApprovalPress;
    const pressed = asRecord(i.data);
    const interactionId = snowflake(i.id);
    const token = typeof i.token === 'string' && i.token !== '' ? i.token : null;
    const customId = typeof pressed?.custom_id === 'string' ? pressed.custom_id : null;
    if (relay === undefined || pressed?.component_type !== 2 || interactionId === null || token === null || customId === null || !isDiscordApprovalCustomId(customId)) return;
    const { rest, ctx } = active;
    const acknowledged = rest.deferComponentUpdate(interactionId, token).then(
      () => true,
      (err: unknown) => {
        if (run === active) ctx.log('discord could not acknowledge a pressed button', err);
        return false;
      },
    );
    const inGuild = i.guild_id !== undefined && i.guild_id !== null;
    // In a server the person is under `member.user`; in a DM under `user`.
    const who = person(inGuild ? asRecord(i.member)?.user : i.user);
    const channelId = snowflake(i.channel_id);
    const messageId = snowflake(asRecord(i.message)?.id);
    if (who === null || who.bot || channelId === null || messageId === null) return;
    const type = asRecord(i.channel)?.type;
    const press: DiscordApprovalPress = { userId: who.id, channelId, messageId, guild: inGuild, channelType: typeof type === 'number' && Number.isInteger(type) && type >= 0 && type <= 100 ? type : null, customId };
    void (async (): Promise<void> => {
      let verdict: DiscordApprovalVerdict = 'ignored';
      try {
        verdict = await relay(press);
      } catch {
        // No answer is "say nothing": the press changed nothing.
        if (run === active) ctx.log('discord could not hand on a pressed button');
      }
      const words = verdict === 'not-yours' ? DISCORD_APPROVAL_TEXT.notYours : verdict === 'in-app' ? DISCORD_APPROVAL_TEXT.inApp : null;
      if (words === null || run !== active || !(await acknowledged)) return;
      await rest.createEphemeralFollowup(active.applicationId, token, words).catch((err: unknown) => {
        if (run === active) ctx.log('discord could not answer a pressed button', err);
      });
    })();
  }

  /** The /ask command (developers/interactions/receiving-and-responding.mdx). */
  function onInteraction(active: Run, data: unknown): void {
    const i = asRecord(data);
    if (i !== null && i.type === 3) {
      onButton(active, i);
      return;
    }
    // Type 2 is APPLICATION_COMMAND.
    if (i === null || i.type !== 2) return;
    const command = asRecord(i.data);
    const interactionId = snowflake(i.id);
    const channelId = snowflake(i.channel_id);
    const token = typeof i.token === 'string' && i.token !== '' ? i.token : null;
    if (command?.name !== 'ask' || interactionId === null || channelId === null || token === null) return;
    const inGuild = i.guild_id !== undefined && i.guild_id !== null;
    // In a server the person is under `member.user`; in a DM under `user`.
    const who = person(inGuild ? asRecord(i.member)?.user : i.user);
    if (who === null || who.bot) return;
    // The interaction describes its channel, which saves a lookup for a thread.
    if (inGuild) noteChannel(i.channel);

    if (interactions.size >= MAX_OPEN_INTERACTIONS) {
      const oldest = interactions.keys().next();
      if (oldest.done !== true) interactions.delete(oldest.value);
    }
    interactions.set(interactionId, { token, state: 'new' });
    const options = Array.isArray(command.options) ? command.options : [];
    const question = options.map(asRecord).find((o) => o?.name === 'question')?.value;
    active.ctx.onInbound({
      platform: 'discord',
      conversationId: channelId,
      kind: 'command',
      sender: { id: who.id, name: who.name, isBot: false },
      text: typeof question === 'string' ? question : '',
      target: { ...(inGuild ? placeOf(channelId) : { channelId }), replyTo: `${INTERACTION}${interactionId}` },
      messageId: interactionId,
      ...(inGuild ? { shared: true } : { direct: true }),
    });
  }

  // ---- servers and channels for the picker ---------------------------------

  function refreshGuilds(active: Run): void {
    if (guildRefresh !== null) {
      guildRefreshAgain = true;
      return;
    }
    const { log } = active.ctx;
    guildRefresh = (async () => {
      const list: DiscordGuildSummary[] = [];
      for (const g of (await active.rest.listGuilds()).slice(0, MAX_GUILDS_LISTED)) {
        const id = snowflake(g.id);
        if (id === null) continue;
        const channels = await active.rest.listGuildTextChannels(id).catch(() => []);
        list.push({
          id,
          name: String(g.name ?? 'Server').slice(0, 100),
          channels: channels.flatMap((c) => {
            const channelId = snowflake(c.id);
            return channelId === null ? [] : [{ id: channelId, name: String(c.name ?? 'channel').slice(0, 100) }];
          }),
        });
      }
      if (run === active) {
        guilds = list;
        active.ctx.onChannels();
      }
    })()
      .catch((err: unknown) => {
        if (run === active) log('discord could not list servers', err);
      })
      .finally(() => {
        guildRefresh = null;
        // Whoever asked meanwhile is served: that is the connection of now, which after a quick stop and start
        // is not the one this list was fetched for. (stopRun clears the flag, so a stopped bot fetches nothing.)
        const again = guildRefreshAgain;
        guildRefreshAgain = false;
        if (again && run !== null) refreshGuilds(run);
      });
  }

  /** Joining a server sends a burst of events; one refresh shortly after covers them all. */
  function refreshGuildsSoon(active: Run): void {
    if (guildTimer !== null) return;
    guildTimer = active.ctx.timers.setTimeout(() => {
      guildTimer = null;
      if (run === active) refreshGuilds(active);
    }, GUILD_REFRESH_DELAY_MS);
  }

  // ---- connection ----------------------------------------------------------

  function settleStart(): void {
    const waiter = startWaiter;
    startWaiter = null;
    waiter?.();
  }

  function stopRun(): void {
    const old = run;
    run = null;
    old?.abort.abort();
    old?.gateway?.stop();
    if (guildTimer !== null) old?.ctx.timers.clearTimeout(guildTimer);
    guildTimer = null;
    guildRefreshAgain = false;
    guilds = [];
    threadParents.clear();
    botRoles.clear();
    interactions.clear();
    settleStart();
  }

  function onSocketStatus(active: Run, status: SocketStatus): void {
    if (run !== active) return;
    const { ctx } = active;
    switch (status.state) {
      case 'ready':
        active.online = true;
        ctx.onState({ state: 'online' });
        settleStart();
        if (run === active) refreshGuilds(active);
        return;
      case 'resumed':
        active.online = true;
        ctx.onState({ state: 'online' });
        return;
      case 'reconnecting':
        active.online = false;
        ctx.onState({ state: 'connecting' });
        return;
      case 'fatal':
        active.online = false;
        ctx.log(`discord gateway closed for good (code ${status.code})`);
        // 4014 on a connection that asked for message content means exactly that the switch is off in the portal.
        ctx.onState({
          state: 'error',
          error:
            status.reason === 'bad-token'
              ? DISCORD_TEXT.badToken
              : status.code === 4014 && active.allMessages
                ? DISCORD_TEXT.messageContent
                : status.reason === 'intents'
                  ? DISCORD_TEXT.intents
                  : DISCORD_TEXT.fatalOther,
        });
        return;
      default:
        return;
    }
  }

  function active(): Run {
    if (run === null) throw new DiscordRestError('network', 'The bot was stopped.');
    return run;
  }

  function interactionOf(target: GatewayTarget): { id: string; token: string; state: 'new' | 'deferred' | 'answered' } | null {
    if (target.replyTo === undefined || !target.replyTo.startsWith(INTERACTION)) return null;
    const id = target.replyTo.slice(INTERACTION.length);
    const entry = interactions.get(id);
    if (entry === undefined) throw new DiscordRestError('bad_request', 'That command can no longer be answered.');
    return { id, ...entry };
  }

  const placeToPost = (target: GatewayTarget): string => target.threadId ?? target.channelId;

  return {
    platform: 'discord',
    label: 'Discord',
    limits: { maxMessageChars: DISCORD_MESSAGE_LIMIT, minEditIntervalMs: EDIT_INTERVAL_MS, supportsEdit: true, typingRepeatMs: TYPING_REPEAT_MS },
    bold: (text) => `**${text}**`,
    guilds: () => guilds,
    channels: () => guilds.flatMap((guild) => guild.channels.map((channel) => ({ id: channel.id, name: channel.name, group: guild.name }))),

    identify: (token, ctx) => identify(restFor(token, ctx)),

    postApproval: (message) =>
      postToOwner<DiscordApprovalPosted>(message.ownerUserId, 'an approval message', () => options.maySendRequest?.(message.ownerUserId) === true, async (rest, channelId) => {
        const messageId = snowflake((await rest.createMessageWithButtons(channelId, message.content, message.buttons)).id);
        // Without its number the message can neither be answered nor be brought up to date.
        return messageId === null ? { ok: false, why: 'unknown' } : { ok: true, channelId, messageId };
      }),

    async editApproval(edit): Promise<boolean> {
      const mine = run;
      if (mine === null) return false;
      try {
        await mine.rest.clearMessageButtons(edit.channelId, edit.messageId, edit.content);
        return true;
      } catch (err) {
        if (run === mine) mine.ctx.log('discord could not update an approval message', err);
        return false;
      }
    },

    async postResult(message): Promise<DiscordResultPosted> {
      const underWay = { withdrawn: false };
      resultUnderWay = underWay;
      try {
        return await postToOwner<DiscordResultPosted>(message.ownerUserId, 'a result', () => !underWay.withdrawn && options.mayPostResult?.(message.ownerUserId) === true, async (rest, channelId) => {
          await rest.createResultMessage(channelId, message.content);
          return { ok: true };
        });
      } finally {
        if (resultUnderWay === underWay) resultUnderWay = null;
      }
    },

    withdrawResult(): void {
      if (resultUnderWay !== null) resultUnderWay.withdrawn = true;
    },

    async checkToken(tokens, ctx): Promise<GatewayTokenCheck> {
      try {
        const who = await identify(restFor(tokens.bot.trim(), ctx));
        return { ok: who.ok, ...(who.botName !== undefined ? { botName: who.botName } : {}), ...(who.botUserId !== undefined ? { botUserId: who.botUserId } : {}), ...(who.error !== undefined ? { error: who.error } : {}) };
      } catch (err) {
        return { ok: false, error: describeRestError(err) };
      }
    },

    async start(ctx): Promise<void> {
      stopRun();
      const apiBase = (ctx.apiBase ?? DISCORD_API_BASE).replace(/\/+$/, '');
      const abort = new AbortController();
      const restToken = await ctx.resolveToken('bot').catch(() => null);
      if (restToken === null || restToken === '') {
        ctx.onState({ state: 'error', error: 'No bot token is saved yet. Paste your bot token to connect.' });
        return;
      }
      const rest = restFor(restToken, ctx, abort.signal);
      // Registered before the first request so a stop() during startup aborts these requests too.
      const mine: Run = { ctx, rest, gateway: null, abort, botUserId: '', applicationId: '', allMessages: ctx.allMessages?.() === true, online: false };
      run = mine;

      let gatewayUrl: string;
      let identifyToken: string | null;
      try {
        const who = await identify(rest);
        if (run !== mine) return;
        if (!who.ok || who.botUserId === undefined || who.applicationId === undefined) {
          ctx.onState({ state: 'error', error: who.error ?? DISCORD_TEXT.badToken });
          return;
        }
        mine.botUserId = who.botUserId;
        mine.applicationId = who.applicationId;
        ctx.onState({ state: 'connecting', botUserId: who.botUserId, applicationId: who.applicationId, ...(who.botName !== undefined ? { botName: who.botName } : {}), ...(who.inviteUrl !== undefined ? { inviteUrl: who.inviteUrl } : {}) });
        gatewayUrl = await rest.getGatewayUrl();
        identifyToken = options.identifyToken !== undefined ? await options.identifyToken().catch(() => null) : restToken;
      } catch (err) {
        if (run !== mine) return;
        ctx.onState({ state: 'error', error: describeRestError(err), retry: err instanceof DiscordRestError && (err.kind === 'network' || err.kind === 'server') });
        return;
      }
      if (run !== mine) return;
      if (!isAllowedGatewayUrl(apiBase, gatewayUrl) || identifyToken === null) {
        ctx.onState({ state: 'error', error: DISCORD_TEXT.unreachable });
        return;
      }

      // Not awaited: the bot still answers DMs and mentions if the command cannot be registered.
      rest.registerAskCommand(mine.applicationId).catch((err: unknown) => {
        if (run === mine) ctx.log('discord could not register /ask', err);
      });

      const clock: GatewayClock = { now: ctx.now, setTimeout: (fn, ms) => ctx.timers.setTimeout(fn, ms), clearTimeout: (handle) => ctx.timers.clearTimeout(handle), random: options.random ?? Math.random };
      const ready = new Promise<void>((resolve) => {
        startWaiter = resolve;
        // The gateway keeps trying on its own; the caller only waits this long for the first outcome.
        clock.setTimeout(() => {
          if (startWaiter === resolve) settleStart();
        }, START_WAIT_MS);
      });

      mine.gateway = createGatewayClient({
        url: gatewayUrl,
        token: identifyToken,
        // The privileged intent is asked for only when the owner chose to have every message answered.
        intents: mine.allMessages ? GATEWAY_INTENTS | MESSAGE_CONTENT_INTENT : GATEWAY_INTENTS,
        clock,
        log: ctx.log,
        isAllowedUrl: (url) => isAllowedGatewayUrl(apiBase, url),
        ...(ctx.WebSocketImpl !== undefined ? { WebSocketImpl: ctx.WebSocketImpl } : {}),
        onStatus: (status) => onSocketStatus(mine, status),
        onDispatch: (type, data) => {
          if (run !== mine) return;
          if (type === 'MESSAGE_CREATE') onMessage(mine, data);
          else if (type === 'INTERACTION_CREATE') onInteraction(mine, data);
          else if (THREAD_EVENTS.has(type)) noteChannel(data);
          else if (ROLE_EVENTS.has(type)) noteRoles(asRecord(data)?.guild_id, asRecord(data)?.role, mine.botUserId);
          if (type === 'GUILD_CREATE') {
            const guild = asRecord(data);
            noteRoles(guild?.id, guild?.roles, mine.botUserId);
            // Active threads arrive with the server; knowing them saves a lookup later.
            for (const thread of Array.isArray(guild?.threads) ? guild.threads : []) noteChannel(thread);
          }
          if (GUILD_LIST_EVENTS.has(type)) refreshGuildsSoon(mine);
        },
      });
      mine.gateway.start();
      await ready;
    },

    stop(): Promise<void> {
      stopRun();
      return Promise.resolve();
    },

    async send(target, text, { first }): Promise<string> {
      const { rest, applicationId } = active();
      const interaction = interactionOf(target);
      if (interaction === null) return (await rest.createMessage(placeToPost(target), { content: text, ...(first && target.replyTo !== undefined ? { replyTo: target.replyTo } : {}) })).id;
      if (interaction.state === 'new') {
        // Not acknowledged yet: this is a refusal, shown to the person who typed the command and to nobody else.
        interactions.set(interaction.id, { token: interaction.token, state: 'answered' });
        await rest.interactionCallback(interaction.id, interaction.token, { kind: 'message', content: text, ephemeral: true });
        return ORIGINAL;
      }
      if (!first) return (await rest.createFollowup(applicationId, interaction.token, text)).id;
      await rest.editInteractionOriginal(applicationId, interaction.token, text);
      return ORIGINAL;
    },

    async edit(target, messageId, text): Promise<void> {
      const { rest, applicationId } = active();
      const interaction = interactionOf(target);
      if (interaction === null) {
        await rest.editMessage(placeToPost(target), messageId, text);
        return;
      }
      if (messageId === ORIGINAL) await rest.editInteractionOriginal(applicationId, interaction.token, text);
      else await rest.editFollowup(applicationId, interaction.token, messageId, text);
    },

    typing(target): Promise<void> {
      // Discord already shows "thinking" for a deferred command.
      if (target.replyTo?.startsWith(INTERACTION) === true) return Promise.resolve();
      return active().rest.triggerTyping(placeToPost(target));
    },

    accept(target): Promise<void> | undefined {
      if (target.replyTo?.startsWith(INTERACTION) !== true) return undefined;
      try {
        const interaction = interactionOf(target);
        if (interaction === null || interaction.state !== 'new') return undefined;
        // The first answer is due within 3 seconds, so "thinking" is shown before any model work starts.
        interactions.set(interaction.id, { token: interaction.token, state: 'deferred' });
        return active().rest.interactionCallback(interaction.id, interaction.token, { kind: 'defer' });
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error('That command can no longer be answered.'));
      }
    },

    async locate(target): Promise<GatewayTarget | null> {
      if (target.threadId !== undefined) return target;
      if (threadParents.get(target.channelId) === undefined) noteChannel(await active().rest.getChannel(target.channelId));
      // Not remembered when the lookup failed: the next message asks again.
      const { replyTo: _replyTo, ...known } = target;
      return { ...known, ...placeOf(target.channelId) };
    },

    lostConnection: (err) => err instanceof DiscordRestError && err.kind === 'network',
    // Intents are part of the first frame, so a change of "When it answers" needs a new connection.
    allMessagesAtConnect: true,
  };
}
