import { useAppStore } from '../../state/appStore';
import { copy, lineWords } from './copy';
import { DownloadProgress } from './ModelDownload';
import './modelDownload.css';

/**
 * One line below every page while Ollama downloads a model, and once more when that has ended: the download goes
 * on when the owner leaves the guide or closes Settings, and must not go on out of sight. Not drawn while one of
 * those two shows it in full.
 */
export function ModelDownloadBar() {
  const status = useAppStore((s) => s.modelDownload);
  const seen = useAppStore((s) => s.modelDownloadSeen);
  const inFull = useAppStore((s) => (s.downloadShown.guide && s.view === 'chat') || (s.downloadShown.settings && s.settingsOpen));
  const dismiss = useAppStore((s) => s.dismissModelDownload);
  const open = useAppStore((s) => s.setSettingsOpen);
  if (status.state === 'none' || inFull) return null;
  if (status.state !== 'running' && status.run === seen) return null;
  return (
    <section className="md-bar" data-testid="model-download-bar" data-state={status.state} aria-label={copy.title}>
      {/* Read out when it changes from running to over, not at every step of the figures. */}
      <span role="status">{lineWords(status)}</span>
      {status.state === 'running' && <DownloadProgress status={status} />}
      <span className="spacer" />
      <button type="button" data-testid="model-download-bar-show" onClick={() => open(true, 'model-download')}>
        {status.state === 'done' ? copy.setUp : copy.show}
      </button>
      {status.state !== 'running' && (
        <button type="button" className="ghost" data-testid="model-download-bar-close" onClick={dismiss}>
          {copy.close}
        </button>
      )}
    </section>
  );
}
