import { expect, test } from '@playwright/test';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { closeCurrent, launch, onClose } from './harness';
import { answerApproval, chatBodies, openPlace, readSettings, send, turnOver, waitForPicker, settingsReachedHost } from './helpers';
import { makePlugin, makePublisher, manifestFor } from '../fixtures/plugins/makePlugin';
import { makeTempDir, removeTempDir } from '../fixtures/platform';

test.afterEach(closeCurrent);

test('a signed package is previewed, installed, switched on and used; a changed one is refused', async () => {
  const acme = makePublisher('acme-2026');
  const source = makeTempDir('wb-e2e-plugin-');
  const folder = join(source, 'hello');
  await makePlugin(folder, manifestFor('hello', acme, { server: { kind: 'stdio', command: 'node', args: ['server/index.mjs'] } }), acme);
  const { page, server, dir } = await launch({
    env: { WAIVEBOT_TEST_PICK_FOLDER: folder },
    settings: { ui: { sendKey: 'enter', autoScroll: true, simpleMode: false }, plugins: { trustedPublishers: [acme.trusted] } },
    server: { script: [{ toolCalls: [{ name: 'mcp-plugin-hello__hello', args: { name: 'owner' } }] }, { text: 'Said hello.' }] },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('nav-tools').click();
  await expect(page.getByTestId('plugins-no-catalogue')).toContainText('no catalogue');
  await page.getByTestId('plugin-install').click();
  await expect(page.getByTestId('plugin-preview')).toBeVisible();
  await expect(page.getByTestId('plugin-preview-signature')).toHaveAttribute('data-signature', 'valid');
  await expect(page.getByTestId('plugin-preview-permissions')).toContainText('It runs a program on this computer: node server/index.mjs');
  await expect(page.getByTestId('plugin-preview-permissions')).toContainText('It asks for no internet and gets none.');
  await expect(page.getByTestId('plugin-refused')).toHaveCount(0);
  // Nothing is installed by looking.
  expect(existsSync(join(dir, 'plugins', 'hello'))).toBe(false);
  await page.getByTestId('plugin-confirm').click();
  await expect(page.getByTestId('plugin-hello')).toHaveAttribute('data-state', 'installed');
  expect(existsSync(join(dir, 'plugins', 'hello', 'server', 'index.mjs'))).toBe(true);
  await expect(page.getByTestId('mcp-server-plugin-hello')).toHaveCount(0);

  await page.getByTestId('plugin-enable-hello').click();
  await expect(page.getByTestId('plugin-hello')).toHaveAttribute('data-state', 'enabled');
  await expect(page.getByTestId('mcp-status-plugin-hello')).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
  await expect(page.getByTestId('mcp-tool-plugin-hello-hello')).toBeChecked();
  // A tool the package did not declare is listed by the server and is not ticked.
  await expect(page.getByTestId('mcp-tool-plugin-hello-undeclared')).not.toBeChecked();
  await page.getByTestId('mcp-bot-plugin-hello-hello-assistant').check();
  // The tick is saved a moment later; a message sent before it reaches the agent host finds the tool not on offer.
  await settingsReachedHost(page, `(s) => JSON.stringify(s.bots ?? s).includes('mcp-plugin-hello__hello')`);

  await openPlace(page, 'chat');
  await send(page, 'Say hello');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  await openPlace(page, 'approvals');
  await expect(page.getByTestId('approval-item').first()).toContainText('hello (plugin-hello)');
  await answerApproval(page, 'allow-once');
  await openPlace(page, 'chat');
  await turnOver(page, 30_000);
  const last = JSON.stringify(chatBodies(server).at(-1));
  expect(last).toContain('hello owner from');
  // `last` is JSON text, where each backslash of a Windows path is written twice: look for the path as JSON writes it.
  expect(last).toContain(JSON.stringify(join('mcp-work', 'plugin-hello')).slice(1, -1));

  // The folder is changed after it was signed: the next look refuses it and it cannot be confirmed.
  appendFileSync(join(folder, 'server', 'index.mjs'), '\n// changed');
  await page.getByTestId('nav-tools').click();
  await page.getByTestId('plugin-install').click();
  await expect(page.getByTestId('plugin-preview-signature')).toHaveAttribute('data-signature', 'invalid');
  await expect(page.getByTestId('plugin-refused')).toContainText('signature does not match');
  await expect(page.getByTestId('plugin-confirm')).toBeDisabled();
  await page.getByTestId('plugin-preview-cancel').click();

  await page.getByTestId('plugin-remove-hello').click();
  await expect(page.getByTestId('plugin-hello')).toHaveCount(0);
  await expect(page.getByTestId('mcp-server-plugin-hello')).toHaveCount(0);
  expect(existsSync(join(dir, 'plugins', 'hello'))).toBe(false);
});

test('C7, X-25: a package from an unknown publisher, an unsigned one and one that names an address it did not declare are each refused with the reason; a folder dropped into the plugins directory is not loaded', async () => {
  const acme = makePublisher('acme-2026');
  const stranger = makePublisher('stranger-01', 'Nobody You Know');
  const source = makeTempDir('wb-e2e-plugin-');
  onClose(() => removeTempDir(source));
  const folder = join(source, 'pkg');
  const remake = async (manifest: Record<string, unknown>, signer: ReturnType<typeof makePublisher> | null): Promise<void> => {
    removeTempDir(folder);
    await makePlugin(folder, manifest, signer);
  };
  await remake(manifestFor('pkg', stranger), stranger);
  const { page, dir } = await launch({
    env: { WAIVEBOT_TEST_PICK_FOLDER: folder },
    settings: {
      ui: { sendKey: 'enter', autoScroll: true, simpleMode: false },
      plugins: { trustedPublishers: [acme.trusted] },
      // Somebody wrote a server entry by hand that claims to belong to a package nobody installed.
      mcp: { servers: [{ id: 'plugin-dropped', label: 'dropped', enabled: true, pluginName: 'dropped', transport: { kind: 'stdio', command: 'node', args: ['server/index.mjs'] }, toolAllowlist: ['hello'], readOnlyTools: [] }] },
    },
  });
  // A correctly signed package, copied into the app's own plugins folder by hand instead of installed.
  await makePlugin(join(dir, 'plugins', 'dropped'), manifestFor('dropped', acme), acme);
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('nav-tools').click();
  const preview = async (): Promise<void> => {
    await page.getByTestId('plugin-install').click();
    await expect(page.getByTestId('plugin-preview')).toBeVisible();
  };
  const refusedWith = async (signature: string, words: string | RegExp): Promise<void> => {
    await expect(page.getByTestId('plugin-preview-signature')).toHaveAttribute('data-signature', signature);
    await expect(page.getByTestId('plugin-refused')).toContainText(words);
    await expect(page.getByTestId('plugin-confirm')).toBeDisabled();
    await page.getByTestId('plugin-preview-cancel').click();
  };

  await preview();
  await refusedWith('unknown-publisher', /publisher/i);

  await remake(manifestFor('pkg', acme), null);
  await preview();
  await refusedWith('missing', /sign/i);

  // Signed by a publisher the owner trusts, and its address is not among the sites it says it needs.
  await remake(manifestFor('pkg', acme, { permissions: { network: ['api.example.com'] }, server: { kind: 'http', url: 'https://elsewhere.example.net/mcp' } }), acme);
  await preview();
  await refusedWith('valid', 'did not list');

  // Nothing was installed by any of the three, and the dropped folder is not a package the app knows.
  expect(await page.evaluate('window.waivebot.plugins.list()')).toEqual([]);
  await expect(page.getByTestId('plugins-none')).toBeVisible();
  // Its server entry was switched off at start and its program never ran.
  await expect.poll(() => ((readSettings(dir) as { mcp: { servers: { id: string; enabled: boolean }[] } }).mcp.servers.find((entry) => entry.id === 'plugin-dropped')?.enabled)).toBe(false);
  const status = (await page.evaluate('window.waivebot.mcp.status()')) as { id: string; state: string }[];
  expect(status.find((entry) => entry.id === 'plugin-dropped')?.state ?? 'off').toBe('off');
  expect(existsSync(join(dir, 'mcp-work', 'plugin-dropped'))).toBe(false);
});
