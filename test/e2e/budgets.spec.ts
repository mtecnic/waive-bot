import { expect, test } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeCurrent, launch } from './harness';
import { chatBodies, send, transcriptRecords, turnOver, waitForPicker } from './helpers';

test.afterEach(closeCurrent);

const BIG = { input: 600, output: 10 };

test('a task that reaches its token ceiling stops before the next model call and says which limit it was', async () => {
  const { page, server, dir, workspaceDir } = await launch({
    settings: { limits: { perTaskTokens: 1000 } },
    server: {
      script: [
        { toolCalls: [{ name: 'read_file', args: { path: 'a.txt' } }], usage: BIG },
        { toolCalls: [{ name: 'read_file', args: { path: 'b.txt' } }], usage: BIG },
        { text: 'This reply must never be asked for.', usage: BIG },
      ],
    },
  });
  writeFileSync(join(workspaceDir, 'a.txt'), 'A');
  writeFileSync(join(workspaceDir, 'b.txt'), 'B');
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Read both files');
  await turnOver(page);

  // Two calls were made; the third was never sent.
  expect(chatBodies(server)).toHaveLength(2);
  const report = page.locator('[data-testid="run-status"][data-kind="budget"]');
  await expect(report).toContainText('limit of 1,000 tokens');
  await expect(page.getByTestId('paused-banner')).toBeVisible();
  await expect(page.getByTestId('paused-text')).toContainText('1,000 tokens');
  await expect(page.getByTestId('open-limits')).toBeVisible();
  expect(transcriptRecords(dir).at(-1)).toMatchObject({ kind: 'turn-end', exit: 'budget_stop', outcome: 'paused' });
  // The limit is the app's business: no request told the model about it.
  expect(JSON.stringify(chatBodies(server).map((b) => b.messages))).not.toMatch(/1,?000 tokens|token limit|budget/i);

  // The meters: tokens used, and "no charge" because the model runs on this PC.
  const bar = page.getByTestId('meters-bar');
  await expect(bar.getByTestId('meter-task')).toContainText('1.2k tokens');
  await expect(bar.getByTestId('meter-task-cost')).toHaveText('no charge');
});

test("once today's ceiling is reached a new message is refused in plain words, and an unpriced online model shows its cost as not known", async () => {
  const { page, server } = await launch({
    // Not on this PC and no price entered: the cost cannot be worked out.
    provider: { local: false },
    settings: { limits: { perDayTokens: 1000 } },
    server: { script: [{ text: 'First answer.', usage: { input: 1200, output: 20 } }] },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'hello');
  await expect(page.getByTestId('message-assistant')).toContainText('First answer.');
  await turnOver(page);
  const bar = page.getByTestId('meters-bar');
  await expect(bar.getByTestId('meter-day')).toContainText('1.2k tokens');
  await expect(bar.getByTestId('meter-day-cost')).toHaveText('cost not known');

  await send(page, 'one more');
  await turnOver(page);
  await expect(page.locator('[data-testid="run-status"][data-kind="budget"]')).toContainText("Today's limit of 1,000 tokens has been reached");
  // Refused before anything was sent.
  expect(chatBodies(server)).toHaveLength(1);
});
