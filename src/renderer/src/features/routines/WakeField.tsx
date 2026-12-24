import { useEffect, useState } from 'react';
import type { WakeStatus } from '../../../../shared/background';
import { WAKE_COPY, wakeProblem } from './wakeCopy';

export interface WakeFieldProps {
  wake: boolean;
  /** The task only reminds: nobody sees that on a computer that nobody sits at. */
  remind: boolean;
  onChange(wake: boolean): void;
}

/** Whether a sleeping computer is woken for a task. Only there where the app can do it, or where it was chosen before. */
export function WakeField({ wake, remind, onChange }: WakeFieldProps) {
  const [status, setStatus] = useState<WakeStatus | null>(null);
  useEffect(() => {
    let alive = true;
    window.waivebot.background.status().then(
      (found) => {
        if (alive) setStatus(found.wake);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, []);
  if (status?.available !== true && !wake) return null;
  const problem = status === null ? null : wakeProblem(status);
  return (
    <div data-testid="routine-wake-field">
      <label className="routine-check">
        <input type="checkbox" data-testid="routine-wake" checked={wake} onChange={(event) => onChange(event.target.checked)} />
        {WAKE_COPY.label}
      </label>
      {wake && (
        <p className="muted" data-testid="routine-wake-what">
          {WAKE_COPY.what}
          {remind ? ` ${WAKE_COPY.remind}` : ''}
        </p>
      )}
      {wake && problem !== null && (
        <div className="routines-banner warn" data-testid="routine-wake-problem" role="status">
          <p>
            {problem} {WAKE_COPY.how}
          </p>
        </div>
      )}
    </div>
  );
}
