import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMockSignIn } from '../fixtures/mockSignIn';
import type { MockSignIn } from '../fixtures/mockSignIn';
import { closeApp, closeCurrent, launch, onClose } from './harness';
import { assistantText, auditLines, brokerStats, HOST_TAP_ENV, profileText, readSettings, send, sentToHost, transcriptText, turnOver, waitForPicker } from './helpers';

// AGAINST A STAND-IN ONLY (test/fixtures/mockSignIn.ts). Nothing here was run against OpenAI's sign-in programme,
// and no client id or address of the real one appears anywhere.

test.afterEach(closeCurrent);

const POWER_UI = { ui: { sendKey: 'enter', autoScroll: true, simpleMode: false } };

/** The vault's entries, deciphered the way the test build stores them. */
function vaultEntries(dir: string): Record<string, string> {
  // No file yet means nothing was ever stored.
  if (!existsSync(join(dir, 'vault.json'))) return {};
  const stored = JSON.parse(readFileSync(join(dir, 'vault.json'), 'utf8')) as Record<string, { data: string }>;
  return Object.fromEntries(Object.entries(stored).map(([name, entry]) => [name, Buffer.from(Buffer.from(entry.data, 'base64').toString('utf8'), 'base64').toString('utf8')]));
}

const bearerOf = (header: string | undefined): string => (header ?? '').replace(/^Bearer /i, '');

async function fillRoute(page: Page, mock: MockSignIn): Promise<void> {
  await page.getByTestId('nav-power').click();
  await expect(page.getByTestId('signin-view')).toBeVisible();
  const route = mock.routeSettings() as { clientId: string; authUrl: string; tokenUrl: string; revokeUrl: string; apiBaseUrl: string };
  await page.getByTestId('signin-client-id').fill(route.clientId);
  await page.getByTestId('signin-auth-url').fill(route.authUrl);
  await page.getByTestId('signin-token-url').fill(route.tokenUrl);
  await page.getByTestId('signin-api-url').fill(route.apiBaseUrl);
  await page.locator('.signin-more summary').click();
  await page.getByTestId('signin-revoke-url').fill(route.revokeUrl);
  await page.getByTestId('signin-scopes').fill('model.use');
  await page.getByTestId('signin-adapter').selectOption('openai-chat');
  await page.getByTestId('signin-enabled').check();
  await page.getByTestId('signin-save').click();
  await expect(page.getByTestId('signin-status')).toContainText('Ready. You are not signed in.');
}

