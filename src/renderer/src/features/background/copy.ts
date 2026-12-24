import { BACKGROUND_TEXTS } from '../../../../shared/background';
import type { BackgroundStatus, NotificationKind } from '../../../../shared/background';

/** The words of the "When the window is closed" section, apart from the page so they can be read and tested on their own. */
export const backgroundCopy = {
  carryOnTitle: 'When a background job comes back',
  carryOn: 'When a background job comes back, carry on without waiting for me',
  carryOnOn:
    'A bot that handed work to another bot reads the result and goes on with what you asked for, also while you are elsewhere. It uses tokens at that moment, within your limits. It works at the bot’s own level, even where you chose a looser one for the chat, and anything that needs your yes waits on the Approvals page. After a few times it stops and waits for you.',
  carryOnOff: 'The result waits. The bot reads it when you write your next message in that conversation.',
  title: 'When the window is closed',
  keepRunning: 'Keep running when the window is closed',
  staysHint: 'Closing the window puts waivebot away in the notification area, where it goes on working: scheduled tasks run, mail is watched and bots answer on messaging. To quit, use the menu of its icon there.',
  quitsHint: 'Closing the window quits waivebot. Scheduled tasks, mail and messaging stop until you open it again.',
  startWithSystem: 'Start with Windows',
  startWithSystemHint: 'waivebot starts when you sign in to Windows, in the notification area and with no window. Nothing runs before you sign in.',
  preventSleep: 'Keep this computer awake while a bot is working',
  preventSleepHint: 'Only while a task is actually running. Never while one waits for your answer, and never just because the app is open. The screen may still switch off.',
  notifyLegend: 'Notify me when',
  notify: {
    approvals: 'a request is waiting for my answer',
    reminders: 'a reminder is due',
    tasks: 'a scheduled or background task has finished, has not finished, or was missed',
    safety: 'a bot was stopped by a safety rule',
  } satisfies Record<NotificationKind, string>,
  notifyHint: 'Only while you are not looking at the waivebot window. A notification says that something happened and how many: never what a message, a file or a request says, and never a name. Clicking it opens the page that has the details.',
  notifyUnsupported: 'This computer does not show notifications from waivebot, so these switches change nothing here.',
  pause: 'Pause all bots',
  resume: 'Resume all bots',
  pauseHint: 'Stops every bot at its next step and starts nothing new until you resume. Scheduled times that pass meanwhile are missed.',
} as const;

/** What closing the window does right now, and why when it is not what the switch says. */
export function closeHint(status: Pick<BackgroundStatus, 'trayAvailable' | 'trayReason' | 'closeAction'>): string {
  if (!status.trayAvailable) return status.trayReason ?? BACKGROUND_TEXTS.noTray;
  return status.closeAction === 'hide' ? backgroundCopy.staysHint : backgroundCopy.quitsHint;
}
