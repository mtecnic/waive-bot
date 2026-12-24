import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAUSED_LIMIT } from '../../../src/agent-host/budgets/meter';
import { appMenuTemplate, DEVELOPER_ROLES, isDeveloperShortcut, rolesIn } from '../../../src/main/background/appMenu';
import { closeDecision, HIDDEN_ARG, startsHidden, staysWithoutWindow, trayAvailability } from '../../../src/main/background/closeBehaviour';
import { loginItemPlan } from '../../../src/main/background/loginItem';
import { createSleepGuard, someTaskWorking } from '../../../src/main/background/sleepGuard';
import { trayIconBitmap } from '../../../src/main/background/trayIcon';
import { approvalsLine, trayMenuModel, trayTooltip } from '../../../src/main/background/trayMenu';
import { readTestOverrides } from '../../../src/main/testOverrides';
import { backgroundCopy, closeHint } from '../../../src/renderer/src/features/background/copy';
import { describeEntry } from '../../../src/renderer/src/features/activity/describe';
import { BACKGROUND_TEXTS, BackgroundSettings, keepRunningWanted } from '../../../src/shared/background';
import { DISCORD_OWNER_NEEDS } from '../../../src/shared/discordOwner';
import { Settings, SETTINGS_VERSION } from '../../../src/shared/settings';

describe('the settings for running without a window', () => {
  it('default to: stay on Windows, start with nothing, notify about everything, never keep the computer awake, not paused, carry on by itself', () => {
    const background = BackgroundSettings.parse({});
    expect(background).toEqual({ startWithSystem: false, preventSleep: false, paused: false, carryOn: true, explainedTray: false, notifications: { approvals: true, reminders: true, tasks: true, safety: true } });
    expect(background.keepRunning).toBeUndefined();
    expect(keepRunningWanted(background, 'win32')).toBe(true);
    expect(keepRunningWanted(background, 'linux')).toBe(false);
    expect(keepRunningWanted(background, 'darwin')).toBe(false);
    // The owner's own choice wins on every kind of computer.
    expect(keepRunningWanted({ keepRunning: false }, 'win32')).toBe(false);
    expect(keepRunningWanted({ keepRunning: true }, 'linux')).toBe(true);
  });

  it('a settings file from before this section existed is valid as it is, at the same version', () => {
    const old = Settings.parse({ version: SETTINGS_VERSION });
    expect(old.version).toBe(SETTINGS_VERSION);
    expect(old.background).toEqual(BackgroundSettings.parse({}));
    // A file that holds only part of the section keeps what it holds.
    expect(Settings.parse({ version: SETTINGS_VERSION, background: { notifications: { tasks: false } } }).background.notifications).toEqual({ approvals: true, reminders: true, tasks: false, safety: true });
  });
});

describe('what closing the window does', () => {
  const stay = { quitting: false, keepRunning: true, trayReady: true };

  it('puts the window away only when the app is set to stay AND an icon is really there', () => {
    expect(closeDecision(stay)).toBe('hide');
    expect(closeDecision({ ...stay, keepRunning: false })).toBe('close');
    // No icon: a hidden window could never be brought back, so it closes (and the app quits) as it always did.
    expect(closeDecision({ ...stay, trayReady: false })).toBe('close');
    expect(staysWithoutWindow(stay)).toBe(true);
    expect(staysWithoutWindow({ ...stay, trayReady: false })).toBe(false);
  });

  it('once Quit was chosen every window really closes', () => {
    expect(closeDecision({ ...stay, quitting: true })).toBe('close');
    expect(staysWithoutWindow({ ...stay, quitting: true })).toBe(false);
  });

  it('--hidden shows no window only when there is an icon to come back through', () => {
    expect(HIDDEN_ARG).toBe('--hidden');
    expect(startsHidden(['waivebot.exe', '--hidden'], stay)).toBe(true);
    expect(startsHidden(['waivebot.exe'], stay)).toBe(false);
    expect(startsHidden(['waivebot.exe', '--hidden'], { keepRunning: true, trayReady: false })).toBe(false);
    expect(startsHidden(['waivebot.exe', '--hidden'], { keepRunning: false, trayReady: true })).toBe(false);
    // Only the exact switch counts.
    expect(startsHidden(['waivebot.exe', '--hidden=1', 'hidden', '--Hidden'], stay)).toBe(false);
  });
});

