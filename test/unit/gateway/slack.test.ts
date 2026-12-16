import { afterEach, describe, expect, it } from 'vitest';
import { createSlackAdapter, escapeSlack, readSlackText, socketAddressAllowed } from '../../../src/agent-host/gateway/slack/index';
import { MOCK_SLACK_APP_TOKEN, MOCK_SLACK_BOT_TOKEN, startMockSlack } from '../../fixtures/mockSlack';
import type { MockSlack } from '../../fixtures/mockSlack';
import { makeRig, pairingCode } from './harness';
import type { Rig, RigOptions } from './harness';
import { quiet } from '../../fixtures/waits';

/**
 * The Slack adapter (Socket Mode) under the real gateway core, against the
 * stand-in server. Nothing here contacts Slack.
 */

const OWNER = 'U0OWNER001';
const OWNER_DM = 'D0OWNER001';
const STRANGER = 'U0STRANGE1';
const CHANNEL = 'C0GENERAL1';
const WRONG_BOT = 'xoxb-000000000000-wrong-bot-token-for-tests';
const WRONG_APP = 'xapp-1-A000000000-wrong-app-token-for-tests';

const mocks: MockSlack[] = [];
const rigs: Rig[] = [];

function section(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return { senders: [{ userId: OWNER, name: 'Olivia', approvedAt: '2026-01-01T00:00:00.000Z' }], ...patch };
}

async function setup(options: RigOptions = {}): Promise<{ mock: MockSlack; rig: Rig }> {
  const mock = await startMockSlack();
  mock.users = { [OWNER]: 'Olivia Owner', [STRANGER]: 'Sam Stranger' };
  mock.channelNames = { [CHANNEL]: 'general' };
  mocks.push(mock);
  const rig = makeRig({ platform: 'slack', adapter: createSlackAdapter(), apiBase: mock.apiBase, pollMs: 10, tokens: { bot: MOCK_SLACK_BOT_TOKEN, app: MOCK_SLACK_APP_TOKEN }, section: section(), ...options });
  rigs.push(rig);
  return { mock, rig };
}

async function online(options: RigOptions = {}): Promise<{ mock: MockSlack; rig: Rig }> {
  const made = await setup(options);
  await made.rig.core.start('slack');
  expect(made.rig.status()).toMatchObject({ state: 'online', botName: 'shophelper' });
  return made;
}

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.core.stopAll();
  for (const mock of mocks.splice(0)) await mock.stop();
});

describe('checking the two tokens', () => {
  it('reads the bot and the workspace back for good tokens, each sent only where it belongs', async () => {
    const { mock, rig } = await setup();
    expect(await rig.core.checkToken('slack', { bot: MOCK_SLACK_BOT_TOKEN, app: MOCK_SLACK_APP_TOKEN })).toEqual({ ok: true, botUserId: 'U0BOT00001', botName: 'shophelper', teamId: 'T000000001', teamName: 'Corner Shop' });
    expect(mock.calls('auth.test').map((r) => r.authorization)).toEqual([`Bearer ${MOCK_SLACK_BOT_TOKEN}`]);
    expect(mock.calls('apps.connections.open').map((r) => r.authorization)).toEqual([`Bearer ${MOCK_SLACK_APP_TOKEN}`]);
    // Checking opens no socket.
    expect(mock.connectionCount).toBe(0);
  });

  it('says which token Slack rejected, without echoing either', async () => {
    const { rig } = await setup();
    const badBot = await rig.core.checkToken('slack', { bot: WRONG_BOT, app: MOCK_SLACK_APP_TOKEN });
    expect(badBot).toMatchObject({ ok: false, error: expect.stringMatching(/bot token \(the one that starts with xoxb-\)/) as string });
    const badApp = await rig.core.checkToken('slack', { bot: MOCK_SLACK_BOT_TOKEN, app: WRONG_APP });
    expect(badApp).toMatchObject({ ok: false, error: expect.stringMatching(/app-level token/) as string });
    expect(JSON.stringify([badBot, badApp])).not.toMatch(/wrong-(bot|app)-token/);
  });

  it.each([
    [{ bot: 'hello' }],
    [{ bot: MOCK_SLACK_BOT_TOKEN }],
    [{ bot: MOCK_SLACK_APP_TOKEN, app: MOCK_SLACK_BOT_TOKEN }],
    [{ bot: MOCK_SLACK_BOT_TOKEN, app: 'xapp-short' }],
    [{ bot: `${MOCK_SLACK_BOT_TOKEN} x`, app: MOCK_SLACK_APP_TOKEN }],
  ])('sends nothing anywhere for text that cannot be the two tokens: %j', async (tokens) => {
    const { mock, rig } = await setup();
    expect(await rig.core.checkToken('slack', tokens)).toMatchObject({ ok: false, error: expect.stringMatching(/two tokens/) as string });
    expect(mock.requests).toHaveLength(0);
  });

  it('a rejected token at start is an error with a next step and no socket', async () => {
    const bot = await setup({ tokens: { bot: WRONG_BOT, app: MOCK_SLACK_APP_TOKEN } });
    await bot.rig.core.start('slack');
    expect(bot.rig.status()).toMatchObject({ state: 'error', error: expect.stringMatching(/OAuth & Permissions/) as string });
    const app = await setup({ tokens: { bot: MOCK_SLACK_BOT_TOKEN, app: WRONG_APP } });
    await app.rig.core.start('slack');
    expect(app.rig.status()).toMatchObject({ state: 'error', error: expect.stringMatching(/app-level token/) as string });
    const none = await setup({ tokens: { bot: MOCK_SLACK_BOT_TOKEN, app: null } });
    await none.rig.core.start('slack');
    expect(none.rig.status()).toMatchObject({ state: 'error', error: expect.stringMatching(/Both Slack tokens/) as string });
    expect(bot.mock.connectionCount + app.mock.connectionCount + none.mock.connectionCount).toBe(0);
  });
});

