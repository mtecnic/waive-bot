import { expect, test } from '@playwright/test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { version } from '../../package.json';
import { Settings } from '../../src/shared/settings';
import { closeCurrent, launch, onClose } from './harness';
import { recordExternalLinks } from './helpers';

test.afterEach(closeCurrent);

/** Answers like the page of this project's releases: with the address of the newest one, and nothing else. */
async function releases(): Promise<{ url: string; asked: { path: string; headers: Record<string, unknown> }[]; publish(version: string | null): void }> {
  const asked: { path: string; headers: Record<string, unknown> }[] = [];
  let newest: string | null = null;
  const server = createServer((req, res) => {
    asked.push({ path: req.url ?? '', headers: req.headers });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mtecnic/waive-bot/releases`;
    res.writeHead(302, { location: newest === null ? url : `${url}/tag/v${newest}` }).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onClose(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked, publish: (version) => (newest = version) };
}

test('a newer version: nobody is asked until the owner switches it on, then a bar names it, opens its page in the browser, and "Not now" holds until the next one', async () => {
  const site = await releases();
  const { app, page } = await launch({ env: { WAIVEBOT_TEST_RELEASES: site.url } });
  const opened = await recordExternalLinks(app);
  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('updates-check')).not.toBeChecked();
  await expect(page.getByTestId('updates-state')).toHaveText(`You have version ${version}.`);
  await expect(page.getByTestId('updates-look')).toHaveCount(0);
  // The page cannot make the app ask while the switch is off.
  await page.evaluate('window.waivebot.updates.look()');
  expect(site.asked).toEqual([]);
  await expect(page.getByTestId('settings-egress')).not.toContainText('github.com');

  await page.getByTestId('updates-check').click();
  await expect(page.getByTestId('updates-check')).toBeChecked();
  await expect(page.getByTestId('updates-state')).toContainText('No version has been published yet');
  await expect(page.getByTestId('settings-egress')).toContainText('github.com');
  expect(site.asked).toHaveLength(1);
  expect(site.asked[0]?.path).toBe('/mtecnic/waive-bot/releases/latest');
  expect(site.asked[0]?.headers['user-agent']).toBe('waivebot');
  await expect(page.getByTestId('update-notice')).toHaveCount(0);

  site.publish('99.1.0');
  await page.getByTestId('updates-look').click();
  await expect(page.getByTestId('update-notice')).toContainText('waivebot 99.1.0 is out.');
  await expect(page.getByTestId('updates-state')).toContainText('Version 99.1.0 is out');
  // The bar is part of the window behind the Settings panel.
  await page.getByTestId('close-settings').click();
  await expect(page.getByTestId('update-notice')).toContainText(`You have ${version}.`);
  await page.getByTestId('update-open').click();
  await expect.poll(opened).toEqual(['https://github.com/mtecnic/waive-bot/releases/tag/v99.1.0']);

  await page.getByTestId('update-not-now').click();
  await expect(page.getByTestId('update-notice')).toHaveCount(0);
  await page.getByTestId('open-settings').click();
  await page.getByTestId('updates-look').click();
  await expect.poll(() => site.asked.length).toBe(3);
  await expect(page.getByTestId('updates-look')).toBeEnabled();
  await expect(page.getByTestId('update-notice')).toHaveCount(0);
  site.publish('99.2.0');
  await page.getByTestId('updates-look').click();
  await expect(page.getByTestId('update-notice')).toContainText('waivebot 99.2.0 is out.');

  await page.getByTestId('updates-check').click();
  await expect(page.getByTestId('updates-check')).not.toBeChecked();
  await expect(page.getByTestId('update-notice')).toHaveCount(0);
  await expect(page.getByTestId('updates-state')).toHaveText(/^You have version \d+\.\d+\.\d+\.$/);
  const saved = Settings.parse(await page.evaluate('window.waivebot.settings.get()'));
  expect(saved.updates).toEqual({ check: false, notNow: '99.1.0' });
});
