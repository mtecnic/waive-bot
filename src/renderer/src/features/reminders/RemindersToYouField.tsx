import { useEffect, useState } from 'react';
import { OWNER_PLACES } from '../../../../shared/ownerPlaces';
import type { RemindersToOwner } from '../../../../shared/reminders';
import { useAppStore } from '../../state/appStore';
import { plainError } from '../routines/schedule';
import { REMINDER_COPY } from './copy';

type Platform = 'discord' | 'telegram';

const PLACES = {
  discord: { words: OWNER_PLACES['discord-dm'], ask: () => window.waivebot.reminders.toDiscord(), set: (on: boolean) => window.waivebot.reminders.setToDiscord(on) },
  telegram: { words: OWNER_PLACES['telegram-dm'], ask: () => window.waivebot.reminders.toTelegram(), set: (on: boolean) => window.waivebot.reminders.setToTelegram(on) },
};

/**
 * One switch for all reminders, and one for each place, on the form of a reminder. They are kept by the main process
 * (results/delivery.ts) and take effect at once, not with "Save": they are about every reminder, those that a bot
 * sets in a chat included.
 */
export function RemindersToYouField({ onOpenMessaging }: { onOpenMessaging(): void }) {
  const discord = useReminders('discord');
  const telegram = useReminders('telegram');
  if (discord.state === null && telegram.state === null) return null;
  return (
    <fieldset className="routine-mail" data-testid="reminders-to-discord-field">
      <legend>On your phone</legend>
      <RemindersTo platform="discord" {...discord} onOpenMessaging={onOpenMessaging} />
      <RemindersTo platform="telegram" {...telegram} onOpenMessaging={onOpenMessaging} />
    </fieldset>
  );
}

interface Reminders {
  state: RemindersToOwner | null;
  error: string | null;
  change(on: boolean): Promise<void>;
}

function useReminders(platform: Platform): Reminders {
  const connection = useAppStore((state) => state.settings?.integrations[platform]);
  const [state, setState] = useState<RemindersToOwner | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Asked again when anything about the service changes: moving the mark switches it off.
  useEffect(() => {
    let alive = true;
    const ask = (): void => void PLACES[platform].ask().then((next) => alive && setState(next), () => undefined);
    ask();
    const off = window.waivebot.routines.onChanged(ask);
    return () => {
      alive = false;
      off();
    };
  }, [platform, connection]);

  const change = async (on: boolean): Promise<void> => {
    setError(null);
    try {
      setState(await PLACES[platform].set(on));
    } catch (err) {
      setError(plainError(err));
    }
  };
  return { state, error, change };
}

function RemindersTo({ platform, state, error, change, onOpenMessaging }: Reminders & { platform: Platform; onOpenMessaging(): void }) {
  if (state === null) return null;
  const { words } = PLACES[platform];
  return (
    <>
      <label className="routine-check">
        <input type="checkbox" data-testid={`reminders-to-${platform}`} checked={state.on} disabled={state.problem !== null && !state.on} onChange={(event) => void change(event.target.checked)} />
        {REMINDER_COPY.sendTo[platform]}
      </label>
      <p className="muted">{REMINDER_COPY.keptBy(words.name)}</p>
      {state.problem !== null && (
        <div className={state.on ? 'routines-banner warn' : 'routine-send-needs'} data-testid={`reminders-to-${platform}-needs`} role="status">
          <p className={state.on ? undefined : 'muted'}>
            {words.needs[state.problem]}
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
    </>
  );
}
