import { expect, test } from '@playwright/test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeCurrent, launch } from './harness';
import { answerApproval, assistantText, openPlace, send, turnOver, waitForPicker } from './helpers';

test.afterEach(closeCurrent);

test('P-204: the undo button puts a changed file back as it was, and a deleted file is restored from the recently-deleted list', async () => {
  const { page, workspaceDir } = await launch({
    server: {
      script: [
        { toolCalls: [{ name: 'write_file', args: { path: 'prices.txt', content: 'Lamp: 44.50\n' } }] },
        { text: 'I changed the price.' },
        { toolCalls: [{ name: 'delete_file', args: { path: 'old-notes.txt' } }] },
        { text: 'I removed the old notes.' },
      ],
    },
  });
  writeFileSync(join(workspaceDir, 'prices.txt'), 'Lamp: 48.00\n');
  writeFileSync(join(workspaceDir, 'old-notes.txt'), 'Notes worth keeping after all.\n');
  await waitForPicker(page, 'mock/mock-model');

  // A task changes a file. The owner looks at the result and takes it back with one click.
  await send(page, 'Lower the lamp price.');
  await answerApproval(page, 'allow-once');
  await expect(assistantText(page, 0)).toContainText('I changed the price.');
  await turnOver(page);
  expect(readFileSync(join(workspaceDir, 'prices.txt'), 'utf8')).toBe('Lamp: 44.50\n');
  const undo = page.getByTestId('undo-task');
  await expect(undo).toContainText('Undo changes to 1 file');
  await undo.click();
  await expect(page.getByTestId('undo-result')).toBeVisible();
  expect(readFileSync(join(workspaceDir, 'prices.txt'), 'utf8')).toBe('Lamp: 48.00\n');
  // Nothing is left to undo for that task.
  await expect(page.getByTestId('undo-task')).toHaveCount(0);

  // A task deletes a file. It is gone from the folder, listed under Activity, and one click brings it back.
  await send(page, 'Remove the old notes.');
  await answerApproval(page, 'allow-once');
  await expect(assistantText(page, 1)).toContainText('I removed the old notes.');
  await turnOver(page);
  expect(existsSync(join(workspaceDir, 'old-notes.txt'))).toBe(false);
  await openPlace(page, 'activity');
  const list = page.getByTestId('recently-deleted');
  await expect(list).toBeVisible();
  const item = list.getByTestId('deleted-item').filter({ hasText: 'old-notes.txt' });
  await expect(item).toHaveCount(1);
  await item.getByTestId('restore-deleted').click();
  await expect(page.getByTestId('restore-result')).toBeVisible();
  await expect.poll(() => existsSync(join(workspaceDir, 'old-notes.txt'))).toBe(true);
  expect(readFileSync(join(workspaceDir, 'old-notes.txt'), 'utf8')).toBe('Notes worth keeping after all.\n');
  await expect(list.getByTestId('deleted-item').filter({ hasText: 'old-notes.txt' })).toHaveCount(0);
});
