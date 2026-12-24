import { useEffect, useState } from 'react';
import { DISCORD_OWNER_NEEDS } from '../../../../shared/discordOwner';
import type { RemindersToDiscord } from '../../../../shared/reminders';
import { useAppStore } from '../../state/appStore';
import { plainError } from '../routines/schedule';
import { REMINDER_COPY } from './copy';

/**
 * One switch for all reminders, on the form of a reminder. It is kept by the main process (results/delivery.ts)
 * and takes effect at once, not with "Save": it is about every reminder, those that a bot sets in a chat included.
 */
export function RemindersToDiscordField({ onOpenMessaging }: { onOpenMessaging(): void }) {
  const discord = useAppStore((state) => state.settings?.integrations.discord);
  const [state, setState] = useState<RemindersToDiscord | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Asked again when anything about Discord changes: moving the mark switches it off.
  useEffect(() => {
    let alive = true;
    const ask = (): void => void window.waivebot.reminders.toDiscord().then((next) => alive && setState(next), () => undefined);
    ask();
    const off = window.waivebot.routines.onChanged(ask);
    return () => {
      alive = false;
      off();
    };
  }, [discord]);

  const change = async (on: boolean): Promise<void> => {
    setError(null);
    try {
      setState(await window.waivebot.reminders.setToDiscord(on));
    } catch (err) {
      setError(plainError(err));
    }
  };

  if (state === null) return null;
  return (
    <fieldset className="routine-mail" data-testid="reminders-to-discord-field">
      <legend>On your phone</legend>
      <label className="routine-check">
        <input type="checkbox" data-testid="reminders-to-discord" checked={state.on} disabled={state.problem !== null && !state.on} onChange={(event) => void change(event.target.checked)} />
        {REMINDER_COPY.toDiscord}
      </label>
      <p className="muted">{REMINDER_COPY.toDiscordHint}</p>
      {state.problem !== null && (
        <div className={state.on ? 'routines-banner warn' : 'routine-send-needs'} data-testid="reminders-to-discord-needs" role="status">
          <p className={state.on ? undefined : 'muted'}>
            {DISCORD_OWNER_NEEDS[state.problem]}
            {state.on ? ` ${REMINDER_COPY.waits}` : ''}
          </p>
          <button type="button" onClick={onOpenMessaging}>
            Open Messaging
          </button>
        </div>
      )}
      {error !== null && (
        <p className="routines-banner danger" role="alert">
          {error}
        </p>
      )}
    </fieldset>
  );
}
