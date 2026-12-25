import { useEffect, useRef, useState } from 'react';
import { sameEndpoint } from '../../../../shared/presets';
import { findOffer } from '../../../../shared/modelOffers';
import type { DownloadId } from '../../../../shared/modelOffers';
import type { ModelRef, Settings } from '../../../../shared/settings';
import { isLoopbackUrl } from '../../../../shared/url';
import { candidatesFromRuntimes, withCandidate } from '../onboarding/guideMachine';
import { HealthPanel } from '../onboarding/HealthPanel';
import { useAppStore } from '../../state/appStore';
import { copy, labelOf } from './copy';
import { endBelongsHere, ModelDownload } from './ModelDownload';

/**
 * "Download another model", under the providers in Settings: there while an Ollama on this computer is connected,
 * and as long as a download runs or has just ended (the line below every page leads here).
 */
export function ModelDownloadSettings({ settings, focus }: { settings: Settings; focus: boolean }) {
  const runtimes = useAppStore((s) => s.detect.runtimes);
  const status = useAppStore((s) => s.modelDownload);
  const seen = useAppStore((s) => s.modelDownloadSeen);
  const [open, setOpen] = useState(false);
  const section = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focus) section.current?.scrollIntoView({ block: 'center' });
  }, [focus]);

  const connected = settings.providers.some(
    (p) => p.enabled && isLoopbackUrl(p.baseUrl) && (p.preset === 'ollama' || runtimes.some((rt) => rt.kind === 'ollama' && sameEndpoint(rt.openaiBaseUrl, p.baseUrl))),
  );
  const pending = status.state === 'running' || (status.state !== 'none' && status.run !== seen && endBelongsHere(status, 'settings'));
  if (!connected && !pending) return null;
  const shown = open || pending;
  return (
    <div ref={section} data-testid="settings-model-download">
      {!pending && (
        <button type="button" data-testid="model-download-open" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? copy.hideList : copy.another}
        </button>
      )}
      {shown && <ModelDownload place="settings" whenDone={(offerId) => <Downloaded offerId={offerId} />} />}
    </div>
  );
}

/**
 * After the download: one press makes the model the everyday one, through the same step the guide takes, and runs
 * the same check. When the window Ollama gave it is too small, the check's own one-tap fix is offered beside it.
 */
function Downloaded({ offerId }: { offerId: DownloadId }) {
  const settings = useAppStore((s) => s.settings);
  const detect = useAppStore((s) => s.detect);
  const runDetect = useAppStore((s) => s.runDetect);
  const dismiss = useAppStore((s) => s.dismissModelDownload);
  const health = useAppStore((s) => s.health);
  const [used, setUsed] = useState<ModelRef | null>(null);
  const [failed, setFailed] = useState(false);
  const label = labelOf(offerId);
  const tag = findOffer(offerId)?.tag;
  const candidate = settings === null ? undefined : candidatesFromRuntimes(detect.runtimes, settings.providers).find((c) => c.modelId === tag && c.location === 'this-pc');

  // Taken into use: with that the download is dealt with, also when Settings is closed without "OK".
  const inUse = useRef(false);
  useEffect(
    () => () => {
      if (inUse.current) useAppStore.getState().dismissModelDownload();
    },
    [],
  );

  const check = (model: ModelRef): void => {
    inUse.current = true;
    setUsed(model);
    void useAppStore.getState().runHealthCheck(model);
  };
  const use = async (): Promise<void> => {
    const current = useAppStore.getState().settings;
    if (current === null || candidate === undefined) return;
    const chosen = withCandidate(current, candidate);
    const ok = chosen !== null && (await useAppStore.getState().saveSettings(chosen.settings));
    setFailed(!ok);
    if (ok) check(chosen.model);
  };

  const running = used !== null && health[used]?.status === 'checking';
  return (
    <>
      <p role="status" data-testid="model-download-done">
        {copy.done(label)}
      </p>
      {used !== null ? (
        <HealthPanel
          report={running ? undefined : health[used]?.report}
          running={running}
          simple={settings?.ui.simpleMode ?? true}
          model={used}
          {...(running && health[used]?.progress !== undefined ? { progress: health[used].progress } : {})}
          {...(running ? { onCancel: () => void useAppStore.getState().cancelHealthCheck(used) } : {})}
          onFixed={(copyOfIt) => check(copyOfIt ?? used)}
        />
      ) : candidate !== undefined ? (
        <p className="muted">{copy.useHint}</p>
      ) : detect.status === 'loading' ? (
        <p role="status">{copy.looking}</p>
      ) : (
        <p data-testid="model-download-not-found">{copy.notFound}</p>
      )}
      {failed && (
        <p className="inline-error" role="alert">
          {copy.notUsed}
        </p>
      )}
      <div className="row">
        {used === null && candidate !== undefined && (
          <button type="button" className="primary" data-testid="model-download-use" onClick={() => void use()}>
            {copy.use(label)}
          </button>
        )}
        {used === null && candidate === undefined && detect.status !== 'loading' && (
          <button type="button" data-testid="model-download-look" onClick={() => void runDetect()}>
            {copy.lookAgain}
          </button>
        )}
        {!running && (
          <button type="button" className={used === null ? 'ghost' : ''} data-testid="model-download-close" onClick={dismiss}>
            {copy.close}
          </button>
        )}
      </div>
    </>
  );
}
