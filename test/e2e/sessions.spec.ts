import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeApp, closeCurrent, launch } from './harness';
import { assistantText, chatBodies, chatRequests, killHost, readWorkspaceFile, send, toolCard, transcriptRecords, turnOver, waitForNewHost, waitForPicker, wireText } from './helpers';

test.afterEach(closeCurrent);

async function expectConversation(page: Page): Promise<void> {
  await expect(page.getByTestId('session-row')).toHaveCount(1);
  await expect(page.getByTestId('session-row').first()).toContainText('What does notes.txt say?');
  await expect(page.getByTestId('message-user').first()).toHaveText('What does notes.txt say?');
  await expect(page.getByTestId('message-assistant').last()).toContainText('It says the shop opens at nine.');
  const card = toolCard(page, 'read_file');
  await expect(card).toHaveCount(1);
  await expect(card).toHaveAttribute('data-tool-status', 'done');
  await expect(card.getByTestId('tool-summary')).toContainText('notes.txt');
}

test('a conversation with a tool call survives a page reload and an app restart, and can be carried on', async () => {
  const first = await launch({
    server: {
      script: [{ toolCalls: [{ name: 'read_file', args: { path: 'notes.txt' } }] }, { text: 'It says the shop opens at nine.' }],
    },
  });
  writeFileSync(join(first.workspaceDir, 'notes.txt'), 'The shop opens at nine.\n');
  await waitForPicker(first.page, 'mock/mock-model');
  await send(first.page, 'What does notes.txt say?');
  await turnOver(first.page);
  await expectConversation(first.page);
  const shown = await first.page.getByTestId('message-assistant').last().textContent();

  // Reload: the page starts from nothing and reads the conversation back from the host.
  await first.page.reload();
  await waitForPicker(first.page, 'mock/mock-model');
  await expectConversation(first.page);
  expect(await first.page.getByTestId('message-assistant').last().textContent()).toBe(shown);

  // Restart: a new app on the same profile.
  const kept = await closeApp();
  const second = await launch({ reuse: kept });
  await waitForPicker(second.page, 'mock/mock-model');
  // A fresh start opens on a new chat; the earlier conversation is one click away in the list.
  await expect(second.page.getByTestId('session-row')).toHaveCount(1);
  await second.page.getByTestId('session-open').first().click();
  await expectConversation(second.page);

  // A follow-up is answered with the earlier turn in the request, tool call and result included.
  await send(second.page, 'And on Sundays?');
  await expect(second.page.getByTestId('message-assistant').last()).toContainText('You said: And on Sundays?');
  await turnOver(second.page);
  const body = chatBodies(second.server).at(-1)!;
  const roles = body.messages.filter((m) => m.role !== 'system').map((m) => m.role);
  expect(roles).toEqual(['user', 'assistant', 'tool', 'assistant', 'user']);
  expect(wireText(body.messages.filter((m) => m.role === 'tool')[0])).toContain('The shop opens at nine.');
  // Still one conversation, now with both turns.
  await expect(second.page.getByTestId('session-row')).toHaveCount(1);
  expect(transcriptRecords(second.dir).filter((r) => r.kind === 'turn-end')).toHaveLength(2);
});

