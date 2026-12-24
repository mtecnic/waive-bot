import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isBrokerHandle } from '../../../shared/broker';
import { TelegramToken } from '../../../shared/gateway';
import type { GatewayTokenCheck } from '../../../shared/gateway';
import type { GatewayAdapter, GatewayAdapterContext, GatewayInbound, GatewayTarget } from '../types';
import { TelegramApi, TelegramError } from './api';
import { createOwnerDm, relayPress } from './ownerDm';
import type { Connection, OwnerDm, OwnerDmOptions } from './ownerDm';
import { writeFileAtomic } from '../../fsRetry';

/**
 * Telegram as an adapter of the gateway core, through the Bot API with long
 * polling (`getUpdates`). Every connection is outbound; nothing listens.
 *
 * NOT TESTED AGAINST THE REAL SERVICE. It is written from the public Bot API
 * documentation (core.telegram.org/bots/api) and tested against the stand-in
 * server in test/fixtures/mockTelegram.ts only.
 *
 * Private chats are direct messages, so pairing applies. In groups the bot
 * reports a message only when it is mentioned by @username or replied to;
 * whether the group is one the owner allowed is the core's decision.
 *
 * When the owner chose "every message in the ticked groups", the other
 * text messages of a group are reported too (as kind 'message'). Telegram
 * itself only delivers those to a bot whose group privacy was switched off
 * with BotFather (/setprivacy) or that is an administrator of the group;
 * with privacy on, nothing more arrives and nothing more is answered.
 *
 * The token sits in the request path (telegram/api.ts), so nothing here logs
 * an address, and what was read is remembered as a number only
 * (`state.json`: the next update to ask for).
 *
 * What the app itself sends to the owner's private chat, and the buttons
 * they press there, is in telegram/ownerDm.ts.
 */

export const TELEGRAM_MESSAGE_LIMIT = 4096;
/** Long polling: Telegram holds the request open this many seconds when there is nothing new. */
const POLL_TIMEOUT_S = 25;
const BACKOFF_FIRST_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
/** "typing" is shown for 5 seconds or until a message arrives (sendChatAction). */
const TYPING_REPEAT_MS = 4_000;
/** Telegram allows about one message a second per chat and fewer in groups; edits count. */
const EDIT_INTERVAL_MS = 2_000;
const MAX_CHATS_REMEMBERED = 100;

export const TELEGRAM_TEXT = {
  malformedToken: 'That does not look like a Telegram bot token. Copy it again from BotFather: it is a number, a colon and a long code.',
  badToken: 'Telegram did not accept that bot token. Ask BotFather for the token again (or a new one) and paste it here.',
  notABot: 'That token does not belong to a bot.',
  unreachable: 'Could not reach Telegram. Check your internet connection and try again.',
  conflict: "Another program is already reading this bot's messages. A Telegram bot can be run from one place at a time: stop the other one, then connect again.",
} as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function idOf(value: unknown): string | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : null;
}

function describe(err: unknown): string {
  if (!(err instanceof TelegramError)) return TELEGRAM_TEXT.unreachable;
  if (err.kind === 'auth') return TELEGRAM_TEXT.badToken;
  if (err.kind === 'conflict') return TELEGRAM_TEXT.conflict;
  return err.message;
}

/**
 * A reply is sent as plain text, where "@name" still notifies that person.
 * A zero-width space after the @ keeps the text readable and stops model
 * output from pinging people. E-mail addresses are left alone.
 */
export function quietMentions(text: string): string {
  return text.replace(/(^|[^\w.])@(?=\w{3,})/g, '$1@​');
}

async function readOffset(file: string): Promise<number> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    const offset = asRecord(parsed)?.offset;
    return typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  } catch {
    return 0;
  }
}

async function writeOffset(file: string, offset: number): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  // A whole file or the old one: a half-written number would replay or skip messages.
  await writeFileAtomic(file, JSON.stringify({ offset }), { mode: 0o600 });
}

interface Run extends Connection {
  abort: AbortController;
  botUserId: string;
  botUsername: string;
}

