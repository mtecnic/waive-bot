import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { copy } from './copy';
import { checklist, pillVisible, stepsLeft } from './guideMachine';
import type { GuideContext } from './guideMachine';

export interface ChecklistPillProps {
  settings: Settings;
}

/**
 * Header pill that says how much setup is left and reopens it. Renders
 * nothing once setup is done or the pill was dismissed.
 */
export function ChecklistPill({ settings }: ChecklistPillProps) {
  const updateOnboarding = useAppStore((s) => s.updateOnboarding);
  const main = settings.roles.main;
  const ctx: GuideContext = { providers: settings.providers, ...(main !== undefined ? { main } : {}) };
  if (!pillVisible(settings.onboarding, ctx)) return null;
  const left = stepsLeft(settings.onboarding, ctx);
  const remaining = checklist(settings.onboarding, ctx)
    .filter((item) => !item.done)
    .map((item) => copy.checklist[item.id])
    .join(', ');
  return (
    <span className="ob-pill" data-testid="setup-pill" data-steps-left={left}>
      <button
        type="button"
        className="ob-pill-main"
        data-testid="setup-pill-open"
        title={remaining}
        onClick={() => {
          // The guide works out the right step from what is saved when it opens.
          void updateOnboarding({ status: 'in-progress' });
        }}
      >
        {copy.pill(left)}
      </button>
      <button
        type="button"
        className="ob-pill-dismiss"
        data-testid="setup-pill-dismiss"
        aria-label={copy.pillDismissLabel}
        title={copy.pillDismiss}
        onClick={() => {
          void updateOnboarding({ checklistDismissed: true });
        }}
      >
        ×
      </button>
    </span>
  );
}