test('the agent host dies while a write waits: the chat says it was interrupted, the write is not repeated, and the model is told', async () => {
  const { app, page, server, dir, workspaceDir } = await launch({
    server: { script: [{ toolCalls: [{ name: 'write_file', args: { path: 'report.txt', content: 'half a report' } }] }] },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Write the report');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  await expect(toolCard(page, 'write_file')).toHaveAttribute('data-tool-status', 'waiting');

  const before = await killHost(app);
  // The request went with the host that asked: nothing is left to approve by mistake.
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  await expect(page.getByTestId('chat-error')).toBeVisible();
  await turnOver(page);
  await waitForNewHost(app, before);

  await send(page, 'What happened?');
  await expect(page.getByTestId('message-assistant').last()).toContainText('You said:');
  await turnOver(page);
  await expect(page.locator('[data-testid="run-status"][data-kind="interrupted"]')).toBeVisible();
  // Not repeated: no file, no new request for approval.
  expect(readWorkspaceFile(workspaceDir, 'report.txt')).toBeNull();
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  // The model sees the unfinished call answered as interrupted, and a note naming it.
  const body = chatBodies(server).at(-1)!;
  const tool = body.messages.find((m) => m.role === 'tool');
  expect(wireText(tool)).toContain('Interrupted');
  const said = JSON.stringify(body.messages);
  expect(said).toContain('write_file');
  expect(said).toMatch(/cut short|interrupted/i);
  const records = transcriptRecords(dir);
  expect(records.filter((r) => r.kind === 'tool')).toHaveLength(1);
  expect(records.filter((r) => r.kind === 'tool')[0]).toMatchObject({ status: 'cancelled', ok: false });
});

test('the app is closed while a write waits for an answer: after the restart the chat says that is what happened, not "Stopped"', async () => {
  const first = await launch({
    server: { script: [{ toolCalls: [{ name: 'write_file', args: { path: 'out.txt', content: 'the report' } }] }] },
  });
  await waitForPicker(first.page, 'mock/mock-model');
  await send(first.page, 'Write out.txt');
  await expect(first.page.getByTestId('approvals-badge')).toHaveText('1');
  await expect(toolCard(first.page, 'write_file')).toHaveAttribute('data-tool-status', 'waiting');

  const kept = await closeApp();
  const second = await launch({ reuse: kept });
  await waitForPicker(second.page, 'mock/mock-model');
  // The request went with the app; nothing was written and nothing is left to approve.
  await expect(second.page.getByTestId('approvals-badge')).toHaveCount(0);
  expect(readWorkspaceFile(second.workspaceDir, 'out.txt')).toBeNull();
  const end = transcriptRecords(second.dir).find((r) => r.kind === 'turn-end');
  expect(end).toMatchObject({ outcome: 'stopped', appClosed: true });

  await second.page.getByTestId('session-open').first().click();
  const card = toolCard(second.page, 'write_file');
  await expect(card).toContainText('Wanted to write a file');
  await expect(card.getByTestId('tool-summary')).toHaveText('Not done: waivebot was closed while this was waiting for your OK');
  await expect(second.page.getByTestId('turn-ending')).toContainText('This task was interrupted when waivebot was closed. Send a message to carry on.');
  // "Stopped" is what the Stop button does; it is not said here.
  await expect(second.page.getByTestId('message-assistant').last()).not.toContainText('Stopped');
});

test('a conversation deleted while the bot is answering in it stops there, leaves the screen and stays deleted', async () => {
  const { page, server, dir } = await launch();
  await waitForPicker(page, 'mock/mock-model');
  server.setScenario({ name: 'slow', delayMs: 250, text: 'one two three four five six seven eight nine ten eleven twelve' });
  await send(page, 'hello');
  await expect(assistantText(page, 0)).toContainText('one');
  const row = page.getByTestId('session-row');
  await expect(row).toHaveCount(1);
  await row.hover();
  await row.getByTestId('session-delete').click();
  await row.getByTestId('session-delete-confirm').click();
  await expect(row).toHaveCount(0);
  await expect(page.getByTestId('message-user')).toHaveCount(0);
  await expect.poll(() => chatRequests(server)[0]?.clientDisconnected).toBe(true);

  // The next conversation is another one, and the only one: the answer that was stopped did not write its own anew.
  server.setScenario('text');
  await turnOver(page);
  await send(page, 'again');
  await expect(assistantText(page, 0)).toHaveText('You said: again');
  await turnOver(page);
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('again');
  expect(readdirSync(join(dir, 'sessions')).filter((name) => name.endsWith('.jsonl'))).toHaveLength(1);
});
