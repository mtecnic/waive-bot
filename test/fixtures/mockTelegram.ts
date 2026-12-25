import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WAIT_MS } from './waits';

/**
 * A stand-in for the Telegram Bot API, written from its public documentation
 * (core.telegram.org/bots/api). It answers `getMe`, `getUpdates` (with the
 * offset rule: an update is forgotten once a later offset is asked for; and
 * only the kinds of update that were asked for are given out),
 * `sendMessage`, `editMessageText`, `editMessageReplyMarkup`,
 * `answerCallbackQuery` and `sendChatAction`, records every request, answers
 * 401 for a token it does not know, 403 in a chat whose person blocked the
 * bot, and can be told to answer 429 or another failure for the next calls of
 * a method. It refuses what the documentation rules out: a text that is empty
 * or too long, an entity that reaches outside the text or into another one,
 * button data of more than 64 bytes, an edit that changes nothing.
 *
 * What is this stand-in's own reading, because the documentation does not say
 * it in words: an edit with an empty keyboard, or without one, leaves the
 * message without buttons; the wording of a refusal; and that a press on a
 * button is only possible while the message shows it (`press`; `emitPress`
 * sends any press at all, as one that waited on Telegram's side would come).
 *
 * It is not Telegram: nothing here proves the bot works against the real
 * service.
 */

/** Which bot the stand-in says it is. Settings that have people in them before the bot connects need it: without it, they belong to nobody's bot. */
export const MOCK_TELEGRAM_BOT_ID = 987654321;
export const MOCK_TELEGRAM_TOKEN = '123456:AAmockTelegramTokenForTests_0123456789';

export interface RecordedTelegramRequest {
  /** The API method, e.g. `sendMessage`. Never the path: the path holds the token. */
  method: string;
  /** Whether the path carried the token this server knows. */
  tokenOk: boolean;
  body: Record<string, unknown>;
  status: number;
}

export interface TelegramEntity {
  type: string;
  offset: number;
  length: number;
}

export interface TelegramButton {
  text: string;
  data: string;
  style?: string;
}

export interface TelegramBotMessage {
  messageId: number;
  chatId: number;
  text: string;
  /** Each later text of this message, in order. */
  edits: string[];
  replyTo?: number;
  /** What is bold, a value or a quotation in the text as it is now. Absent: nothing. */
  entities?: TelegramEntity[] | undefined;
  /** The buttons the message shows now, row by row. Absent: none, or they were taken off. */
  keyboard?: TelegramButton[][] | undefined;
  /** The buttons it was sent with. Absent for a message without any. */
  sentButtons?: TelegramButton[];
}

/** How a pressed button was answered (`answerCallbackQuery`). */
export interface TelegramPressAnswer {
  id: string;
  /** What the presser was shown. Absent: only the waiting circle went away. */
  text?: string;
  alert: boolean;
}

export interface MockTelegramUser {
  id: number;
  first_name: string;
  username?: string;
  is_bot?: boolean;
}

/** Half of a character that has two halves (an emoji cut in the middle): not UTF-8 any more, which the documentation asks for in all requests. */
const HALF = /\p{Cs}/u;

const recordsIn = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null) : []);

function entitiesOf(body: Record<string, unknown>): TelegramEntity[] {
  return recordsIn(body.entities).map(({ type, offset, length }) => ({ type: String(type), offset: Number(offset), length: Number(length) }));
}

function keyboardOf(body: Record<string, unknown>): TelegramButton[][] {
  const rows = (body.reply_markup as { inline_keyboard?: unknown } | undefined)?.inline_keyboard;
  return (Array.isArray(rows) ? rows : [])
    .map((row) => recordsIn(row).map(({ text, callback_data: data, style }) => ({ text: String(text), data: String(data), ...(typeof style === 'string' ? { style } : {}) })))
    .filter((row) => row.length > 0);
}

const shown = (entities: TelegramEntity[], keyboard: TelegramButton[][]): Pick<TelegramBotMessage, 'entities' | 'keyboard'> => ({ entities: entities.length > 0 ? entities : undefined, keyboard: keyboard.length > 0 ? keyboard : undefined });

