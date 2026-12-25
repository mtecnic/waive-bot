import { useEffect, useState } from 'react';
import type { RestoredNote } from '../../../../shared/backup';
import { useAppStore } from '../../state/appStore';
import { AgainList, PutBackFiles } from './AgainList';
import { backupCopy } from './copy';

/** Said once after a restore: how it went, that the old PC has to be closed first, and what is left to do. */
export function RestoredNotice() {
  const settings = useAppStore((s) => s.settings);
  const [note, setNote] = useState<RestoredNote | null>(null);
  useEffect(() => {
    let alive = true;
    window.waivebot.backup.restored().then(
      (found) => {
        if (alive) setNote(found);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, []);
  if (settings === null || note === null || note.seen) return null;
  return (
    <div className="banner banner-warn shell-notice" role="status" data-testid="restored-notice" data-outcome={note.outcome}>
      <div>
        {note.outcome === 'put-back' && note.before !== undefined ? (
          <p>
            {backupCopy.noticeCutOff} <span className="mono">{note.before}</span>
          </p>
        ) : (
          <p>{note.outcome === 'done' ? backupCopy.noticeDone : backupCopy.noticePutBack}</p>
        )}
        <PutBackFiles note={note} />
        {note.outcome === 'done' && note.again.length > 0 && (
          <details>
            <summary>{backupCopy.againTitle}</summary>
            <AgainList items={note.again} testId="restored-again" />
          </details>
        )}
      </div>
      <button
        type="button"
        data-testid="restored-ok"
        onClick={() => {
          setNote({ ...note, seen: true });
          void window.waivebot.backup.restoredSeen().catch(() => undefined);
        }}
      >
        {backupCopy.noticeOk}
      </button>
    </div>
  );
}
