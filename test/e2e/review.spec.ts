import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, makeRepo } from '../fixtures/gitRepos';
import { closeCurrent, launch, onClose } from './harness';
import { assistantText, chatBodies, send, turnOver, waitForPicker, wireText } from './helpers';
import { makeTempDir, removeTempDir, realTmpDir } from '../fixtures/platform';

test.afterEach(closeCurrent);

/** Every file under a folder with its bytes, leaving Git's own data out: what "the owner's folder" means to the owner. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(root, rel))) {
      if (rel === '' && (name === '.git' || name === '.documents')) continue;
      const path = rel === '' ? name : `${rel}/${name}`;
      if (lstatSync(join(root, path)).isDirectory()) walk(path);
      else out[path] = readFileSync(join(root, path)).toString('base64');
    }
  };
  walk('');
  return out;
}

/** A Git project with one saved version, then an edit the owner has not saved to Git and a file Git does not know. */
async function ownerProject(): Promise<string> {
  const repo = makeTempDir('waivebot-review-');
  onClose(() => removeTempDir(repo));
  await makeRepo(repo, { 'prices.txt': 'Lamp: 48.00\nChair: 20.00\n', 'notes.md': '# Notes\n' });
  writeFileSync(join(repo, 'notes.md'), '# Notes\nCall the supplier on Monday.\n');
  writeFileSync(join(repo, 'draft.txt'), 'A draft the owner has not finished.\n');
  return repo;
}

const EDIT_AND_CREATE = [
  { toolCalls: [{ name: 'read_file', args: { path: 'prices.txt' } }] },
  { toolCalls: [{ name: 'write_file', args: { path: 'prices.txt', content: 'Lamp: 44.50\nChair: 20.00\n' } }] },
  { toolCalls: [{ name: 'write_file', args: { path: 'summary.md', content: '# Summary\nThe lamp is cheaper now.\n' } }] },
  { text: 'I lowered the lamp price and wrote a summary.' },
];

async function openReview(page: Page): Promise<void> {
  await page.getByTestId('nav-review').click();
  await expect(page.getByTestId('review-view')).toBeVisible();
  await page.getByTestId('review-item').first().click();
  await expect(page.getByTestId('review-detail')).toBeVisible();
}

const fileRow = (page: Page, path: string) => page.locator(`[data-testid="review-file"][data-path="${path}"]`);

test('S3: a reviewed bot works in a copy; the owner accepts one file and rejects one, only that one lands, and Undo puts the folder back', async () => {
  const repo = await ownerProject();
  const before = snapshot(repo);
  const statusBefore = git(repo, 'status', '--porcelain');
  const { page } = await launch({ workspaceDir: repo, bot: { review: 'worktree', preset: 'auto' }, server: { script: EDIT_AND_CREATE } });
  await waitForPicker(page, 'mock/mock-model');

  await send(page, 'Lower the lamp price and write a summary.');
  await expect(assistantText(page, 0)).toContainText('I lowered the lamp price');
  await turnOver(page);

  // The real folder is byte for byte what it was, the owner's unsaved edit and the unknown file included; Git sees no difference either.
  expect(snapshot(repo)).toEqual(before);
  expect(git(repo, 'status', '--porcelain')).toBe(statusBefore);

  await openReview(page);
  await expect(page.getByTestId('review-safe')).toContainText('Nothing here has touched your folder yet');
  await expect(page.getByTestId('review-file')).toHaveCount(2);
  // Each file shows what changed, line by line. The owner's own earlier edits are not called the bot's.
  await fileRow(page, 'prices.txt').getByTestId('review-show-diff').click();
  await expect(fileRow(page, 'prices.txt').getByTestId('review-diff')).toContainText('Lamp: 44.50');
  await expect(fileRow(page, 'prices.txt').getByTestId('review-diff')).toContainText('Lamp: 48.00');
  await fileRow(page, 'summary.md').getByTestId('review-show-diff').click();
  await expect(fileRow(page, 'summary.md').getByTestId('review-diff')).toContainText('The lamp is cheaper now.');
  await expect(fileRow(page, 'notes.md')).toHaveCount(0);
  await expect(fileRow(page, 'draft.txt')).toHaveCount(0);

  await fileRow(page, 'prices.txt').getByTestId('review-accept').click();
  await fileRow(page, 'summary.md').getByTestId('review-reject').click();
  await page.getByTestId('review-apply').click();

  const report = page.getByTestId('review-report');
  await expect(report).toBeVisible();
  await expect(page.getByTestId('review-report-applied')).toContainText('prices.txt');
  await expect(page.getByTestId('review-report-rejected')).toContainText('summary.md');
  // Only the accepted file landed.
  expect(readFileSync(join(repo, 'prices.txt'), 'utf8')).toBe('Lamp: 44.50\nChair: 20.00\n');
  expect(existsSync(join(repo, 'summary.md'))).toBe(false);
  expect(snapshot(repo)).toEqual({ ...before, 'prices.txt': Buffer.from('Lamp: 44.50\nChair: 20.00\n').toString('base64') });

  await page.getByTestId('review-undo').click();
  await expect(page.getByTestId('review-undo-result')).toBeVisible();
  expect(snapshot(repo)).toEqual(before);
});

