import { z } from 'zod';

/**
 * Running without a window: the notification-area icon, starting with the
 * computer, the system's own notifications and keeping the computer awake.
 * Every field has a default, so a settings file from before this section
 * existed stays valid as it is.
 */
export const NotificationSettings = z.object({
  /** A request is waiting for the owner's answer. */
  approvals: z.boolean().default(true),
  /** A scheduled or background task finished, did not finish, or was missed. */
  tasks: z.boolean().default(true),
  /** A reminder is due. */
  reminders: z.boolean().default(true),
  /** A bot was stopped by a spending limit or by the rule against repeating one step. */
  safety: z.boolean().default(true),
});
export type NotificationSettings = z.infer<typeof NotificationSettings>;

export const NOTIFICATION_KINDS = ['approvals', 'reminders', 'tasks', 'safety'] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const BackgroundSettings = z.object({
  /**
   * Closing the window leaves the app running in the notification area.
   * Unset means the default for the kind of computer: on for Windows, off
   * elsewhere. Without a notification area the app quits when its window
   * closes, whatever is stored here.
   */
  keepRunning: z.boolean().optional(),
  /** Start with the computer, with no window. Applies to the installed app on Windows only. */
  startWithSystem: z.boolean().default(false),
  /** Keep the computer from going to sleep, only while a bot's task is actually running. */
  preventSleep: z.boolean().default(false),
  /** "Pause all bots": no model is called and no scheduled task starts until the owner resumes. */
  paused: z.boolean().default(false),
  /**
   * When a background job a bot handed out comes back and nobody is talking to that bot, the bot gets a turn of
   * its own to carry on (agent-host/fleet/carryOn.ts). On by default: it gives a bot no power it did not have,
   * how often it may happen is bounded there, and every spending limit holds. Off, a result waits for the
   * owner's next message.
   */
  carryOn: z.boolean().default(true),
  /** The explanation shown the first time the window is closed and the app stays has been shown. */
  explainedTray: z.boolean().default(false),
  notifications: NotificationSettings.prefault({}),
});
export type BackgroundSettings = z.infer<typeof BackgroundSettings>;

/** What the owner chose, or the default for this kind of computer when they have not chosen. */
export function keepRunningWanted(background: Pick<BackgroundSettings, 'keepRunning'>, platform: string): boolean {
  return background.keepRunning ?? platform === 'win32';
}

/** `allowed*`: what the power plan in use says about timers that wake the computer. Left out when it is not known. */
export interface WakeStatus {
  available: boolean;
  allowedPlugged?: boolean;
  allowedBattery?: boolean;
}

/** What the Settings page is told about this computer. Nothing here is a choice; the choices are in the settings. */
export interface BackgroundStatus {
  /** Whether this computer has a notification area the app could put its icon in. */
  trayAvailable: boolean;
  /** Why not, in plain words, when it has none. */
  trayReason?: string;
  /** The owner's switch for staying when the window is closed, or its default on this kind of computer when they have not chosen. */
  keepRunning: boolean;
  /** What closing the window does right now. */
  closeAction: 'hide' | 'quit';
  startWithSystem: { available: boolean; reason?: string };
  /** Whether this app can wake the computer for a scheduled task, and whether the power plan in use lets it. */
  wake: WakeStatus;
  /** Whether the system shows notifications from this app at all. */
  notificationsSupported: boolean;
}

/** Where a click on the tray menu or on a notification takes the owner. */
export const BACKGROUND_PAGES = ['approvals', 'routines', 'activity', 'fleet'] as const;
export type BackgroundPage = (typeof BACKGROUND_PAGES)[number];

/** Said to the owner in more than one place, so it is written once. */
export const BACKGROUND_TEXTS = {
  stillRunningTitle: 'waivebot is still running',
  stillRunningBody: 'It stays in the notification area so your bots can work. To quit, use the menu of its icon there.',
  paused: 'All bots are paused. Nothing is started and no model is called until you choose Resume.',
  pausedRefusal: 'All bots are paused, so this was not continued. Choose Resume (in Settings, or in the menu of the waivebot icon in the notification area) and try again.',
  noTrayLinux: 'This desktop has no notification area that waivebot can use, so the app quits when its window is closed.',
  noTray: 'No icon could be put in the notification area, so the app quits when its window is closed.',
  loginOnlyWindows: 'Starting with the computer is available in the installed Windows app only.',
  loginOnlyInstalled: 'Not available in a development run: only the installed app can be started by Windows.',
} as const;
