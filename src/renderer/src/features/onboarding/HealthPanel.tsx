import { useEffect, useState } from 'react';
import type { HealthProgress, HealthReport } from '../../../../shared/models';
import type { ContextFixOffer } from '../../../../shared/providersExtra';
import type { ModelRef } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { copy, problemText } from './copy';
import { withModelSwitched } from './guideMachine';

type RowStatus = 'pending' | 'ok' | 'warn' | 'fail';

interface Row {
  id: 'reachable' | 'speed' | 'context' | 'tools';
  status: RowStatus;
  text: string;
}

const MARKS: Record<RowStatus, string> = { pending: '…', ok: '✓', warn: '!', fail: '✕' };

function rowsFor(report: HealthReport | undefined, running: boolean): Row[] {
  if (running || report === undefined) {
    // Nothing known yet (or the check never came back): every line is honest about that.
    const status: RowStatus = running ? 'pending' : 'warn';
    return [
      { id: 'reachable', status, text: running ? copy.rowReachable.pending : copy.rowReachable.skipped },
      { id: 'speed', status, text: running ? copy.rowSpeed.pending : copy.rowSpeed.unknown },
      { id: 'context', status, text: running ? copy.rowContext.pending : copy.rowContext.unknown },
      { id: 'tools', status, text: running ? copy.rowTools.pending : copy.rowTools.unknown },
    ];
  }
  const speed: Row =
    report.speed === undefined
      ? { id: 'speed', status: 'warn', text: copy.rowSpeed.unknown }
      : { id: 'speed', status: report.speed === 'slow' ? 'warn' : 'ok', text: copy.rowSpeed[report.speed] };
  const context: Row =
    report.contextOk === undefined
      ? { id: 'context', status: 'warn', text: copy.rowContext.unknown }
      : report.contextOk
        ? { id: 'context', status: 'ok', text: copy.rowContext.ok }
        : { id: 'context', status: 'warn', text: copy.rowContext.small };
  const tools: Row =
    report.toolCalls === 'yes'
      ? { id: 'tools', status: 'ok', text: copy.rowTools.yes }
      : report.toolCalls === 'no'
        ? { id: 'tools', status: 'warn', text: copy.rowTools.no }
        : { id: 'tools', status: 'warn', text: copy.rowTools.unknown };
  return [
    report.reachable
      ? { id: 'reachable', status: 'ok', text: copy.rowReachable.ok }
      : { id: 'reachable', status: 'fail', text: copy.rowReachable.fail },
    speed,
    context,
    tools,
  ];
}

export interface HealthPanelProps {
  report: HealthReport | undefined;
  running: boolean;
  /**
   * Simple mode: each problem is one plain sentence, and the check's own
   * wording with its fix (often a setting or a command) waits behind "Show
   * details", so nobody has to decode it to carry on.
   */
  simple?: boolean;
  /** Offers "Use a different model" beside the problems: the one fix that needs no settings. */
  onPickAnother?: () => void;
  /** The model the report is about. With it, a too-small memory gets a one-tap fix where the model app allows one. */
  model?: ModelRef;
  /** Called after the one-tap fix worked, with the model to use from now on when the fix made a copy. */
  onFixed?: (newModel?: ModelRef) => void;
  /** While running: where the check is, as the app last heard. */
  progress?: HealthProgress;
  /** While running: stops the check. Without it no button is shown. */
  onCancel?: () => void;
}

type FixState = { phase: 'idle' } | { phase: 'working' } | { phase: 'done'; ok: boolean; text: string };

/**
 * The one-tap fix for a too-small memory. Shown only when the model app
 * itself can apply it (the offer comes from the host, which knows what kind
 * of app it is); otherwise nothing is drawn and the written fix stands alone.
 */
