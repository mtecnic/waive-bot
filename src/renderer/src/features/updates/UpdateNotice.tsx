import { useState } from 'react';
import { useAppStore } from '../../state/appStore';
import { newerVersionText, updateCopy } from './copy';
import { useUpdateStatus } from './useUpdateStatus';

/** Says once per version that a newer one is out. "Not now" keeps it away until there is a later one still. */
export function UpdateNotice() {
  const settings = useAppStore((s) => s.settings);
  const saveSettings = useAppStore((s) => s.saveSettings);
  const status = useUpdateStatus();
  const [failed, setFailed] = useState(false);
  const newest = status?.newest;
  if (settings === null || !settings.updates.check || status === null || newest === undefined || settings.updates.notNow === newest) return null;
  return (
    <div className="banner shell-notice" role="status" data-testid="update-notice">
      <div>
        <p>{newerVersionText(status)}</p>
        {failed && <p data-testid="update-open-failed">{updateCopy.openFailed}</p>}
      </div>
      <button
        type="button"
        data-testid="update-open"
        onClick={() => {
          void window.waivebot.updates.open().then(
            (opened) => setFailed(!opened),
            () => setFailed(true),
          );
        }}
      >
        {updateCopy.open}
      </button>
      <button type="button" data-testid="update-not-now" onClick={() => void saveSettings({ ...settings, updates: { ...settings.updates, notNow: newest } })}>
        {updateCopy.notNow}
      </button>
    </div>
  );
}
