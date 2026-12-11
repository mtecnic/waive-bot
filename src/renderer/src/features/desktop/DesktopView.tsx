import { useEffect, useState } from 'react';
import type { DesktopAccess, DesktopStatus } from '../../../../shared/desktop';
import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { ACCESS_LABELS, ACCESS_ORDER, DESKTOP_COPY, desktopRows, setDesktopAccess, setDesktopEnabled, toAccess } from './model';
import type { DesktopAppRow } from './model';
import './desktop.css';

/**
 * "Apps on your screen" on the Power tools page: whether this computer can
 * do it at all (in this version it cannot, anywhere), which apps were
 * reviewed, what a bot may do in each, and the plain statement that every
 * step asks first. It also says that the owner's own signed-in browser is
 * not available.
 *
 * App names come from the build's reviewed list, by way of the main
 * process; they are rendered as text and never as anything else.
 */
export interface DesktopCardsProps {
  /** Null while the first answer is on its way. */
  status: DesktopStatus | null;
  rows: readonly DesktopAppRow[];
  enabled: boolean;
  busy: boolean;
  message: string | null;
  onEnable(enabled: boolean): void;
  onAccess(appId: string, access: DesktopAccess): void;
}

/** The panel without its wiring: everything it shows is in its props. */
export function DesktopCards({ status, rows, enabled, busy, message, onEnable, onAccess }: DesktopCardsProps) {
  const available = status?.available === true;
  return (
    <section className="power-panel desktop-view" data-testid="desktop-panel" aria-labelledby="desktop-title">
      <div data-testid="desktop-view">
        <h3 id="desktop-title">{DESKTOP_COPY.title}</h3>
        <p className="muted">{DESKTOP_COPY.intro}</p>

        <p className="desktop-status" data-testid="desktop-status" data-available={available ? 'yes' : 'no'}>
          {status === null ? (
            DESKTOP_COPY.unknown
          ) : available ? (
            <>
              {DESKTOP_COPY.available} {DESKTOP_COPY.untested}
            </>
          ) : (
            <>
              <strong>{DESKTOP_COPY.notAvailable}</strong> <span data-testid="desktop-unavailable">{status.reason ?? DESKTOP_COPY.statusFailed}</span>
            </>
          )}
        </p>

        {available && (
          <label>
            <input type="checkbox" role="switch" data-testid="desktop-enable" checked={enabled} disabled={busy} onChange={(event) => onEnable(event.target.checked)} />
            {DESKTOP_COPY.enable}
          </label>
        )}

        {status !== null && rows.length === 0 ? (
          <p className="muted" data-testid="desktop-no-apps">
            {DESKTOP_COPY.noApps}
          </p>
        ) : (
          <ul className="desktop-apps">
            {rows.map((row) => (
              <li key={row.appId} className="desktop-app" data-testid={`desktop-app-${row.appId}`}>
                <span>{row.name}</span>
                <label>
                  <span className="visually-hidden">What bots may do in {row.name}</span>
                  <select
                    data-testid={`desktop-access-${row.appId}`}
                    value={row.access}
                    // With no driver the choice would do nothing; it is shown, not offered.
                    disabled={busy || !available}
                    onChange={(event) => onAccess(row.appId, toAccess(event.target.value))}
                  >
                    {ACCESS_ORDER.map((access) => (
                      <option key={access} value={access}>
                        {ACCESS_LABELS[access]}
                      </option>
                    ))}
                  </select>
                </label>
              </li>
            ))}
          </ul>
        )}

        <ul className="desktop-rules" data-testid="desktop-rules">
          <li data-testid="desktop-asks-first">{DESKTOP_COPY.asksFirst}</li>
          <li>{DESKTOP_COPY.neverOwn}</li>
          <li>{DESKTOP_COPY.untrusted}</li>
        </ul>

        {message !== null && (
          <p className="desktop-warning" data-testid="desktop-message" role="alert">
            {message}
          </p>
        )}

        <div className="desktop-own-browser">
          <h4>{DESKTOP_COPY.ownBrowserTitle}</h4>
          <p className="muted" data-testid="own-browser-status">
            {DESKTOP_COPY.ownBrowser}
          </p>
        </div>
      </div>
    </section>
  );
}

export function DesktopView({ settings }: { settings: Settings }) {
  const [status, setStatus] = useState<DesktopStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    window.waivebot.desktop
      .status()
      .then((next) => {
        if (live) setStatus(next);
      })
      .catch(() => {
        // No answer is shown as "not available", never as a blank that could be read as "fine".
        if (live) setStatus({ available: false, reason: DESKTOP_COPY.statusFailed, apps: [] });
      });
    const stop = window.waivebot.desktop.onStatus((next) => {
      if (live) setStatus(next);
    });
    return () => {
      live = false;
      stop();
    };
  }, []);

  /** Each change is made to the settings as they are when it is saved, not as they were when the row was drawn. */
  const change = async (make: (current: Settings) => Settings): Promise<void> => {
    const { settings: current, saveSettings } = useAppStore.getState();
    if (current === null) return;
    setBusy(true);
    const ok = await saveSettings(make(current)).catch(() => false);
    setBusy(false);
    setMessage(ok ? null : DESKTOP_COPY.saveFailed);
  };

  return (
    <DesktopCards
      status={status}
      rows={desktopRows(settings, status)}
      enabled={settings.desktop.enabled}
      busy={busy}
      message={message}
      onEnable={(enabled) => void change((current) => setDesktopEnabled(current, enabled))}
      onAccess={(appId, access) => void change((current) => setDesktopAccess(current, appId, access))}
    />
  );
}
