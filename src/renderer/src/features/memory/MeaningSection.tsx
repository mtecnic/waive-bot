import { useCallback, useEffect, useRef, useState } from 'react';
import type { MeaningModel, MeaningModels, MeaningStatus } from '../../../../shared/meaning';
import { findOffer, MEANING_OFFER } from '../../../../shared/modelOffers';
import { splitModelRef } from '../../../../shared/settings';
import type { ModelRef } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { labelOf } from '../modelDownload/copy';
import { ModelDownload } from '../modelDownload/ModelDownload';
import { statusWords, words } from './meaningWords';

type Listing = { state: 'reading' | 'failed' } | ({ state: 'ready' } & MeaningModels);

/**
 * "Find by meaning": which model does it, or none. Off until the owner picks one. A model that does not run on
 * this computer is only taken after the owner read where the memory would go, and said yes.
 */
export function MeaningSection() {
  const chosen = useAppStore((s) => s.settings?.roles.memory);
  // The services as far as they matter here: another one connected, switched off or moved means another list.
  const services = useAppStore((s) => JSON.stringify((s.settings?.providers ?? []).map((p) => [p.id, p.label, p.enabled, p.baseUrl, p.local, p.location, p.adapter, p.preset])));
  const changed = useAppStore((s) => s.meaningEnded);
  const download = useAppStore((s) => s.modelDownload);
  const seen = useAppStore((s) => s.modelDownloadSeen);
  const [listing, setListing] = useState<Listing>({ state: 'reading' });
  const [status, setStatus] = useState<MeaningStatus | null>(null);
  const [asked, setAsked] = useState<MeaningModel | null>(null);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);

  const read = useCallback(() => {
    const mine = ++request.current;
    setListing((before) => (before.state === 'ready' ? before : { state: 'reading' }));
    window.waivebot.memory.meaningModels().then(
      (models) => {
        if (mine === request.current) setListing({ state: 'ready', ...models });
      },
      () => {
        if (mine === request.current) setListing({ state: 'failed' });
      },
    );
  }, []);
  // A download that is over changes what Ollama has.
  const arrived = download.state === 'done' ? download.run : null;
  // An Ollama that passes the chosen model on by now has another place for it in the list, too.
  const passedOnBy = status?.passedOnBy ?? null;
  useEffect(read, [read, services, arrived, passedOnBy]);
  // What the list and an open question say about where the memory would go was true of the services as they were.
  useEffect(() => {
    setAsked(null);
    setListing({ state: 'reading' });
  }, [services, passedOnBy]);

  // And so does a service that is back: what it has was missing from the list.
  const trouble = status?.trouble ?? null;
  const before = useRef(trouble);
  useEffect(() => {
    if (before.current !== null && trouble === null) read();
    before.current = trouble;
  }, [read, trouble]);

  useEffect(() => {
    let pushed = false;
    const stop = window.waivebot.memory.onMeaning((next) => {
      pushed = true;
      setStatus(next);
    });
    window.waivebot.memory.meaning().then(
      (now) => {
        if (!pushed) setStatus(now);
      },
      () => undefined,
    );
    return () => {
      stop();
      request.current += 1;
    };
  }, []);

  const save = async (model: ModelRef | null): Promise<boolean> => {
    // Read at call time: something else may have been saved while the question stood there.
    const current = useAppStore.getState().settings;
    if (current === null) return false;
    const { memory: _before, ...others } = current.roles;
    const ok = await useAppStore.getState().saveSettings({ ...current, roles: model === null ? others : { ...others, memory: model } });
    setFailed(!ok);
    if (ok) setAsked(null);
    return ok;
  };
  const pick = (model: MeaningModel): void => {
    if (model.where === 'this-pc') void save(model.ref);
    else setAsked(model);
  };

  const models = listing.state === 'ready' ? listing.models : [];
  const byService = [...new Set(models.map((m) => splitModelRef(m.ref).providerId))].map((id) => models.filter((m) => splitModelRef(m.ref).providerId === id));
  const known = models.some((m) => m.ref === chosen);
  const own = download.state !== 'none' && download.offerId === MEANING_OFFER.id;
  // While Ollama fetches the model, and until the owner has seen how that ended.
  const downloading = own && (download.state === 'running' || download.run !== seen);
  const offer = downloading || (listing.state === 'ready' && models.length === 0 && listing.ollamaHere);
  // The settings do not say that Ollama passes a model on; the part that asks for it found out.
  const ended = changed ?? (passedOnBy !== null ? ({ service: passedOnBy, why: 'passed-on' } as const) : null);
  const says = chosen !== undefined && status !== null && status.model === chosen ? statusWords(status) : null;

  return (
    <section className="memory-meaning" data-testid="memory-meaning" aria-label={words.title}>
      <h3>{words.title}</h3>
      <p className="muted">{words.intro}</p>

      {(models.length > 0 || chosen !== undefined) && (
        <div className="row">
          <label className="memory-scope-label">
            {words.label}
            <select
              data-testid="memory-meaning-model"
              value={asked?.ref ?? chosen ?? ''}
              onChange={(e) => {
                setAsked(null);
                setFailed(false);
                if (e.target.value === (chosen ?? '')) return;
                const model = models.find((m) => m.ref === e.target.value);
                if (model !== undefined) pick(model);
                else if (e.target.value === '') void save(null);
              }}
            >
              <option value="">{words.off}</option>
              {chosen !== undefined && !known && <option value={chosen}>{listing.state === 'reading' ? splitModelRef(chosen).modelId : words.gone(splitModelRef(chosen).modelId)}</option>}
              {byService.map((list) => (
                <optgroup key={list[0]?.ref} label={list[0]?.service ?? ''}>
                  {list.map((model) => (
                    <option key={model.ref} value={model.ref}>
                      {words.place(model)}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
        </div>
      )}

      {asked !== null && (
        <div className="memory-meaning-ask" data-testid="memory-meaning-ask" role="alertdialog" aria-label={words.askTitle(asked)}>
          <strong>{words.askTitle(asked)}</strong>
          <p>{words.ask(asked)}</p>
          <div className="row">
            <button type="button" className="primary" data-testid="memory-meaning-yes" onClick={() => void save(asked.ref)}>
              {words.yes(asked)}
            </button>
            <button type="button" data-testid="memory-meaning-no" onClick={() => setAsked(null)}>
              {words.no}
            </button>
          </div>
        </div>
      )}
      {failed && (
        <p className="memory-message memory-message-error" role="alert">
          {words.notSaved}
        </p>
      )}

      {chosen === undefined && ended !== null && (
        <p className="memory-message" role="status" data-testid="memory-meaning-ended">
          {words.ended(ended)}
        </p>
      )}

      {says !== null && (
        <div role="status">
          <p
            className={status?.trouble != null ? 'memory-message memory-message-error' : 'muted'}
            data-testid="memory-meaning-status"
            data-trouble={status?.trouble ?? 'none'}
            data-ready={status?.looked === true && status.trouble === null && status.ready === status.lines}
          >
            {says.main}
          </p>
          {says.more.map((sentence) => (
            <p key={sentence} className="muted" data-testid="memory-meaning-more">
              {sentence}
            </p>
          ))}
        </div>
      )}

      {listing.state === 'reading' && <p className="muted">{words.reading}</p>}
      {listing.state === 'failed' && (
        <p className="muted">
          {words.listFailed}{' '}
          <button type="button" onClick={read}>
            {words.again}
          </button>
        </p>
      )}
      {listing.state === 'ready' && models.length === 0 && listing.silent.length === 0 && !offer && (
        <p className="muted" data-testid="memory-meaning-none">
          {words.none}
        </p>
      )}
      {listing.state === 'ready' && listing.silent.length > 0 && (
        <p className="muted" data-testid="memory-meaning-silent">
          {words.silent(listing.silent)}{' '}
          <button type="button" data-testid="memory-meaning-again" onClick={read}>
            {words.again}
          </button>
        </p>
      )}
      {offer && (
        <ModelDownload place="memory" only={MEANING_OFFER} whenDone={(offerId) => <Arrived label={labelOf(offerId)} model={models.find((m) => m.name === findOffer(offerId)?.tag && m.where === 'this-pc')} save={save} />}>
          <p>{words.offer}</p>
          <p className="muted">{words.untested}</p>
        </ModelDownload>
      )}
    </section>
  );
}

/** After the download: one more press puts the model to use. Until the list has it, there is nothing to press. */
function Arrived({ label, model, save }: { label: string; model: MeaningModel | undefined; save: (model: ModelRef) => Promise<boolean> }) {
  const dismiss = useAppStore((s) => s.dismissModelDownload);
  return (
    <>
      <p role="status" data-testid="model-download-done">
        {words.downloaded(label)}
      </p>
      <div className="row">
        {model !== undefined && (
          <button
            type="button"
            className="primary"
            data-testid="memory-meaning-use"
            onClick={() => {
              void save(model.ref).then((ok) => {
                if (ok) dismiss();
              });
            }}
          >
            {words.use}
          </button>
        )}
      </div>
    </>
  );
}
