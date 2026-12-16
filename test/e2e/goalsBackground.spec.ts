import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_BOT_TOOLS } from '../../src/shared/bots';
import type { MockStep } from '../fixtures/mockLlmServer';
import { removeTempDir } from '../fixtures/platform';
import { closeCurrent, launch, onClose } from './harness';
import type { Harness } from './harness';
import { auditLines, auditOnce, chatBodies, openPlace, readSettings, waitForPicker, wireText } from './helpers';
import type { WireBody } from './helpers';

/**
 * Goals (a lead bot hands out tasks) and working with the window closed,
 * together: a request raised by a task of a goal reaches the owner through
 * the notification area, "Pause all bots" puts a goal on hold and Resume
 * lets the owner continue it, and Quit in the icon's menu shuts a goal down
 * the way closing the app always did. The notification area is a stand-in
 * kept in memory, as in background.spec.ts; every "bot" is the mock model.
 */

test.afterEach(closeCurrent);

const FAKE_TRAY = { tray: 'fake' } as const;
const GOAL = 'Work out why the March figures are off and write up what you find.';
const LEAD_TOOLS = [...DEFAULT_BOT_TOOLS, 'delegate_tasks'];
const CLERK = { id: 'clerk', name: 'Clerk', tools: ['read_file', 'list_files', 'write_file'] };

interface Notice {
  kind: string;
  title: string;
  body: string;
  page: string | null;
}
interface Hook {
  tray(): { facts: { pendingApprovals: number; paused: boolean }; menu: { label?: string }[] } | null;
  clickTray(action: string): void;
  notices(): Notice[];
  clickNotice(index: number): void;
}
type WithHook = { __waivebotBackground: Hook };

const trayLabels = (app: ElectronApplication): Promise<string[] | null> =>
  app.evaluate(() => (globalThis as unknown as WithHook).__waivebotBackground.tray()?.menu.flatMap((entry) => (entry.label !== undefined ? [entry.label] : [])) ?? null);
const clickTray = (app: ElectronApplication, action: string): Promise<void> => app.evaluate((_electron, wanted) => (globalThis as unknown as WithHook).__waivebotBackground.clickTray(wanted), action);
const notices = (app: ElectronApplication): Promise<Notice[]> => app.evaluate(() => (globalThis as unknown as WithHook).__waivebotBackground.notices());

async function windowVisible(h: Pick<Harness, 'app' | 'page'>): Promise<boolean> {
  const win = await h.app.browserWindow(h.page);
  return win.evaluate((w) => (w as unknown as { isVisible(): boolean }).isVisible());
}
async function closeWindow(h: Pick<Harness, 'app' | 'page'>): Promise<void> {
  const win = await h.app.browserWindow(h.page);
  await win.evaluate((w) => (w as unknown as { close(): void }).close());
}
function ended(app: ElectronApplication): Promise<void> {
  return new Promise((resolve) => {
    const child = app.process();
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('exit', () => resolve());
  });
}

const systemOf = (body: unknown): string => wireText(((body as WireBody | undefined)?.messages ?? []).find((message) => message.role === 'system'));
const usersOf = (body: unknown): string => ((body as WireBody | undefined)?.messages ?? []).filter((message) => message.role === 'user').map((message) => wireText(message)).join('\n');
const hasResults = (body: unknown): boolean => ((body as WireBody | undefined)?.messages ?? []).some((message) => message.role === 'tool');
const isLead = (body: unknown): boolean => systemOf(body).includes('You are leading this goal');
const isTask = (name: string) => (body: unknown): boolean => systemOf(body).includes('How this task reached you') && usersOf(body).includes(`TASK ${name}`);
const task = (name: string, title: string, bot?: string): Record<string, unknown> => ({ title, task: `TASK ${name}: do the ${name} part and report what you found.`, ...(bot !== undefined ? { bot } : {}) });
const handOut = (tasks: Record<string, unknown>[], when: (body: unknown) => boolean = (body) => isLead(body) && !hasResults(body)): MockStep => ({ when, toolCalls: [{ name: 'delegate_tasks', args: { tasks } }] });
const modelCalls = (h: Pick<Harness, 'server'>): number => chatBodies(h.server).length;

async function startGoal(page: Page): Promise<void> {
  await page.getByTestId('nav-fleet').click();
  await page.getByTestId('goal-new').click();
  await page.getByTestId('goal-prompt').fill(GOAL);
  await page.getByTestId('goal-start').click();
  await expect(page.locator('[data-testid^="goal-g"]')).toHaveCount(1);
}

