import { existsSync } from 'node:fs';
import { app, Menu, nativeImage, Notification, powerSaveBlocker, Tray } from 'electron';
import type { BrowserWindow, MenuItemConstructorOptions } from 'electron';
import type { ApprovalItem } from '../../shared/approvals';
import type { AuditEntry } from '../../shared/audit';
import { BACKGROUND_TEXTS, keepRunningWanted } from '../../shared/background';
import type { BackgroundPage, BackgroundStatus, WakeStatus } from '../../shared/background';
import { IPC } from '../../shared/ipc';
import type { RoutineRun } from '../../shared/routines';
import type { RunSummary } from '../../shared/runs';
import type { Settings } from '../../shared/settings';
import { appMenuTemplate } from './appMenu';
import { closeDecision, startsHidden, trayAvailability } from './closeBehaviour';
import { loginItemPlan } from './loginItem';
import { createNotifier, noticeOfAudit, taskOutcomeOfRun } from './notifications';
import type { Notifier, OsNotice } from './notifications';
import { createSleepGuard } from './sleepGuard';
import { trayIconBitmap } from './trayIcon';
import { trayMenuModel, trayTooltip } from './trayMenu';
import { createWaker } from './waker';
import type { WakeAlarmEvents } from './waker';
import { readWinWakePolicy, startWinAlarm } from './winWake';
import type { TrayAction, TrayFacts, TrayMenuEntry } from './trayMenu';

/** The id Windows files the app's notifications and its start-up entry under. The same as the installer's appId. */
export const APP_USER_MODEL_ID = 'com.waivebot.app';

/** Something that stands where the icon in the notification area would be. */
interface TraySeam {
  update(facts: TrayFacts, menu: TrayMenuEntry[]): void;
  destroy(): void;
}

export interface BackgroundServiceOptions {
  settings(): Settings;
  /** Main is the only writer of settings. */
  updateSettings(change: (current: Settings) => Settings): Promise<Settings>;
  /** The app's own window, or null when there is none. */
  window(): BrowserWindow | null;
  /** Makes the app's own window when there is none. */
  openWindow(): BrowserWindow;
  /** Requests waiting for the owner's answer right now. */
  pendingApprovals(): number;
  /** Really quits, through the app's ordinary shutdown. */
  quit(): void;
  /** True once the owner chose Quit (or the system is ending the app). */
  quitting(): boolean;
  /** The command line this process was started with. */
  argv: readonly string[];
  /** The helper program that can wake a sleeping computer, where there is one (Windows). */
  wakeHelper?: string;
  /** When the next task is due that the computer is to be woken for, as the scheduler has it now. ISO 8601. */
  nextWake(): Promise<string | undefined>;
  /** The computer is awake for a task: the scheduler looks now. */
  woken(): void;
  /**
   * Test builds only. 'none': behave as a computer with no notification
   * area. 'fake': keep the icon and its menu in memory instead of showing
   * them, so a test can read and click them. 'real': the computer's own
   * notification area. In all three, notifications are kept in memory and
   * never shown. `wake: 'fake'`: an alarm that a test sets off, in place of the system's.
   */
  test?: { tray: 'none' | 'fake' | 'real'; packagedUi?: boolean; wake?: 'fake' };
  log(message: string, err?: unknown): void;
}

export interface BackgroundService {
  /** Whether this start shows no window (`--hidden`, and an icon to come back through). */
  startsHidden(): boolean;
  /** Whether the app goes on when its window is closed, as things stand. */
  staysWithoutWindow(): boolean;
  /** Attach to a window the app has just made: closing it hides it when the app is to stay. */
  watchWindow(win: BrowserWindow): void;
  /** Brings the window back (making it if needed) and, when given, opens a page in it. */
  showWindow(page?: BackgroundPage): void;
  /** The page a click asked for before the window could be told. Asked for once by the page as it starts. */
  takePendingPage(): BackgroundPage | null;
  onApprovalsChanged(items: readonly ApprovalItem[]): void;
  onRoutineRunFinished(run: RoutineRun): void;
  onAudit(entry: Pick<AuditEntry, 'kind' | 'action' | 'status'>): void;
  onRuns(runs: readonly RunSummary[]): void;
  onSettingsChanged(): void;
  /** The scheduled tasks changed, one of them has run, or there is an agent host again: which is the next to wake for? */
  onRoutinesChanged(): void;
  status(): BackgroundStatus;
  /** The same, after another look at what the power plan allows. */
  statusNow(): Promise<BackgroundStatus>;
  dispose(): void;
}

