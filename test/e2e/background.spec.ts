import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { closeCurrent, launch } from './harness';
import type { Harness } from './harness';
import { auditLines, openPlace, readSettings, send, stillFor, turnOver, waitForPicker } from './helpers';

// The electron package's main export is the path of the binary.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const electronPath = require('electron') as unknown as string;

test.afterEach(closeCurrent);

const TICK = { schedulerTickMs: 200 };
/** A stand-in for the notification area: the icon, its menu and the notifications are kept in memory. */
const FAKE_TRAY = { tray: 'fake' } as const;
const KEEP_RUNNING = { background: { keepRunning: true } };

interface Notice {
  kind: string;
  title: string;
  body: string;
  page: string | null;
}
interface TrayMenuEntry {
  type: string;
  action?: string;
  label?: string;
}
interface Hook {
  quit(): void;
  tray(): { facts: { pendingApprovals: number; paused: boolean }; menu: TrayMenuEntry[] } | null;
  clickTray(action: string): void;
  notices(): Notice[];
  clickNotice(index: number): void;
  sleepBlocked(): boolean;
  wakeSetFor(): number | null;
  wakeNow(): void;
  heldAwake(): boolean;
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

/** Closes the window the way its close button does. */
async function closeWindow(h: Pick<Harness, 'app' | 'page'>): Promise<void> {
  const win = await h.app.browserWindow(h.page);
  await win.evaluate((w) => (w as unknown as { close(): void }).close());
}

/** Resolves once the app's process has ended. */
function ended(app: ElectronApplication): Promise<void> {
  return new Promise((resolve) => {
    const child = app.process();
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('exit', () => resolve());
  });
}

function save(page: Page, routine: Record<string, unknown>): Promise<unknown> {
  return page.evaluate(`window.waivebot.routines.save(${JSON.stringify({ enabled: true, botId: 'assistant', rateCap: { maxRuns: 6, perMs: 3_600_000 }, tokenBudget: 200_000, heartbeat: false, ...routine })})`);
}
const history = (page: Page, id: string): Promise<{ status: string; lateByMs?: number }[]> => page.evaluate(`window.waivebot.routines.history(${JSON.stringify(id)}, 50)`) as Promise<{ status: string; lateByMs?: number }[]>;

test('closing the window with "keep running" on puts it away: the app goes on, a scheduled task still runs, opening it again shows the same page, and Quit ends it', async () => {
  const h = await launch({ background: FAKE_TRAY, settings: KEEP_RUNNING, hostOverrides: TICK, server: { script: [{ text: 'Checked while the window was closed.', repeat: 3 }] } });
  const { app, page, dir } = h;
  await waitForPicker(page, 'mock/mock-model');
  expect(await trayLabels(app)).toEqual(['Open waivebot', 'Approvals: nothing is waiting', 'Pause all bots', 'Quit waivebot']);
  // Something only this page holds: words typed and not sent.
  await page.getByTestId('chat-input').fill('half a thought, not sent yet');
  await save(page, { id: 'later', name: 'Runs with the window closed', trigger: { kind: 'once', at: new Date(Date.now() + 2500).toISOString() }, prompt: 'Look at the workspace folder and say in one line whether anything is new.' });

  await closeWindow(h);
  await expect.poll(() => windowVisible(h)).toBe(false);
  // Said once, the first time: the app has not gone, and how to make it go.
  await expect.poll(async () => (await notices(app)).map((n) => n.title)).toContain('waivebot is still running');
  expect((await notices(app))[0]!.body).toContain('To quit, use the menu of its icon');
  // The note that it was said is saved a moment after the notice goes out.
  await expect.poll(() => (readSettings(dir).background as { explainedTray?: boolean } | undefined)?.explainedTray).toBe(true);

  // Still working: the task comes due and runs with no window showing.
  await expect.poll(async () => (await history(page, 'later')).some((r) => r.status === 'success'), { timeout: 20_000 }).toBe(true);
  expect(await windowVisible(h)).toBe(false);
  // The owner is not looking, so they are told outside the window, in fixed words that name nothing.
  await expect.poll(async () => (await notices(app)).some((n) => n.kind === 'tasks')).toBe(true);
  const told = (await notices(app)).find((n) => n.kind === 'tasks')!;
  expect(told).toMatchObject({ title: 'waivebot: a task finished', page: 'routines' });
  expect(JSON.stringify(await notices(app))).not.toMatch(/Runs with the window closed|workspace folder|Checked while/);

  // Opening it from the icon's menu brings back the same window, as it was left.
  await clickTray(app, 'open');
  await expect.poll(() => windowVisible(h)).toBe(true);
  await expect(page.getByTestId('chat-input')).toHaveValue('half a thought, not sent yet');

  // Closing a second time explains nothing again.
  await closeWindow(h);
  await expect.poll(() => windowVisible(h)).toBe(false);
  expect((await notices(app)).filter((n) => n.title === 'waivebot is still running')).toHaveLength(1);

  // Quit really quits: the process ends, through the app's ordinary shutdown.
  const gone = ended(app);
  await clickTray(app, 'quit').catch(() => undefined);
  await gone;
});

test('on Windows the real notification area takes the icon, and closing the window leaves the app running by default', async () => {
  test.skip(process.platform !== 'win32', 'only Windows always has a notification area; elsewhere the stand-in is what is tested');
  // No setting at all: on Windows staying is the default.
  const h = await launch({ background: { tray: 'real' } });
  const { app, page } = h;
  await waitForPicker(page, 'mock/mock-model');
  expect(await app.evaluate(() => (globalThis as unknown as { __waivebotBackground: { trayReady(): boolean } }).__waivebotBackground.trayReady())).toBe(true);
  expect((await page.evaluate('window.waivebot.background.status()')) as object).toMatchObject({ trayAvailable: true, keepRunning: true, closeAction: 'hide', startWithSystem: { available: false } });
  await closeWindow(h);
  await expect.poll(() => windowVisible(h)).toBe(false);
  // Still there and still answering. The note that the explanation was shown is saved a moment after the window goes.
  await expect.poll(() => page.evaluate('window.waivebot.settings.get().then((s) => s.background.explainedTray)')).toBe(true);
});

test('on a Linux desktop that says it has a notification area, the real icon and its menu are made without error (it cannot be seen here)', async () => {
  test.skip(process.platform !== 'linux', 'the desktop is named through the environment, which only Linux reads');
  // The display is the test's own; the desktop's name and a session bus address are what the app looks for.
  // Nothing listens on that address, so no icon appears anywhere: what runs is the app's own code that draws
  // the icon, swaps it while paused and builds its menu, which no stand-in exercises.
  const h = await launch({ background: { tray: 'real' }, settings: { background: { keepRunning: true, paused: true } }, env: { XDG_CURRENT_DESKTOP: 'KDE', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/waivebot-test-no-such-bus' } });
  const { app, page } = h;
  await waitForPicker(page, 'mock/mock-model');
  const ready = (): Promise<boolean> => app.evaluate(() => (globalThis as unknown as { __waivebotBackground: { trayReady(): boolean } }).__waivebotBackground.trayReady());
  expect(await ready()).toBe(true);
  expect((await page.evaluate('window.waivebot.background.status()')) as object).toMatchObject({ trayAvailable: true, keepRunning: true, closeAction: 'hide' });
  // Resumed: the icon is redrawn in its ordinary colour and the menu rebuilt.
  await page.getByTestId('paused-resume').click();
  await expect(page.getByTestId('paused-notice')).toHaveCount(0);
  await closeWindow(h);
  await expect.poll(() => windowVisible(h)).toBe(false);
  // Switching "keep running" off takes the icon away and brings the window back: nothing is left hidden with no way to it.
  await page.evaluate('window.waivebot.settings.get().then((s) => window.waivebot.settings.set({ ...s, background: { ...s.background, keepRunning: false } }))');
  await expect.poll(ready).toBe(false);
  await expect.poll(() => windowVisible(h)).toBe(true);
});

test('with no notification area the app quits when its window closes, and Settings says so', async () => {
  const h = await launch({ background: { tray: 'none' }, settings: KEEP_RUNNING });
  const { app, page } = h;
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('open-settings').click();
  const section = page.getByTestId('settings-background');
  await expect(section.getByTestId('bg-keep-running')).toBeDisabled();
  await expect(section.getByTestId('bg-keep-running')).not.toBeChecked();
  await expect(section.getByTestId('bg-keep-running-hint')).toContainText('the app quits when its window is closed');
  // A run from a checkout cannot be started by Windows: the switch is there, cannot be pressed, and says why.
  await expect(section.getByTestId('bg-start-with-system')).toBeDisabled();
  await expect(section.getByTestId('bg-start-with-system-hint')).toContainText(process.platform === 'win32' ? 'Not available in a development run' : 'installed Windows app only');

  const gone = ended(app);
  await closeWindow(h).catch(() => undefined);
  await gone;
});

test('starting the app a second time shows the window of the one already running', async () => {
  const h = await launch({ background: FAKE_TRAY, settings: KEEP_RUNNING });
  await waitForPicker(h.page, 'mock/mock-model');
  await closeWindow(h);
  await expect.poll(() => windowVisible(h)).toBe(false);

  // The same profile, so the same lock: the second start finds the first, hands over and ends.
  const second = spawn(electronPath, ['out/main/index.js', '--no-sandbox'], {
    env: { ...process.env, WAIVEBOT_USER_DATA: h.dir, WAIVEBOT_TEST_INSECURE_VAULT: '1', WAIVEBOT_TEST_BACKGROUND: JSON.stringify(FAKE_TRAY) },
    stdio: 'ignore',
  });
  const code = await new Promise<number | null>((resolve) => second.once('exit', (exit) => resolve(exit)));
  expect(code).toBe(0);
  await expect.poll(() => windowVisible(h)).toBe(true);
  // One app, one window: the second start made nothing of its own.
  expect(await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.getTitle().toLowerCase().includes('waivebot')).length)).toBe(1);
});

test('--hidden starts in the notification area with no window showing; the menu opens the page that was asked for', async () => {
  const h = await launch({ background: FAKE_TRAY, settings: KEEP_RUNNING, args: ['--hidden'] });
  const { app, page } = h;
  await waitForPicker(page, 'mock/mock-model');
  // Long enough for a window that was going to show itself to have done so.
  await stillFor(page, 800);
  expect(await windowVisible(h)).toBe(false);
  expect(await trayLabels(app)).not.toBeNull();

  await clickTray(app, 'approvals');
  await expect.poll(() => windowVisible(h)).toBe(true);
  await expect(page.getByTestId('approvals-view')).toBeVisible();
});

test('--hidden without a notification area shows the window: an app nobody can reach is worse than a window nobody asked for', async () => {
  const h = await launch({ background: { tray: 'none' }, settings: KEEP_RUNNING, args: ['--hidden'] });
  await waitForPicker(h.page, 'mock/mock-model');
  await expect.poll(() => windowVisible(h)).toBe(true);
});

test('a request that waits while the window is away: counted in the menu, announced once in fixed words, and a click opens Approvals', async () => {
  const SECRET_WORDS = 'Quarterly figures for the board';
  const h = await launch({
    background: FAKE_TRAY,
    settings: KEEP_RUNNING,
    hostOverrides: TICK,
    server: {
      script: [
        { when: (b) => !JSON.stringify(b).includes('"role":"tool"'), toolCalls: [{ name: 'write_file', args: { path: 'figures.txt', content: SECRET_WORDS } }] },
        { text: 'Saving the figures is waiting for your approval.', repeat: 3 },
      ],
    },
  });
  const { app, page } = h;
  await waitForPicker(page, 'mock/mock-model');
  await closeWindow(h);
  await expect.poll(() => windowVisible(h)).toBe(false);
  await save(page, { id: 'figures', name: 'Figures for the board', trigger: { kind: 'once', at: new Date(Date.now() + 500).toISOString() }, prompt: 'Write the quarterly figures into figures.txt in the workspace folder.' });

  await expect.poll(async () => (await trayLabels(app))?.[1], { timeout: 20_000 }).toBe('Approvals: 1 request is waiting');
  await expect.poll(async () => (await notices(app)).some((n) => n.kind === 'approvals'), { timeout: 10_000 }).toBe(true);
  const all = await notices(app);
  const asked = all.filter((n) => n.kind === 'approvals');
  expect(asked).toHaveLength(1);
  expect(asked[0]).toEqual({ kind: 'approvals', title: 'waivebot needs your answer', body: '1 request is waiting on the Approvals page. Nothing is done until you answer.', page: 'approvals' });
  // Nothing of the request, the task or the file is in anything shown outside the window.
  expect(JSON.stringify(all)).not.toMatch(/figures|Figures|board|write_file|Quarterly/);

  await app.evaluate((_electron, index) => (globalThis as unknown as WithHook).__waivebotBackground.clickNotice(index), all.indexOf(asked[0]!));
  await expect.poll(() => windowVisible(h)).toBe(true);
  await expect(page.getByTestId('approvals-view')).toBeVisible();
  await expect(page.getByTestId('approval-item').first().getByTestId('approval-payload')).toContainText(SECRET_WORDS);
});

test('a notification kind that is switched off is not shown', async () => {
  const h = await launch({ background: FAKE_TRAY, settings: { background: { keepRunning: true, explainedTray: true, notifications: { approvals: true, tasks: false, safety: true } } }, hostOverrides: TICK, server: { script: [{ text: 'Nothing new.', repeat: 3 }] } });
  const { app, page } = h;
  await waitForPicker(page, 'mock/mock-model');
  await closeWindow(h);
  await expect.poll(() => windowVisible(h)).toBe(false);
  await save(page, { id: 'quiet', name: 'Quiet one', trigger: { kind: 'once', at: new Date(Date.now() + 500).toISOString() }, prompt: 'Look at the workspace folder and say in one line whether anything is new.' });
  await expect.poll(async () => (await history(page, 'quiet')).some((r) => r.status === 'success'), { timeout: 20_000 }).toBe(true);
  // Longer than the short wait a test build groups notifications over.
  await stillFor(page, 1200);
  expect(await notices(app)).toEqual([]);
});

test('"Pause all bots" from the icon\'s menu stops the bots and says so in the window; Resume lets them work again', async () => {
  const h = await launch({ background: FAKE_TRAY, settings: KEEP_RUNNING, server: { script: [{ text: 'Back at work.', repeat: 3 }] } });
  const { app, page, dir, server } = h;
  await waitForPicker(page, 'mock/mock-model');

  await clickTray(app, 'pause');
  await expect(page.getByTestId('paused-notice')).toContainText('All bots are paused');
  await expect.poll(async () => (await trayLabels(app))?.[2]).toBe('Resume all bots');
  expect((readSettings(dir).background as { paused: boolean }).paused).toBe(true);
  expect((await page.evaluate('window.waivebot.routines.status()')) as object).toMatchObject({ available: false, reason: expect.stringContaining('All bots are paused') });

  // Nothing reaches a model while paused, and the chat says why in plain words.
  const before = server.requests.filter((r) => r.path.endsWith('/chat/completions')).length;
  await send(page, 'Are you there?');
  await turnOver(page);
  await expect(page.getByTestId('paused-text')).toContainText('All bots are paused, so this was not continued');
  expect(server.requests.filter((r) => r.path.endsWith('/chat/completions'))).toHaveLength(before);
  // Recorded as the owner's pause, never as a limit that was reached, and not announced as a safety stop.
  await expect.poll(() => auditLines(dir).some((line) => line.kind === 'budget' && line.status === 'paused-by-owner')).toBe(true);
  await openPlace(page, 'activity');
  await expect(page.getByTestId('activity-view')).toContainText('stopped because all bots are paused');
  expect((await notices(app)).filter((n) => n.kind === 'safety')).toEqual([]);

  await page.getByTestId('paused-resume').click();
  await expect(page.getByTestId('paused-notice')).toHaveCount(0);
  await expect.poll(async () => (await trayLabels(app))?.[2]).toBe('Pause all bots');
  await openPlace(page, 'chat');
  await send(page, 'And now?');
  await expect(page.getByTestId('message-assistant').last()).toContainText('Back at work.');
});

test('a time that passed while the app was not running is made up once, and the Activity page says when it was due', async () => {
  const h = await launch({ hostOverrides: TICK, server: { script: [{ text: 'Done, a little late.', repeat: 3 }] } });
  const { page, dir } = h;
  await waitForPicker(page, 'mock/mock-model');
  const due = new Date(Date.now() - 45 * 60_000);
  await save(page, { id: 'late', name: 'Morning check', trigger: { kind: 'once', at: due.toISOString() }, prompt: 'Look at the workspace folder and say in one line whether anything is new.' });
  await expect.poll(async () => (await history(page, 'late')).some((r) => r.status === 'success'), { timeout: 20_000 }).toBe(true);
  const runs = await history(page, 'late');
  expect(runs).toHaveLength(1);
  expect(runs[0]!.lateByMs).toBeGreaterThan(44 * 60_000);
  await expect.poll(() => auditLines(dir).some((line) => line.kind === 'schedule' && line.status === 'ran-late' && String(line.detail).includes(due.toISOString()))).toBe(true);
  await openPlace(page, 'activity');
  await expect(page.getByTestId('activity-view')).toContainText(/Morning check.* ran late: was due at /);

  // A task that may not run late, and one that is later than its own limit: neither runs; both are recorded as missed.
  await save(page, { id: 'never-late', name: 'Never late', trigger: { kind: 'once', at: due.toISOString() }, prompt: 'Look at the workspace folder and say in one line whether anything is new.', catchUp: { enabled: false, maxLateMinutes: 1440 } });
  await save(page, { id: 'too-late', name: 'Too late', trigger: { kind: 'once', at: due.toISOString() }, prompt: 'Look at the workspace folder and say in one line whether anything is new.', catchUp: { enabled: true, maxLateMinutes: 30 } });
  await expect.poll(async () => (await history(page, 'never-late')).map((r) => r.status), { timeout: 20_000 }).toEqual(['missed']);
  await expect.poll(async () => (await history(page, 'too-late')).map((r) => r.status), { timeout: 20_000 }).toEqual(['missed']);
});

test('with the installed app\'s window: no developer tools, no reload, by menu, by key or by code', async () => {
  const h = await launch({ background: { tray: 'none', packagedUi: true } });
  const { app, page } = h;
  await waitForPicker(page, 'mock/mock-model');
  const roles = await app.evaluate(({ Menu }) => {
    const walk = (items: Electron.MenuItem[]): string[] => items.flatMap((item) => [String(item.role ?? '').toLowerCase(), ...(item.submenu ? walk(item.submenu.items) : [])]);
    return walk(Menu.getApplicationMenu()?.items ?? []);
  });
  expect(roles).toContain('quit');
  for (const role of ['reload', 'forcereload', 'toggledevtools']) expect(roles).not.toContain(role);

  const win = await app.browserWindow(page);
  const devToolsOpen = (): Promise<boolean> => win.evaluate((w) => (w as unknown as { webContents: { isDevToolsOpened(): boolean } }).webContents.isDevToolsOpened());
  // A mark on the page that a reload would wipe.
  await page.evaluate('window.__mark = 1');
  await page.getByTestId('chat-input').click();
  for (const keys of ['F12', 'Control+Shift+I', 'Control+R', 'Control+Shift+R', 'F5']) await page.keyboard.press(keys);
  // The presses above reach the page only: a key sent through the debugging protocol never passes the window's
  // menu. These are the same keys as the window itself receives them from the keyboard, which is the route that
  // reloads an unlocked window (the next test shows that it does).
  await win.evaluate((w) => {
    const contents = (w as unknown as { webContents: { sendInputEvent(event: { type: string; keyCode: string; modifiers?: string[] }): void } }).webContents;
    for (const [keyCode, modifiers] of [['F12', []], ['I', ['control', 'shift']], ['R', ['control']], ['F5', []]] as const) {
      contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers: [...modifiers] });
      contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers: [...modifiers] });
    }
  });
  await win.evaluate((w) => (w as unknown as { webContents: { openDevTools(): void } }).webContents.openDevTools());
  // Long enough for developer tools or a reload that were going to happen to have happened.
  await stillFor(page, 700);
  expect(await devToolsOpen()).toBe(false);
  expect(await page.evaluate('window.__mark')).toBe(1);
});

