import { useCallback, useEffect, useState } from 'react';
import type { EngineId, EngineMode, EngineStatus } from '../../../../shared/engines';
import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { ENGINE_UNCONTAINED_HELP, ENGINE_UNCONTAINED_LABEL, engineBotSteps, engineCards, ENGINES_COPY, MODE_LABELS, setEngineCommand, setEngineEnabled, setEngineMode, setEngineUncontained, setRequireReview } from './model';
import type { EngineBotRow } from './model';
import type { EngineCard } from './model';
import './engines.css';

/**
 * "Your own coding programs" on the Power tools page: one card per program
 * (found or not, a switch, "Choose program") and the plain statement of what
 * switching one on means.
 *
 * The version text and the path come from the computer and from the program
 * itself. They are rendered as text and never as anything else.
 */
export interface EnginesCardsProps {
  cards: readonly EngineCard[];
  requireReview: boolean;
  busy: boolean;
  message: string | null;
  onEnable(id: EngineId, enabled: boolean): void;
  onPick(id: EngineId): void;
  onUnpick(id: EngineId): void;
  onMode(id: EngineId, mode: EngineMode): void;
  /** "Run without the container" for one program. Left out, the switch is not shown. */
  onUncontained?(id: EngineId, value: boolean): void;
  onRequireReview(value: boolean): void;
  onLookAgain(): void;
  /** Once a program is switched on: what each bot still needs on the Bots page. */
  botSteps?: { title: string; text: string; bots: EngineBotRow[] } | null;
  onOpenBots?(): void;
}