/** Why the documentation rules this message out, or null. */
function whatIsWrong(body: Record<string, unknown>): string | null {
  if (typeof body.text !== 'string' || body.text === '') return 'message text is empty';
  if (body.text.length > 4096) return 'message is too long';
  if (HALF.test(body.text)) return 'strings must be encoded in UTF-8';
  if (body.parse_mode !== undefined && body.entities !== undefined) return 'parse_mode and entities cannot be used together';
  const entities = entitiesOf(body);
  for (const { type, offset, length } of entities) {
    if (!['bold', 'code', 'pre', 'blockquote'].includes(type)) return `unsupported entity ${type}`;
    if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 1 || offset + length > body.text.length) return 'entity is outside the text';
  }
  // "If two entities have common characters, then one of them is fully contained inside another." Of the four kinds the app uses,
  // bold can contain and be part of any other but `pre` and `code`, and the others "can't contain each other".
  for (const [at, one] of entities.entries())
    for (const other of entities.slice(at + 1)) {
      if (one.offset >= other.offset + other.length || other.offset >= one.offset + one.length) continue;
      const [outer, inner] = one.length >= other.length ? [one, other] : [other, one];
      if (inner.offset < outer.offset || inner.offset + inner.length > outer.offset + outer.length) return 'entities overlap';
      if ((outer.type !== 'bold' && inner.type !== 'bold') || [outer.type, inner.type].some((type) => type === 'code' || type === 'pre')) return `${inner.type} inside ${outer.type}`;
    }
  for (const { text, data, style } of keyboardOf(body).flat()) {
    if (text === '' || text === 'undefined') return 'a button without text';
    if (Buffer.byteLength(data, 'utf8') < 1 || Buffer.byteLength(data, 'utf8') > 64) return 'BUTTON_DATA_INVALID';
    if (style !== undefined && !['danger', 'success', 'primary'].includes(style)) return 'unknown button style';
  }
  return null;
}

export class MockTelegram {
  token = MOCK_TELEGRAM_TOKEN;
  bot = { id: MOCK_TELEGRAM_BOT_ID, is_bot: true, first_name: 'Shop Helper', username: 'shop_helper_bot' };
  readonly requests: RecordedTelegramRequest[] = [];
  readonly messages: TelegramBotMessage[] = [];
  /** Chats a "typing" action was sent to, in order. */
  readonly typing: number[] = [];
  /** Every offset a getUpdates call asked from, in order. */
  readonly offsets: number[] = [];
  private readonly server: Server;
  private port = 0;
  /** Every press that was answered, in order. */
  readonly pressAnswers: TelegramPressAnswer[] = [];
  /** People who blocked the bot: a message to one of them is refused with 403. */
  readonly blockedBy = new Set<number>();
  /** While set, a call of this method is taken, carried out, and never answered: the connection breaks. */
  breakAfter: string | null = null;
  /** Called with the method of a request before it is carried out. */
  onRequest: ((method: string) => Promise<unknown> | void) | null = null;
  private pending: ({ update_id: number } & Record<string, unknown>)[] = [];
  /** Presses that can still be answered. */
  private readonly pressed = new Set<string>();
  private nextPressId = 1;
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

  /**
   * A pressed button as Telegram reports it (CallbackQuery). By default on a message in the presser's own private
   * chat. `inaccessible`: the message is so old that only its number and chat are given (InaccessibleMessage).
   */
  emitPress(opts: { from: MockTelegramUser; messageId: number; data: string; chat?: { id: number; type: string; title?: string }; inaccessible?: boolean; extra?: Record<string, unknown> }): string {
    const id = `press-${this.nextPressId}`;
    this.nextPressId += 1;
    this.pressed.add(id);
    const chat = opts.chat ?? { id: opts.from.id, type: 'private' };
    const message = opts.inaccessible === true ? { message_id: opts.messageId, date: 0, chat } : { message_id: opts.messageId, date: 1_700_000_000, from: this.bot, chat, text: this.messages.find((m) => m.messageId === opts.messageId)?.text ?? '' };
    this.pending.push({ update_id: this.nextUpdateId, callback_query: { id, from: { is_bot: false, ...opts.from }, message, chat_instance: '1', data: opts.data, ...opts.extra } });
    this.nextUpdateId += 1;
    return id;
  }

