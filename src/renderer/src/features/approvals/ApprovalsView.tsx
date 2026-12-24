import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ApprovalChoice, ApprovalItem, Grant } from '../../../../shared/approvals';
import type { RunnerCapabilities } from '../../../../shared/sandbox';
import { EmptyHint } from '../../shell/EmptyHint';
import { useAppStore } from '../../state/appStore';
import { watchRunnerStatus } from '../../state/runnerStatus';
import { FailedSendNotices } from '../mail/FailedSends';
import { answerRequest } from './answer';
import { ApprovalCard } from './ApprovalCard';
import { describeContainment, describeGrant, formatWhen } from './describe';
import { LearnedRules } from './LearnedRules';
import './approvals.css';

/**
 * The approvals inbox. Everything here is shown as plain text: the action,
 * the bot's name and the reason are data, never markup. A click names a
 * request and a choice and nothing else; what is approved is the action the
 * main process stored when the bot asked.
 *
 * A request a person is being asked about right now can also be answered
 * where the owner is (beside the call in the conversation, or in the bar at
 * the bottom of the window); the card and the way the answer is handed over
 * are the same in all three places (ApprovalCard.tsx, answer.ts). This page
 * is where everything waiting is listed, including what a bot left while
 * nobody was there, and where standing permissions are taken back.
 */
export function ApprovalsView() {
  const items = useAppStore((s) => s.approvals);
  const acceptApprovals = useAppStore((s) => s.acceptApprovals);
  const bots = useAppStore((s) => s.settings?.bots);
  const connectors = useAppStore((s) => s.settings?.connectors);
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
      // Never throws: an answer that could not be handed over comes back as a sentence to show.
      setNotice((await answerRequest(item, choice)).notice);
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
        <EmptyHint icon="done">
          <p className="approvals-empty" data-testid="approvals-empty">
            Nothing is waiting for you.
          </p>
        </EmptyHint>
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
                const words = describeGrant(grant, connectors);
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

      <LearnedRules />
    </section>
  );
}
