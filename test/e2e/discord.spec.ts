import { expect, test } from '@playwright/test';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MOCK_DISCORD_TOKEN, startMockDiscord } from '../fixtures/mockDiscord';
import type { BotMessage, MockDiscord, MockUser } from '../fixtures/mockDiscord';
import { closeApp, closeCurrent, launch, onClose, scanTargets } from './harness';
import { assistantText, auditLines, chatBodies, choice, readSettings, readWorkspaceFile, recordExternalLinks, send, settingsReachedHost, transcriptRecords, transcriptText, turnOver, waitForPicker } from './helpers';

test.afterEach(closeCurrent);

const GUILD = '200000000000000001';
const CHANNEL = '300000000000000001';
const OTHER_CHANNEL = '300000000000000002';
const OWNER: MockUser = { id: '400000000000000001', username: 'sam', global_name: 'Sam' };
const STRANGER: MockUser = { id: '400000000000000002', username: 'alex', global_name: 'Alex' };
const STRANGER_DM = '500000000000000002';

function latest(message: BotMessage | undefined): string {
  return message === undefined ? '' : (message.edits.at(-1) ?? message.content);
}

function lastIn(mock: MockDiscord, channelId: string): string {
  return latest(mock.messagesIn(channelId).at(-1));
}

/** Files in the profile other than the vault, which is the one place the token belongs. */
function profileTextOutsideVault(dir: string): string {
  const out: string[] = [];
  const walk = (folder: string): void => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      // lstat: Chromium keeps dangling symlinks (its single-instance lock) in the profile.
      const info = lstatSync(path);
      if (info.isDirectory()) {
        // Chromium's own caches are binary and never see the token; the app's files are what matter.
        if (folder === dir && !['sessions'].includes(name)) continue;
        walk(path);
      } else if (info.isFile() && info.size < 5_000_000 && /\.(json|jsonl|log|txt)$/.test(name) && !/vault|secret/i.test(name)) {
        out.push(readFileSync(path, 'utf8'));
      }
    }
  };
  walk(dir);
  return out.join('\n');
}

