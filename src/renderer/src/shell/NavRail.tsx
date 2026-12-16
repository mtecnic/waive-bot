import { ApprovalsBadge } from '../features/approvals/ApprovalsBadge';
import { MailBadge } from '../features/mail/FailedSends';
import { SessionsList } from '../features/sessions/SessionsList';
import { useAppStore } from '../state/appStore';
import { BrandMark } from './BrandMark';
import { Icon } from './icons';
import { NAV_GROUP, navItemsFor } from './navItems';

/** Reviews waiting for the owner. Shows nothing when there are none. */
function ReviewBadge() {
  const waiting = useAppStore((s) => s.reviews.length);
  if (waiting === 0) return null;
  return (
    <span className="nav-badge" data-testid="review-badge" aria-label={`${waiting} ${waiting === 1 ? 'set of changes' : 'sets of changes'} to review`}>
      {waiting}
    </span>
  );
}

/** Scheduled runs that ended since the page was last open. Shows nothing when there are none. */
function RoutinesBadge() {
  const unseen = useAppStore((s) => s.routinesUnseen);
  if (unseen === 0) return null;
  return (
    <span className="nav-badge" data-testid="routines-badge" aria-label={`${unseen} scheduled ${unseen === 1 ? 'run' : 'runs'} to look at`}>
      {unseen}
    </span>
  );
}

/** The left rail: the mark and the name, then the app's main places, with the count of things waiting for a yes or no. */
export function NavRail() {
  const view = useAppStore((s) => s.view);
  const setView = useAppStore((s) => s.setView);
  const simple = useAppStore((s) => s.settings?.ui.simpleMode !== false);
  const reviewsWaiting = useAppStore((s) => s.reviews.length);
  const reviewedBots = useAppStore((s) => (s.settings?.bots ?? []).filter((bot) => bot.review === 'worktree').length);

  const items = navItemsFor({ simple, reviewsWaiting, reviewedBots });
  return (
    <nav className="nav-rail" aria-label="Main">
      <div className="nav-brand">
        <BrandMark size={26} />
        <span className="brand-name">waivebot</span>
      </div>
      <ul className="nav-rail-items">
        {items.map((item, index) => (
          // A little air above the first place of each group; the list itself stays one list.
          <li key={item.view} className={index > 0 && NAV_GROUP[item.view] !== NAV_GROUP[items[index - 1]!.view] ? 'nav-group-start' : undefined}>
            <button
              type="button"
              className={item.view === view ? 'nav-rail-item nav-rail-current' : 'nav-rail-item'}
              data-testid={`nav-${item.view}`}
              aria-current={item.view === view ? 'page' : undefined}
              onClick={() => {
                setView(item.view);
              }}
            >
              <Icon name={item.view} />
              <span className="nav-rail-label">{item.label}</span>
              {item.view === 'approvals' && <ApprovalsBadge />}
              {item.view === 'review' && <ReviewBadge />}
              {item.view === 'routines' && <RoutinesBadge />}
              {item.view === 'mail' && <MailBadge />}
            </button>
          </li>
        ))}
      </ul>
      {view === 'chat' && <SessionsList />}
    </nav>
  );
}
