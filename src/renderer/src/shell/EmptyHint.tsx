import type { ReactNode } from 'react';
import { Icon } from './icons';
import type { IconName } from './icons';

interface EmptyHintProps {
  icon: IconName;
  /** The sentence that says what goes here, as the page already words it. */
  children: ReactNode;
  /** The page's own way to get started, when it has one. */
  action?: ReactNode;
}

/** A place with nothing in it yet: a small picture, one sentence, and the one thing to press. */
export function EmptyHint({ icon, children, action }: EmptyHintProps) {
  return (
    <div className="empty-hint">
      <span className="empty-icon" aria-hidden="true">
        <Icon name={icon} size={22} />
      </span>
      <div className="empty-hint-body">
        {children}
        {action}
      </div>
    </div>
  );
}