/** The lead asks before it hands out tasks: the owner sees the plan and says yes. */
async function allowPlan(page: Page): Promise<void> {
  await expect(page.getByTestId('approvals-badge')).toBeVisible({ timeout: 20_000 });
  await openPlace(page, 'approvals');
  const item = page.getByTestId('approval-item').first();
  await expect(item).toContainText('for a goal');
  const id = await item.getAttribute('data-approval-id');
  await item.getByTestId('approval-allow-once').click();
  await expect(page.locator(`[data-testid="approval-item"][data-approval-id="${id ?? ''}"]`)).toHaveCount(0);
  await page.getByTestId('nav-fleet').click();
}

const goalRow = (page: Page) => page.locator('[data-testid^="goal-g"]').first();
const taskRows = (page: Page) => page.locator('[data-testid^="goal-task-t"]');
const taskRow = (page: Page, title: string) => taskRows(page).filter({ hasText: title });

test('a request raised by a task of a goal while the window is away: counted in the icon\'s menu, announced in fixed words that name nothing, a click opens Approvals, and the goal\'s end is announced too', async () => {
  // The lead and the clerk work in one folder, so the clerk's task keeps its file tools.
  const shared = realpathSync(mkdtempSync(join(tmpdir(), 'waivebot-goal-away-')));
  onClose(() => removeTempDir(shared));
  const h = await launch({
    background: FAKE_TRAY,
    settings: { background: { keepRunning: true } },
    workspaceDir: shared,
    bot: { lead: true, tools: LEAD_TOOLS, delegateTo: ['clerk'] },
    moreBots: [{ ...CLERK, workspaceRoot: shared }],
    server: {
      script: [
        handOut([task('alpha', 'Write the note', 'clerk')]),
        // Sent a little at a time (about a dozen pieces), so the window is put away well before the helper asks.
        { when: (body) => isTask('alpha')(body) && !hasResults(body), delayMs: 300, toolCalls: [{ name: 'write_file', args: { path: 'march-note.md', content: 'Line 14 was typed twice.' } }] },
        { when: (body) => isTask('alpha')(body) && hasResults(body), text: 'The note is written: march-note.md.' },
        { when: (body) => isLead(body) && hasResults(body), text: 'Final answer: the note is in march-note.md.' },
      ],
    },
  });
  const { app, page } = h;
  await waitForPicker(page, 'mock/mock-model');
  await startGoal(page);
  await allowPlan(page);
  await expect(taskRow(page, 'Write the note')).toHaveAttribute('data-task-state', 'running', { timeout: 20_000 });

  // The owner closes the window; the goal goes on in the notification area.
  await closeWindow(h);
  await expect.poll(() => windowVisible(h)).toBe(false);
  const before = (await notices(app)).length;

  // The helper's request waits: the menu counts it and the owner is told outside the window.
  await expect.poll(async () => (await trayLabels(app))?.[1], { timeout: 20_000 }).toBe('Approvals: 1 request is waiting');
  await expect.poll(async () => (await notices(app)).some((n) => n.kind === 'approvals'), { timeout: 15_000 }).toBe(true);
  const all = await notices(app);
  const told = all.find((n) => n.kind === 'approvals')!;
  expect(told).toMatchObject({ title: 'waivebot needs your answer', page: 'approvals' });
  expect(told.body).toContain('1 request is waiting on the Approvals page');
  // Fixed words and a count: not the goal, not the task, not the bot, not the file.
  expect(JSON.stringify(all.slice(before))).not.toMatch(/March|Write the note|Clerk|march-note|Line 14/);
  expect(existsSync(join(shared, 'march-note.md'))).toBe(false);
  expect(await windowVisible(h)).toBe(false);

  // A click on the notification brings the window back on the Approvals page, where the request says what it belongs to.
  await app.evaluate((_electron, index) => (globalThis as unknown as WithHook).__waivebotBackground.clickNotice(index), all.indexOf(told));
  await expect.poll(() => windowVisible(h)).toBe(true);
  const item = page.getByTestId('approval-item').first();
  await expect(item).toContainText('march-note.md');
  await expect(item.getByTestId('approval-goal')).toContainText('task "Write the note"');

  // The owner answers, and puts the window away again while the goal finishes.
  await item.getByTestId('approval-allow-once').click();
  await expect(page.getByTestId('approval-item')).toHaveCount(0);
  await closeWindow(h);
  await expect.poll(() => windowVisible(h)).toBe(false);
  await expect.poll(async () => (await trayLabels(app))?.[1]).toBe('Approvals: nothing is waiting');
  await expect.poll(() => (existsSync(join(shared, 'march-note.md')) ? readFileSync(join(shared, 'march-note.md'), 'utf8') : ''), { timeout: 30_000 }).toBe('Line 14 was typed twice.');

  // The goal ended with nobody looking: announced like a background task, and a click opens the Team page.
  await expect.poll(async () => (await notices(app)).some((n) => n.kind === 'tasks'), { timeout: 30_000 }).toBe(true);
  const after = await notices(app);
  const finished = after.find((n) => n.kind === 'tasks')!;
  expect(finished).toMatchObject({ title: 'waivebot: a task finished', page: 'fleet' });
  expect(JSON.stringify(after.slice(before))).not.toMatch(/March|Write the note|Clerk|march-note|Line 14|Final answer/);
  await app.evaluate((_electron, index) => (globalThis as unknown as WithHook).__waivebotBackground.clickNotice(index), after.indexOf(finished));
  await expect.poll(() => windowVisible(h)).toBe(true);
  await expect(goalRow(page)).toHaveAttribute('data-goal-state', 'done', { timeout: 20_000 });
});

