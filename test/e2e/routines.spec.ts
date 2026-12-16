import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeApp, closeCurrent, launch } from './harness';
import { answerApproval, chatBodies, openPlace, readWorkspaceFile, send, stillFor, transcriptRecords, turnOver, waitForPicker, wireText } from './helpers';
import { WINDOWS } from '../fixtures/platform';

test.afterEach(closeCurrent);

const TICK = { schedulerTickMs: 200 };
const mentions = (text: string) => (body: unknown): boolean => JSON.stringify((body as { messages: unknown }).messages).includes(text);

interface RunRow {
  status: string;
  summary?: string;
  sessionId?: string;
  lateByMs?: number;
  notified: boolean;
}

function history(page: Page, id: string): Promise<RunRow[]> {
  return page.evaluate(`window.waivebot.routines.history(${JSON.stringify(id)}, 50)`) as Promise<RunRow[]>;
}

function save(page: Page, routine: Record<string, unknown>): Promise<unknown> {
  return page.evaluate(`window.waivebot.routines.save(${JSON.stringify({ enabled: true, botId: 'assistant', rateCap: { maxRuns: 6, perMs: 3_600_000 }, tokenBudget: 200_000, heartbeat: false, ...routine })})`);
}

/** Collects the "a routine has finished" notices the page is sent. */
async function watchNotices(page: Page): Promise<() => Promise<{ routineName: string; run: RunRow }[]>> {
  await page.evaluate(`(() => { window.__finished = []; window.waivebot.routines.onRunFinished((e) => window.__finished.push(e)); })()`);
  return () => page.evaluate('window.__finished') as Promise<{ routineName: string; run: RunRow }[]>;
}

