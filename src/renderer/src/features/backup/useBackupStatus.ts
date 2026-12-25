import { useEffect, useState } from 'react';
import type { BackupStatus } from '../../../../shared/backup';

/** What the main process is doing about backups. Null until it has answered. */
export function useBackupStatus(): BackupStatus | null {
  const [status, setStatus] = useState<BackupStatus | null>(null);
  useEffect(() => {
    let alive = true;
    // Told by a change before the first answer came: the change is the later word.
    let told = false;
    const off = window.waivebot.backup.onChanged((next) => {
      told = true;
      setStatus(next);
    });
    window.waivebot.backup.status().then(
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
