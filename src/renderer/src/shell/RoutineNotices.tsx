import { useAppStore } from '../state/appStore';

/**
 * What scheduled tasks did while the owner was somewhere else in the app, or
 * while the app was closed. Without this, a finished, failed or missed run
 * was visible only to someone who happened to open the Scheduled tasks page.
 * Every line is plain text: the summary in it was written by a model.
 */
export function RoutineNotices() {
  const notices = useAppStore((s) => s.routineNotices);
  const approvals = useAppStore((s) => s.approvals);
  const dismiss = useAppStore((s) => s.dismissRoutineNotices);
  const setView = useAppStore((s) => s.setView);
  if (notices.length === 0) return null;
  const tone = notices.some((notice) => notice.tone === 'warn') ? 'banner-warn' : 'banner-ok';
  return (
    <div className={`banner ${tone} shell-notice`} role="status" data-testid="routine-notices">
      <div>
        {notices.map((notice) => {
          const waiting = notice.sessionId === undefined ? 0 : approvals.filter((item) => item.state === 'queued' && item.sessionId === notice.sessionId).length;
          return (
            <p key={notice.id} data-testid="routine-notice">
              {notice.text}
              {waiting > 0 ? ` It left ${waiting} ${waiting === 1 ? 'thing' : 'things'} waiting for your OK under Approvals.` : ''}
            </p>
          );
        })}
      </div>
      <div className="shell-notice-actions">
        <button type="button" data-testid="routine-notices-open" onClick={() => setView('routines')}>
          See what happened
        </button>
        <button type="button" data-testid="routine-notices-dismiss" onClick={dismiss}>
          OK
        </button>
      </div>
    </div>
  );
}
