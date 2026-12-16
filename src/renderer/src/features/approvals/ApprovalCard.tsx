import { useEffect, useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { ApprovalChoice, ApprovalItem } from '../../../../shared/approvals';
import type { RunnerCapabilities } from '../../../../shared/sandbox';
import { useAppStore } from '../../state/appStore';
import { watchRunnerStatus } from '../../state/runnerStatus';
import { goalChainLine, goalLabelLine } from '../goals/goalsModel';
import { actionFields, askedEveryTime, describeApproval, describeAsker, describeContainment, describeExpiry, fromBackgroundTask, learnWords, offersAlways, payloadFields, warningLabels } from './describe';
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

/** Who asked and why, the warnings, and the complete action. Everything between the summary line and the buttons. */
export function ApprovalDetails({ item, titles, showSource, afterWhy }: DetailsProps) {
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
      {queued && !background && (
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
  const mailboxes = useAppStore((state) => state.settings?.mail.mailboxes);
  const learn = useMemo(() => learnWords(item, { mailboxAddress: (id) => mailboxes?.find((mailbox) => mailbox.id === id)?.address }), [item, mailboxes]);
  const learnId = useId();
  // The one answer that is never given by a key: it is a button, with the sentence that says what it stops asking for beside it.
  const learnButtons = learn !== null && learn.offer !== null && (
    <>
      <button type="button" data-testid="approval-allow-learn" aria-describedby={learnId} disabled={busy} onClick={() => onDecide({ decision: 'allow', scope: 'allow-once', learn: 'exact' })}>
        Allow and stop asking for this
      </button>
      {learn.domains !== null && (
        <button type="button" data-testid="approval-allow-learn-domain" aria-describedby={learnId} disabled={busy} onClick={() => onDecide({ decision: 'allow', scope: 'allow-once', learn: 'domain' })}>
          …or for anyone at {learn.domains}
        </button>
      )}
    </>
  );
  return (
    <div className="approval-actions" role="group" aria-label={`Your answer to: ${item.summary}`}>
      {queued ? (
        <>
          <button type="button" className="primary" data-testid="approval-allow-once" disabled={busy} onClick={() => onDecide({ decision: 'allow', scope: 'allow-once' })}>
            {background ? 'Allow, and run the task again' : 'Allow next time'}
          </button>
          {learnButtons}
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
          {learnButtons}
          <button type="button" className="danger" data-testid="approval-deny" disabled={busy} onClick={() => onDecide({ decision: 'deny' })}>
            Don’t allow
          </button>
        </>
      )}
      {learn !== null && (
        <p className="approval-learn muted" id={learnId} data-testid="approval-learn" data-learn-offered={learn.offer !== null ? 'yes' : 'no'}>
          {learn.progress}
          {learn.offer !== null && (
            <>
              {' '}
              “Allow and stop asking for this” allows this one and stops the asking for exactly this: <span data-testid="approval-learn-what">{learn.offer}</span>. One “Don’t allow” for it, or “Take back” on the Approvals page, makes the bot ask again.
            </>
          )}
        </p>
      )}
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
