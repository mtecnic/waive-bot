import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { emptyBoard, GROUP_MAX_MEMBERS } from '../../../../shared/fleet';
import type { FleetBoard } from '../../../../shared/fleet';
import { kindOfSessionId, READ_ONLY_KINDS } from '../chat/sessionKinds';
import { loadSession } from '../chat/sessionLoader';
import { chatStore } from '../chat/store';
import { useAppStore } from '../../state/appStore';
import { GoalsPanel } from '../goals/GoalsPanel';
import { COPY } from './copy';
import { botCards, groupDraftError, inboxRows, newGroup, ownChat, splitCards, taskDraftError, taskRows } from './model';
import type { BotCardRow, RunRow, TaskRow } from './model';
import './fleet.css';

/**
 * The Team page: what every bot is doing, what is waiting for the owner, what
 * came back from work in the background, and the groups bots talk in.
 *
 * Everything shown is read: from the agent host's board, and from the page's
 * own list of approvals for "waiting for you". Nothing here decides what a
 * bot may do. The buttons stop work, open conversations, and start what the
 * owner asks for in their own words.
 */
export function FleetView() {
  const settings = useAppStore((s) => s.settings);
  const approvals = useAppStore((s) => s.approvals);
  const liveRuns = useAppStore((s) => s.runs);
  const setView = useAppStore((s) => s.setView);
  const saveSettings = useAppStore((s) => s.saveSettings);

  const [board, setBoard] = useState<FleetBoard | null>(null);
  const [failed, setFailed] = useState(false);
  const [showResting, setShowResting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [groupForm, setGroupForm] = useState<{ name: string; members: string[] } | null>(null);
  const [taskForm, setTaskForm] = useState<{ botId: string; title: string; prompt: string } | null>(null);
  const [shownResult, setShownResult] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const alive = useRef(true);
  const asked = useRef(0);

  const load = useCallback((): void => {
    const mine = ++asked.current;
    window.waivebot.fleet.board().then(
      (next) => {
        // An answer overtaken by a newer question is dropped.
        if (!alive.current || mine !== asked.current) return;
        setBoard(next);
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
    const off = window.waivebot.fleet.onChanged(load);
    return () => {
      alive.current = false;
      off();
    };
  }, [load]);

  // The shell already hears every change of running work; the board is read again when it does.
  useEffect(() => {
    load();
  }, [liveRuns, load]);

  const bots = useMemo(() => settings?.bots ?? [], [settings]);
  const groups = settings?.groups ?? [];
  const shown = board ?? emptyBoard();
  const cards = useMemo(() => (settings === null ? [] : botCards(shown, approvals, bots, settings.limits)), [shown, approvals, bots, settings]);
  const { active, resting } = splitCards(cards);
  const tasks = taskRows(shown, approvals);
  const results = inboxRows(shown.inbox);

  const toChat = (): void => setView('chat');

  const openConversation = (sessionId: string): void => {
    const kind = kindOfSessionId(sessionId);
    // A member's own part of a group chat is read here; the group itself is continued from its own conversation.
    void loadSession(sessionId, READ_ONLY_KINDS.has(kind) || kind === 'group');
    toChat();
  };

  const stop = (run: RunRow): void => {
    // A background task is stopped as a task, so that its result says it was stopped and by whom.
    if (run.taskId !== undefined) void window.waivebot.fleet.stopTask(run.taskId).then(load, load);
    else void window.waivebot.runs.stop(run.id).then(load, load);
  };

  const sideChat = (card: BotCardRow, run: RunRow): void => {
    chatStore.getState().newSideChat({ sessionId: run.sessionId, ...(run.taskId !== undefined ? { taskId: run.taskId } : {}), title: run.title, botName: card.name }, card.botId);
    toChat();
  };

  const message = async (botId: string): Promise<void> => {
    let existing: string | undefined;
    try {
      existing = ownChat(await window.waivebot.sessions.list(), botId);
    } catch {
      existing = undefined;
    }
    if (existing !== undefined) await loadSession(existing, false);
    else {
      // A new, empty conversation first: a conversation belongs to the bot that started it.
      chatStore.getState().newChat();
      chatStore.getState().setBot(botId);
    }
    toChat();
  };

  const createGroup = async (): Promise<void> => {
    if (settings === null || groupForm === null) return;
    const group = newGroup(groupForm.name, groupForm.members, bots, groups, new Date());
    if (group === null) {
      setError(groupDraftError(groupForm.name, groupForm.members, groups.length) ?? COPY.saveFailed);
      return;
    }
    setBusy(true);
    const saved = await saveSettings({ ...settings, groups: [...groups, group] });
    if (!alive.current) return;
    setBusy(false);
    if (!saved) {
      setError(COPY.saveFailed);
      return;
    }
    setGroupForm(null);
    setError(null);
    chatStore.getState().newGroupChat(group.id);
    toChat();
  };

  const removeGroup = async (id: string): Promise<void> => {
    if (settings === null) return;
    const saved = await saveSettings({ ...settings, groups: groups.filter((group) => group.id !== id) });
    if (alive.current) setError(saved ? null : COPY.saveFailed);
  };

  const startTask = async (): Promise<void> => {
    if (taskForm === null) return;
    const problem = taskDraftError(taskForm.title, taskForm.prompt);
    if (problem !== null) {
      setError(problem);
      return;
    }
    setBusy(true);
    let message: string | null = null;
    try {
      const result = await window.waivebot.fleet.startTask({ toBotId: taskForm.botId, title: taskForm.title.trim().slice(0, 120), prompt: taskForm.prompt.trim() });
      if (!result.ok) message = result.message;
    } catch {
      message = COPY.saveFailed;
    }
    if (!alive.current) return;
    setBusy(false);
    setError(message);
    if (message === null) setTaskForm(null);
    load();
  };

  const runAgain = async (task: TaskRow): Promise<void> => {
    if (task.again === undefined) return;
    setBusy(true);
    setSaid(null);
    let message: string | null = null;
    try {
      const result = await window.waivebot.fleet.startTask(task.again);
      if (!result.ok) message = result.message;
    } catch {
      message = COPY.saveFailed;
    }
    if (!alive.current) return;
    setBusy(false);
    setError(message);
    if (message === null) setSaid(COPY.taskAgainStarted);
    load();
  };

  const card = (row: BotCardRow) => (
    <li key={row.botId} className="fleet-card" data-testid={`fleet-bot-${row.botId}`}>
      <div className="fleet-card-head">
        <h4>{row.name}</h4>
        <span className={`fleet-state fleet-state-${row.state}`} data-testid={`fleet-bot-state-${row.botId}`}>
          {row.stateLabel}
        </span>
      </div>
      {row.runs.length === 0 ? (
        <span className="muted">{COPY.nothingRunning}</span>
      ) : (
        row.runs.map((run) => (
          <div key={run.id} className="fleet-run" data-testid={`fleet-run-${run.id}`}>
            <span className="fleet-run-title">{run.title}</span>
            <span className="muted">
              {run.kind} · {run.step}
              {run.startedBy !== undefined ? ` · started by ${run.startedBy}` : ''}
            </span>
            <div className="fleet-actions">
              <button type="button" className="danger" data-testid={`fleet-run-stop-${run.id}`} disabled={run.stopping} onClick={() => stop(run)}>
                {run.stopping ? COPY.stopping : COPY.stop}
              </button>
              <button type="button" data-testid={`fleet-run-open-${run.id}`} onClick={() => openConversation(run.sessionId)}>
                {COPY.open}
              </button>
              <button type="button" data-testid={`fleet-side-chat-${run.id}`} title={COPY.sideChatHint} onClick={() => sideChat(row, run)}>
                {COPY.sideChat}
              </button>
            </div>
          </div>
        ))
      )}
      {row.waiting > 0 && (
        <button type="button" className="fleet-approvals" data-testid={`fleet-approvals-${row.botId}`} onClick={() => setView('approvals')}>
          {COPY.approvals(row.waiting)}
        </button>
      )}
      <div className={`fleet-budget${row.budget.over ? ' fleet-budget-over' : ''}`} data-testid={`fleet-budget-${row.botId}`}>
        <span>{row.budget.text}</span>
        <div className="fleet-budget-bar" aria-hidden="true">
          <span style={{ width: `${String(Math.round(row.budget.fraction * 100))}%` }} />
        </div>
      </div>
      <div className="fleet-card-foot">
        <button type="button" data-testid={`fleet-message-${row.botId}`} onClick={() => void message(row.botId)}>
          {COPY.message}
        </button>
      </div>
    </li>
  );

  const taskBots = bots.filter((bot) => !bot.chatOnly);

  return (
    <section className="feature-view fleet-view" data-testid="fleet-view">
      <div>
        <h2>{COPY.title}</h2>
        <p className="muted">{COPY.intro}</p>
      </div>
      {error !== null && (
        <div className="banner banner-error" role="alert" data-testid="fleet-error">
          {error}
        </div>
      )}
      {said !== null && error === null && (
        <div className="banner banner-ok" role="status" data-testid="fleet-said">
          {said}
        </div>
      )}

      <div className="fleet-section" data-testid="fleet-board">
        {failed && board === null ? (
          <p className="muted">{COPY.loadFailed}</p>
        ) : board === null ? (
          <p className="muted">{COPY.loading}</p>
        ) : cards.length === 0 ? (
          <p className="muted">{COPY.noBots}</p>
        ) : (
          <>
            {active.length > 0 && <ul className="fleet-cards fleet-list">{active.map(card)}</ul>}
            {resting.length > 0 && (
              <>
                {/* With nobody working there is nothing to hide the resting bots behind. */}
                {active.length > 0 && (
                  <button type="button" className="ghost" data-testid="fleet-idle-toggle" aria-expanded={showResting} onClick={() => setShowResting(!showResting)}>
                    {COPY.restingToggle(resting.length, showResting)}
                  </button>
                )}
                {(showResting || active.length === 0) && <ul className="fleet-cards fleet-list">{resting.map(card)}</ul>}
              </>
            )}
          </>
        )}
      </div>

      <GoalsPanel onOpen={openConversation} />

      <div className="fleet-section" data-testid="fleet-inbox">
        <h3>{COPY.inboxTitle}</h3>
        <p className="muted">{results.length === 0 ? COPY.inboxEmpty : COPY.inboxHint(settings?.background.carryOn === true)}</p>
        <ul className="fleet-list">
          {results.map((row) => (
            <li key={row.id} className="fleet-row" data-testid={`fleet-inbox-item-${row.id}`}>
              <span className="fleet-row-title">{row.headline}</span>
              {shownResult === row.id && (
                <>
                  <span className="muted">
                    {COPY.reported(row.fromBotName)}. {COPY.otherBotsWords}
                  </span>
                  <blockquote className="fleet-quote">{row.text}</blockquote>
                </>
              )}
              <div className="fleet-actions">
                {row.toSessionId !== undefined && (
                  <button type="button" className="primary" data-testid={`fleet-inbox-continue-${row.id}`} onClick={() => openConversation(row.toSessionId ?? '')}>
                    {COPY.continueWith}
                  </button>
                )}
                <button type="button" data-testid={`fleet-inbox-show-${row.id}`} aria-expanded={shownResult === row.id} onClick={() => setShownResult(shownResult === row.id ? null : row.id)}>
                  {shownResult === row.id ? 'Hide what it said' : 'Show what it said'}
                </button>
                <button type="button" data-testid={`fleet-inbox-open-${row.id}`} onClick={() => openConversation(row.taskSessionId)}>
                  {COPY.open}
                </button>
                <button type="button" data-testid={`fleet-inbox-dismiss-${row.id}`} onClick={() => void window.waivebot.fleet.dismissInbox(row.id).then(load, load)}>
                  {COPY.dismiss}
                </button>
              </div>
            </li>
          ))}
        </ul>
      </div>

      <div className="fleet-section" data-testid="fleet-tasks">
        <div className="fleet-section-head">
          <h3>{COPY.tasksTitle}</h3>
          {taskForm === null && taskBots.length > 0 && (
            <button
              type="button"
              data-testid="fleet-task-new"
              onClick={() => {
                setError(null);
                setTaskForm({ botId: taskBots[0]?.id ?? '', title: '', prompt: '' });
              }}
            >
              {COPY.newTask}
            </button>
          )}
        </div>
        {taskForm !== null && (
          <form
            className="fleet-form"
            onSubmit={(e) => {
              e.preventDefault();
              void startTask();
            }}
          >
            <label>
              {COPY.taskBot}
              <select data-testid="fleet-task-bot" value={taskForm.botId} onChange={(e) => setTaskForm({ ...taskForm, botId: e.target.value })}>
                {taskBots.map((bot) => (
                  <option key={bot.id} value={bot.id}>
                    {bot.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {COPY.taskTitle}
              <input data-testid="fleet-task-title" value={taskForm.title} maxLength={120} onChange={(e) => setTaskForm({ ...taskForm, title: e.target.value })} />
            </label>
            <label>
              {COPY.taskPrompt}
              <textarea data-testid="fleet-task-prompt" value={taskForm.prompt} maxLength={20_000} onChange={(e) => setTaskForm({ ...taskForm, prompt: e.target.value })} />
              <span className="muted">{COPY.taskPromptHint}</span>
            </label>
            <div className="fleet-actions">
              <button type="submit" className="primary" data-testid="fleet-task-start" disabled={busy}>
                {COPY.taskStart}
              </button>
              <button type="button" onClick={() => setTaskForm(null)}>
                {COPY.cancel}
              </button>
            </div>
          </form>
        )}
        {tasks.length === 0 ? (
          <p className="muted">{COPY.tasksEmpty}</p>
        ) : (
          <ul className="fleet-list">
            {tasks.map((task) => (
              <li key={task.id} className="fleet-row" data-testid={`fleet-task-${task.id}`}>
                <span className="fleet-row-title">{task.title}</span>
                <span className="muted" data-testid={`fleet-taskstate-${task.id}`}>
                  {task.botName} · {task.stateLabel} · asked by {task.from}
                </span>
                {task.needsOk && (
                  <span className="muted" data-testid={`fleet-task-needs-ok-${task.id}`}>
                    {task.asked ? COPY.taskNeedsOkHint : COPY.taskNeedsRerunHint}
                  </span>
                )}
                <div className="fleet-actions">
                  {task.canStop && (
                    <button type="button" className="danger" data-testid={`fleet-task-stop-${task.id}`} onClick={() => void window.waivebot.fleet.stopTask(task.id).then(load, load)}>
                      {COPY.stop}
                    </button>
                  )}
                  {task.needsOk && task.asked && (
                    <button type="button" className="primary" data-testid={`fleet-task-answer-${task.id}`} onClick={() => setView('approvals')}>
                      {COPY.taskAnswer}
                    </button>
                  )}
                  {task.again !== undefined && (
                    <button type="button" className={task.needsOk && !task.asked ? 'primary' : undefined} data-testid={`fleet-task-again-${task.id}`} disabled={busy} onClick={() => void runAgain(task)}>
                      {COPY.taskAgain}
                    </button>
                  )}
                  <button type="button" data-testid={`fleet-task-open-${task.id}`} onClick={() => openConversation(task.sessionId)}>
                    {COPY.open}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="fleet-section" data-testid="fleet-groups">
        <div className="fleet-section-head">
          <h3>{COPY.groupsTitle}</h3>
          {groupForm === null && (
            <button
              type="button"
              data-testid="fleet-new-group"
              disabled={bots.length < 2}
              onClick={() => {
                setError(null);
                setGroupForm({ name: '', members: [] });
              }}
            >
              {COPY.newGroup}
            </button>
          )}
        </div>
        {groupForm === null && bots.length < 2 && (
          <p className="muted" data-testid="fleet-group-needs-two">
            {COPY.groupNeedsTwo}
          </p>
        )}
        {groupForm !== null && (
          <form
            className="fleet-form"
            onSubmit={(e) => {
              e.preventDefault();
              void createGroup();
            }}
          >
            <label>
              {COPY.groupName}
              <input data-testid="fleet-group-name" value={groupForm.name} maxLength={80} onChange={(e) => setGroupForm({ ...groupForm, name: e.target.value })} />
            </label>
            <fieldset className="fleet-members">
              <legend>{COPY.groupMembers}</legend>
              {bots.map((bot) => {
                const picked = groupForm.members.includes(bot.id);
                return (
                  <label key={bot.id}>
                    <input
                      type="checkbox"
                      data-testid={`fleet-group-member-${bot.id}`}
                      checked={picked}
                      // The seventh box cannot be ticked; unticking is always possible.
                      disabled={!picked && groupForm.members.length >= GROUP_MAX_MEMBERS}
                      onChange={() => setGroupForm({ ...groupForm, members: picked ? groupForm.members.filter((id) => id !== bot.id) : [...groupForm.members, bot.id] })}
                    />
                    {bot.name}
                  </label>
                );
              })}
            </fieldset>
            <div className="fleet-actions">
              <button type="submit" className="primary" data-testid="fleet-group-create" disabled={busy || groupDraftError(groupForm.name, groupForm.members, groups.length) !== null}>
                {COPY.groupCreate}
              </button>
              <button type="button" onClick={() => setGroupForm(null)}>
                {COPY.cancel}
              </button>
            </div>
          </form>
        )}
        {groups.length === 0 ? (
          <p className="muted">{COPY.groupsEmpty}</p>
        ) : (
          <ul className="fleet-list">
            {groups.map((group) => (
              <li key={group.id} className="fleet-row" data-testid={`fleet-group-${group.id}`}>
                <span className="fleet-row-title">{group.name}</span>
                <span className="muted">{group.members.map((id) => bots.find((bot) => bot.id === id)?.name ?? id).join(', ')}</span>
                <div className="fleet-actions">
                  <button
                    type="button"
                    data-testid={`fleet-group-open-${group.id}`}
                    onClick={() => {
                      chatStore.getState().newGroupChat(group.id);
                      toChat();
                    }}
                  >
                    {COPY.groupOpen}
                  </button>
                  {removing !== group.id && (
                    <button type="button" data-testid={`fleet-group-remove-${group.id}`} onClick={() => setRemoving(group.id)}>
                      {COPY.groupRemove}
                    </button>
                  )}
                </div>
                {removing === group.id && (
                  <div className="fleet-confirm" role="alertdialog" aria-label={COPY.groupRemove} data-testid={`fleet-group-remove-ask-${group.id}`}>
                    <span>{COPY.groupRemoveAsk(group.name)}</span>
                    <div className="fleet-actions">
                      <button
                        type="button"
                        className="danger"
                        data-testid={`fleet-group-remove-yes-${group.id}`}
                        onClick={() => {
                          setRemoving(null);
                          void removeGroup(group.id);
                        }}
                      >
                        {COPY.groupRemoveYes}
                      </button>
                      <button type="button" data-testid={`fleet-group-remove-no-${group.id}`} onClick={() => setRemoving(null)}>
                        {COPY.groupRemoveNo}
                      </button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
