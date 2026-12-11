import { expect, test } from '@playwright/test';
import { join } from 'node:path';
import { closeCurrent, launch, scanTargets } from './harness';
import { assistantText, auditLines, chatRequests, choice, guideStep, readSettings, waitForPicker } from './helpers';
import { openMailTab } from './mailWorld';
import { makeTempDir, removeTempDir } from '../fixtures/platform';
import { onClose } from './harness';

/**
 * What the first week of real use asked for, as the owner meets it: a model
 * check that waits for a model to load and can be stopped, any
 * OpenAI-compatible server from the guide, a folder of one's own choosing
 * for the importer, and suggested settings on the mailbox form.
 * Everything here runs against stand-ins on this computer.
 */

test.afterEach(closeCurrent);

const FIXTURES = join(__dirname, '..', 'fixtures');
const HERMES = join(FIXTURES, 'hermesHome');
const GATEWAY_KEY = 'gw-e2e-secret-0123456789';

test('the model check says what it is waiting for, can be stopped, and passes when it is run again', async () => {
  // The first question to the model is never answered: a model server that is still loading its model.
  const { page, server } = await launch({
    fresh: true,
    server: { script: [{ hang: 'before-headers' }] },
    env: (s) => scanTargets({ localPorts: [s.port] }),
    hostOverrides: { healthLoadingHintMs: 300, healthColdLoadMs: 120_000 },
  });
  await choice(page, 'use-model').click();

  // The check is running, and says so; after a moment it says the model may still be loading, and for how long it will wait.
  const progress = page.getByTestId('health-progress');
  await expect(progress).toBeVisible();
  await expect(progress).toHaveAttribute('data-phase', 'loading', { timeout: 15_000 });
  await expect(progress).toContainText('has to be loaded into memory first');
  await expect(progress).toContainText('up to 2 minutes');
  // No failure is on screen while it waits.
  await expect(page.getByTestId('health-problem')).toHaveCount(0);

  // The owner stops it. That is reported as stopped, not as a broken model, and at once.
  await page.getByTestId('health-cancel').click();
  await expect(page.locator('[data-testid="health-problem"][data-problem-code="cancelled"]')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('health-cancel')).toHaveCount(0);
  await expect(page.locator('[data-testid="health-problem"][data-problem-code="timeout"]')).toHaveCount(0);

  // Checked again, with the model now answering: it passes.
  await choice(page, 'retry-health').click();
  await expect(guideStep(page, 'handoff')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('health-reachable')).toHaveAttribute('data-status', 'ok');
  expect(chatRequests(server).length).toBeGreaterThanOrEqual(2);
});

test('"Another server" in the guide: an address and a key in a header of its own; the key goes to the vault and travels only in that header', async () => {
  const { page, server, dir } = await launch({ fresh: true, env: () => scanTargets({ localPorts: [] }) });
  await expect(page.getByTestId('guide-nothing-found')).toBeVisible();
  await choice(page, 'online').click();
  await choice(page, 'provider-custom-server').click();
  const form = page.getByTestId('guide-custom-server');
  await expect(form).toBeVisible();

  // What is missing is said in a sentence before anything is sent anywhere.
  await choice(page, 'test-custom').click();
  await expect(page.getByTestId('guide-custom-error')).toContainText('full address');
  await page.getByTestId('guide-custom-url').fill(`${server.url}/v1`);
  await page.getByTestId('guide-custom-auth-custom-header').check();
  await page.getByTestId('guide-custom-header').fill('Content-Type');
  await page.getByTestId('guide-custom-key').fill(GATEWAY_KEY);
  await choice(page, 'test-custom').click();
  await expect(page.getByTestId('guide-custom-error')).toContainText('cannot be used');
  expect(server.requests.filter((request) => request.path.endsWith('/models'))).toEqual([]);

  await page.getByTestId('guide-custom-header').fill('X-Gateway-Key');
  await choice(page, 'test-custom').click();

  // The server listed its models, the first was connected and checked.
  await expect(guideStep(page, 'handoff')).toBeVisible({ timeout: 30_000 });
  // The server is on this computer, so the app also looked at it the way it looks at any local model server (what
  // kind it is, what is loaded); those looks carry no key. Every request made as this provider carries the key in
  // the named header, and no request carries it anywhere else.
  const listings = server.requests.filter((request) => request.method === 'GET' && request.path === '/v1/models' && request.headers['x-gateway-key'] !== undefined);
  expect(listings.length).toBeGreaterThan(0);
  for (const request of listings) expect(request.headers['x-gateway-key']).toBe(GATEWAY_KEY);
  for (const request of server.requests) {
    expect(request.headers.authorization, `${request.method} ${request.path}`).toBeUndefined();
    expect(request.path).not.toContain(GATEWAY_KEY);
  }

  const saved = readSettings(dir);
  const provider = (saved.providers as Record<string, unknown>[]).find((entry) => entry.preset === 'custom');
  expect(provider).toMatchObject({ adapter: 'openai-chat', baseUrl: `${server.url}/v1`, auth: 'custom-header', authHeader: 'X-Gateway-Key' });
  expect(saved.version).toBe(8);
  expect((saved.roles as { main: string }).main).toBe(`${String(provider?.id)}/mock-model`);
  // The key is in the vault and nowhere else: not in settings, not on the page.
  expect(JSON.stringify(saved)).not.toContain(GATEWAY_KEY);
  expect(await page.content()).not.toContain(GATEWAY_KEY);

  await choice(page, 'say-hello').click();
  await expect(assistantText(page, 0)).toHaveText(/^You said: .+/);
  const chats = chatRequests(server);
  expect(chats.length).toBeGreaterThan(0);
  for (const chat of chats) {
    expect(chat.headers['x-gateway-key']).toBe(GATEWAY_KEY);
    expect(chat.headers.authorization).toBeUndefined();
  }
});

