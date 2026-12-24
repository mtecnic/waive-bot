import { useEffect, useState } from 'react';
import type { UpdateStatus } from '../../../../shared/updates';

/** What the main process knows about a newer version. Null until it has answered. */
export function useUpdateStatus(): UpdateStatus | null {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  useEffect(() => {
    let alive = true;
    // Told by a change before the first answer came: the change is the later word.
    let told = false;
    const off = window.waivebot.updates.onChanged((next) => {
      told = true;
      setStatus(next);
    });
    window.waivebot.updates.status().then(
      (found) => {
        if (alive && !told) setStatus(found);
      },
      () => undefined,
    );
    return () => {
      alive = false;
      off();
    };
  }, []);
  return status;
}