describe('whether this computer has a notification area', () => {
  const desktop = { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' };

  it('Windows and macOS always do', () => {
    expect(trayAvailability('win32', {})).toEqual({ available: true });
    expect(trayAvailability('darwin', {})).toEqual({ available: true });
  });

  it('Linux only on a desktop known to show such icons, with a display and a session bus', () => {
    for (const name of ['KDE', 'XFCE', 'X-Cinnamon', 'MATE', 'LXQt', 'ubuntu:GNOME', 'Budgie:GNOME']) expect(trayAvailability('linux', { ...desktop, XDG_CURRENT_DESKTOP: name }), name).toEqual({ available: true });
    expect(trayAvailability('linux', { WAYLAND_DISPLAY: 'wayland-0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x', XDG_CURRENT_DESKTOP: 'KDE' })).toEqual({ available: true });
    // Plain GNOME shows none without an extension the app cannot see.
    expect(trayAvailability('linux', { ...desktop, XDG_CURRENT_DESKTOP: 'GNOME' })).toEqual({ available: false, reason: BACKGROUND_TEXTS.noTrayLinux });
    // A build server: a display from xvfb, nothing else.
    expect(trayAvailability('linux', { DISPLAY: ':99' })).toEqual({ available: false, reason: BACKGROUND_TEXTS.noTrayLinux });
    expect(trayAvailability('linux', { XDG_CURRENT_DESKTOP: 'KDE', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x' }).available).toBe(false);
    expect(trayAvailability('linux', { XDG_CURRENT_DESKTOP: 'KDE', DISPLAY: ':0' }).available).toBe(false);
    expect(trayAvailability('linux', {}).available).toBe(false);
  });

  it('says in plain words that the app then quits with its window', () => {
    expect(BACKGROUND_TEXTS.noTrayLinux).toContain('the app quits when its window is closed');
    expect(BACKGROUND_TEXTS.noTray).toContain('the app quits when its window is closed');
    expect(trayAvailability('freebsd', {})).toEqual({ available: false, reason: BACKGROUND_TEXTS.noTray });
  });
});

describe('the menu of the icon', () => {
  it('opens the app, counts what waits, pauses, and quits, in that order', () => {
    expect(trayMenuModel({ pendingApprovals: 0, paused: false })).toEqual([
      { type: 'item', action: 'open', label: 'Open waivebot' },
      { type: 'item', action: 'approvals', label: 'Approvals: nothing is waiting' },
      { type: 'separator' },
      { type: 'item', action: 'pause', label: 'Pause all bots' },
      { type: 'separator' },
      { type: 'item', action: 'quit', label: 'Quit waivebot' },
    ]);
  });

  it('counts requests in words, and offers Resume instead of Pause while paused', () => {
    expect(approvalsLine(1)).toBe('Approvals: 1 request is waiting');
    expect(approvalsLine(12)).toBe('Approvals: 12 requests are waiting');
    expect(approvalsLine(-3)).toBe('Approvals: nothing is waiting');
    const paused = trayMenuModel({ pendingApprovals: 2, paused: true });
    expect(paused.flatMap((entry) => (entry.type === 'item' ? [`${entry.action}:${entry.label}`] : []))).toEqual(['open:Open waivebot', 'approvals:Approvals: 2 requests are waiting', 'resume:Resume all bots', 'quit:Quit waivebot']);
  });

  it('the tooltip says the most important thing first: paused, then waiting, then running', () => {
    expect(trayTooltip({ pendingApprovals: 3, paused: true })).toBe('waivebot: all bots are paused');
    expect(trayTooltip({ pendingApprovals: 1, paused: false })).toBe('waivebot: 1 request is waiting for your answer');
    expect(trayTooltip({ pendingApprovals: 3, paused: false })).toBe('waivebot: 3 requests are waiting for your answer');
    expect(trayTooltip({ pendingApprovals: 0, paused: false })).toBe('waivebot is running');
  });
});

describe('the icon, drawn in code', () => {
  it('is a square of the size asked for, four bytes a pixel, with see-through corners and a solid middle', () => {
    for (const size of [16, 32, 48]) {
      const pixels = trayIconBitmap(size);
      expect(pixels).toHaveLength(size * size * 4);
      const alphaAt = (x: number, y: number): number => pixels[(y * size + x) * 4 + 3]!;
      expect(alphaAt(0, 0)).toBe(0);
      expect(alphaAt(size - 1, size - 1)).toBe(0);
      expect(alphaAt(Math.floor(size / 2), Math.floor(size / 2))).toBe(255);
    }
  });

  it('has a face in white on the app\'s blue, and turns grey while the bots are paused', () => {
    const size = 32;
    const colourAt = (pixels: Buffer, x: number, y: number): number[] => [...pixels.subarray((y * size + x) * 4, (y * size + x) * 4 + 4)];
    const normal = trayIconBitmap(size);
    const paused = trayIconBitmap(size, true);
    // Blue, green, red, alpha.
    expect(colourAt(normal, 16, 16)).toEqual([0xd1, 0x5f, 0x1f, 255]);
    expect(colourAt(paused, 16, 16)).toEqual([0x8c, 0x80, 0x7a, 255]);
    // An eye, and the mouth.
    expect(colourAt(normal, 11, 13)).toEqual([255, 255, 255, 255]);
    expect(colourAt(normal, 16, 20)).toEqual([255, 255, 255, 255]);
    expect(normal.equals(paused)).toBe(false);
    // Colour is multiplied by alpha, as Electron expects: no channel is ever brighter than its alpha.
    for (let at = 0; at < normal.length; at += 4) for (let c = 0; c < 3; c += 1) expect(normal[at + c]!).toBeLessThanOrEqual(normal[at + 3]!);
  });

  it('never draws smaller than can be seen', () => {
    expect(trayIconBitmap(0)).toHaveLength(8 * 8 * 4);
  });
});

describe('starting with Windows', () => {
  const installed = { platform: 'win32', isPackaged: true, execPath: 'C:\\Users\\owner\\AppData\\Local\\Programs\\waivebot\\waivebot.exe' };

  it('registers the installed app itself, to start with no window', () => {
    expect(loginItemPlan({ ...installed, wanted: true })).toEqual({
      available: true,
      settings: { openAtLogin: true, path: installed.execPath, args: ['--hidden'], name: 'waivebot' },
    });
  });

  it('describes the same entry when switching it off, so Windows removes exactly the one that was made', () => {
    const on = loginItemPlan({ ...installed, wanted: true });
    const off = loginItemPlan({ ...installed, wanted: false });
    if (!on.available || !off.available) throw new Error('expected the installed app to offer the switch');
    expect(off.settings).toEqual({ ...on.settings, openAtLogin: false });
  });

  it('is not offered in a development run, where it would register a bare Electron, and says why', () => {
    expect(loginItemPlan({ platform: 'win32', isPackaged: false, execPath: 'C:\\repo\\node_modules\\electron\\dist\\electron.exe', wanted: true })).toEqual({ available: false, reason: BACKGROUND_TEXTS.loginOnlyInstalled });
    expect(BACKGROUND_TEXTS.loginOnlyInstalled).toMatch(/development run/);
  });

  it('is not offered outside Windows, installed or not', () => {
    for (const platform of ['linux', 'darwin']) expect(loginItemPlan({ platform, isPackaged: true, execPath: '/opt/waivebot/waivebot', wanted: true })).toEqual({ available: false, reason: BACKGROUND_TEXTS.loginOnlyWindows });
  });
});

describe('keeping the computer awake', () => {
  function rig(wanted = true) {
    const calls: string[] = [];
    let next = 7;
    const state = { wanted };
    const guard = createSleepGuard({
      wanted: () => state.wanted,
      blocker: {
        start: () => {
          next += 1;
          calls.push(`start ${next}`);
          return next;
        },
        stop: (id) => void calls.push(`stop ${id}`),
      },
    });
    return { calls, guard, state };
  }
  const running = [{ state: 'running' as const }];

  it('only a task that is working counts; one waiting for an answer does not', () => {
    expect(someTaskWorking([])).toBe(false);
    expect(someTaskWorking([{ state: 'waiting-approval' }])).toBe(false);
    expect(someTaskWorking([{ state: 'waiting-approval' }, { state: 'stopping' }])).toBe(true);
    expect(someTaskWorking(running)).toBe(true);
  });

  it('holds one blocker while something runs and lets it go the moment nothing does', () => {
    const { calls, guard } = rig();
    guard.onRuns(running);
    guard.onRuns([...running, ...running]);
    expect(calls).toEqual(['start 8']);
    expect(guard.active()).toBe(true);
    guard.onRuns([{ state: 'waiting-approval' }]);
    expect(calls).toEqual(['start 8', 'stop 8']);
    expect(guard.active()).toBe(false);
    guard.onRuns(running);
    guard.onRuns([]);
    expect(calls).toEqual(['start 8', 'stop 8', 'start 9', 'stop 9']);
  });

  it('does nothing unless the owner switched it on, and follows the switch while a task runs', () => {
    const { calls, guard, state } = rig(false);
    guard.onRuns(running);
    expect(calls).toEqual([]);
    state.wanted = true;
    guard.onSettingsChanged();
    expect(calls).toEqual(['start 8']);
    state.wanted = false;
    guard.onSettingsChanged();
    expect(calls).toEqual(['start 8', 'stop 8']);
  });

  it('is released when the app quits whatever is running, and releasing twice stops once', () => {
    const { calls, guard } = rig();
    guard.onRuns(running);
    guard.release();
    guard.release();
    expect(calls).toEqual(['start 8', 'stop 8']);
    expect(guard.active()).toBe(false);
  });

  it('a system that refuses is survived: nothing is held, and the next change tries again', () => {
    let fail = true;
    const stopped: number[] = [];
    const guard = createSleepGuard({
      wanted: () => true,
      blocker: {
        start: () => {
          if (fail) throw new Error('refused');
          return 3;
        },
        stop: (id) => void stopped.push(id),
      },
    });
    guard.onRuns(running);
    expect(guard.active()).toBe(false);
    fail = false;
    guard.onRuns(running);
    expect(guard.active()).toBe(true);
    guard.onRuns([]);
    expect(stopped).toEqual([3]);
  });
});

describe('the window\'s menu and developer keys', () => {
  it('the installed app has no Reload and no developer tools on any platform; a development run has both', () => {
    for (const platform of ['win32', 'linux', 'darwin']) {
      const packaged = rolesIn(appMenuTemplate({ packaged: true, platform }));
      for (const role of DEVELOPER_ROLES) expect(packaged, `${platform} ${role}`).not.toContain(role);
      const development = rolesIn(appMenuTemplate({ packaged: false, platform }));
      for (const role of DEVELOPER_ROLES) expect(development, `${platform} ${role}`).toContain(role);
      // What an owner needs is in both: copy and paste, zoom, and a way to quit or close.
      for (const menu of [packaged, development]) {
        expect(menu).toContain('editMenu');
        expect(menu).toContain('zoomIn');
        expect(menu.some((role) => role === 'quit' || role === 'appMenu')).toBe(true);
      }
    }
  });

  it('knows the keys that open the developer tools or reload the page', () => {
    const down = (key: string, mods: Partial<{ control: boolean; meta: boolean; shift: boolean; alt: boolean }> = {}) => ({ type: 'keyDown', key, ...mods });
    for (const input of [
      down('F12'),
      down('F5'),
      down('I', { control: true, shift: true }),
      down('i', { control: true, shift: true }),
      down('J', { control: true, shift: true }),
      down('C', { control: true, shift: true }),
      down('i', { meta: true, alt: true }),
      down('r', { control: true }),
      down('R', { control: true, shift: true }),
      down('r', { meta: true }),
      down('F5', { control: true }),
    ]) {
      expect(isDeveloperShortcut(input), JSON.stringify(input)).toBe(true);
    }
  });

  it('and leaves every ordinary key alone', () => {
    const down = (key: string, mods: Partial<{ control: boolean; meta: boolean; shift: boolean; alt: boolean }> = {}) => ({ type: 'keyDown', key, ...mods });
    for (const input of [down('r'), down('R', { shift: true }), down('i'), down('c', { control: true }), down('v', { control: true }), down('i', { control: true }), down('Enter', { control: true }), down('F11'), down('a', { control: true }), { type: 'keyUp', key: 'F12' }]) {
      expect(isDeveloperShortcut(input), JSON.stringify(input)).toBe(false);
    }
  });
});

describe('the test stand-in for the notification area', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is read in a development build and ignored in a packaged one', () => {
    const env = { WAIVEBOT_TEST_BACKGROUND: JSON.stringify({ tray: 'fake', packagedUi: true }) };
    expect(readTestOverrides(env, false).background).toEqual({ tray: 'fake', packagedUi: true });
    expect(readTestOverrides({ WAIVEBOT_TEST_BACKGROUND: '{"tray":"none"}' }, false).background).toEqual({ tray: 'none' });
    expect(readTestOverrides({ WAIVEBOT_TEST_BACKGROUND: '{"tray":"real"}' }, false).background).toEqual({ tray: 'real' });
    expect(readTestOverrides(env, true)).toEqual({ host: {} });
  });

  it('is dropped whole when it is not the expected shape', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const raw of ['{not json', '{"tray":"visible"}', '{"tray":"fake","extra":1}', '{"packagedUi":true}', '{"tray":"fake","packagedUi":false}']) expect(readTestOverrides({ WAIVEBOT_TEST_BACKGROUND: raw }, false).background, raw).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(5);
  });
});

