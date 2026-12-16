import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTelegramAdapter, quietMentions } from '../../../src/agent-host/gateway/telegram/index';
import { MOCK_TELEGRAM_TOKEN, startMockTelegram } from '../../fixtures/mockTelegram';
import type { MockTelegram, MockTelegramUser } from '../../fixtures/mockTelegram';
import { makeRig, OWNER, pairingCode } from './harness';
import type { Rig, RigOptions } from './harness';
import { quiet } from '../../fixtures/waits';

/**
 * The Telegram adapter under the real gateway core, against the stand-in
 * server. Nothing here contacts Telegram.
 */

const OWNER_USER: MockTelegramUser = { id: Number(OWNER), first_name: 'Olivia' };
const STRANGER: MockTelegramUser = { id: 2002, first_name: 'Sam', username: 'sam' };
const GROUP = { id: -100500, type: 'supergroup' as const, title: 'Shop staff' };
const WRONG_TOKEN = '123456:AAwrongTelegramTokenForTests__0123456789';

const mocks: MockTelegram[] = [];
const rigs: Rig[] = [];

async function setup(options: RigOptions = {}, token: string | null = MOCK_TELEGRAM_TOKEN): Promise<{ mock: MockTelegram; rig: Rig }> {
  const mock = await startMockTelegram();
  mocks.push(mock);
  const rig = makeRig({ platform: 'telegram', adapter: createTelegramAdapter(), apiBase: mock.apiBase, pollMs: 10, tokens: { bot: token }, ...options });
  rigs.push(rig);
  return { mock, rig };
}

async function online(options: RigOptions = {}): Promise<{ mock: MockTelegram; rig: Rig }> {
  const made = await setup(options);
  await made.rig.core.start('telegram');
  expect(made.rig.status()).toMatchObject({ state: 'online', botName: 'Shop Helper' });
  return made;
}

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.core.stopAll();
  for (const mock of mocks.splice(0)) await mock.stop();
});

describe('checking a token', () => {
  it('reads the bot name back for a good token', async () => {
    const { mock, rig } = await setup();
    expect(await rig.core.checkToken('telegram', { bot: MOCK_TELEGRAM_TOKEN })).toEqual({ ok: true, botUserId: '987654321', botName: 'Shop Helper' });
    expect(mock.calls('getMe')).toHaveLength(1);
  });

  it('explains a token Telegram rejects, without echoing it', async () => {
    const { rig } = await setup();
    const check = await rig.core.checkToken('telegram', { bot: WRONG_TOKEN });
    expect(check).toMatchObject({ ok: false, error: expect.stringMatching(/did not accept/) as string });
    expect(JSON.stringify(check)).not.toContain('AAwrong');
  });

  it.each(['hello', 'xoxb-0123456789-abcdef', '123:short', `${MOCK_TELEGRAM_TOKEN} extra`, `${MOCK_TELEGRAM_TOKEN}/getMe`])('sends nothing anywhere for text that cannot be a token: %s', async (text) => {
    const { mock, rig } = await setup();
    expect(await rig.core.checkToken('telegram', { bot: text })).toMatchObject({ ok: false, error: expect.stringMatching(/does not look like/) as string });
    expect(await rig.core.checkToken('telegram', { bot: MOCK_TELEGRAM_TOKEN, app: 'xapp-1-A0000000000-abcdef' })).toMatchObject({ ok: false });
    expect(mock.requests).toHaveLength(0);
  });

  it('a rejected token at start is an error with a next step, and nothing is written down', async () => {
    const { mock, rig } = await setup({}, WRONG_TOKEN);
    await rig.core.start('telegram');
    expect(rig.status()).toMatchObject({ state: 'error', error: expect.stringMatching(/BotFather/) as string });
    // A real wait: the first poll would be a request to the stand-in server, and nothing later shows that none was made.
    await quiet();
    expect(mock.calls('getUpdates')).toHaveLength(0);
    expect(existsSync(join(rig.stateDir, 'telegram', 'state.json'))).toBe(false);
  });
});