test('S8: Sign in with ChatGPT against the stand-in: PKCE, a single-use state, a chat turn with the token attached outside the host, one refresh when it lapses, and Sign out removes everything', async () => {
  const mock = await startMockSignIn();
  onClose(() => mock.stop());
  const first = await launch({ oauth: { browser: 'fetch' }, env: HOST_TAP_ENV, settings: POWER_UI, server: { script: [{ text: 'Hello from the signed-in model.' }, { text: 'Still here after the renewal.' }] } });
  let { app, page } = first;
  const { server, dir } = first;
  mock.setUpstream(server.url);
  let consoleText = '';
  app.process().stdout?.on('data', (chunk: Buffer) => (consoleText += chunk.toString('utf8')));
  app.process().stderr?.on('data', (chunk: Buffer) => (consoleText += chunk.toString('utf8')));
  await waitForPicker(page, 'mock/mock-model');

  // Off until the owner enters what their own enrolment gave them and switches it on.
  await page.getByTestId('nav-power').click();
  await expect(page.getByTestId('signin-status')).toHaveAttribute('data-configured', 'false');
  await expect(page.getByTestId('signin-start')).toBeDisabled();
  await fillRoute(page, mock);

  await page.getByTestId('signin-start').click();
  await expect(page.getByTestId('signin-status')).toContainText('Signed in.', { timeout: 20_000 });
  // The standard flow, done properly: a challenge, hashed; a state; a redirect to this computer.
  const authorize = mock.oauth.requestsTo('/authorize')[0];
  expect(authorize?.query['code_challenge_method']).toBe('S256');
  expect((authorize?.query['code_challenge'] ?? '').length).toBeGreaterThanOrEqual(43);
  expect((authorize?.query['state'] ?? '').length).toBeGreaterThanOrEqual(16);
  expect(authorize?.query['redirect_uri']).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
  expect(mock.oauth.requestsTo('/token')[0]?.form['code_verifier']?.length).toBeGreaterThanOrEqual(43);
  // The state was for one answer: the same answer sent again is not taken, and no second exchange is made.
  const exchanges = mock.oauth.requestsTo('/token').length;
  await fetch(`${authorize?.query['redirect_uri'] ?? ''}?code=again&state=${authorize?.query['state'] ?? ''}`).catch(() => null);
  expect(mock.oauth.requestsTo('/token')).toHaveLength(exchanges);

  // Main added the provider entry; the token is nowhere in it.
  const provider = (readSettings(dir)['providers'] as { id: string; signIn?: string; baseUrl: string; auth: string }[]).find((entry) => entry.id === 'chatgpt');
  expect(provider).toMatchObject({ signIn: 'chatgpt', auth: 'bearer', baseUrl: `${mock.apiOrigin}/v1` });

  // A chat turn through it reaches the model behind the stand-in API, with the stand-in's token.
  await page.getByTestId('nav-chat').click();
  const option = page.getByTestId('model-picker').locator('option[value^="chatgpt/"]').first();
  await expect(option).toHaveCount(1, { timeout: 15_000 });
  await page.getByTestId('model-picker').selectOption((await option.getAttribute('value')) ?? '');
  await send(page, 'Hello through the sign-in');
  await expect(assistantText(page, 0)).toContainText('Hello from the signed-in model.');
  await turnOver(page);
  const chatCalls = (): typeof mock.apiCalls => mock.apiCalls.filter((call) => call.path.endsWith('/chat/completions'));
  expect(chatCalls()).toHaveLength(1);
  expect(chatCalls()[0]?.accepted).toBe(true);
  const firstToken = bearerOf(chatCalls()[0]?.authorization);
  expect(firstToken.length).toBeGreaterThan(8);
  const refreshToken = mock.oauth.liveRefreshTokens()[0] ?? '';
  expect(refreshToken.length).toBeGreaterThan(8);

  // Nothing main told the agent host in this run held a token.
  expect(await sentToHost(app, [firstToken, refreshToken])).toEqual([]);
  expect((await brokerStats(app)).rawReleases['provider'] ?? 0).toBe(0);

  // An hour passes with the app closed: the service no longer takes the token, and the saved one is past its time.
  const kept = await closeApp();
  const tokenCallsBefore = mock.oauth.requestsTo('/token').length;
  mock.oauth.expireAccessTokens();
  {
    const file = join(dir, 'vault.json');
    const vault = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { data: string }>;
    const name = Object.keys(vault).find((key) => key.startsWith('signin')) ?? '';
    const saved = JSON.parse(Buffer.from(Buffer.from(vault[name]?.data ?? '', 'base64').toString('utf8'), 'base64').toString('utf8')) as { expiresAt: string };
    saved.expiresAt = new Date(Date.now() - 60_000).toISOString();
    (vault[name] as { data: string }).data = Buffer.from(Buffer.from(JSON.stringify(saved), 'utf8').toString('base64'), 'utf8').toString('base64');
    writeFileSync(file, JSON.stringify(vault));
  }
  const again = await launch({ reuse: kept, oauth: { browser: 'fetch' }, env: HOST_TAP_ENV });
  ({ app, page } = again);
  app.process().stdout?.on('data', (chunk: Buffer) => (consoleText += chunk.toString('utf8')));
  app.process().stderr?.on('data', (chunk: Buffer) => (consoleText += chunk.toString('utf8')));
  await expect(page.getByTestId('chat-input')).toBeVisible();
  // The next turn goes through with a renewed token, and the service was asked for exactly one renewal.
  const optionAgain = page.getByTestId('model-picker').locator('option[value^="chatgpt/"]').first();
  await expect(optionAgain).toHaveCount(1, { timeout: 15_000 });
  await page.getByTestId('model-picker').selectOption((await optionAgain.getAttribute('value')) ?? '');
  await send(page, 'And again');
  await expect(assistantText(page, 0)).toContainText('Still here after the renewal.', { timeout: 30_000 });
  await turnOver(page);
  const renewals = mock.oauth.requestsTo('/token').slice(tokenCallsBefore);
  expect(renewals.map((request) => request.form['grant_type'])).toEqual(['refresh_token']);
  const secondToken = bearerOf(chatCalls().filter((call) => call.accepted).at(-1)?.authorization);
  expect(secondToken).not.toBe(firstToken);
  expect(secondToken.length).toBeGreaterThan(8);

  // No token in anything main told the agent host, in any file but the vault, on the page or in the console.
  const tokens = [firstToken, secondToken, refreshToken, ...mock.oauth.liveRefreshTokens()];
  expect(await sentToHost(app, tokens)).toEqual([]);
  expect((await brokerStats(app)).rawReleases['provider'] ?? 0).toBe(0);
  const files = profileText(dir);
  const html = await page.content();
  for (const token of tokens) {
    expect(files.includes(token), 'a file outside the vault').toBe(false);
    expect(transcriptText(dir)).not.toContain(token);
    expect(JSON.stringify(auditLines(dir))).not.toContain(token);
    expect(html).not.toContain(token);
    expect(consoleText).not.toContain(token);
    expect(JSON.stringify(server.requests)).not.toContain(token);
  }
  // The control: the same search finds them in the vault.
  expect(Object.values(vaultEntries(dir)).join('\n')).toContain(secondToken);

  // Sign out: the provider entry, the vault entry and the service's grant all go.
  await page.getByTestId('nav-power').click();
  await page.getByTestId('signin-out').click();
  await expect(page.getByTestId('signin-status')).toContainText('Ready. You are not signed in.', { timeout: 20_000 });
  expect((readSettings(dir)['providers'] as { id: string }[]).some((entry) => entry.id === 'chatgpt')).toBe(false);
  expect(Object.keys(vaultEntries(dir)).filter((name) => name.startsWith('signin'))).toEqual([]);
  expect(Object.values(vaultEntries(dir)).join('\n')).not.toContain(secondToken);
  expect(mock.oauth.revoked.length).toBeGreaterThanOrEqual(1);
});