const isWaiting = (item: Pick<ApprovalItem, 'state'>): boolean => item.state === 'pending' || item.state === 'queued';

function trayImage(paused: boolean): Electron.NativeImage {
  const image = nativeImage.createFromBitmap(trayIconBitmap(16, paused), { width: 16, height: 16, scaleFactor: 1 });
  for (const scale of [2, 3]) image.addRepresentation({ scaleFactor: scale, width: 16 * scale, height: 16 * scale, buffer: trayIconBitmap(16 * scale, paused) });
  return image;
}

function realTray(onAction: (action: TrayAction) => void): TraySeam {
  const tray = new Tray(trayImage(false));
  let paused = false;
  // A click on the icon itself opens the window; the menu is for the rest.
  tray.on('click', () => onAction('open'));
  return {
    update(facts, menu) {
      if (facts.paused !== paused) {
        paused = facts.paused;
        tray.setImage(trayImage(paused));
      }
      tray.setToolTip(trayTooltip(facts));
      const template: MenuItemConstructorOptions[] = menu.map((entry) => (entry.type === 'separator' ? { type: 'separator' } : { label: entry.label, click: () => onAction(entry.action) }));
      tray.setContextMenu(Menu.buildFromTemplate(template));
    },
    destroy() {
      if (!tray.isDestroyed()) tray.destroy();
    },
  };
}

/**
 * Everything about running without a window that needs Electron: the icon
 * in the notification area and its menu, hiding instead of closing,
 * `--hidden`, the entry that starts the app with Windows, the system's
 * notifications and keeping the computer awake. The rules themselves are in
 * the files beside this one, where they are tested without Electron; this
 * file only connects them.
 */
