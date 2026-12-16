import { useId, useState } from 'react';
import type { ApprovalChoice, ApprovalItem } from '../../../../shared/approvals';
import { answerRequest } from './answer';
import { ApprovalButtons, ApprovalDetails, ApprovalLearn, ContainmentNote } from './ApprovalCard';
import { KindIcon } from './KindIcon';
import { useCardKeys } from './useCardKeys';

/** Said on a focused card, and read out with it. */
export const KEYS_HINT = 'Press Enter to allow this once, or Esc to not allow it.';

interface InlineApprovalProps {
  item: ApprovalItem;
  /**
   * This is the newest request the conversation is asking about. Only that one
   * asks for the keyboard when it appears, and it gets it only where nobody is
   * typing (cardKeys.ts).
   */
  newest: boolean;
}

/**
 * Brings the offer to stop being asked, and with it the offer's own answer, into view. The answers that stay
 * in place lie over the lower end of what scrolls, so the offer is given their height as room below it:
 * without that it would come to rest underneath them.
 */
function showOffer(link: HTMLElement): void {
  const card = link.closest('.inline-approval');
  const offer = card?.querySelector<HTMLElement>('[data-testid="approval-learn"]');
  if (offer === null || offer === undefined) return;
  const foot = card?.querySelector<HTMLElement>('.inline-approval-foot');
  offer.style.scrollMarginBottom = `${String(foot?.offsetHeight ?? 0)}px`;
  offer.scrollIntoView({ block: 'end' });
}

/**
 * A request shown where it belongs in a conversation: inside the card of the
 * call that waits on it, or with the plan. It is the same request the
 * Approvals page lists, with the same content and the same answers, and the
 * answer is handed to the main process the same way (answer.ts). Answering
 * here saves the owner the trip to another page; it adds no other way to
 * approve anything.
 */
export function InlineApproval({ item, newest }: InlineApprovalProps) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const summaryId = useId();
  const hintId = useId();
  const asking = item.state === 'pending';

  const decide = (choice: ApprovalChoice): void => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    void answerRequest(item, choice).then((answered) => {
      setBusy(false);
      // An answer that was taken makes the request leave the list, and this card with it.
      if (!answered.accepted) setNotice(answered.notice);
    });
  };

  const keys = useCardKeys(item, busy, decide, newest);

  return (
    <div
      ref={keys.ref}
      className="inline-approval"
      data-testid="inline-approval"
      data-approval-id={item.id}
      data-approval-state={item.state}
      data-keys={keys.armed ? 'ready' : 'off'}
      role="group"
      aria-labelledby={summaryId}
      {...(asking ? { 'aria-describedby': hintId, 'aria-keyshortcuts': 'Enter Escape' } : {})}
      tabIndex={0}
      {...keys.handlers}
    >
      <div className="approval-summary" id={summaryId} data-testid="approval-summary">
        <KindIcon kind={item.kind} />
        {item.summary}
      </div>
      {/* The note about where commands run comes after the warnings: in a short window a warning must not be pushed out of view by it. */}
      <ApprovalDetails item={item} showSource={false} afterWhy={item.kind === 'command' ? <ContainmentNote /> : undefined} />
      {/* What the app says about no longer being asked, with its own answer: part of what scrolls, so that it
          never takes room from a warning in a short window. */}
      <ApprovalLearn item={item} busy={busy} onDecide={decide} />
      {/* Kept in view while a long request scrolls above it: the conversation shows a request from its start. */}
      <div className="inline-approval-foot">
        <ApprovalButtons item={item} busy={busy} onDecide={decide} />
        {notice !== null && (
          <p className="approvals-notice" role="status" data-testid="inline-approval-notice">
            {notice}
          </p>
        )}
        <div className="inline-approval-hints">
          {asking && (
            // Always there for a screen reader, and always taking its room: a line that came and went with the focus
            // would move the buttons under the pointer between press and release. Seen only while the keys would answer.
            <p className={keys.armed ? 'approval-keys-hint muted' : 'approval-keys-hint approval-keys-hint-off muted'} id={hintId} data-testid="approval-keys-hint">
              {KEYS_HINT}
            </p>
          )}
          {item.learn?.offered === true && (
            // The offer to stop being asked lies further down the card, in the part that scrolls. This only shows
            // the way there: it answers nothing, and it does not move the keyboard onto that answer.
            <button
              type="button"
              className="ob-link"
              data-testid="approval-learn-jump"
              aria-label="Go to the offer to stop being asked for this"
              onClick={(event) => showOffer(event.currentTarget)}
            >
              Stop asking…
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
