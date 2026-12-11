import { useAppStore } from '../../state/appStore';

/** How many requests are waiting for an answer, including ones a bot left while nobody was there. Shows nothing when there are none. */
export function ApprovalsBadge() {
  const waiting = useAppStore((s) => s.approvals.filter((item) => item.state === 'pending' || item.state === 'queued').length);
  if (waiting === 0) return null;
  return (
    <span className="nav-badge" data-testid="approvals-badge" aria-label={`${waiting} waiting for your answer`}>
      {waiting}
    </span>
  );
}
