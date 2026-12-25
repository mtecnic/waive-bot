import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { catchUpPolicy, DEFAULT_CATCH_UP_LATE_MINUTES, MAX_CATCH_UP_LATE_MINUTES, MAX_REMINDER_CHARS, MIN_CATCH_UP_LATE_MINUTES, reminderName } from '../../../../shared/routines';
import type { ResultPlace, Routine, RoutineRun, SchedulerStatus } from '../../../../shared/routines';
import type { RunnerCapabilities } from '../../../../shared/sandbox';
import { EmptyHint } from '../../shell/EmptyHint';
import { useAppStore } from '../../state/appStore';
import { watchRunnerStatus } from '../../state/runnerStatus';
import { discordOwnerProblem } from '../../../../shared/discordOwner';
import { grantFor } from '../../../../shared/mailAccess';
import { OWNER_PLACES } from '../../../../shared/ownerPlaces';
import { telegramOwnerProblem } from '../../../../shared/telegramOwner';
import { ownerOf } from '../gateway/model';
import { withGrant } from '../mailboxes/mailboxCopy';
import { updateMailbox } from '../mailboxes/settingsActions';
import { REMINDER_COPY } from '../reminders/copy';
import { RemindersToYouField } from '../reminders/RemindersToYouField';
import { onAfterSave, writtenBy } from '../reminders/saved';
import { WebhookFields } from '../webhooks/WebhookFields';
import { WEBHOOK_COPY } from '../webhooks/webhookCopy';
import { useRoutineDraft } from './draftStore';
import { FolderFields } from './FolderFields';
import { MailFields, senderCheckOf } from './MailFields';
import { SEND_RESULT_COPY, SendResultField } from './SendResultField';
import { describeTrigger, EMPTY_FOLDER_WHEN, EMPTY_MAIL_WHEN, EMPTY_WHEN, fromTrigger, isTimed, MIN_PROMPT_CHARS, needsAttention, plainError, QUIET_REPLY, runLabelWithWaiting, toTrigger, WEEKDAYS } from './schedule';
import type { MailWhen, WhenForm, WhenKind } from './schedule';
import { WAKE_COPY } from './wakeCopy';
import { WakeField } from './WakeField';
import './routines.css';


const HISTORY_ROWS = 30;


const DEFAULT_MAX_RUNS = 6;

/** The hours typed on the form as the minutes a task stores, kept inside what a task may hold. */
const catchUpMinutes = (hours: number | undefined): number => {
  const minutes = Math.round((Number.isFinite(hours) ? (hours as number) : DEFAULT_CATCH_UP_LATE_MINUTES / 60) * 60);
  return Math.max(MIN_CATCH_UP_LATE_MINUTES, Math.min(minutes, MAX_CATCH_UP_LATE_MINUTES));
};

const localTimezone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};

function newId(): string {
  return `routine-${crypto.randomUUID()}`;
}

