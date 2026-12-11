import { BACKGROUND_TEXTS } from '../../../shared/background';
import { useAppStore } from '../state/appStore';

/**
 * "Pause all bots" can be switched on from the icon in the notification
 * area, where the window may not even be showing. Whenever the window is
 * looked at while it is on, this says so and offers the way back: a paused
 * app that looked like a working one would only seem broken.
 */
export function PausedNotice() {
  const settings = useAppStore((s) => s.settings);
  const saveSettings = useAppStore((s) => s.saveSettings);
  if (settings === null || !settings.background.paused) return null;
  return (
    <div className="banner banner-warn shell-notice" role="status" data-testid="paused-notice">
      <div>
        <p>{BACKGROUND_TEXTS.paused}</p>
      </div>
      <button type="button" data-testid="paused-resume" onClick={() => void saveSettings({ ...settings, background: { ...settings.background, paused: false } })}>
        Resume all bots
      </button>
    </div>
  );
}
