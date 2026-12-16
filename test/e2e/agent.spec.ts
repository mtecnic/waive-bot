import { expect, test } from '@playwright/test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeCurrent, launch } from './harness';
import { assistantText, auditOnce, chatBodies, send, stillFor, toolCard, transcriptRecords, turnOver, waitForPicker, wireText } from './helpers';

test.afterEach(closeCurrent);

test('the bot reads a file with a tool and then answers, without asking for anything', async () => {
  const { page, server, dir, workspaceDir } = await launch({
    server: {
      script: [
        { toolCalls: [{ id: 'call_read_1', name: 'read_file', args: { path: 'notes.txt' } }] },
        { text: 'The note says the shop opens at nine.' },
      ],
    },
  });
  writeFileSync(join(workspaceDir, 'notes.txt'), 'The shop opens at nine.\n');
  await waitForPicker(page, 'mock/mock-model');

  await send(page, 'What does notes.txt say?');
  await expect(assistantText(page, 0)).toContainText('The note says the shop opens at nine.');
  await turnOver(page);

  // One plain line on the card, and nobody was asked.
  const card = toolCard(page, 'read_file');
  await expect(card).toHaveCount(1);
  await expect(card).toHaveAttribute('data-tool-status', 'done');
  await expect(card.getByTestId('tool-summary')).toContainText('notes.txt');
  expect(((await card.getByTestId('tool-summary').textContent()) ?? '').includes('\n')).toBe(false);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);

  // The first request offers tools; the second carries the call and its result, in call order.
  const bodies = chatBodies(server);
  expect(bodies).toHaveLength(2);
  expect(bodies[0]!.tools?.map((t) => t.function.name)).toContain('read_file');
  expect(bodies[0]!.messages[0]!.role).toBe('system');
  const second = bodies[1]!.messages.filter((m) => m.role !== 'system');
  expect(second.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
  expect(second[1]!.tool_calls?.map((c) => c.function.name)).toEqual(['read_file']);
  expect(second[2]!.tool_call_id).toBe(second[1]!.tool_calls?.[0]?.id);
  expect(wireText(second[2])).toContain('The shop opens at nine.');

  // The transcript: what was asked, the call, its result, the answer and how the turn ended.
  const records = transcriptRecords(dir);
  expect(records.map((r) => r.kind)).toEqual(['user', 'assistant', 'tool', 'assistant', 'turn-end']);
  expect(records[2]).toMatchObject({ name: 'read_file', ok: true, status: 'ok' });
  expect(records[4]).toMatchObject({ exit: 'completed', outcome: 'done' });
});

const hasTools = (body: unknown): boolean => Array.isArray((body as { tools?: unknown[] }).tools);
const noTools = (body: unknown): boolean => !hasTools(body);

test('a write whose arguments were cut off is never run, the owner is told why, and the model is asked again without thinking', async () => {
  const cutArgs = '{"path":"keep.txt","content":"this text was cut before it fin';
  const { page, server, dir, workspaceDir } = await launch({
    provider: { compat: { supportsThinkingKwargs: true } },
    server: {
      script: [
        // Cut by the reply limit, and the server says so.
        { toolCalls: [{ name: 'write_file', args: cutArgs }], finish: 'length' },
        // Cut the same way, but the server claims the reply ended normally.
        { toolCalls: [{ name: 'write_file', args: cutArgs }], finish: 'stop' },
        { text: 'I could not finish writing the file.' },
      ],
    },
  });
  writeFileSync(join(workspaceDir, 'keep.txt'), 'ORIGINAL');
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Rewrite keep.txt');
  await expect(assistantText(page, 0)).toContainText('I could not finish writing the file.');
  await turnOver(page);

  // Unchanged both times, and nobody was asked to approve half a file.
  expect(readFileSync(join(workspaceDir, 'keep.txt'), 'utf8')).toBe('ORIGINAL');
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  const cutoff = page.locator('[data-testid="run-status"][data-kind="cutoff"]');
  await expect(cutoff.first()).toContainText('cut off');
  expect(await cutoff.count()).toBeGreaterThanOrEqual(1);

  const bodies = chatBodies(server);
  expect(bodies).toHaveLength(3);
  for (const body of bodies.slice(1)) {
    // Thinking is switched off for the retry, and the model is told which call was dropped.
    expect((body['chat_template_kwargs'] as { enable_thinking?: boolean } | undefined)?.enable_thinking).toBe(false);
    const said = JSON.stringify(body.messages);
    expect(said).toContain('cut off');
    expect(said).toContain('write_file');
  }
  const records = transcriptRecords(dir);
  expect(records.filter((r) => r.kind === 'tool').map((r) => r.status)).toEqual(['truncated', 'truncated']);
});