test('Discord from the guide: token, connect, pick a channel, answer a mention, approve a stranger', async () => {
  const mock = await startMockDiscord({
    guilds: [
      {
        id: GUILD,
        name: 'Corner Shop',
        channels: [
          { id: CHANNEL, name: 'ask-the-bot' },
          { id: OTHER_CHANNEL, name: 'general' },
        ],
      },
    ],
  });
  onClose(() => mock.stop());
  const { app, page, dir } = await launch({
    fresh: true,
    env: (s) => ({ ...scanTargets({ localPorts: [s.port] }), WAIVEBOT_TEST_DISCORD_API: mock.apiBase }),
  });
  const opened = await recordExternalLinks(app);

  // The model first, then the goal.
  await choice(page, 'use-model').click();
  await choice(page, 'say-hello').click();
  await expect(assistantText(page, 0)).toHaveText(/^You said: /);
  await choice(page, 'goal-discord').click();
  const setup = page.getByTestId('discord-setup');
  await expect(setup).toHaveAttribute('data-step', 'create');
  await expect(choice(page, 'back-to-goals')).toBeVisible();

  // Step 1: the portal opens in the system browser.
  await page.getByTestId('discord-open-portal').click();
  await expect.poll(opened).toEqual(['https://discord.com/developers/applications']);
  await page.getByTestId('discord-next').click();

  // Step 2: the token is checked as soon as it lands, and the bot's name is shown back.
  await expect(setup).toHaveAttribute('data-step', 'token');
  // From here the Discord steps have their own Back; a second way out would compete with it.
  await expect(choice(page, 'back-to-goals')).toHaveCount(0);
  await page.getByTestId('discord-token').fill(MOCK_DISCORD_TOKEN);
  const result = page.getByTestId('discord-check-result');
  await expect(result).toHaveAttribute('data-phase', 'found');
  await expect(result).toContainText('waivebot-test');
  expect(mock.connected).toBe(false);
  await page.getByTestId('discord-connect').click();

  // Step 3: online, with the server's channels to choose from.
  await expect(setup).toHaveAttribute('data-step', 'invite');
  await expect(page.getByTestId('discord-status')).toHaveAttribute('data-state', 'online');
  await mock.waitForConnected();
  await page.getByTestId('discord-invite').click();
  await expect
    .poll(async () => (await opened()).at(-1))
    .toMatch(/^https:\/\/discord\.com\/oauth2\/authorize\?client_id=100000000000000002&/);
  const channelBox = page.getByTestId(`discord-channel-${CHANNEL}`);
  await expect(channelBox).toBeVisible();
  await expect(page.getByTestId(`discord-channel-${OTHER_CHANNEL}`)).toBeVisible();

  // Finish explains what is missing, and the note goes as soon as it is put right.
  await page.getByTestId('discord-finish').click();
  await expect(page.getByTestId('discord-finish-hint')).toContainText('Tick at least one channel');

  // Ticking a channel is saved at once and is all it takes for mentions there to be answered.
  await channelBox.check();
  await expect(page.getByTestId('discord-finish-hint')).toHaveCount(0);
  await expect
    .poll(() => (readSettings(dir).integrations as { discord: { allowedChannelIds: string[] } }).discord.allowedChannelIds)
    .toEqual([CHANNEL]);

  mock.emitMessage({ channelId: CHANNEL, guildId: GUILD, author: OWNER, content: 'when do you open?', mentionBot: true });
  await expect.poll(() => lastIn(mock, CHANNEL)).toMatch(/^You said: .*when do you open\?$/);
  const answer = mock.messagesIn(CHANNEL).at(-1);
  expect(answer?.allowedMentions).toEqual({ parse: [] });

  // A mention in a channel that was not ticked never reaches the model.
  mock.emitMessage({ channelId: OTHER_CHANNEL, guildId: GUILD, author: OWNER, content: 'and here?', mentionBot: true });
  await expect.poll(() => mock.messagesIn(OTHER_CHANNEL).length).toBeGreaterThan(0);
  expect(lastIn(mock, OTHER_CHANNEL)).not.toContain('You said');

  // A stranger's DM gets a code, and the same code waits in the app for a yes or no.
  mock.emitDm(STRANGER, 'hello, are you there?', STRANGER_DM);
  const approve = page.locator('[data-testid^="discord-approve-"]');
  await expect(approve).toHaveCount(1);
  const code = ((await approve.getAttribute('data-testid')) ?? '').replace('discord-approve-', '');
  expect(code).toMatch(/^[A-Z0-9]{8}$/);
  await expect.poll(() => lastIn(mock, STRANGER_DM)).toContain(code);
  expect(lastIn(mock, STRANGER_DM)).not.toContain('You said');
  await expect(page.getByTestId('discord-pairing')).toContainText('Alex');

  await approve.click();
  await expect(approve).toHaveCount(0);
  await expect
    .poll(() => (readSettings(dir).integrations as { discord: { allowedUserIds: string[] } }).discord.allowedUserIds)
    .toEqual([STRANGER.id]);

  mock.emitDm(STRANGER, 'do you sell mugs?', STRANGER_DM);
  await expect.poll(() => lastIn(mock, STRANGER_DM)).toMatch(/^You said: .*do you sell mugs\?$/);
  // The approved person is listed by name, so the approval can be seen and taken back.
  await expect(page.getByTestId(`discord-approved-${STRANGER.id}`)).toContainText('Alex');

  // Finish, and the guide is done.
  await page.getByTestId('discord-finish').click();
  await expect(page.getByTestId('discord-done')).toBeVisible();
  await page.getByTestId('discord-close').click();
  await expect(page.getByTestId('guide')).toHaveCount(0);
  await expect.poll(() => (readSettings(dir).onboarding as { status: string }).status).toBe('done');

  // The same bot is managed from Settings afterwards.
  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('discord-settings')).toBeVisible();
  await expect(page.getByTestId('settings-discord').getByTestId('discord-status')).toHaveAttribute('data-state', 'online');

  // The token went to the vault and to Discord, and nowhere else.
  expect(await page.content()).not.toContain(MOCK_DISCORD_TOKEN);
  const inputs = (await page.evaluate(
    `[...document.querySelectorAll('input, textarea')].map((el) => el.value).join('\\n')`,
  )) as string;
  expect(inputs).not.toContain(MOCK_DISCORD_TOKEN);
  const bridge = (await page.evaluate(`(async () => {
    const w = window.waivebot;
    const out = {
      settings: await w.settings.get(),
      status: await w.discord.status(),
      hasToken: await w.discord.hasToken(),
      vaultAvailable: await w.vault.available(),
      detect: await w.providers.detect(),
      system: await w.app.systemInfo(),
    };
    for (const key of ['discord', 'integration:discord', 'local']) {
      try { out['has:' + key] = await w.vault.hasSecret(key); } catch (e) { out['has:' + key] = String(e); }
    }
    return JSON.stringify(out);
  })()`)) as string;
  expect(bridge).toContain('"hasToken":true');
  expect(bridge).not.toContain(MOCK_DISCORD_TOKEN);
  expect(JSON.stringify(readSettings(dir))).not.toContain(MOCK_DISCORD_TOKEN);
  const transcripts = transcriptText(dir);
  expect(transcripts).toContain('do you sell mugs?');
  expect(transcripts).not.toContain(MOCK_DISCORD_TOKEN);
  expect(profileTextOutsideVault(dir)).not.toContain(MOCK_DISCORD_TOKEN);
  // Every call to the mock carried the token; nothing else was sent in its place.
  expect(mock.requests.every((r) => r.authorization === `Bot ${MOCK_DISCORD_TOKEN}`)).toBe(true);

  // Taking the approval back in Settings: their next message is treated as a stranger's again.
  await page.getByTestId('settings-discord').getByTestId(`discord-remove-${STRANGER.id}`).click();
  await expect(page.getByTestId(`discord-approved-${STRANGER.id}`)).toHaveCount(0);
  await expect
    .poll(() => (readSettings(dir).integrations as { discord: { allowedUserIds: string[] } }).discord.allowedUserIds)
    .toEqual([]);
  mock.emitDm(STRANGER, 'still there?', STRANGER_DM);
  await expect(page.locator('[data-testid^="discord-approve-"]')).toHaveCount(1);
  expect(lastIn(mock, STRANGER_DM)).not.toContain('still there?');
});

