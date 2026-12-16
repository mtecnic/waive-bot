import { useEffect, useState } from 'react';
import type { BotDefinition } from '../../../../shared/bots';
import { programsHeldOffline } from '../../../../shared/sandbox';
import type { Settings } from '../../../../shared/settings';
import { watchRunnerStatus } from '../../state/runnerStatus';
import { GATE_RISK_COPY } from '../bots/botCopy';
import { OVERRIDE_LABEL, trifectaCardModel } from './cardModel';
import './trifecta.css';

export interface TrifectaCardProps {
  /** The bot as it is being edited (not yet saved). */
  bot: BotDefinition;
  /** Settings with the edited bot in the place of the saved one, so the rule is judged on what would be saved. */
  settings: Settings;
  onChange(allow: boolean): void;
  /** The owner ticked or unticked "I accept this risk for this bot" (Full auto only). Absent: the box is not offered. */
  onAcceptRisk?(accept: boolean): void;
}

/**
 * The notice on a bot's page when it would read strangers' content, hold
 * private data and have a way out, all at once (SEC5): what gives it each
 * of the three, what the app holds back because of it, and the owner's
 * explicit yes for that bot. It is shown in simple mode too: a safety
 * notice is not a power feature. A bot that does not hold all three (every
 * bot as shipped) shows nothing.
 */
export function TrifectaCard({ bot, settings, onChange, onAcceptRisk }: TrifectaCardProps) {
  // What the command runner measured on this PC. Until it has answered, nothing counts as measured, which is
  // the stricter reading (the card may show for a moment where it then goes away).
  const [heldOffline, setHeldOffline] = useState(false);
  useEffect(() => watchRunnerStatus((capabilities) => setHeldOffline(programsHeldOffline(capabilities))), []);
  const model = trifectaCardModel(settings, bot.id, { programsHeldOffline: heldOffline && settings.agent.executionBackend === 'local' });
  if (!model.shown) return null;
  return (
    <fieldset className="bot-group trifecta-card" data-testid="bot-trifecta-warning" data-held={model.held ? 'yes' : 'no'}>
      <legend>A risky combination</legend>
      {model.complete && (
        <>
          <p>
            This bot can do three things that are safe one at a time and risky together. Text written by a stranger could try to talk it into sending your information somewhere. waivebot cannot tell such
            text apart reliably, so it holds the bot back instead.
          </p>
          <ol className="trifecta-legs">
            {model.legs.map(({ leg, title, reasons }) => (
              <li key={leg} data-testid={`bot-trifecta-leg-${leg}`}>
                <strong>{title}</strong>
                <ul>
                  {reasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
        </>
      )}
      {model.heldByOthers.length > 0 && (
        <p data-testid="bot-trifecta-held-by">
          {model.complete ? 'It is also held back' : 'This bot is held back'} because {model.heldByOthers.join(', ')} can hand it work and would do all three together with it. Open{' '}
          {model.heldByOthers.length === 1 ? 'that bot' : 'those bots'} to see why, or to allow it there.
        </p>
      )}
      {model.held ? (
        <div data-testid="bot-trifecta-held">
          <p>
            <strong>{model.riskAccepted ? 'What is still held back for this bot' : 'What is held back for this bot now'}</strong>
          </p>
          <ul>
            {model.heldBack.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <p className="muted">To avoid this without allowing it, take away one of the three: for example its internet access, or its mail and files.</p>
        </div>
      ) : model.overridden ? (
        <p data-testid="bot-trifecta-allowed">You allowed this for this bot. Nothing is held back; sending mail and the other things that always ask still ask.</p>
      ) : (
        <p data-testid="bot-trifecta-not-held">Nothing is held back for this bot at the moment.</p>
      )}
      {model.overrideOffered && (
        <label className="bot-check">
          <input type="checkbox" data-testid="bot-trifecta-override" checked={model.overridden} onChange={(e) => onChange(e.target.checked)} />
          <span>
            <strong>{OVERRIDE_LABEL}</strong>
            <span className="muted"> Only tick this if you trust everything this bot reads. It takes effect when you save.</span>
          </span>
        </label>
      )}
      {model.riskOffered && onAcceptRisk !== undefined && (
        // Full auto only. One bot's yes: it is read for this bot's own requests and for nothing else.
        <div className="trifecta-risk" data-testid="bot-gate-risk">
          <p>
            <strong>{GATE_RISK_COPY.heading}</strong>
          </p>
          <p>{model.held ? GATE_RISK_COPY.held : GATE_RISK_COPY.notHeld}</p>
          <label className="bot-check">
            <input type="checkbox" data-testid="bot-gate-risk-accept" checked={bot.acceptsGateRisk === true} onChange={(e) => onAcceptRisk(e.target.checked)} />
            <span>
              <strong>{GATE_RISK_COPY.label}</strong>
              <span className="muted" data-testid="bot-gate-risk-warning">
                {' '}
                {GATE_RISK_COPY.warning}
              </span>
            </span>
          </label>
        </div>
      )}
    </fieldset>
  );
}