test('a model that repeats one identical call is blocked, then stopped with a summary, and is never told a step count', async () => {
  const { page, server, dir, workspaceDir } = await launch({
    server: {
      script: [
        { when: noTools, text: 'I kept asking for the same listing and got nowhere.' },
        { when: hasTools, toolCalls: [{ name: 'list_files', args: { path: '.' } }], repeat: 30 },
      ],
    },
  });
  writeFileSync(join(workspaceDir, 'a.txt'), 'a');
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Look around');
  await turnOver(page, 30_000);

  const records = transcriptRecords(dir);
  const statuses = records.filter((r) => r.kind === 'tool').map((r) => r.status as string);
  // The first two ran (or were answered from the first); from the third on the identical call is blocked.
  expect(statuses.slice(0, 2).every((s) => s === 'ok' || s === 'skipped')).toBe(true);
  expect(statuses[2]).toBe('blocked');
  expect(statuses.filter((s) => s === 'blocked')).toHaveLength(5);
  const end = records.at(-1)!;
  expect(end).toMatchObject({ kind: 'turn-end', exit: 'loop_halt' });
  expect(['paused', 'done']).toContain(end.outcome);
  await expect(assistantText(page, 0)).toContainText('I kept asking for the same listing');

  // The summary request offers no tools; no request ever mentions how many steps there are or are left.
  const bodies = chatBodies(server);
  expect(bodies.at(-1)!.tools).toBeUndefined();
  for (const body of bodies) {
    const text = JSON.stringify(body.messages);
    expect(text).not.toMatch(/step \d+ of \d+|\d+ (steps?|calls?|turns?) (left|remaining)|remaining (budget|steps)|step budget|iteration \d+/i);
  }
  // One guard row per blocked call in the activity log.
  await auditOnce(dir, (lines) => lines.filter((line) => line.kind === 'guard').length >= 5, 'a guard row for each of the five blocked calls');
});