test('S8: consent refused, an answer that belongs to no sign-in, and an address of a service that must not be signed in to each leave nothing saved', async () => {
  const mock = await startMockSignIn();
  onClose(() => mock.stop());
  const { page, dir } = await launch({ oauth: { browser: 'fetch' }, settings: POWER_UI });
  await waitForPicker(page, 'mock/mock-model');
  await fillRoute(page, mock);
  const nothingSaved = (): void => {
    expect((readSettings(dir)['providers'] as { id: string }[]).some((entry) => entry.id === 'chatgpt')).toBe(false);
    expect(Object.keys(vaultEntries(dir)).filter((name) => name.startsWith('signin'))).toEqual([]);
    expect(mock.oauth.liveRefreshTokens()).toEqual([]);
  };

  mock.oauth.mode = 'deny';
  await page.getByTestId('signin-start').click();
  await expect(page.getByTestId('signin-message')).toContainText('Access was not allowed on the sign-in page, so nothing was saved.', { timeout: 20_000 });
  await expect(page.getByTestId('signin-status')).toHaveAttribute('data-signed-in', 'false');
  nothingSaved();

  mock.oauth.mode = 'wrong-state';
  await page.getByTestId('signin-start').click();
  // The answer is not this sign-in's, so it is thrown away, and the code in it is never exchanged.
  await expect(page.getByTestId('signin-message')).toContainText('did not belong to this sign-in', { timeout: 20_000 });
  expect(mock.oauth.requestsTo('/authorize')).toHaveLength(2);
  expect(mock.oauth.requestsTo('/token')).toHaveLength(0);
  nothingSaved();

  // An address of a service whose subscriptions may not be used this way cannot even be saved.
  const before = JSON.stringify(readSettings(dir)['integrations']);
  for (const address of ['https://claude.ai/oauth/authorize', 'https://console.anthropic.com/oauth/authorize', 'https://accounts.google.com/o/oauth2/v2/auth']) {
    const saved = await page.evaluate(
      `(async () => { const s = await window.waivebot.settings.get(); try { await window.waivebot.settings.set({ ...s, integrations: { ...s.integrations, signIn: { chatgpt: { ...s.integrations.signIn.chatgpt, authUrl: ${JSON.stringify(address)} } } } }); return 'saved'; } catch { return 'refused'; } })()`,
    );
    expect(saved, address).toBe('refused');
  }
  expect(JSON.stringify(readSettings(dir)['integrations'])).toBe(before);
  // Typed into the form, it is refused with a sentence and nothing changes either.
  await page.getByTestId('signin-auth-url').fill('https://claude.ai/oauth/authorize');
  await page.getByTestId('signin-save').click();
  await expect(page.getByTestId('signin-message')).toBeVisible();
  expect(JSON.stringify(readSettings(dir)['integrations'])).toBe(before);
  nothingSaved();
  // There is one route only: no other subscription sign-in exists to be asked for.
  expect(await page.evaluate(`window.waivebot.signIn.status('claude').then(() => 'answered', () => 'refused')`)).toBe('refused');
});
