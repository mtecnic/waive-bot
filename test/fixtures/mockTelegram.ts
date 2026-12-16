import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WAIT_MS } from './waits';

/**
 * A stand-in for the Telegram Bot API, written from its public documentation
 * (core.telegram.org/bots/api). It answers `getMe`, `getUpdates` (with the
 * offset rule: an update is forgotten once a later offset is asked for),
 * `sendMessage`, `editMessageText` and `sendChatAction`, records every
 * request, answers 401 for a token it does not know, and can be told to
 * answer 429 or another failure for the next calls of a method.
 *
 * It is not Telegram: nothing here proves the bot works against the real
 * service.
 */

export const MOCK_TELEGRAM_TOKEN = '123456:AAmockTelegramTokenForTests_0123456789';

export interface RecordedTelegramRequest {
  /** The API method, e.g. `sendMessage`. Never the path: the path holds the token. */
  method: string;
  /** Whether the path carried the token this server knows. */
  tokenOk: boolean;
  body: Record<string, unknown>;
  status: number;
}

export interface TelegramBotMessage {
  messageId: number;
  chatId: number;
  text: string;
  /** Each later text of this message, in order. */
  edits: string[];
  replyTo?: number;
}

export interface MockTelegramUser {
  id: number;
  first_name: string;
  username?: string;
  is_bot?: boolean;
}

export class MockTelegram {
  token = MOCK_TELEGRAM_TOKEN;
  bot = { id: 987654321, is_bot: true, first_name: 'Shop Helper', username: 'shop_helper_bot' };
  readonly requests: RecordedTelegramRequest[] = [];
  readonly messages: TelegramBotMessage[] = [];
  /** Chats a "typing" action was sent to, in order. */
  readonly typing: number[] = [];
  /** Every offset a getUpdates call asked from, in order. */
  readonly offsets: number[] = [];
  private readonly server: Server;
  private port = 0;
  private pending: { update_id: number; message: Record<string, unknown> }[] = [];
  private nextUpdateId = 1000;
  private nextMessageId = 1;
  private failures: { method: string; status: number; retryAfter?: number; remaining: number }[] = [];