test('in a development run the developer items stay: the menu has Reload and the developer tools', async () => {
  const h = await launch();
  await waitForPicker(h.page, 'mock/mock-model');
  const roles = await h.app.evaluate(({ Menu }) => {
    const walk = (items: Electron.MenuItem[]): string[] => items.flatMap((item) => [String(item.role ?? '').toLowerCase(), ...(item.submenu ? walk(item.submenu.items) : [])]);
    return walk(Menu.getApplicationMenu()?.items ?? []);
  });
  for (const role of ['reload', 'toggledevtools']) expect(roles).toContain(role);
  // And the key does what the installed app's window refuses to do: this is what shows that the test above
  // presses keys the app really acts on.
  const win = await h.app.browserWindow(h.page);
  await h.page.evaluate('window.__mark = 1');
  await win.evaluate((w) => {
    const contents = (w as unknown as { webContents: { sendInputEvent(event: { type: string; keyCode: string; modifiers?: string[] }): void } }).webContents;
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'R', modifiers: ['control'] });
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'R', modifiers: ['control'] });
  });
  await expect.poll(() => h.page.evaluate('window.__mark').catch(() => 1), { timeout: 10_000 }).toBeUndefined();
});

test('the computer is kept awake only while a task is really running, and only when that is switched on', async () => {
  const h = await launch({ background: FAKE_TRAY, settings: { background: { preventSleep: true } }, server: { chunkDelayMs: 150, script: [{ text: 'One two three four five six seven eight nine ten eleven twelve.', repeat: 2 }] } });
  const { app, page } = h;
  await waitForPicker(page, 'mock/mock-model');
  const blocked = (): Promise<boolean> => app.evaluate(() => (globalThis as unknown as WithHook).__waivebotBackground.sleepBlocked());
  expect(await blocked()).toBe(false);
  await send(page, 'Count slowly.');
  await expect.poll(blocked, { timeout: 10_000 }).toBe(true);
  await turnOver(page, 30_000);
  // Let go as soon as nothing runs.
  await expect.poll(blocked, { timeout: 10_000 }).toBe(false);

  // Switched off: the same work keeps nothing awake.
  await page.getByTestId('open-settings').click();
  await page.getByTestId('bg-prevent-sleep').click();
  await expect(page.getByTestId('bg-prevent-sleep')).not.toBeChecked();
  await page.getByTestId('close-settings').click();
  await send(page, 'Count again.');
  // Looked at for as long as the turn runs, not once after a length of time: with the setting on, the first
  // half of this test saw the computer kept awake somewhere in this same span.
  await expect(page.getByTestId('stop-button')).toBeVisible();
  const looks: boolean[] = [];
  do {
    looks.push(await blocked());
    await page.waitForTimeout(50);
  } while ((await page.getByTestId('stop-button').count()) > 0);
  looks.push(await blocked());
  expect(looks).not.toContain(true);
  await turnOver(page, 30_000);
});