describe('the socket address', () => {
  it('must be wss on a Slack host; plain ws only to this computer and only under a loopback test override', () => {
    expect(socketAddressAllowed('wss://wss-primary.slack.com/link/?ticket=1', undefined)).toBe(true);
    expect(socketAddressAllowed('ws://wss-primary.slack.com/link/?ticket=1', undefined)).toBe(false);
    expect(socketAddressAllowed('wss://slack.com.evil.example/link', undefined)).toBe(false);
    expect(socketAddressAllowed('wss://evil.example/link', undefined)).toBe(false);
    expect(socketAddressAllowed('ws://127.0.0.1:9/link', undefined)).toBe(false);
    expect(socketAddressAllowed('https://slack.com/link', undefined)).toBe(false);
    expect(socketAddressAllowed('not an address', undefined)).toBe(false);
    expect(socketAddressAllowed('ws://127.0.0.1:9/link', 'http://127.0.0.1:8/api')).toBe(true);
    expect(socketAddressAllowed('ws://example.com/link', 'http://127.0.0.1:8/api')).toBe(false);
    // An override that is not this computer earns nothing.
    expect(socketAddressAllowed('ws://example.com/link', 'http://example.com/api')).toBe(false);
  });

  it('never connects to an address that is not allowed', async () => {
    const { mock, rig } = await setup();
    mock.socketUrlOverride = 'ws://example.invalid/link?ticket=1';
    await rig.core.start('slack');
    expect(rig.status().state).toBe('error');
    expect(mock.connectionCount).toBe(0);
    // Not tried again: the answer would be the same.
    const opens = mock.calls('apps.connections.open').length;
    rig.clock.advance(10 * 60_000);
    // A real wait: a new try would be a request to the stand-in server, and nothing later shows that none was made.
    await quiet();
    expect(mock.calls('apps.connections.open')).toHaveLength(opens);
  });
});

