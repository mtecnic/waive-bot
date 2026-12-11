import { afterEach, describe, expect, it } from 'vitest';
import { MOCK_TELEGRAM_TOKEN, startMockTelegram } from '../../fixtures/mockTelegram';
import type { MockTelegram } from '../../fixtures/mockTelegram';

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
});