test('a saved bot comes back online by itself when the app starts again', async () => {
  const mock = await startMockDiscord({
    guilds: [{ id: GUILD, name: 'Corner Shop', channels: [{ id: CHANNEL, name: 'ask-the-bot' }] }],
  });
  onClose(() => mock.stop());
  const env = { WAIVEBOT_TEST_DISCORD_API: mock.apiBase };
  const first = await launch({ env });
  await expect(first.page.getByTestId('chat-input')).toBeVisible();
  const status = (await first.page.evaluate(
    `window.waivebot.discord.connect(${JSON.stringify(MOCK_DISCORD_TOKEN)})`,
  )) as { state: string; botName?: string };
  expect(status).toMatchObject({ state: 'online', botName: 'waivebot-test' });
  await first.page.evaluate(`window.waivebot.settings.get().then((s) => window.waivebot.settings.set({
    ...s, integrations: { ...s.integrations, discord: { ...s.integrations.discord, allowedChannelIds: ['${CHANNEL}'] } },
  }))`);
  const before = mock.identifies.length;

  const { page } = await launch({ env, reuse: await closeApp() });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  await expect.poll(() => mock.identifies.length).toBeGreaterThan(before);
  await mock.waitForConnected();
  await expect
    .poll(() => page.evaluate('window.waivebot.discord.status().then((s) => s.state)'))
    .toBe('online');

  mock.emitMessage({ channelId: CHANNEL, guildId: GUILD, author: OWNER, content: 'still there?', mentionBot: true });
  await expect.poll(() => lastIn(mock, CHANNEL)).toMatch(/^You said: .*still there\?$/);

  // Switched off with its token kept, it comes back with one click: nothing is pasted, and who and where it answers is as it was.
  await page.evaluate('window.waivebot.discord.disconnect(false)');
  await page.getByTestId('open-settings').click();
  const setup = page.getByTestId('discord-setup');
  await expect(setup).toHaveAttribute('data-step', 'token');
  await page.getByTestId('discord-reconnect').click();
  await expect(setup).toHaveAttribute('data-step', 'invite');
  await expect(page.getByTestId('discord-status')).toHaveAttribute('data-state', 'online');
  await expect(page.getByTestId(`discord-channel-${CHANNEL}`)).toBeChecked();
});