describe('what the Settings page says', () => {
  it('says what closing the window does, and gives the reason when the computer cannot do what the switch says', () => {
    expect(closeHint({ trayAvailable: true, closeAction: 'hide' })).toBe(backgroundCopy.staysHint);
    expect(closeHint({ trayAvailable: true, closeAction: 'quit' })).toBe(backgroundCopy.quitsHint);
    expect(closeHint({ trayAvailable: false, trayReason: BACKGROUND_TEXTS.noTrayLinux, closeAction: 'quit' })).toBe(BACKGROUND_TEXTS.noTrayLinux);
    expect(closeHint({ trayAvailable: false, closeAction: 'quit' })).toBe(BACKGROUND_TEXTS.noTray);
    expect(backgroundCopy.staysHint).toMatch(/To quit, use the menu of its icon/);
  });

  it('promises what notifications hold, and when the computer is kept awake, in words an owner can check', () => {
    expect(backgroundCopy.notifyHint).toMatch(/never what a message, a file or a request says, and never a name/);
    expect(backgroundCopy.preventSleepHint).toMatch(/Only while a task is actually running/);
    expect(BACKGROUND_TEXTS.stillRunningBody).toMatch(/so your bots can work/);
    expect(BACKGROUND_TEXTS.stillRunningBody).toMatch(/To quit, use the menu of its icon/);
  });
});