/** The panel without its wiring: everything it shows is in its props. */
export function EnginesCards(props: EnginesCardsProps) {
  const { cards, requireReview, busy, message, botSteps } = props;
  return (
    <section className="power-panel engines-view" data-testid="engines-view" aria-labelledby="engines-title">
      <h3 id="engines-title">{ENGINES_COPY.title}</h3>
      <p className="muted">{ENGINES_COPY.intro}</p>
      <ul className="engines-statement" data-testid="engines-statement">
        {ENGINES_COPY.statement.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <p className="engines-untested" data-testid="engines-untested">
        {ENGINES_COPY.untested}
      </p>

      <ul className="engines-cards">
        {cards.map((card) => (
          <li key={card.id} className="engine-card" data-testid={`engine-card-${card.id}`}>
            <h4>{card.label}</h4>
            <p className="muted" data-testid={`engine-status-${card.id}`} data-found={card.found ? 'yes' : 'no'}>
              {card.statusText}
            </p>
            {card.path !== undefined && (
              <p className="engine-card-path muted" data-testid={`engine-path-${card.id}`}>
                Program file: {card.path}
              </p>
            )}
            {card.version !== undefined && (
              <p className="engine-card-version muted" data-testid={`engine-version-${card.id}`}>
                It says its version is: “{card.version}”
              </p>
            )}
            <label>
              <input
                type="checkbox"
                role="switch"
                data-testid={`engine-enable-${card.id}`}
                checked={card.enabled}
                disabled={busy || !card.canSwitch}
                onChange={(event) => props.onEnable(card.id, event.target.checked)}
              />
              Bots may hand tasks to {card.label}
            </label>
            {!card.canSwitch && <p className="muted">Install it, or choose the program file, to switch this on.</p>}
            <div className="engine-card-actions">
              <button type="button" data-testid={`engine-pick-${card.id}`} disabled={busy} onClick={() => props.onPick(card.id)}>
                {ENGINES_COPY.pick}
              </button>
              {card.picked && (
                <button type="button" data-testid={`engine-unpick-${card.id}`} disabled={busy} onClick={() => props.onUnpick(card.id)}>
                  {ENGINES_COPY.usePath}
                </button>
              )}
            </div>
            {card.modes.length > 1 && (
              <label>
                How it is used
                <select data-testid={`engine-mode-${card.id}`} value={card.mode} disabled={busy} onChange={(event) => props.onMode(card.id, event.target.value === 'acp' ? 'acp' : 'headless')}>
                  {card.modes.map((mode) => (
                    <option key={mode} value={mode}>
                      {MODE_LABELS[mode]}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {props.onUncontained !== undefined && (
              <label title={ENGINE_UNCONTAINED_HELP}>
                <input type="checkbox" data-testid={`engine-uncontained-${card.id}`} checked={card.runUncontained} disabled={busy} onChange={(event) => props.onUncontained?.(card.id, event.target.checked)} />
                {ENGINE_UNCONTAINED_LABEL}
                <span className="muted"> {ENGINE_UNCONTAINED_HELP}</span>
              </label>
            )}
          </li>
        ))}
      </ul>

      <div className="engines-review">
        <label>
          <input type="checkbox" data-testid="engines-require-review" checked={requireReview} disabled={busy} onChange={(event) => props.onRequireReview(event.target.checked)} />
          {ENGINES_COPY.review}
        </label>
        <p className="muted">{ENGINES_COPY.reviewHelp}</p>
        {!requireReview && (
          <p className="engines-warning" data-testid="engines-review-warning" role="alert">
            {ENGINES_COPY.reviewOffWarning}
          </p>
        )}
      </div>

      {botSteps !== undefined && botSteps !== null && (
        <div className="engines-bot-steps" data-testid="engines-bot-steps" role="note">
          <strong>{botSteps.title}</strong>
          {botSteps.text !== '' && <p>{botSteps.text}</p>}
          <ul>
            {botSteps.bots.map((bot) => (
              <li key={bot.id} data-ready={bot.ready}>
                <span className="engines-bot-name">{bot.name}</span>: {bot.text}
              </li>
            ))}
          </ul>
          {props.onOpenBots !== undefined && (
            <button type="button" data-testid="engines-open-bots" onClick={props.onOpenBots}>
              {ENGINES_COPY.openBots}
            </button>
          )}
        </div>
      )}

      <button type="button" data-testid="engines-detect" disabled={busy} onClick={props.onLookAgain}>
        {busy ? ENGINES_COPY.looking : ENGINES_COPY.lookAgain}
      </button>
      {message !== null && (
        <p className="engines-warning" data-testid="engines-message" role="alert">
          {message}
        </p>
      )}
    </section>
  );
}

export function EnginesView({ settings }: { settings: Settings }) {
  const [statuses, setStatuses] = useState<EngineStatus[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const look = useCallback(async (again: boolean): Promise<void> => {
    setBusy(true);
    try {
      setStatuses(again ? await window.waivebot.engines.detect() : await window.waivebot.engines.status());
      setMessage(null);
    } catch {
      setMessage(ENGINES_COPY.statusFailed);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void look(false);
  }, [look]);

  /** Each change is made to the settings as they are when it is saved, not as they were when the card was drawn. */
  const change = async (make: (current: Settings) => Settings, thenLook: boolean): Promise<void> => {
    const { settings: current, saveSettings } = useAppStore.getState();
    if (current === null) return;
    const ok = await saveSettings(make(current)).catch(() => false);
    setMessage(ok ? null : ENGINES_COPY.saveFailed);
    if (ok && thenLook) await look(true);
  };

  const pick = async (id: EngineId): Promise<void> => {
    // The system's own file dialog, opened by the main process: the page never types a path.
    const file = await window.waivebot.engines.pickBinary(id).catch(() => null);
    if (file === null) return;
    await change((current) => setEngineCommand(current, id, file), true);
  };

  return (
    <EnginesCards
      cards={engineCards(settings, statuses)}
      requireReview={settings.engines.requireReview}
      busy={busy}
      message={message}
      onEnable={(id, enabled) => void change((current) => setEngineEnabled(current, id, enabled), false)}
      onPick={(id) => void pick(id)}
      onUnpick={(id) => void change((current) => setEngineCommand(current, id, undefined), true)}
      onMode={(id, mode) => void change((current) => setEngineMode(current, id, mode), false)}
      onUncontained={(id, value) => void change((current) => setEngineUncontained(current, id, value), false)}
      onRequireReview={(value) => void change((current) => setRequireReview(current, value), false)}
      onLookAgain={() => void look(true)}
      botSteps={engineBotSteps(settings)}
      onOpenBots={() => {
        useAppStore.getState().setView('bots');
      }}
    />
  );
}
