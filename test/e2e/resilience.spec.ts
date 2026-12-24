import { expect, test } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeCurrent, launch } from './harness';
import { chatBodies, openPlace, pickModel, send, transcriptRecords, turnOver, waitForPicker, wireText } from './helpers';

test.afterEach(closeCurrent);

const FAST_RETRIES = { retryDelaysMs: [20, 20, 20] };
const modelIs = (id: string) => (body: unknown): boolean => (body as { model?: string }).model === id;

test('two busy answers then success: one plain retry line and one reply', async () => {
  const { page, server } = await launch({
    hostOverrides: FAST_RETRIES,
    server: {
      script: [
        { status: 503, errorBody: { error: { message: 'overloaded' } } },
        { status: 503, errorBody: { error: { message: 'overloaded' } } },
        { text: 'Here I am.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'hello');
  await expect(page.getByTestId('message-assistant')).toContainText('Here I am.');
  await turnOver(page);
  const retry = page.locator('[data-testid="run-status"][data-kind="retry"]');
  expect(await retry.count()).toBeGreaterThanOrEqual(1);
  // Plain words; the server's own wording and protocol names are not shown.
  const line = (await retry.first().textContent()) ?? '';
  expect(line).toContain('The model server is busy');
  expect(line).toContain('Trying again, 1 of 3');
  expect(line).not.toMatch(/HTTP|overloaded|Service Unavailable/);
  await expect(page.getByTestId('message-assistant')).toHaveCount(1);
  await expect(page.getByTestId('chat-error')).toHaveCount(0);
  expect(chatBodies(server)).toHaveLength(3);
});

test('a stream that breaks mid-reply is asked again and the half-written text is taken back', async () => {
  const { page, server, dir } = await launch({
    hostOverrides: FAST_RETRIES,
    server: {
      script: [
        { text: 'BROKEN-HALF one two three four five six seven eight', disconnectAfterFrames: 4 },
        { text: 'The whole answer, once.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'hello');
  await expect(page.getByTestId('message-assistant')).toContainText('The whole answer, once.');
  await turnOver(page);
  expect(await page.getByTestId('message-assistant').textContent()).not.toContain('BROKEN-HALF');
  expect(chatBodies(server)).toHaveLength(2);
  const replies = transcriptRecords(dir).filter((r) => r.kind === 'assistant');
  expect(replies).toHaveLength(1);
  expect(replies[0]!.content).toBe('The whole answer, once.');
});

test('with a backup model the reply comes from the backup and says so; a model picked by hand is never swapped', async () => {
  const refuse = { status: 401, errorBody: { error: { message: 'no access to this model' } } };
  const { page, server } = await launch({
    hostOverrides: FAST_RETRIES,
    settings: { failover: { fallbacks: ['mock/mock-small'] } },
    server: {
      script: [
        { when: modelIs('mock-model'), ...refuse },
        { when: modelIs('mock-small'), text: 'The backup answered.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'hello');
  await expect(page.getByTestId('message-assistant')).toContainText('The backup answered.');
  await turnOver(page);
  await expect(page.getByTestId('served-by')).toContainText('mock-small');
  await expect(page.locator('[data-testid="run-status"][data-kind="failover"]')).toHaveCount(1);
  expect(chatBodies(server).map((b) => b.model)).toEqual(['mock-model', 'mock-small']);

  // Picked by hand for this conversation: its failure is reported, and nothing else is called.
  server.setScript([{ when: modelIs('mock-small'), ...refuse, repeat: 5 }]);
  await pickModel(page, 'mock/mock-small');
  const before = chatBodies(server).length;
  await send(page, 'again');
  await expect(page.getByTestId('chat-error')).toBeVisible();
  await turnOver(page);
  const after = chatBodies(server).slice(before);
  expect(after.length).toBeGreaterThanOrEqual(1);
  expect(after.every((b) => b.model === 'mock-small')).toBe(true);
});

for (const [name, step] of [
  ['never sends a first event', { hang: 'before-headers' as const, repeat: 20 }],
  ['stalls in the middle of its reply', { text: 'I was saying that', hang: 'mid-stream' as const, repeat: 20 }],
] as const) {
  test(`a model that ${name} ends with one timeout error and the composer comes back`, async () => {
    const { page } = await launch({
      hostOverrides: { ...FAST_RETRIES, streamTimeouts: { firstOutputMs: 300, stallMs: 300, wallClockMs: 5000 } },
      server: { script: [step] },
    });
    await waitForPicker(page, 'mock/mock-model');
    const started = Date.now();
    await send(page, 'hello');
    const error = page.getByTestId('chat-error');
    await expect(error).toBeVisible({ timeout: 15_000 });
    // First try plus the retries, each cut at 300 ms: well inside the limit, nowhere near the real two minutes.
    expect(Date.now() - started).toBeLessThan(12_000);
    await expect(error).toHaveCount(1);
    await expect(error).toHaveAttribute('data-error-kind', 'timeout');
    await turnOver(page);
  });
}

test('a long conversation: old tool output becomes placeholders, a good summary is kept, a one-line summary is thrown away, and the chat still answers', async () => {
  const filler = (tag: string, chars: number): string => `${tag} ${'lorem ipsum dolor sit amet consectetur '.repeat(Math.ceil(chars / 40)).slice(0, chars)}`;
  const isSummary = (body: unknown): boolean => modelIs('mock-small')(body) && JSON.stringify(body).includes('Active Task');
  const isFacts = (body: unknown): boolean => modelIs('mock-small')(body) && JSON.stringify(body).includes('worth remembering');
  const goodSummary =
    '## Active Task\nThe owner is reading four reference files and discussing them.\n\n## Completed Actions\n- Read file-a.txt, file-b.txt, file-c.txt and file-d.txt.\n\n## Key Facts\n- SUMMARY-CANARY: the files hold filler text only.\n' +
    'The conversation so far consisted of the owner sending long notes and the bot acknowledging each of them in turn. '.repeat(4);
  const { page, server, dir, workspaceDir } = await launch({
    // This test is about the standard way of working on a small window; the local profile (which would cut the
    // file reads shorter) has its own spec, localProfile.spec.ts.
    settings: { roles: { main: 'mock/mock-model', fast: 'mock/mock-small' }, agent: { localProfile: 'off' } },
    server: {
      // A real server's token count grows with the conversation; the fixed test figure would say it never does.
      countsPrompt: true,
      models: [
        { id: 'mock-model', contextLength: 16384 },
        { id: 'mock-small', contextLength: 16384 },
      ],
      script: [
        ...['a', 'b', 'c', 'd'].map((name) => ({ when: modelIs('mock-model'), toolCalls: [{ name: 'read_file', args: { path: `file-${name}.txt` } }] })),
        { when: modelIs('mock-model'), text: 'I have read all four files.' },
        { when: isFacts, text: '- The owner keeps reference files in the workspace folder.' },
        { when: isSummary, text: goodSummary },
        { when: isSummary, text: 'It went fine.', repeat: 50 },
      ],
    },
  });
  // Many short lines: one very long line would be clipped on reading, long before it filled anything.
  const lines = (tag: string): string => Array.from({ length: 110 }, (_, i) => `${tag} line ${i}: lorem ipsum dolor sit amet consectetur`).join('\n');
  for (const name of ['a', 'b', 'c', 'd']) writeFileSync(join(workspaceDir, `file-${name}.txt`), lines(`FILE-${name.toUpperCase()}-MARK`));
  await waitForPicker(page, 'mock/mock-model');

  await send(page, 'Read the four files');
  await expect(page.getByTestId('message-assistant').last()).toContainText('I have read all four files.');
  await turnOver(page);
  // By the last request of that turn the first file's text is gone from the request; a placeholder stands in its place.
  const lastOfTurn = chatBodies(server).filter(modelIs('mock-model')).at(-1)!;
  const toolTexts = lastOfTurn.messages.filter((m) => m.role === 'tool').map((m) => wireText(m));
  expect(toolTexts).toHaveLength(4);
  expect(toolTexts[0]).not.toContain('line 50: lorem ipsum');
  expect(toolTexts[0]).toMatch(/removed to save room|no longer shown|was here/i);
  expect(toolTexts[3]).toContain('FILE-D-MARK');
  // What is stored is untouched: the transcript still holds the full first read.
  expect((transcriptRecords(dir).find((r) => r.kind === 'tool') as { modelText: string }).modelText).toContain('line 50: lorem ipsum');

  // Long notes from the owner until the app decides to summarise.
  const summaries = (): number => chatBodies(server).filter(isSummary).length;
  let sent = 0;
  while (summaries() === 0 && sent < 30) {
    sent += 1;
    await send(page, filler(`NOTE-${sent}-MARK`, 1800));
    await expect(page.getByTestId('message-user')).toHaveCount(sent + 1);
    await turnOver(page, 20_000);
  }
  expect(summaries()).toBe(1);
  // The summary came from the fast model, was accepted and is stored as one record that hides what it replaces.
  const compactions = transcriptRecords(dir).filter((r) => r.kind === 'compaction');
  expect(compactions).toHaveLength(1);
  expect(compactions[0]!.summary).toContain('SUMMARY-CANARY');
  const afterSummary = chatBodies(server).filter(modelIs('mock-model')).at(-1)!;
  const said = JSON.stringify(afterSummary.messages);
  expect(said).toContain('SUMMARY-CANARY');
  // The files were read first, so they are in what the summary replaced. How many of the notes are there too depends
  // on the length of the prompt, which is another on Windows and grows with the tools a bot has. So: exactly what the
  // stored record says it replaces is gone from the request, and what comes after it is still there word for word.
  expect(said).not.toContain('FILE-D-MARK');
  const talk = transcriptRecords(dir).filter((r) => r.id === compactions[0]!.hidesThroughId || ((r.kind === 'user' || r.kind === 'assistant') && r.content !== ''));
  const lastHidden = talk.findIndex((r) => r.id === compactions[0]!.hidesThroughId);
  const words = (from: typeof talk): string[] => from.flatMap((r) => (r.kind === 'user' || r.kind === 'assistant' ? [r.content as string] : []));
  const replaced = words(talk.slice(0, lastHidden + 1));
  expect(replaced).toEqual(expect.arrayContaining(['Read the four files', 'I have read all four files.']));
  const sentTexts = afterSummary.messages.map((message) => wireText(message));
  expect(replaced.filter((text) => sentTexts.includes(text))).toEqual([]);
  // The very last one is the reply to that request.
  const kept = words(talk.slice(lastHidden + 1, -1));
  expect(kept.at(-1)).toContain(`NOTE-${sent}-MARK`);
  expect(kept.filter((text) => !sentTexts.some((message) => message.includes(text)))).toEqual([]);
  await expect(page.locator('[data-testid="run-status"][data-kind="compacting"], [data-testid="run-status"][data-kind="notice"]').first()).toBeVisible();
  // The fast model was also asked for lasting facts first; they wait for the owner's review and are not written anywhere.
  const proposals = (await page.evaluate('window.waivebot.memory.proposals()')) as { facts: string[] }[];
  expect(proposals.some((p) => p.facts.join(' ').includes('reference files'))).toBe(true);

  // Carry on until a summary is wanted again; this time the model answers with one sentence, twice.
  while (summaries() < 3 && sent < 60) {
    sent += 1;
    await send(page, filler(`NOTE-${sent}-MARK`, 1800));
    await expect(page.getByTestId('message-user')).toHaveCount(sent + 1);
    await turnOver(page, 20_000);
  }
  expect(summaries()).toBeGreaterThanOrEqual(3);
  // Thrown away: still one stored summary, the owner is told, and the reply to that message arrived all the same.
  expect(transcriptRecords(dir).filter((r) => r.kind === 'compaction')).toHaveLength(1);
  expect(JSON.stringify(transcriptRecords(dir))).not.toContain('It went fine.');
  await expect(page.locator('[data-testid="run-status"][data-kind="notice"]').last()).toContainText(/could not be summarised|left out/i);
  await expect(page.getByTestId('message-assistant').last()).toContainText(`NOTE-${sent}-MARK`);
  await expect(page.getByTestId('chat-error')).toHaveCount(0);
});

test('"tries after a failed request" is the owner\u2019s setting: with it at 1 a busy server is asked once more and no further', async () => {
  const busy = { status: 503, errorBody: { error: { message: 'overloaded' } } };
  const { page, server } = await launch({
    hostOverrides: FAST_RETRIES,
    settings: { limits: { maxRetries: 1 } },
    server: { script: [busy, busy, busy, busy, { text: 'never reached' }] },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'hello');
  await expect(page.getByTestId('chat-error')).toBeVisible({ timeout: 15_000 });
  await turnOver(page);
  // The first try and one more: the setting, not a built-in three.
  expect(chatBodies(server)).toHaveLength(2);
  const retry = page.locator('[data-testid="run-status"][data-kind="retry"]');
  await expect(retry).toHaveCount(1);
  await expect(retry).toContainText('Trying again, 1 of 1');
  // In simple mode the server's own words stay out of the chat.
  await expect(page.getByTestId('chat-error-detail')).toHaveCount(0);
});

test('a server that reports a fault of its own is named in the chat, asked once more only, and its request is described under Activity', async () => {
  const fault = { status: 500, errorBody: { error: { message: 'MissingTritonVariant', type: 'server_error' } } };
  const { page, server } = await launch({
    hostOverrides: FAST_RETRIES,
    server: { script: [fault, fault, fault, fault, { text: 'never reached' }] },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'hello');
  const error = page.getByTestId('chat-error');
  await expect(error).toBeVisible({ timeout: 15_000 });
  await turnOver(page);
  await expect(error).toHaveAttribute('data-error-kind', 'server_error');
  // The name the owner can look up in the server's log, and no talk of load.
  await expect(error).toContainText("The model server reported an error: MissingTritonVariant. Trying again is unlikely to help; check the server's log.");
  await expect(error).not.toContainText(/overloaded/i);
  // One more try and no further, whatever the retry limit allows.
  expect(chatBodies(server)).toHaveLength(2);
  const retry = page.locator('[data-testid="run-status"][data-kind="retry"]');
  await expect(retry).toHaveCount(1);
  await expect(retry).toContainText('The model server reported an error');
  await expect(retry).toContainText('Trying again, 1 of 1');

  // The shape of the request that failed: sizes and settings, never what was said.
  await openPlace(page, 'activity');
  const row = page.getByTestId('activity-sentence').filter({ hasText: 'The model server reported an error (MissingTritonVariant).' });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(/Request: about [\d,]+ tokens in \d+ messages?, (?:no tools|\d+ tools? offered), reply limit [\d,]+ tokens(?:, temperature [\d.]+)?(?:, top_p [\d.]+)?, from the app\./);
  await expect(row).not.toContainText('hello');
});
