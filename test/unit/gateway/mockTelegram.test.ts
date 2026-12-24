import { afterEach, describe, expect, it } from 'vitest';
import { MOCK_TELEGRAM_TOKEN, startMockTelegram } from '../../fixtures/mockTelegram';
import type { MockTelegram, TelegramBotMessage } from '../../fixtures/mockTelegram';

/** The stand-in itself: what it records and how it answers, so adapter tests can rely on it. */

let mock: MockTelegram;
afterEach(() => mock.stop());

async function call(method: string, body: unknown = {}, token = MOCK_TELEGRAM_TOKEN): Promise<{ status: number; json: { ok: boolean; result?: unknown; error_code?: number; description?: string; parameters?: { retry_after?: number } } }> {
  const res = await fetch(`${mock.apiBase}/bot${token}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as never };
}

describe('mock Telegram', () => {
  it('answers getMe for its token and 401 for any other, and records the method but never the path', async () => {
    mock = await startMockTelegram();
    expect((await call('getMe')).json).toEqual({ ok: true, result: mock.bot });
    const refused = await call('getMe', {}, '111111:AAsomeOtherTokenThatIsNotTheMockOne_012345');
    expect(refused).toMatchObject({ status: 401, json: { ok: false, error_code: 401, description: 'Unauthorized' } });
    expect(mock.requests.map((r) => [r.method, r.tokenOk, r.status])).toEqual([['getMe', true, 200], ['getMe', false, 401]]);
    expect(JSON.stringify(mock.requests)).not.toContain('AAmock');
  });

  it('hands out scripted updates until a later offset confirms them', async () => {
    mock = await startMockTelegram();
    const first = mock.emitDm({ id: 7, first_name: 'Ana' }, 'one');
    const second = mock.emitMessage({ from: { id: 7, first_name: 'Ana' }, chat: { id: -5, type: 'group', title: 'Team' }, text: 'two', replyToBot: true });
    const all = (await call('getUpdates', { offset: 0 })).json.result as { update_id: number; message: { text: string; chat: { type: string }; reply_to_message?: unknown } }[];
    expect(all.map((u) => [u.update_id, u.message.text, u.message.chat.type])).toEqual([[first, 'one', 'private'], [second, 'two', 'group']]);
    expect(all[1]?.message.reply_to_message).toBeDefined();
    // Asked again from the same offset, they come again; from a later one, they are gone for good.
    expect(((await call('getUpdates', { offset: first })).json.result as unknown[]).length).toBe(2);
    expect(((await call('getUpdates', { offset: second })).json.result as unknown[]).length).toBe(1);
    expect((await call('getUpdates', { offset: second + 1 })).json.result).toEqual([]);
    expect((await call('getUpdates', { offset: 0 })).json.result).toEqual([]);
    expect(mock.offsets).toEqual([0, first, second, second + 1, 0]);
  });

  it('stores sent messages and their edits, refuses an edit that changes nothing and text over 4,096 characters', async () => {
    mock = await startMockTelegram();
    const sent = (await call('sendMessage', { chat_id: 7, text: 'hello', reply_parameters: { message_id: 3 } })).json.result as { message_id: number };
    expect(mock.messagesIn(7)).toEqual([{ messageId: sent.message_id, chatId: 7, text: 'hello', edits: [], replyTo: 3 }]);
    expect((await call('editMessageText', { chat_id: 7, message_id: sent.message_id, text: 'hello there' })).status).toBe(200);
    expect((await call('editMessageText', { chat_id: 7, message_id: sent.message_id, text: 'hello there' })).json.description).toMatch(/not modified/);
    expect(mock.messagesIn(7)[0]).toMatchObject({ text: 'hello there', edits: ['hello there'] });
    expect((await call('sendMessage', { chat_id: 7, text: 'x'.repeat(4097) })).status).toBe(400);
    expect((await call('sendChatAction', { chat_id: 7, action: 'typing' })).json.ok).toBe(true);
    expect(mock.typing).toEqual([7]);
  });

  it('answers 429 with retry_after, or another failure, for the next calls of a method only', async () => {
    mock = await startMockTelegram();
    mock.rateLimitNext('sendMessage', 3, 1);
    mock.failNext('getUpdates', 409, 1);
    expect(await call('sendMessage', { chat_id: 7, text: 'a' })).toMatchObject({ status: 429, json: { ok: false, parameters: { retry_after: 3 } } });
    expect((await call('sendMessage', { chat_id: 7, text: 'a' })).status).toBe(200);
    expect((await call('getUpdates')).status).toBe(409);
    expect((await call('getUpdates')).status).toBe(200);
    expect((await call('noSuchMethod')).status).toBe(404);
  });

  it('gives out only the kinds of update that are asked for, and takes each press back once it is answered', async () => {
    mock = await startMockTelegram();
    const ana = { id: 7, first_name: 'Ana' };
    const sent = (await call('sendMessage', { chat_id: 7, text: 'pick one', reply_markup: { inline_keyboard: [[{ text: 'Yes', callback_data: 'y', style: 'success' }, { text: 'No', callback_data: 'n' }]] } })).json.result as { message_id: number };
    const message = mock.messages[0]!;
    expect(message.keyboard).toEqual([[{ text: 'Yes', data: 'y', style: 'success' }, { text: 'No', data: 'n' }]]);
    const id = mock.press(message, 'Yes', ana);
    expect((await call('getUpdates', { offset: 0, allowed_updates: ['message'] })).json.result).toEqual([]);
    expect((await call('getUpdates', { offset: 0, allowed_updates: ['message', 'callback_query'] })).json.result).toEqual([
      { update_id: 1000, callback_query: { id, from: { is_bot: false, ...ana }, message: { message_id: sent.message_id, date: 1_700_000_000, from: mock.bot, chat: { id: 7, type: 'private' }, text: 'pick one' }, chat_instance: '1', data: 'y' } },
    ]);
    expect((await call('answerCallbackQuery', { callback_query_id: id, text: 'Done', show_alert: true })).status).toBe(200);
    expect((await call('answerCallbackQuery', { callback_query_id: id })).status).toBe(400);
    expect(mock.pressAnswers).toEqual([{ id, text: 'Done', alert: true }]);
    // The buttons go with an edit that names none, and then cannot be pressed.
    expect((await call('editMessageReplyMarkup', { chat_id: 7, message_id: sent.message_id, reply_markup: { inline_keyboard: [] } })).status).toBe(200);
    expect(message).toMatchObject({ text: 'pick one', edits: [], sentButtons: [{ text: 'Yes' }, { text: 'No' }] });
    expect(() => mock.press(message, 'Yes', ana)).toThrow(/no button/);
    expect((await call('editMessageReplyMarkup', { chat_id: 7, message_id: sent.message_id })).json.description).toMatch(/not modified/);
  });

  it('refuses what the documentation rules out: entities that overlap, button data that is too long, a person who blocked the bot', async () => {
    mock = await startMockTelegram();
    const send = (over: object): Promise<number> => call('sendMessage', { chat_id: 7, text: 'one two three', ...over }).then((answer) => answer.status);
    const entity = (type: string, offset: number, length: number): object => ({ type, offset, length });
    expect(await send({ entities: [entity('blockquote', 0, 13), entity('bold', 4, 3)] })).toBe(200);
    expect(await send({ entities: [entity('blockquote', 0, 7), entity('bold', 4, 9)] })).toBe(400);
    expect(await send({ entities: [entity('blockquote', 0, 13), entity('code', 4, 3)] })).toBe(400);
    expect(await send({ entities: [entity('bold', 0, 14)] })).toBe(400);
    expect(await send({ entities: [entity('bold', 0, 0)] })).toBe(400);
    const button = (data: string): object => ({ reply_markup: { inline_keyboard: [[{ text: 'Yes', callback_data: data }]] } });
    expect(await send(button('x'.repeat(64)))).toBe(200);
    expect(await send(button('x'.repeat(65)))).toBe(400);
    expect(await send(button('é'.repeat(33)))).toBe(400);
    mock.blockedBy.add(7);
    expect(await send({})).toBe(403);
    expect(mock.messages).toHaveLength(2);
  });

  it('refuses half of an emoji, which is not UTF-8: in a message, in an edit, and in the answer to a press', async () => {
    mock = await startMockTelegram();
    const keyboard = { inline_keyboard: [[{ text: 'Yes', callback_data: 'y' }]] };
    const whole = { chat_id: 7, text: 'a tree \u{1f384}', reply_markup: keyboard };
    for (const text of ['a tree \ud83c', '\udf84 a tree', '\udf84\ud83c']) {
      const answer = await call('sendMessage', { ...whole, text });
      expect([answer.status, answer.json.description]).toEqual([400, 'Bad Request: strings must be encoded in UTF-8']);
    }
    expect(mock.messages).toEqual([]);
    expect((await call('sendMessage', whole)).status).toBe(200);
    const [message] = mock.messages as [TelegramBotMessage];
    expect((await call('editMessageText', { chat_id: 7, message_id: message.messageId, text: 'cut \ud83c' })).json.description).toMatch(/UTF-8/);
    const press = mock.press(message, 'Yes', { id: 7, first_name: 'Ana' });
    expect((await call('answerCallbackQuery', { callback_query_id: press, text: 'cut \ud83c' })).status).toBe(400);
    expect([message.edits, mock.pressAnswers]).toEqual([[], []]);
  });
});
