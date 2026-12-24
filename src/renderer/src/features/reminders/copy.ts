import type { DueReminder } from '../../../../shared/reminders';

export const REMINDER_COPY = {
  label: 'Reminders',
  done: 'Done',
  later: 'Remind me again…',
  failed: 'That did not work.',
  sendTo: { discord: 'Also send my reminders to my Discord direct messages', telegram: 'Also send my reminders to my Telegram chat with my bot' },
  keptBy: (name: string): string => `For every reminder, whoever set it. The words then go through ${name}, and ${name} keeps them. They go only to the account you marked “This is me”.`,
  waits: 'Until then no reminder is sent there.',
} as const;

/** "Reminder for 24 Dec 2026, 17:00", with whose words follow and whether it comes late. */
export function dueWords(entry: Pick<DueReminder, 'dueAt' | 'late' | 'by'>, botName: string | undefined): string {
  const at = new Date(entry.dueAt);
  const time = Number.isNaN(at.getTime()) ? '' : ` for ${at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`;
  const late = entry.late ? ', late because waivebot was not running or your bots were paused' : '';
  return `Reminder${time}${late}${entry.by === 'bot' ? `. Set by ${botName ?? 'a bot that was deleted'}, in its own words:` : ''}`;
}

/** What "again" can mean. Tomorrow is nine o'clock, not this time tomorrow: that is when a day's list is looked at. */
export function againIn(now: Date): { label: string; minutes: number }[] {
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9);
  return [
    { label: 'in 10 minutes', minutes: 10 },
    { label: 'in an hour', minutes: 60 },
    { label: 'in 3 hours', minutes: 180 },
    { label: 'tomorrow at 9', minutes: Math.max(1, Math.round((tomorrow.getTime() - now.getTime()) / 60_000)) },
  ];
}
