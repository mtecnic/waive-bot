import { expect, test } from '@playwright/test';
import { startMockWeb } from '../fixtures/mockWeb';
import { closeCurrent, launch, onClose } from './harness';
import { answerApproval, answerApprovalInline, assistantText, auditLines, inlineApproval, openPlace, readWorkspaceFile, recordStates, send, toolCard, turnOver, waitForPicker } from './helpers';

test.afterEach(closeCurrent);

const write = (path: string, content: string) => ({ name: 'write_file', args: { path, content } });

test('a waiting write is answered in the conversation: once, for this task, always and no, without leaving the chat', async () => {
  const { page, workspaceDir, dir } = await launch({
    server: {
      script: [
        // Task 1: allowed once, then the next one refused.
        { toolCalls: [write('a.txt', 'A')] },
        { toolCalls: [write('b.txt', 'B')] },
        { text: 'Task one done.' },
        // Task 2: two writes in one reply and a third; one answer for the task covers them all.
        { toolCalls: [write('c.txt', 'C'), write('d.txt', 'D')] },
        { toolCalls: [write('e.txt', 'E')] },
        { text: 'Task two done.' },
        // Task 3: always; the write after it does not ask.
        { toolCalls: [write('f.txt', 'F')] },
        { toolCalls: [write('g.txt', 'G')] },
        { text: 'Task three done.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  const seen = await recordStates(page);

  await send(page, 'first task');
  // The call's own card is the request: what will be done, where, and every answer the Approvals page offers.
  const card = toolCard(page, 'write_file').first();
  await expect(card).toHaveAttribute('data-tool-status', 'waiting');
  const request = card.getByTestId('inline-approval');
  await expect(request.getByTestId('approval-summary')).toContainText('a.txt');
  await expect(request.getByTestId('approval-field').locator('.approval-field-name')).toHaveText(['File', 'Size', 'What will be written']);
  await expect(request.getByTestId('approval-payload')).toContainText('a.txt');
  await expect(request.getByTestId('approval-technical')).toContainText('write_file');
  await expect(request.getByTestId('approval-allow-once')).toHaveText('Allow once');
  await expect(request.getByTestId('approval-allow-task')).toHaveText('Allow for this task');
  await expect(request.getByTestId('approval-allow-always')).toHaveText('Always allow this');
  await expect(request.getByTestId('approval-deny')).toHaveText('Don’t allow');
  // The page that lists everything is still one click away, as a small link and no longer as the only way.
  await expect(card.getByTestId('tool-open-approval')).toHaveText('Open Approvals');
  // The same request the Approvals page lists, by its id; nothing is written while it waits.
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  expect(readWorkspaceFile(workspaceDir, 'a.txt')).toBeNull();

  await answerApprovalInline(page, 'allow-once');
  await expect.poll(() => readWorkspaceFile(workspaceDir, 'a.txt')).toBe('A');
  // The outcome is said where the request was, and the card goes on as it always did.
  await expect(card.getByTestId('approval-outcome')).toHaveText('You allowed this once.');
  await expect(card).toHaveAttribute('data-tool-status', 'done');

  // Allowing once allowed one write: the next asks again, and is refused.
  const second = toolCard(page, 'write_file').nth(1);
  await expect(second.getByTestId('inline-approval').getByTestId('approval-summary')).toContainText('b.txt');
  await answerApprovalInline(page, 'deny');
  await expect(assistantText(page, 0)).toContainText('Task one done.');
  await turnOver(page);
  expect(readWorkspaceFile(workspaceDir, 'b.txt')).toBeNull();
  await expect(second.getByTestId('tool-summary')).toHaveText('Not done: you said no');
  await expect(second).toHaveAttribute('data-tool-status', 'neutral');

  // For this task: the other writes of the same run go through on that one answer.
  await send(page, 'second task');
  await answerApprovalInline(page, 'allow-task');
  await expect(assistantText(page, 1)).toContainText('Task two done.');
  await turnOver(page);
  expect(readWorkspaceFile(workspaceDir, 'c.txt')).toBe('C');
  expect(readWorkspaceFile(workspaceDir, 'd.txt')).toBe('D');
  expect(readWorkspaceFile(workspaceDir, 'e.txt')).toBe('E');
  await expect(toolCard(page, 'write_file').nth(2).getByTestId('approval-outcome')).toHaveText('You allowed this for the rest of this task.');

  // A new task asks again; "always" then covers the next write as well.
  await send(page, 'third task');
  await expect(inlineApproval(page).getByTestId('approval-summary')).toContainText('f.txt');
  expect(readWorkspaceFile(workspaceDir, 'f.txt')).toBeNull();
  await answerApprovalInline(page, 'allow-always');
  await expect(assistantText(page, 2)).toContainText('Task three done.');
  await turnOver(page);
  expect(readWorkspaceFile(workspaceDir, 'f.txt')).toBe('F');
  expect(readWorkspaceFile(workspaceDir, 'g.txt')).toBe('G');
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);

  // The chat was the page in front from start to end, and the bar never came up for what the conversation showed itself.
  expect(await seen.pages()).toEqual(['nav-chat']);
  await expect(page.getByTestId('approval-bar')).toHaveCount(0);
  // Each answer was recorded by the main process exactly as an answer given on the Approvals page is.
  const answers = auditLines(dir).filter((line) => line.kind === 'approval' && typeof line.status === 'string' && /^(allowed-(once|for-task|always)|denied-by-user)$/.test(line.status));
  expect(answers.map((line) => line.status)).toEqual(['allowed-once', 'denied-by-user', 'allowed-for-task', 'allowed-always']);
  // The standing permission that "always" created is on the Approvals page, where it can be taken back.
  await openPlace(page, 'approvals');
  await expect(page.locator('[data-testid="grant-row"][data-grant-scope="always-allow"]')).toHaveCount(1);
});

test('two calls waiting in one reply are answered separately, each in its own card', async () => {
  const web = await startMockWeb();
  onClose(() => web.close());
  web.route('/prices', { body: '<html><body><main><p>Widgets cost 4 euros.</p></main></body></html>' });
  web.route('/news', { body: '<html><body><main><p>Nothing new today.</p></main></body></html>' });
  const { page } = await launch({
    bot: { network: { mode: 'unrestricted' } },
    hostOverrides: { ssrfTestHosts: { 'shop.example.test': web.address, 'news.example.test': web.address } },
    server: {
      script: [
        {
          toolCalls: [
            { name: 'web_fetch', args: { url: 'http://shop.example.test/prices' } },
            { name: 'web_fetch', args: { url: 'http://news.example.test/news' } },
          ],
        },
        { text: 'Read one of the two pages.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Read both pages');

  // Both wait at the same time, each inside the card of its own call.
  await expect(page.getByTestId('approvals-badge')).toHaveText('2');
  const cards = toolCard(page, 'web_fetch');
  await expect(cards).toHaveCount(2);
  const shop = cards.nth(0);
  const news = cards.nth(1);
  await expect(shop.getByTestId('inline-approval')).toHaveCount(1);
  await expect(news.getByTestId('inline-approval')).toHaveCount(1);
  await expect(shop.getByTestId('approval-payload')).toContainText('shop.example.test/prices');
  await expect(news.getByTestId('approval-payload')).toContainText('news.example.test/news');
  const shopId = await shop.getByTestId('inline-approval').getAttribute('data-approval-id');
  const newsId = await news.getByTestId('inline-approval').getAttribute('data-approval-id');
  expect(shopId).not.toBe(newsId);
  expect(web.requests).toHaveLength(0);
  // Nothing in the conversation is on screen, so nothing is offered in the bar.
  await expect(page.getByTestId('approval-bar')).toHaveCount(0);

  // The Approvals page lists the same two requests, and is the only place that shows them while it is in front:
  // no bar under it, and no second copy of a request behind it.
  await openPlace(page, 'approvals');
  await expect(page.getByTestId('approval-item')).toHaveCount(2);
  await expect(page.locator(`[data-testid="approval-item"][data-approval-id="${shopId ?? ''}"]`)).toHaveCount(1);
  await expect(page.getByTestId('approval-bar')).toHaveCount(0);
  await expect(page.getByTestId('inline-approval')).toHaveCount(0);
  await expect(page.getByTestId('approval-allow-once')).toHaveCount(2);
  await openPlace(page, 'chat');
  await expect(page.getByTestId('inline-approval')).toHaveCount(2);

  // The second is refused first. Its card says so at once, although its result only arrives with the first one's;
  // the first goes on waiting, untouched.
  await answerApprovalInline(page, 'deny', news);
  await expect(news).toHaveAttribute('data-tool-status', 'not-run');
  await expect(news).toContainText('Not done: you said no');
  await expect(news).not.toContainText('Waiting for your OK');
  await expect(shop).toHaveAttribute('data-tool-status', 'waiting');
  // The task as a whole is still waiting for the owner: one of its calls is.
  await expect(page.getByTestId('run-badge')).toHaveAttribute('data-run-state', 'waiting-approval');
  await expect(shop.getByTestId('inline-approval')).toHaveAttribute('data-approval-id', shopId ?? '');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  expect(web.requests).toHaveLength(0);

  await answerApprovalInline(page, 'allow-once', shop);
  await expect(assistantText(page, 0)).toContainText('Read one of the two pages.');
  await turnOver(page);
  await expect(shop).toHaveAttribute('data-tool-status', 'done');
  await expect(news).toHaveAttribute('data-tool-status', 'neutral');
  await expect(news.getByTestId('tool-summary')).toHaveText('Not done: you said no');
  // Only the page that was allowed was asked for.
  expect(web.requests.map((r) => r.path)).toEqual(['/prices']);
});

test('from the bar: a request is answered while Settings is open, and on another page with its details and the count of what else waits', async () => {
  const web = await startMockWeb();
  onClose(() => web.close());
  web.route('/prices', { body: '<html><body><main><p>Widgets cost 4 euros.</p></main></body></html>' });
  web.route('/news', { body: '<html><body><main><p>Nothing new today.</p></main></body></html>' });
  const { page, workspaceDir } = await launch({
    bot: { network: { mode: 'unrestricted' } },
    hostOverrides: { ssrfTestHosts: { 'shop.example.test': web.address, 'news.example.test': web.address } },
    server: {
      script: [
        { toolCalls: [write('note.txt', 'from the bar')] },
        { text: 'Saved.' },
        {
          toolCalls: [
            { name: 'web_fetch', args: { url: 'http://shop.example.test/prices' } },
            { name: 'web_fetch', args: { url: 'http://news.example.test/news' } },
          ],
        },
        { text: 'Done reading.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');

  // In the chat the conversation shows its own request: there is no bar.
  await send(page, 'Write the note');
  await expect(inlineApproval(page)).toHaveCount(1);
  await expect(page.getByTestId('approval-bar')).toHaveCount(0);

  // Settings opens over the page. The request is offered below it, with the same answers.
  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  const bar = page.getByTestId('approval-bar');
  await expect(bar.getByTestId('approval-bar-summary')).toContainText('Assistant');
  await expect(bar.getByTestId('approval-bar-summary')).toContainText('note.txt');
  await expect(bar.getByTestId('approval-allow-once')).toHaveText('Allow once');
  await expect(bar.getByTestId('approval-allow-task')).toBeVisible();
  await expect(bar.getByTestId('approval-allow-always')).toBeVisible();
  await expect(bar.getByTestId('approval-deny')).toBeVisible();
  await expect(bar.getByTestId('approval-bar-more')).toHaveCount(0);
  expect(readWorkspaceFile(workspaceDir, 'note.txt')).toBeNull();
  await bar.getByTestId('approval-allow-once').click();
  await expect.poll(() => readWorkspaceFile(workspaceDir, 'note.txt')).toBe('from the bar');
  // Settings is still open; the bar says how it ended and has nothing more to offer.
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  await expect(bar.getByTestId('approval-bar-said')).toHaveText('You allowed this once.');
  await expect(bar.getByTestId('approval-allow-once')).toHaveCount(0);
  await page.getByTestId('close-settings').click();
  await expect(assistantText(page, 0)).toContainText('Saved.');
  await turnOver(page);

  // On another page: the oldest request, how many more wait, and the whole request on demand.
  await send(page, 'Read both pages');
  await expect(page.getByTestId('approvals-badge')).toHaveText('2');
  await openPlace(page, 'bots');
  await expect(bar.getByTestId('approval-bar-summary')).toContainText('shop.example.test');
  await expect(bar.getByTestId('approval-bar-more')).toHaveText('1 more waiting');
  await expect(bar.getByTestId('approval-bar-details')).toHaveCount(0);
  await bar.getByTestId('approval-bar-toggle').click();
  await expect(bar.getByTestId('approval-bar-details').getByTestId('approval-payload')).toContainText('http://shop.example.test/prices');
  await expect(bar.getByTestId('approval-bar-details').getByTestId('approval-source')).toContainText('Assistant asked');
  await bar.getByTestId('approval-deny').click();
  // The next one takes its place.
  await expect(bar.getByTestId('approval-bar-summary')).toContainText('news.example.test');
  await expect(bar.getByTestId('approval-bar-more')).toHaveCount(0);
  await bar.getByTestId('approval-allow-once').click();
  await expect(bar.getByTestId('approval-allow-once')).toHaveCount(0);
  await expect(page.getByTestId('bots-view')).toBeVisible();
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);

  await openPlace(page, 'chat');
  await expect(assistantText(page, 1)).toContainText('Done reading.');
  await turnOver(page);
  // Looked at when the turn is over: the answer is given before the page is asked for. Only the allowed one was.
  expect(web.requests.map((r) => r.path)).toEqual(['/news']);
});

test('a write that a rule allows is never shown as waiting, at any moment; one that needs a person is', async () => {
  const { page, workspaceDir } = await launch({
    // "Ask before bigger changes": writing a file in the bot's own folder is allowed by rule, a command asks.
    bot: { preset: 'auto' },
    hostOverrides: { forceRunner: 'restricted-process' },
    server: {
      script: [
        { toolCalls: [write('auto.txt', 'no question asked')] },
        { text: 'Written.' },
        { toolCalls: [{ name: 'run_command', args: { command: 'echo hello' } }] },
        { text: 'Ran it.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  const seen = await recordStates(page);

  await send(page, 'Write the file');
  await expect(assistantText(page, 0)).toContainText('Written.');
  await turnOver(page);
  expect(readWorkspaceFile(workspaceDir, 'auto.txt')).toBe('no question asked');
  // Every status the card passed through was recorded by the page as it drew it: waiting is not among them,
  // and the host never reported the task as waiting for an answer either.
  const afterWrite = await seen.tools();
  expect(afterWrite.filter((state) => state.startsWith('write_file:'))).not.toHaveLength(0);
  expect(afterWrite).not.toContain('write_file:waiting');
  expect(afterWrite.at(-1)).toBe('write_file:done');
  expect(await seen.runs()).not.toContain('waiting-approval');
  await expect(page.getByTestId('inline-approval')).toHaveCount(0);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);

  // The same recorder does see the state when a person is really needed.
  await send(page, 'Run the command');
  await expect(toolCard(page, 'run_command')).toHaveAttribute('data-tool-status', 'waiting');
  await expect(inlineApproval(page).getByTestId('approval-payload')).toContainText('echo hello');
  // A command's card also says how commands are kept contained on this PC.
  await expect(inlineApproval(page).getByTestId('approval-containment')).not.toBeEmpty();
  // The host reports the task as waiting too (it tells the page a few times a second, not on every change).
  await expect(page.getByTestId('run-badge')).toHaveAttribute('data-run-state', 'waiting-approval');
  await answerApprovalInline(page, 'deny');
  await expect(assistantText(page, 1)).toContainText('Ran it.');
  await turnOver(page);
  expect(await seen.tools()).toContain('run_command:waiting');
  expect(await seen.runs()).toContain('waiting-approval');
  expect(await seen.tools()).not.toContain('write_file:waiting');
});

test('a request taller than the room is shown from its start, with its answers in view, and a click on one answers', async () => {
  // Long enough that the request does not fit between the top of the conversation and the message box.
  const report = Array.from({ length: 80 }, (_, i) => `line ${String(i)} of the report`).join('\n');
  const { app, page, workspaceDir } = await launch({
    hostOverrides: { forceRunner: 'restricted-process' },
    server: {
      script: [{ text: 'I will write the report now.', toolCalls: [write('report.txt', report)] }, { toolCalls: [{ name: 'run_command', args: { command: 'rm -rf old && echo done' } }] }, { text: 'Finished.' }],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Write the report');

  // What is asked is on screen, and so is every answer: neither end of the request is scrolled away.
  const first = inlineApproval(page).first();
  await expect(first).toHaveAttribute('data-keys', 'ready');
  await expect(first.getByTestId('approval-summary')).toBeInViewport({ ratio: 1 });
  await expect(first.getByTestId('approval-allow-once')).toBeInViewport({ ratio: 1 });
  await expect(first.getByTestId('approval-deny')).toBeInViewport({ ratio: 1 });
  // A press on an answer is that answer: nothing moves under the pointer between press and release.
  await answerApprovalInline(page, 'allow-once');
  await expect.poll(() => readWorkspaceFile(workspaceDir, 'report.txt')).toBe(report);

  // A command brings its warning: it is in view together with the answers, before anything is pressed.
  const second = inlineApproval(page).first();
  await expect(second.getByTestId('approval-summary')).toContainText('rm -rf old');
  await expect(second).toHaveAttribute('data-keys', 'ready');
  // Which warnings a command gets is the labeller's business and differs between shells; that it has one is what matters here.
  await expect(second.getByTestId('approval-finding').first()).not.toBeEmpty();
  await expect(second.getByTestId('approval-finding').first()).toBeInViewport({ ratio: 1 });
  await expect(second.getByTestId('approval-deny')).toBeInViewport({ ratio: 1 });
  // In a short window too: a small screen leaves little room between the top of the conversation and the answers,
  // and the warning is the last thing that may be scrolled away. (A hosted Windows machine's screen is this small.)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(820, 540));
  await expect.poll(() => page.evaluate('window.innerHeight')).toBeLessThan(560);
  await expect(second.getByTestId('approval-summary')).toBeInViewport({ ratio: 1 });
  await expect(second.getByTestId('approval-finding').first()).toBeInViewport({ ratio: 1 });
  await expect(second.getByTestId('approval-deny')).toBeInViewport({ ratio: 1 });
  // A request with a warning has no "always"; the main process would not honour one either.
  await expect(second.getByTestId('approval-allow-always')).toHaveCount(0);
  await answerApprovalInline(page, 'deny');
  const reply = page.getByTestId('message-assistant').last();
  await expect(reply).toContainText('Finished.');
  await turnOver(page);
  // The conversation follows the reply again once nothing is waiting.
  await expect(reply.locator('.message-text').last()).toHaveText('Finished.');
  await expect(reply.locator('.message-text').last()).toBeInViewport({ ratio: 1 });
});

test('with the focus on the card, Enter allows once and Esc does not allow', async () => {
  const { page, workspaceDir } = await launch({
    server: {
      script: [{ toolCalls: [write('enter.txt', 'by Enter')] }, { toolCalls: [write('esc.txt', 'by Esc')] }, { text: 'Both answered.' }],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Write two files');

  // Nobody is typing: the newest card takes the focus when it appears, and says what the keys do once they do it.
  const first = inlineApproval(page).first();
  await expect(first).toBeFocused();
  await expect(first).toHaveAttribute('data-keys', 'ready');
  await expect(first.getByTestId('approval-keys-hint')).toHaveText('Press Enter to allow this once, or Esc to not allow it.');
  await expect(first.getByTestId('approval-keys-hint')).toBeVisible();
  // Every answer is also a button reached with Tab, in reading order.
  await page.keyboard.press('Tab');
  await expect(first.getByTestId('approval-payload')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(first).toBeFocused();
  expect(readWorkspaceFile(workspaceDir, 'enter.txt')).toBeNull();
  await page.keyboard.press('Enter');
  await expect.poll(() => readWorkspaceFile(workspaceDir, 'enter.txt')).toBe('by Enter');
  await expect(toolCard(page, 'write_file').first().getByTestId('approval-outcome')).toHaveText('You allowed this once.');

  const second = inlineApproval(page).first();
  await expect(second.getByTestId('approval-summary')).toContainText('esc.txt');
  await expect(second).toBeFocused();
  await expect(second).toHaveAttribute('data-keys', 'ready');
  await page.keyboard.press('Escape');
  await expect(assistantText(page, 0)).toContainText('Both answered.');
  await turnOver(page);
  expect(readWorkspaceFile(workspaceDir, 'esc.txt')).toBeNull();
  await expect(toolCard(page, 'write_file').nth(1).getByTestId('tool-summary')).toHaveText('Not done: you said no');
});

test('typing a message and pressing Enter never answers a request: the keys stay with the message box', async () => {
  const { page, workspaceDir } = await launch({
    server: {
      // The first reply takes a moment to arrive, as a model's does: time to start typing the next message.
      chunkDelayMs: 40,
      script: [{ toolCalls: [write('typed.txt', 'must wait for a real answer')] }, { text: 'Stopped waiting.' }],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Write the file');

  // The owner is already typing the next message when the request appears.
  const input = page.getByTestId('chat-input');
  await input.click();
  await page.keyboard.type('one more thing');
  const request = inlineApproval(page).first();
  await expect(request).toBeVisible();
  // The card did not take the focus, and Enter is the message box's Enter: the message joins the task.
  await expect(input).toBeFocused();
  await expect(request).toHaveAttribute('data-keys', 'off');
  // The line about the keys is not shown while the keys would not answer.
  await expect(request.getByTestId('approval-keys-hint')).toBeHidden();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('steer-queued')).toContainText('one more thing');
  await expect(input).toHaveValue('');
  await expect(request).toBeVisible();
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  expect(readWorkspaceFile(workspaceDir, 'typed.txt')).toBeNull();

  // Even with the focus on the card itself, a letter is a message being typed: it goes to the box, and so does the Enter after it.
  await request.focus();
  await expect(request).toHaveAttribute('data-keys', 'ready');
  await page.keyboard.type('and this');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('and this');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('steer-queued')).toHaveCount(2);
  await expect(request).toBeVisible();
  expect(readWorkspaceFile(workspaceDir, 'typed.txt')).toBeNull();
  // A key held down, or pressed with a modifier, answers nothing either.
  await request.focus();
  await page.keyboard.press('Control+Enter');
  await page.keyboard.press('Shift+Enter');
  await expect(request).toBeVisible();
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  expect(readWorkspaceFile(workspaceDir, 'typed.txt')).toBeNull();

  // The request is still the owner's to answer, and nothing was written meanwhile.
  await answerApprovalInline(page, 'deny');
  await expect(page.getByTestId('message-assistant').last()).toContainText('Stopped waiting.');
  await turnOver(page);
  expect(readWorkspaceFile(workspaceDir, 'typed.txt')).toBeNull();
});

test('a plan waiting for its answer is answered in the plan card; the Approvals page still answers the same request', async () => {
  const modelIs = (id: string) => (body: unknown): boolean => (body as { model?: string }).model === id;
  const planner = modelIs('mock-small');
  const main = modelIs('mock-model');
  const { page } = await launch({
    settings: { roles: { main: 'mock/mock-model', planner: 'mock/mock-small' }, ui: { sendKey: 'enter', autoScroll: true, simpleMode: false } },
    server: {
      script: [
        { when: planner, text: '1. Look at what is in the folder\n2. Write the summary' },
        { when: main, text: 'Both steps are finished.' },
        { when: planner, text: '1. Delete the old invoices' },
        { when: main, text: 'must not be said', repeat: 3 },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('plan-first').check();
  await send(page, 'Summarise the folder');

  const card = page.getByTestId('plan-card');
  await expect(card).toHaveAttribute('data-plan-state', 'proposed');
  const request = card.getByTestId('inline-approval');
  await expect(request.getByTestId('approval-payload')).toContainText('Write the summary');
  // A plan is allowed as a whole, once: there is no "always" for one.
  await expect(request.getByTestId('approval-allow-always')).toHaveCount(0);
  await answerApprovalInline(page, 'allow-once', card);
  await expect(page.getByTestId('message-assistant').last()).toContainText('Both steps are finished.');
  await turnOver(page);
  await expect(card).toHaveAttribute('data-plan-state', 'approved');

  // The same kind of request, answered on the Approvals page as before.
  await page.getByTestId('plan-first').check();
  await send(page, 'Tidy the invoices');
  await expect(card.getByTestId('inline-approval')).toHaveCount(1);
  await answerApproval(page, 'deny');
  await turnOver(page);
  await expect(card).toHaveAttribute('data-plan-state', 'rejected');
  await expect(card.getByTestId('inline-approval')).toHaveCount(0);
});
