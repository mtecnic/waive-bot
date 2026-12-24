import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildInviteUrl,
  DiscordRest,
  DiscordRestError,
  INVITE_PERMISSIONS,
  SUPPRESS_EMBEDS,
} from '../../src/agent-host/gateway/discord/rest';
import { MOCK_DISCORD_TOKEN, startMockDiscord } from '../fixtures/mockDiscord';
import type { MockDiscord } from '../fixtures/mockDiscord';

const CHANNEL = '200000000000000001';

let mock: MockDiscord;
let sleeps: number[];
let logs: string[];
let now: number;

function client(token = MOCK_DISCORD_TOKEN): DiscordRest {
  return new DiscordRest({
    apiBase: mock.apiBase,
    token,
    now: () => now,
    // Waiting is recorded and time jumps forward, so the tests do not really sleep.
    sleep: (ms) => {
      sleeps.push(ms);
      now += ms;
      return Promise.resolve();
    },
    log: (message, err) => logs.push(`${message} ${err instanceof Error ? err.message : ''}`),
  });
}

beforeEach(async () => {
  mock = await startMockDiscord({
    guilds: [
      {
        id: '300000000000000001',
        name: 'Shop',
        channels: [
          { id: '200000000000000001', name: 'general' },
          { id: '200000000000000002', name: 'Voice', type: 2 },
          { id: '200000000000000003', name: 'news', type: 5 },
        ],
      },
    ],
  });
  sleeps = [];
  logs = [];
  now = 1_000_000;
});

afterEach(async () => {
  await mock.stop();
});

describe('invite link', () => {
  it('asks for the bot and command scopes and only the four permissions needed', () => {
    // View Channel 1 << 10, Send Messages 1 << 11, Read Message History 1 << 16,
    // and Send Messages in Threads 1 << 38, which Send Messages does not cover.
    expect(BigInt(INVITE_PERMISSIONS)).toBe((1n << 10n) | (1n << 11n) | (1n << 16n) | (1n << 38n));
    expect(buildInviteUrl('123456789012345678')).toBe(
      'https://discord.com/oauth2/authorize?client_id=123456789012345678&scope=bot%20applications.commands&permissions=274877975552',
    );
  });
});