describe('messages', () => {
  it('answers a private message from an approved person through sendMessage', async () => {
    const { mock, rig } = await online();
    mock.emitDm(OWNER_USER, 'what are your opening hours?');
    const reply = await rig.pump(() => mock.messagesIn(OWNER_USER.id)[0], 'the reply');
    expect(reply.text).toBe('You said: what are your opening hours?');
    expect(rig.turns[0]?.args).toMatchObject({ platform: 'telegram', sessionId: `telegram-${OWNER}`, tier: 'chat', toolNames: [] });
    expect(rig.turns[0]?.args.surfaceRules).toMatch(/plain text/);
    expect(mock.typing).toContain(OWNER_USER.id);
    // Every request went to the method path of the saved token.
    expect(mock.requests.every((r) => r.tokenOk)).toBe(true);
  });

  it('offers a stranger pairing, and lets them in only when the owner approves in the app', async () => {
    const { mock, rig } = await online();
    mock.emitDm(STRANGER, '/start');
    const first = await rig.pump(() => mock.messagesIn(STRANGER.id)[0], 'the pairing text');
    const code = pairingCode(first.text);
    expect(first.text).not.toContain('*');
    expect(rig.turns).toHaveLength(0);
    expect(rig.status().pendingPairings).toMatchObject([{ platform: 'telegram', code, userId: '2002', userName: 'Sam' }]);
    expect(rig.core.approvePairing('telegram', code)).toBe(true);
    await rig.pump(() => mock.messagesIn(STRANGER.id)[1], 'the confirmation');
    mock.emitDm(STRANGER, 'hello');
    await rig.pump(() => mock.messagesIn(STRANGER.id)[2], 'the answer');
    expect(rig.turns[0]?.args.messages.at(-1)?.content).toBe('hello');
  });

  it('in a group answers only when mentioned or replied to, and only in a group the owner allowed', async () => {
    const { mock, rig } = await online({ section: { respondInGroups: true, chats: [{ channelId: String(GROUP.id) }] } });
    mock.emitMessage({ from: STRANGER, chat: GROUP, text: 'talking among ourselves' });
    mock.emitMessage({ from: STRANGER, chat: GROUP, text: 'hey @Shop_Helper_Bot what time is it?' });
    const reply = await rig.pump(() => mock.messagesIn(GROUP.id)[0], 'the reply');
    expect(rig.turns).toHaveLength(1);
    expect(rig.turns[0]?.args.messages.at(-1)?.content).toBe('Sam: hey   what time is it?');
    expect(rig.turns[0]?.args.sessionId).toBe('telegram--100500');
    expect(typeof reply.replyTo).toBe('number');

    mock.emitMessage({ from: STRANGER, chat: GROUP, text: 'and tomorrow?', replyToBot: true });
    await rig.pump(() => mock.messagesIn(GROUP.id)[1], 'the second reply');
    expect(rig.turns).toHaveLength(2);

    // A group that is not on the list is told once, and shows up for the owner to pick.
    const other = { id: -100777, type: 'group' as const, title: 'Customers' };
    mock.emitMessage({ from: STRANGER, chat: other, text: '@shop_helper_bot hi' });
    mock.emitMessage({ from: STRANGER, chat: other, text: '@shop_helper_bot hi again' });
    await rig.pump(() => mock.messagesIn(other.id)[0], 'the note');
    await rig.pump(() => mock.offsets.length > 0 && mock.calls('getUpdates').length > 12, 'a few more polls');
    expect(mock.messagesIn(other.id).map((m) => m.text)).toEqual([expect.stringMatching(/needs to allow this group/)]);
    expect(rig.turns).toHaveLength(2);
    expect(rig.status().channels).toContainEqual({ id: '-100777', name: 'Customers' });
  });

  it('"every message in the ticked groups": answers what Telegram delivers there, addressed or not, and nowhere else', async () => {
    const allowed = { respondInGroups: true, chats: [{ channelId: String(GROUP.id) }] };
    const { mock, rig } = await online({ section: { ...allowed, behaviour: { answers: 'all-in-channels' } } });
    mock.emitMessage({ from: STRANGER, chat: GROUP, text: 'talking among ourselves' });
    const reply = await rig.pump(() => mock.messagesIn(GROUP.id)[0], 'the reply');
    expect(rig.turns).toHaveLength(1);
    expect(rig.turns[0]?.args.messages.at(-1)?.content).toBe('Sam: talking among ourselves');
    expect(rig.turns[0]?.args).toMatchObject({ tier: 'chat', toolNames: [], sessionId: 'telegram--100500' });
    expect(typeof reply.replyTo).toBe('number');

    // A command meant for some bot, a picture, and a group the owner did not tick: nothing is said to any of them.
    const other = { id: -100777, type: 'group' as const, title: 'Customers' };
    mock.emitMessage({ from: STRANGER, chat: GROUP, text: '/weather@otherbot' });
    mock.emitMessage({ from: STRANGER, chat: GROUP, extra: { photo: [{ file_id: 'x' }] } });
    mock.emitMessage({ from: STRANGER, chat: other, text: 'talking somewhere else' });
    const polls = mock.calls('getUpdates').length;
    await rig.pump(() => mock.calls('getUpdates').length > polls + 6, 'a few more polls');
    expect(rig.turns).toHaveLength(1);
    expect(mock.messagesIn(GROUP.id)).toHaveLength(1);
    expect(mock.messagesIn(other.id)).toEqual([]);

    // Back to the default: only a mention or a reply is answered again, with no reconnect in between.
    rig.setPlatform({ ...allowed, behaviour: {} });
    mock.emitMessage({ from: STRANGER, chat: GROUP, text: 'more talk' });
    mock.emitMessage({ from: STRANGER, chat: GROUP, text: '@shop_helper_bot and you?' });
    await rig.pump(() => mock.messagesIn(GROUP.id)[1], 'the reply to the mention');
    expect(rig.turns).toHaveLength(2);
    expect(rig.turns[1]?.args.messages.at(-1)?.content).toBe('Sam: and you?');
    expect(mock.calls('getMe')).toHaveLength(1);
  });

  it('ignores groups entirely while the owner has not switched them on, other bots, and messages without text', async () => {
    const { mock, rig } = await online({ section: { chats: [{ channelId: String(GROUP.id) }] } });
    mock.emitMessage({ from: STRANGER, chat: GROUP, text: '@shop_helper_bot hi' });
    mock.emitMessage({ from: { id: 555, first_name: 'OtherBot', is_bot: true }, chat: { id: 555, type: 'private' }, text: 'hello fellow bot' });
    mock.emitMessage({ from: OWNER_USER, chat: { id: OWNER_USER.id, type: 'private' }, extra: { photo: [{ file_id: 'x' }] } });
    const last = mock.emitDm(OWNER_USER, 'the only real one');
    await rig.pump(() => mock.messagesIn(OWNER_USER.id)[0], 'the reply');
    await rig.pump(() => mock.offsets.at(-1) === last + 1, 'the updates to be confirmed');
    expect(rig.turns).toHaveLength(1);
    expect(mock.messages).toHaveLength(1);
    expect(rig.status().pendingPairings).toEqual([]);
  });

  it('streams by editing one message no faster than every 2 s, and splits at 4,096 characters', async () => {
    const { mock, rig } = await online({ manualTurns: true });
    mock.emitDm(OWNER_USER, 'tell me a story');
    const turn = await rig.pump(() => rig.turns[0], 'the turn');
    turn.emit('Once');
    const message = await rig.pump(() => mock.messagesIn(OWNER_USER.id)[0], 'the first message', 1);
    const sentAt = rig.clock.now();
    turn.emit(' upon a time');
    await rig.pump(() => rig.clock.now() - sentAt >= 1900, 'almost two seconds', 50);
    expect(message.edits).toEqual([]);
    await rig.pump(() => message.edits.length === 1, 'the first edit', 20);
    expect(rig.clock.now() - sentAt).toBeGreaterThanOrEqual(2000);
    expect(message.edits).toEqual(['Once upon a time']);

    turn.emit(`\n\n${'word '.repeat(1000)}`);
    turn.end();
    await rig.pump(() => mock.messagesIn(OWNER_USER.id).length === 2, 'the second part');
    for (const part of mock.messagesIn(OWNER_USER.id)) expect(part.text.length).toBeLessThanOrEqual(4096);
    expect(mock.requests.filter((r) => r.status === 400)).toEqual([]);
  });

  it('obeys retry_after when Telegram says 429 to a send', async () => {
    const { mock, rig } = await online();
    mock.rateLimitNext('sendMessage', 3, 2);
    mock.emitDm(OWNER_USER, 'slow down');
    await rig.pump(() => mock.calls('sendMessage').length === 1, 'the first try', 1);
    const first = rig.clock.now();
    await rig.pump(() => rig.clock.now() - first >= 2900, 'nearly three seconds', 50);
    expect(mock.calls('sendMessage')).toHaveLength(1);
    await rig.pump(() => mock.messagesIn(OWNER_USER.id)[0], 'the reply', 50);
    expect(mock.calls('sendMessage').map((r) => r.status)).toEqual([429, 429, 200]);
    expect(rig.clock.now() - first).toBeGreaterThanOrEqual(6000);
  });
});

