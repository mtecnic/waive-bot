import type { Settings } from '../../../../shared/settings';
import { SignInView } from './SignInView';

/** The panel lives in `SignInView.tsx`; this keeps the name and the outer mark the Power tools page was written against. */
export function SignInPanel({ settings }: { settings: Settings }) {
  return (
    <div data-testid="signin-panel">
      <SignInView settings={settings} />
    </div>
  );
}
