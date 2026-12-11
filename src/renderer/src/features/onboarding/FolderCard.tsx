import { useState } from 'react';
import { useAppStore } from '../../state/appStore';
import { copy } from './copy';
import { withWorkspace } from './workspace';

/**
 * An optional extra once the first reply is in: choose the folder the bot may
 * work in. The folder comes from the system's own picker, so the page never
 * names a path, and choosing one allows nothing by itself: every change the
 * bot wants to make there still waits for an OK.
 */
export function FolderCard() {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const [state, setState] = useState<'offer' | 'busy' | 'done' | 'failed' | 'skipped'>('offer');

  const pick = async (): Promise<void> => {
    setState('busy');
    try {
      const folder = await window.waivebot.app.pickFolder('workspace');
      if (folder === null) {
        // Closing the picker is not an answer; the offer stays.
        setState('offer');
        return;
      }
      const current = useAppStore.getState().settings;
      setState(current !== null && (await saveSettings(withWorkspace(current, folder))) ? 'done' : 'failed');
    } catch {
      setState('failed');
    }
  };

  if (state === 'skipped') return null;
  if (state === 'done' || state === 'failed') {
    return (
      <p className="muted" role="status" data-testid="guide-folder-result" data-ok={state === 'done'}>
        {state === 'done' ? copy.folderDone : copy.folderFailed}
      </p>
    );
  }
  return (
    <div className="ob-folder" data-testid="guide-folder-card">
      <p>
        <strong>{copy.folderCard}</strong>
      </p>
      <p className="muted">{copy.folderCardHint}</p>
      <div className="row ob-links">
        <button type="button" data-testid="guide-folder-pick" disabled={state === 'busy'} onClick={() => void pick()}>
          {copy.folderPick}
        </button>
        <button
          type="button"
          className="ob-link"
          data-testid="guide-folder-skip"
          onClick={() => {
            setState('skipped');
          }}
        >
          {copy.folderSkip}
        </button>
      </div>
    </div>
  );
}