test('a long task carries on by itself while it makes progress, pauses saying what is left, and Continue finishes it', async () => {
  const items = (done: number): { text: string; status: string }[] =>
    Array.from({ length: 12 }, (_, i) => ({ text: `write file ${i + 1}`, status: i < done ? 'done' : 'pending' }));
  const { page, server, dir, workspaceDir } = await launch({
    bot: { preset: 'auto' },
    settings: { limits: { stepBudget: 5, extraRounds: { chat: 1, scheduled: 0, subagent: 0 } } },
    server: {
      script: [
        { when: hasTools, toolCalls: [{ name: 'manage_todos', args: { items: items(0) } }] },
        ...Array.from({ length: 12 }, (_, i) => ({
          when: hasTools,
          toolCalls: [
            { name: 'write_file', args: { path: `file-${i + 1}.txt`, content: `content ${i + 1}` } },
            { name: 'manage_todos', args: { items: items(i + 1) } },
          ],
        })),
        { when: noTools, text: 'Nine files are written so far.' },
        { when: hasTools, text: 'All twelve files are written.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Write twelve files');

  const banner = page.getByTestId('paused-banner');
  await expect(banner).toBeVisible({ timeout: 30_000 });
  // It went on by itself once (the status line says so), then paused with what is left.
  await expect(page.locator('[data-testid="run-status"][data-kind="continuing"]')).toHaveCount(1);
  await expect(page.getByTestId('paused-text')).toContainText('3 of 12 left');
  expect(existsSync(join(workspaceDir, 'file-9.txt'))).toBe(true);
  expect(existsSync(join(workspaceDir, 'file-10.txt'))).toBe(false);
  await expect(page.getByTestId('todo-card')).toBeVisible();

  await page.getByTestId('continue-run').click();
  await expect(page.getByTestId('message-assistant').last()).toContainText('All twelve files are written.', { timeout: 30_000 });
  await turnOver(page);
  expect(readFileSync(join(workspaceDir, 'file-12.txt'), 'utf8')).toBe('content 12');
  const ends = transcriptRecords(dir).filter((r) => r.kind === 'turn-end');
  expect(ends.map((r) => r.exit)).toEqual(['max_iterations_forced_summary', 'completed']);
  for (const body of chatBodies(server)) {
    expect(JSON.stringify(body.messages)).not.toMatch(/step \d+ of \d+|\d+ (steps?|calls?) (left|remaining)|step budget/i);
  }
});

test('a message typed during a run joins the current task; Stop followed at once by a new message drops the old turn', async () => {
  const { page, server } = await launch({
    server: {
      script: [
        { toolCalls: [{ name: 'list_files', args: { path: '.' } }], delayMs: 400 },
        { text: 'Understood, in blue.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Start the task');
  await expect(page.getByTestId('stop-button')).toBeVisible();
  await page.getByTestId('chat-input').fill('make it blue');
  await page.getByTestId('steer-button').click();
  await expect(page.getByTestId('steer-note').or(page.getByTestId('steer-queued'))).toBeVisible();
  await expect(page.getByTestId('message-assistant').last()).toContainText('Understood, in blue.');
  await turnOver(page);
  await expect(page.getByTestId('steer-note')).toContainText('Added to the current task');
  const second = chatBodies(server)[1]!;
  const users = second.messages.filter((m) => m.role === 'user').map((m) => wireText(m));
  expect(users.some((u) => u.includes('make it blue'))).toBe(true);

  // Stop, then a new message straight away: nothing of the stopped reply arrives late.
  server.setScript([{ text: 'OLD-REPLY one two three four five six seven eight nine ten', delayMs: 250 }, { text: 'Fresh answer.' }]);
  await send(page, 'slow one');
  await expect(page.getByTestId('message-assistant').last()).toContainText('OLD-REPLY');
  await page.getByTestId('stop-button').click();
  await send(page, 'new question');
  await expect(page.getByTestId('message-assistant').last()).toContainText('Fresh answer.');
  await turnOver(page);
  // Long enough for a late piece of the stopped reply to have turned up, if one was going to.
  await stillFor(page, 600);
  expect(await page.getByTestId('message-assistant').last().textContent()).not.toContain('ten');
  const stopped = page.getByTestId('message-assistant').nth(-2);
  expect(await stopped.textContent()).not.toContain('ten');
});

const modelIs = (id: string) => (body: unknown): boolean => (body as { model?: string }).model === id;

test('plan first: the planner model writes numbered steps, the owner approves them, the task runs and the steps are ticked off', async () => {
  const { page, server } = await launch({
    settings: { roles: { main: 'mock/mock-model', planner: 'mock/mock-small' }, ui: { sendKey: 'enter', autoScroll: true, simpleMode: false } },
    server: {
      script: [
        { when: modelIs('mock-small'), text: 'Here is my plan:\n1. Look at what is in the folder\n2. Write the summary' },
        {
          when: modelIs('mock-model'),
          toolCalls: [
            { name: 'list_files', args: { path: '.' } },
            { name: 'manage_todos', args: { items: [{ id: 'plan-1', text: 'Look at what is in the folder', status: 'done' }, { id: 'plan-2', text: 'Write the summary', status: 'in_progress' }] } },
          ],
        },
        {
          when: modelIs('mock-model'),
          toolCalls: [{ name: 'manage_todos', args: { items: [{ id: 'plan-1', text: 'Look at what is in the folder', status: 'done' }, { id: 'plan-2', text: 'Write the summary', status: 'done' }] } }],
        },
        { when: modelIs('mock-model'), text: 'Both steps are finished.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('plan-first').check();
  await send(page, 'Summarise the folder');

  // The plan is shown as a card and waits as an approval; the main model has not been called.
  const card = page.getByTestId('plan-card');
  await expect(card).toHaveAttribute('data-plan-state', 'proposed');
  await expect(card.getByTestId('plan-step')).toContainText(['Look at what is in the folder', 'Write the summary']);
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  const planRequest = chatBodies(server)[0]!;
  expect(planRequest.model).toBe('mock-small');
  expect(planRequest.tools).toBeUndefined();
  expect(chatBodies(server).filter(modelIs('mock-model'))).toHaveLength(0);

  await page.getByTestId('nav-approvals').click();
  await expect(page.getByTestId('approval-item').first().getByTestId('approval-payload')).toContainText('Write the summary');
  await page.getByTestId('approval-item').first().getByTestId('approval-allow-once').click();
  await page.getByTestId('nav-chat').click();
  await expect(page.getByTestId('message-assistant').last()).toContainText('Both steps are finished.');
  await turnOver(page);
  await expect(card).toHaveAttribute('data-plan-state', 'approved');
  await expect(card.locator('[data-testid="plan-step"][data-status="done"]')).toHaveCount(2);
  expect(chatBodies(server).filter(modelIs('mock-model'))).toHaveLength(3);
});

test('plan first, plan refused: nothing runs', async () => {
  const { page, server, dir } = await launch({
    settings: { roles: { main: 'mock/mock-model', planner: 'mock/mock-small' }, ui: { sendKey: 'enter', autoScroll: true, simpleMode: false } },
    server: {
      script: [
        { when: modelIs('mock-small'), text: '1. Delete the old invoices\n2. Write a new index' },
        { when: modelIs('mock-model'), toolCalls: [{ name: 'write_file', args: { path: 'index.txt', content: 'must not happen' } }], repeat: 3 },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('plan-first').check();
  await send(page, 'Tidy the invoices');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  await page.getByTestId('nav-approvals').click();
  await page.getByTestId('approval-item').first().getByTestId('approval-deny').click();
  await page.getByTestId('nav-chat').click();
  await turnOver(page);
  await expect(page.getByTestId('plan-card')).toHaveAttribute('data-plan-state', 'rejected');
  await expect(page.locator('[data-testid="run-status"][data-kind="notice"]')).toContainText('nothing was done');
  // Only the plan was ever asked for: no step ran, no tool was called.
  expect(chatBodies(server).map((b) => b.model)).toEqual(['mock-small']);
  expect(transcriptRecords(dir).filter((r) => r.kind === 'tool')).toHaveLength(0);
});

// A 1x1 PNG.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

test('roles: a turn with a picture goes to the vision model with thinking off, and "Check everything" shows one row per role', async () => {
  const { page, server } = await launch({
    provider: { compat: { supportsThinkingKwargs: true } },
    settings: {
      roles: { main: 'mock/mock-model', planner: 'mock/mock-model', fast: 'mock/mock-small', vision: 'mock/mock-small' },
      ui: { sendKey: 'enter', autoScroll: true, simpleMode: false },
    },
    server: { script: [{ when: modelIs('mock-small'), text: 'It is a single dot.' }] },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('picture-input').setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: PIXEL });
  await expect(page.getByTestId('picture-chip')).toHaveCount(1);
  await send(page, 'What is in this picture?');
  await expect(page.getByTestId('message-assistant').last()).toContainText('It is a single dot.');
  await turnOver(page);
  const body = chatBodies(server).at(-1)!;
  expect(body.model).toBe('mock-small');
  expect((body['chat_template_kwargs'] as { enable_thinking?: boolean } | undefined)?.enable_thinking).toBe(false);
  const user = body.messages.filter((m) => m.role === 'user').at(-1)!;
  expect(JSON.stringify(user.content)).toContain('data:image/png;base64,');
  // The answer names the model that really gave it, since it is not the one in the picker.
  await expect(page.getByTestId('served-by')).toContainText('mock-small');

  await page.getByTestId('open-settings').click();
  for (const role of ['main', 'planner', 'fast', 'vision']) await expect(page.getByTestId(`role-${role}`)).toBeVisible();
  await page.getByTestId('self-check-run').click();
  const rows = page.locator('[data-testid="self-check-row"][data-service^="role:"]');
  await expect(rows).toHaveCount(4, { timeout: 30_000 });
  for (const role of ['main', 'planner', 'fast', 'vision']) {
    const row = page.locator(`[data-testid="self-check-row"][data-service="role:${role}"]`);
    await expect(row).toHaveCount(1);
    expect(['pass', 'fail', 'skip']).toContain(await row.getAttribute('data-state'));
  }
  await expect(page.locator('[data-testid="self-check-row"][data-service="role:main"]')).toHaveAttribute('data-state', 'pass');
});

for (const simple of [true, false]) {
  test(`simple mode ${simple ? 'on hides' : 'off shows'} the technical detail; the task list and approvals are there either way`, async () => {
    const { page, server, workspaceDir } = await launch({
      settings: { ui: { sendKey: 'enter', autoScroll: true, simpleMode: simple }, roles: { main: 'mock/mock-model', fast: 'mock/mock-small' } },
      server: {
        countsPrompt: true,
        script: [
          {
            toolCalls: [
              { name: 'manage_todos', args: { items: [{ text: 'Read the notes', status: 'in_progress' }, { text: 'Save a copy', status: 'pending' }] } },
              { name: 'read_file', args: { path: 'notes.txt' } },
            ],
          },
          {
            toolCalls: [
              { name: 'write_file', args: { path: 'copy.txt', content: 'copy' } },
              { name: 'manage_todos', args: { items: [{ text: 'Read the notes', status: 'done' }, { text: 'Save a copy', status: 'done' }] } },
            ],
          },
          { text: 'Done.' },
        ],
      },
    });
    writeFileSync(join(workspaceDir, 'notes.txt'), 'ARG-CANARY notes');
    await waitForPicker(page, 'mock/mock-model');
    await send(page, 'Copy the notes');
    // Approvals work the same in both modes.
    await expect(page.getByTestId('approvals-badge')).toHaveText('1');
    await page.getByTestId('nav-approvals').click();
    await page.getByTestId('approval-item').first().getByTestId('approval-allow-once').click();
    await page.getByTestId('nav-chat').click();
    await expect(page.getByTestId('message-assistant').last()).toContainText('Done.');
    await turnOver(page);
    await expect(page.getByTestId('todo-card')).toBeVisible();
    await expect(page.getByTestId('todo-item')).toHaveCount(2);
    expect(chatBodies(server)).toHaveLength(3);

    const chat = page.getByTestId('message-assistant').last();
    const shown = (await chat.innerText()) + (await page.locator('.chat-header').innerText());
    if (simple) {
      // No raw arguments, token counts, role names or addresses anywhere in the chat.
      expect(shown).not.toContain('"path"');
      await expect(page.getByTestId('usage')).toHaveCount(0);
      await expect(page.getByTestId('context-meter')).toHaveCount(0);
      expect(shown).not.toMatch(/127\.0\.0\.1|localhost|http:\/\//);
      expect(shown).not.toMatch(/\bplanner\b|\bfast model\b|\bvision\b/i);
      await expect(page.getByTestId('plan-first')).toHaveCount(0);
      await expect(page.getByTestId('model-picker').locator('option[value="mock/mock-model"]')).toHaveText('mock-model');
    } else {
      // The arguments of each call, what each step used, and how full the model's working space is.
      expect(await chat.locator('[data-testid="tool-call"][data-tool-name="read_file"]').innerText()).toContain('notes.txt');
      expect(shown).toContain('"path"');
      expect(await page.getByTestId('usage').count()).toBeGreaterThanOrEqual(3);
      const meter = page.getByTestId('meters-bar').getByTestId('context-meter');
      await expect(meter).toBeVisible();
      await expect(page.getByTestId('context-overhead')).toBeVisible();
      await expect(page.getByTestId('context-overhead-text')).not.toBeEmpty();
      await expect(page.getByTestId('model-picker').locator('option[value="mock/mock-model"]')).toHaveText('Mock / mock-model');
    }
  });
}