  constructor() {
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** What to pass as `apiBase` (or WAIVEBOT_TEST_HOST's `telegramApiBase`). */
  get apiBase(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Polls until `check` returns something truthy; rejects when it has not by the limit, which is at least WAIT_MS (a limit for a failure, not a delay). */
  async waitFor<T>(check: () => T | undefined | null | false, timeoutMs = 4000, what = 'condition'): Promise<T> {
    const deadline = Date.now() + Math.max(timeoutMs, WAIT_MS);
    for (;;) {
      const value = check();
      if (value !== undefined && value !== null && value !== false) return value;
      if (Date.now() > deadline) throw new Error(`mock telegram: timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  messagesIn(chatId: number): TelegramBotMessage[] {
    return this.messages.filter((m) => m.chatId === chatId);
  }

  calls(method: string): RecordedTelegramRequest[] {
    return this.requests.filter((r) => r.method === method);
  }

  /** Queues a text message for the next getUpdates. Returns its update id. */
  emitMessage(opts: { from: MockTelegramUser; chat: { id: number; type: 'private' | 'group' | 'supergroup'; title?: string }; text?: string; replyToBot?: boolean; extra?: Record<string, unknown> }): number {
    const updateId = this.nextUpdateId;
    this.nextUpdateId += 1;
    const messageId = this.nextMessageId;
    this.nextMessageId += 1;
    this.pending.push({
      update_id: updateId,
      message: {
        message_id: messageId,
        date: 1_700_000_000,
        from: { is_bot: false, ...opts.from },
        chat: opts.chat,
        ...(opts.text !== undefined ? { text: opts.text } : {}),
        ...(opts.replyToBot === true ? { reply_to_message: { message_id: 1, from: this.bot, chat: opts.chat } } : {}),
        ...opts.extra,
      },
    });
    return updateId;
  }

  /** A private message from `from` (the chat id of a private chat is the person's id). */
  emitDm(from: MockTelegramUser, text: string): number {
    return this.emitMessage({ from, chat: { id: from.id, type: 'private' }, text });
  }

  /** The next `times` calls of `method` answer 429 with this many seconds to wait. */
  rateLimitNext(method: string, retryAfterSeconds: number, times = 1): void {
    this.failures.push({ method, status: 429, retryAfter: retryAfterSeconds, remaining: times });
  }

  /** The next `times` calls of `method` fail with `status`. */
  failNext(method: string, status: number, times = 1): void {
    this.failures.push({ method, status, remaining: times });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (typeof parsed === 'object' && parsed !== null) body = parsed as Record<string, unknown>;
    } catch {
      body = {};
    }
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(new URL(req.url ?? '/', 'http://localhost').pathname);
    const method = match?.[2] ?? '';
    const record: RecordedTelegramRequest = { method, tokenOk: match?.[1] === this.token, body, status: 0 };
    this.requests.push(record);
    const reply = (status: number, json: unknown, headers: Record<string, string> = {}): void => {
      record.status = status;
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(json));
    };
    const fail = (status: number, description: string, parameters?: Record<string, unknown>): void =>
      reply(status, { ok: false, error_code: status, description, ...(parameters !== undefined ? { parameters } : {}) });

    if (match === null) return fail(404, 'Not Found');
    if (!record.tokenOk) return fail(401, 'Unauthorized');
    const failure = this.failures.find((f) => f.method === method && f.remaining > 0);
    if (failure !== undefined) {
      failure.remaining -= 1;
      if (failure.status === 429) return fail(429, `Too Many Requests: retry after ${failure.retryAfter ?? 1}`, { retry_after: failure.retryAfter ?? 1 });
      return fail(failure.status, failure.status === 409 ? 'Conflict: terminated by other getUpdates request' : 'Internal Server Error');
    }

    switch (method) {
      case 'getMe':
        return reply(200, { ok: true, result: this.bot });
      case 'getUpdates': {
        const offset = typeof body.offset === 'number' ? body.offset : 0;
        this.offsets.push(offset);
        // "An update is considered confirmed as soon as getUpdates is called with an offset higher than its update_id."
        this.pending = this.pending.filter((u) => u.update_id >= offset);
        return reply(200, { ok: true, result: this.pending });
      }
      case 'sendMessage': {
        if (typeof body.chat_id !== 'number' || typeof body.text !== 'string' || body.text === '') return fail(400, 'Bad Request: message text is empty');
        if (body.text.length > 4096) return fail(400, 'Bad Request: message is too long');
        const replyTo = (body.reply_parameters as { message_id?: unknown } | undefined)?.message_id;
        const message: TelegramBotMessage = { messageId: this.nextMessageId, chatId: body.chat_id, text: body.text, edits: [], ...(typeof replyTo === 'number' ? { replyTo } : {}) };
        this.nextMessageId += 1;
        this.messages.push(message);
        return reply(200, { ok: true, result: { message_id: message.messageId, chat: { id: body.chat_id }, text: body.text } });
      }
      case 'editMessageText': {
        const message = this.messages.find((m) => m.messageId === body.message_id && m.chatId === body.chat_id);
        if (message === undefined || typeof body.text !== 'string') return fail(400, 'Bad Request: message to edit not found');
        if (body.text.length > 4096) return fail(400, 'Bad Request: message is too long');
        if (message.text === body.text) return fail(400, 'Bad Request: message is not modified');
        message.text = body.text;
        message.edits.push(body.text);
        return reply(200, { ok: true, result: { message_id: message.messageId } });
      }
      case 'sendChatAction':
        if (typeof body.chat_id === 'number') this.typing.push(body.chat_id);
        return reply(200, { ok: true, result: true });
      default:
        return fail(404, 'Not Found: method not found');
    }
  }
}

export async function startMockTelegram(): Promise<MockTelegram> {
  const mock = new MockTelegram();
  await mock.start();
  return mock;
}