describe('DiscordRest', () => {
  it('authenticates as a bot and reads who it is', async () => {
    const rest = client();
    expect(await rest.getCurrentUser()).toMatchObject({ id: mock.botUser.id, bot: true });
    expect(await rest.getCurrentApplication()).toMatchObject({ id: mock.applicationId });
    expect(await rest.getGatewayUrl()).toBe(mock.gatewayUrl);
    expect(mock.requests.every((r) => r.authorization === `Bot ${MOCK_DISCORD_TOKEN}`)).toBe(true);
  });

  it('reports a rejected token as an auth error without echoing it', async () => {
    const bad = 'wrong-token.aaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbb';
    const err = await client(bad)
      .getCurrentUser()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DiscordRestError);
    expect((err as DiscordRestError).kind).toBe('auth');
    expect((err as DiscordRestError).message).not.toContain(bad);
    expect(logs.join('\n')).not.toContain(bad);
  });

  it('lists only text and announcement channels', async () => {
    const channels = await client().listGuildTextChannels('300000000000000001');
    expect(channels.map((c) => c.name)).toEqual(['general', 'news']);
  });

  it('sends messages with mentions switched off and as a reply when asked', async () => {
    const rest = client();
    const sent = await rest.createMessage(CHANNEL, {
      content: 'hello @everyone',
      replyTo: '400000000000000001',
    });
    await rest.editMessage(CHANNEL, sent.id, 'hello again');
    const message = mock.messagesIn(CHANNEL)[0];
    expect(message).toMatchObject({
      content: 'hello again',
      edits: ['hello again'],
      replyTo: '400000000000000001',
      allowedMentions: { parse: [] },
    });
  });

  it('sends a result with mentions and link previews switched off and with nothing to press', async () => {
    await client().createResultMessage(CHANNEL, 'hello @everyone, see https://shop.test/?q=1');
    expect(mock.messagesIn(CHANNEL)[0]).toMatchObject({ allowedMentions: { parse: [] }, flags: SUPPRESS_EMBEDS, buttons: [] });
    expect(SUPPRESS_EMBEDS).toBe(4);
    expect(mock.requests.at(-1)?.body).toEqual({ content: 'hello @everyone, see https://shop.test/?q=1', allowed_mentions: { parse: [] }, flags: 4 });
    expect(mock.fetchedForPreview).toEqual([]);
  });

  it('opens a DM, shows typing and registers /ask with a "question" option', async () => {
    const rest = client();
    expect((await rest.createDm('600000000000000001')).id).toBe('500000000000000001');
    await rest.triggerTyping(CHANNEL);
    expect(mock.typing).toEqual([CHANNEL]);
    await rest.registerAskCommand(mock.applicationId);
    expect(mock.registeredCommands[0]).toMatchObject({
      name: 'ask',
      type: 1,
      contexts: [0, 1],
      options: [{ type: 3, name: 'question', required: true }],
    });
  });

  it('answers interactions without sending the bot token', async () => {
    const rest = client();
    await rest.interactionCallback('700000000000000001', 'itok', { kind: 'defer' });
    await rest.editInteractionOriginal(mock.applicationId, 'itok', 'first');
    const more = await rest.createFollowup(mock.applicationId, 'itok', 'second');
    await rest.editFollowup(mock.applicationId, 'itok', more.id, 'second, edited');
    expect(mock.interactionCallbacks).toEqual([
      { interactionId: '700000000000000001', token: 'itok', type: 5, ephemeral: false },
    ]);
    expect(mock.messagesIn('interaction:itok').map((m) => m.content)).toEqual([
      'first',
      'second, edited',
    ]);
    expect(mock.requests.every((r) => r.authorization === undefined)).toBe(true);
  });

  it('waits for retry_after on a 429 and then succeeds', async () => {
    mock.rateLimitNext('POST /channels', 0.35);
    const sent = await client().createMessage(CHANNEL, { content: 'after the wait' });
    expect(sent.id).toMatch(/^\d+$/);
    expect(sleeps).toEqual([350]);
    expect(mock.requests.map((r) => r.status)).toEqual([429, 200]);
    expect(mock.messagesIn(CHANNEL)).toHaveLength(1);
  });

  it('holds every route back after a global 429', async () => {
    mock.rateLimitNext('GET /users/@me', 2, 1, true);
    const rest = client();
    await rest.getCurrentUser();
    expect(sleeps).toEqual([2000]);
  });

  it('gives up after a bounded number of 429s', async () => {
    mock.rateLimitNext('POST /channels', 0.1, 10);
    const err = await client()
      .createMessage(CHANNEL, { content: 'never' })
      .catch((e: unknown) => e);
    expect((err as DiscordRestError).kind).toBe('rate_limit');
    expect(mock.requests).toHaveLength(4);
    expect(mock.messagesIn(CHANNEL)).toHaveLength(0);
  });

  it('a scheduled task\'s result goes now or not at all: a limit is reported with how long it lasts, never slept through', async () => {
    const rest = client();
    const refusal = async (send: Promise<unknown>): Promise<Pick<DiscordRestError, 'kind' | 'retryAfterMs'>> => {
      const err: unknown = await send.then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(DiscordRestError);
      return err as DiscordRestError;
    };
    mock.rateLimitNext('POST /channels', 0.35);
    expect(await refusal(rest.createResultMessage(CHANNEL, 'Hi'))).toMatchObject({ kind: 'rate_limit', retryAfterMs: 350 });
    // The limit that is already known is not tried again, and not waited for either.
    now += 100;
    expect(await refusal(rest.createResultMessage(CHANNEL, 'Hi'))).toMatchObject({ kind: 'rate_limit', retryAfterMs: 250 });
    expect(mock.requests).toHaveLength(1);
    expect(mock.messages).toEqual([]);
    expect(sleeps).toEqual([]);
    now += 250;
    await rest.createResultMessage(CHANNEL, 'Hi');
    expect(mock.messages).toHaveLength(1);
    // The same for the conversation it goes to, where that is asked for on its behalf; otherwise that waits as before.
    mock.rateLimitNext('POST /users/@me/channels', 2);
    expect(await refusal(rest.createDm('600000000000000001', { wait: false }))).toMatchObject({ kind: 'rate_limit', retryAfterMs: 2000 });
    expect(sleeps).toEqual([]);
    await rest.createDm('600000000000000001');
    expect(sleeps).toEqual([2000]);
  });

  it('does not sleep through a very long rate limit', async () => {
    mock.rateLimitNext('POST /channels', 120);
    const err = await client()
      .createMessage(CHANNEL, { content: 'never' })
      .catch((e: unknown) => e);
    expect((err as DiscordRestError).kind).toBe('rate_limit');
    expect(sleeps).toEqual([]);
  });

  it('never follows a redirect with the token: every request is sent with redirect "error" (DC6)', async () => {
    const seen: (string | undefined)[] = [];
    const rest = new DiscordRest({
      apiBase: 'http://discord.invalid/api/v10',
      token: MOCK_DISCORD_TOKEN,
      fetch: (_input, init) => {
        seen.push(init?.redirect);
        return Promise.resolve(new Response(JSON.stringify({ id: '800000000000000001' }), { status: 200 }));
      },
    });
    await rest.createMessage(CHANNEL, { content: 'one' });
    expect(seen).toEqual(['error']);
  });

  it('waits before a request when the route bucket is used up', async () => {
    const calls: string[] = [];
    const fakeFetch: typeof fetch = (input) => {
      calls.push(String(input));
      return Promise.resolve(
        new Response(JSON.stringify({ id: '800000000000000001' }), {
          status: 200,
          headers: {
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset-After': '1.5',
            'X-RateLimit-Bucket': 'abc',
          },
        }),
      );
    };
    const rest = new DiscordRest({
      apiBase: 'http://discord.invalid/api/v10',
      token: MOCK_DISCORD_TOKEN,
      fetch: fakeFetch,
      now: () => now,
      sleep: (ms) => {
        sleeps.push(ms);
        now += ms;
        return Promise.resolve();
      },
    });
    await rest.createMessage(CHANNEL, { content: 'one' });
    expect(sleeps).toEqual([]);
    // Another channel has its own count.
    await rest.createMessage('200000000000000009', { content: 'elsewhere' });
    expect(sleeps).toEqual([]);
    await rest.createMessage(CHANNEL, { content: 'two' });
    expect(sleeps).toEqual([1500]);
    expect(calls).toHaveLength(3);
  });

  it('retries a failed read but never repeats a failed post', async () => {
    mock.failNext('GET /users/@me$', 502, 2);
    await client().getCurrentUser();
    expect(mock.requests.map((r) => r.status)).toEqual([502, 502, 200]);

    mock.failNext('POST /channels', 500, 1);
    const err = await client()
      .createMessage(CHANNEL, { content: 'once' })
      .catch((e: unknown) => e);
    expect((err as DiscordRestError).kind).toBe('server');
    expect(mock.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
  });

  it('reports an unreachable server in plain words', async () => {
    const rest = new DiscordRest({
      apiBase: 'http://127.0.0.1:1/api/v10',
      token: MOCK_DISCORD_TOKEN,
      sleep: () => Promise.resolve(),
      log: (message, err) => logs.push(`${message} ${err instanceof Error ? err.message : ''}`),
    });
    const err = await rest.getCurrentUser().catch((e: unknown) => e);
    expect((err as DiscordRestError).kind).toBe('network');
    expect((err as DiscordRestError).message).toMatch(/internet connection/);
    expect(logs.join('\n')).not.toContain(MOCK_DISCORD_TOKEN);
  });

  it('posts a message with a row of buttons, takes them off again, and leaves the text alone when none is given', async () => {
    const rest = client();
    const sent = await rest.createMessageWithButtons(CHANNEL, 'Assistant wants to run a command.', [
      { label: 'Approve', style: 'success', customId: 'wba:o:one' },
      { label: 'Decline', style: 'danger', customId: 'wba:d:one' },
    ]);
    const posted = mock.requests.at(-1)?.body as { components: unknown; allowed_mentions: unknown };
    // One action row (type 1) of buttons (type 2); success is style 3, danger style 4. Mentions stay switched off.
    expect(posted.components).toEqual([
      {
        type: 1,
        components: [
          { type: 2, style: 3, label: 'Approve', custom_id: 'wba:o:one' },
          { type: 2, style: 4, label: 'Decline', custom_id: 'wba:d:one' },
        ],
      },
    ]);
    expect(posted.allowed_mentions).toEqual({ parse: [] });
    const message = mock.messages[0];
    expect(message?.buttons.map((b) => b.label)).toEqual(['Approve', 'Decline']);

    await rest.clearMessageButtons(CHANNEL, sent.id);
    expect(mock.requests.at(-1)?.body).toEqual({ components: [] });
    expect(message).toMatchObject({ content: 'Assistant wants to run a command.', buttons: [] });
    await rest.clearMessageButtons(CHANNEL, sent.id, 'Assistant wants to run a command.\n\n**Approved.**');
    expect(message?.content).toContain('**Approved.**');
    expect(message?.sentButtons).toHaveLength(2);
  });

  it('acknowledges a pressed button with a deferred update and tells only the presser something, without the bot token', async () => {
    const rest = client();
    await rest.deferComponentUpdate('900000000000000009', 'itoken-9');
    await rest.createEphemeralFollowup(mock.applicationId, 'itoken-9', 'This is not yours to answer.');
    expect(mock.interactionCallbacks).toEqual([{ interactionId: '900000000000000009', token: 'itoken-9', type: 6, ephemeral: false }]);
    expect(mock.messagesIn('interaction:itoken-9')).toMatchObject([{ content: 'This is not yours to answer.', ephemeral: true, allowedMentions: { parse: [] } }]);
    expect(mock.requests.map((r) => r.authorization)).toEqual([undefined, undefined]);
  });

  it('refuses ids that are not Discord ids before any request is made', async () => {
    await expect(client().createMessage('../users/@me', { content: 'x' })).rejects.toMatchObject({
      kind: 'bad_request',
    });
    expect(mock.requests).toHaveLength(0);
  });
});