test('"Pause all bots" puts a goal on hold: its tasks stop, the one still waiting never starts, nothing reaches a model; after Resume the owner continues it and it finishes', async () => {
  const h = await launch({
    background: FAKE_TRAY,
    settings: { background: { keepRunning: true }, delegation: { parallelLocal: 1 } },
    bot: { lead: true, tools: LEAD_TOOLS },
    server: {
      script: [
        handOut([task('alpha', 'First part'), task('beta', 'Second part')]),
        { when: isTask('alpha'), text: 'half way through alpha', hang: 'mid-stream' },
        { when: isTask('beta'), text: 'Beta must not be asked while the bots are paused.' },
      ],
    },
  });
  const { app, page, dir, server } = h;
  await waitForPicker(page, 'mock/mock-model');
  await startGoal(page);
  await allowPlan(page);
  // One at a time on a model on this computer: the first works, the second waits its turn.
  await expect(taskRow(page, 'First part')).toHaveAttribute('data-task-state', 'running', { timeout: 20_000 });
  await expect(taskRow(page, 'Second part')).toContainText('Waiting its turn');
  await expect.poll(() => chatBodies(server).filter((body) => isTask('alpha')(body)).length).toBe(1);

  await clickTray(app, 'pause');
  await expect(page.getByTestId('paused-notice')).toContainText('All bots are paused');
  const goal = goalRow(page);
  await expect(goal).toHaveAttribute('data-goal-state', 'interrupted', { timeout: 20_000 });
  await expect(goal).toContainText('On hold: all bots were paused');
  await expect(goal).toContainText('Resume the bots, then choose "Continue the goal".');
  await expect(goal).not.toContainText('the app was closed');
  await expect(taskRow(page, 'First part')).toContainText('On hold: all bots were paused');
  await expect(taskRow(page, 'Second part')).toContainText('On hold: all bots were paused');
  // Nothing is left running, and the task that was waiting its turn never reached the model.
  await expect(page.locator('[data-testid^="fleet-bot-state-"]').filter({ hasNotText: 'Resting' })).toHaveCount(0);
  expect(chatBodies(server).filter((body) => isTask('beta')(body))).toHaveLength(0);
  const callsHeld = modelCalls(h);
  const stored = JSON.parse(readFileSync(join(dir, 'goals', 'goals.json'), 'utf8')) as { goals: { state: string; heldByPause?: boolean }[] };
  expect(stored.goals[0]).toMatchObject({ state: 'interrupted', heldByPause: true });
  // In the activity log as a hold: not a failure, not a limit, and not announced as a safety stop.
  await expect.poll(() => auditLines(dir).some((line) => line.kind === 'fleet' && line.action === 'goal.end' && line.status === 'held')).toBe(true);
  expect(auditLines(dir).some((line) => line.kind === 'fleet' && line.action === 'goal.end' && line.status === 'failed')).toBe(false);
  expect((await notices(app)).filter((n) => n.kind === 'safety' || n.kind === 'tasks')).toEqual([]);

  // While paused it cannot be continued, nor can another goal be started; both say it is the pause.
  await goal.locator('[data-testid^="goal-resume-"]').click();
  await expect(page.getByTestId('goal-error')).toContainText('All bots are paused, so the goal was not started.');
  expect(modelCalls(h)).toBe(callsHeld);
  expect((await page.evaluate(`window.waivebot.goals.start(${JSON.stringify({ prompt: GOAL })})`)) as object).toMatchObject({ ok: false, message: expect.stringContaining('All bots are paused') });
  expect((readSettings(dir).background as { paused: boolean }).paused).toBe(true);

  // Resume all bots: nothing starts again by itself.
  server.setScript([
    handOut([task('beta', 'Second part again')], (body) => isLead(body) && usersOf(body).includes('The owner paused all bots while you were working on this goal') && !wireText((body as WireBody).messages.at(-1)).includes('Second part again')),
    { when: isTask('beta'), text: 'Beta report: one invoice is late.' },
    { when: (body) => isLead(body) && wireText((body as WireBody).messages.at(-1)).includes('Second part again'), text: 'Final answer after the pause: one invoice is late.' },
  ]);
  await clickTray(app, 'resume');
  await expect(page.getByTestId('paused-notice')).toHaveCount(0);
  await expect.poll(async () => (await trayLabels(app))?.[2]).toBe('Pause all bots');
  await expect(goal).toHaveAttribute('data-goal-state', 'interrupted');
  expect(modelCalls(h)).toBe(callsHeld);

  await goal.locator('[data-testid^="goal-resume-"]').click();
  await allowPlan(page);
  await expect(goal).toHaveAttribute('data-goal-state', 'done', { timeout: 30_000 });
  await expect(taskRow(page, 'Second part again')).toContainText('Finished');
  await goal.locator('[data-testid^="goal-answer-toggle-"]').click();
  await expect(goal.locator('[data-testid^="goal-answer-g"]')).toContainText('Final answer after the pause');
  const resumed = usersOf(chatBodies(server).filter((body) => isLead(body)).at(-1));
  expect(resumed).toContain('1. "First part" (a copy of yourself): did not finish: all bots were paused.');
  expect(resumed).toContain('2. "Second part" (a copy of yourself): did not finish: all bots were paused.');
});