test('a task can wake the computer: ticked on its form, an alarm is set for it, the computer is kept awake while it works, and nothing is set once it is switched off', async () => {
  const h = await launch({ background: { ...FAKE_TRAY, wake: 'fake' }, hostOverrides: TICK, server: { chunkDelayMs: 100, script: [{ text: 'Nothing new in the folder this morning, as far as I can see.', repeat: 2 }] } });
  const { app, page } = h;
  await waitForPicker(page, 'mock/mock-model');
  const setFor = (): Promise<number | null> => app.evaluate(() => (globalThis as unknown as WithHook).__waivebotBackground.wakeSetFor());
  const held = (): Promise<boolean> => app.evaluate(() => (globalThis as unknown as WithHook).__waivebotBackground.heldAwake());
  // A task without the tick sets nothing, although it is the first one due.
  await save(page, { id: 'plain', name: 'Stays asleep', trigger: { kind: 'once', at: new Date(Date.now() + 3_600_000).toISOString() }, prompt: 'Look at the workspace folder and say in one line whether anything is new.' });
  expect(await setFor()).toBeNull();

  await openPlace(page, 'routines');
  await page.getByTestId('routine-new').click();
  await page.getByTestId('routine-name').fill('Before anyone is up');
  await page.getByTestId('routine-prompt').fill('Look at the workspace folder and say in one line whether anything is new.');
  await page.getByTestId('routine-when').selectOption('cron');
  // Six hours from now, whatever the time is when this runs.
  await page.getByTestId('routine-cron').fill(`0 ${String((new Date().getHours() + 6) % 24)} * * *`);
  await expect(page.getByTestId('routine-wake')).not.toBeChecked();
  await page.getByTestId('routine-wake').check();
  await expect(page.getByTestId('routine-wake-what')).toContainText('switched off stays off');
  await page.getByTestId('routine-save').click();
  const row = page.getByTestId('routine-row').filter({ hasText: 'Before anyone is up' });
  await expect(row.getByTestId('routine-wakes')).toHaveText(' · wakes this computer');
  await expect.poll(setFor).not.toBeNull();
  expect(new Date((await setFor())!).getMinutes()).toBe(0);
  expect(await held()).toBe(false);

  // One that is due in a moment: too near for an alarm, but the computer is not to fall asleep over it.
  await save(page, { id: 'soon', name: 'Due soon', wakeComputer: true, trigger: { kind: 'once', at: new Date(Date.now() + 1500).toISOString() }, prompt: 'Look at the workspace folder and say in one line whether anything is new.' });
  await expect.poll(held).toBe(true);
  await expect.poll(async () => (await history(page, 'soon')).some((r) => r.status === 'success'), { timeout: 20_000 }).toBe(true);
  // It has had its turn: the alarm is for the other one again, and stays there through an edit that leaves the tick alone.
  await expect.poll(setFor).not.toBeNull();

  // The alarm goes off: awake.
  await app.evaluate(() => (globalThis as unknown as WithHook).__waivebotBackground.wakeNow());
  await expect.poll(setFor).toBeNull();
  expect(await held()).toBe(true);

  await row.getByTestId('routine-enabled').click();
  await expect(row.getByTestId('routine-enabled')).not.toBeChecked();
  expect(await setFor()).toBeNull();
  await row.getByTestId('routine-enabled').click();
  await expect.poll(setFor).not.toBeNull();
  // With every bot paused nothing would run, so nothing is woken for.
  await clickTray(app, 'pause');
  await expect.poll(setFor).toBeNull();
  await clickTray(app, 'resume');
  await expect.poll(setFor).not.toBeNull();
});
