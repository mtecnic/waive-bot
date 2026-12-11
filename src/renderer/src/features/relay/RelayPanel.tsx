import { useCallback, useEffect, useState } from 'react';
import type { PlanLine, RelayFeatures, RelayStatus } from '../../../../shared/relay';
import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { FEATURE_WORDS, RELAY_PAGE_COPY, planLineText, statusText } from './model';
import './relay.css';

/**
 * The optional hosted relay: that there is none yet, what it would be for,
 * where the profile stands against the plan's limits, pairing and the
 * paired devices.
 *
 * In a shipped build this panel can do nothing but explain: the main
 * process reports "not available", and pairing, switches and the licence
 * field are not shown. They appear only in a test build that points at a
 * stand-in relay on this computer.
 */
export function RelayPanel({ settings }: { settings: Settings }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const [status, setStatus] = useState<RelayStatus | null>(null);
  const [lines, setLines] = useState<PlanLine[]>([]);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [licence, setLicence] = useState('');

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setStatus(await window.waivebot.relay.status());
      setLines(await window.waivebot.relay.planLines());
    } catch {
      setNote({ text: 'The relay status could not be read.', error: true });
    }
  }, []);

  useEffect(() => {
    void refresh();
    return window.waivebot.relay.onStatus((next) => {
      setStatus(next);
      void window.waivebot.relay
        .planLines()
        .then(setLines)
        .catch(() => undefined);
    });
  }, [refresh]);

  const run = async (work: () => Promise<{ ok: boolean; message?: string } | void>): Promise<void> => {
    setBusy(true);
    setNote(null);
    try {
      const result = await work();
      if (result !== undefined && result.message !== undefined) setNote({ text: result.message, error: !result.ok });
    } catch {
      setNote({ text: 'That did not work. Try again.', error: true });
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  const available = status?.available === true;
  const pairing = status?.pairing;
  const on = settings.relay.enabled;

  return (
    <section className="power-panel relay-panel" data-testid="relay-panel" aria-labelledby="relay-title">
      <h3 id="relay-title">{RELAY_PAGE_COPY.title}</h3>
      {available ? (
        <p data-testid="relay-status" data-state={status.state} className="relay-status">
          {statusText(status)}
        </p>
      ) : (
        <p className="relay-none" data-testid="relay-unavailable">
          <span data-testid="relay-status" data-state={status?.state ?? 'unknown'}>
            {status === null ? 'Checking…' : statusText(status)}
          </span>
        </p>
      )}
      <p className="muted">{RELAY_PAGE_COPY.what}</p>
      <p className="muted">{RELAY_PAGE_COPY.never}</p>

      {available && (
        <>
          <p className="relay-test-build">{RELAY_PAGE_COPY.testOnly}</p>
          <label className="relay-switch">
            <input type="checkbox" data-testid="relay-enable" checked={on} disabled={busy} onChange={(e) => void run(async () => void (await saveSettings({ ...settings, relay: { ...settings.relay, enabled: e.target.checked } })))} />
            <span>Use the relay</span>
          </label>
          {on && (
            <ul className="relay-features">
              {(Object.keys(FEATURE_WORDS) as (keyof RelayFeatures)[]).map((key) => (
                <li key={key}>
                  <label className="relay-switch">
                    <input
                      type="checkbox"
                      data-testid={`relay-feature-${key}`}
                      checked={settings.relay.features[key]}
                      disabled={busy}
                      onChange={(e) => void run(async () => void (await saveSettings({ ...settings, relay: { ...settings.relay, features: { ...settings.relay.features, [key]: e.target.checked } } })))}
                    />
                    <span>
                      {FEATURE_WORDS[key]}
                      {settings.relay.features[key] && status?.features[key] !== true ? ' (not active: not available in this version, or needs a licence)' : ''}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      <h4>{RELAY_PAGE_COPY.planHeading}</h4>
      <p className="muted">
        {status !== null ? `${status.licence.reason} ` : ''}
        {RELAY_PAGE_COPY.planNote}
      </p>
      <ul className="relay-plan" data-testid="relay-plan-lines">
        {lines.map((line) => (
          <li key={line.key} data-key={line.key} data-grandfathered={line.grandfathered ? 'yes' : 'no'}>
            {planLineText(line)}
          </li>
        ))}
      </ul>

      {available && (
        <>
          <div className="relay-row">
            <input type="text" data-testid="relay-licence" value={licence} placeholder="Licence" spellCheck={false} autoComplete="off" onChange={(e) => setLicence(e.target.value)} />
            <button
              type="button"
              data-testid="relay-licence-save"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const result = await window.waivebot.relay.setLicence(licence);
                  setLicence('');
                  return { ok: result.valid, message: result.reason };
                })
              }
            >
              {licence.trim() === '' ? 'Remove the licence' : 'Check the licence'}
            </button>
          </div>

          <h4>{RELAY_PAGE_COPY.devicesHeading}</h4>
          {status.peers.length === 0 ? (
            <p className="muted">{RELAY_PAGE_COPY.noDevices}</p>
          ) : (
            <ul className="relay-peers">
              {status.peers.map((peer) => (
                <li key={peer.id} data-testid="relay-peer" data-peer={peer.id}>
                  <span>
                    <strong>{peer.name}</strong> <span className="muted">paired {new Date(peer.pairedAt).toLocaleDateString()}, key {peer.fingerprint}</span>
                  </span>
                  <button type="button" data-testid="relay-unpair" disabled={busy} onClick={() => void run(() => window.waivebot.relay.unpair(peer.id))}>
                    {RELAY_PAGE_COPY.unpair}
                  </button>
                </li>
              ))}
            </ul>
          )}

          {pairing === undefined ? (
            <button
              type="button"
              data-testid="relay-pair"
              disabled={busy || !on}
              onClick={() =>
                void run(async () => {
                  const result = await window.waivebot.relay.startPairing();
                  return result.ok ? undefined : { ok: false, message: result.message };
                })
              }
            >
              {RELAY_PAGE_COPY.pair}
            </button>
          ) : (
            <div className="relay-pairing" data-testid="relay-pairing">
              <p>{RELAY_PAGE_COPY.pairHow}</p>
              <p className="relay-code" data-testid="relay-code">
                {pairing.code}
              </p>
              {pairing.sas === '' ? (
                <p className="muted">{RELAY_PAGE_COPY.waiting}</p>
              ) : (
                <>
                  <p>{RELAY_PAGE_COPY.sasHow}</p>
                  <p className="relay-sas" data-testid="relay-sas" aria-label="The six digits to compare">
                    {pairing.sas}
                  </p>
                </>
              )}
              <div className="relay-row">
                {pairing.sas !== '' && (
                  <button type="button" className="primary" data-testid="relay-confirm" disabled={busy} onClick={() => void run(() => window.waivebot.relay.confirmPairing(pairing.sas))}>
                    {RELAY_PAGE_COPY.confirm}
                  </button>
                )}
                <button type="button" data-testid="relay-cancel" disabled={busy} onClick={() => void run(() => window.waivebot.relay.cancelPairing())}>
                  {RELAY_PAGE_COPY.cancel}
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {note !== null && (
        <p role="status" data-testid="relay-note" className={note.error ? 'relay-problem' : 'relay-ok'}>
          {note.text}
        </p>
      )}
    </section>
  );
}
