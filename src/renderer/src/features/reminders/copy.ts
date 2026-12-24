import type { DueReminder } from '../../../../shared/reminders';

export const REMINDER_COPY = {
  label: 'Reminders',
  done: 'Done',
  later: 'Remind me again…',
  failed: 'That did not work.',
  sendTo: { discord: 'Also send my reminders to my Discord direct messages', telegram: 'Also send my reminders to my Telegram chat with my bot' },
  keptBy: (name: string): string => `For every reminder, whoever set it. The words then go through ${name}, and ${name} keeps them. They go only to the account you marked “This is me”.`,
  byBot: (bot: string | undefined): string => `${bot ?? 'A bot that was deleted'} wrote these words. If you change them, they are yours.`,
  set: (name: string): string => `The reminder “${name}” is set.`,
  savedOff: (name: string): string => `The reminder “${name}” is saved. It is switched off, so it will not come.`,
  waits: 'Until then no reminder is sent there.',
} as const;

/** "Reminder for 24 Dec 2026, 17:00", with whose words follow and whether it comes late. */
export function dueWords(entry: Pick<DueReminder, 'dueAt' | 'late' | 'by'>, botName: string | undefined): string {
  const at = new Date(entry.dueAt);
  const time = Number.isNaN(at.getTime()) ? '' : ` for ${at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`;
  const late = entry.late ? ', late because waivebot was not running or your bots were paused' : '';
  return `Reminder${time}${late}${entry.by === 'bot' ? `. Set by ${botName ?? 'a bot that was deleted'}, in its own words:` : ''}`;
}

/** What "again" can mean. */
export const AGAIN = [
  { key: '10-minutes', label: 'in 10 minutes', minutes: 10 },
  { key: 'hour', label: 'in an hour', minutes: 60 },
  { key: '3-hours', label: 'in 3 hours', minutes: 180 },
  { key: 'tomorrow', label: 'tomorrow at 9', minutes: null },
] as const;

/**
 * How many minutes from `now` a choice is, to be asked when it is made: the bar can have been on the screen for
 * days. Tomorrow is nine o'clock, not this time tomorrow: that is when a day's list is looked at.
 */
export function minutesUntil(key: string, now: Date): number | null {
  const choice = AGAIN.find((entry) => entry.key === key);
  if (choice === undefined) return null;
  if (choice.minutes !== null) return choice.minutes;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9);
  return Math.max(1, Math.round((tomorrow.getTime() - now.getTime()) / 60_000));
}
