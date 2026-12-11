import { expect, test } from '@playwright/test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeCurrent, launch, onClose } from './harness';
import { assistantText, send, toolCard, turnOver, waitForPicker } from './helpers';

test.afterEach(closeCurrent);

const LONG = `# Offer for Ms Li\n\n${'A sentence of the offer that makes the reply long. '.repeat(40)}`;

/** Counts every request it gets: a page preview that fetched anything would show up here. */
async function countingServer(): Promise<{ origin: string; hits: string[] }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? '/');
    res.writeHead(200, { 'content-type': 'image/gif', 'access-control-allow-origin': '*' });
    res.end(Buffer.from('R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==', 'base64'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onClose(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
}

test('P-371..P-374: a file a bot wrote opens beside the chat from its card and follows the next write; an HTML file is previewed with no script run and no request made; versions show the difference and Restore puts one back; the owner\'s edit can be undone; a reply is saved as a file only on a click', async () => {
  const tracker = await countingServer();
  const PAGE = `<!DOCTYPE html><html><head><title>Offer</title><link rel="stylesheet" href="${tracker.origin}/style.css"><script src="${tracker.origin}/lib.js"></script><script>document.title = "SCRIPT RAN"; fetch("${tracker.origin}/beacon");</script><meta http-equiv="refresh" content="0;url=${tracker.origin}/refresh"></head><body><h1 id="h">Spring offer</h1><img src="${tracker.origin}/pixel.gif"><script>document.getElementById("h").textContent = "SCRIPT RAN"</script></body></html>`;
  const { page, workspaceDir } = await launch({
    bot: { preset: 'auto' },
    // Not simple mode: the pane and its "save this reply" offer are part of the full view.
    settings: { ui: { sendKey: 'enter', autoScroll: true, simpleMode: false } },
    server: {
      script: [
        { toolCalls: [{ name: 'write_file', args: { path: 'plan.md', content: '# Plan\n\n- open in May\n' } }] },
        { toolCalls: [{ name: 'write_file', args: { path: 'offer.html', content: PAGE } }] },
        { text: 'Both files are written.' },
        { toolCalls: [{ name: 'read_file', args: { path: 'plan.md' } }] },
        { toolCalls: [{ name: 'write_file', args: { path: 'plan.md', content: '# Plan\n\n- open in June\n' } }] },
        { text: LONG },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await expect(page.getByTestId('canvas-pane')).toHaveCount(0);

  await send(page, 'Write the plan and the offer page.');
  await expect(assistantText(page, 0)).toContainText('Both files are written.');
  await turnOver(page);

  // From the file's own card in the conversation.
  await toolCard(page, 'write_file').first().getByTestId('tool-open-file').click();
  await expect(page.getByTestId('canvas-pane')).toBeVisible();
  await expect(page.locator('.canvas-markdown')).toContainText('open in May');

  // The page a bot wrote: shown, with nothing of it run and nothing fetched.
  await toolCard(page, 'write_file').nth(1).getByTestId('tool-open-file').click();
  const frame = page.getByTestId('canvas-html-frame');
  await expect(frame).toBeVisible();
  expect(await frame.getAttribute('sandbox')).toBe('');
  expect(await frame.getAttribute('src')).toBeNull();
  const inner = page.frameLocator('[data-testid="canvas-html-frame"]');
  await expect(inner.locator('#h')).toHaveText('Spring offer');
  expect(await page.title()).not.toContain('SCRIPT RAN');
  // Raw mode shows the text of the file instead.
  await page.getByTestId('canvas-mode-raw').click();
  await expect(page.getByTestId('canvas-code')).toContainText('<h1 id="h">Spring offer</h1>');
  await expect(page.getByTestId('canvas-html-frame')).toHaveCount(0);
  await page.getByTestId('canvas-mode-preview').click();
  await expect(inner.locator('#h')).toHaveText('Spring offer');

  // The next write to an open file shows up in its tab without being asked for.
  await page.getByTestId('canvas-tab').filter({ hasText: 'plan.md' }).click();
  await send(page, 'Move the opening to June and write up the offer.');
  await expect(assistantText(page, 1)).toContainText('Offer for Ms Li');
  await turnOver(page);
  await expect(page.locator('.canvas-markdown')).toContainText('open in June');

  // Earlier versions: the difference to the one before, and Restore.
  await page.getByTestId('canvas-revisions').click();
  await expect(page.getByTestId('canvas-revision').first()).toBeVisible();
  await page.getByTestId('canvas-revision').first().click();
  await expect(page.getByTestId('canvas-diff')).toContainText('- open in May');
  await expect(page.getByTestId('canvas-diff')).toContainText('- open in June');
  await page.getByTestId('canvas-restore').click();
  await expect.poll(() => readFileSync(join(workspaceDir, 'plan.md'), 'utf8')).toBe('# Plan\n\n- open in May\n');
  await expect(page.locator('.canvas-markdown')).toContainText('open in May');

  // The owner edits in place and saves; that too is a version that can be gone back from.
  await page.getByTestId('canvas-edit').click();
  await page.getByTestId('canvas-editor').fill('# Plan\n\n- open in July\n');
  await page.getByTestId('canvas-save').click();
  await expect.poll(() => readFileSync(join(workspaceDir, 'plan.md'), 'utf8')).toBe('# Plan\n\n- open in July\n');
  await expect(page.locator('.canvas-markdown')).toContainText('open in July');
  await page.getByTestId('canvas-revisions').click();
  await page.getByTestId('canvas-revision').first().click();
  await expect(page.getByTestId('canvas-diff')).toContainText('- open in July');
  await page.getByTestId('canvas-restore').click();
  await expect.poll(() => readFileSync(join(workspaceDir, 'plan.md'), 'utf8')).toBe('# Plan\n\n- open in May\n');

  // A long reply is offered as a file, and becomes one only when the owner clicks.
  expect(existsSync(join(workspaceDir, 'replies'))).toBe(false);
  await page.getByTestId('save-reply').click();
  await expect.poll(() => existsSync(join(workspaceDir, 'replies', 'Offer for Ms Li.md'))).toBe(true);
  expect(readFileSync(join(workspaceDir, 'replies', 'Offer for Ms Li.md'), 'utf8')).toContain('A sentence of the offer');
  await expect(page.getByTestId('save-reply')).toHaveCount(0);

  // Through all of it, the page a bot wrote reached nothing: not its script, its style sheet, its picture, its
  // beacon or its refresh.
  expect(tracker.hits).toEqual([]);
});

test('P-371: in simple mode there is no pane until the owner opens a file, and closing the last tab takes it away again', async () => {
  const { page } = await launch({
    bot: { preset: 'auto' },
    server: { script: [{ toolCalls: [{ name: 'write_file', args: { path: 'notes.txt', content: 'Call the baker.\n' } }] }, { text: 'Noted.' }] },
  });
  await waitForPicker(page, 'mock/mock-model');
  await expect(page.getByTestId('canvas-strip')).toHaveCount(0);
  await expect(page.getByTestId('canvas-pane')).toHaveCount(0);
  await send(page, 'Note that I should call the baker.');
  await expect(assistantText(page, 0)).toContainText('Noted.');
  await turnOver(page);
  // The file was written during the turn; nothing opened by itself.
  await expect(page.getByTestId('canvas-pane')).toHaveCount(0);
  await expect(page.getByTestId('save-reply')).toHaveCount(0);
  await page.getByTestId('canvas-file').filter({ hasText: 'notes.txt' }).click();
  await expect(page.getByTestId('canvas-pane')).toBeVisible();
  await expect(page.getByTestId('canvas-pane')).toContainText('Call the baker.');
  await page.getByTestId('canvas-close').first().click();
  await expect(page.getByTestId('canvas-pane')).toHaveCount(0);
});
