import { useEffect, useState } from 'react';
import type { MailDraft } from '../../../../shared/mail';
import { useAppStore } from '../../state/appStore';
import { failedSends, failedSendWords } from './mailLogic';
import './mail.css';

/** The drafts whose send failed, kept up to date as mail changes. Empty while the list cannot be read. */
function useFailedSends(): MailDraft[] {
  const [drafts, setDrafts] = useState<MailDraft[]>([]);
  useEffect(() => {
    let alive = true;
    const load = (): void => {
      void window.waivebot.mail
        .listDrafts()
        .then((all) => {
          if (alive) setDrafts(failedSends(all));
        })
        .catch(() => undefined);
    };
    load();
    const stop = window.waivebot.mail.onChanged(load);
    return () => {
      alive = false;
      stop();
    };
  }, []);
  return drafts;
}

/**
 * Says, where the owner is, that a message they allowed did not go out.
 * Shown on the Approvals page: that is where they said yes, and where the
 * card vanishing would otherwise look like success.
 */
export function FailedSendNotices() {
  const failed = useFailedSends();
  const openMail = useAppStore((s) => s.openMail);
  if (failed.length === 0) return null;
  return (
    <div className="failed-sends" data-testid="failed-sends" role="alert">
      {failed.slice(0, 3).map((draft) => (
        <p key={draft.id} data-testid="failed-send">
          {failedSendWords(draft)}
        </p>
      ))}
      {failed.length > 3 && <p>{failed.length - 3} more were not sent either.</p>}
      <button type="button" data-testid="failed-sends-open" onClick={() => openMail('drafts')}>
        Open Drafts
      </button>
    </div>
  );
}

/** On the Mail entry of the left rail: how many messages were not sent. Shows nothing when there are none. */
export function MailBadge() {
  const failed = useFailedSends();
  if (failed.length === 0) return null;
  return (
    <span className="nav-badge" data-testid="mail-badge" aria-label={`${failed.length} ${failed.length === 1 ? 'message was' : 'messages were'} not sent`}>
      {failed.length}
    </span>
  );
}