test('Quit in the icon\'s menu while a goal is going, with the window put away: the app ends through its ordinary shutdown and the goal is written down as interrupted by the app closing', async () => {
  const h = await launch({
    background: FAKE_TRAY,
    settings: { background: { keepRunning: true }, delegation: { parallelLocal: 2 } },
    bot: { lead: true, tools: LEAD_TOOLS },
    server: {
      script: [
        handOut([task('alpha', 'First part'), task('beta', 'Second part')]),
        { when: isTask('alpha'), text: 'Alpha report: the ledger is fine.' },
        { when: isTask('beta'), text: 'half way through beta', hang: 'mid-stream' },
      ],
    },
  });
  const { app, page, dir } = h;
  await waitForPicker(page, 'mock/mock-model');
  await startGoal(page);
  await allowPlan(page);
  await expect(taskRow(page, 'First part')).toHaveAttribute('data-task-state', 'done', { timeout: 20_000 });
  await expect(taskRow(page, 'Second part')).toHaveAttribute('data-task-state', 'running');

  // Closing the window does not end the goal: the app stays, and so does the work.
  await closeWindow(h);
  await expect.poll(() => windowVisible(h)).toBe(false);
  const going = JSON.parse(readFileSync(join(dir, 'goals', 'goals.json'), 'utf8')) as { goals: { state: string }[] };
  expect(going.goals[0]?.state).toBe('running');

  const gone = ended(app);
  await clickTray(app, 'quit').catch(() => undefined);
  await gone;

  const stored = JSON.parse(readFileSync(join(dir, 'goals', 'goals.json'), 'utf8')) as { goals: { state: string; note?: string; heldByPause?: boolean; tasks: { title: string; state: string }[] }[] };
  expect(stored.goals[0]).toMatchObject({ state: 'interrupted', note: 'The app was closed while this was being worked on. It did not finish.' });
  expect(stored.goals[0]?.heldByPause).toBeUndefined();
  expect(stored.goals[0]?.tasks.map((entry) => [entry.title, entry.state])).toEqual([
    ['First part', 'done'],
    ['Second part', 'interrupted'],
  ]);
  // The host had the time to write down how each run ended.
  await auditOnce(dir, (lines) => lines.some((line) => line.kind === 'fleet' && line.action === 'goal.end' && line.status === 'interrupted'), 'the goal ended as interrupted');
});
