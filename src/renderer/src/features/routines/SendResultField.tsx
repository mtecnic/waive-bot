import { DISCORD_OWNER_NEEDS } from '../../../../shared/discordOwner';
import type { DiscordOwnerProblem } from '../../../../shared/discordOwner';

export interface SendResultFieldProps {
  /** Whether the result also goes to the owner's direct messages on Discord. */
  toDiscord: boolean;
  onChange(toDiscord: boolean): void;
  /** What is missing on Discord, or null when the choice can be made. */
  problem: DiscordOwnerProblem | null;
  /** The name of the account marked "This is me". */
  ownerName: string | undefined;
  onOpenMessaging(): void;
}

export const SEND_RESULT_COPY = {
  label: 'Send me the result',
  app: 'In the app only',
  discord: 'In the app and in my Discord direct messages',
  leaves: 'The text then goes through Discord, and Discord keeps it. Choose this only if that is fine for what this task works on.',
  to: (name: string): string => `It goes to ${name}, the account you marked “This is me”, and to nobody else.`,
  what: 'You get what the bot wrote, in up to four messages; the rest of a very long result is in the app. If the task fails or a time is missed, you get one short line.',
  waits: 'Until then nothing of this task is sent.',
  open: 'Open Messaging',
  /** On the task's line in the list. */
  inList: 'result also sent to your Discord',
} as const;

/**
 * "Send me the result", on the form of a scheduled task. The choice travels with the task to the main process,
 * which keeps it and decides on each result (main/results/delivery.ts); a bot has no way to make it.
 */
export function SendResultField({ toDiscord, onChange, problem, ownerName, onOpenMessaging }: SendResultFieldProps) {
  return (
    <fieldset className="routine-mail" data-testid="routine-send-result">
      <legend>{SEND_RESULT_COPY.label}</legend>
      <label className="routine-check">
        <input type="radio" name="routine-send-result" data-testid="routine-send-app" checked={!toDiscord} onChange={() => onChange(false)} />
        {SEND_RESULT_COPY.app}
      </label>
      <label className="routine-check">
        {/* One that is on already can stay on while something is missing; it can only not be switched on. */}
        <input type="radio" name="routine-send-result" data-testid="routine-send-discord" checked={toDiscord} disabled={problem !== null && !toDiscord} onChange={() => onChange(true)} />
        {SEND_RESULT_COPY.discord}
      </label>
      <p className="muted" data-testid="routine-send-leaves">
        {SEND_RESULT_COPY.leaves}
      </p>
      {problem !== null ? (
        // A warning only where the owner is waiting for something that will not come; otherwise it is just what to do first.
        <div className={toDiscord ? 'routines-banner warn' : 'routine-send-needs'} data-testid="routine-send-needs" role="status">
          <p className={toDiscord ? undefined : 'muted'}>
            {DISCORD_OWNER_NEEDS[problem]}
            {toDiscord ? ` ${SEND_RESULT_COPY.waits}` : ''}
          </p>
          <button type="button" data-testid="routine-send-open-messaging" onClick={onOpenMessaging}>
            {SEND_RESULT_COPY.open}
          </button>
        </div>
      ) : (
        <p className="muted" data-testid="routine-send-who">
          {SEND_RESULT_COPY.to(ownerName ?? 'your own account')} {SEND_RESULT_COPY.what}
        </p>
      )}
    </fieldset>
  );
}
