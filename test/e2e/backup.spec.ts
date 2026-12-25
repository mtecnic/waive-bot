import { expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { realTmpDir, removeTempDir } from '../fixtures/platform';
import { closeApp, closeCurrent, launch, onClose, TEST_KEY } from './harness';
import { assistantText, auditLines, auditOnce, openPlace, profileText, readSettings, send, transcriptText, turnOver } from './helpers';

test.afterEach(closeCurrent);

const PASSWORD = 'a long enough password';

function put(root: string, path: string, content: string): void {
  const file = join(root, ...path.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/**
 * Under test the app is started again by the test: Playwright would lose sight of one that starts itself. `note` is
 * where the app writes what it would have been started with. Resolves with that once it has quit.
 */
async function restartOf(app: ElectronApplication, note: string): Promise<{ args: Promise<string[]> }> {
  const closed = new Promise<void>((resolve) => app.once('close', () => resolve()));
  await app.evaluate(({ app: electron }, to) => {
    const fs = process.getBuiltinModule('node:fs');
    electron.relaunch = (options) => fs.writeFileSync(to, JSON.stringify(options?.args ?? null));
  }, note);
  return { args: closed.then(() => JSON.parse(readFileSync(note, 'utf8')) as string[]) };
}

test('everything on one PC goes into one locked file, and comes back on another: bots, a conversation, memory and a saved key, all bots paused, and nothing that was allowed without asking', async () => {
  test.setTimeout(180_000);
  const away = mkdtempSync(join(realTmpDir(), 'waivebot-stick-'));
  onClose(() => removeTempDir(away));
  const file = join(away, 'moving.waivebackup');

  // ----- The old PC -----
  const old = await launch({
    keyed: true,
    env: { WAIVEBOT_TEST_PICK_BACKUP: file },
    bot: { name: 'Clerk', preset: 'full' },
    moreBots: [{ id: 'books', name: 'Books', prompt: 'You keep the books.', preset: 'ask' }],
  });
  await old.page.evaluate(`window.waivebot.vault.setSecret('keyed', ${JSON.stringify(TEST_KEY)})`);
  await send(old.page, 'When do I call the tax adviser?');
  await turnOver(old.page);
  const answer = await assistantText(old.page, 0).innerText();
  put(old.dir, 'memory/books/MEMORY.md', 'The tax adviser is called on Mondays.\n');
  put(old.dir, 'approvals/grants.json', JSON.stringify({ marker: 'only-on-the-old-pc' }));
  put(old.dir, 'trust/folders.json', JSON.stringify({ marker: 'only-on-the-old-pc' }));
  put(old.workspaceDir, 'offers/offer.txt', 'An offer');

  // A first one, so that there is something in the activity log. The second takes its place.
  expect(await old.page.evaluate(`window.waivebot.backup.make({ password: 'some other password', botFiles: false })`)).toMatchObject({ ok: true });

  await old.page.getByTestId('open-settings').click();
  const section = old.page.getByTestId('settings-backup');
  await expect(section).toContainText('without it nobody can open the file');
  await expect(section.getByTestId('backup-make')).toBeDisabled();
  await section.getByTestId('backup-password').fill('too short');
  await expect(section.getByTestId('backup-password-problem')).toContainText('at least 12');
  await section.getByTestId('backup-password').fill(PASSWORD);
  await section.getByTestId('backup-password-again').fill(`${PASSWORD}!`);
  await expect(section.getByTestId('backup-password-problem')).toHaveText('The two passwords are not the same.');
  await expect(section.getByTestId('backup-make')).toBeDisabled();
  await section.getByTestId('backup-password-again').fill(PASSWORD);
  await expect(section.getByTestId('backup-bot-files')).not.toBeChecked();
  await section.getByTestId('backup-bot-files').check();
  await expect(section.getByTestId('backup-bot-files-size')).toContainText('Adds 1 file');
  await section.getByTestId('backup-make').click();
  await expect(section.getByTestId('backup-made')).toContainText('moving.waivebackup');
  await expect(section.getByTestId('backup-made')).toContainText('1 conversation, 1 saved key or password, 1 file of your bots');
  await expect(section.getByTestId('backup-password')).toHaveValue('');
  expect(readdirSync(away)).toEqual(['moving.waivebackup']);
  const raw = readFileSync(file);
  for (const word of [TEST_KEY, 'tax adviser', 'only-on-the-old-pc', 'An offer', PASSWORD]) expect(raw.includes(word)).toBe(false);
  const made = await auditOnce(old.dir, (lines) => lines.some((line) => line['kind'] === 'backup'), 'the backup');
  expect(JSON.stringify(made.filter((line) => line['kind'] === 'backup'))).not.toContain('keyed');
  const oldTexts = profileText(old.dir);
  expect(oldTexts).not.toContain(PASSWORD);

  const oldServer = old.server;
  await closeApp();
  onClose(async () => {
    await oldServer.close();
    removeTempDir(old.dir);
  });

  // ----- The new PC: a folder of its own, with something in it already -----
  const fresh = await launch({ env: { WAIVEBOT_TEST_PICK_BACKUP: file }, bot: { name: 'Mine' }, args: ['--hidden'] });
  put(fresh.dir, 'approvals/marker.json', '{"mine":true}');
  await fresh.page.getByTestId('open-settings').click();
  const page = fresh.page.getByTestId('settings-backup');
  await page.getByTestId('restore-choose').click();
  await expect(page.getByTestId('restore-chosen')).toHaveText('moving.waivebackup');
  await page.getByTestId('restore-password').fill('not the password');
  await page.getByTestId('restore-open').click();
  await expect(page.getByTestId('restore-message')).toContainText('This password does not open the file.');
  await page.getByTestId('restore-password').fill(PASSWORD);
  await page.getByTestId('restore-open').click();
  await expect(page.getByTestId('restore-inside')).toContainText('2 bots, 1 conversation, 0 mailboxes, 1 saved key or password');
  await expect(page.getByTestId('restore-bots')).toContainText('Clerk: Full auto');
  // Its folder on the old PC was in no place that could be worked out here: said before anything changes.
  await expect(page.getByTestId('restore-places')).toContainText('Clerk, the folder it works in');
  await expect(page.getByTestId('restore-again')).toContainText('What you allowed to happen without asking');
  expect((readSettings(fresh.dir)['bots'] as { name: string }[])[0]?.name).toBe('Mine');
  // Not even while it lies ready is the key anywhere in the open.
  expect(profileText(fresh.dir)).not.toContain(TEST_KEY);

  const restart = await restartOf(fresh.app, join(away, 'restart.json'));
  await page.getByTestId('restore-apply').click();
  await expect(page.getByTestId('restore-restarting')).toBeVisible();
  // Started again as it was started, in a window even when this one began without.
  const args = await restart.args;
  expect(args).toContain('out/main/index.js');
  expect(args).not.toContain('--hidden');
  expect(existsSync(join(fresh.dir, 'restore.json'))).toBe(true);
  expect((readSettings(fresh.dir)['bots'] as { name: string }[])[0]?.name).toBe('Mine');

  // ----- The new PC, started again -----
  const back = await launch({ reuse: { server: fresh.server, dir: fresh.dir, workspaceDir: fresh.workspaceDir } });
  await expect(back.page.getByTestId('restored-notice')).toContainText('make sure waivebot is closed on the old PC');
  await expect(back.page.getByTestId('paused-notice')).toContainText('All bots are paused');
  expect(existsSync(join(back.dir, 'restore.json'))).toBe(false);
  expect(existsSync(join(back.dir, 'restore'))).toBe(false);
  const settings = readSettings(back.dir) as { background: { paused: boolean }; bots: { id: string; name: string; preset: string; workspaceRoot?: string }[] };
  expect(settings.background.paused).toBe(true);
  expect(settings.bots.map((bot) => [bot.name, bot.preset])).toEqual([['Clerk', 'full'], ['Books', 'ask']]);
  expect(await back.page.evaluate("window.waivebot.vault.hasSecret('keyed')")).toBe(true);
  expect(transcriptText(back.dir)).toContain('When do I call the tax adviser?');
  // The files of its folder were put into the folder a bot has by default here.
  const clerk = settings.bots[0]?.workspaceRoot ?? '';
  expect(clerk.startsWith(join(fresh.workspaceDir, '.documents'))).toBe(true);
  expect(readFileSync(join(clerk, 'offers', 'offer.txt'), 'utf8')).toBe('An offer');

  // The conversation is in the list and opens; what the bot remembers is there.
  await back.page.getByTestId('session-open').first().click();
  await expect(assistantText(back.page, 0)).toHaveText(answer);
  expect(readFileSync(join(back.dir, 'memory', 'books', 'MEMORY.md'), 'utf8')).toContain('Mondays');

  // No standing permission, of this PC or of the other. What was here is in a folder of its own.
  expect(await back.page.evaluate('window.waivebot.approvals.grants()')).toEqual([]);
  expect(profileText(back.dir)).not.toContain('only-on-the-old-pc');
  const kept = readdirSync(back.dir).filter((name) => name.startsWith('before-restore-'));
  expect(kept).toHaveLength(1);
  expect(readFileSync(join(back.dir, kept[0] ?? '', 'approvals', 'marker.json'), 'utf8')).toBe('{"mine":true}');
  const earlier = readdirSync(join(back.dir, 'audit-earlier'));
  expect(earlier).toHaveLength(1);
  expect(readFileSync(join(back.dir, 'audit-earlier', earlier[0] ?? '', 'audit.jsonl'), 'utf8')).toContain('"status":"made"');
  await auditOnce(back.dir, (lines) => lines.some((line) => line['kind'] === 'backup' && line['status'] === 'done'), 'the restore');
  // This PC's own log goes on: nothing of the other PC was put into it.
  expect(auditLines(back.dir).filter((line) => line['kind'] === 'backup').map((line) => line['status'])).toEqual(['prepared', 'done']);
  expect(await back.page.evaluate('window.waivebot.audit.verify()')).toEqual({ ok: true });

  // Said once; the list stays in Settings, with the place of what was here before.
  await back.page.getByTestId('restored-ok').click();
  await expect(back.page.getByTestId('restored-notice')).toHaveCount(0);
  await back.page.getByTestId('paused-resume').click();
  await expect(back.page.getByTestId('paused-notice')).toHaveCount(0);
  await back.page.getByTestId('open-settings').click();
  await back.page.getByTestId('last-restore').locator('summary').click();
  await expect(back.page.getByTestId('last-restore-before')).toHaveText(join(back.dir, kept[0] ?? ''));
  await back.page.reload();
  await expect(back.page.getByTestId('open-settings')).toBeVisible();
  await expect(back.page.getByTestId('restored-notice')).toHaveCount(0);
});

test('a bot whose folder was not found here has none until one is chosen, and a file that is no backup says so', async () => {
  test.setTimeout(120_000);
  const away = mkdtempSync(join(realTmpDir(), 'waivebot-stick-'));
  onClose(() => removeTempDir(away));
  const file = join(away, 'mine.waivebackup');
  writeFileSync(file, 'no backup at all');
  const first = await launch({ env: { WAIVEBOT_TEST_PICK_BACKUP: file, WAIVEBOT_TEST_PICK_FOLDER: away } });
  await first.page.getByTestId('open-settings').click();
  const section = first.page.getByTestId('settings-backup');
  await section.getByTestId('restore-choose').click();
  await section.getByTestId('restore-password').fill(PASSWORD);
  await section.getByTestId('restore-open').click();
  await expect(section.getByTestId('restore-message')).toHaveText('This file is not a waivebot backup.');
  await section.getByTestId('restore-discard').click();

  await section.getByTestId('backup-password').fill(PASSWORD);
  await section.getByTestId('backup-password-again').fill(PASSWORD);
  await section.getByTestId('backup-make').click();
  await expect(section.getByTestId('backup-made')).toBeVisible();
  await section.getByTestId('restore-choose').click();
  await section.getByTestId('restore-password').fill(PASSWORD);
  await section.getByTestId('restore-open').click();
  await expect(section.getByTestId('restore-contents')).toBeVisible();
  const restart = await restartOf(first.app, join(away, 'restart.json'));
  await section.getByTestId('restore-apply').click();
  await restart.args;

  const back = await launch({ reuse: { server: first.server, dir: first.dir, workspaceDir: first.workspaceDir }, env: { WAIVEBOT_TEST_PICK_FOLDER: away } });
  await back.page.getByTestId('restored-ok').click();
  await openPlace(back.page, 'bots');
  await back.page.getByTestId('bot-row').first().click();
  await expect(back.page.getByTestId('bot-workspace-path')).toHaveText('No folder yet');
  await expect(back.page.getByTestId('bot-folder-to-choose')).toContainText(first.workspaceDir);
  await back.page.getByTestId('bot-workspace').click();
  await expect(back.page.getByTestId('bot-workspace-path')).toHaveText(away);
  await expect(back.page.getByTestId('bot-folder-to-choose')).toHaveCount(0);
});