function ContextFix({ model, onFixed }: { model: ModelRef; onFixed?: (newModel?: ModelRef) => void }) {
  const [offer, setOffer] = useState<ContextFixOffer | null>(null);
  const [state, setState] = useState<FixState>({ phase: 'idle' });

  useEffect(() => {
    let current = true;
    setOffer(null);
    window.waivebot.providers.contextFixOffer(model).then(
      (found) => {
        if (current) setOffer(found);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [model]);

  const apply = async (): Promise<void> => {
    setState({ phase: 'working' });
    try {
      const result = await window.waivebot.providers.applyContextFix(model);
      if (!result.ok) {
        setState({ phase: 'done', ok: false, text: result.message });
        return;
      }
      let text = result.message;
      if (result.newModel !== undefined) {
        // The copy only helps once the app uses it: the jobs that used the old model are pointed at the copy.
        const settings = useAppStore.getState().settings;
        const saved = settings !== null && (await useAppStore.getState().saveSettings(withModelSwitched(settings, model, result.newModel)));
        text = `${text} ${saved ? copy.fixSwitched : copy.fixNotSwitched}`;
        if (!saved) {
          setState({ phase: 'done', ok: false, text });
          return;
        }
      }
      setState({ phase: 'done', ok: true, text });
      onFixed?.(result.newModel);
    } catch {
      setState({ phase: 'done', ok: false, text: copy.fixFailed });
    }
  };

  if (state.phase === 'done') {
    return (
      <div role="status" data-testid="health-fix-context-result" data-ok={state.ok}>
        {state.text}
      </div>
    );
  }
  if (offer === null) return null;
  return (
    <div className="ob-fix">
      <button type="button" data-testid="health-fix-context" disabled={state.phase === 'working'} onClick={() => void apply()}>
        {state.phase === 'working' ? copy.fixWorking : offer.label}
      </button>
      <div className="muted" data-testid="health-fix-context-note">
        {offer.note}
      </div>
    </div>
  );
}

/**
 * The model check as a short checklist. Each line fills in when the check
 * reports; problems follow, each with what to do about it (for a too-small
 * memory that is the fix for the app that runs the model).
 */
export function HealthPanel({ report, running, simple = false, onPickAnother, model, onFixed, progress, onCancel }: HealthPanelProps) {
  const [details, setDetails] = useState(false);
  const rows = rowsFor(report, running);
  const problems = running ? [] : (report?.problems ?? []);
  const technical = !simple || details;
  return (
    <div className="ob-health" data-testid="health-panel" data-health-state={running ? 'running' : 'ready'}>
      <div className="ob-health-title">{copy.healthTitle}</div>
      {running && (
        <div className="ob-health-progress">
          <p role="status" data-testid="health-progress" data-phase={progress?.phase ?? 'waiting'}>
            {copy.healthProgress(progress?.phase ?? 'waiting', progress?.maxWaitMs ?? 0)}
          </p>
          {onCancel !== undefined && (
            <button type="button" data-testid="health-cancel" onClick={onCancel}>
              {copy.healthCancel}
            </button>
          )}
        </div>
      )}
      <ul className="ob-health-rows">
        {rows.map((row) => (
          <li key={row.id} className={`ob-health-row ob-health-${row.status}`} data-testid={`health-${row.id}`} data-status={row.status}>
            <span className="ob-health-mark" aria-hidden="true">
              {MARKS[row.status]}
            </span>
            <span>{row.text}</span>
          </li>
        ))}
      </ul>
      {problems.map((problem, i) => {
        const plain = simple ? copy.simpleProblems[problem.code] : undefined;
        const own = problemText(problem);
        const hasFix = problem.fix !== undefined && problem.fix !== '';
        return (
          <div key={`${problem.code}-${String(i)}`} className="banner banner-warn ob-problem" data-testid="health-problem" data-problem-code={problem.code}>
            <div>{plain ?? own}</div>
            {technical && plain !== undefined && plain !== own && <div className="muted">{own}</div>}
            {technical && hasFix && (
              <div data-testid="health-fix">
                <strong>{copy.fixPrefix}</strong> {problem.fix}
              </div>
            )}
            {/* Beside the problem it fixes, and in simple mode too: one tap needs no details. */}
            {problem.code === 'context-too-small' && model !== undefined && <ContextFix model={model} {...(onFixed !== undefined ? { onFixed } : {})} />}
          </div>
        );
      })}
      {problems.length > 0 && (simple || onPickAnother !== undefined) && (
        <div className="row ob-links">
          {onPickAnother !== undefined && (
            <button type="button" className="ob-link" data-testid="guide-choice-pick-another" onClick={onPickAnother}>
              {copy.useDifferentModel}
            </button>
          )}
          {simple && (
            <button
              type="button"
              className="ob-link"
              data-testid="health-details"
              aria-expanded={details}
              onClick={() => {
                setDetails((open) => !open);
              }}
            >
              {details ? copy.hideDetails : copy.showDetails}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
