import { useState } from 'react';
import type { ImportPreview, ImportSource, ImportSourceKind } from '../../../../shared/importer';
import { ImportPreviewView } from './ImportPreviewView';
import { foundNames, IMPORTER_COPY, SOURCE_NAMES } from './importerModel';
import './importer.css';

/**
 * The first-run offer (O7), shown by the guide after the handoff and only
 * when a Hermes or OpenClaw folder was found on this computer. It is never
 * the first question, and declining it is one tap. Until the owner opens a
 * preview nothing in the folder has been read; until they press "Bring
 * these across" nothing has been copied.
 */
export function ImporterCard({ sources, onDone }: { sources: ImportSource[]; onDone: () => void }) {
  const found = sources.filter((source) => source.found);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [finished, setFinished] = useState(false);
  if (found.length === 0) return null;

  const open = async (kind: ImportSourceKind): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const next = await window.waivebot.importer.preview(kind);
      if (next === null) setError(`The ${SOURCE_NAMES[kind]} folder is no longer there.`);
      else setPreview(next);
    } catch {
      setError('The folder could not be read.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ob-message importer-card" data-testid="importer-card">
      {preview === null ? (
        <>
          <p>{IMPORTER_COPY.cardFound(foundNames(found.map((source) => source.kind)))}</p>
          <p className="muted">{IMPORTER_COPY.cardHint}</p>
          {error !== null && (
            <p className="importer-error" role="alert">
              {error}
            </p>
          )}
          <div className="row">
            {found.map((source) => (
              <button key={source.kind} type="button" className="primary" data-testid={`importer-open-${source.kind}`} disabled={busy} onClick={() => void open(source.kind)}>
                Show me what is in {SOURCE_NAMES[source.kind]}
              </button>
            ))}
            <button type="button" data-testid="importer-decline" disabled={busy} onClick={onDone}>
              {IMPORTER_COPY.decline}
            </button>
          </div>
        </>
      ) : (
        <>
          <ImportPreviewView key={preview.previewId} preview={preview} apply={(req) => window.waivebot.importer.apply(req)} onDecline={onDone} onDone={() => setFinished(true)} />
          {finished && (
            <div className="row">
              <button type="button" data-testid="importer-close" onClick={onDone}>
                Close
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