function when(iso: string | undefined): string {
  if (iso === undefined) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/**
 * Scheduled tasks: the list, the form, and what happened on each run.
 *
 * The form's fields live in this component only. Nothing that arrives from
 * the background (a list reload, a finished run) writes to them: the earlier
 * app reused its "list changed" event for "a run finished", and a run ending
 * wiped a half-filled form.
 */
export function RoutinesView() {
  const bots = useAppStore((s) => s.settings?.bots);
  const mailboxes = useAppStore((s) => s.settings?.mail.mailboxes);
  const connectors = useAppStore((s) => s.settings?.connectors);
  const webhooksOn = useAppStore((s) => s.settings?.webhooks.enabled === true);
  const settings = useAppStore((s) => s.settings);
  const approvals = useAppStore((s) => s.approvals);
  const setView = useAppStore((s) => s.setView);
  const timezone = useMemo(localTimezone, []);
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [status, setStatus] = useState<SchedulerStatus | null>(null);
  const [capabilities, setCapabilities] = useState<RunnerCapabilities | null>(null);
  const [histories, setHistories] = useState<Record<string, RoutineRun[]>>({});
  const [selected, setSelected] = useState<string | null>(null);
  // Kept outside the page: a half-written task survives a trip to another page (to share a folder, say) and back.
  const [draft, setDraft] = useRoutineDraft();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dismissedAt, setDismissedAt] = useState<number>(0);
  const alive = useRef(true);

  const loadHistory = useCallback(async (id: string): Promise<void> => {
    try {
      const runs = await window.waivebot.routines.history(id, HISTORY_ROWS);
      if (alive.current) setHistories((current) => ({ ...current, [id]: runs }));
    } catch {
      // The history is extra information; the list still works without it.
    }
  }, []);

  const loadList = useCallback(async (): Promise<void> => {
    try {
      const [list, schedulerStatus] = await Promise.all([window.waivebot.routines.list(), window.waivebot.routines.status()]);
      if (!alive.current) return;
      setRoutines(list);
      setStatus(schedulerStatus);
      await Promise.all(list.map((routine) => loadHistory(routine.id)));
    } catch (err) {
      if (alive.current) setError(plainError(err));
    }
  }, [loadHistory]);

  useEffect(() => {
    alive.current = true;
    void loadList();
    const stopWatching = watchRunnerStatus((result) => {
      if (alive.current) setCapabilities(result);
    });
    const offChanged = window.waivebot.routines.onChanged(() => void loadList());
    // A finished run has its own event. It refreshes that task's history and the status line, and touches nothing else.
    const offFinished = window.waivebot.routines.onRunFinished(({ run }) => {
      void loadHistory(run.routineId);
      void window.waivebot.routines
        .status()
        .then((next) => {
          if (alive.current) setStatus(next);
        })
        .catch(() => undefined);
    });
    return () => {
      alive.current = false;
      stopWatching();
      offChanged();
      offFinished();
    };
  }, [loadList, loadHistory]);

  /** Undefined when the bot no longer exists: the task then cannot run until it is given another one. */
  const botOf = (id: string): string | undefined => bots?.find((bot) => bot.id === id)?.name;
  /** What a run left in the approvals list for the owner. Its changes were not made; "Finished" alone would hide that. */
  const waitingFor = (run: RoutineRun): number => (run.sessionId === undefined ? 0 : approvals.filter((item) => item.state === 'queued' && item.sessionId === run.sessionId).length);

  /** A reminder was shown: "Finished" would sound as if somebody had done it. */
  const labelOf = (routine: Routine, run: RoutineRun): string => (routine.remind !== undefined && run.status === 'success' ? 'Shown to you' : runLabelWithWaiting(run, waitingFor(run)));

  const attention = useMemo(() => {
    const now = new Date();
    return routines
      // Of a reminder whose time passed while the app was closed, the newest is told late.
      .filter((routine) => routine.remind === undefined)
      .map((routine) => ({
        routine,
        runs: (histories[routine.id] ?? []).filter((run) => needsAttention(run, now) && Date.parse(run.scheduledFor) > dismissedAt),
      }))
      .filter((entry) => entry.runs.length > 0);
  }, [routines, histories, dismissedAt]);

  const startNew = (remind = false): void => {
    setError(null);
    setNotice(null);
    setDraft({ id: null, saveId: newId(), name: '', prompt: '', botId: bots?.[0]?.id ?? 'assistant', heartbeat: false, when: remind ? { ...EMPTY_WHEN, kind: 'once' } : EMPTY_WHEN, maxRunsPerHour: DEFAULT_MAX_RUNS, ...(remind ? { remind } : {}) });
  };

  const startEdit = (routine: Routine): void => {
    setError(null);
    setNotice(null);
    // A task whose bot was deleted opens on the first bot there is, so saving it gives it one that exists. A
    // reminder needs none; its bot is only who wrote it.
    const botId = botOf(routine.botId) === undefined && routine.remind === undefined ? (bots?.[0]?.id ?? routine.botId) : routine.botId;
    const perHour = routine.rateCap.perMs === 3_600_000 ? routine.rateCap.maxRuns : DEFAULT_MAX_RUNS;
    const policy = catchUpPolicy(routine);
    setDraft({ id: routine.id, saveId: routine.id, name: routine.name, prompt: routine.prompt, botId, heartbeat: routine.heartbeat, when: fromTrigger(routine.trigger), maxRunsPerHour: perHour, catchUp: policy.enabled, catchUpHours: Math.max(1, Math.round(policy.maxLateMs / 3_600_000)), toDiscord: routine.alsoSendTo?.includes('discord-dm') === true, toTelegram: routine.alsoSendTo?.includes('telegram-dm') === true, wake: routine.wakeComputer === true, ...(routine.remind !== undefined ? { remind: true } : {}) });
  };

  const patchWhen = (patch: Partial<WhenForm>): void => setDraft((current) => (current === null ? current : { ...current, when: { ...current.when, ...patch } }));
  const patchMail = (patch: Partial<MailWhen>): void =>
    setDraft((current) => (current === null ? current : { ...current, when: { ...current.when, mail: { ...(current.when.mail ?? EMPTY_MAIL_WHEN), ...patch } } }));
  /** Choosing "when mail arrives" picks the only mailbox there is, so one connected mailbox needs no extra click. */
  const sharedFolders = (connectors ?? []).flatMap((connector) => (connector.kind === 'files' ? [{ id: connector.id, name: connector.name, enabled: connector.enabled, folders: connector.folders.length }] : []));
  const foldersName = (id: string): string | undefined => sharedFolders.find((entry) => entry.id === id)?.name;
  const chooseKind = (kind: WhenKind): void => {
    if (kind === 'webhook') {
      // The address is made once and kept: switching the choice back and forth does not change it.
      return setDraft((current) => (current === null ? current : { ...current, when: { ...current.when, kind, webhook: current.when.webhook ?? { hookId: `hook-${crypto.randomUUID()}`, tools: [] } } }));
    }
    if (kind === 'folder') {
      return setDraft((current) => {
        if (current === null) return current;
        const folder = current.when.folder ?? EMPTY_FOLDER_WHEN;
        const usable = sharedFolders.filter((entry) => entry.enabled);
        return { ...current, when: { ...current.when, kind, folder: folder.connectorId === '' && usable.length === 1 ? { ...folder, connectorId: usable[0]?.id ?? '' } : folder } };
      });
    }
    if (kind !== 'mail') return patchWhen({ kind });
    setDraft((current) => {
      if (current === null) return current;
      const mail = current.when.mail ?? EMPTY_MAIL_WHEN;
      const only = (mailboxes ?? []).filter((mailbox) => mailbox.enabled);
      return { ...current, when: { ...current.when, kind, mail: mail.mailboxId === '' && only.length === 1 ? { ...mail, mailboxId: only[0]?.id ?? '' } : mail } };
    });
  };
  const mailboxName = (id: string): string | undefined => mailboxes?.find((mailbox) => mailbox.id === id)?.label;
  const canRead = (botId: string, mailboxId: string): boolean => grantFor({ mail: { mailboxes: mailboxes ?? [], knownContacts: [], sendRules: [] } }, botId, mailboxId).read;
  /** Why a saved mail task can never start although it is switched on, so the list says it instead of staying silent. */
  const mailProblem = (routine: Routine): 'no-read' | 'no-sender-check' | null => {
    if (routine.trigger.kind !== 'mail') return null;
    const trigger = routine.trigger;
    const mailbox = mailboxes?.find((entry) => entry.id === trigger.mailboxId && entry.enabled);
    // A missing mailbox or bot has its own line.
    if (mailbox === undefined || botOf(routine.botId) === undefined) return null;
    if (!canRead(routine.botId, mailbox.id)) return 'no-read';
    if (trigger.trusted !== undefined && senderCheckOf(mailbox) !== 'ok') return 'no-sender-check';
    return null;
  };

  const save = async (): Promise<void> => {
    if (draft === null) return;
    const remind = draft.remind === true;
    const prompt = draft.prompt.trim();
    const name = remind ? reminderName(prompt) : draft.name.trim();
    if (remind && prompt === '') return setError('Write what you want to be reminded of.');
    if (name === '') return setError('Give the task a name.');
    if (!remind && prompt.length < MIN_PROMPT_CHARS) return setError('Write out the whole task. It starts fresh each time and only knows what is written here.');
    const existing = routines.find((routine) => routine.id === draft.id);
    const trigger = toTrigger(draft.when, timezone, new Date());
    if (!trigger.ok) return setError(trigger.error);
    const byMail = !isTimed(trigger.trigger);
    const id = draft.id ?? draft.saveId;
    if (trigger.trigger.kind === 'webhook') {
      // No secret, no task: an address with nothing to check a caller against must never exist.
      const has = await window.waivebot.webhooks.hasSecret(id).catch(() => false);
      if (!alive.current) return;
      if (!has) return setError(WEBHOOK_COPY.needsSecret);
    }
    const maxRuns = Math.max(1, Math.min(Math.floor(draft.maxRunsPerHour) || DEFAULT_MAX_RUNS, 1000));
    const alsoSendTo: ResultPlace[] = [...(draft.toDiscord === true ? ['discord-dm' as const] : []), ...(draft.toTelegram === true ? ['telegram-dm' as const] : [])];
    setBusy(true);
    setError(null);
    try {
      const routine: Routine = {
        id,
        botId: draft.botId,
        name,
        enabled: remind ? onAfterSave(existing, trigger.trigger) : (existing?.enabled ?? true),
        trigger: trigger.trigger,
        prompt,
        // A task that mail starts has its own limit on the form: a busy mailbox must not be able to start it without end.
        rateCap: byMail ? { maxRuns, perMs: 3_600_000 } : (existing?.rateCap ?? { maxRuns: DEFAULT_MAX_RUNS, perMs: 3_600_000 }),
        tokenBudget: existing?.tokenBudget ?? 200_000,
        heartbeat: !remind && draft.heartbeat,
        ...(remind ? { remind: writtenBy(existing, prompt) } : {}),
        // Only a task with a time can miss one, and a reminder is always told late.
        ...(byMail || remind ? {} : { catchUp: { enabled: draft.catchUp ?? true, maxLateMinutes: catchUpMinutes(draft.catchUpHours) } }),
        // The main process keeps this one and refuses it when it cannot be done.
        ...(!remind && alsoSendTo.length > 0 ? { alsoSendTo } : {}),
        // Nothing to wake for where something that happens starts the task.
        ...(!byMail && draft.wake === true ? { wakeComputer: true } : {}),
      };
      const saved = await window.waivebot.routines.save(routine);
      if (!alive.current) return;
      setDraft(null);
      setSelected(saved.id);
      setNotice(!remind ? `Saved "${saved.name}".` : saved.enabled ? REMINDER_COPY.set(saved.name) : REMINDER_COPY.savedOff(saved.name));
      await loadList();
    } catch (err) {
      if (alive.current) setError(plainError(err));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const toggle = async (routine: Routine, enabled: boolean): Promise<void> => {
    setError(null);
    try {
      if (enabled && routine.trigger.kind === 'webhook' && !(await window.waivebot.webhooks.hasSecret(routine.id).catch(() => false))) {
        if (alive.current) setError(WEBHOOK_COPY.needsSecretToEnable);
        return;
      }
      await window.waivebot.routines.save({ ...routine, enabled });
      await loadList();
    } catch (err) {
      if (alive.current) setError(plainError(err));
    }
  };

  const runNow = async (routine: Routine): Promise<void> => {
    setError(null);
    setNotice(null);
    try {
      const result = await window.waivebot.routines.runNow(routine.id);
      if (!alive.current) return;
      if (result.started) {
        setSelected(routine.id);
        // It is in the bar below by now.
        if (routine.remind !== undefined) return void (await loadHistory(routine.id));
        setNotice(`"${routine.name}" has started. Its result will appear in the history below.`);
        await loadHistory(routine.id);
      } else {
        setError(result.reason ?? 'The task could not be started.');
      }
    } catch (err) {
      if (alive.current) setError(plainError(err));
    }
  };

  const remove = async (routine: Routine): Promise<void> => {
    setError(null);
    try {
      await window.waivebot.routines.remove(routine.id);
      if (!alive.current) return;
      if (selected === routine.id) setSelected(null);
      if (draft?.id === routine.id) setDraft(null);
      await loadList();
    } catch (err) {
      if (alive.current) setError(plainError(err));
    }
  };

  const shownHistory = selected === null ? [] : (histories[selected] ?? []);
  const selectedRoutine = routines.find((routine) => routine.id === selected);

  return (
    <section className="feature-view routines" data-testid="routines-view">
      <header className="routines-head">
        <h2>Scheduled tasks</h2>
        <div className="routines-new">
          <button type="button" data-testid="reminder-new" onClick={() => startNew(true)}>
            New reminder
          </button>
          <button type="button" className="primary" data-testid="routine-new" onClick={() => startNew()}>
            New task
          </button>
        </div>
      </header>

      <p className="routines-note" data-testid="routines-only-while-open">
        Scheduled tasks run only while waivebot is open. It can stay open in the notification area after you close its window (Settings, “When the window is closed”). A time that passes while it is not running is made up once, late, unless the task says otherwise.
      </p>

      {status !== null && !status.available && (
        <p className="routines-banner warn" data-testid="routines-unavailable" role="status">
          {status.reason ?? 'Scheduled tasks are not running right now.'}
        </p>
      )}

      {capabilities !== null && capabilities.checking !== true && !capabilities.fsWriteConfined && (
        <p className="routines-note" data-testid="routines-commands-note">
          Scheduled tasks cannot run commands on this computer, because nothing here keeps a command inside a bot’s folder. They can still read and write files in the bot’s folder. {capabilities.note}
        </p>
      )}

      {attention.length > 0 && (
        <div className="routines-banner warn" data-testid="routines-missed" role="status">
          <strong>Some scheduled runs did not happen.</strong>
          <ul>
            {attention.map(({ routine, runs }) => {
              const missed = runs.filter((run) => run.status === 'missed').length;
              const stale = runs.length - missed;
              return (
                <li key={routine.id}>
                  {routine.name}: {missed > 0 ? `${missed} missed while the app was closed` : ''}
                  {missed > 0 && stale > 0 ? ', ' : ''}
                  {stale > 0 ? `${stale} cut off when the app stopped unexpectedly` : ''}
                </li>
              );
            })}
          </ul>
          <button type="button" className="ghost" data-testid="routines-missed-dismiss" onClick={() => setDismissedAt(Date.now())}>
            Got it
          </button>
        </div>
      )}

      {error !== null && (
        <p className="routines-banner danger" data-testid="routines-error" role="alert">
          {error}
        </p>
      )}
      {notice !== null && error === null && (
        <p className="routines-banner ok" data-testid="routines-notice" role="status">
          {notice}
        </p>
      )}

      {routines.length === 0 && draft === null ? (
        <EmptyHint
          icon="routines"
          action={
            <button type="button" data-testid="routine-new-empty" onClick={() => startNew()}>
              New task
            </button>
          }
        >
          <p className="muted" data-testid="routines-empty">
            Nothing is scheduled yet. A scheduled task is a job a bot does on its own at a set time, for example “every weekday at 9, check the orders folder and write a summary”.
          </p>
        </EmptyHint>
      ) : (
        <ul className="routines-list">
          {routines.map((routine) => {
            const latest = histories[routine.id]?.[0];
            const bot = botOf(routine.botId);
            return (
              <li key={routine.id} className={`routine-row${selected === routine.id ? ' selected' : ''}`} data-testid="routine-row" data-routine-id={routine.id}>
                <label className="routine-toggle" title={routine.enabled ? 'Switched on' : 'Switched off'}>
                  <input type="checkbox" data-testid="routine-enabled" checked={routine.enabled} onChange={(event) => void toggle(routine, event.target.checked)} />
                  <span className="sr-only">Switched on</span>
                </label>
                <button type="button" className="routine-main ghost" data-testid="routine-select" onClick={() => setSelected(selected === routine.id ? null : routine.id)}>
                  <span className="routine-title">{routine.name}</span>
                  <span className="muted">
                    {describeTrigger(routine.trigger, timezone, mailboxName, foldersName)}
                    {routine.remind !== undefined ? ` · only reminds you${routine.remind === 'bot' ? `, set by ${bot ?? 'a bot that was deleted'}` : ''}` : bot !== undefined ? ` · ${bot}` : ''}
                    {routine.heartbeat ? ' · quiet when there is nothing to report' : ''}
                    {routine.alsoSendTo !== undefined && routine.alsoSendTo.length > 0 ? <span data-testid="routine-sends">{` · ${SEND_RESULT_COPY.inList(routine.alsoSendTo.map((place) => OWNER_PLACES[place].name))}`}</span> : null}
                    {routine.wakeComputer === true ? <span data-testid="routine-wakes">{` · ${WAKE_COPY.inList}`}</span> : null}
                  </span>
                  {bot === undefined && routine.remind === undefined && (
                    <span className="routine-orphan" data-testid="routine-orphan">
                      Its bot was deleted, so it cannot run. Press Edit to choose another bot.
                    </span>
                  )}
                  {mailProblem(routine) === 'no-read' && (
                    <span className="routine-orphan" data-testid="routine-mail-no-read">
                      {bot ?? 'Its bot'} is not allowed to read this mailbox, so new mail cannot start this task. Allow it under Mail, then “Who can do what”.
                    </span>
                  )}
                  {mailProblem(routine) === 'no-sender-check' && (
                    <span className="routine-orphan" data-testid="routine-mail-trusted-unavailable">
                      It is set to “Only from these people”, which cannot work on this mailbox as it is set up, so it will not start. Press Edit to see why.
                    </span>
                  )}
                  {routine.trigger.kind === 'mail' && mailboxes?.some((mailbox) => mailbox.id === (routine.trigger.kind === 'mail' ? routine.trigger.mailboxId : '') && mailbox.enabled) !== true && (
                    <span className="routine-orphan" data-testid="routine-mail-orphan">
                      Its mailbox is not connected or is switched off, so new mail cannot start it. Press Edit to choose another mailbox.
                    </span>
                  )}
                  {routine.trigger.kind === 'webhook' && !webhooksOn && (
                    <span className="routine-orphan" data-testid="routine-webhook-off">
                      {WEBHOOK_COPY.listOff}
                    </span>
                  )}
                  {routine.trigger.kind === 'folder' && sharedFolders.find((entry) => entry.id === (routine.trigger.kind === 'folder' ? routine.trigger.connectorId : ''))?.enabled !== true && (
                    <span className="routine-orphan" data-testid="routine-folder-orphan">
                      Its shared folders were removed or switched off, so a new file cannot start it. Press Edit to choose other folders.
                    </span>
                  )}
                  {latest !== undefined && (
                    <span className="muted" data-testid="routine-last">
                      Last: {labelOf(routine, latest)} ({when(latest.finishedAt ?? latest.startedAt ?? latest.scheduledFor)})
                    </span>
                  )}
                </button>
                <span className="routine-actions">
                  <button type="button" data-testid="routine-run-now" onClick={() => void runNow(routine)}>
                    {routine.remind !== undefined ? 'Show now' : 'Run now'}
                  </button>
                  <button type="button" data-testid="routine-edit" onClick={() => startEdit(routine)}>
                    Edit
                  </button>
                  <button type="button" className="danger" data-testid="routine-remove" onClick={() => void remove(routine)}>
                    Delete
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {draft !== null && (
        <form
          className="routine-editor"
          data-testid="routine-editor"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <h3>{draft.remind === true ? (draft.id === null ? 'New reminder' : 'Edit reminder') : draft.id === null ? 'New scheduled task' : 'Edit scheduled task'}</h3>
          {draft.remind === true ? (
            <>
              <label>
                What do you want to be reminded of?
                <textarea data-testid="reminder-words" value={draft.prompt} rows={2} maxLength={MAX_REMINDER_CHARS} onChange={(event) => setDraft({ ...draft, prompt: event.target.value })} placeholder="Call the supplier about the late delivery." />
              </label>
              {writtenBy(routines.find((routine) => routine.id === draft.id), draft.prompt.trim()) === 'bot' && (
                <p className="muted" data-testid="reminder-by-bot">
                  {REMINDER_COPY.byBot(botOf(draft.botId))}
                </p>
              )}
              <p className="muted">You are shown these words when it is time. No bot runs and no model is asked, so nothing is looked up. If waivebot is closed then, you are told when it is open again.</p>
            </>
          ) : (
            <>
              <label>
                Name
                <input data-testid="routine-name" value={draft.name} maxLength={120} onChange={(event) => setDraft({ ...draft, name: event.target.value })} placeholder="Morning order summary" />
              </label>
              <label>
                What should the bot do?
                <textarea
                  data-testid="routine-prompt"
                  value={draft.prompt}
                  rows={6}
                  maxLength={20_000}
                  onChange={(event) => setDraft({ ...draft, prompt: event.target.value })}
                  placeholder="Look in the Orders folder, add up yesterday’s orders and write the total to summary.md."
                />
              </label>
              <p className="muted" data-testid="routine-standalone-hint">
                This task starts fresh each time. It does not remember any chat or its earlier runs, so it must say everything the bot needs: what to do, which files or websites, and where to put the result. Never write “as discussed”.
              </p>
              {routines.find((routine) => routine.id === draft.id)?.othersWords === true && (
                <p className="muted" data-testid="routine-others-words">
                  A bot set this task up after reading things other people wrote. So a message you stopped being asked about is asked about again in this task, unless the bot is at Full auto, and sending with Git never goes from here by itself. If you do not want that, make a new task yourself.
                </p>
              )}
            </>
          )}
          <label>
            When
            <select data-testid="routine-when" value={draft.when.kind} onChange={(event) => chooseKind(event.target.value as WhenKind)}>
              <option value="daily">Every day at a set time</option>
              <option value="weekly">Every week on a set day</option>
              <option value="once">Once, at a set date and time</option>
              {draft.remind !== true && (
                <>
                  <option value="mail" data-testid="routine-when-mail">
                    When mail arrives
                  </option>
                  <option value="folder" data-testid="routine-trigger-folder">
                    When a new file arrives in a shared folder
                  </option>
                </>
              )}
              {/* Set apart at the end of the list: both need technical knowledge that the choices above do not. */}
              <optgroup label={draft.remind === true ? 'Technical' : 'More ways to start a task (technical)'} data-testid="routine-when-technical">
                {draft.remind !== true && (
                  <option value="webhook" data-testid="routine-trigger-webhook">
                    When another app calls in
                  </option>
                )}
                <option value="cron">Advanced schedule</option>
              </optgroup>
            </select>
          </label>
          {draft.when.kind === 'mail' && (
            <MailFields
              mail={draft.when.mail ?? EMPTY_MAIL_WHEN}
              patch={patchMail}
              mailboxes={(mailboxes ?? []).map((mailbox) => ({ id: mailbox.id, label: mailbox.label, address: mailbox.address, enabled: mailbox.enabled, senderCheck: senderCheckOf(mailbox) }))}
              botTools={bots?.find((bot) => bot.id === draft.botId)?.tools ?? []}
              maxRuns={draft.maxRunsPerHour}
              setMaxRuns={(value) => setDraft({ ...draft, maxRunsPerHour: value })}
              bot={{ name: botOf(draft.botId) ?? 'This bot', canRead: canRead(draft.botId, draft.when.mail?.mailboxId ?? '') }}
              onAllowRead={() => {
                const mailboxId = draft.when.mail?.mailboxId ?? '';
                void updateMailbox(mailboxId, (current) => withGrant(current, draft.botId, { read: true }));
              }}
            />
          )}
          {draft.when.kind === 'folder' && (
            <FolderFields
              folder={draft.when.folder ?? EMPTY_FOLDER_WHEN}
              onChange={(folder) => patchWhen({ folder })}
              connectors={sharedFolders}
              botName={botOf(draft.botId) ?? 'This bot'}
              botTools={bots?.find((bot) => bot.id === draft.botId)?.tools ?? []}
              onOpenData={() => setView('connectors')}
            />
          )}
          {draft.when.kind === 'webhook' && draft.when.webhook !== undefined && (
            <WebhookFields
              routineId={draft.id ?? draft.saveId}
              trigger={{ kind: 'webhook', hookId: draft.when.webhook.hookId, tools: draft.when.webhook.tools }}
              onChange={(next) => patchWhen({ webhook: { hookId: next.hookId, tools: [...(next.tools ?? [])] } })}
              botTools={bots?.find((bot) => bot.id === draft.botId)?.tools ?? []}
            />
          )}
          {(draft.when.kind === 'folder' || draft.when.kind === 'webhook') && (
            <label>
              At most this many runs an hour
              <input type="number" data-testid="routine-event-max-runs" min={1} max={1000} value={draft.maxRunsPerHour} onChange={(event) => setDraft({ ...draft, maxRunsPerHour: Number(event.target.value) })} />
            </label>
          )}
          {draft.when.kind === 'weekly' && (
            <label>
              Day
              <select data-testid="routine-weekday" value={draft.when.weekday} onChange={(event) => patchWhen({ weekday: Number(event.target.value) })}>
                {WEEKDAYS.map((day, index) => (
                  <option key={day} value={index}>
                    {day}
                  </option>
                ))}
              </select>
            </label>
          )}
          {(draft.when.kind === 'daily' || draft.when.kind === 'weekly') && (
            <label>
              Time
              <input type="time" data-testid="routine-time" value={draft.when.time} onChange={(event) => patchWhen({ time: event.target.value })} />
            </label>
          )}
          {draft.when.kind === 'once' && (
            <label>
              Date and time
              <input type="datetime-local" data-testid="routine-once-at" value={draft.when.onceAt} onChange={(event) => patchWhen({ onceAt: event.target.value })} />
            </label>
          )}
          {draft.when.kind === 'cron' && (
            <label>
              Schedule (minute, hour, day of the month, month, day of the week)
              <input data-testid="routine-cron" value={draft.when.cron} onChange={(event) => patchWhen({ cron: event.target.value })} placeholder="0 9 * * 1-5" spellCheck={false} />
            </label>
          )}
          {draft.when.kind !== 'once' && draft.when.kind !== 'mail' && draft.when.kind !== 'folder' && draft.when.kind !== 'webhook' && <p className="muted">Times are in this computer’s time zone ({timezone}).</p>}
          {draft.when.kind !== 'mail' && draft.when.kind !== 'folder' && draft.when.kind !== 'webhook' && <WakeField wake={draft.wake === true} remind={draft.remind === true} onChange={(wake) => setDraft({ ...draft, wake })} />}
          {draft.remind === true ? (
            <RemindersToYouField onOpenMessaging={() => setView('gateway')} />
          ) : (
            <>
              <label>
                Which bot
                <select data-testid="routine-bot" value={draft.botId} onChange={(event) => setDraft({ ...draft, botId: event.target.value })}>
                  {(bots ?? []).map((bot) => (
                    <option key={bot.id} value={bot.id}>
                      {bot.name}
                    </option>
                  ))}
                </select>
              </label>
              {draft.when.kind !== 'mail' && draft.when.kind !== 'folder' && draft.when.kind !== 'webhook' && (
                <>
                  <label className="routine-check">
                    <input type="checkbox" data-testid="routine-catch-up" checked={draft.catchUp ?? true} onChange={(event) => setDraft({ ...draft, catchUp: event.target.checked })} />
                    If a time passes while waivebot or this computer is off, run once when it is back
                  </label>
                  {(draft.catchUp ?? true) && (
                    <label>
                      ...but not if that would be more than this many hours late
                      <input
                        type="number"
                        data-testid="routine-catch-up-hours"
                        min={1}
                        max={Math.floor(MAX_CATCH_UP_LATE_MINUTES / 60)}
                        value={draft.catchUpHours ?? DEFAULT_CATCH_UP_LATE_MINUTES / 60}
                        onChange={(event) => setDraft({ ...draft, catchUpHours: Number(event.target.value) })}
                      />
                    </label>
                  )}
                  <p className="muted">However many times were missed, the task runs once for them, not once for each. The run is told that it is late.</p>
                </>
              )}
              <label className="routine-check">
                <input type="checkbox" data-testid="routine-heartbeat" checked={draft.heartbeat} onChange={(event) => setDraft({ ...draft, heartbeat: event.target.checked })} />
                Only tell me when there is something to report
              </label>
              <SendResultField
                toDiscord={draft.toDiscord === true}
                onChange={(toDiscord) => setDraft((current) => current && { ...current, toDiscord })}
                problem={settings === null ? 'not-connected' : discordOwnerProblem(settings.integrations.discord)}
                ownerName={settings === null ? undefined : ownerOf(settings, 'discord')?.name}
                telegram={{
                  on: draft.toTelegram === true,
                  onChange: (toTelegram) => setDraft((current) => current && { ...current, toTelegram }),
                  problem: settings === null ? 'not-connected' : telegramOwnerProblem(settings.integrations.telegram),
                  ownerName: settings === null ? undefined : ownerOf(settings, 'telegram')?.name,
                }}
                onOpenMessaging={() => setView('gateway')}
              />
            </>
          )}
          <div className="routine-editor-actions">
            <button type="submit" className="primary" data-testid="routine-save" disabled={busy}>
              Save
            </button>
            <button type="button" data-testid="routine-cancel" onClick={() => setDraft(null)} disabled={busy}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {selectedRoutine !== undefined && (
        <section className="routine-history" data-testid="routine-history">
          <h3>What happened: {selectedRoutine.name}</h3>
          {shownHistory.length === 0 ? (
            <p className="muted">This task has not run yet.</p>
          ) : (
            <ul>
              {shownHistory.map((run) => (
                <li key={run.id} className={`routine-run status-${run.status}${run.lateByMs !== undefined && run.status !== 'missed' ? ' late' : ''}`} data-testid="routine-run" data-status={run.status} data-late={run.lateByMs !== undefined && run.status !== 'missed' ? 'true' : 'false'}>
                  <span className="routine-run-label">{labelOf(selectedRoutine, run)}</span>
                  <span className="muted">
                    {run.eventKey !== undefined ? 'Started' : 'Due'} {when(run.scheduledFor)}
                  </span>
                  {run.eventLabel !== undefined && run.eventLabel !== '' && (
                    <span className="routine-run-event" data-testid="routine-run-event">
                      {/* The label is the sender's own subject line: shown as text, never acted on. */}
                      Started by: {run.eventLabel}
                    </span>
                  )}
                  {waitingFor(run) > 0 && (
                    <p className="routine-run-waiting" data-testid="routine-run-waiting">
                      The bot wanted to do something that needs your yes, so that part was not done.{' '}
                      <button type="button" className="ob-link" data-testid="routine-open-approvals" onClick={() => setView('approvals')}>
                        Open Approvals
                      </button>
                    </p>
                  )}
                  {run.summary !== undefined && run.summary.trim() !== '' && <p className="routine-run-summary">{run.summary.trim() === QUIET_REPLY ? 'Nothing to report.' : run.summary}</p>}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </section>
  );
}