  /** What a person does: presses a button the message shows now. */
  press(message: TelegramBotMessage, label: string, from: MockTelegramUser): string {
    const button = (message.keyboard ?? []).flat().find((entry) => entry.text === label);
    if (button === undefined) throw new Error(`mock telegram: the message shows no button "${label}"`);
    return this.emitPress({ from, messageId: message.messageId, data: button.data, chat: { id: message.chatId, type: message.chatId > 0 ? 'private' : 'supergroup' } });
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

    await this.onRequest?.(method);
    if (this.breakAfter === method) {
      this.breakAfter = null;
      // Carried out below like any other; only its answer never arrives.
      res.writeHead = ((status: number) => {
        record.status = status;
        req.socket.destroy();
        return res;
      }) as typeof res.writeHead;
    }

    switch (method) {
      case 'getMe':
        return reply(200, { ok: true, result: this.bot });
      case 'getUpdates': {
        const offset = typeof body.offset === 'number' ? body.offset : 0;
        this.offsets.push(offset);
        // "An update is considered confirmed as soon as getUpdates is called with an offset higher than its update_id."
        this.pending = this.pending.filter((u) => u.update_id >= offset);
        const wanted = Array.isArray(body.allowed_updates) ? (body.allowed_updates as unknown[]) : null;
        return reply(200, { ok: true, result: this.pending.filter((u) => wanted === null || wanted.some((kind) => typeof kind === 'string' && kind in u)) });
      }
      case 'sendMessage': {
        const { chat_id: chatId, text } = body;
        if (typeof chatId !== 'number') return fail(400, 'Bad Request: chat not found');
        const wrong = whatIsWrong(body);
        if (typeof text !== 'string' || wrong !== null) return fail(400, `Bad Request: ${wrong ?? 'message text is empty'}`);
        if (this.blockedBy.has(chatId)) return fail(403, 'Forbidden: bot was blocked by the user');
        const replyTo = (body.reply_parameters as { message_id?: unknown } | undefined)?.message_id;
        const keyboard = keyboardOf(body);
        const message: TelegramBotMessage = { messageId: this.nextMessageId, chatId, text, edits: [], ...(typeof replyTo === 'number' ? { replyTo } : {}), ...shown(entitiesOf(body), keyboard), ...(keyboard.length > 0 ? { sentButtons: keyboard.flat() } : {}) };
        this.nextMessageId += 1;
        this.messages.push(message);
        return reply(200, { ok: true, result: { message_id: message.messageId, date: 1_700_000_000, chat: { id: chatId, type: chatId > 0 ? 'private' : 'supergroup' }, text } });
      }
      case 'editMessageText':
      case 'editMessageReplyMarkup': {
        const message = this.messages.find((m) => m.messageId === body.message_id && m.chatId === body.chat_id);
        if (message === undefined) return fail(400, 'Bad Request: message to edit not found');
        const wrong = whatIsWrong(method === 'editMessageText' ? body : { ...body, text: 'x', entities: [] });
        if (wrong !== null) return fail(400, `Bad Request: ${wrong}`);
        const text = method === 'editMessageText' ? (body.text as string) : message.text;
        const entities = method === 'editMessageText' ? entitiesOf(body) : (message.entities ?? []);
        const keyboard = keyboardOf(body);
        if (JSON.stringify([text, entities, keyboard]) === JSON.stringify([message.text, message.entities ?? [], message.keyboard ?? []])) return fail(400, 'Bad Request: message is not modified');
        if (method === 'editMessageText') message.edits.push(text);
        Object.assign(message, { text, ...shown(entities, keyboard) });
        return reply(200, { ok: true, result: { message_id: message.messageId, chat: { id: message.chatId, type: message.chatId > 0 ? 'private' : 'supergroup' } } });
      }
      case 'answerCallbackQuery': {
        const id = body.callback_query_id;
        if (typeof id !== 'string' || !this.pressed.delete(id)) return fail(400, 'Bad Request: query is too old and response timeout expired or query ID is invalid');
        if (body.text !== undefined && (typeof body.text !== 'string' || body.text.length > 200 || HALF.test(body.text))) return fail(400, 'Bad Request: MESSAGE_TOO_LONG');
        this.pressAnswers.push({ id, ...(typeof body.text === 'string' ? { text: body.text } : {}), alert: body.show_alert === true });
        return reply(200, { ok: true, result: true });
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
