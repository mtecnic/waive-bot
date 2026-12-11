import { isBrokerHandle } from '../../../shared/broker';
import { SlackAppToken, SlackBotToken } from '../../../shared/gateway';
import type { GatewayTokenCheck } from '../../../shared/gateway';
import type { GatewayAdapter, GatewayAdapterContext, GatewayInbound, GatewayTarget } from '../types';
import { SlackApi, SlackError } from './api';

/**
 * Slack as an adapter of the gateway core, in Socket Mode: the bot asks
 * Slack for a one-time WebSocket address (`apps.connections.open`, with the
 * app-level token), connects out to it, and receives events over that
 * socket. Nothing listens on this computer and no public address is needed.
 * Replies go out through the Web API with the bot token.
 *
 * NOT TESTED AGAINST THE REAL SERVICE. It is written from Slack's public
 * documentation (api.slack.com/apis/socket-mode, api.slack.com/web) and
 * tested against the stand-in server in test/fixtures/mockSlack.ts only.
 *
 * It reports direct messages (`message` events of channel type `im`) and
 * mentions (`app_mention`). When the owner chose "every message in the
 * ticked channels", `message` events of public and private channels are
 * reported too (as kind 'message'). Slack sends those only to an app that
 * subscribed to `message.channels` / `message.groups` and has the matching
 * history permission; without them nothing more arrives. Its own messages and those of other bots are
 * never reported. Every envelope is acknowledged by its `envelope_id`, as
 * Socket Mode requires, whether or not the event is one the bot answers.
 */

/** Slack accepts far longer text, but asks apps to stay near 4,000 characters; escaping can lengthen a message. */
export const SLACK_MESSAGE_LIMIT = 3500;
/** chat.update is limited to roughly 50 a minute per workspace. */
const EDIT_INTERVAL_MS = 1500;
const BACKOFF_FIRST_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
const START_WAIT_MS = 20_000;
const MAX_NAMES_REMEMBERED = 500;
const MAX_CHANNELS_REMEMBERED = 100;
const SLACK_ID = /^[A-Z0-9]{2,30}$/;

export const SLACK_TEXT = {
  malformedTokens: 'Slack needs two tokens: the bot token, which starts with xoxb-, and the app-level token, which starts with xapp-. Copy both again from your Slack app\'s pages.',
  badBotToken: 'Slack did not accept the bot token (the one that starts with xoxb-). Copy it again from "OAuth & Permissions" in your Slack app.',
  badAppToken: 'Slack did not accept the app-level token (the one that starts with xapp-). Create one under "Basic Information", with the connections:write scope, and paste it here.',
  socketModeOff: 'Socket Mode is switched off for this Slack app. Switch it on under "Socket Mode" in your Slack app, then connect again.',
  unreachable: 'Could not reach Slack. Check your internet connection and try again.',
} as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function slackId(value: unknown): string | null {
  return typeof value === 'string' && SLACK_ID.test(value) ? value : null;
}

/**
 * Slack reads `<...>` as a link, a mention or a broadcast (`<!channel>`).
 * Escaping the three control characters, as Slack's own rules ask, makes a
 * reply plain text: nothing the model writes can notify anyone.
 */