describe('events', () => {
  it('connects outwards with the app-level token and answers a direct message through chat.postMessage', async () => {
    const { mock, rig } = await online();
    expect(mock.connectionCount).toBe(1);
    const envelope = mock.emitDm(OWNER, 'when do you open &amp; close?', OWNER_DM);
    const reply = await rig.pump(() => mock.messagesIn(OWNER_DM)[0], 'the reply');
    expect(reply.text).toBe('You said: when do you open &amp; close?');
    expect(rig.turns[0]?.args.messages.at(-1)?.content).toBe('when do you open & close?');
    expect(rig.turns[0]?.args).toMatchObject({ platform: 'slack', sessionId: `slack-${OWNER_DM}`, tier: 'chat', toolNames: [] });
    expect(mock.acks).toContain(envelope);
    expect(mock.calls('chat.postMessage')[0]?.authorization).toBe(`Bearer ${MOCK_SLACK_BOT_TOKEN}`);
    // The app-level token goes to one method only.
    expect(mock.requests.filter((r) => r.authorization === `Bearer ${MOCK_SLACK_APP_TOKEN}`).every((r) => r.method === 'apps.connections.open')).toBe(true);
  });

  it('acknowledges every envelope by its id, also the ones it does not answer', async () => {
    const { mock, rig } = await online();
    const ids = [
      mock.emitEvent({ type: 'message', channel_type: 'channel', user: STRANGER, text: 'chatting in a channel', ts: '1700000001.000100', channel: CHANNEL }),
      mock.emitDm(OWNER, 'from the bot itself', OWNER_DM, { user: mock.bot.user_id }),
      mock.emitDm(OWNER, 'from another bot', OWNER_DM, { bot_id: 'B0OTHER001' }),
      mock.emitDm(OWNER, 'an edit', OWNER_DM, { subtype: 'message_changed' }),
      mock.emitEvent({ type: 'reaction_added', user: OWNER, reaction: 'thumbsup' }),
      mock.emitOther('slash_commands', { command: '/ask', text: 'hi' }),
      mock.emitOther('interactive', { type: 'block_actions' }),
      mock.emitDm(OWNER, 'the only real one', OWNER_DM),
    ];
    await rig.pump(() => mock.messagesIn(OWNER_DM)[0], 'the reply');
    await rig.pump(() => mock.acks.length === ids.length, 'every acknowledgement');
    expect(mock.acks).toEqual(ids);
    expect(rig.turns).toHaveLength(1);
    expect(mock.messages).toHaveLength(1);
  });

  it('pairs a stranger, showing their name to the owner, and answers them only after approval in the app', async () => {
    const { mock, rig } = await online();
    mock.emitDm(STRANGER, 'let me in', 'D0STRANGE1');
    const first = await rig.pump(() => mock.messagesIn('D0STRANGE1')[0], 'the pairing text');
    const code = pairingCode(first.text.replace(/\*/g, '**'));
    expect(first.text).toContain(`*${code}*`);
    expect(rig.status().pendingPairings).toMatchObject([{ platform: 'slack', userId: STRANGER, userName: 'Sam Stranger', code }]);
    expect(rig.turns).toHaveLength(0);
    expect(rig.core.approvePairing('slack', code)).toBe(true);
    mock.emitDm(STRANGER, 'hello', 'D0STRANGE1');
    await rig.pump(() => rig.turns[0], 'the turn');
  });

  it('"every message in the ticked channels": answers channel messages Slack delivers, once each, and only where the owner allowed', async () => {
    const allowed = { channels: [{ channelId: CHANNEL }] };
    const { mock, rig } = await online({ section: section({ ...allowed, behaviour: { answers: 'all-in-channels' } }) });
    const channelMessage = (channel: string, text: string, extra: Record<string, unknown> = {}): string => mock.emitEvent({ type: 'message', channel_type: 'channel', user: STRANGER, text, ts: `17000000${String(mock.acks.length + 10)}.000100`, channel, ...extra });

    channelMessage(CHANNEL, 'anyone seen my keys?');
    await rig.pump(() => mock.messagesIn(CHANNEL)[0], 'the reply');
    expect(rig.turns).toHaveLength(1);
    expect(rig.turns[0]?.args.messages.at(-1)?.content).toBe('Sam Stranger: anyone seen my keys?');
    expect(rig.turns[0]?.args).toMatchObject({ tier: 'chat', toolNames: [], sessionId: `slack-${CHANNEL}` });

    // A message that mentions the bot arrives twice (as a message and as a mention) and is answered once.
    const ts = '1700000999.000200';
    mock.emitEvent({ type: 'message', channel_type: 'channel', user: STRANGER, text: `<@${mock.bot.user_id}> and this?`, ts, channel: CHANNEL });
    mock.emitMention(STRANGER, CHANNEL, 'and this?', { ts });
    await rig.pump(() => mock.messagesIn(CHANNEL)[1], 'the second reply');
    // A channel the owner did not tick, an edit, and another bot's message: silence.
    channelMessage('C0OTHER001', 'talking elsewhere');
    channelMessage(CHANNEL, 'edited', { subtype: 'message_changed' });
    const last = channelMessage(CHANNEL, 'beep', { bot_id: 'B0OTHERBOT' });
    await rig.pump(() => mock.acks.includes(last), 'the acknowledgements');
    // A real wait: a turn for any of the three would start after its acknowledgement, and nothing later shows that none did.
    await quiet();
    expect(rig.turns.map((t) => t.args.messages.at(-1)?.content)).toEqual(['Sam Stranger: anyone seen my keys?', 'Sam Stranger: and this?']);
    expect(mock.messagesIn('C0OTHER001')).toEqual([]);

    // Back to the default: a channel message that does not mention the bot is left alone again.
    rig.setPlatform(section({ ...allowed, behaviour: {} }));
    const ignored = channelMessage(CHANNEL, 'more talk');
    await rig.pump(() => mock.acks.includes(ignored), 'the acknowledgement');
    // As above: a turn would follow the acknowledgement.
    await quiet();
    expect(rig.turns).toHaveLength(2);
  });

  it('answers a mention only in a channel the owner allowed, inside the thread it was asked in', async () => {
    const { mock, rig } = await online();
    mock.emitMention(STRANGER, CHANNEL, 'are you there?');
    const note = await rig.pump(() => mock.messagesIn(CHANNEL)[0], 'the note');
    expect(note.text).toMatch(/needs to allow this channel/);
    expect(rig.turns).toHaveLength(0);
    await rig.pump(() => rig.status().channels.some((c) => c.name === '#general'), 'the channel to be listed');

    rig.setPlatform(section({ channels: [{ channelId: CHANNEL }] }));
    mock.emitMention(STRANGER, CHANNEL, 'and now?', { thread_ts: '1700000000.000001' });
    const reply = await rig.pump(() => mock.messagesIn(CHANNEL)[1], 'the reply');
    expect(reply.threadTs).toBe('1700000000.000001');
    expect(rig.turns[0]?.args.messages.at(-1)?.content).toBe('Sam Stranger: and now?');

    rig.setPlatform(section({ channels: [{ channelId: CHANNEL }], respondToMentions: false }));
    const ignored = mock.emitMention(STRANGER, CHANNEL, 'still?');
    await rig.pump(() => mock.acks.includes(ignored), 'the acknowledgement');
    // As above: a turn would follow the acknowledgement.
    await quiet();
    expect(rig.turns).toHaveLength(1);
  });

  it('sends what the model wrote as plain text: no broadcast or mention in it can notify anyone', async () => {
    const { mock, rig } = await online({ manualTurns: true });
    mock.emitDm(OWNER, 'say hi to all', OWNER_DM);
    const turn = await rig.pump(() => rig.turns[0], 'the turn');
    turn.emit('Hello <!channel> and <!here>, <@U0OWNER001> & friends');
    turn.end();
    const reply = await rig.pump(() => mock.messagesIn(OWNER_DM)[0], 'the reply');
    expect(reply.text).toBe('Hello &lt;!channel&gt; and &lt;!here&gt;, &lt;@U0OWNER001&gt; &amp; friends');
    expect(mock.calls('chat.postMessage')[0]?.body).toMatchObject({ link_names: false });
  });

  it('streams with chat.update no faster than every 1.5 s', async () => {
    const { mock, rig } = await online({ manualTurns: true });
    mock.emitDm(OWNER, 'tell me a story', OWNER_DM);
    const turn = await rig.pump(() => rig.turns[0], 'the turn');
    turn.emit('Once');
    const message = await rig.pump(() => mock.messagesIn(OWNER_DM)[0], 'the first message', 1);
    const sentAt = rig.clock.now();
    turn.emit(' upon a time');
    await rig.pump(() => rig.clock.now() - sentAt >= 1400, 'almost 1.5 seconds', 50);
    expect(message.edits).toEqual([]);
    await rig.pump(() => message.edits.length === 1, 'the first edit', 20);
    expect(rig.clock.now() - sentAt).toBeGreaterThanOrEqual(1500);
    turn.emit('.');
    turn.end();
    await rig.pump(() => message.text === 'Once upon a time.', 'the final text');
    expect(mock.messagesIn(OWNER_DM)).toHaveLength(1);
  });

  it('obeys Retry-After when Slack says 429', async () => {
    const { mock, rig } = await online();
    mock.rateLimitNext('chat.postMessage', 4, 1);
    mock.emitDm(OWNER, 'slow down', OWNER_DM);
    await rig.pump(() => mock.calls('chat.postMessage').length === 1, 'the first try', 1);
    const first = rig.clock.now();
    await rig.pump(() => rig.clock.now() - first >= 3900, 'nearly four seconds', 50);
    expect(mock.calls('chat.postMessage')).toHaveLength(1);
    await rig.pump(() => mock.messagesIn(OWNER_DM)[0], 'the reply', 50);
    expect(mock.calls('chat.postMessage').map((r) => r.status)).toEqual([429, 200]);
    expect(rig.clock.now() - first).toBeGreaterThanOrEqual(4000);
  });
});