describe('the Activity page', () => {
  const names = { routine: (id: string): string | undefined => (id === 'daily' ? 'Morning check' : undefined) };

  it('says "ran late: was due at ..." for a run that was made up, with the task\'s name', () => {
    const text = describeEntry({ kind: 'schedule', action: 'catch-up', status: 'ran-late', detail: 'routine daily; due 2026-10-07T09:00:00.000Z; late 120 min' }, 'Assistant', names);
    expect(text).toMatch(/^The task “Morning check” ran late: was due at .*2026.*\. It was run once, when waivebot was running again\.$/);
    // A task that has since been removed still gets a sentence.
    expect(describeEntry({ kind: 'schedule', action: 'catch-up', status: 'ran-late', detail: 'routine gone; due 2026-10-07T09:00:00.000Z; late 120 min' }, 'Assistant', names)).toMatch(/^A scheduled task of Assistant ran late: was due at /);
    expect(describeEntry({ kind: 'schedule', action: 'catch-up', status: 'ran-late', detail: 'routine daily' }, 'Assistant', names)).toBe('The task “Morning check” ran late.');
  });

  it('says how many times were missed and why none was made up', () => {
    const missed = (detail: string): string => describeEntry({ kind: 'schedule', action: 'catch-up', status: 'missed', detail }, 'Assistant', names);
    expect(missed('routine daily; missed 1; newest 2026-10-06T09:00:00.000Z')).toBe('The task “Morning check” missed a scheduled time while waivebot was not running.');
    expect(missed('routine daily; missed 3; newest 2026-10-06T09:00:00.000Z; catch-up-off')).toBe('The task “Morning check” missed 3 scheduled times while waivebot was not running. It is set not to run late.');
    expect(missed('routine daily; missed 20+; newest 2026-10-06T09:00:00.000Z; too-late')).toBe('The task “Morning check” missed more than 20 scheduled times while waivebot was not running. By the time waivebot was running again it was too late to run it.');
  });

  it('says what became of a result that was to go to the owner\'s Discord, and why, without a word of it', () => {
    const say = (status: string, detail: string): string => describeEntry({ kind: 'schedule', action: 'send-result', status, detail }, 'Assistant', names);
    expect(say('result-sent', 'routine daily; 812 characters in 1 message')).toBe('The result of the task “Morning check” was sent to your Discord direct messages (812 characters).');
    expect(say('result-sent', 'routine gone; 9000 characters in 4 messages; cut')).toBe('The result of a scheduled task of Assistant was sent to your Discord direct messages (9000 characters in 4 messages). It was too long to send all of it.');
    expect(say('result-sending-on', 'routine daily')).toBe('You chose to have the result of the task “Morning check” sent to your Discord direct messages.');
    expect(say('result-sending-off', 'routine daily; switched-off')).toBe('The result of the task “Morning check” is no longer sent to your Discord.');
    expect(say('result-sending-off', 'routine daily; task-changed')).toBe('The result of the task “Morning check” is no longer sent to your Discord. The task was changed by something other than your own form. To have it sent again, choose it again on the task’s form.');
    expect(say('result-not-sent', 'routine daily; may-not-have-arrived; 1 of 3 messages were sent')).toBe('The result of the task “Morning check” was not sent to your Discord in full: 1 of 3 messages were. It is not known whether Discord got it, and it is not sent twice. You can read it here in the app.');
    // What may have arrived is not called "not sent", nor "sent".
    expect(say('result-maybe-sent', 'routine daily; may-not-have-arrived')).toBe('The result of the task “Morning check” may not have arrived in your Discord direct messages. Discord did not say whether it got it, and it is not sent twice. You can read it here in the app.');
    expect(say('result-maybe-sent', 'routine daily; may-not-have-arrived; 1 of 3 messages were sent')).toBe('The result of the task “Morning check” may not have arrived in your Discord direct messages in full: 1 of 3 messages did. Discord did not say whether it got the next one, and it is not sent twice. You can read it here in the app.');
    expect(say('result-count-sent', '20 held back')).toBe('A line saying that 20 results were held back was sent to your Discord direct messages.');
    expect(say('result-count-sent', '1 held back')).toBe('A line saying that one result was held back was sent to your Discord direct messages.');
    expect(say('result-count-maybe-sent', '2 held back')).toBe('A line saying that 2 results were held back may not have arrived in your Discord direct messages. It is not sent twice.');
    // Every reason the main process can give has words of its own, read from its source so that a new one is not forgotten.
    const reasons = /^type Reason = (.*);$/m.exec(readFileSync(join(__dirname, '..', '..', '..', 'src', 'main', 'results', 'delivery.ts'), 'utf8'))?.[1] ?? '';
    const names_ = [...Object.keys(DISCORD_OWNER_NEEDS), ...[...reasons.matchAll(/'([a-z-]+)'/g)].map((found) => found[1] as string)];
    expect(names_.length).toBeGreaterThan(8);
    const said = names_.map((reason) => say('result-not-sent', `routine daily; ${reason}`));
    expect(new Set(said).size).toBe(names_.length);
    for (const line of said) expect(line).toMatch(/was not sent to your Discord\. [A-Z].+\. You can read it here in the app\.$/);
  });

  it('names Telegram for a result and a reminder that were to go there', () => {
    const say = (status: string, detail: string): string => describeEntry({ kind: 'schedule', action: 'send-result', status, detail, resource: 'telegram-dm' }, 'Assistant', names);
    expect(say('result-sent', 'routine daily; 812 characters in 1 message')).toBe('The result of the task “Morning check” was sent to your chat with your bot on Telegram (812 characters).');
    expect(say('result-sending-on', 'routine daily')).toBe('You chose to have the result of the task “Morning check” sent to your chat with your bot on Telegram.');
    expect(say('result-sending-off', 'routine daily; owner-changed')).toBe('The result of the task “Morning check” is no longer sent to your Telegram. The Telegram account marked as yours, or the bot there, has changed. To have it sent again, choose it again on the task’s form.');
    expect(say('result-not-sent', 'routine daily; refused-by-telegram')).toBe('The result of the task “Morning check” was not sent to your Telegram. Telegram did not accept it. You can read it here in the app.');
    expect(say('result-maybe-sent', 'routine daily; may-not-have-arrived')).toBe('The result of the task “Morning check” may not have arrived in your chat with your bot on Telegram. Telegram did not say whether it got it, and it is not sent twice. You can read it here in the app.');
    expect(say('result-count-sent', '2 held back')).toBe('A line saying that 2 results were held back was sent to your chat with your bot on Telegram.');
    expect(say('result-sending-on', 'reminders')).toBe('You chose to have your reminders sent to your chat with your bot on Telegram.');
    expect(say('result-not-sent', 'reminder daily; not-connected')).toBe('The reminder “Morning check” was not sent to your Telegram. Telegram was not connected. It was shown here in the app.');
    for (const status of ['result-sent', 'result-not-sent', 'result-maybe-sent', 'result-count-sent', 'result-count-maybe-sent', 'result-sending-on', 'result-sending-off'])
      for (const detail of ['routine daily; may-not-have-arrived', 'reminder daily; may-not-have-arrived']) expect(say(status, detail)).not.toContain('Discord');
  });

  it('tells the owner\'s own pause apart from a limit that was reached', () => {
    expect(PAUSED_LIMIT).toBe('paused');
    expect(describeEntry({ kind: 'budget', action: 'stop', status: 'paused-by-owner', detail: 'limit paused' }, 'Assistant')).toBe('Assistant stopped because all bots are paused.');
    expect(describeEntry({ kind: 'budget', action: 'stop', status: 'stopped', detail: 'limit perDayTokens' }, 'Assistant')).toBe('A spending limit stopped Assistant.');
  });
});
