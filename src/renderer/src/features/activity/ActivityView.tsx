import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AuditEntry, AuditVerifyResult } from '../../../../shared/audit';
import { EmptyHint } from '../../shell/EmptyHint';
import { useAppStore } from '../../state/appStore';
import { describeEntry, describeVerify, formatWhen, isRoutineNoise, kindLabel, technicalLines } from './describe';
import type { EntryNames } from './describe';
import './activity.css';

const PAGE = 50;

/**
 * The record of what bots did and what was allowed, newest first. Entries
 * name things (a tool, a file, a host) and carry no content; everything is
 * shown as plain text.
 */
export function ActivityView() {
  const bots = useAppStore((s) => s.settings?.bots);
  const simple = useAppStore((s) => s.settings?.ui.simpleMode ?? true);
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [botFilter, setBotFilter] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [verified, setVerified] = useState<AuditVerifyResult | 'failed' | null>(null);
  const mailboxes = useAppStore((s) => s.settings?.mail.mailboxes);
  // Task names, so a row about mail that did or did not start a task can say which task. The record holds ids only.
  const [routineNames, setRoutineNames] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    let alive = true;
    void window.waivebot.routines
      .list()
      .then((list) => {
        if (alive) setRoutineNames(new Map(list.map((routine) => [routine.id, routine.name])));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const load = useCallback(async (beforeSeq?: number) => {
    setBusy(true);
    setFailed(false);
    try {
      const page = await window.waivebot.audit.list(beforeSeq === undefined ? { limit: PAGE } : { limit: PAGE, beforeSeq });
      setEntries((current) => (beforeSeq === undefined ? page : [...current, ...page.filter((entry) => !current.some((have) => have.seq === entry.seq))]));
      setMore(page.length === PAGE);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const botNames = useMemo(() => new Map((bots ?? []).map((bot) => [bot.id, bot.name])), [bots]);
  // Bots in settings, plus any that appear in the record but have since been removed.
  const botChoices = useMemo(() => {
    const ids = new Set<string>((bots ?? []).map((bot) => bot.id));
    for (const entry of entries) if (entry.botId !== undefined && entry.botId !== '') ids.add(entry.botId);
    return [...ids];
  }, [bots, entries]);
  const forBot = botFilter === '' ? entries : entries.filter((entry) => entry.botId === botFilter);
  // The plain view leaves out the rows that only repeat another row (each use of a saved sign-in).
  const shown = simple ? forBot.filter((entry) => !isRoutineNoise(entry)) : forBot;
  const leftOut = forBot.length - shown.length;
  const names: EntryNames = useMemo(
    () => ({
      routine: (id) => routineNames.get(id),
      mailbox: (id) => mailboxes?.find((mailbox) => mailbox.id === id)?.address,
    }),
    [routineNames, mailboxes],
  );
  const oldest = entries[entries.length - 1];

  const verify = async (): Promise<void> => {
    setVerifying(true);
    setVerified(null);
    try {
      setVerified(await window.waivebot.audit.verify());
    } catch {
      setVerified('failed');
    } finally {
      setVerifying(false);
    }
  };

  return (
    <section className="feature-view activity" data-testid="activity-view">
      <h2>Activity</h2>
      <p className="muted">A record of what your bots did and what was allowed, newest first. It lists what was touched, not what was in it.</p>

      <div className="activity-tools">
        <label className="activity-filter">
          Show
          <select data-testid="activity-bot-filter" value={botFilter} onChange={(event) => setBotFilter(event.target.value)}>
            <option value="">All bots</option>
            {botChoices.map((id) => (
              <option key={id} value={id}>
                {botNames.get(id) ?? id}
              </option>
            ))}
          </select>
        </label>
        <button type="button" data-testid="activity-refresh" disabled={busy} onClick={() => void load()}>
          Refresh
        </button>
        <button type="button" data-testid="activity-verify" disabled={verifying} onClick={() => void verify()}>
          {verifying ? 'Checking…' : 'Check the record'}
        </button>
      </div>

      {verified !== null && (
        <p className={verified !== 'failed' && verified.ok ? 'activity-verify-ok' : 'activity-verify-bad'} role="status" data-testid="activity-verify-result" data-verify-ok={verified !== 'failed' && verified.ok ? 'true' : 'false'}>
          {verified === 'failed' ? 'The record could not be checked just now. Please try again.' : describeVerify(verified)}
        </p>
      )}
      {failed && (
        <p className="activity-verify-bad" role="status" data-testid="activity-error">
          The record could not be read just now. Please try again.
        </p>
      )}

      {loaded && shown.length === 0 && !failed ? (
        <EmptyHint icon="activity">
          <p className="muted" data-testid="activity-empty">
            {entries.length === 0 ? 'Nothing has been recorded yet.' : 'Nothing recorded for this bot in the entries shown so far.'}
          </p>
        </EmptyHint>
      ) : (
        <ol className="activity-list">
          {shown.map((entry) => {
            // A bot that has since been deleted is not named by its internal id.
            const botName = entry.botId !== undefined && entry.botId !== '' ? (botNames.get(entry.botId) ?? 'A bot that was deleted') : undefined;
            return (
              <li key={entry.seq} className="activity-row" data-testid="activity-row" data-seq={entry.seq} data-kind={entry.kind} data-status={entry.status}>
                <div className="activity-row-head">
                  <span className="activity-sentence" data-testid="activity-sentence">
                    {describeEntry(entry, botName, names)}
                  </span>
                  <span className="muted activity-when">{formatWhen(entry.at)}</span>
                </div>
                {!simple && (
                  <details className="activity-technical" data-testid="activity-technical">
                    <summary>
                      Technical details · {kindLabel(entry.kind)} · entry {entry.seq}
                    </summary>
                    <dl>
                      {technicalLines(entry).map((line) => (
                        <div key={line.name}>
                          <dt>{line.name}</dt>
                          <dd>{line.text}</dd>
                        </div>
                      ))}
                    </dl>
                  </details>
                )}
              </li>
            );
          })}
        </ol>
      )}

      {leftOut > 0 && (
        <p className="muted" data-testid="activity-left-out">
          {leftOut === 1 ? 'One entry is' : `${leftOut} entries are`} not shown here: each use of a saved mailbox sign-in is recorded too. Switch off “Simple mode” in Settings to see them.
        </p>
      )}

      {more && oldest !== undefined && (
        <button type="button" data-testid="activity-older" disabled={busy} onClick={() => void load(oldest.seq)}>
          Show older entries
        </button>
      )}
    </section>
  );
}
