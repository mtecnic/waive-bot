import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { ApprovalChoice, ApprovalItem } from '../../../../shared/approvals';
import type { RunnerCapabilities } from '../../../../shared/sandbox';
import { useAppStore } from '../../state/appStore';
import { watchRunnerStatus } from '../../state/runnerStatus';
import { goalChainLine, goalLabelLine } from '../goals/goalsModel';
import { actionFields, askedEveryTime, describeApproval, describeAsker, describeContainment, describeExpiry, doneAtOnce, fromBackgroundTask, fromCarryingOn, learnWords, levelNote, offersAlways, payloadFields, warningLabels } from './describe';
import type { DescribeContext } from './describers';
import { KindIcon } from './KindIcon';
import './approvals.css';

/**
 * One request, as the owner reads it before answering. The same parts are
 * used wherever a request is shown (the Approvals page, beside a call in a
 * conversation, the bar at the bottom of the window), so a request reads the
 * same and offers the same answers everywhere.
 *
 * Everything here is shown as plain text: the action, the bot's name and the
 * reason are data, never markup. A click names a choice and nothing else;
 * what is approved is the action the main process stored when the bot asked.
 */

const NO_TITLES: ReadonlyMap<string, string> = new Map();

interface DetailsProps {
  item: ApprovalItem;
  /** Conversation titles by id, for "asked in the chat …". Absent where the place itself says where the request came from. */
  titles?: ReadonlyMap<string, string> | undefined;
  /** Whether to say who asked and from where. A conversation does not need telling that the request is its own. */
  showSource: boolean;
  /** Shown right after the warnings and the reason, before the action itself: a note that matters less than a warning. */
  afterWhy?: ReactNode;
}

