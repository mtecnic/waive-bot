import type { DesktopAccess, DesktopStatus } from '../../../../shared/desktop';
import type { Settings } from '../../../../shared/settings';

/**
 * The words and the small pieces of logic of the "Apps on your screen"
 * panel, apart from the component so they can be tested without a page.
 */
export const DESKTOP_COPY = {
  title: 'Apps on your screen',
  intro: 'A bot can look at a window of another app and, if you allow it, click and type there. Only apps that were checked for this are offered, and you choose for each one.',
  notAvailable: 'Not available on this computer.',
  available: 'Available on this computer.',
  unknown: 'Checking whether this computer can do it…',
  statusFailed: 'This could not be checked just now.',
  enable: 'Let bots work with the apps I allow below',
  noApps: 'No app has been checked for this version yet, so there is nothing to allow.',
  asksFirst: 'Every click, every key and every piece of typed text asks you first, each time, and shows exactly what would be done. There is no "always allow" for this. The one exception is a bot you set to Full auto on the Bots page: its steps are not asked about.',
  neverOwn: 'A bot can never look at or use this app itself, password boxes or security prompts of your computer.',
  untrusted: 'What a bot sees in a window is treated as information. It can never give a bot a permission or answer an approval.',
  untested: 'This has only been tried against a stand-in, not against real apps.',
  saveFailed: 'That could not be saved. Nothing was changed.',
  ownBrowserTitle: 'Your own signed-in browser',
  ownBrowser: 'Not available in this version. Bots use their own separate browser window, which does not have your sign-ins.',
} as const;

export const ACCESS_LABELS: Readonly<Record<DesktopAccess, string>> = {
  off: 'Off',
  read: 'Look only',
  interact: 'Look and act',
};

export const ACCESS_ORDER: readonly DesktopAccess[] = ['off', 'read', 'interact'];

export interface DesktopAppRow {
  appId: string;
  name: string;
  access: DesktopAccess;
}

/**
 * One row per reviewed app. The list of apps comes from the main process
 * (it knows which were reviewed); the choice shown is the one in settings,
 * so a change is seen as soon as it is saved.
 */
export function desktopRows(settings: Settings, status: DesktopStatus | null): DesktopAppRow[] {
  return (status?.apps ?? []).map((app) => ({
    appId: app.appId,
    name: app.name,
    access: settings.desktop.apps.find((entry) => entry.appId === app.appId)?.access ?? 'off',
  }));
}

/** Settings with one app's choice changed. "Off" removes the entry: an app nobody set is off. */
export function setDesktopAccess(settings: Settings, appId: string, access: DesktopAccess): Settings {
  const others = settings.desktop.apps.filter((entry) => entry.appId !== appId);
  return { ...settings, desktop: { ...settings.desktop, apps: access === 'off' ? others : [...others, { appId, access }] } };
}

export function setDesktopEnabled(settings: Settings, enabled: boolean): Settings {
  return { ...settings, desktop: { ...settings.desktop, enabled } };
}

/** Anything that is not one of the three choices is "off". */
export function toAccess(value: string): DesktopAccess {
  return value === 'read' || value === 'interact' ? value : 'off';
}
