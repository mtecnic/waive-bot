import { BACKGROUND_TEXTS } from '../../shared/background';

/**
 * Whether this computer has a notification area the app can put an icon in.
 *
 * Windows always has one and macOS has its menu bar. On Linux it depends on
 * the desktop: the icon is offered over the session bus, and where nothing
 * is listening for it the icon would be made without error and shown
 * nowhere, leaving an app with no window and no way back to it. So Linux is
 * decided by what the desktop says it is: only the ones known to show such
 * icons count, and a session with no display or no session bus (a build
 * server) never does. Being wrong in the careful direction only means the
 * app quits when its window closes, as it always did.
 */
export function trayAvailability(platform: string, env: Readonly<Record<string, string | undefined>>): { available: boolean; reason?: string } {
  if (platform === 'win32' || platform === 'darwin') return { available: true };
  if (platform !== 'linux') return { available: false, reason: BACKGROUND_TEXTS.noTray };
  const hasDisplay = (env['DISPLAY'] ?? '') !== '' || (env['WAYLAND_DISPLAY'] ?? '') !== '';
  const hasBus = (env['DBUS_SESSION_BUS_ADDRESS'] ?? '') !== '';
  const desktop = (env['XDG_CURRENT_DESKTOP'] ?? '').toLowerCase().split(':');
  // Plain GNOME shows no such icons without an extension; Ubuntu's GNOME ships with one.
  const known = ['kde', 'xfce', 'x-cinnamon', 'cinnamon', 'mate', 'lxqt', 'lxde', 'unity', 'budgie', 'deepin', 'ubuntu', 'pop', 'zorin'];
  if (hasDisplay && hasBus && desktop.some((name) => known.includes(name))) return { available: true };
  return { available: false, reason: BACKGROUND_TEXTS.noTrayLinux };
}

export interface CloseFacts {
  /** The owner chose Quit (from a menu, the tray, or the system is shutting the app down). */
  quitting: boolean;
  /** The owner's setting, or its default for this kind of computer. */
  keepRunning: boolean;
  /** An icon really is in the notification area right now. */
  trayReady: boolean;
}

/**
 * What closing the window does. 'hide': the window is put away and the app
 * goes on working behind its icon. 'close': the window really closes, and
 * with it (outside macOS) the app, as before this feature existed.
 *
 * Hiding needs the icon to be there: without it a hidden window could never
 * be brought back.
 */
export function closeDecision(facts: CloseFacts): 'hide' | 'close' {
  if (facts.quitting) return 'close';
  return facts.keepRunning && facts.trayReady ? 'hide' : 'close';
}

/** Whether the app goes on when its last window is gone. */
export function staysWithoutWindow(facts: CloseFacts): boolean {
  return closeDecision(facts) === 'hide';
}

/** The switch Windows starts the app with at sign-in: come up in the notification area, with no window. */
export const HIDDEN_ARG = '--hidden';

/**
 * Whether this start shows no window. Only when it was asked for and there
 * is an icon to come back through; asked for without one, the window is
 * shown, because an app nobody can see or reach is worse than a window
 * nobody asked for.
 */
export function startsHidden(argv: readonly string[], facts: Pick<CloseFacts, 'keepRunning' | 'trayReady'>): boolean {
  return argv.includes(HIDDEN_ARG) && facts.keepRunning && facts.trayReady;
}