describe('long polling', () => {
  it('asks only for messages, remembers where it left off in state.json, and carries on from there after a restart', async () => {
    const { mock, rig } = await online();
    await rig.pump(() => mock.calls('getUpdates')[0], 'the first poll', 1);
    expect(mock.calls('getUpdates')[0]?.body).toMatchObject({ offset: 0, allowed_updates: ['message'] });
    const last = mock.emitDm(OWNER_USER, 'one');
    await rig.pump(() => mock.messagesIn(OWNER_USER.id)[0], 'the reply');
    const file = join(rig.stateDir, 'telegram', 'state.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ offset: last + 1 });
    // Only a number is kept: no token, no text, no names.
    expect(readFileSync(file, 'utf8')).not.toMatch(/one|Olivia|AAmock/);

    await rig.core.stop('telegram');
    const before = mock.offsets.length;
    await rig.core.start('telegram');
    await rig.pump(() => mock.offsets.length > before, 'the first poll after the restart');
    expect(mock.offsets[before]).toBe(last + 1);
    await rig.pump(() => mock.offsets.length > before + 3, 'a few polls');
    // The message answered before the restart is not answered again.
    expect(rig.turns).toHaveLength(1);
  });

  it('uses a 25 second long poll outside test builds', async () => {
    const { mock, rig } = await setup({ pollMs: undefined });
    await rig.core.start('telegram');
    await mock.waitFor(() => mock.calls('getUpdates')[0], 4000, 'the first poll');
    expect(mock.calls('getUpdates')[0]?.body).toMatchObject({ timeout: 25 });
  });

  it('backs off when Telegram cannot be asked, waiting longer each time, and comes back online', async () => {
    const { mock, rig } = await online();
    await rig.pump(() => mock.calls('getUpdates').length >= 1, 'the first poll', 1);
    mock.failNext('getUpdates', 502, 3);
    await rig.pump(() => rig.status().state === 'connecting', 'the connecting state', 1);
    const failedAt = () => mock.calls('getUpdates').filter((r) => r.status === 502).length;
    await rig.pump(() => failedAt() === 1, 'the first failure', 1);
    const t0 = rig.clock.now();
    await rig.pump(() => failedAt() === 2, 'the second failure', 1);
    const t1 = rig.clock.now();
    await rig.pump(() => failedAt() === 3, 'the third failure', 1);
    const t2 = rig.clock.now();
    await rig.pump(() => rig.status().state === 'online', 'online again', 1);
    const t3 = rig.clock.now();
    // 10 ms, then 20, then 40: each wait at least double the one before.
    expect(t1 - t0).toBeGreaterThanOrEqual(10);
    expect(t2 - t1).toBeGreaterThanOrEqual(20);
    expect(t3 - t2).toBeGreaterThanOrEqual(40);
    mock.emitDm(OWNER_USER, 'still there?');
    await rig.pump(() => mock.messagesIn(OWNER_USER.id)[0], 'a reply');
  });

  it('waits exactly as long as a 429 on getUpdates asks', async () => {
    const { mock, rig } = await online();
    await rig.pump(() => mock.calls('getUpdates').length >= 1, 'the first poll', 1);
    mock.rateLimitNext('getUpdates', 7, 1);
    await rig.pump(() => mock.calls('getUpdates').some((r) => r.status === 429), 'the 429', 1);
    const at = rig.clock.now();
    const count = mock.calls('getUpdates').length;
    await rig.pump(() => rig.clock.now() - at >= 6900, 'nearly seven seconds', 100);
    expect(mock.calls('getUpdates')).toHaveLength(count);
    await rig.pump(() => mock.calls('getUpdates').length > count, 'the next poll', 20);
    expect(rig.clock.now() - at).toBeGreaterThanOrEqual(7000);
  });

  it('stops for good, with a plain reason, when the token is revoked or the bot is run elsewhere', async () => {
    const { mock, rig } = await online();
    mock.failNext('getUpdates', 409, 1);
    await rig.pump(() => rig.status().state === 'error', 'the error state', 1);
    expect(rig.status().error).toMatch(/one place at a time/);
    const polls = mock.calls('getUpdates').length;
    rig.clock.advance(10 * 60_000);
    // A real wait: a new poll would be a request to the stand-in server, and nothing later shows that none was made.
    await quiet();
    expect(mock.calls('getUpdates')).toHaveLength(polls);

    await rig.core.start('telegram');
    expect(rig.status().state).toBe('online');
    mock.token = WRONG_TOKEN;
    await rig.pump(() => rig.status().state === 'error', 'the error state', 1);
    expect(rig.status().error).toMatch(/did not accept/);
  });
});

describe('the token', () => {
  it('never appears in a status, a log line, a state file or a message, even when requests fail with the address in the error', async () => {
    const mock = await startMockTelegram();
    mocks.push(mock);
    let failing = false;
    const rig = makeRig({
      platform: 'telegram',
      adapter: createTelegramAdapter(),
      apiBase: mock.apiBase,
      pollMs: 10,
      tokens: { bot: MOCK_TELEGRAM_TOKEN },
      // A network stack that quotes the whole address when it fails, as some do.
      fetch: (input, init) => (failing ? Promise.reject(new Error(`request to ${String(input)} failed`)) : fetch(input, init)),
    });
    rigs.push(rig);
    await rig.core.start('telegram');
    mock.emitDm(OWNER_USER, 'what is your token?');
    await rig.pump(() => mock.messagesIn(OWNER_USER.id)[0], 'the reply');
    failing = true;
    await rig.pump(() => rig.status().state === 'connecting', 'the failing state', 1);
    await rig.core.checkToken('telegram', { bot: MOCK_TELEGRAM_TOKEN });
    failing = false;
    await rig.pump(() => rig.status().state === 'online', 'online again', 5);
    expect(rig.logs.length).toBeGreaterThan(0);
    const secret = MOCK_TELEGRAM_TOKEN.split(':')[1] as string;
    expect(rig.logs.join('\n')).not.toContain(secret);
    expect(JSON.stringify(rig.statuses)).not.toContain(secret);
    expect(JSON.stringify(mock.messages)).not.toContain(secret);
    expect(JSON.stringify(rig.audits)).not.toContain(secret);
    expect(readFileSync(join(rig.stateDir, 'telegram', 'state.json'), 'utf8')).not.toContain(secret);
    // It travels in the request path only: no request body carries it.
    expect(mock.requests.filter((r) => JSON.stringify(r.body).includes(secret))).toEqual([]);
  });
});

describe('replies cannot ping people', () => {
  it('breaks @names in outgoing text and leaves e-mail addresses alone', () => {
    expect(quietMentions('ask @sam or @everyone')).toBe('ask @​sam or @​everyone');
    expect(quietMentions('@sam first')).toBe('@​sam first');
    expect(quietMentions('write to sam@example.com')).toBe('write to sam@example.com');
  });
});