/** Rows that will be written, as a table. Each cell is set apart, so that a text written from right to left stays in its own. */
function PayloadTable({ columns, rows }: { columns: string[]; rows: string[][] }) {
  return (
    <div className="approval-table" tabIndex={0} role="region" aria-label="The rows, as a table">
      <table data-testid="approval-table">
        <thead>
          <tr>
            {columns.map((column, index) => (
              <th key={index} scope="col">
                <bdi>{column}</bdi>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              {row.map((cell, at) => (
                <td key={at}>
                  <bdi>{cell}</bdi>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Who asked and why, the warnings, and the complete action. Everything between the summary line and the buttons. */
export function ApprovalDetails({ item, titles, showSource, afterWhy }: DetailsProps) {
  const queued = item.state === 'queued';
  const background = queued && fromBackgroundTask(item);
  const carryingOn = fromCarryingOn(item);
  const warnings = warningLabels(item);
  const aboutLevels = levelNote(item);
  const mailboxes = useAppStore((state) => state.settings?.mail.mailboxes);
  const context = useMemo<DescribeContext>(() => ({ mailboxAddress: (id) => mailboxes?.find((mailbox) => mailbox.id === id)?.address }), [mailboxes]);
  const plain = actionFields(item, context);
  const raw = payloadFields(item);
  const always = offersAlways(item);
  const kindTitle = describeApproval(item, context)?.title ?? null;
  const allBots = useAppStore((state) => state.settings?.bots);
  const heldTo = useMemo(() => (item.delegated === undefined ? null : goalChainLine(item.delegated, new Map((allBots ?? []).map((bot) => [bot.id, bot.name])))), [item.delegated, allBots]);
  return (
    <>
      {showSource && (
        <p className="approval-source" data-testid="approval-source">
          {describeAsker(item, titles ?? NO_TITLES)}
        </p>
      )}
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
      {carryingOn && (
        <p className="approval-queued-note" data-testid="approval-queued-note">
          The bot asked for this while it carried on by itself in a conversation, with nobody there. Nothing was done.{' '}
          {doneAtOnce(item)
            ? 'If you allow it, it is done now, exactly as shown here.'
            : 'Nothing is done now either, whichever you choose. “Allow next time” lets it do exactly what is shown here, once, the next time it tries: when you write to it in that conversation, or when it carries on by itself again.'}
        </p>
      )}
      {queued && !background && !carryingOn && (
        <p className="approval-queued-note" data-testid="approval-queued-note">
          The bot asked for this while nobody was there. Nothing was done, and nothing is done now whichever you choose. “Allow next time” lets it do exactly what is shown here, once, the next time it runs.
          {always ? ' If it will be different each time, such as a new summary every day, choose “Always allow” instead: “Allow next time” would not cover it and the bot would have to ask again.' : ''}
        </p>
      )}
      {(item.reason !== '' || warnings.length > 0) && (
        <div className="approval-why" data-testid="approval-why">
          <div className="approval-label">Why it is asking</div>
          {/* The warnings come before the bot's own words: in a short window they are what must not be scrolled away. */}
          {warnings.length > 0 && (
            <ul className="approval-findings">
              {warnings.map((label) => (
                <li key={label} data-testid="approval-finding">
                  {label}
                </li>
              ))}
            </ul>
          )}
          {item.reason !== '' && <p className="approval-reason">{item.reason}</p>}
          {aboutLevels !== null && (
            <p className="muted approval-every-level" data-testid="approval-every-level">
              {aboutLevels}
            </p>
          )}
        </div>
      )}
      {afterWhy}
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
              {field.table !== undefined ? <PayloadTable {...field.table} /> : field.exact ? <pre className="approval-field-text">{field.text}</pre> : <div className="approval-field-plain">{field.text}</div>}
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
    </>
  );
}

interface ButtonsProps {
  item: ApprovalItem;
  busy: boolean;
  onDecide(choice: ApprovalChoice): void;
}

/**
 * The answers a request offers. The same buttons wherever the request is
 * shown: which of them exist is decided by the request, not by the place.
 */
export function ApprovalButtons({ item, busy, onDecide }: ButtonsProps) {
  const queued = item.state === 'queued';
  const background = queued && fromBackgroundTask(item);
  const always = offersAlways(item);
  return (
    <div className="approval-actions" role="group" aria-label={`Your answer to: ${item.summary}`}>
      {queued ? (
        <>
          <button type="button" className="primary" data-testid="approval-allow-once" disabled={busy} onClick={() => onDecide({ decision: 'allow', scope: 'allow-once' })}>
            {background ? 'Allow, and run the task again' : fromCarryingOn(item) && doneAtOnce(item) ? 'Allow this now' : 'Allow next time'}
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
  );
}

/**
 * Learned trust on a request: how often in a row the owner has allowed exactly this, and, once that is often
 * enough, the one more answer the app offers: "Allow and stop asking for this", with the sentence that says
 * what would stop asking right beside it.
 *
 * It is a part of the card of its own, between the complete action and the usual answers, and not one more
 * button in their row. The usual answers stay in view while a long request scrolls (in a conversation the room
 * for them is small, and what must never be pushed out of it is a warning); this answer is read before it is
 * pressed, is never given by a key, and is found by reading the card to its end. Nothing is shown before the
 * first allow, and nothing for a request the app does not count.
 */
export function ApprovalLearn({ item, busy, onDecide }: ButtonsProps) {
  const mailboxes = useAppStore((state) => state.settings?.mail.mailboxes);
  const learn = useMemo(() => learnWords(item, { mailboxAddress: (id) => mailboxes?.find((mailbox) => mailbox.id === id)?.address }), [item, mailboxes]);
  if (learn === null) return null;
  if (learn.offer === null) {
    return (
      <p className="approval-learn" data-testid="approval-learn" data-learn-offered="no">
        {learn.progress}
      </p>
    );
  }
  const whatId = `approval-learn-what-${item.id}`;
  return (
    <div className="approval-learn approval-learn-offer" data-testid="approval-learn" data-learn-offered="yes" role="group" aria-label="Stop being asked for this">
      <p id={whatId}>
        {learn.progress} If you choose “Allow and stop asking for this”, this one is allowed and the app stops asking for exactly this:{' '}
        <span className="approval-learn-what" data-testid="approval-learn-what">
          {learn.offer}
        </span>
        . One “Don’t allow” for it, or “Take back” on the Approvals page, makes the bot ask again.
      </p>
      {learn.warning !== undefined && (
        <p className="approval-learn-warning" data-testid="approval-learn-warning">
          <strong>Before you choose that:</strong> {learn.warning}
        </p>
      )}
      <div className="approval-learn-answers">
        <button type="button" data-testid="approval-allow-learn" aria-describedby={whatId} disabled={busy} onClick={() => onDecide({ decision: 'allow', scope: 'allow-once', learn: 'exact' })}>
          Allow and stop asking for this
        </button>
        {learn.domains !== null && (
          <button type="button" data-testid="approval-allow-learn-domain" aria-describedby={whatId} disabled={busy} onClick={() => onDecide({ decision: 'allow', scope: 'allow-once', learn: 'domain' })}>
            …or for anyone at {learn.domains}
          </button>
        )}
      </div>
    </div>
  );
}

interface CardProps extends ButtonsProps {
  titles: ReadonlyMap<string, string>;
}

/** A request as a row of the Approvals page. */
export function ApprovalCard({ item, titles, busy, onDecide }: CardProps) {
  return (
    <li className="approval-item" data-testid="approval-item" data-approval-state={item.state} data-approval-id={item.id}>
      <h3 className="approval-summary" data-testid="approval-summary">
        <KindIcon kind={item.kind} />
        {item.summary}
      </h3>
      <ApprovalDetails item={item} titles={titles} showSource />
      <ApprovalLearn item={item} busy={busy} onDecide={onDecide} />
      <ApprovalButtons item={item} busy={busy} onDecide={onDecide} />
    </li>
  );
}

/**
 * How commands are kept contained on this PC, in one sentence. The Approvals
 * page says it once above its list; a request for a command that is shown
 * somewhere else carries it along, because it is part of what the owner is
 * saying yes to.
 */
export function ContainmentNote() {
  const [capabilities, setCapabilities] = useState<RunnerCapabilities | null>(null);
  useEffect(() => watchRunnerStatus((status) => setCapabilities(status)), []);
  return (
    <p className="approvals-containment" data-testid="approval-containment">
      {describeContainment(capabilities)}
    </p>
  );
}