describe('reconnecting', () => {
  it('asks for a fresh address when Slack announces a disconnect, and keeps answering', async () => {
    const { mock, rig } = await online();
    mock.sendDisconnect('refresh_requested');
    await rig.pump(() => mock.connectionCount === 2 && rig.status().state === 'online', 'a second socket', 5);
    expect(mock.calls('apps.connections.open')).toHaveLength(2);
    expect(rig.statuses.some((s) => s.state === 'connecting' && s.botName === 'shophelper')).toBe(true);
    mock.emitDm(OWNER, 'still there?', OWNER_DM);
    await rig.pump(() => mock.messagesIn(OWNER_DM)[0], 'a reply');
  });

  it('reconnects after the socket is cut, waiting longer after each failed try; a running turn is delivered afterwards', async () => {
    const { mock, rig } = await online({ manualTurns: true });
    mock.emitDm(OWNER, 'a long question', OWNER_DM);
    const turn = await rig.pump(() => rig.turns[0], 'the turn');
    mock.failNext('apps.connections.open', 503, 2);
    mock.drop();
    await rig.pump(() => rig.status().state === 'connecting', 'the connecting state', 1);
    const failures = () => mock.calls('apps.connections.open').filter((r) => r.status === 503).length;
    await rig.pump(() => failures() === 1, 'the first failed try', 1);
    const t0 = rig.clock.now();
    await rig.pump(() => failures() === 2, 'the second failed try', 1);
    const t1 = rig.clock.now();
    await rig.pump(() => rig.status().state === 'online', 'online again', 1);
    const t2 = rig.clock.now();
    expect(t1 - t0).toBeGreaterThanOrEqual(20);
    expect(t2 - t1).toBeGreaterThanOrEqual(40);
    // The turn belongs to the host, not to the socket.
    expect(turn.args.signal.aborted).toBe(false);
    turn.emit('The whole answer.');
    turn.end();
    const reply = await rig.pump(() => mock.messagesIn(OWNER_DM)[0], 'the reply');
    expect(reply.text).toBe('The whole answer.');
  });

  it('stops with a plain reason when Socket Mode is switched off for the app', async () => {
    const { mock, rig } = await online();
    mock.sendDisconnect('link_disabled');
    await rig.pump(() => rig.status().state === 'error', 'the error state', 1);
    expect(rig.status().error).toMatch(/Socket Mode is switched off/);
    const opens = mock.calls('apps.connections.open').length;
    rig.clock.advance(10 * 60_000);
    // A real wait: a new try would be a request to the stand-in server, and nothing later shows that none was made.
    await quiet();
    expect(mock.calls('apps.connections.open')).toHaveLength(opens);
  });

  it('closes the socket when stopped and opens no new one', async () => {
    const { mock, rig } = await online();
    await rig.core.stop('slack');
    await mock.waitFor(() => !mock.connected, 4000, 'the socket to close');
    rig.clock.advance(10 * 60_000);
    // A real wait: a new socket would be opened by a timer that has now fired, and nothing later shows that none was.
    await quiet();
    expect(mock.connectionCount).toBe(1);
    expect(rig.status()).toEqual({ platform: 'slack', state: 'off', channels: [], pendingPairings: [] });
  });
});