export function createBackgroundService(options: BackgroundServiceOptions): BackgroundService {
  const { log } = options;
  const fake = options.test?.tray === 'fake';
  const availability = options.test?.tray === 'none' ? { available: false, reason: BACKGROUND_TEXTS.noTray } : fake ? { available: true } : trayAvailability(process.platform, process.env);
  let trayFailed = false;
  let tray: TraySeam | null = null;
  let pending = options.pendingApprovals();
  let pendingPage: BackgroundPage | null = null;
  /** Notifications the system is showing, kept so they are not collected while a click can still arrive. */
  const live = new Set<Notification>();
  /** Test builds only: what would have been shown. */
  const recorded: { notice: OsNotice; click(): void }[] = [];
  let fakeTray: { facts: TrayFacts; menu: TrayMenuEntry[] } | null = null;

  const background = (): Settings['background'] => options.settings().background;
  const facts = (): TrayFacts => ({ pendingApprovals: pending, paused: background().paused });
  const keepRunning = (): boolean => keepRunningWanted(background(), process.platform);
  const closeFacts = (): { quitting: boolean; keepRunning: boolean; trayReady: boolean } => ({ quitting: options.quitting(), keepRunning: keepRunning(), trayReady: tray !== null });

  const setPaused = (paused: boolean): void => {
    void options.updateSettings((current) => ({ ...current, background: { ...current.background, paused } })).catch((err: unknown) => log('the pause switch could not be saved', err));
  };

  const act = (action: TrayAction): void => {
    if (action === 'open') showWindow();
    else if (action === 'approvals') showWindow('approvals');
    else if (action === 'pause') setPaused(true);
    else if (action === 'resume') setPaused(false);
    else options.quit();
  };

  /** The icon is there exactly while the app is set to stay and this computer can show one. */
  const syncTray = (): void => {
    const wanted = availability.available && !trayFailed && keepRunning() && !options.quitting();
    if (wanted && tray === null) {
      try {
        tray = fake
          ? {
              update: (f, menu) => void (fakeTray = { facts: f, menu }),
              destroy: () => void (fakeTray = null),
            }
          : realTray(act);
      } catch (err) {
        // No icon means no hiding: the app then quits with its window, and Settings says why.
        trayFailed = true;
        tray = null;
        log('no icon could be put in the notification area', err);
      }
    } else if (!wanted && tray !== null) {
      tray.destroy();
      tray = null;
      // Nothing to come back through any more: a window that was put away is brought back.
      const win = options.window();
      if (!options.quitting() && win !== null && !win.isDestroyed() && !win.isVisible()) win.show();
    }
    tray?.update(facts(), trayMenuModel(facts()));
  };

  const showNotice = (notice: OsNotice): void => {
    const click = (): void => showWindow(notice.page ?? undefined);
    if (options.test !== undefined) {
      recorded.push({ notice, click });
      if (recorded.length > 200) recorded.shift();
      return;
    }
    if (!Notification.isSupported()) return;
    const shown = new Notification({ title: notice.title, body: notice.body });
    live.add(shown);
    const forget = (): void => void live.delete(shown);
    shown.on('click', () => {
      forget();
      click();
    });
    shown.on('close', forget);
    shown.on('failed', forget);
    shown.show();
    // The system keeps its own list; ours only has to outlive a click.
    if (live.size > 20) live.delete(live.values().next().value as Notification);
  };

  const notifier: Notifier = createNotifier({
    now: () => Date.now(),
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout) },
    show: showNotice,
    enabled: (kind) => background().notifications[kind],
    watching: () => {
      const win = options.window();
      return win !== null && !win.isDestroyed() && win.isVisible() && win.isFocused();
    },
    pendingApprovals: () => pending,
    // A test waits for a notification; it should not have to wait four seconds for each.
    ...(options.test !== undefined ? { groupMs: 300 } : {}),
  });

  const blocker = { start: (): number => powerSaveBlocker.start('prevent-app-suspension'), stop: (id: number): void => void powerSaveBlocker.stop(id) };
  const sleep = createSleepGuard({ wanted: () => background().preventSleep, blocker, log });

  // Waking the computer for a scheduled task. The scheduler knows when; what is asked of it is asked again after
  // every change, and only the newest answer counts.
  const wakeHelper = options.wakeHelper !== undefined && existsSync(options.wakeHelper) ? options.wakeHelper : null;
  let wake: WakeStatus = { available: wakeHelper !== null || options.test?.wake === 'fake' };
  /** Test builds only: the alarm that was set last. */
  let fakeAlarm: WakeAlarmEvents | null = null;
  const waker = createWaker({
    start(at, on) {
      if (wakeHelper !== null && options.test?.wake !== 'fake') return startWinAlarm(wakeHelper, at, on, log);
      fakeAlarm = on;
      return { stop: () => void (fakeAlarm = null) };
    },
    blocker,
    now: () => Date.now(),
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout) },
    woken: () => options.woken(),
    log,
  });
  let wakeAsked = 0;
  const lookForWake = (): void => {
    if (!wake.available) return;
    const mine = (wakeAsked += 1);
    if (background().paused) return waker.next(null);
    options.nextWake().then(
      (at) => {
        if (mine === wakeAsked) waker.next(at === undefined ? null : Date.parse(at));
      },
      // No agent host just now: what is set stays, and it is asked again when there is one.
      () => undefined,
    );
  };
  const lookAtPowerPlan = async (): Promise<void> => {
    if (wakeHelper !== null) wake = { available: true, ...(await readWinWakePolicy(wakeHelper, 3000)) };
  };

  const loginPlan = (): ReturnType<typeof loginItemPlan> => loginItemPlan({ platform: process.platform, isPackaged: app.isPackaged, execPath: process.execPath, wanted: background().startWithSystem });

  /** Windows is told what the switch says, each time it could have changed. Telling it the same thing again changes nothing. */
  const syncLoginItem = (): void => {
    const plan = loginPlan();
    if (!plan.available) return;
    try {
      const { openAtLogin } = app.getLoginItemSettings({ path: plan.settings.path, args: plan.settings.args });
      if (openAtLogin !== plan.settings.openAtLogin) app.setLoginItemSettings(plan.settings);
    } catch (err) {
      log('starting with Windows could not be switched', err);
    }
  };

  function showWindow(page?: BackgroundPage): void {
    if (options.quitting()) return;
    let win = options.window();
    if (win === null || win.isDestroyed()) win = options.openWindow();
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
    if (page === undefined) return;
    // Kept as well as sent: a window that is still loading has nobody listening yet and asks for it when it is up.
    pendingPage = page;
    if (!win.webContents.isLoading()) win.webContents.send(IPC.backgroundNavigate, page);
  }

  /** Said once, the first time the window is put away: the app has not gone, and this is how to make it go. */
  const explainOnce = (): void => {
    if (background().explainedTray) return;
    showNotice({ kind: 'info', title: BACKGROUND_TEXTS.stillRunningTitle, body: BACKGROUND_TEXTS.stillRunningBody, page: null });
    void options.updateSettings((current) => ({ ...current, background: { ...current.background, explainedTray: true } })).catch((err: unknown) => log('could not note that the notification-area hint was shown', err));
  };

  // Windows shows the app's own name on its notifications only when it knows which app is asking. A development
  // run has no installed shortcut to be known by, so there the program's path is the id, as Electron recommends.
  if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? APP_USER_MODEL_ID : process.execPath);
  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenuTemplate({ packaged: app.isPackaged || options.test?.packagedUi === true, platform: process.platform }) as MenuItemConstructorOptions[]));
  syncTray();
  syncLoginItem();

  if (options.test !== undefined) {
    // What a test may read and press. Only in a test build that asked for it; a packaged app never has it.
    (globalThis as { __waivebotBackground?: unknown }).__waivebotBackground = {
      quit: () => options.quit(),
      tray: () => fakeTray,
      trayReady: () => tray !== null,
      clickTray: (action: TrayAction) => act(action),
      notices: () => recorded.map((entry) => entry.notice),
      clickNotice: (index: number) => recorded[index]?.click(),
      sleepBlocked: () => sleep.active(),
      wakeSetFor: () => waker.setFor(),
      wakeNow: () => fakeAlarm?.due(),
      heldAwake: () => waker.holding(),
      status: () => service.status(),
    };
  }

  const service: BackgroundService = {
    startsHidden: () => startsHidden(options.argv, closeFacts()),
    staysWithoutWindow: () => closeDecision(closeFacts()) === 'hide',
    watchWindow(win) {
      win.on('close', (event) => {
        if (closeDecision(closeFacts()) !== 'hide') return;
        event.preventDefault();
        win.hide();
        explainOnce();
      });
    },
    showWindow,
    takePendingPage() {
      const page = pendingPage;
      pendingPage = null;
      return page;
    },
    onApprovalsChanged(items) {
      const now = items.filter(isWaiting).length;
      const more = now > pending;
      pending = now;
      tray?.update(facts(), trayMenuModel(facts()));
      if (more) notifier.approvalWaiting();
    },
    onRoutineRunFinished(run) {
      lookForWake();
      if (run.reminder !== undefined && run.status === 'success') return notifier.reminderDue();
      const outcome = taskOutcomeOfRun(run.status);
      if (outcome !== null) notifier.taskEnded('scheduled', outcome);
    },
    onAudit(entry) {
      const found = noticeOfAudit(entry);
      if (found === null) return;
      if (found.kind === 'safety') notifier.safetyStop();
      else notifier.taskEnded(found.source, found.outcome);
    },
    onRuns(runs) {
      sleep.onRuns(runs);
      waker.onRuns(runs);
      // A task that has begun has given up its time, and another may be next while it works or waits for an answer.
      if (waker.passed()) lookForWake();
    },
    onRoutinesChanged: lookForWake,
    onSettingsChanged() {
      syncTray();
      syncLoginItem();
      sleep.onSettingsChanged();
      // After whoever else is told, the agent host among them: right after "Resume" it would still say "paused".
      setImmediate(lookForWake);
    },
    status() {
      const trayAvailable = availability.available && !trayFailed;
      const plan = loginPlan();
      return {
        trayAvailable,
        ...(trayAvailable ? {} : { trayReason: availability.reason ?? BACKGROUND_TEXTS.noTray }),
        keepRunning: keepRunning(),
        closeAction: keepRunning() && trayAvailable ? 'hide' : 'quit',
        startWithSystem: plan.available ? { available: true } : { available: false, reason: plan.reason },
        wake,
        notificationsSupported: options.test !== undefined || Notification.isSupported(),
      };
    },
    async statusNow() {
      await lookAtPowerPlan();
      return service.status();
    },
    dispose() {
      notifier.dispose();
      sleep.release();
      waker.dispose();
      tray?.destroy();
      tray = null;
      live.clear();
    },
  };
  return service;
}