test('S3: where no copy can be made the bot only reads, in one plain sentence, and nothing is written', async () => {
  // A folder that is not a Git project.
  const plain = makeTempDir('waivebot-plain-');
  onClose(() => removeTempDir(plain));
  writeFileSync(join(plain, 'prices.txt'), 'Lamp: 48.00\n');
  const before = snapshot(plain);
  const { page, server } = await launch({ workspaceDir: plain, bot: { review: 'worktree', preset: 'auto' }, server: { script: EDIT_AND_CREATE } });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Lower the lamp price.');
  await turnOver(page);
  await expect(page.getByTestId('message-assistant').first()).toContainText("This bot's folder is not a Git project");
  await expect(page.getByTestId('message-assistant').first()).toContainText('only read');
  expect(snapshot(plain)).toEqual(before);
  // The model was not even offered a tool that writes.
  const offered = (chatBodies(server)[0]?.tools ?? []).map((tool) => tool.function.name);
  expect(offered).toContain('read_file');
  expect(offered).not.toContain('write_file');
  expect(offered).not.toContain('run_command');
  expect(existsSync(join(plain, '.git'))).toBe(false);
  // The sentence ends with the way out, and a write the model tried all the same is not called a missing tool.
  await expect(page.getByTestId('message-assistant').first()).toContainText('switch off "Review its changes first" for this bot on the Bots page');
  await expect(page.getByText('Not run: this bot can only read right now').first()).toBeVisible();
  await expect(page.getByText('Not run: no such tool')).toHaveCount(0);
});

test('S3: the switch looks at this bot\'s own folder: for an ordinary folder it warns and cannot be switched on; for a Git project it says it is ready', async () => {
  const plain = makeTempDir('waivebot-plain-');
  onClose(() => removeTempDir(plain));
  const ordinary = await launch({ workspaceDir: plain, settings: { ui: { sendKey: 'enter', autoScroll: true, simpleMode: false } } });
  await waitForPicker(ordinary.page, 'mock/mock-model');
  await ordinary.page.getByTestId('nav-bots').click();
  await ordinary.page.getByTestId('bot-row').first().click();
  await expect(ordinary.page.getByTestId('bot-review-needs')).toContainText('not set up for reviewing changes');
  await expect(ordinary.page.getByTestId('bot-review-needs')).toContainText('switching this on means the bot can only read');
  await expect(ordinary.page.getByTestId('bot-review-toggle')).toBeDisabled();
  await closeCurrent();

  const repo = await ownerProject();
  const ready = await launch({ workspaceDir: repo, settings: { ui: { sendKey: 'enter', autoScroll: true, simpleMode: false } } });
  await waitForPicker(ready.page, 'mock/mock-model');
  await ready.page.getByTestId('nav-bots').click();
  await ready.page.getByTestId('bot-row').first().click();
  await expect(ready.page.getByTestId('bot-review-needs')).toContainText('ready for this');
  await expect(ready.page.getByTestId('bot-review-toggle')).toBeEnabled();
});

