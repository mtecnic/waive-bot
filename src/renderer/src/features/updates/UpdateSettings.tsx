import { useState } from 'react';
import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { lookText, updateCopy } from './copy';
import { useUpdateStatus } from './useUpdateStatus';

/** "New versions": the switch, what it means for the owner's privacy, and what the last look found. */
export function UpdateSettings({ settings }: { settings: Settings }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const status = useUpdateStatus();
  const [failed, setFailed] = useState(false);
  const on = settings.updates.check;
  const when = status?.at === undefined ? '' : new Date(status.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <section aria-labelledby="settings-updates" data-testid="settings-updates">
      <h3 id="settings-updates">{updateCopy.title}</h3>
      <label className="row">
        <input
          type="checkbox"
          data-testid="updates-check"
          checked={on}
          onChange={(e) => {
            void saveSettings({ ...settings, updates: { ...settings.updates, check: e.target.checked } });
          }}
        />
        {updateCopy.check}
      </label>
      <p className="muted" data-testid="updates-hint">
        {on ? updateCopy.on : updateCopy.off}
      </p>
      <p data-testid="updates-state">{status === null ? '' : lookText(status, when)}</p>
      {on && (
        <div className="row">
          <button type="button" data-testid="updates-look" disabled={status?.looking ?? true} onClick={() => void window.waivebot.updates.look().catch(() => undefined)}>
            {status?.looking === true ? updateCopy.looking : updateCopy.look}
          </button>
          {status?.newest !== undefined && (
            <button
              type="button"
              data-testid="updates-open"
              onClick={() => {
                void window.waivebot.updates.open().then(
                  (opened) => setFailed(!opened),
                  () => setFailed(true),
                );
              }}
            >
              {updateCopy.open}
            </button>
          )}
        </div>
      )}
      {failed && <p className="muted">{updateCopy.openFailed}</p>}
    </section>
  );
}
