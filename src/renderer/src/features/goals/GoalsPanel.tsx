import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { delegationOf, leadBotOf } from '../../../../shared/goals';
import type { Goal } from '../../../../shared/goals';
import { useAppStore } from '../../state/appStore';
import { goalDraftError, goalRows, GOAL_COPY, LIMIT_FIELDS, parseLimitsDraft, toLimitsDraft } from './goalsModel';
import type { GoalRow, GoalTaskRow, LimitsDraft } from './goalsModel';
import './goals.css';

export interface GoalsPanelProps {
  /** Opens a conversation to read it. */
  onOpen(sessionId: string): void;
}

/**
 * Goals on the Team page: start one, watch the plan as a tree of tasks, stop
 * one task or all of it, continue one that the app's closing interrupted.
 *
 * Everything shown is read from the agent host. The buttons only name a goal
 * or a task; whether there is a lead, whom it may hand work to and what a
 * helper may do are decided there, from the settings.
 */
export function GoalsPanel({ onOpen }: GoalsPanelProps) {
  const settings = useAppStore((s) => s.settings);
  const liveRuns = useAppStore((s) => s.runs);
  const setView = useAppStore((s) => s.setView);
  const saveSettings = useAppStore((s) => s.saveSettings);

  const [goals, setGoals] = useState<Goal[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [form, setForm] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState<ReadonlySet<string>>(new Set());
  const [limits, setLimits] = useState<LimitsDraft | null>(null);
  const [limitsNote, setLimitsNote] = useState<{ ok: boolean; text: string } | null>(null);
  const alive = useRef(true);
  const asked = useRef(0);

  const load = useCallback((): void => {
    const mine = ++asked.current;
    window.waivebot.goals.list().then(
      (next) => {
        // An answer overtaken by a newer question is dropped.
        if (!alive.current || mine !== asked.current) return;
        setGoals(next);
        setFailed(false);
      },
      () => {
        if (alive.current && mine === asked.current) setFailed(true);
      },
    );
  }, []);

  useEffect(() => {
    alive.current = true;
    load();
    const off = window.waivebot.goals.onChanged(load);
    return () => {
      alive.current = false;
      off();
    };
  }, [load]);

  // "Waiting for your OK" is read from the running work, which the shell already hears about.
  useEffect(() => {
    load();
  }, [liveRuns, load]);

  const rows = useMemo(() => goalRows(goals ?? []), [goals]);
  const lead = settings === null ? undefined : leadBotOf(settings.bots);
  const inForce = useMemo(() => delegationOf(settings ?? {}), [settings]);

  const toggle = (key: string): void => {
    const next = new Set(shown);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setShown(next);
  };

  const start = async (): Promise<void> => {
    if (form === null) return;
    const problem = goalDraftError(form);
    if (problem !== null) {
      setError(problem);
      return;
    }
    setBusy(true);
    let message: string | null = null;
    try {
      const result = await window.waivebot.goals.start({ prompt: form.trim() });
      if (!result.ok) message = result.message;
    } catch {
      message = GOAL_COPY.startFailed;
    }
    if (!alive.current) return;
    setBusy(false);
    setError(message);
    if (message === null) setForm(null);
    load();
  };

  const resume = async (id: string): Promise<void> => {
    setBusy(true);
    let message: string | null = null;
    try {
      const result = await window.waivebot.goals.resume(id);
      if (!result.ok) message = result.message;
    } catch {
      message = GOAL_COPY.startFailed;
    }
    if (!alive.current) return;
    setBusy(false);
    setError(message);
    load();
  };

  const saveLimits = async (): Promise<void> => {
    if (settings === null || limits === null) return;
    const next = parseLimitsDraft(limits);
    if (next === null) {
      setLimitsNote({ ok: false, text: GOAL_COPY.limitsBad });
      return;
    }
    const saved = await saveSettings({ ...settings, delegation: next });
    if (alive.current) setLimitsNote(saved ? { ok: true, text: GOAL_COPY.limitsSaved } : { ok: false, text: GOAL_COPY.limitsSaveFailed });
  };

  const taskItem = (goal: GoalRow, task: GoalTaskRow) => {
    const key = `${goal.id}/${task.id}`;
    const open = shown.has(key);
    return (
      <li key={task.id} className="goal-task" style={{ marginLeft: `${String(task.indent * 20)}px` }} data-testid={`goal-task-${task.id}`} data-task-state={task.state}>
        <span className="fleet-row-title">{task.title}</span>
        <span className="muted" data-testid={`goal-task-line-${task.id}`}>
          {task.line}
        </span>
        {task.notes.map((note) => (
          <span key={note} className="muted" data-testid={`goal-task-narrowed-${task.id}`}>
            {note}
          </span>
        ))}
        {task.untrusted && (
          <span className="goal-untrusted" data-testid={`goal-task-untrusted-${task.id}`}>
            {GOAL_COPY.untrusted}
          </span>
        )}
        {open && task.summary !== undefined && (
          <>
            <span className="muted">{GOAL_COPY.helperWords}</span>
            <blockquote className="fleet-quote" data-testid={`goal-task-result-${task.id}`}>
              {task.summary}
            </blockquote>
          </>
        )}
        <div className="fleet-actions">
          {task.canStop && (
            <button type="button" className="danger" data-testid={`goal-task-stop-${task.id}`} onClick={() => void window.waivebot.goals.stopTask(goal.id, task.id).then(load, load)}>
              {GOAL_COPY.stopTask}
            </button>
          )}
          {task.waiting && (
            <button type="button" className="primary" data-testid={`goal-task-answer-${task.id}`} onClick={() => setView('approvals')}>
              {GOAL_COPY.toApprovals}
            </button>
          )}
          {task.summary !== undefined && (
            <button type="button" data-testid={`goal-task-show-${task.id}`} aria-expanded={open} onClick={() => toggle(key)}>
              {open ? GOAL_COPY.hideResult : GOAL_COPY.showResult}
            </button>
          )}
          {task.started && (
            <button type="button" data-testid={`goal-task-open-${task.id}`} onClick={() => onOpen(task.sessionId)}>
              {GOAL_COPY.open}
            </button>
          )}
        </div>
      </li>
    );
  };

  return (
    <div className="fleet-section" data-testid="goals-panel">
      <div className="fleet-section-head">
        <h3>{GOAL_COPY.title}</h3>
        {form === null && lead !== undefined && (
          <button
            type="button"
            data-testid="goal-new"
            onClick={() => {
              setError(null);
              setForm('');
            }}
          >
            {GOAL_COPY.newGoal}
          </button>
        )}
      </div>
      <p className="muted">{GOAL_COPY.intro}</p>
      <p className="muted" data-testid="goal-lead">
        {lead === undefined ? GOAL_COPY.noLead : GOAL_COPY.leadIs(lead.name)}
      </p>
      {error !== null && (
        <div className="banner banner-error" role="alert" data-testid="goal-error">
          {error}
        </div>
      )}
      {form !== null && (
        <form
          className="fleet-form"
          onSubmit={(e) => {
            e.preventDefault();
            void start();
          }}
        >
          <label>
            {GOAL_COPY.prompt}
            <textarea data-testid="goal-prompt" value={form} maxLength={20_000} onChange={(e) => setForm(e.target.value)} />
            <span className="muted">{GOAL_COPY.promptHint}</span>
          </label>
          <div className="fleet-actions">
            <button type="submit" className="primary" data-testid="goal-start" disabled={busy}>
              {GOAL_COPY.start}
            </button>
            <button type="button" onClick={() => setForm(null)}>
              {GOAL_COPY.cancel}
            </button>
          </div>
        </form>
      )}

      {failed && goals === null ? (
        <p className="muted">{GOAL_COPY.failed}</p>
      ) : rows.length === 0 ? (
        <p className="muted" data-testid="goals-empty">
          {GOAL_COPY.empty}
        </p>
      ) : (
        <ul className="fleet-list">
          {rows.map((goal) => {
            const answerOpen = shown.has(goal.id);
            return (
              <li key={goal.id} className="fleet-row goal-row" data-testid={`goal-${goal.id}`} data-goal-state={goal.state}>
                <span className="fleet-row-title">{goal.title}</span>
                <span className="muted" data-testid={`goal-line-${goal.id}`}>
                  {goal.line}
                </span>
                {goal.note !== undefined && (
                  <span className="muted" data-testid={`goal-note-${goal.id}`}>
                    {goal.note}
                  </span>
                )}
                {goal.tasks.length === 0 ? (
                  goal.canStop && <span className="muted">{GOAL_COPY.noTasksYet}</span>
                ) : (
                  <ul className="fleet-list goal-tree" aria-label="Tasks of this goal">
                    {goal.tasks.map((task) => taskItem(goal, task))}
                  </ul>
                )}
                {answerOpen && goal.answer !== undefined && (
                  <div className="goal-answer" data-testid={`goal-answer-${goal.id}`}>
                    <div className="goal-label">{GOAL_COPY.answerTitle}</div>
                    <blockquote className="fleet-quote">{goal.answer}</blockquote>
                  </div>
                )}
                <div className="fleet-actions">
                  {goal.canStop && (
                    <button type="button" className="danger" data-testid={`goal-stop-${goal.id}`} onClick={() => void window.waivebot.goals.stop(goal.id).then(load, load)}>
                      {GOAL_COPY.stopAll}
                    </button>
                  )}
                  {goal.waiting && (
                    <button type="button" className="primary" data-testid={`goal-answer-request-${goal.id}`} onClick={() => setView('approvals')}>
                      {GOAL_COPY.toApprovals}
                    </button>
                  )}
                  {goal.canResume && (
                    <button type="button" className="primary" data-testid={`goal-resume-${goal.id}`} disabled={busy} onClick={() => void resume(goal.id)}>
                      {GOAL_COPY.resume}
                    </button>
                  )}
                  {goal.answer !== undefined && (
                    <button type="button" data-testid={`goal-answer-toggle-${goal.id}`} aria-expanded={answerOpen} onClick={() => toggle(goal.id)}>
                      {answerOpen ? GOAL_COPY.hideAnswer : GOAL_COPY.showAnswer}
                    </button>
                  )}
                  <button type="button" data-testid={`goal-open-${goal.id}`} onClick={() => onOpen(goal.sessionId)}>
                    {GOAL_COPY.open}
                  </button>
                  {goal.canDismiss && (
                    <button type="button" data-testid={`goal-dismiss-${goal.id}`} onClick={() => void window.waivebot.goals.dismiss(goal.id).then(load, load)}>
                      {GOAL_COPY.dismiss}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {settings !== null && (
        <details
          className="goal-limits"
          data-testid="goal-limits"
          onToggle={(e) => {
            // Opened: show what is in force now. Closed: what was typed and not saved is dropped.
            setLimits((e.target as HTMLDetailsElement).open ? toLimitsDraft(inForce) : null);
            setLimitsNote(null);
          }}
        >
          <summary>{GOAL_COPY.limitsTitle}</summary>
          {limits !== null && (
            <form
              className="fleet-form"
              onSubmit={(e) => {
                e.preventDefault();
                void saveLimits();
              }}
            >
              {LIMIT_FIELDS.map((field) => (
                <label key={field.key}>
                  {field.label}
                  <input
                    data-testid={`goal-limit-${field.key}`}
                    inputMode="numeric"
                    value={limits[field.key]}
                    maxLength={12}
                    onChange={(e) => {
                      setLimits({ ...limits, [field.key]: e.target.value });
                      setLimitsNote(null);
                    }}
                  />
                  <span className="muted">{field.hint}</span>
                </label>
              ))}
              <label className="goal-limit-check">
                <input
                  type="checkbox"
                  data-testid="goal-limit-tasksMayDelegate"
                  checked={limits.tasksMayDelegate}
                  onChange={(e) => {
                    setLimits({ ...limits, tasksMayDelegate: e.target.checked });
                    setLimitsNote(null);
                  }}
                />
                <span>{GOAL_COPY.limitsMayDelegate}</span>
              </label>
              <span className="muted">{GOAL_COPY.limitsMayDelegateHint}</span>
              <div className="fleet-actions">
                <button type="submit" className="primary" data-testid="goal-limits-save">
                  {GOAL_COPY.limitsSave}
                </button>
              </div>
              {limitsNote !== null && (
                <p className={limitsNote.ok ? 'goal-ok' : 'goal-error'} role="status" data-testid="goal-limits-note">
                  {limitsNote.text}
                </p>
              )}
            </form>
          )}
        </details>
      )}
    </div>
  );
}