export function escapeSlack(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** What a person typed arrives escaped and with links wrapped; the model is given what they saw. */
export function readSlackText(text: string): string {
  return text
    .replace(/<(https?:[^|>\s]+)(\|[^>]*)?>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function isLoopback(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

/**
 * Where the socket may connect. Slack's address must be `wss` on a Slack
 * host. Plain `ws` is accepted only when the API itself was pointed at this
 * computer for a test, and then only to this computer.
 */
export function socketAddressAllowed(url: string, apiBase: string | undefined): boolean {
  try {
    const u = new URL(url);
    if (apiBase !== undefined && isLoopback(new URL(apiBase).hostname)) return (u.protocol === 'ws:' || u.protocol === 'wss:') && isLoopback(u.hostname);
    return u.protocol === 'wss:' && (u.hostname === 'slack.com' || u.hostname.endsWith('.slack.com'));
  } catch {
    return false;
  }
}

interface Run {
  ctx: GatewayAdapterContext;
  api: SlackApi;
  abort: AbortController;
  botToken: string;
  appToken: string;
  botUserId: string;
  socket: WebSocket | null;
  retryTimer: unknown;
  attempt: number;
}

export function createSlackAdapter(): GatewayAdapter {
  let run: Run | null = null;
  /** Channels the bot was mentioned in, so the owner can pick them in the app. */
  const channels = new Map<string, string>();
  /** Person -> display name, asked once. Shown, never used to decide. */
  const names = new Map<string, string>();
  let startWaiter: (() => void) | null = null;

  function apiFor(ctx: Pick<GatewayAdapterContext, 'fetch' | 'apiBase'> & Partial<Pick<GatewayAdapterContext, 'timers'>>, signal?: AbortSignal): SlackApi {
    const timers = ctx.timers;
    return new SlackApi({
      fetch: ctx.fetch,
      sleep: (ms) => new Promise((resolve) => (timers !== undefined ? timers.setTimeout(resolve, ms) : setTimeout(resolve, ms))),
      ...(ctx.apiBase !== undefined ? { apiBase: ctx.apiBase } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
  }

  async function whoAmI(api: SlackApi, botToken: string): Promise<GatewayTokenCheck> {
    const me = await api.call('auth.test', botToken);
    const botUserId = slackId(me.user_id);
    // A token that is not a bot's has no bot_id.
    if (botUserId === null || typeof me.bot_id !== 'string') return { ok: false, error: SLACK_TEXT.badBotToken };
    const teamId = slackId(me.team_id);
    return {
      ok: true,
      botUserId,
      botName: (typeof me.user === 'string' && me.user !== '' ? me.user : 'Bot').slice(0, 100),
      ...(teamId !== null ? { teamId } : {}),
      ...(typeof me.team === 'string' ? { teamName: me.team.slice(0, 100) } : {}),
    };
  }

  async function nameOf(active: Run, userId: string): Promise<string> {
    const known = names.get(userId);
    if (known !== undefined) return known;
    let name = userId;
    try {
      const user = asRecord((await active.api.call('users.info', active.botToken, { user: userId })).user);
      const profile = asRecord(user?.profile);
      const found = [profile?.display_name, user?.real_name, user?.name].find((value): value is string => typeof value === 'string' && value !== '');
      if (found !== undefined) name = found.replace(/[\r\n\t]+/g, ' ').slice(0, 100);
    } catch {
      // Without the users:read permission the id is shown instead; the owner can still tell people apart by it.
    }
    if (names.size >= MAX_NAMES_REMEMBERED) names.clear();
    names.set(userId, name);
    return name;
  }

  function settleStart(): void {
    const waiter = startWaiter;
    startWaiter = null;
    waiter?.();
  }

  async function onEvent(active: Run, event: Record<string, unknown>): Promise<void> {
    const userId = slackId(event.user);
    const channelId = slackId(event.channel);
    const ts = typeof event.ts === 'string' && /^\d{1,12}\.\d{1,8}$/.test(event.ts) ? event.ts : null;
    if (userId === null || channelId === null || ts === null || typeof event.text !== 'string') return;
    // Its own messages, other bots' messages, and edits, joins and the like (which carry a subtype) are not answered.
    if (userId === active.botUserId || event.bot_id !== undefined || event.subtype !== undefined) return;
    const messageId = ts.replace('.', '-');
    const text = readSlackText(event.text);

    let inbound: GatewayInbound;
    if (event.type === 'message' && event.channel_type === 'im') {
      inbound = { platform: 'slack', conversationId: channelId, kind: 'dm', sender: { id: userId, name: await nameOf(active, userId), isBot: false }, text, target: { channelId }, messageId };
    } else if (event.type === 'message' && (event.channel_type === 'channel' || event.channel_type === 'group')) {
      if (active.ctx.allMessages?.() !== true) return;
      // A message that mentions the bot also arrives as `app_mention`; that one is the one answered.
      if (new RegExp(`<@${active.botUserId}(\\|[^>]*)?>`).test(event.text)) return;
      const threadTs = typeof event.thread_ts === 'string' && /^\d{1,12}\.\d{1,8}$/.test(event.thread_ts) ? event.thread_ts : undefined;
      inbound = {
        platform: 'slack',
        conversationId: channelId,
        kind: 'message',
        sender: { id: userId, name: await nameOf(active, userId), isBot: false },
        text,
        target: { channelId, ...(threadTs !== undefined ? { replyTo: threadTs } : {}) },
        messageId,
        shared: true,
      };
    } else if (event.type === 'app_mention') {
      if (!channels.has(channelId) && channels.size < MAX_CHANNELS_REMEMBERED) {
        channels.set(channelId, channelId);
        active.ctx.onChannels();
        void active.api
          .call('conversations.info', active.botToken, { channel: channelId })
          .then((info) => {
            const name = asRecord(info.channel)?.name;
            if (run === active && typeof name === 'string' && name !== '') {
              channels.set(channelId, `#${name.slice(0, 80)}`);
              active.ctx.onChannels();
            }
          })
          .catch(() => undefined);
      }
      const threadTs = typeof event.thread_ts === 'string' && /^\d{1,12}\.\d{1,8}$/.test(event.thread_ts) ? event.thread_ts : undefined;
      inbound = {
        platform: 'slack',
        conversationId: channelId,
        kind: 'mention',
        sender: { id: userId, name: await nameOf(active, userId), isBot: false },
        text: text.replace(new RegExp(`<@${active.botUserId}(\\|[^>]*)?>`, 'g'), ' '),
        // An answer to a question asked inside a thread stays in that thread.
        target: { channelId, ...(threadTs !== undefined ? { replyTo: threadTs } : {}) },
        messageId,
        shared: true,
      };
    } else return;
    if (run === active) active.ctx.onInbound(inbound);
  }

  function reconnectSoon(active: Run): void {
    if (run !== active || active.retryTimer !== null) return;
    active.ctx.onState({ state: 'connecting' });
    const first = active.ctx.pollMs ?? BACKOFF_FIRST_MS;
    const delay = Math.min(BACKOFF_MAX_MS, first * 2 ** active.attempt);
    active.attempt += 1;
    active.retryTimer = active.ctx.timers.setTimeout(() => {
      active.retryTimer = null;
      void connect(active);
    }, delay);
  }

  /** Asks for a fresh one-time address and connects to it. Failures that waiting can cure are tried again. */
  async function connect(active: Run): Promise<void> {
    if (run !== active) return;
    const { ctx } = active;
    let url: string;
    try {
      const opened = await active.api.call('apps.connections.open', active.appToken);
      url = typeof opened.url === 'string' ? opened.url : '';
    } catch (err) {
      if (run !== active) return;
      if (err instanceof SlackError && err.kind === 'auth') {
        ctx.onState({ state: 'error', error: SLACK_TEXT.badAppToken });
        return;
      }
      ctx.log(`slack could not ask for a connection (${err instanceof SlackError ? err.kind : 'unknown'})`);
      reconnectSoon(active);
      return;
    }
    if (run !== active) return;
    if (!socketAddressAllowed(url, ctx.apiBase)) {
      // Never connected to: the address is not Slack's.
      ctx.log('slack handed out an address that is not allowed');
      ctx.onState({ state: 'error', error: SLACK_TEXT.unreachable });
      return;
    }

    const WS = ctx.WebSocketImpl ?? WebSocket;
    let socket: WebSocket;
    try {
      socket = new WS(url);
    } catch {
      reconnectSoon(active);
      return;
    }
    active.socket = socket;
    let finished = false;
    /** Set when Slack says it will close this socket, so the close that follows is not a surprise. */
    const lost = (): void => {
      if (finished) return;
      finished = true;
      if (active.socket === socket) active.socket = null;
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      reconnectSoon(active);
    };
    socket.addEventListener('message', (message: MessageEvent) => {
      if (run !== active || finished) return;
      let frame: Record<string, unknown> | null;
      try {
        frame = asRecord(JSON.parse(typeof message.data === 'string' ? message.data : ''));
      } catch {
        frame = null;
      }
      if (frame === null) return;
      if (frame.type === 'hello') {
        active.attempt = 0;
        ctx.onState({ state: 'online' });
        settleStart();
        return;
      }
      if (frame.type === 'disconnect') {
        if (frame.reason === 'link_disabled') {
          finished = true;
          ctx.onState({ state: 'error', error: SLACK_TEXT.socketModeOff });
          return;
        }
        // "warning" and "refresh_requested": Slack is about to close this socket; a new address is asked for.
        lost();
        return;
      }
      // Acknowledged first and always, even for events the bot does not answer: Slack sends an unacknowledged envelope again.
      const envelopeId = typeof frame.envelope_id === 'string' && frame.envelope_id.length <= 100 ? frame.envelope_id : null;
      if (envelopeId !== null) {
        try {
          socket.send(JSON.stringify({ envelope_id: envelopeId }));
        } catch {
          ctx.log('slack could not acknowledge an event');
        }
      }
      if (frame.type !== 'events_api') return;
      const payload = asRecord(frame.payload);
      const event = asRecord(payload?.event);
      if (event === null) return;
      onEvent(active, event).catch(() => ctx.log('slack could not read an event'));
    });
    socket.addEventListener('close', lost);
    socket.addEventListener('error', lost);
  }

  function active(): Run {
    if (run === null) throw new SlackError('network', 'The bot was stopped.');
    return run;
  }

  function stopRun(): void {
    const old = run;
    run = null;
    if (old !== null) {
      old.abort.abort();
      if (old.retryTimer !== null) old.ctx.timers.clearTimeout(old.retryTimer);
      try {
        old.socket?.close(1000);
      } catch {
        // Already closed.
      }
    }
    channels.clear();
    names.clear();
    settleStart();
  }

  return {
    platform: 'slack',
    label: 'Slack',
    // Slack shows no "is typing" for apps in Socket Mode, and its own guidance is to edit sparingly.
    limits: { maxMessageChars: SLACK_MESSAGE_LIMIT, minEditIntervalMs: EDIT_INTERVAL_MS, supportsEdit: true, typingRepeatMs: 0 },
    bold: (text) => `*${text}*`,
    surfaceRules: 'Your reply is shown in Slack. Use only Slack\'s simple marks: *bold*, _italic_, `code`, and lists with dashes. No headings, tables or links in angle brackets.',
    channels: () => [...channels].map(([id, name]) => ({ id, name })),

    async checkToken(tokens, ctx): Promise<GatewayTokenCheck> {
      // Shapes first: text that cannot be these tokens is never sent anywhere.
      // Stand-ins from the main process (which checked the real tokens' shapes itself) are accepted as they are.
      const bot = isBrokerHandle(tokens.bot) ? { success: true as const, data: tokens.bot } : SlackBotToken.safeParse(tokens.bot);
      const app = isBrokerHandle(tokens.app) ? { success: true as const, data: tokens.app } : SlackAppToken.safeParse(tokens.app);
      if (!bot.success || !app.success) return { ok: false, error: SLACK_TEXT.malformedTokens };
      const api = apiFor(ctx);
      let who: GatewayTokenCheck;
      try {
        who = await whoAmI(api, bot.data);
      } catch (err) {
        return { ok: false, error: err instanceof SlackError && err.kind === 'auth' ? SLACK_TEXT.badBotToken : err instanceof SlackError ? err.message : SLACK_TEXT.unreachable };
      }
      if (!who.ok) return who;
      try {
        // Proves the second token works. The address it returns is single-use and is simply not used.
        await api.call('apps.connections.open', app.data);
      } catch (err) {
        return { ok: false, error: err instanceof SlackError && (err.kind === 'auth' || err.kind === 'refused') ? SLACK_TEXT.badAppToken : err instanceof SlackError ? err.message : SLACK_TEXT.unreachable };
      }
      return who;
    },

    async start(ctx): Promise<void> {
      stopRun();
      const botToken = await ctx.resolveToken('bot').catch(() => null);
      const appToken = await ctx.resolveToken('app').catch(() => null);
      if (botToken === null || botToken === '' || appToken === null || appToken === '') {
        ctx.onState({ state: 'error', error: 'Both Slack tokens are needed. Paste the bot token and the app-level token to connect.' });
        return;
      }
      const abort = new AbortController();
      const mine: Run = { ctx, api: apiFor(ctx, abort.signal), abort, botToken, appToken, botUserId: '', socket: null, retryTimer: null, attempt: 0 };
      run = mine;
      try {
        const who = await whoAmI(mine.api, botToken);
        if (run !== mine) return;
        if (!who.ok || who.botUserId === undefined) {
          ctx.onState({ state: 'error', error: who.error ?? SLACK_TEXT.badBotToken });
          return;
        }
        mine.botUserId = who.botUserId;
        ctx.onState({ state: 'connecting', botUserId: who.botUserId, ...(who.botName !== undefined ? { botName: who.botName } : {}) });
      } catch (err) {
        if (run !== mine) return;
        const auth = err instanceof SlackError && err.kind === 'auth';
        ctx.onState({ state: 'error', error: auth ? SLACK_TEXT.badBotToken : err instanceof SlackError ? err.message : SLACK_TEXT.unreachable, retry: err instanceof SlackError && (err.kind === 'network' || err.kind === 'server') });
        return;
      }
      const ready = new Promise<void>((resolve) => {
        startWaiter = resolve;
        // The socket keeps trying on its own; the caller only waits this long for the first outcome.
        ctx.timers.setTimeout(() => {
          if (startWaiter === resolve) settleStart();
        }, START_WAIT_MS);
      });
      void connect(mine);
      await ready;
    },

    stop(): Promise<void> {
      stopRun();
      return Promise.resolve();
    },

    async send(target: GatewayTarget, text: string): Promise<string> {
      const { api, botToken } = active();
      const sent = await api.call('chat.postMessage', botToken, {
        channel: target.channelId,
        text: escapeSlack(text),
        // Names in the text stay text: "@channel" written by the model notifies nobody.
        link_names: false,
        unfurl_links: false,
        unfurl_media: false,
        ...(target.replyTo !== undefined ? { thread_ts: target.replyTo } : {}),
      });
      if (typeof sent.ts !== 'string') throw new SlackError('refused', 'Slack did not say which message it stored.');
      return sent.ts;
    },

    async edit(target: GatewayTarget, messageId: string, text: string): Promise<void> {
      const { api, botToken } = active();
      await api.call('chat.update', botToken, { channel: target.channelId, ts: messageId, text: escapeSlack(text), link_names: false });
    },

    typing: () => Promise.resolve(),

    lostConnection: (err) => err instanceof SlackError && err.kind === 'network',
  };
}
