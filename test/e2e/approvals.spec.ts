import { expect, test } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeCurrent, launch } from './harness';
import {
  answerApproval,
  assistantText,
  auditLines,
  chatBodies,
  openPlace,
  readWorkspaceFile,
  send,
  toolCard,
  turnOver,
  waitForPicker,
  wireText,
} from './helpers';

test.afterEach(closeCurrent);

/** About 100 KB of distinct lines, so a cut anywhere would be noticed. */
function bigBody(): string {
  const lines: string[] = [];
  for (let i = 0; lines.join('\n').length < 100_000; i += 1) lines.push(`line ${i}: the quick brown fox jumps over the lazy dog`);
  return `${lines.join('\n')}\nLAST-LINE-MARKER\n`;
}

test('a write waits for approval, shows its whole content, is written byte for byte, and the same write asks again', async () => {
  const body = bigBody();
  const { page, server, workspaceDir } = await launch({
    server: {
      script: [
        { toolCalls: [{ name: 'write_file', args: { path: 'big.txt', content: body } }] },
        { toolCalls: [{ name: 'write_file', args: { path: 'big.txt', content: body } }] },
        { text: 'Saved the file.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Write the big file');

  // Nothing is written while the request waits.
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  await expect(toolCard(page, 'write_file').first()).toHaveAttribute('data-tool-status', 'waiting');
  expect(readWorkspaceFile(workspaceDir, 'big.txt')).toBeNull();

  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  await expect(item.getByTestId('approval-summary')).toContainText('big.txt');
  // Who asks, from where and why.
  await expect(item.getByTestId('approval-source')).toContainText('Assistant');
  await expect(item.getByTestId('approval-source')).toContainText(/chat/i);
  await expect(item.getByTestId('approval-why')).not.toBeEmpty();
  // Plain labels in reading order; the tool's own field names are under "Technical details", which holds everything.
  await expect(item.getByTestId('approval-field').locator('.approval-field-name')).toHaveText(['File', 'Size', 'What will be written']);
  await expect(item.getByTestId('approval-technical')).toContainText('write_file');
  // The complete content: first line, last line, full length; scrollable rather than cut.
  const payload = item.getByTestId('approval-payload');
  const shown = (await payload.textContent()) ?? '';
  expect(shown).toContain('line 0: the quick brown fox');
  expect(shown).toContain('LAST-LINE-MARKER');
  expect(shown.length).toBeGreaterThanOrEqual(body.length);
  interface Box {
    scrollHeight: number;
    clientHeight: number;
    parentElement: Box | null;
  }
  // The element (or the box around it) that scrolls: its content is taller than what is shown at once.
  const box = await payload.evaluate((el) => {
    let node = el as unknown as Box | null;
    while (node !== null && node.scrollHeight <= node.clientHeight + 1) node = node.parentElement;
    return node === null ? null : { scroll: node.scrollHeight, client: node.clientHeight };
  });
  expect(box).not.toBeNull();
  expect(box!.scroll).toBeGreaterThan(box!.client);

  await item.getByTestId('approval-allow-once').click();
  await expect.poll(() => readWorkspaceFile(workspaceDir, 'big.txt')).toBe(body);

  // The identical write is a new request: allowing once allowed one write.
  // The mock sends the 100 KB of arguments in some 15,000 small pieces, as a model would; that takes a few seconds.
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  await expect(page.getByTestId('approval-item')).toHaveCount(1);
  await page.getByTestId('approval-item').first().getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  await expect(page.getByTestId('message-assistant').last()).toContainText('Saved the file.', { timeout: 30_000 });
  await turnOver(page);
  expect(chatBodies(server)).toHaveLength(3);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
});

test('allow for this task covers the same run only; always allow covers that one tool only', async () => {
  const { page, server, workspaceDir, dir } = await launch({
    hostOverrides: { ssrfTestHosts: {}, forceRunner: 'restricted-process' },
    settings: {},
    server: {
      script: [
        // Task 1: two writes in one reply, then a third.
        {
          toolCalls: [
            { name: 'write_file', args: { path: 'a.txt', content: 'A' } },
            { name: 'write_file', args: { path: 'b.txt', content: 'B' } },
          ],
        },
        { toolCalls: [{ name: 'write_file', args: { path: 'c.txt', content: 'C' } }] },
        { text: 'Task one done.' },
        // Task 2: a write asks again; always allow; then a later write does not, a command does.
        { toolCalls: [{ name: 'write_file', args: { path: 'd.txt', content: 'D' } }] },
        { toolCalls: [{ name: 'write_file', args: { path: 'e.txt', content: 'E' } }] },
        { toolCalls: [{ name: 'run_command', args: { command: 'echo hello' } }] },
        { text: 'Task two done.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');

  await send(page, 'first task');
  await answerApproval(page, 'allow-task');
  // The other writes of this run went through on that one answer.
  await expect(assistantText(page, 0)).toContainText('Task one done.');
  await turnOver(page);
  expect(readWorkspaceFile(workspaceDir, 'a.txt')).toBe('A');
  expect(readWorkspaceFile(workspaceDir, 'b.txt')).toBe('B');
  expect(readWorkspaceFile(workspaceDir, 'c.txt')).toBe('C');
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);

  // A new task: the earlier answer does not carry over.
  await send(page, 'second task');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  expect(readWorkspaceFile(workspaceDir, 'd.txt')).toBeNull();
  await answerApproval(page, 'allow-always');
  // The next write does not ask; the command in the same chat does.
  await expect.poll(() => readWorkspaceFile(workspaceDir, 'e.txt')).toBe('E');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  await expect(item.getByTestId('approval-payload')).toContainText('echo hello');
  // A command reads as a command: what runs, where, with or without internet, for how long. No "stdin null" or "timeoutMs".
  const labels = await item.getByTestId('approval-field').locator('.approval-field-name').allTextContents();
  expect(labels).toEqual(['Command', 'Runs in folder', 'Internet', 'Time limit']);
  await expect(item.getByTestId('approval-field').nth(2)).toContainText('Off: this command cannot use the internet');
  await expect(item.getByTestId('approval-field').nth(3)).toContainText('Stopped after 2 minutes');
  await expect(page.locator('[data-testid="grant-row"][data-grant-scope="always-allow"]')).toHaveCount(1);
  await item.getByTestId('approval-deny').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 1)).toContainText('Task two done.');
  await turnOver(page);
  expect(chatBodies(server)).toHaveLength(7);

  // Each decision left a row: one person's answer per prompt, grants for the rest.
  const approvals = auditLines(dir).filter((line) => line.kind === 'approval');
  expect(approvals.filter((line) => line.status === 'allowed-by-grant').length).toBeGreaterThanOrEqual(3);
});

test('deny: nothing is written, the model is told the owner said no, and the turn carries on', async () => {
  const { page, server, workspaceDir } = await launch({
    server: {
      script: [
        { toolCalls: [{ name: 'write_file', args: { path: 'no.txt', content: 'nope' } }] },
        { toolCalls: [{ name: 'write_file', args: { path: 'yes.txt', content: 'fine' } }] },
        { text: 'One was refused, one was saved.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'write two files');

  await answerApproval(page, 'deny');
  // The tool is still usable: the next write asks as usual and goes through.
  await answerApproval(page, 'allow-once');
  await expect(assistantText(page, 0)).toContainText('One was refused, one was saved.');
  await turnOver(page);

  expect(readWorkspaceFile(workspaceDir, 'no.txt')).toBeNull();
  expect(readWorkspaceFile(workspaceDir, 'yes.txt')).toBe('fine');
  await expect(toolCard(page, 'write_file').first()).toHaveAttribute('data-tool-status', 'neutral');
  await expect(toolCard(page, 'write_file').nth(1)).toHaveAttribute('data-tool-status', 'done');

  const bodies = chatBodies(server);
  const refusal = wireText(bodies[1]!.messages.filter((m) => m.role === 'tool').at(-1));
  expect(refusal).toMatch(/owner|user/i);
  expect(refusal).toMatch(/said no|refused|declined|did not allow|denied/i);
  // A refusal is not a failure of the tool: write_file is still offered and nothing says it is paused.
  expect(bodies[2]!.tools?.map((t) => t.function.name)).toContain('write_file');
  expect(JSON.stringify(bodies[2]!.messages)).not.toMatch(/paused/i);
});

test('activity: every tool call, every decision and every blocked repeat has a row, and the log checks out until a byte is changed', async () => {
  const list = { toolCalls: [{ name: 'list_files', args: { path: '.' } }] };
  const { page, dir, workspaceDir } = await launch({
    server: {
      script: [
        { toolCalls: [{ name: 'read_file', args: { path: 'notes.txt' } }] },
        { toolCalls: [{ name: 'write_file', args: { path: 'out.txt', content: 'written' } }] },
        list,
        list,
        list,
        { text: 'All done.' },
      ],
    },
  });
  writeFileSync(join(workspaceDir, 'notes.txt'), 'notes');
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Do the rounds');
  await answerApproval(page, 'allow-once');
  await expect(page.getByTestId('message-assistant').last()).toContainText('All done.');
  await turnOver(page);

  const lines = auditLines(dir);
  const of = (kind: string): Record<string, unknown>[] => lines.filter((line) => line.kind === kind);
  // Five calls were made: each one is either a tool row (it reached the tool) or a guard row (the repeat was stopped).
  expect(of('tool').length + of('guard').length).toBe(5);
  expect(of('guard')).toHaveLength(1);
  expect(of('guard')[0]).toMatchObject({ tool: 'list_files', status: 'blocked' });
  expect(of('tool').map((line) => line.tool)).toEqual(['read_file', 'write_file', 'list_files', 'list_files']);
  // The one question that was asked and its one answer.
  const decisions = of('approval').filter((line) => line.tool === 'write_file' || String(line.resource ?? '').includes('write_file'));
  expect(decisions.filter((line) => /approved|allowed/.test(String(line.status)))).toHaveLength(1);
  // Rows hold what was done, never what was written.
  expect(JSON.stringify(lines)).not.toContain('"written"');

  await openPlace(page, 'activity');
  await expect(page.getByTestId('activity-row')).toHaveCount(lines.length);
  // Each row is a sentence. Simple mode shows no codes at all.
  const sentences = await page.getByTestId('activity-sentence').allTextContents();
  expect(sentences).toContain('Assistant changed a file. You allowed it once.');
  expect(sentences).toContain('You allowed Assistant to write a file, once.');
  expect(sentences).toContain('Assistant read a file.');
  expect(sentences.some((line) => line.startsWith('Assistant repeated the same step (look in a folder)'))).toBe(true);
  expect(sentences.join('\n')).not.toMatch(/gate=|via=|scope=|tool:|ap-[0-9a-f]{6}|_file|Ok\b/);
  await expect(page.getByTestId('activity-technical')).toHaveCount(0);
  await page.getByTestId('activity-verify').click();
  await expect(page.getByTestId('activity-verify-result')).toHaveAttribute('data-verify-ok', 'true');

  // One changed character in a stored line is found.
  const file = join(dir, 'audit', 'audit.jsonl');
  writeFileSync(file, readFileSync(file, 'utf8').replace('"tool":"read_file"', '"tool":"read_fild"'));
  await page.getByTestId('activity-verify').click();
  await expect(page.getByTestId('activity-verify-result')).toHaveAttribute('data-verify-ok', 'false');
});
