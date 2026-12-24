import { useEffect, useState } from 'react';
import { BACKGROUND_TEXTS, NOTIFICATION_KINDS } from '../../../../shared/background';
import type { BackgroundStatus, NotificationKind } from '../../../../shared/background';
import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { backgroundCopy, closeHint } from './copy';

const NOTIFICATION_TEST_IDS: Record<NotificationKind, string> = { approvals: 'bg-notify-approvals', reminders: 'bg-notify-reminders', tasks: 'bg-notify-tasks', safety: 'bg-notify-safety' };

/**
 * "When the window is closed": whether the app stays in the notification
 * area, whether it starts with the computer, what it may notify about, and
 * the switch that pauses every bot. What this computer cannot do is shown
 * as a switch that cannot be pressed, with the reason beside it, never
 * hidden: an owner who was told about a feature should find out here why
 * they do not have it.
 */
export function BackgroundSettings({ settings }: { settings: Settings }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const [status, setStatus] = useState<BackgroundStatus | null>(null);
  const background = settings.background;

  // Asked again when the switch changes: what closing the window does depends on both the switch and the computer.
  useEffect(() => {
    let alive = true;
    window.waivebot.background.status().then(
      (found) => {
        if (alive) setStatus(found);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [background.keepRunning]);

  const patch = (change: Partial<Settings['background']>): void => {
    void saveSettings({ ...settings, background: { ...background, ...change } });
  };
  const trayAvailable = status?.trayAvailable ?? false;
  const loginAvailable = status?.startWithSystem.available ?? false;

  return (
    <>
      <section aria-labelledby="settings-carry-on" data-testid="settings-carry-on">
        <h3 id="settings-carry-on">{backgroundCopy.carryOnTitle}</h3>
        <label className="row">
          <input
            type="checkbox"
            data-testid="bg-carry-on"
            checked={background.carryOn}
            onChange={(e) => {
              patch({ carryOn: e.target.checked });
            }}
          />
          {backgroundCopy.carryOn}
        </label>
        <p className="muted" data-testid="bg-carry-on-hint">
          {background.carryOn ? backgroundCopy.carryOnOn : backgroundCopy.carryOnOff}
        </p>
      </section>
      <section aria-labelledby="settings-background" data-testid="settings-background">
        <h3 id="settings-background">{backgroundCopy.title}</h3>
        <label className="row">
          <input
            type="checkbox"
            data-testid="bg-keep-running"
            checked={trayAvailable && (background.keepRunning ?? status?.keepRunning ?? false)}
            disabled={status === null || !trayAvailable}
            onChange={(e) => {
              patch({ keepRunning: e.target.checked });
            }}
          />
          {backgroundCopy.keepRunning}
        </label>
        <p className="muted" data-testid="bg-keep-running-hint">
          {status === null ? '' : closeHint(status)}
        </p>
        <label className="row">
          <input
            type="checkbox"
            data-testid="bg-start-with-system"
            checked={loginAvailable && background.startWithSystem}
            disabled={status === null || !loginAvailable}
            onChange={(e) => {
              patch({ startWithSystem: e.target.checked });
            }}
          />
          {backgroundCopy.startWithSystem}
        </label>
        <p className="muted" data-testid="bg-start-with-system-hint">
          {status === null ? '' : loginAvailable ? backgroundCopy.startWithSystemHint : (status.startWithSystem.reason ?? BACKGROUND_TEXTS.loginOnlyWindows)}
        </p>
        <label className="row">
          <input
            type="checkbox"
            data-testid="bg-prevent-sleep"
            checked={background.preventSleep}
            onChange={(e) => {
              patch({ preventSleep: e.target.checked });
            }}
          />
          {backgroundCopy.preventSleep}
        </label>
        <p className="muted">{backgroundCopy.preventSleepHint}</p>
        <fieldset>
          <legend>{backgroundCopy.notifyLegend}</legend>
          {NOTIFICATION_KINDS.map((kind) => (
            <label className="row" key={kind}>
              <input
                type="checkbox"
                data-testid={NOTIFICATION_TEST_IDS[kind]}
                checked={background.notifications[kind]}
                onChange={(e) => {
                  patch({ notifications: { ...background.notifications, [kind]: e.target.checked } });
                }}
              />
              {backgroundCopy.notify[kind]}
            </label>
          ))}
          <p className="muted">{status !== null && !status.notificationsSupported ? backgroundCopy.notifyUnsupported : backgroundCopy.notifyHint}</p>
        </fieldset>
        <div className="row">
          <button
            type="button"
            data-testid="bg-pause"
            onClick={() => {
              patch({ paused: !background.paused });
            }}
          >
            {background.paused ? backgroundCopy.resume : backgroundCopy.pause}
          </button>
          <span className="muted" data-testid="bg-pause-state">
            {background.paused ? BACKGROUND_TEXTS.paused : backgroundCopy.pauseHint}
          </span>
        </div>
      </section>
    </>
  );
}
