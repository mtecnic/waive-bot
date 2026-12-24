import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { MODEL_OFFERS, offersFor } from '../../../../shared/modelOffers';
import type { ModelDownloadStatus, ModelOffer, ModelOfferId, StartModelDownloadResult } from '../../../../shared/modelOffers';
import { useAppStore } from '../../state/appStore';
import type { DownloadPlace } from '../../state/appStore';
import { canGoOn, copy, endedWords, labelOf, memoryWords } from './copy';
import './modelDownload.css';

type Refused = Extract<StartModelDownloadResult, { ok: false }>;
type Notice = { kind: 'refused'; offerId: ModelOfferId; why: Refused } | { kind: 'failed' };

/** The bar and what it says. The bar has no length while there is nothing to measure. */
export function DownloadProgress({ status }: { status: Extract<ModelDownloadStatus, { state: 'running' }> }) {
  const words = status.phase === 'starting' ? copy.starting : status.phase === 'checking' ? copy.checking : copy.progress(status.doneBytes, status.totalBytes);
  return (
    <div className="md-progress" data-testid="model-download-progress" data-phase={status.phase}>
      <progress aria-label={copy.running(labelOf(status.offerId))} {...(status.phase === 'downloading' ? { max: status.totalBytes, value: Math.min(status.doneBytes, status.totalBytes) } : {})} />
      <span data-testid="model-download-words">{words}</span>
    </div>
  );
}

function refusedWords(why: Refused): string {
  switch (why.reason) {
    case 'busy':
      return copy.busy;
    case 'no-ollama':
      return copy.noOllama;
    case 'too-big':
      return copy.tooBig;
    case 'low-disk':
      return copy.lowDisk(why.freeBytes, why.neededBytes);
  }
}

/**
 * Models the owner can have Ollama download, and the download itself while there is one. Shown in the guide and
 * in Settings; both show the same download, because there is only one.
 *
 * Nothing here starts by itself: every request to Ollama begins with a press of one of these buttons, and it
 * names a row of the app's own list. `whenDone` draws what comes after a finished download.
 */
export function ModelDownload({ place, whenDone }: { place: DownloadPlace; whenDone?: (offerId: ModelOfferId) => ReactNode }) {
  const status = useAppStore((s) => s.modelDownload);
  const seen = useAppStore((s) => s.modelDownloadSeen);
  const dismiss = useAppStore((s) => s.dismissModelDownload);
  const setShown = useAppStore((s) => s.setDownloadShown);
  /** null while it is being read; 0 when it cannot be. */
  const [memory, setMemory] = useState<number | null>(null);
  const [starting, setStarting] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    let live = true;
    window.waivebot.runtime.hardware().then(
      (hardware) => {
        if (live) setMemory(hardware?.ramBytes ?? 0);
      },
      () => {
        if (live) setMemory(0);
      },
    );
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    setShown(place, true);
    return () => setShown(place, false);
  }, [place, setShown]);

  const start = async (offerId: ModelOfferId, anyway = false): Promise<void> => {
    if (starting) return;
    setStarting(true);
    setNotice(null);
    try {
      const answer = await window.waivebot.providers.startModelDownload({ offerId, ...(anyway ? { anyway: true as const } : {}) });
      if (!answer.ok) setNotice({ kind: 'refused', offerId, why: answer });
    } catch {
      setNotice({ kind: 'failed' });
    } finally {
      setStarting(false);
    }
  };

  const refusal = notice !== null && (
    <div className="md-notice" role="alert" data-testid="model-download-refused" data-reason={notice.kind === 'refused' ? notice.why.reason : 'failed'}>
      <p>{notice.kind === 'refused' ? refusedWords(notice.why) : copy.notStarted}</p>
      {notice.kind === 'refused' && notice.why.reason === 'low-disk' && (
        <button type="button" data-testid="model-download-anyway" disabled={starting} onClick={() => void start(notice.offerId, true)}>
          {copy.anyway}
        </button>
      )}
    </div>
  );

  if (status.state === 'running') {
    return (
      <section className="md" data-testid="model-download" data-state="running">
        <p>{copy.running(labelOf(status.offerId))}</p>
        <DownloadProgress status={status} />
        <p className="muted">{copy.goesOn}</p>
        <div className="row">
          <button type="button" data-testid="model-download-stop" onClick={() => void window.waivebot.providers.cancelModelDownload().catch(() => undefined)}>
            {copy.stop}
          </button>
        </div>
      </section>
    );
  }

  if ((status.state === 'failed' || status.state === 'cancelled') && status.run !== seen) {
    const goOn = canGoOn(status);
    return (
      <section className="md" data-testid="model-download" data-state={status.state} {...(status.state === 'failed' ? { 'data-reason': status.reason } : {})}>
        <p role="status" data-testid="model-download-ended">
          {labelOf(status.offerId)}: {endedWords(status)}
        </p>
        {/* Plain text, clipped by the agent host: these are Ollama's words, not the app's. */}
        {status.state === 'failed' && status.said !== undefined && <p className="muted md-said">{copy.said(status.said)}</p>}
        {refusal}
        <div className="row">
          {!(status.state === 'failed' && status.reason === 'not-in-library') && (
            <button type="button" className="primary" data-testid="model-download-again" disabled={starting} onClick={() => void start(status.offerId)}>
              {goOn ? copy.goOn : copy.tryAgain}
            </button>
          )}
          <button
            type="button"
            data-testid="model-download-other"
            onClick={() => {
              setNotice(null);
              dismiss();
            }}
          >
            {copy.chooseOther}
          </button>
        </div>
      </section>
    );
  }

  if (status.state === 'done' && status.run !== seen && whenDone !== undefined) {
    return (
      <section className="md" data-testid="model-download" data-state="done">
        {whenDone(status.offerId)}
      </section>
    );
  }

  return (
    <section className="md" data-testid="model-download" data-state="offers">
      <Offers memory={memory} disabled={starting} onPick={(row) => void start(row.id)} />
      {refusal}
    </section>
  );
}

function Offers({ memory, disabled, onPick }: { memory: number | null; disabled: boolean; onPick: (row: ModelOffer) => void }) {
  if (memory === null) return <p role="status">{copy.reading}</p>;
  if (memory <= 0) return <p data-testid="model-download-none">{copy.memoryUnknown}</p>;
  const rows = offersFor(memory);
  if (rows.length === 0) return <p data-testid="model-download-none">{copy.nothingFits(memoryWords(memory))}</p>;
  const larger = MODEL_OFFERS.length - rows.length;
  return (
    <>
      <strong>{copy.title}</strong>
      <p>{copy.intro}</p>
      {/* Before the list, and no row is painted as the one to take: the largest that fits is not the best choice everywhere. */}
      <p>{copy.order}</p>
      <ul className="md-offers">
        {rows.map((row) => (
          <li key={row.id}>
            <button type="button" className="ob-choice" data-testid={`model-offer-${row.id}`} disabled={disabled} onClick={() => onPick(row)}>
              <span className="ob-choice-label">
                {copy.download(row.label)} <span className="md-fits">{copy.fits}</span>
              </span>
              <span className="ob-choice-hint">{copy.offerHint(row)}</span>
            </button>
          </li>
        ))}
      </ul>
      {larger > 0 && (
        <p className="muted" data-testid="model-download-larger">
          {copy.tooLarge(larger, memoryWords(memory))}
        </p>
      )}
      <p className="muted" data-testid="model-download-untested">
        {copy.untested}
      </p>
    </>
  );
}
