import { useEffect, useState } from 'react';
import { FRICTION_MAX_DAYS } from '../../../../shared/friction';
import type { FrictionReport, FrictionRow } from '../../../../shared/friction';

/**
 * Where bots get stuck: failed tool calls over the last weeks by how they
 * failed and by tool, the longest run of failures, tasks that ended on one.
 * Counts and names only, from files on this computer. Shown outside simple
 * mode.
 *
 * Every row says when it was last seen. A count without a date keeps a
 * problem that was solved weeks ago at the top of the table, and the earlier
 * project's first reading of such a table sent its author after a failure
 * that had already been fixed.
 */
export const FRICTION_PERIODS: readonly { days: number; label: string }[] = [
  { days: 7, label: 'Last 7 days' },
  { days: 30, label: 'Last 30 days' },
  { days: FRICTION_MAX_DAYS, label: `Last ${String(FRICTION_MAX_DAYS)} days` },
];

/** How a call ended, in plain words. The records hold these outcomes, never the error's text. */
export const FRICTION_KIND_LABELS: Readonly<Record<string, string>> = {
  error: 'The tool failed',
  invalid_args: 'The bot filled in a tool wrongly',
  unknown_tool: 'The bot asked for a tool that does not exist',
  timeout: 'The tool took too long',
  policy_refused: 'The app refused (not allowed for this bot)',
  blocked: 'The app stopped a repeated call',
  rate_limited: 'Too many calls in a short time',
};

export function frictionKindLabel(key: string): string {
  return FRICTION_KIND_LABELS[key] ?? key;
}

const MS_IN_A_DAY = 24 * 60 * 60 * 1000;

/** "today", "yesterday", "12 days ago": how long since a row was last seen, counted in whole calendar days. */
export function lastSeenText(iso: string, now: Date): string {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return 'unknown';
  const dayOf = (date: Date): number => Math.floor(new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() / MS_IN_A_DAY + 0.5);
  const days = dayOf(now) - dayOf(then);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  return `${String(days)} days ago`;
}

/** Not seen for a week: most likely solved, or no longer tried. Shown so, not hidden. */
export function isOldRow(iso: string, now: Date): boolean {
  const then = new Date(iso).getTime();
  return Number.isFinite(then) && now.getTime() - then >= 7 * MS_IN_A_DAY;
}

export function shortDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

/** One line above the tables: how much went wrong, in whole numbers a person can check against the rows. */
export function frictionSummary(report: FrictionReport): string {
  if (report.toolCalls === 0) return 'No tool was used in this period, so there is nothing to count yet.';
  const calls = report.toolCalls.toLocaleString('en-US');
  if (report.harnessErrors === 0) return `Your bots used a tool ${calls} time${report.toolCalls === 1 ? '' : 's'} and none of those failed because of the app.`;
  const share = report.errorRate * 100;
  const percent = share < 1 ? 'less than 1' : String(Math.round(share));
  return `Your bots used a tool ${calls} time${report.toolCalls === 1 ? '' : 's'}; ${report.harnessErrors.toLocaleString('en-US')} of those (${percent} in 100) failed or were refused.`;
}

function Rows({ title, first, rows, label, now }: { title: string; first: string; rows: FrictionRow[]; label(key: string): string; now: Date }) {
  if (rows.length === 0) return null;
  return (
    <table className="settings-check-table" data-testid={`friction-table-${first}`}>
      <caption>{title}</caption>
      <thead>
        <tr>
          <th scope="col">{first === 'kind' ? 'What went wrong' : 'Tool'}</th>
          <th scope="col">Times</th>
          <th scope="col">First seen</th>
          <th scope="col">Last seen</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const old = isOldRow(row.last, now);
          return (
            <tr key={row.key} data-testid="friction-row" data-key={row.key} data-old={old ? 'yes' : 'no'} className={old ? 'muted' : undefined}>
              <th scope="row">{label(row.key)}</th>
              <td>{row.count.toLocaleString('en-US')}</td>
              <td>{shortDate(row.first)}</td>
              <td>
                {lastSeenText(row.last, now)}
                {old && ' (not seen lately: probably solved)'}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** The panel's content for one report, without the loading. Separate so it can be rendered in a test. */
export function FrictionReportView({ report, now }: { report: FrictionReport; now: Date }) {
  return (
    <>
      <p data-testid="friction-summary">{frictionSummary(report)}</p>
      {report.toolCalls > 0 && (
        <ul data-testid="friction-figures">
          <li>
            Commands that ran and failed or ran out of time: {report.commandFailures.toLocaleString('en-US')}. These are counted apart: a failing test is part of the work, not the app getting in the
            way.
          </li>
          <li>
            Longest run of failures in a row within one task: {report.longestErrorRun.count.toLocaleString('en-US')}
            {report.longestErrorRun.count >= 3 && '. A long run usually means the bot kept trying something that could not work'}.
          </li>
          <li>Tasks that ended right after a failed step, before the bot could answer: {report.deadEndTasks.toLocaleString('en-US')}.</li>
        </ul>
      )}
      <Rows title="By what went wrong" first="kind" rows={report.byKind} label={frictionKindLabel} now={now} />
      <Rows title="By tool" first="tool" rows={report.byTool} label={(key) => key} now={now} />
    </>
  );
}

export function FrictionPanel() {
  const [days, setDays] = useState(30);
  const [report, setReport] = useState<FrictionReport | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    setFailed(false);
    window.waivebot.insights.friction(days).then(
      (next) => {
        if (live) setReport(next);
      },
      () => {
        if (live) {
          setReport(null);
          setFailed(true);
        }
      },
    );
    return () => {
      live = false;
    };
  }, [days]);

  return (
    <div data-testid="friction-panel">
      <h4>Where your bots get stuck</h4>
      <p className="muted">
        Counted from the task records kept on this computer. Those records hold no messages, files or error texts, only which tool was used and how the call ended, so the tables below are by tool and
        by outcome. Look at &quot;Last seen&quot; before acting on a row: a large number that was last seen weeks ago is a problem that has gone away.
      </p>
      <label className="settings-line">
        Period{' '}
        <select data-testid="friction-period" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {FRICTION_PERIODS.map((period) => (
            <option key={period.days} value={period.days}>
              {period.label}
            </option>
          ))}
        </select>
      </label>
      {failed && (
        <p className="inline-error" role="alert" data-testid="friction-error">
          The records could not be read just now. Nothing is wrong with your bots; try again in a moment.
        </p>
      )}
      {report !== null && <FrictionReportView report={report} now={new Date()} />}
    </div>
  );
}