export function createTelegramAdapter(options: OwnerDmOptions = {}): GatewayAdapter & OwnerDm {
  let run: Run | null = null;
  /** Pressed buttons are asked for only where somebody hears of them. */
  const wanted = options.onApprovalPress !== undefined ? ['message', 'callback_query'] : ['message'];
  /** Groups the bot was addressed in, so the owner can pick them in the app. Names are shown, never used to decide. */
  const chats = new Map<string, string>();

  function apiFor(token: string, ctx: Pick<GatewayAdapterContext, 'fetch' | 'apiBase'> & Partial<Pick<GatewayAdapterContext, 'timers'>>, signal?: AbortSignal): TelegramApi {
    const timers = ctx.timers;
    return new TelegramApi({
      token,
      fetch: ctx.fetch,
      sleep: (ms) => new Promise((resolve) => (timers !== undefined ? timers.setTimeout(resolve, ms) : setTimeout(resolve, ms))),
      ...(ctx.apiBase !== undefined ? { apiBase: ctx.apiBase } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
  }

  async function whoAmI(api: TelegramApi): Promise<GatewayTokenCheck & { username?: string }> {
    const me = asRecord(await api.call('getMe', {}));
    const botUserId = idOf(me?.id);
    if (me === null || botUserId === null || me.is_bot !== true) return { ok: false, error: TELEGRAM_TEXT.notABot };
    const username = typeof me.username === 'string' ? me.username : '';
    const first = typeof me.first_name === 'string' ? me.first_name : '';
    return { ok: true, botUserId, botName: (first || username || 'Bot').slice(0, 100), ...(username !== '' ? { username } : {}) };
  }

  /** One update from getUpdates, turned into what the core understands; null when it is nothing to answer. */
  function inboundOf(active: Run, update: Record<string, unknown>): GatewayInbound | null {
    const message = asRecord(update.message);
    const chat = asRecord(message?.chat);
    const from = asRecord(message?.from);
    const chatId = idOf(chat?.id);
    const messageId = idOf(message?.message_id);
    const senderId = idOf(from?.id);
    if (message === null || chat === null || from === null || chatId === null || messageId === null || senderId === null) return null;
    // Photos, stickers, joins and the like carry no text and are not answered.
    if (typeof message.text !== 'string') return null;
    if (senderId === active.botUserId) return null;
    const name = [from.first_name, from.last_name].filter((part): part is string => typeof part === 'string' && part !== '').join(' ') || (typeof from.username === 'string' ? from.username : 'Someone');
    const sender = { id: senderId, name: name.slice(0, 100), isBot: from.is_bot === true };
    const text = message.text;

    if (chat.type === 'private') {
      // "/start" is what Telegram sends when someone opens the bot; it is a greeting, not a question.
      return { platform: 'telegram', conversationId: chatId, kind: 'dm', sender, text: /^\/start(\s|$)/.test(text) ? '' : text, target: { channelId: chatId }, messageId };
    }
    if (chat.type !== 'group' && chat.type !== 'supergroup') return null;

    const handle = active.botUsername === '' ? null : new RegExp(`@${active.botUsername}\\b`, 'gi');
    const mentioned = handle !== null && handle.test(text);
    const repliedTo = idOf(asRecord(asRecord(message.reply_to_message)?.from)?.id) === active.botUserId;
    const addressed = mentioned || repliedTo;
    if (!addressed && active.ctx.allMessages?.() !== true) return null;
    // A command for some bot ("/weather", "/start@otherbot") is not conversation.
    if (!addressed && text.startsWith('/')) return null;
    if (!chats.has(chatId) && chats.size < MAX_CHATS_REMEMBERED) {
      chats.set(chatId, (typeof chat.title === 'string' ? chat.title : 'Group').replace(/[\r\n\t]+/g, ' ').slice(0, 100));
      active.ctx.onChannels();
    }
    return {
      platform: 'telegram',
      conversationId: chatId,
      kind: addressed ? 'mention' : 'message',
      sender,
      text: handle !== null ? text.replace(handle, ' ') : text,
      target: { channelId: chatId, replyTo: messageId },
      messageId,
      shared: true,
    };
  }

  async function poll(active: Run): Promise<void> {
    const { ctx, api } = active;
    const wait = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        const timer = ctx.timers.setTimeout(done, ms);
        function done(): void {
          ctx.timers.clearTimeout(timer);
          active.abort.signal.removeEventListener('abort', done);
          resolve();
        }
        active.abort.signal.addEventListener('abort', done, { once: true });
      });
    // In a test build the stand-in answers at once and the bot waits `pollMs` between questions.
    const timeoutS = ctx.pollMs !== undefined ? 0 : POLL_TIMEOUT_S;
    const firstBackoff = ctx.pollMs ?? BACKOFF_FIRST_MS;
    let offset = await readOffset(ctx.stateFile);
    let backoff = firstBackoff;
    while (run === active && !active.abort.signal.aborted) {
      let updates: unknown;
      try {
        updates = await api.call('getUpdates', { offset, timeout: timeoutS, allowed_updates: wanted }, { timeoutMs: (timeoutS + 10) * 1000 });
      } catch (err) {
        if (run !== active || active.abort.signal.aborted) return;
        if (err instanceof TelegramError && (err.kind === 'auth' || err.kind === 'conflict')) {
          // The token was revoked, or the bot is being run from somewhere else: trying again cannot help.
          active.online = false;
          ctx.onState({ state: 'error', error: describe(err) });
          return;
        }
        if (active.online) {
          active.online = false;
          ctx.onState({ state: 'connecting' });
        }
        ctx.log(`telegram could not ask for new messages (${err instanceof TelegramError ? err.kind : 'unknown'})`);
        // Told to slow down: wait exactly as long as asked. Anything else: wait longer each time.
        const pause = err instanceof TelegramError && err.kind === 'rate_limit' && err.retryAfterMs !== undefined ? err.retryAfterMs : backoff;
        if (!(err instanceof TelegramError && err.kind === 'rate_limit')) backoff = Math.min(BACKOFF_MAX_MS, backoff * 2);
        await wait(pause);
        continue;
      }
      if (run !== active) return;
      backoff = firstBackoff;
      if (!active.online) {
        active.online = true;
        ctx.onState({ state: 'online' });
      }

      const list = (Array.isArray(updates) ? updates : []).map(asRecord).filter((u): u is Record<string, unknown> => u !== null);
      let next = offset;
      for (const update of list) if (typeof update.update_id === 'number' && update.update_id >= next) next = update.update_id + 1;
      if (next !== offset) {
        offset = next;
        // Written before the messages are handed on: after a crash a message is skipped rather than answered twice,
        // which matters once an answer can use tools.
        await writeOffset(ctx.stateFile, offset).catch(() => ctx.log('telegram could not remember where it left off'));
      }
      for (const update of list) {
        if (run !== active) return;
        const pressed = asRecord(update.callback_query);
        if (pressed !== null) {
          // Not waited for: what the main process does with an answer must not keep the next message from being read.
          void relayPress(active, pressed, options, () => run === active);
          continue;
        }
        try {
          const inbound = inboundOf(active, update);
          if (inbound !== null) ctx.onInbound(inbound);
        } catch {
          ctx.log('telegram could not read an update');
        }
      }
      if (ctx.pollMs !== undefined) await wait(ctx.pollMs);
    }
  }

  function active(): Run {
    if (run === null) throw new TelegramError('network', 'The bot was stopped.');
    return run;
  }

  function stopRun(): void {
    const old = run;
    run = null;
    old?.abort.abort();
    chats.clear();
  }

  return {
    ...createOwnerDm(options, () => run),
    platform: 'telegram',
    label: 'Telegram',
    limits: { maxMessageChars: TELEGRAM_MESSAGE_LIMIT, minEditIntervalMs: EDIT_INTERVAL_MS, supportsEdit: true, typingRepeatMs: TYPING_REPEAT_MS },
    texts: {
      channelNotAllowed: "I can't answer in this group yet. The person who runs this bot needs to allow this group in waivebot first.",
      emptyPrompt: 'Mention me together with a question and I will answer.',
    },
    surfaceRules: 'Your reply is shown in Telegram as plain text. Do not use Markdown, tables or headings; write short paragraphs and simple lists with dashes.',
    channels: () => [...chats].map(([id, name]) => ({ id, name })),

    async checkToken(tokens, ctx): Promise<GatewayTokenCheck> {
      // The shape is checked first: text that cannot be a token is never sent anywhere.
      // A stand-in from the main process (which checked the real token's shape itself) is accepted as it is.
      const token = isBrokerHandle(tokens.bot) ? { success: true as const, data: tokens.bot } : TelegramToken.safeParse(tokens.bot);
      if (!token.success || tokens.app !== undefined) return { ok: false, error: TELEGRAM_TEXT.malformedToken };
      try {
        const { username: _username, ...who } = await whoAmI(apiFor(token.data, ctx));
        return who;
      } catch (err) {
        return { ok: false, error: describe(err) };
      }
    },

    async start(ctx): Promise<void> {
      stopRun();
      const token = await ctx.resolveToken('bot').catch(() => null);
      if (token === null || token === '') {
        ctx.onState({ state: 'error', error: 'No bot token is saved yet. Paste your bot token to connect.' });
        return;
      }
      const abort = new AbortController();
      const mine: Run = { ctx, api: apiFor(token, ctx, abort.signal), abort, online: false, botUserId: '', botUsername: '' };
      run = mine;
      try {
        const who = await whoAmI(mine.api);
        if (run !== mine) return;
        if (!who.ok || who.botUserId === undefined) {
          ctx.onState({ state: 'error', error: who.error ?? TELEGRAM_TEXT.badToken });
          return;
        }
        mine.botUserId = who.botUserId;
        mine.botUsername = (who.username ?? '').replace(/[^A-Za-z0-9_]/g, '');
        mine.online = true;
        ctx.onState({ state: 'online', botUserId: who.botUserId, ...(who.botName !== undefined ? { botName: who.botName } : {}) });
      } catch (err) {
        if (run !== mine) return;
        ctx.onState({ state: 'error', error: describe(err), retry: err instanceof TelegramError && (err.kind === 'network' || err.kind === 'server') });
        return;
      }
      if (run !== mine) return;
      void poll(mine).catch(() => ctx.log('telegram stopped reading messages unexpectedly'));
    },

    stop(): Promise<void> {
      stopRun();
      return Promise.resolve();
    },

    async send(target: GatewayTarget, text: string, { first }): Promise<string> {
      const sent = asRecord(
        await active().api.call(
          'sendMessage',
          {
            chat_id: Number(target.channelId),
            text: quietMentions(text),
            link_preview_options: { is_disabled: true },
            // Shown as an answer to the question when that message still exists.
            ...(first && target.replyTo !== undefined ? { reply_parameters: { message_id: Number(target.replyTo), allow_sending_without_reply: true } } : {}),
          },
          { obeyRateLimit: true },
        ),
      );
      const id = idOf(sent?.message_id);
      if (id === null) throw new TelegramError('bad_request', 'Telegram did not say which message it stored.');
      return id;
    },

    async edit(target: GatewayTarget, messageId: string, text: string): Promise<void> {
      try {
        await active().api.call('editMessageText', { chat_id: Number(target.channelId), message_id: Number(messageId), text: quietMentions(text), link_preview_options: { is_disabled: true } }, { obeyRateLimit: true });
      } catch (err) {
        // Telegram refuses an edit that changes nothing; the message already says what it should.
        if (err instanceof TelegramError && err.kind === 'bad_request' && /not modified/i.test(err.message)) return;
        throw err;
      }
    },

    async typing(target: GatewayTarget): Promise<void> {
      await active().api.call('sendChatAction', { chat_id: Number(target.channelId), action: 'typing' });
    },

    lostConnection: (err) => err instanceof TelegramError && err.kind === 'network',
  };
}