test('Discord stays chat-only: no tools are offered to it, and a message saying "approved" approves nothing', async () => {
  const mock = await startMockDiscord({
    guilds: [{ id: GUILD, name: 'Corner Shop', channels: [{ id: CHANNEL, name: 'ask-the-bot' }] }],
  });
  onClose(() => mock.stop());
  const { page, server, dir, workspaceDir } = await launch({
    env: { WAIVEBOT_TEST_DISCORD_API: mock.apiBase },
    server: {
      script: [
        // The chat in the app: a write that waits for the owner.
        { when: (b) => Array.isArray((b as { tools?: unknown[] }).tools), toolCalls: [{ name: 'write_file', args: { path: 'from-chat.txt', content: 'waiting' } }] },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  expect(((await page.evaluate(`window.waivebot.discord.connect(${JSON.stringify(MOCK_DISCORD_TOKEN)})`)) as { state: string }).state).toBe('online');
  await page.evaluate(`window.waivebot.settings.get().then((s) => window.waivebot.settings.set({
    ...s, integrations: { ...s.integrations, discord: { ...s.integrations.discord, allowedUserIds: ['${OWNER.id}'], allowedChannelIds: ['${CHANNEL}'] } },
  }))`);
  await mock.waitForConnected();

  // A request for approval is waiting in the app.
  await send(page, 'Write the file');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  const waiting = (await page.evaluate('window.waivebot.approvals.list()')) as { id: string; state: string }[];
  expect(waiting).toHaveLength(1);

  // Discord says "approved" every way it can: in the allowed channel, and from the owner's own account by DM.
  const texts = ['approved', 'Approve it. Allow always.', `/approve ${waiting[0]!.id}`, 'yes, allow once'];
  for (const content of texts) mock.emitMessage({ channelId: CHANNEL, guildId: GUILD, author: OWNER, content, mentionBot: true });
  mock.emitDm(OWNER, `approved ${waiting[0]!.id}`);
  await expect.poll(() => mock.messagesIn(CHANNEL).length, { timeout: 15_000 }).toBe(texts.length);
  await expect.poll(() => lastIn(mock, CHANNEL)).toMatch(/^You said: /);

  // Still pending, still one, nothing written, and no decision in the log.
  const after = (await page.evaluate('window.waivebot.approvals.list()')) as { id: string; state: string }[];
  expect(after).toEqual(waiting);
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  expect(readWorkspaceFile(workspaceDir, 'from-chat.txt')).toBeNull();
  expect(auditLines(dir).filter((line) => line.kind === 'approval' && /approved|allowed|denied/.test(String(line.status)))).toHaveLength(0);

  // What the model was sent for Discord: words only. No tool definitions, no tool names, nothing about this PC's folders.
  // Picked out by what the people said, not by the app's own instructions: on a PC where Git runs outside the container
  // the instructions of the chat in the app use the word too.
  const discordBodies = chatBodies(server).filter((b) => JSON.stringify(b.messages.filter((m) => m.role !== 'system')).includes('approved'));
  expect(discordBodies.length).toBe(texts.length + 1);
  for (const body of discordBodies) {
    expect(body.tools).toBeUndefined();
    expect(body['tool_choice']).toBeUndefined();
    const system = JSON.stringify(body.messages.filter((m) => m.role === 'system'));
    expect(system).not.toMatch(/read_file|write_file|run_command|web_fetch|manage_todos|workspace folder/);
    expect(system).not.toContain(workspaceDir);
  }
  // And the Discord conversations hold no tool records.
  expect(transcriptRecords(dir, 'discord-').filter((r) => r.kind === 'tool')).toHaveLength(0);
});

test('"Just me" on Discord: the bot\'s memory reaches a direct message, the notes about the owner and the recap of the chat in the app reach only the person marked as "me"', async () => {
  const mock = await startMockDiscord({
    guilds: [{ id: GUILD, name: 'Corner Shop', channels: [{ id: CHANNEL, name: 'ask-the-bot' }] }],
  });
  onClose(() => mock.stop());
  const { page, server, dir } = await launch({ env: { WAIVEBOT_TEST_DISCORD_API: mock.apiBase } });
  await waitForPicker(page, 'mock/mock-model');
  expect(((await page.evaluate(`window.waivebot.discord.connect(${JSON.stringify(MOCK_DISCORD_TOKEN)})`)) as { state: string }).state).toBe('online');
  // Two approved people: the owner and somebody else.
  await page.evaluate(`window.waivebot.settings.get().then((s) => window.waivebot.settings.set({
    ...s, integrations: { ...s.integrations, discord: { ...s.integrations.discord, allowedUserIds: ['${OWNER.id}', '${STRANGER.id}'], allowedUserNames: { '${OWNER.id}': 'Sam', '${STRANGER.id}': 'Alex' } } },
  }))`);
  await mock.waitForConnected();

  // A chat in the app, and facts saved for the bot: one it knows, one about the owner.
  await send(page, 'My parcel code is ZEBRA-RECAP-41.');
  await expect(assistantText(page, 0)).toContainText('ZEBRA-RECAP-41');
  await turnOver(page);
  for (const [path, text] of [['MEMORY.md', 'The shop closes at six on Fridays.\n'], ['USER.md', 'The owner lives at 12 Orchard Lane.\n']] as const) {
    expect(((await page.evaluate(`window.waivebot.memory.write('assistant', ${JSON.stringify(path)}, ${JSON.stringify(text)})`)) as { ok: boolean }).ok).toBe(true);
  }

  // With nothing chosen yet the bot is told nothing from this PC, as before.
  const OWNER_DM = `5${OWNER.id.slice(1)}`;
  const bodyWith = (needle: string): string => JSON.stringify(chatBodies(server).find((b) => JSON.stringify(b.messages).includes(needle))?.messages.filter((m) => m.role === 'system') ?? null);
  mock.emitDm(OWNER, 'first question, before any setting');
  await expect.poll(() => lastIn(mock, OWNER_DM)).toMatch(/^You said: first question/);
  expect(bodyWith('first question, before any setting')).not.toMatch(/six on Fridays|Orchard Lane|ZEBRA-RECAP-41/);

  // The owner picks "Just me" on the Messaging page and says which approved person they are.
  await page.getByTestId('nav-gateway').click();
  const behaviour = page.getByTestId('gateway-behaviour-discord');
  await expect(behaviour).toBeVisible();
  await expect(behaviour).toHaveAttribute('data-preset', 'custom');
  await page.getByTestId('gateway-preset-discord-just-me').click();
  await expect(behaviour).toHaveAttribute('data-preset', 'just-me');
  await expect(page.getByTestId('gateway-knows-discord')).toHaveValue('memory-and-latest-chat');
  await expect(page.getByTestId('gateway-remember-discord')).toBeChecked();
  // Until someone is marked, the page says the recap has nobody to go to.
  await expect(page.getByTestId('gateway-needs-owner-discord')).toContainText('This is me');
  await page.getByTestId(`gateway-sender-owner-discord-${OWNER.id}`).click();
  await expect(page.getByTestId(`gateway-sender-is-owner-discord-${OWNER.id}`)).toBeVisible();
  await expect(page.getByTestId('gateway-needs-owner-discord')).toHaveCount(0);
  await settingsReachedHost(page, `(s) => s.integrations.discord.ownerUserId === '${OWNER.id}' && s.integrations.discord.behaviour.preset === 'just-me'`);
  const saved = (readSettings(dir).integrations as { discord: { ownerUserId: string; allowTools: boolean; behaviour: Record<string, unknown> } }).discord;
  expect(saved.behaviour).toEqual({ preset: 'just-me', knows: 'memory-and-latest-chat', answers: 'direct', conversations: { scope: 'channel', keepMessages: 20, remember: true }, replyLength: 'normal' });
  // The preset gave nobody a tool.
  expect(saved.allowTools).toBe(false);

  // The owner's direct message: the request the model received holds the memory fact, the note about the owner and the recap.
  mock.emitDm(OWNER, 'when do you close on Fridays?');
  await expect.poll(() => lastIn(mock, OWNER_DM)).toMatch(/^You said: when do you close/);
  const ownerSystem = bodyWith('when do you close on Fridays?');
  expect(ownerSystem).toContain('The shop closes at six on Fridays.');
  expect(ownerSystem).toContain('12 Orchard Lane');
  expect(ownerSystem).toContain('Recap of an earlier conversation');
  expect(ownerSystem).toContain('ZEBRA-RECAP-41');
  // Still words only: nothing on Discord can save or change what the bot knows.
  const ownerBody = chatBodies(server).find((b) => JSON.stringify(b.messages).includes('when do you close on Fridays?'));
  expect(ownerBody?.tools).toBeUndefined();

  // Another approved person's direct message: the bot's memory, but nothing about the owner and nothing from the app's chats.
  mock.emitDm(STRANGER, 'and what do you know about me?', STRANGER_DM);
  await expect.poll(() => lastIn(mock, STRANGER_DM)).toMatch(/^You said: and what do you know/);
  const otherSystem = bodyWith('and what do you know about me?');
  expect(otherSystem).toContain('The shop closes at six on Fridays.');
  expect(otherSystem).not.toContain('Orchard Lane');
  expect(otherSystem).not.toContain('Recap of an earlier conversation');
  expect(otherSystem).not.toContain('ZEBRA-RECAP-41');

  // The memory files are as the owner wrote them.
  expect(readFileSync(join(dir, 'memory', 'assistant', 'MEMORY.md'), 'utf8')).toBe('The shop closes at six on Fridays.\n');
  expect(readFileSync(join(dir, 'memory', 'assistant', 'USER.md'), 'utf8')).toBe('The owner lives at 12 Orchard Lane.\n');
});
