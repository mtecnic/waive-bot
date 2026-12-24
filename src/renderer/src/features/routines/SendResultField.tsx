import { OWNER_PLACES } from '../../../../shared/ownerPlaces';
import type { OwnerProblem } from '../../../../shared/ownerPlaces';

/** One place the result can also go to, as the form shows it. */
interface Place {
  on: boolean;
  onChange(on: boolean): void;
  /** What is missing there, or null when the choice can be made. */
  problem: OwnerProblem | null;
  /** The name of the account marked "This is me". */
  ownerName: string | undefined;
}

export interface SendResultFieldProps {
  /** Whether the result also goes to the owner's direct messages on Discord. */
  toDiscord: boolean;
  onChange(toDiscord: boolean): void;
  problem: Place['problem'];
  ownerName: Place['ownerName'];
  /** The same for their private chat with the bot on Telegram: a choice of its own. */
  telegram?: Place;
  onOpenMessaging(): void;
}

export const SEND_RESULT_COPY = {
  label: 'Send me the result',
  app: 'In the app only',
  discord: 'In the app and in my Discord direct messages',
  telegram: 'In the app and in my Telegram chat with my bot',
  leaves: (name: string): string => `The text then goes through ${name}, and ${name} keeps it. Choose this only if that is fine for what this task works on.`,
  to: (name: string): string => `It goes to ${name}, the account you marked “This is me”, and to nobody else.`,
  what: 'You get what the bot wrote, in up to four messages; the rest of a very long result is in the app. If the task fails or a time is missed, you get one short line.',
  waits: 'Until then nothing of this task is sent.',
  waitsOn: (name: string): string => `Until then nothing of this task is sent to ${name}.`,
  open: 'Open Messaging',
  /** On the task's line in the list. */
  inList: (names: readonly string[]): string => `result also sent to ${names.map((name) => `your ${name}`).join(' and ')}`,
} as const;

/**
 * "Send me the result", on the form of a scheduled task: in the app only, or to one or both of the places the owner
 * reads on their phone. The choices travel with the task to the main process, which keeps them and decides on each
 * result (main/results/delivery.ts); a bot has no way to make one.
 */
export function SendResultField({ toDiscord, onChange, problem, ownerName, telegram, onOpenMessaging }: SendResultFieldProps) {
  const inAppOnly = !toDiscord && telegram?.on !== true;
  return (
    <fieldset className="routine-mail" data-testid="routine-send-result">
      <legend>{SEND_RESULT_COPY.label}</legend>
      <label className="routine-check">
        {/* Ticked while neither of the others is. Ticking it clears them. */}
        <input
          type="checkbox"
          data-testid="routine-send-app"
          checked={inAppOnly}
          onChange={() => {
            onChange(false);
            telegram?.onChange(false);
          }}
        />
        {SEND_RESULT_COPY.app}
      </label>
      <SendTo place="discord" on={toDiscord} onChange={onChange} problem={problem} ownerName={ownerName} onOpenMessaging={onOpenMessaging} />
      {telegram !== undefined && <SendTo place="telegram" {...telegram} onOpenMessaging={onOpenMessaging} />}
    </fieldset>
  );
}

function SendTo({ place, on, onChange, problem, ownerName, onOpenMessaging }: Place & { place: 'discord' | 'telegram'; onOpenMessaging(): void }) {
  const discord = place === 'discord';
  const { name, needs } = OWNER_PLACES[discord ? 'discord-dm' : 'telegram-dm'];
  const id = (part: string): string => (discord ? `routine-send-${part}` : `routine-send-telegram-${part}`);
  return (
    <>
      <label className="routine-check">
        {/* One that is on already can stay on while something is missing; it can only not be switched on. */}
        <input type="checkbox" data-testid={`routine-send-${place}`} checked={on} disabled={problem !== null && !on} onChange={(event) => onChange(event.target.checked)} />
        {SEND_RESULT_COPY[place]}
      </label>
      <p className="muted" data-testid={id('leaves')}>
        {SEND_RESULT_COPY.leaves(name)}
      </p>
      {problem !== null ? (
        // A warning only where the owner is waiting for something that will not come; otherwise it is just what to do first.
        <div className={on ? 'routines-banner warn' : 'routine-send-needs'} data-testid={id('needs')} role="status">
          <p className={on ? undefined : 'muted'}>
            {needs[problem]}
            {on ? ` ${discord ? SEND_RESULT_COPY.waits : SEND_RESULT_COPY.waitsOn(name)}` : ''}
          </p>
          <button type="button" data-testid={id('open-messaging')} onClick={onOpenMessaging}>
            {SEND_RESULT_COPY.open}
          </button>
        </div>
      ) : (
        <p className="muted" data-testid={id('who')}>
          {SEND_RESULT_COPY.to(ownerName ?? 'your own account')} {SEND_RESULT_COPY.what}
        </p>
      )}
    </>
  );
}