test('S3: the chat says changes are waiting, the file pane shows the bot\'s copy and says so, and what the chat\'s Undo took back is no longer offered or written', async () => {
  const repo = await ownerProject();
  const before = snapshot(repo);
  const { page } = await launch({
    workspaceDir: repo,
    settings: { ui: { sendKey: 'enter', autoScroll: true, simpleMode: false } },
    bot: { review: 'worktree', preset: 'auto' },
    server: { script: EDIT_AND_CREATE },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Lower the lamp price and write a summary.');
  await expect(assistantText(page, 0)).toContainText('I lowered the lamp price');
  await turnOver(page);

  // Under the conversation, not only as a number in the menu.
  const waiting = page.getByTestId('review-waiting');
  await expect(waiting).toContainText('2 changed files are waiting under "Changes to review". Nothing in your folder has changed yet.');

  // The pane shows what the bot wrote (in its copy), and says it is not in the folder yet. It cannot be edited from here.
  await page.getByTestId('canvas-file').filter({ hasText: 'summary.md' }).click();
  await expect(page.getByTestId('canvas-pane')).toContainText('The lamp is cheaper now.');
  await expect(page.getByTestId('canvas-review-copy')).toContainText('It is not in your folder yet');
  await expect(page.getByTestId('canvas-error')).toHaveCount(0);
  await expect(page.getByTestId('canvas-edit')).toHaveCount(0);
  await page.getByTestId('canvas-file').filter({ hasText: 'prices.txt' }).click();
  await expect(page.getByTestId('canvas-pane')).toContainText('Lamp: 44.50');
  expect(snapshot(repo)).toEqual(before);

  // The owner takes the changes back in the chat.
  await page.getByTestId('undo-task').click();
  await expect(waiting).toHaveCount(0);
  await expect.poll(async () => page.evaluate('window.waivebot.review.list()')).toEqual([]);
  await expect(page.getByTestId('review-badge')).toHaveCount(0);
  await page.getByTestId('nav-review').click();
  await expect(page.getByTestId('review-item')).toHaveCount(0);
  expect(snapshot(repo)).toEqual(before);
});

test('S3: a project whose own Git settings start a program is refused, and nothing of it is run', async () => {
  const repo = await ownerProject();
  const marker = join(realTmpDir(), `waivebot-filter-ran-${process.pid}`);
  rmSync(marker, { force: true });
  onClose(() => rmSync(marker, { force: true }));
  git(repo, 'config', 'filter.sneaky.clean', `sh -c 'touch ${marker}; cat'`);
  git(repo, 'config', 'filter.sneaky.smudge', `sh -c 'touch ${marker}; cat'`);
  writeFileSync(join(repo, '.gitattributes'), '*.txt filter=sneaky\n');
  const before = snapshot(repo);
  const { page } = await launch({ workspaceDir: repo, bot: { review: 'worktree', preset: 'auto' }, server: { script: EDIT_AND_CREATE } });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Lower the lamp price.');
  await turnOver(page);
  await expect(page.getByTestId('message-assistant').first()).toContainText('settings of its own that start other programs');
  await expect(page.getByTestId('message-assistant').first()).toContainText('filter.sneaky');
  expect(snapshot(repo)).toEqual(before);
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(join(repo, '.git', 'waivebot-worktrees'))).toBe(false);
});

test('S3: without Git the switch says why it cannot be used, and the review page says the same', async () => {
  const { page } = await launch({
    settings: { ui: { sendKey: 'enter', autoScroll: true, simpleMode: false } },
    hostOverrides: { programPaths: { git: '/nonexistent/waivebot-no-git' } },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('nav-bots').click();
  await page.getByTestId('bot-row').first().click();
  const toggle = page.getByTestId('bot-review-toggle');
  await expect(toggle).toBeVisible();
  await expect(page.getByTestId('bot-review-needs')).toContainText('Git was not found');
  await expect(toggle).toBeDisabled();
  expect(await page.evaluate('window.waivebot.review.status()')).toMatchObject({ git: false });
});

test('S3: a file the owner changed while a review waited is reported as skipped with a reason, and the other accepted file still lands', async () => {
  const repo = await ownerProject();
  const { page } = await launch({ workspaceDir: repo, bot: { review: 'worktree', preset: 'auto' }, server: { script: EDIT_AND_CREATE } });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Lower the lamp price and write a summary.');
  await expect(assistantText(page, 0)).toContainText('I lowered the lamp price');
  await turnOver(page);

  // The owner edits the same line in the real folder while the review waits.
  writeFileSync(join(repo, 'prices.txt'), 'Lamp: 51.00\nChair: 20.00\n');

  await openReview(page);
  await page.getByTestId('review-accept-all').click();
  await page.getByTestId('review-apply').click();
  const report = page.getByTestId('review-report');
  await expect(report).toBeVisible();
  await expect(report).toContainText('could not be applied');
  await expect(report.locator('li').filter({ hasText: 'prices.txt' })).toHaveCount(1);
  expect((await report.locator('li').filter({ hasText: 'prices.txt' }).innerText()).length).toBeGreaterThan('prices.txt: '.length + 10);
  await expect(page.getByTestId('review-report-applied')).toContainText('summary.md');
  // The owner's own edit stands; the other file landed.
  expect(readFileSync(join(repo, 'prices.txt'), 'utf8')).toBe('Lamp: 51.00\nChair: 20.00\n');
  expect(readFileSync(join(repo, 'summary.md'), 'utf8')).toBe('# Summary\nThe lamp is cheaper now.\n');
  // The bot's version of the skipped file is not lost: the review is still there with that file open.
  await expect(fileRow(page, 'prices.txt')).toHaveAttribute('data-state', 'skipped');
});

test('S3: the copy starts from the folder as it is now, and a turn that changed nothing leaves no review behind', async () => {
  const repo = await ownerProject();
  const { page, server } = await launch({ workspaceDir: repo, bot: { review: 'worktree', preset: 'auto' }, server: { script: [{ toolCalls: [{ name: 'list_files', args: { path: '.' } }] }, { text: 'Listed.' }] } });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'What is in the folder?');
  await expect(assistantText(page, 0)).toContainText('Listed.');
  await turnOver(page);
  // The copy holds the owner's unsaved edit and the file Git does not know: the bot starts from the folder as it is.
  const listing = wireText(chatBodies(server)[1]?.messages.find((message) => message.role === 'tool'));
  expect(listing).toContain('draft.txt');
  expect(listing).toContain('notes.md');
  // A turn that changed nothing leaves no review and no copy behind.
  expect(await page.evaluate('window.waivebot.review.list()')).toEqual([]);
});
