import { expect, test } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeCurrent, launch, onClose } from './harness';
import { openPlace, send, toolCard, turnOver, waitForPicker } from './helpers';
import { makeTempDir, removeTempDir } from '../fixtures/platform';

test.afterEach(closeCurrent);

const ORIGINAL = '# What I know\n\n- The shop is called Corner Books.\n';

for (const mode of ['with the search index', 'with SQLite switched off'] as const) {
  test(`memory ${mode}: a remembered fact waits for review, apply writes it, edits are searchable at once, reset and export work`, async () => {
    const exportDir = makeTempDir('waivebot-export-');
    onClose(() => removeTempDir(exportDir));
    const { page, dir } = await launch({
      env: { WAIVEBOT_TEST_PICK_FOLDER: exportDir },
      ...(mode === 'with SQLite switched off' ? { hostOverrides: { disableSqlite: true } } : {}),
      server: {
        script: [{ toolCalls: [{ name: 'remember', args: { facts: ['The owner prefers invoices as PDF.'] } }] }, { text: 'I asked to remember that.' }],
      },
    });
    const memoryFile = join(dir, 'memory', 'assistant', 'MEMORY.md');
    mkdirSync(join(dir, 'memory', 'assistant'), { recursive: true });
    writeFileSync(memoryFile, ORIGINAL);
    await waitForPicker(page, 'mock/mock-model');

    // The model's "remember" is a proposal; the file is exactly as it was.
    await send(page, 'I like my invoices as PDF');
    await expect(page.getByTestId('message-assistant').last()).toContainText('I asked to remember that.');
    await turnOver(page);
    await expect(toolCard(page, 'remember')).toHaveAttribute('data-tool-status', 'done');
    expect(readFileSync(memoryFile, 'utf8')).toBe(ORIGINAL);

    await openPlace(page, 'memory');
    const proposal = page.getByTestId('memory-proposal');
    await expect(proposal).toHaveCount(1);
    // Shown as the fact itself, under "Would be added", with no "+" or list marks from the file.
    await expect(proposal.getByTestId('memory-proposal-diff')).toHaveText('Would be addedThe owner prefers invoices as PDF.');
    expect(readFileSync(memoryFile, 'utf8')).toBe(ORIGINAL);
    await proposal.getByTestId('memory-apply').click();
    await expect(page.getByTestId('memory-proposal')).toHaveCount(0);
    await expect.poll(() => readFileSync(memoryFile, 'utf8')).toContain('- The owner prefers invoices as PDF.');
    // What the owner had written is still there, untouched.
    expect(readFileSync(memoryFile, 'utf8').startsWith(ORIGINAL.trimEnd())).toBe(true);
    // The page shows where it went: the bot's own memory is picked and the file is open with the new fact in it.
    await expect(page.getByTestId('memory-message')).toContainText('Saved to Assistant’s memory, in “What the bot knows”');
    await expect(page.getByTestId('memory-scope')).toHaveValue('assistant');
    await expect(page.getByTestId('memory-editor')).toHaveValue(/The owner prefers invoices as PDF\./);

    // The owner edits a file of this bot's own memory in the app and saves it.
    await page.getByTestId('memory-scope').selectOption('assistant');
    await page.locator('[data-testid="memory-file"][data-path="USER.md"]').click();
    await page.getByTestId('memory-editor').fill('# About me\n\nI open the shop at nine every weekday.\n');
    await page.getByTestId('memory-save').click();
    await expect.poll(() => (existsSync(join(dir, 'memory', 'assistant', 'USER.md')) ? readFileSync(join(dir, 'memory', 'assistant', 'USER.md'), 'utf8') : '')).toContain('nine every weekday');

    // A file changed by hand, outside the app, a moment ago is found by search.
    writeFileSync(memoryFile, `${readFileSync(memoryFile, 'utf8')}\n- Deliveries from Zephyrine Wholesale arrive on Tuesdays.\n`);
    await page.getByTestId('memory-search').fill('Zephyrine');
    await page.getByTestId('memory-search-go').click();
    await expect(page.getByTestId('memory-hit').first()).toContainText('Zephyrine');
    await page.getByTestId('memory-search').fill('weekday');
    await page.getByTestId('memory-search-go').click();
    await expect(page.getByTestId('memory-hit').first()).toContainText('weekday');

    // Export: copies of the files in the folder that was picked.
    await page.getByTestId('memory-export').click();
    // In a folder of its own inside the one that was picked, so an earlier copy is never overwritten.
    const exported = join(exportDir, 'waivebot-memory-assistant', 'MEMORY.md');
    // The app says so once every file is copied; looking earlier would catch the copy half done.
    await expect(page.getByTestId('memory-message')).toContainText('A copy was saved');
    expect(existsSync(exported)).toBe(true);
    expect(readFileSync(exported, 'utf8')).toContain('Zephyrine Wholesale');
    expect(readFileSync(join(exportDir, 'waivebot-memory-assistant', 'USER.md'), 'utf8')).toContain('nine every weekday');

    // Reset asks first, and only then empties this memory.
    await page.getByTestId('memory-reset').click();
    await expect(page.getByTestId('memory-reset-confirm')).toBeDisabled();
    expect(readFileSync(memoryFile, 'utf8')).toContain('Zephyrine');
    await page.getByTestId('memory-reset-input').fill('clear');
    await page.getByTestId('memory-reset-confirm').click();
    // Reset replaces the file, so it may vanish between a check and a read: a missing file has no content.
    const memoryText = (): string => {
      try {
        return readFileSync(memoryFile, 'utf8');
      } catch {
        return '';
      }
    };
    await expect.poll(memoryText).not.toContain('Zephyrine');
    await page.getByTestId('memory-search').fill('Zephyrine');
    await page.getByTestId('memory-search-go').click();
    await expect(page.getByTestId('memory-no-hits')).toBeVisible();
  });
}
