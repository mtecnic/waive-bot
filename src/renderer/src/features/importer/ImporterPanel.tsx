import { useEffect, useState } from 'react';
import type { ImportPreview, ImportSource, ImportSourceKind } from '../../../../shared/importer';
import { useAppStore } from '../../state/appStore';
import { ImportPreviewView } from './ImportPreviewView';
import { IMPORTER_COPY, SOURCE_NAMES, sourceButtonText } from './importerModel';
import './importer.css';

/**
 * In Settings: bring a setup over from Hermes or OpenClaw with an
 * item-by-item preview, and take a bot along as plain files. The folder is
 * read by the app's main process and never by this page; the page is given
 * names and sends back the ids the owner ticked.
 */
export function ImporterPanel() {
  const bots = useAppStore((s) => s.settings?.bots);
  const [sources, setSources] = useState<ImportSource[] | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [exported, setExported] = useState<{ botId: string; ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    // Existence only: nothing in either folder is read by looking for it.
    void window.waivebot.importer.detect().then(
      (found) => {
        if (!cancelled) setSources(found);
      },
      () => {
        if (!cancelled) setSources([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  /** The owner picks the folder in the system's own window; the app reads it and says what it found. */
  const choose = async (kind: ImportSourceKind): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const result = await window.waivebot.importer.chooseFolder(kind);
      if (result.ok) setPreview(result.preview);
      // Closing the folder window is not a mistake and gets no message.
      else if (result.reason !== 'cancelled') setError(result.message ?? IMPORTER_COPY.chooseFailed);
    } catch {
      setError(IMPORTER_COPY.chooseFailed);
    } finally {
      setBusy(false);
    }
  };

  const open = async (kind: ImportSourceKind, sourceId?: string): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const next = await window.waivebot.importer.preview(kind, sourceId);
      if (next === null) setError(`The ${SOURCE_NAMES[kind]} folder is no longer there.`);
      else setPreview(next);
    } catch {
      setError('The folder could not be read.');
    } finally {
      setBusy(false);
    }
  };

  const exportBot = async (botId: string): Promise<void> => {
    setExported(null);
    try {
      const result = await window.waivebot.importer.exportBot(botId);
      // No folder chosen: the owner closed the dialog, and there is nothing to say.
      if (!result.ok && result.message === undefined) return;
      setExported({ botId, ok: result.ok, text: result.ok ? `${result.message ?? 'Saved.'} It is in ${result.folder ?? 'the folder you chose'}.` : (result.message ?? 'The copy could not be saved.') });
    } catch {
      setExported({ botId, ok: false, text: 'The copy could not be saved.' });
    }
  };

  const found = (sources ?? []).filter((source) => source.found);
  return (
    <section aria-labelledby="settings-importer-title" data-testid="settings-importer">
      <h3 id="settings-importer-title">{IMPORTER_COPY.title}</h3>
      <p className="muted">{IMPORTER_COPY.intro}</p>
      {preview === null ? (
        <>
          {sources !== null && found.length === 0 && (
            <p className="muted" data-testid="importer-none">
              {IMPORTER_COPY.none}
            </p>
          )}
          {found.length > 0 && (
            <div className="row">
              {found.map((source) => (
                <button key={`${source.kind}:${source.id ?? ''}`} type="button" data-testid={source.id !== undefined ? `importer-open-${source.kind}-${source.id}` : `importer-open-${source.kind}`} disabled={busy} onClick={() => void open(source.kind, source.id)}>
                  {sourceButtonText(source)}
                </button>
              ))}
            </div>
          )}
          <h4>{IMPORTER_COPY.chooseTitle}</h4>
          <p className="muted">{IMPORTER_COPY.chooseWhy}</p>
          <p className="muted" data-testid="importer-wsl-hint">
            {IMPORTER_COPY.chooseWsl}
          </p>
          <div className="row">
            {(['hermes', 'openclaw'] as const).map((kind) => (
              <button key={kind} type="button" data-testid={`importer-choose-${kind}`} disabled={busy} onClick={() => void choose(kind)}>
                {IMPORTER_COPY.choose(SOURCE_NAMES[kind])}
              </button>
            ))}
          </div>
          {error !== null && (
            <p className="importer-error" role="alert" data-testid="importer-error">
              {error}
            </p>
          )}
        </>
      ) : (
        <>
          <ImportPreviewView key={preview.previewId} preview={preview} apply={(req) => window.waivebot.importer.apply(req)} onDecline={() => setPreview(null)} />
          <div className="row">
            <button type="button" data-testid="importer-close" onClick={() => setPreview(null)}>
              Close the preview
            </button>
          </div>
        </>
      )}

      <h4>{IMPORTER_COPY.exportTitle}</h4>
      <p className="muted">{IMPORTER_COPY.exportWhy}</p>
      <ul className="importer-export">
        {(bots ?? []).map((bot) => (
          <li key={bot.id}>
            <span>{bot.name}</span>
            <button type="button" data-testid={`importer-export-${bot.id}`} onClick={() => void exportBot(bot.id)}>
              Save a copy
            </button>
            {exported?.botId === bot.id && (
              <span className={exported.ok ? 'muted' : 'importer-error'} role="status" data-testid="importer-export-result">
                {exported.text}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
