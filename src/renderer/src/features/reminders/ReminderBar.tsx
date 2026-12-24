import { useEffect, useState } from 'react';
import type { DueReminder } from '../../../../shared/reminders';
import { useAppStore } from '../../state/appStore';
import { plainError } from '../routines/schedule';
import { AGAIN, dueWords, minutesUntil, REMINDER_COPY } from './copy';
import './reminders.css';

/**
 * Reminders that came due, below every page until the owner has dealt with each one. The words are shown as
 * plain text: a bot may have written them, and then the line above says so.
 */
export function ReminderBar() {
  const bots = useAppStore((state) => state.settings?.bots);
  const [due, setDue] = useState<DueReminder[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let news = false;
    const off = window.waivebot.reminders.onChanged((list) => {
      news = true;
      setDue(list);
    });
    // One that came due before this page listened. A list that was sent meanwhile is newer than this answer.
    void window.waivebot.reminders.due().then(
      (list) => {
        if (!news) setDue(list);
      },
      () => undefined,
    );
    return () => {
      news = true;
      off();
    };
  }, []);

  if (due.length === 0) return null;

  const act = async (id: string, what: () => Promise<void>): Promise<void> => {
    setBusy(id);
    setError(null);
    try {
      await what();
    } catch (err) {
      setError(`${REMINDER_COPY.failed} ${plainError(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const again = (id: string, choice: string): void => {
    const minutes = minutesUntil(choice, new Date());
    if (minutes !== null) void act(id, () => window.waivebot.reminders.later(id, minutes));
  };

  return (
    <section className="reminder-bar" data-testid="reminder-bar" aria-label={REMINDER_COPY.label} role="status">
      <ul>
        {due.map((entry) => (
          <li key={entry.id} data-testid="reminder-due">
            <div className="reminder-what">
              <span className="muted" data-testid="reminder-when">
                {dueWords(entry, bots?.find((bot) => bot.id === entry.botId)?.name)}
              </span>
              <p data-testid="reminder-text">{entry.text}</p>
            </div>
            <div className="reminder-actions">
              <select data-testid="reminder-later" aria-label={REMINDER_COPY.later} value="" disabled={busy !== null} onChange={(event) => again(entry.id, event.target.value)}>
                <option value="" disabled>
                  {REMINDER_COPY.later}
                </option>
                {AGAIN.map((choice) => (
                  <option key={choice.key} value={choice.key}>
                    {choice.label}
                  </option>
                ))}
              </select>
              <button type="button" className="primary" data-testid="reminder-done" disabled={busy !== null} onClick={() => void act(entry.id, () => window.waivebot.reminders.done(entry.id))}>
                {REMINDER_COPY.done}
              </button>
            </div>
          </li>
        ))}
      </ul>
      {error !== null && (
        <p className="reminder-error" data-testid="reminder-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
