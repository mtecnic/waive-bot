import { useAppStore } from '../../state/appStore';
import { copy, lineWords } from './copy';
import { DownloadProgress, endBelongsHere } from './ModelDownload';
import './modelDownload.css';

/**
 * One line below every page while Ollama downloads a model, and once more when that has ended: the download goes
 * on when the owner leaves the guide or closes Settings, and must not go on out of sight. Not drawn while one of
 * those two, or the Memory page, shows it in full.
 */
export function ModelDownloadBar() {
  const status = useAppStore((s) => s.modelDownload);
  const seen = useAppStore((s) => s.modelDownloadSeen);
  const inFull = useAppStore((s) => {
    const { guide, settings, memory } = s.downloadShown;
    const running = s.modelDownload.state === 'running';
    return (((guide && s.view === 'chat') || (settings && s.settingsOpen)) && (running || endBelongsHere(s.modelDownload, 'settings'))) || (memory && s.view === 'memory' && (running || endBelongsHere(s.modelDownload, 'memory')));
  });
  const dismiss = useAppStore((s) => s.dismissModelDownload);
  const openSettings = useAppStore((s) => s.setSettingsOpen);
  const setView = useAppStore((s) => s.setView);
  if (status.state === 'none' || inFull) return null;
  if (status.state !== 'running' && status.run === seen) return null;
  const open = (): void => {
    if (!endBelongsHere(status, 'memory')) return openSettings(true, 'model-download');
    openSettings(false);
    setView('memory');
  };
  return (
    <section className="md-bar" data-testid="model-download-bar" data-state={status.state} aria-label={copy.title}>
      {/* Read out when it changes from running to over, not at every step of the figures. */}
      <span role="status">{lineWords(status)}</span>
      {status.state === 'running' && <DownloadProgress status={status} />}
      <span className="spacer" />
      <button type="button" data-testid="model-download-bar-show" onClick={open}>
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