test('a one-off routine runs as a fresh conversation from its own prompt; what it wants to write waits for the owner; a quiet check-in stays quiet', async () => {
  const PROMPT = 'Write a one-line summary of the open orders into orders-summary.txt in the workspace folder.';
  const QUIET = 'Look at the workspace folder and report only if a file named urgent.txt exists there.';
  const { page, server, dir, workspaceDir } = await launch({
    hostOverrides: TICK,
    server: {
      script: [
        { when: (b) => mentions('open orders')(b) && !mentions('"role":"tool"')(b), toolCalls: [{ name: 'write_file', args: { path: 'orders-summary.txt', content: 'Three orders are open.' } }] },
        { when: mentions('open orders'), text: 'I prepared the summary; saving it is waiting for your approval.' },
        // The model only knows the word because the run's own prompt names it; without that instruction it answers in ordinary words.
        { when: (b) => mentions('urgent.txt')(b) && mentions('reply with exactly NOTHING_TO_REPORT and nothing else')(b), text: 'NOTHING_TO_REPORT' },
        { when: mentions('urgent.txt'), text: 'No file named urgent.txt is there.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  // An ordinary chat first, so there is a conversation the routine must not see.
  await page.getByTestId('chat-input').fill('CHAT-ONLY-WORDS hello');
  await page.getByTestId('send-button').click();
  await expect(page.getByTestId('message-assistant').last()).toContainText('You said: CHAT-ONLY-WORDS hello');
  const notices = await watchNotices(page);

  await openPlace(page, 'routines');
  await expect(page.getByTestId('routines-only-while-open')).toContainText(/only while waivebot is open/i);
  expect((await page.evaluate('window.waivebot.routines.status()')) as object).toMatchObject({ available: true, onlyWhileOpen: true });

  await save(page, { id: 'orders', name: 'Orders summary', trigger: { kind: 'once', at: new Date(Date.now() + 2000).toISOString() }, prompt: PROMPT });
  await expect.poll(async () => (await history(page, 'orders')).some((r) => r.status !== 'running'), { timeout: 20_000 }).toBe(true);
  const run = (await history(page, 'orders'))[0]!;
  expect(['success', 'partial']).toContain(run.status);
  expect(run.sessionId).toMatch(/^routine-orders-/);

  // A fresh conversation: its first request holds the routine's prompt and nothing of the chat.
  const first = chatBodies(server).find(mentions('open orders'))!;
  const said = first.messages.filter((m) => m.role !== 'system');
  expect(said).toHaveLength(1);
  expect(said[0]!.role).toBe('user');
  expect(wireText(said[0])).toContain(PROMPT);
  expect(JSON.stringify(first.messages)).not.toContain('CHAT-ONLY-WORDS');
  expect(transcriptRecords(dir, 'routine-orders-').map((r) => r.kind)).toEqual(['user', 'assistant', 'tool', 'assistant', 'turn-end']);

  // The write did not happen. It waits in the inbox, marked as asked while nobody was there.
  expect(readWorkspaceFile(workspaceDir, 'orders-summary.txt')).toBeNull();
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  await expect(item.getByTestId('approval-queued-note')).toContainText('while nobody was there');
  await expect(item.getByTestId('approval-payload')).toContainText('Three orders are open.');
  // Allowing it now writes nothing either: it is permission for the next run.
  await item.getByTestId('approval-allow-once').click();
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  expect(existsSync(join(workspaceDir, 'orders-summary.txt'))).toBe(false);
  expect((await notices()).map((n) => n.routineName)).toEqual(['Orders summary']);

  // A check-in that found nothing: it ran, and nobody was told.
  await save(page, { id: 'checkin', name: 'Quiet check-in', heartbeat: true, trigger: { kind: 'once', at: new Date(Date.now() + 500).toISOString() }, prompt: QUIET });
  await expect.poll(async () => (await history(page, 'checkin')).some((r) => r.status === 'success'), { timeout: 20_000 }).toBe(true);
  // Long enough for a notice about it to have been sent, if one was going to be.
  await stillFor(page, 500);
  expect((await notices()).map((n) => n.routineName)).toEqual(['Orders summary']);
  await openPlace(page, 'routines');
  await expect(page.getByTestId('routine-row')).toHaveCount(2);
});

/**
 * Moves a routine's stored due time into the past while the app is closed.
 * This stands in for "the app stayed closed for hours": a test cannot wait
 * that long, and the scheduler reads the due time from this file at start.
 */
function rewindDueTime(dir: string, routineId: string, toIso: string): void {
  // Node's built-in SQLite, the same engine the app uses. Loaded here because not every Node has it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (file: string) => { prepare(sql: string): { run(...args: unknown[]): unknown }; close(): void } };
  const db = new DatabaseSync(join(dir, 'scheduler', 'scheduler.sqlite'));
  db.prepare('UPDATE routines SET next_run_at = ? WHERE id = ?').run(toIso, routineId);
  db.close();
}

test('times that passed while the app was closed are recorded as missed and shown; a routine over its run-rate cap is not run', async () => {
  const hourAgo = (hours: number): string => {
    const d = new Date(Date.now() - hours * 3_600_000);
    d.setUTCMinutes(0, 0, 0);
    return d.toISOString();
  };
  const first = await launch({ hostOverrides: TICK, server: { script: [{ text: 'Checked: nothing new.', repeat: 5 }] } });
  await waitForPicker(first.page, 'mock/mock-model');
  await save(first.page, {
    id: 'hourly',
    name: 'Hourly check',
    trigger: { kind: 'cron', expression: '0 * * * *', timezone: 'UTC' },
    prompt: 'Look at the workspace folder and say in one line whether anything is new.',
    // One start an hour at most.
    rateCap: { maxRuns: 1, perMs: 3_600_000 },
  });
  expect(await history(first.page, 'hourly')).toHaveLength(0);

  // Closed over three of its times.
  let kept = await closeApp();
  rewindDueTime(kept.dir, 'hourly', hourAgo(3));
  const second = await launch({ reuse: kept, hostOverrides: TICK });
  await waitForPicker(second.page, 'mock/mock-model');
  await expect.poll(async () => (await history(second.page, 'hourly')).filter((r) => r.status === 'missed').length, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
  // The newest time is run late, once; the earlier ones are rows that say they were missed.
  await expect.poll(async () => (await history(second.page, 'hourly')).some((r) => r.status === 'success'), { timeout: 20_000 }).toBe(true);
  const afterRestart = await history(second.page, 'hourly');
  expect(afterRestart.filter((r) => r.status === 'success')).toHaveLength(1);
  // The newest time is the top of the current hour. A run counts as late (and is told so) once that is more than ten
  // minutes ago (LATE_MS); in the first ten minutes of an hour it is simply on time, and lateness cannot be asserted.
  if (Date.now() % 3_600_000 > 11 * 60_000) expect(afterRestart.find((r) => r.status === 'success')!.lateByMs).toBeGreaterThan(0);
  expect(afterRestart.find((r) => r.status === 'missed')!.summary).toContain('the app was not open');
  await openPlace(second.page, 'routines');
  await expect(second.page.getByTestId('routines-missed')).toBeVisible();
  await second.page.getByTestId('routine-select').first().click();
  expect(await second.page.locator('[data-testid="routine-run"][data-status="missed"]').count()).toBeGreaterThanOrEqual(2);
  const requestsSoFar = chatBodies(second.server).length;
  expect(requestsSoFar).toBe(1);

  // Closed again; its next time comes round inside the same hour's allowance.
  kept = await closeApp();
  rewindDueTime(kept.dir, 'hourly', hourAgo(1));
  const third = await launch({ reuse: kept, hostOverrides: TICK });
  await waitForPicker(third.page, 'mock/mock-model');
  await expect.poll(async () => (await history(third.page, 'hourly')).some((r) => r.status === 'rate-limited'), { timeout: 20_000 }).toBe(true);
  // Not run: no further request reached the model.
  await stillFor(third.page, 600);
  expect(chatBodies(third.server)).toHaveLength(requestsSoFar);
  await openPlace(third.page, 'routines');
  await third.page.getByTestId('routine-select').first().click();
  await expect(third.page.locator('[data-testid="routine-run"][data-status="rate-limited"]').first()).toBeVisible();
});

test('a scheduled task that writes something new each run: "allow next time" is not enough, "always allow" from the waiting card is; the owner is told outside the page', async () => {
  const opening = (b: unknown): boolean => mentions('daily summary')(b) && !mentions('"role":"tool"')(b);
  const { page, workspaceDir } = await launch({
    hostOverrides: TICK,
    server: {
      // Each run writes different text, as a real daily summary would.
      script: [
        ...[1, 2, 3, 4].map((n) => ({ when: opening, toolCalls: [{ name: 'write_file', args: { path: 'summary.txt', content: `Summary for run ${n}` } }] })),
        { when: mentions('daily summary'), text: 'The summary is ready.', repeat: 10 },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await save(page, { id: 'daily', name: 'Daily summary', trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' }, prompt: 'Write the daily summary of the orders folder into summary.txt in the workspace folder.' });
  const runNow = async (finished: number): Promise<void> => {
    await page.evaluate(`window.waivebot.routines.runNow('daily')`);
    await expect.poll(async () => (await history(page, 'daily')).filter((r) => r.status !== 'running').length, { timeout: 20_000 }).toBe(finished);
  };

  // Run 1: the write waits. The owner, on the chat page, is told: a line above the page and a count on the rail.
  await runNow(1);
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  await expect(page.getByTestId('routines-badge')).toHaveText('1');
  await expect(page.getByTestId('routine-notice')).toContainText('“Daily summary” finished: The summary is ready.');
  await expect(page.getByTestId('routine-notice')).toContainText('It left 1 thing waiting for your OK under Approvals.');

  // "Allow next time" is for exactly what was shown, and the card says so.
  await openPlace(page, 'approvals');
  const card = page.getByTestId('approval-item').first();
  await expect(card.getByTestId('approval-queued-note')).toContainText('choose “Always allow” instead');
  await card.getByTestId('approval-allow-once').click();
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);

  // Run 2 writes different text, so it waits again; the history says the run left something waiting.
  await runNow(2);
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  expect(existsSync(join(workspaceDir, 'summary.txt'))).toBe(false);
  await openPlace(page, 'routines');
  await expect(page.getByTestId('routines-badge')).toHaveCount(0);
  await expect(page.getByTestId('routine-notices')).toHaveCount(0);
  await expect(page.getByTestId('routine-last')).toContainText('Finished, 1 thing waiting for your OK');
  await page.getByTestId('routine-select').click();
  await page.getByTestId('routine-open-approvals').first().click();

  // "Always allow" from the waiting card: nothing is written now, and the next run saves its own new text.
  const waiting = page.getByTestId('approval-item').first();
  await expect(waiting.getByTestId('approval-allow-always')).toHaveText('Always allow this for Assistant');
  await waiting.getByTestId('approval-allow-always').click();
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  expect(existsSync(join(workspaceDir, 'summary.txt'))).toBe(false);
  await expect(page.locator('[data-testid="grant-row"][data-grant-scope="always-allow"]')).toContainText('Create and replace files');
  await runNow(3);
  expect(readWorkspaceFile(workspaceDir, 'summary.txt')).toBe('Summary for run 3');
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  await runNow(4);
  expect(readWorkspaceFile(workspaceDir, 'summary.txt')).toBe('Summary for run 4');
});

test('deleting a bot switches its scheduled task off and says so; the task then asks for another bot instead of failing at every run', async () => {
  const { page } = await launch({ hostOverrides: TICK, moreBots: [{ id: 'temp', name: 'Temp', tools: ['read_file'] }], server: { script: [{ text: 'ok', repeat: 5 }] } });
  await waitForPicker(page, 'mock/mock-model');
  await save(page, { id: 'temp-job', name: 'Temp job', botId: 'temp', trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' }, prompt: 'Look at the workspace folder and list what is in it.' });

  await openPlace(page, 'bots');
  await page.getByTestId('bot-row').filter({ hasText: 'Temp' }).click();
  await page.getByTestId('bot-delete').click();
  await expect(page.getByTestId('bot-delete-question')).toContainText('It has 1 scheduled task, which will be switched off.');
  await page.getByTestId('bot-delete-confirm').click();
  await expect(page.getByTestId('bot-note')).toContainText('Its scheduled task was switched off');

  await openPlace(page, 'routines');
  const row = page.getByTestId('routine-row');
  await expect(row).toHaveCount(1);
  await expect(row.getByTestId('routine-enabled')).not.toBeChecked();
  await expect(row.getByTestId('routine-orphan')).toContainText('Its bot was deleted');
  // The internal name of the bot that is gone is not shown.
  await expect(row).not.toContainText('temp ·');
  // Edit offers a bot that exists, and saving gives the task to it.
  await row.getByTestId('routine-edit').click();
  await expect(page.getByTestId('routine-bot')).toHaveValue('assistant');
  await page.getByTestId('routine-save').click();
  await expect(page.getByTestId('routine-orphan')).toHaveCount(0);
  await expect(row).toContainText('Assistant');
});

test('D1: where commands are held in a container, a scheduled task runs a command the owner allowed for good without anybody being asked, and Approvals stays empty', async () => {
  // One plain, read-only command, in the shell of the system: the only kind "Always allow" is offered for.
  const LIST = WINDOWS ? 'Get-ChildItem' : 'ls';
  const first = (text: string) => (b: unknown): boolean => mentions(text)(b) && !mentions('"role":"tool"')(b);
  const { page, dir, workspaceDir } = await launch({
    hostOverrides: TICK,
    server: {
      script: [
        { when: first('List the folder for me'), toolCalls: [{ name: 'run_command', args: { command: LIST } }] },
        { when: mentions('List the folder for me'), text: 'Listed.' },
        { when: first('nightly listing'), toolCalls: [{ name: 'run_command', args: { command: LIST } }] },
        { when: mentions('nightly listing'), text: 'The folder was listed.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  // This is about what a container makes possible, so it runs wherever the app reports one in force: Linux
  // namespaces, or the Windows AppContainer (its helper built, its self-test passed at this start of the app).
  // Where there is none, unattended work is not given the command tool at all; that is checked in flows.spec.ts.
  const caps = (await page.evaluate('window.waivebot.exec.status()')) as { kind: string; available: boolean; fsWriteConfined: boolean; verifiedHere: boolean; note: string };
  test.skip(!(caps.available && caps.fsWriteConfined && caps.verifiedHere), `commands are not held in a container on this machine (${caps.kind}): ${caps.note}`);
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(join(workspaceDir, 'stock-list.txt'), 'widgets: 4\n');

  // The owner is there once: the command asks, and "Always allow" is on offer because a container holds it.
  await send(page, 'List the folder for me');
  await answerApproval(page, 'allow-always');
  await expect(page.getByTestId('message-assistant').last()).toContainText('Listed.', { timeout: 30_000 });
  await turnOver(page, 30_000);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);

  // Nobody is there: the scheduled task runs the same command. Nothing asks, nothing waits.
  await save(page, { id: 'nightly', name: 'Nightly listing', trigger: { kind: 'once', at: new Date(Date.now() + 1500).toISOString() }, prompt: 'Do the nightly listing of the workspace folder.' });
  await expect.poll(async () => (await history(page, 'nightly')).some((r) => r.status !== 'running'), { timeout: 60_000 }).toBe(true);
  const run = (await history(page, 'nightly'))[0]!;
  expect(run.status).toBe('success');
  const tool = transcriptRecords(dir, 'routine-nightly-').filter((r) => r.kind === 'tool') as unknown as { name: string; ok: boolean; status: string; modelText: string }[];
  expect(tool.map((r) => [r.name, r.ok, r.status])).toEqual([['run_command', true, 'ok']]);
  // It really ran, in the bot's folder.
  expect(tool[0]!.modelText).toContain('stock-list.txt');
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  expect((await page.evaluate('window.waivebot.approvals.list()')) as unknown[]).toEqual([]);
});

test('Git where the Windows container cannot open NUL: a Git command asks every time, says it runs outside the container, has no "Always allow", and a scheduled task that tries Git is refused with nothing left waiting', async () => {
  const GIT = 'git --version';
  const REFUSAL = 'Git commands are not run in scheduled or unattended work';
  const first = (text: string) => (b: unknown): boolean => mentions(text)(b) && !mentions('"role":"tool"')(b);
  const { page, dir } = await launch({
    hostOverrides: TICK,
    server: {
      script: [
        { when: first('Which Git is installed'), toolCalls: [{ name: 'run_command', args: { command: GIT } }] },
        { when: mentions('Which Git is installed'), text: 'Git answered.' },
        { when: first('nightly version check'), toolCalls: [{ name: 'run_command', args: { command: GIT } }] },
        { when: mentions('nightly version check'), text: 'The check is over.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  const caps = (await page.evaluate('window.waivebot.exec.status()')) as { kind: string; available: boolean; fsWriteConfined: boolean; verifiedHere: boolean; nulDeviceClosed?: boolean; note: string };
  test.skip(!caps.available, `commands cannot be run on this machine (${caps.kind}): ${caps.note}`);
  // The route exists only where the app measured it: the Windows container in force, and NUL closed inside it.
  // Everywhere else this test says the opposite: Git is a command like any other.
  const outside = caps.kind === 'windows-sandbox' && caps.fsWriteConfined && caps.nulDeviceClosed === true;
  console.log(`[routines.spec] Git route on this machine: ${outside ? 'outside the container, on approval' : 'like any other command'} (${JSON.stringify({ kind: caps.kind, fsWriteConfined: caps.fsWriteConfined, nulDeviceClosed: caps.nulDeviceClosed ?? false })})`);

  // The owner is there: the command asks.
  await send(page, 'Which Git is installed?');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 30_000 });
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  await expect(item.getByTestId('approval-payload')).toContainText(GIT);
  if (outside) {
    await expect(item.getByTestId('approval-why')).toContainText('OUTSIDE the protective container');
    await expect(item.getByTestId('approval-why')).toContainText('Git cannot start inside the container');
    await expect(item.getByTestId('approval-why')).toContainText('can read and change whatever your account can');
    await expect(item.getByTestId('approval-finding')).toContainText(['This runs outside the protective container']);
    await expect(item.getByTestId('approval-payload')).toContainText('Outside the protective container');
    // Asked every single time: no button promises anything else.
    await expect(item.getByTestId('approval-allow-always')).toHaveCount(0);
    await expect(item.getByTestId('approval-allow-task')).toHaveCount(0);
    await expect(page.getByTestId('exec-containment')).toContainText('One exception: a Git command');
  } else {
    await expect(item).not.toContainText('OUTSIDE the protective container');
    await expect(item.getByTestId('approval-payload')).not.toContainText('Outside the protective container');
    await expect(item.getByTestId('approval-allow-task')).toBeVisible();
  }
  await item.getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  await expect(page.getByTestId('message-assistant').last()).toContainText('Git answered.', { timeout: 60_000 });
  await turnOver(page, 30_000);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  const asked = transcriptRecords(dir).filter((r) => r.kind === 'tool') as unknown as { name: string; ok: boolean; status: string; modelText: string }[];
  expect(asked.map((r) => [r.name, r.ok, r.status])).toEqual([['run_command', true, 'ok']]);
  expect(asked[0]!.modelText).not.toContain(REFUSAL);
  if (outside) {
    // It really ran, which it cannot inside the container: Git said its version.
    expect(asked[0]!.modelText).toMatch(/git version \d+\./);
    expect(asked[0]!.modelText).not.toContain('/dev/null');
    // The record says where it ran and on whose word, and nothing was remembered.
    const rows = (await page.evaluate('window.waivebot.audit.list({ limit: 200 })')) as { status: string; resource?: string; detail?: string }[];
    const allowed = rows.filter((row) => row.status === 'allowed-once' && (row.resource ?? '').startsWith('shell:outside-container:'));
    expect(allowed, JSON.stringify(rows.slice(0, 20))).toHaveLength(1);
    expect(allowed[0]!.detail).toContain('runs outside the container on the owner');
    expect((await page.evaluate('window.waivebot.approvals.grants()')) as unknown[]).toEqual([]);
  }

  // Nobody is there: a scheduled task tries the same command.
  await save(page, { id: 'gitcheck', name: 'Nightly version check', trigger: { kind: 'once', at: new Date(Date.now() + 1500).toISOString() }, prompt: 'Do the nightly version check.' });
  await expect.poll(async () => (await history(page, 'gitcheck')).some((r) => r.status !== 'running'), { timeout: 60_000 }).toBe(true);
  const tried = transcriptRecords(dir, 'routine-gitcheck-').filter((r) => r.kind === 'tool') as unknown as { name: string; ok: boolean; status: string; modelText: string }[];
  if (outside) {
    // Refused with the reason, in words the bot can act on; not run inside, not run outside, not left waiting.
    expect(tried.map((r) => [r.name, r.ok, r.status])).toEqual([['run_command', false, 'policy_refused']]);
    expect(tried[0]!.modelText).toContain(REFUSAL);
    expect(tried[0]!.modelText).toContain('cannot start inside the protective container');
    await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
    expect((await page.evaluate('window.waivebot.approvals.list()')) as unknown[]).toEqual([]);
  } else {
    // Wherever Git is an ordinary command, a scheduled task is never told otherwise.
    for (const record of tried) expect(record.modelText).not.toContain(REFUSAL);
  }
});
