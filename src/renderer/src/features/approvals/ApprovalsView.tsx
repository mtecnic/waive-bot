import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ApprovalChoice, ApprovalItem, Grant } from '../../../../shared/approvals';
import type { RunnerCapabilities } from '../../../../shared/sandbox';
import { useAppStore } from '../../state/appStore';
import { watchRunnerStatus } from '../../state/runnerStatus';
import { FailedSendNotices } from '../mail/FailedSends';
import { againRequest } from '../fleet/model';
import { goalChainLine, goalLabelLine } from '../goals/goalsModel';
import { actionFields, askedEveryTime, describeApproval, describeAsker, describeContainment, describeExpiry, describeGrant, formatWhen, fromBackgroundTask, offersAlways, payloadFields, warningLabels } from './describe';
import type { DescribeContext } from './describers';
import './approvals.css';

/**
 * The approvals inbox. Everything here is shown as plain text: the action,
 * the bot's name and the reason are data, never markup. A click names a
 * request and a choice and nothing else; what is approved is the action the
 * main process stored when the bot asked.
 */
export function ApprovalsView() {
  const items = useAppStore((s) => s.approvals);
  const acceptApprovals = useAppStore((s) => s.acceptApprovals);
  const bots = useAppStore((s) => s.settings?.bots);
  const [grants, setGrants] = useState<Grant[]>([]);
  const [capabilities, setCapabilities] = useState<RunnerCapabilities | null>(null);
  const [titles, setTitles] = useState<ReadonlyMap<string, string>>(new Map());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refreshGrants = useCallback(async () => {
    try {
      setGrants(await window.waivebot.approvals.grants());
    } catch {
      setGrants([]);
    }
  }, []);

  useEffect(() => {
    let live = true;
    window.waivebot.approvals.list().then(
      (list) => {
        if (live) acceptApprovals(list);
      },
      () => undefined,
    );
    const stopWatching = watchRunnerStatus((status) => setCapabilities(status));
    window.waivebot.sessions.list().then(
      (sessions) => {
        if (live) setTitles(new Map(sessions.map((session) => [session.id, session.title])));
      },
      () => undefined,
    );
    return () => {
      live = false;
      stopWatching();
    };
  }, [acceptApprovals]);

  // A decision can create or use up a standing permission, so the list is read again whenever the inbox changes.
  useEffect(() => {
    void refreshGrants();
  }, [items, refreshGrants]);

  const botNames = useMemo(() => new Map((bots ?? []).map((bot) => [bot.id, bot.name])), [bots]);
  const waiting = items.filter((item) => item.state === 'pending' || item.state === 'queued');

  const decide = async (item: ApprovalItem, choice: ApprovalChoice): Promise<void> => {
    setBusyId(item.id);
    setNotice(null);
    try {
      const accepted = await window.waivebot.approvals.decide(item.id, choice);
      if (!accepted) setNotice('That request was no longer waiting, so nothing was changed.');
      const next = await window.waivebot.approvals.list();
      acceptApprovals(next);
      // A background task has no "next time" of its own: it ran once and ended when it had to ask. A yes to what
      // it asked is only worth something if the task then runs again, so that is done here, once the last of its
      // requests has been answered.
      if (accepted && choice.decision === 'allow' && fromBackgroundTask(item)) setNotice(await runTaskAgain(item, next));
    } catch {
      setNotice('Your answer could not be saved. Nothing was allowed. Please try again.');
    } finally {
      setBusyId(null);
      void refreshGrants();
    }
  };

  const revoke = async (grant: Grant): Promise<void> => {
    setNotice(null);
    try {
      await window.waivebot.approvals.revokeGrant(grant.id);
    } catch {
      setNotice('That permission could not be taken back. Please try again.');
    }
    void refreshGrants();
  };

  return (
    <section className="feature-view approvals" data-testid="approvals-view">
      <h2>Approvals</h2>
      <p className="muted">When a bot wants to do something that needs your yes, it waits for you here. Nothing below has been done yet.</p>
      {/* About commands only, so it is shown only while a command is waiting: above a page read or a mail to send it explained nothing. */}
      {waiting.some((item) => item.kind === 'command') && (
        <p className="approvals-containment" data-testid="exec-containment">
          {describeContainment(capabilities)}
        </p>
      )}
      {notice !== null && (
        <p className="approvals-notice" role="status" data-testid="approvals-notice">
          {notice}
        </p>
      )}

      <FailedSendNotices />

      {waiting.length === 0 ? (
        <p className="approvals-empty" data-testid="approvals-empty">
          Nothing is waiting for you.
        </p>
      ) : (
        <ul className="approvals-list">
          {waiting.map((item) => (
            <ApprovalCard key={item.id} item={item} titles={titles} busy={busyId === item.id} onDecide={(choice) => void decide(item, choice)} />
          ))}
        </ul>
      )}

      <section className="approvals-grants" data-testid="approval-grants" aria-label="Standing permissions">
        <h3>Standing permissions</h3>
        {grants.length === 0 ? (
          <p className="muted">You have not given any bot a standing permission. Each one covers exactly one kind of action for one bot.</p>
        ) : (
          <>
            <p className="muted">Each of these covers exactly one kind of action for one bot, and nothing else. Take one back and the bot asks again.</p>
            <ul className="approvals-grant-list">
              {grants.map((grant) => {
                const words = describeGrant(grant);
                return (
                  <li key={grant.id} className="approvals-grant" data-testid="grant-row" data-grant-scope={grant.scope}>
                    <div>
                      <div className="approvals-grant-what">
                        {botNames.get(grant.botId) ?? grant.botId}: {words.what}
                      </div>
                      <div className="muted">
                        {words.howLong}. Given {formatWhen(grant.createdAt)}.
                      </div>
                    </div>
                    <button type="button" data-testid="grant-revoke" onClick={() => void revoke(grant)}>
                      Take back
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </section>
    </section>
  );
}

/**
 * Starts the task a request belonged to once more, after the owner allowed the request. Returns the sentence
 * shown to the owner. While other requests of the same task still wait, nothing is started: the task would only
 * stop at the next one again.
 */
async function runTaskAgain(item: ApprovalItem, approvals: readonly ApprovalItem[]): Promise<string> {
  const left = approvals.filter((other) => other.sessionId === item.sessionId && other.state === 'queued').length;
  if (left > 0) return `Allowed. This task has ${left === 1 ? 'one more request' : `${String(left)} more requests`} waiting below. It starts again when you have answered ${left === 1 ? 'it' : 'the last one'}.`;
  const manual = 'Allowed. The task could not be started again from here: open the Team page and press "Run again" on it.';
  try {
    const board = await window.waivebot.fleet.board();
    const task = board.tasks.find((candidate) => candidate.sessionId === item.sessionId);
    if (task === undefined) return manual;
    const started = await window.waivebot.fleet.startTask(againRequest(task));
    return started.ok ? `Allowed. ${item.botName} has started the task "${task.title}" again and will now do what you allowed. Its result appears on the Team page.` : `Allowed, but the task was not started again: ${started.message} You can start it from the Team page with "Run again".`;
  } catch {
    return manual;
  }
}

interface ApprovalCardProps {
  item: ApprovalItem;
  titles: ReadonlyMap<string, string>;
  busy: boolean;
  onDecide(choice: ApprovalChoice): void;
}

function ApprovalCard({ item, titles, busy, onDecide }: ApprovalCardProps) {
  const queued = item.state === 'queued';
  const background = queued && fromBackgroundTask(item);
  const warnings = warningLabels(item);
  const mailboxes = useAppStore((state) => state.settings?.mail.mailboxes);
  const context = useMemo<DescribeContext>(() => ({ mailboxAddress: (id) => mailboxes?.find((mailbox) => mailbox.id === id)?.address }), [mailboxes]);
  const plain = actionFields(item, context);
  const raw = payloadFields(item);
  const always = offersAlways(item);
  const kindTitle = describeApproval(item, context)?.title ?? null;
  const allBots = useAppStore((state) => state.settings?.bots);
  const heldTo = useMemo(() => (item.delegated === undefined ? null : goalChainLine(item.delegated, new Map((allBots ?? []).map((bot) => [bot.id, bot.name])))), [item.delegated, allBots]);
  return (
    <li className="approval-item" data-testid="approval-item" data-approval-state={item.state} data-approval-id={item.id}>
      <h3 className="approval-summary" data-testid="approval-summary">
        {item.summary}
      </h3>
      <p className="approval-source" data-testid="approval-source">
        {describeAsker(item, titles)}
      </p>
      {item.delegated !== undefined && (
        <p className="approval-source" data-testid="approval-goal">
          {goalLabelLine(item.delegated)}
          {heldTo !== null ? ` ${heldTo}` : ''}
        </p>
      )}
      {background && (
        <p className="approval-queued-note" data-testid="approval-queued-note">
          The bot asked for this while working on a background task, with nobody there. Nothing was done, and the task stopped. If you allow it, the task is started again and the bot may do exactly what is shown here, once.
          {always ? ' If the bot might word it differently when it tries again, choose “Always allow” instead: a yes for exactly this would not cover a different version, and the bot would have to ask again.' : ''}
        </p>
      )}
      {queued && !background && (
        <p className="approval-queued-note" data-testid="approval-queued-note">
          The bot asked for this while nobody was there. Nothing was done, and nothing is done now whichever you choose. “Allow next time” lets it do exactly what is shown here, once, the next time it runs.
          {always ? ' If it will be different each time, such as a new summary every day, choose “Always allow” instead: “Allow next time” would not cover it and the bot would have to ask again.' : ''}
        </p>
      )}
      {(item.reason !== '' || warnings.length > 0) && (
        <div className="approval-why" data-testid="approval-why">
          <div className="approval-label">Why it is asking</div>
          {item.reason !== '' && <p className="approval-reason">{item.reason}</p>}
          {warnings.length > 0 && (
            <ul className="approval-findings">
              {warnings.map((label) => (
                <li key={label} data-testid="approval-finding">
                  {label}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {kindTitle !== null && kindTitle.trim() !== item.summary.trim() && (
        <p className="approval-kind" data-testid="approval-kind">
          {kindTitle}
        </p>
      )}
      <div className="approval-label">Exactly what will be done</div>
      {/* The whole action. It scrolls; it is never shortened. Plain words first, every field as stored below. */}
      <div className="approval-payload" data-testid="approval-payload" tabIndex={0}>
        {plain !== null &&
          plain.map((field, index) => (
            <div key={`${index}-${field.label}`} className="approval-field" data-testid="approval-field">
              <div className="approval-field-name">{field.label}</div>
              {field.exact ? <pre className="approval-field-text">{field.text}</pre> : <div className="approval-field-plain">{field.text}</div>}
            </div>
          ))}
        {plain === null ? (
          raw.map((field) => (
            <div key={field.name} className="approval-field">
              {field.name !== '' && <div className="approval-field-name">{field.name}</div>}
              <pre className="approval-field-text">{field.text}</pre>
            </div>
          ))
        ) : (
          <details className="approval-technical" data-testid="approval-technical">
            <summary>Technical details</summary>
            <p className="muted">Everything the app stored for this request, exactly as it will be used.</p>
            {raw.map((field) => (
              <div key={field.name} className="approval-field">
                {field.name !== '' && <div className="approval-field-name">{field.name}</div>}
                <pre className="approval-field-text">{field.text}</pre>
              </div>
            ))}
          </details>
        )}
      </div>
      <p className="muted approval-expiry" data-testid="approval-expiry">
        {describeExpiry(item)}
      </p>
      <div className="approval-actions">
        {queued ? (
          <>
            <button type="button" className="primary" data-testid="approval-allow-once" disabled={busy} onClick={() => onDecide({ decision: 'allow', scope: 'allow-once' })}>
              {background ? 'Allow, and run the task again' : 'Allow next time'}
            </button>
            {always && (
              <button type="button" data-testid="approval-allow-always" disabled={busy} onClick={() => onDecide({ decision: 'allow', scope: 'always-allow' })}>
                {background ? `Always allow this for ${item.botName}, and run the task again` : `Always allow this for ${item.botName}`}
              </button>
            )}
            <button type="button" data-testid="approval-deny" disabled={busy} onClick={() => onDecide({ decision: 'deny' })}>
              Dismiss
            </button>
          </>
        ) : (
          <>
            <button type="button" className="primary" data-testid="approval-allow-once" disabled={busy} onClick={() => onDecide({ decision: 'allow', scope: 'allow-once' })}>
              Allow once
            </button>
            {/* Starting a coding program, a step in another app and a command that runs outside the container are
                asked about every single time (the main process honours no standing answer for them), so no
                button promises otherwise. */}
            {!askedEveryTime(item) && (
              <button type="button" data-testid="approval-allow-task" disabled={busy} onClick={() => onDecide({ decision: 'allow', scope: 'allow-for-task' })}>
                Allow for this task
              </button>
            )}
            {always && (
              <button type="button" data-testid="approval-allow-always" disabled={busy} onClick={() => onDecide({ decision: 'allow', scope: 'always-allow' })}>
                Always allow this
              </button>
            )}
            <button type="button" className="danger" data-testid="approval-deny" disabled={busy} onClick={() => onDecide({ decision: 'deny' })}>
              Don’t allow
            </button>
          </>
        )}
      </div>
    </li>
  );
}
