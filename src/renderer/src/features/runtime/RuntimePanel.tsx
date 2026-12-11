import { useEffect, useState } from 'react';
import { RuntimeBackend, runtimeNotSetUp } from '../../../../shared/runtime';
import type { HardwareInfo, ManagedRuntimeSettings, ManagedRuntimeStatus, RuntimeCatalogue, RuntimeCatalogueEntry } from '../../../../shared/runtime';
import { MIN_LOCAL_CONTEXT } from '../../../../shared/settings';
import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { BACKEND_WORDS, copy, pagesWords, progressWords, sizeWords, smallWindowWarning, statusLine } from './copy';
import { canStart, contextAdvice, contextChoices, fileName, hardwareLine, isRunning } from './model';
import './runtime.css';

const SLOT_CHOICES = [1, 2, 3, 4] as const;

/**
 * In Settings: the model runner waivebot starts and looks after itself.
 *
 * The page never names a file: the two pick buttons open the system's own
 * dialog in the main process and get back what the owner chose there. It
 * shows what the host reports (the window per conversation is the one read
 * back from the running runner) and holds no state of its own beyond what
 * is being pressed. Nothing is downloaded without a press on Download, and
 * while the catalogue offers nothing the page says that downloading is not
 * switched on.
 */
export function RuntimePanel({ settings }: { settings: Settings }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const runtime = settings.runtime;
  const [status, setStatus] = useState<ManagedRuntimeStatus>(runtimeNotSetUp);
  const [hardware, setHardware] = useState<HardwareInfo | null>(null);
  const [catalogue, setCatalogue] = useState<RuntimeCatalogue | null>(null);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const api = window.waivebot.runtime;
    const off = api.onStatus((next) => {
      if (live) setStatus(next);
    });
    void api.status().then(
      (next) => {
        if (live) setStatus(next);
      },
      () => undefined,
    );
    void api.hardware().then(
      (next) => {
        if (live) setHardware(next);
      },
      () => undefined,
    );
    void api.catalogue().then(
      (next) => {
        if (live) setCatalogue(next);
      },
      () => undefined,
    );
    return () => {
      live = false;
      off();
    };
  }, []);

  const save = async (patch: Partial<ManagedRuntimeSettings>): Promise<boolean> => {
    const current = useAppStore.getState().settings ?? settings;
    const ok = await saveSettings({ ...current, runtime: { ...current.runtime, ...patch } });
    setNotice(ok ? null : copy.saveFailed);
    return ok;
  };

  /** Runs one press of a button; a second press while it runs does nothing. */
  const act = (work: () => Promise<void>): void => {
    if (working) return;
    setWorking(true);
    setNotice(null);
    work()
      .catch(() => setNotice(copy.actionFailed))
      .finally(() => setWorking(false));
  };

  const pick = (which: 'binaryPath' | 'modelPath'): void =>
    act(async () => {
      const chosen = which === 'binaryPath' ? await window.waivebot.runtime.pickBinary() : await window.waivebot.runtime.pickModel();
      if (chosen !== null) await save({ [which]: chosen });
    });

  const forget = (which: 'binaryPath' | 'modelPath'): void =>
    act(async () => {
      const current = useAppStore.getState().settings ?? settings;
      const { [which]: _dropped, ...rest } = current.runtime;
      const ok = await saveSettings({ ...current, runtime: rest });
      setNotice(ok ? null : copy.saveFailed);
    });

  const start = (): void =>
    act(async () => {
      // Switched on first: the host stops a runner whose switch is off.
      if (!runtime.enabled && !(await save({ enabled: true }))) return;
      setStatus(await window.waivebot.runtime.start());
    });

  const stop = (): void =>
    act(async () => {
      setStatus(await window.waivebot.runtime.stop());
    });

  const install = (entry: RuntimeCatalogueEntry, quant: string): void =>
    act(async () => {
      if (!(await save({ catalogueModelId: entry.id, quant }))) return;
      const result = await window.waivebot.runtime.install({ modelId: entry.id, quant });
      if (result.message !== undefined) setNotice(result.message);
    });

  const removeDownloads = (): void =>
    act(async () => {
      const result = await window.waivebot.runtime.remove();
      if (result.message !== undefined) setNotice(result.message);
    });

  const running = isRunning(status);
  const startable = canStart(runtime, status);
  const models = catalogue?.models ?? [];
  const perSlot = status.state === 'ready' ? status.perSlotContext : undefined;

  return (
    <section className="feature-view" data-testid="settings-runtime" aria-labelledby="runtime-title">
      <h3 id="runtime-title">{copy.title}</h3>
      <div className="rt-panel" data-testid="runtime-panel">
        <p>{copy.intro}</p>
        <p className="rt-note" data-testid="runtime-untested-note">
          {copy.untested}
        </p>

        <p className="rt-status" data-testid="runtime-status" data-state={status.state} role="status">
          {statusLine(status)}
        </p>
        {status.state === 'ready' && (
          <p className="rt-help" data-testid="runtime-where-next">
            {copy.whereNext}
          </p>
        )}
        {perSlot !== undefined && perSlot < MIN_LOCAL_CONTEXT && (
          <p className="rt-note" data-testid="runtime-small-window">
            {smallWindowWarning(perSlot, MIN_LOCAL_CONTEXT)}
          </p>
        )}
        {status.state === 'failed' && status.error !== undefined && (
          <p className="rt-error" data-testid="runtime-error" role="alert">
            {status.error}
          </p>
        )}
        {status.state === 'downloading' && status.progress !== undefined && (
          <div className="rt-progress" data-testid="runtime-progress">
            <progress
              aria-label={progressWords(status.progress)}
              {...(status.progress.totalBytes !== undefined && status.progress.totalBytes > 0 ? { max: status.progress.totalBytes, value: Math.min(status.progress.receivedBytes, status.progress.totalBytes) } : {})}
            />
            <div className="row">
              <span>{progressWords(status.progress)}</span>
              <span className="spacer" />
              <button type="button" data-testid="runtime-cancel-install" onClick={() => void window.waivebot.runtime.cancelInstall()}>
                {copy.cancelDownload}
              </button>
            </div>
          </div>
        )}

        <div className="rt-field">
          <span className="rt-label">{copy.runnerLabel}</span>
          <span className="rt-file" data-testid="runtime-binary-name" title={runtime.binaryPath ?? ''}>
            {runtime.binaryPath !== undefined ? fileName(runtime.binaryPath) : models.length > 0 ? copy.runnerInstalled : copy.runnerNone}
          </span>
          <div className="row">
            <button type="button" data-testid="runtime-pick-binary" disabled={working || running} onClick={() => pick('binaryPath')}>
              {copy.pickRunner}
            </button>
            {runtime.binaryPath !== undefined && (
              <button type="button" className="ghost" data-testid="runtime-forget-binary" disabled={working || running} onClick={() => forget('binaryPath')}>
                {copy.forgetRunner}
              </button>
            )}
          </div>
          <span className="rt-help">{copy.runnerHelp}</span>
        </div>

        <div className="rt-field">
          <span className="rt-label">{copy.modelLabel}</span>
          <span className="rt-file" data-testid="runtime-model-name" title={runtime.modelPath ?? ''}>
            {runtime.modelPath !== undefined ? fileName(runtime.modelPath) : runtime.catalogueModelId !== undefined ? `${runtime.catalogueModelId}${runtime.quant !== undefined ? ` (${runtime.quant})` : ''}` : copy.modelNone}
          </span>
          <div className="row">
            <button type="button" data-testid="runtime-pick-model" disabled={working || running} onClick={() => pick('modelPath')}>
              {copy.pickModel}
            </button>
            {runtime.modelPath !== undefined && (
              <button type="button" className="ghost" data-testid="runtime-forget-model" disabled={working || running} onClick={() => forget('modelPath')}>
                {copy.forgetRunner}
              </button>
            )}
          </div>
          <span className="rt-help">{copy.modelHelp}</span>
        </div>

        {catalogue !== null && models.length === 0 && (
          <p className="rt-note" data-testid="runtime-download-off-note">
            {copy.downloadOff}
          </p>
        )}
        {catalogue !== null && models.length > 0 && (
          <div className="rt-field" data-testid="runtime-install">
            <span className="rt-label">{copy.installTitle}</span>
            <span className="rt-help">{copy.installNote(catalogue.downloadHosts)}</span>
            <ul className="rt-models">
              {models.map((entry) => (
                <ModelRow key={entry.id} entry={entry} disabled={working || running || status.state === 'downloading'} onInstall={(quant) => install(entry, quant)} />
              ))}
            </ul>
            <span className="rt-help">{copy.catalogueDate(catalogue.date)}</span>
            <div className="row">
              <button type="button" className="danger" data-testid="runtime-remove" disabled={working || status.state === 'downloading'} onClick={removeDownloads}>
                {copy.removeDownloads}
              </button>
            </div>
          </div>
        )}

        <div className="rt-field">
          <label htmlFor="runtime-context">{copy.contextLabel}</label>
          <select
            id="runtime-context"
            data-testid="runtime-context"
            value={runtime.contextTokens}
            disabled={working}
            onChange={(e) => {
              const value = Number(e.target.value);
              act(async () => {
                await save({ contextTokens: value });
              });
            }}
          >
            {contextChoices(runtime.contextTokens).map((tokens) => (
              <option key={tokens} value={tokens}>
                {`${tokens.toLocaleString('en-US')} tokens (${pagesWords(tokens)})`}
              </option>
            ))}
          </select>
          <span className="rt-help" data-testid="runtime-context-advice">
            {contextAdvice(hardware, runtime.contextTokens)}
          </span>
          <span className="rt-help">{copy.contextHelp}</span>
          {hardware !== null && (
            <span className="rt-help" data-testid="runtime-hardware">
              {hardwareLine(hardware)}
            </span>
          )}
        </div>

        <div className="rt-field">
          <label htmlFor="runtime-parallel">{copy.parallelLabel}</label>
          <select
            id="runtime-parallel"
            data-testid="runtime-parallel"
            value={runtime.parallel}
            disabled={working}
            onChange={(e) => {
              const value = Number(e.target.value);
              act(async () => {
                await save({ parallel: value });
              });
            }}
          >
            {[...new Set([...SLOT_CHOICES, runtime.parallel])].sort((a, b) => a - b).map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
          <span className="rt-help">{copy.parallelHelp}</span>
        </div>

        <div className="rt-field">
          <label htmlFor="runtime-backend">{copy.backendLabel}</label>
          <select
            id="runtime-backend"
            data-testid="runtime-backend"
            value={runtime.backend}
            disabled={working}
            onChange={(e) => {
              const parsed = RuntimeBackend.safeParse(e.target.value);
              if (!parsed.success) return;
              act(async () => {
                await save({ backend: parsed.data });
              });
            }}
          >
            {RuntimeBackend.options.map((backend) => (
              <option key={backend} value={backend}>
                {BACKEND_WORDS[backend]}
              </option>
            ))}
          </select>
        </div>

        <label className="row">
          <input
            type="checkbox"
            data-testid="runtime-autostart"
            checked={runtime.autoStart}
            disabled={working}
            onChange={(e) => {
              const on = e.target.checked;
              act(async () => {
                await save(on ? { autoStart: true, enabled: true } : { autoStart: false });
              });
            }}
          />
          {copy.autoStart}
        </label>

        <div className="row">
          <button type="button" className="primary" data-testid="runtime-start" disabled={working || !startable} onClick={start}>
            {status.state === 'starting' ? copy.starting : copy.start}
          </button>
          <button type="button" data-testid="runtime-stop" disabled={working || !running} onClick={stop}>
            {copy.stop}
          </button>
          {!startable && !running && status.state !== 'downloading' && <span className="rt-help">{copy.chooseBothFirst}</span>}
        </div>
        {notice !== null && (
          <p className="rt-help" data-testid="runtime-notice" role="status">
            {notice}
          </p>
        )}
      </div>
    </section>
  );
}

function ModelRow({ entry, disabled, onInstall }: { entry: RuntimeCatalogueEntry; disabled: boolean; onInstall(quant: string): void }) {
  const [quant, setQuant] = useState(entry.recommendedQuant ?? entry.quants[0]?.quant ?? '');
  return (
    <li data-testid={`runtime-model-${entry.id}`}>
      <strong>{entry.label}</strong>
      <p className="rt-help">{entry.note}</p>
      <div className="row">
        <select aria-label={`Size of ${entry.label}`} value={quant} disabled={disabled} onChange={(e) => setQuant(e.target.value)}>
          {entry.quants.map((option) => (
            <option key={option.quant} value={option.quant}>
              {`${option.quant}, ${sizeWords(option.bytes)}${option.quant === entry.recommendedQuant ? ` (${copy.fitsThisComputer})` : ''}`}
            </option>
          ))}
        </select>
        <button type="button" data-testid={`runtime-install-${entry.id}`} disabled={disabled || quant === ''} onClick={() => onInstall(quant)}>
          {copy.installButton}
        </button>
        {entry.recommendedQuant === undefined && <span className="rt-help">{copy.tooBig}</span>}
      </div>
    </li>
  );
}