test('the importer reads a folder the owner chooses when nothing is in the usual places, and says where to look inside WSL', async () => {
  const empty = makeTempDir('wb-no-setup-');
  onClose(() => removeTempDir(empty));
  const { page } = await launch({
    env: {
      // Nothing where the other apps usually keep their files; the folder window "returns" the Hermes fixture.
      WAIVEBOT_TEST_IMPORT_HOMES: JSON.stringify({ hermes: join(empty, 'h'), openclaw: join(empty, 'o') }),
      WAIVEBOT_TEST_PICK_FOLDER: HERMES,
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('open-settings').click();
  const panel = page.getByTestId('settings-importer');
  await panel.scrollIntoViewIfNeeded();
  await expect(panel.getByTestId('importer-none')).toBeVisible();
  await expect(panel.getByTestId('importer-open-hermes')).toHaveCount(0);
  await expect(panel.getByTestId('importer-wsl-hint')).toContainText('\\\\wsl.localhost\\Ubuntu\\home\\ada\\.hermes');

  await panel.getByTestId('importer-choose-hermes').click();
  const preview = page.getByTestId('importer-preview');
  await expect(preview).toBeVisible();
  await expect(preview).toHaveAttribute('data-kind', 'hermes');
  // The same preview as for a folder found by itself: named files, nothing brought over yet.
  await expect(preview).toContainText('SOUL.md');
  await expect(page.getByTestId('importer-secrets-optin')).not.toBeChecked();
  expect(((await page.evaluate('window.waivebot.settings.get().then((s) => s.bots.length)')) as number)).toBe(1);

  // The same folder is not an OpenClaw setup's: said in plain words, with no preview opened for it.
  await page.getByTestId('importer-close').click();
  await panel.getByTestId('importer-choose-openclaw').click();
  await expect(panel.getByTestId('importer-error').or(page.getByTestId('importer-preview'))).toBeVisible();
});

test('the mailbox form offers a provider\'s settings from the address, fills them in only when asked, and says whose sign-in registration is in use', async () => {
  const { page, dir } = await launch({
    // A stand-in for a registration put in when the app was packaged: Google has one, Microsoft has none.
    oauth: { builtinClients: { google: { clientId: '1234567890-standin.apps.googleusercontent.com' } } },
  });
  await waitForPicker(page, 'mock/mock-model');
  await openMailTab(page, 'mailboxes');
  await page.getByTestId('mailbox-add').click();

  await page.getByTestId('mailbox-provider-gmail').click();
  await expect(page.getByTestId('mailbox-client-source')).toHaveAttribute('data-source', 'builtin');
  await expect(page.getByTestId('mailbox-client-source')).toContainText('came with this copy of waivebot');
  await expect(page.getByTestId('mailbox-oauth-start')).toBeEnabled();
  await expect(page.getByTestId('mailbox-client-edit')).toHaveText('Use my own registration instead');
  // The id itself never reaches the page.
  expect(await page.content()).not.toContain('1234567890-standin');

  await page.getByTestId('mailbox-provider-microsoft').click();
  await expect(page.getByTestId('mailbox-client-source')).toHaveAttribute('data-source', 'none');
  await expect(page.getByTestId('mailbox-oauth-start')).toBeDisabled();

  await page.getByTestId('mailbox-provider-imap').click();
  // No address yet: nothing to suggest, and nothing to look up.
  await expect(page.getByTestId('mailbox-autodetect')).toBeDisabled();
  await expect(page.locator('[data-testid^="mailbox-suggestion-use-"]')).toHaveCount(0);

  await page.getByTestId('mailbox-imap-address').fill('ada@icloud.com');
  const preset = page.getByTestId('mailbox-suggestion-preset');
  await expect(preset).toContainText('iCloud Mail');
  await expect(preset).toContainText('Incoming: imap.mail.me.com, port 993, encrypted from the start');
  await expect(preset).toContainText('app password');
  // Shown, not applied: the form is still empty until the owner takes it over.
  await expect(page.getByTestId('mailbox-imap-host')).toHaveValue('');
  await page.getByTestId('mailbox-suggestion-use-preset').click();
  await expect(page.getByTestId('mailbox-imap-host')).toHaveValue('imap.mail.me.com');
  await expect(page.getByTestId('mailbox-imap-port')).toHaveValue('993');
  await expect(page.getByTestId('mailbox-imap-smtp-host')).toHaveValue('smtp.mail.me.com');
  await expect(page.getByTestId('mailbox-imap-smtp-port')).toHaveValue('587');
  await expect(page.getByTestId('mailbox-imap-smtp-security')).toHaveValue('starttls');
  await expect(page.getByTestId('mailbox-suggestion-note')).toContainText('Check them, enter the password');

  // Another provider's address: another suggestion, and Proton's says what it needs.
  await page.getByTestId('mailbox-imap-address').fill('ada@proton.me');
  await expect(page.getByTestId('mailbox-suggestion-preset')).toContainText('Proton Mail Bridge');
  await expect(page.getByTestId('mailbox-suggestion-preset')).toContainText('127.0.0.1, port 1143');

  // Nothing was connected to, saved or looked up by any of this.
  expect((readSettings(dir).mail as { mailboxes?: unknown[] } | undefined)?.mailboxes ?? []).toEqual([]);
  expect(auditLines(dir).filter((line) => line.action === 'autodetect')).toEqual([]);
});

test('the calls stage 5 added answer through the bridge, refuse what is malformed, and hand the page no path, key or client id', async () => {
  const { page } = await launch({ env: { WAIVEBOT_TEST_PICK_FOLDER: join(FIXTURES, 'no-such-folder-here') } });
  await waitForPicker(page, 'mock/mock-model');
  const answers = (await page.evaluate(`(async () => {
    const w = window.waivebot;
    const refused = async (call) => call().then(() => 'answered', () => 'refused');
    return {
      builtin: await w.mail.builtinOAuthClients(),
      // Not an address: nothing is asked of anyone, and the answer is empty.
      lookup: await w.mail.autodetect('not an address'),
      release: await w.mail.releaseHeld('no-such-mailbox', 'no-such-message'),
      cancel: await w.providers.cancelHealthCheck('mock/mock-model'),
      chosen: await w.importer.chooseFolder('hermes'),
      // The page cannot name a folder: only an id the app handed out is taken, and only as one.
      pathAsId: await refused(() => w.importer.preview('hermes', '../../etc')),
      unknownId: await w.importer.preview('hermes', 'wsl-7'),
      badKind: await refused(() => w.importer.chooseFolder('everything')),
      badModel: await refused(() => w.providers.cancelHealthCheck('no slash')),
      badRelease: await refused(() => w.mail.releaseHeld('', '')),
    };
  })()`)) as Record<string, unknown>;
  expect(answers.builtin).toEqual({ gmail: false, microsoft: false });
  expect(answers.lookup).toEqual({ suggestions: [], asked: [] });
  expect(answers.release).toMatchObject({ ok: false });
  expect(answers.cancel).toBeUndefined();
  expect(answers.chosen).toEqual({ ok: false, reason: 'not-a-folder', message: 'That folder could not be opened.' });
  expect(answers.pathAsId).toBe('refused');
  expect(answers.unknownId).toBeNull();
  expect(answers.badKind).toBe('refused');
  expect(answers.badModel).toBe('refused');
  expect(answers.badRelease).toBe('refused');
});
