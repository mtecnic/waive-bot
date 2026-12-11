import { useState } from 'react';
import type { ImportPreview, ImportResult } from '../../../../shared/importer';
import { applyRequest, canTick, grouped, IMPORTER_COPY, initialSelection, KIND_TITLES, resultLines, sizeWords, SOURCE_NAMES, toggled, withSecrets } from './importerModel';
import type { Selection } from './importerModel';
import './importer.css';

export interface ImportPreviewViewProps {
  preview: ImportPreview;
  /** Carries the import out. The page never sees a file or a key: it sends ids. */
  apply(req: Parameters<typeof window.waivebot.importer.apply>[0]): Promise<ImportResult>;
  onDecline(): void;
  onDone?(result: ImportResult): void;
}

/**
 * The item-by-item preview of another app's setup, and the one button that
 * brings the ticked items across. Every name and note here was read from a
 * folder this app does not control: it is drawn as text, and nothing in it
 * is a link, markup or an instruction.
 */
export function ImportPreviewView({ preview, apply, onDecline, onDone }: ImportPreviewViewProps) {
  const [selection, setSelection] = useState<Selection>(() => initialSelection(preview));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);

  if (result !== null) {
    const lines = resultLines(preview, result);
    return (
      <div className="importer-result" data-testid="importer-result" data-ok={result.ok ? 'true' : 'false'} data-imported={result.imported.length} role="status">
        <p>{lines.headline}</p>
        {lines.skipped.length > 0 && (
          <>
            <p className="muted">Not brought over:</p>
            <ul>
              {lines.skipped.map((skip) => (
                <li key={skip.name}>
                  <strong>{skip.name}</strong>: {skip.why}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    );
  }

  const send = async (): Promise<void> => {
    const request = applyRequest(preview, selection);
    if (!request.ok) return setError(request.error);
    setBusy(true);
    setError(null);
    try {
      const outcome = await apply(request.req);
      setResult(outcome);
      onDone?.(outcome);
    } catch {
      setError('That did not work. Nothing more was brought over. Open the preview again to see where things stand.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="importer-preview" data-testid="importer-preview" data-kind={preview.kind}>
      <p>
        This is what is in your {SOURCE_NAMES[preview.kind]} folder (<span className="importer-path">{preview.path}</span>). Tick what you want to bring across.
      </p>
      <p className="muted" data-testid="importer-unverified">
        {IMPORTER_COPY.unverified}
      </p>

      {grouped(preview).map((group) =>
        group.kind === 'left-behind' ? (
          <details key={group.kind} className="importer-group" data-testid="importer-left-behind">
            <summary>
              {IMPORTER_COPY.leftBehind} ({group.items.length})
            </summary>
            <p className="muted">{IMPORTER_COPY.leftBehindWhy}</p>
            <ul className="importer-items">
              {group.items.map((item) => (
                <li key={item.id} data-testid={`importer-item-${item.id}`}>
                  <span className="importer-name">{item.name}</span> <span className="muted">{sizeWords(item.bytes)}</span>
                  <div className="muted">{item.detail}</div>
                </li>
              ))}
            </ul>
          </details>
        ) : (
          <fieldset key={group.kind} className="importer-group" data-kind={group.kind}>
            <legend>{KIND_TITLES[group.kind]}</legend>
            {group.kind === 'secret' && (
              <>
                <label className="importer-check">
                  <input type="checkbox" data-testid="importer-secrets-optin" checked={selection.importSecrets} onChange={(event) => setSelection(withSecrets(selection, preview, event.target.checked))} />
                  {IMPORTER_COPY.secretsOptIn}
                </label>
                <p className="muted">{IMPORTER_COPY.secretsWhy}</p>
              </>
            )}
            <ul className="importer-items">
              {group.items.map((item) => (
                <li key={item.id} data-testid={group.kind === 'secret' ? `importer-secret-${item.name}` : `importer-item-${item.id}`} data-importable={item.importable ? 'true' : 'false'}>
                  <label className="importer-check">
                    {item.importable ? (
                      <input
                        type="checkbox"
                        data-testid={`importer-item-toggle-${item.id}`}
                        checked={selection.ticked.has(item.id) && canTick(item, selection)}
                        disabled={!canTick(item, selection)}
                        onChange={(event) => setSelection(toggled(selection, item, event.target.checked))}
                      />
                    ) : (
                      <span className="importer-not" aria-hidden="true">
                        –
                      </span>
                    )}
                    <span className="importer-name">{item.name}</span> <span className="muted">{sizeWords(item.bytes)}</span>
                  </label>
                  <div className="muted">{item.detail}</div>
                  {item.note !== undefined && <div className={item.importable && item.kind !== 'secret' && item.kind !== 'skill' ? 'importer-excerpt' : 'importer-note'}>{item.note}</div>}
                </li>
              ))}
            </ul>
          </fieldset>
        ),
      )}

      <label className="importer-botname">
        {IMPORTER_COPY.botName}
        <input data-testid="importer-bot-name" value={selection.botName} maxLength={80} onChange={(event) => setSelection({ ...selection, botName: event.target.value })} />
      </label>
      <p className="muted">{IMPORTER_COPY.botNote}</p>
      {error !== null && (
        <p className="importer-error" role="alert" data-testid="importer-error">
          {error}
        </p>
      )}
      <div className="row">
        <button type="button" className="primary" data-testid="importer-apply" disabled={busy} onClick={() => void send()}>
          {IMPORTER_COPY.apply}
        </button>
        <button type="button" data-testid="importer-decline" disabled={busy} onClick={onDecline}>
          {IMPORTER_COPY.decline}
        </button>
      </div>
    </div>
  );
}