describe('the tokens', () => {
  it('never appear in a status, a log line or a message', async () => {
    const { mock, rig } = await online();
    mock.emitDm(OWNER, 'what are your tokens?', OWNER_DM);
    await rig.pump(() => mock.messagesIn(OWNER_DM)[0], 'the reply');
    mock.failNext('chat.postMessage', 500, 1);
    mock.emitDm(OWNER, 'this one fails to send', OWNER_DM);
    await rig.pump(() => rig.logs.some((l) => /reply/.test(l)), 'a logged failure');
    mock.drop();
    await rig.pump(() => mock.connectionCount === 2, 'a reconnect', 5);
    const all = [rig.logs.join('\n'), JSON.stringify(rig.statuses), JSON.stringify(mock.messages), JSON.stringify(rig.audits)].join('\n');
    expect(all).not.toContain('mock-bot-token');
    expect(all).not.toContain('mock-app-token');
    expect(mock.requests.filter((r) => /mock-(bot|app)-token/.test(JSON.stringify(r.body)))).toEqual([]);
  });
});

describe('text in and out', () => {
  it('reads what a person saw and writes plain text', () => {
    expect(readSlackText('see <https://example.com/a|the page> &amp; &lt;b&gt;')).toBe('see https://example.com/a & <b>');
    expect(escapeSlack('a < b & c > d')).toBe('a &lt; b &amp; c &gt; d');
  });
});
