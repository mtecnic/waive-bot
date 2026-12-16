import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ApprovalChoice, ApprovalItem } from '../../../../shared/approvals';
import { Icon } from '../../shell/icons';
import { useAppStore } from '../../state/appStore';
import type { ChatItem } from '../chat/model';
import { useChatStore } from '../chat/store';
import { answerRequest } from './answer';
import { ApprovalButtons, ApprovalDetails, ApprovalLearn, ContainmentNote } from './ApprovalCard';
import { warningLabels } from './describe';
import { KEYS_HINT } from './InlineApproval';
import { outcomeWords } from './outcomes';
import { barRequests, placeInChat } from './placement';
import { useCardKeys } from './useCardKeys';

const NO_MESSAGES: readonly ChatItem[] = [];
const NOTHING_PLACED: ReadonlySet<string> = new Set();
/** How long the bar goes on saying how the last request ended, once nothing else is waiting. */
const SAID_FOR_MS = 6000;

/**
 * Tells the rest of the window how much room the bar takes, as the CSS variable --approval-bar-height. The file
 * pane beside a chat is fixed to the window's edge and ends above the bar instead of underneath it (canvas.css).
 */
function useBarRoom(): (slot: HTMLDivElement | null) => void {
  const observer = useRef<ResizeObserver | null>(null);
  return useCallback((slot: HTMLDivElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    const root = document.documentElement;
    if (slot === null) {
      root.style.removeProperty('--approval-bar-height');
      return;
    }
    const report = (): void => root.style.setProperty('--approval-bar-height', `${String(slot.offsetHeight)}px`);
    report();
    observer.current = new ResizeObserver(report);
    observer.current.observe(slot);
  }, []);
}

export const BAR_COPY = {
  label: 'Waiting for your OK',
  showDetails: 'Show exactly what will be done',
  hideDetails: 'Hide the details',
  openApprovals: 'Open Approvals',
  showInChat: 'Show in the chat',
  more: (n: number): string => `${String(n)} more waiting`,
};

/**
 * The bar at the bottom of the window. While a bot is waiting for the owner's
 * answer and the page in front does not show the request itself, the oldest
 * such request is offered here with the same answers as everywhere else, so
 * the owner never has to leave what they are doing to say yes or no.
 *
 * Which requests those are is worked out in placement.ts. Requests left by a
 * run with nobody there are not offered here: they are on the Approvals page.
 * The bar never takes the keyboard by itself.
 */
export function ApprovalBar() {
  const items = useAppStore((s) => s.approvals);
  const view = useAppStore((s) => s.view);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const chatShows = view === 'chat' && !settingsOpen;
  const sessionId = useChatStore((s) => s.sessionId);
  // The conversation is only looked at while it is the page in front: elsewhere the bar offers everything.
  const messages = useChatStore((s) => (chatShows ? s.messages : NO_MESSAGES));
  const plan = useChatStore((s) => (chatShows ? s.plan : undefined));
  const placed = useMemo(() => (chatShows ? placeInChat(items, { sessionId, messages, plan }).placed : NOTHING_PLACED), [chatShows, items, sessionId, messages, plan]);
  const waiting = barRequests(items, { view, settingsOpen }, placed);
  const item = waiting[0];

  const room = useBarRoom();
  const [said, setSaid] = useState<string | null>(null);
  const saidTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(saidTimer.current), []);
  const say = (words: string | null): void => {
    clearTimeout(saidTimer.current);
    setSaid(words);
    if (words !== null) saidTimer.current = setTimeout(() => setSaid(null), SAID_FOR_MS);
  };

  // The Approvals page lists every request and says itself how an answer went: the bar has nothing to add there.
  if (view === 'approvals' || (item === undefined && said === null)) return null;
  return (
    <div className="approval-bar-slot" ref={room}>
      {item === undefined ? (
        // Nothing else is waiting: the bar says how the last request ended, then goes.
        <aside className="approval-bar" data-testid="approval-bar" aria-label={BAR_COPY.label}>
          <p className="approval-bar-said" role="status" data-testid="approval-bar-said">
            {said}
          </p>
        </aside>
      ) : (
        <BarRequest key={item.id} item={item} more={waiting.length - 1} offerChat={item.sessionId === sessionId && !chatShows} said={said} onSaid={say} />
      )}
    </div>
  );
}

interface BarRequestProps {
  item: ApprovalItem;
  /** How many more requests wait behind this one. */
  more: number;
  /** The request belongs to the conversation that is open in the chat, and the chat is not the page in front. */
  offerChat: boolean;
  said: string | null;
  onSaid(words: string | null): void;
}

function BarRequest({ item, more, offerChat, said, onSaid }: BarRequestProps) {
  const setView = useAppStore((s) => s.setView);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const summaryId = useId();
  const hintId = useId();
  const detailsId = useId();
  const warnings = warningLabels(item);

  const decide = (choice: ApprovalChoice): void => {
    if (busy) return;
    setBusy(true);
    onSaid(null);
    void answerRequest(item, choice).then((answered) => {
      setBusy(false);
      onSaid(answered.notice ?? (answered.accepted ? outcomeWords(item, choice) : null));
    });
  };

  // The bar never asks for the keyboard: the owner is in the middle of something else on this page.
  const keys = useCardKeys(item, busy, decide, false);

  const go = (place: 'chat' | 'approvals'): void => {
    setSettingsOpen(false);
    setView(place);
  };

  return (
    <aside
      ref={keys.ref}
      className="approval-bar"
      data-testid="approval-bar"
      data-approval-id={item.id}
      data-keys={keys.armed ? 'ready' : 'off'}
      role="group"
      aria-labelledby={summaryId}
      aria-describedby={hintId}
      aria-keyshortcuts="Enter Escape"
      tabIndex={0}
      {...keys.handlers}
    >
      {open && (
        <div className="approval-bar-details" id={detailsId} data-testid="approval-bar-details">
          {item.kind === 'command' && <ContainmentNote />}
          <ApprovalDetails item={item} showSource />
        </div>
      )}
      {said !== null && (
        <p className="approval-bar-said" role="status" data-testid="approval-bar-said">
          {said}
        </p>
      )}
      <div className="approval-bar-row">
        <div className="approval-bar-what">
          <span className="approval-label">
            <Icon name="approvals" size={14} />
            {BAR_COPY.label}
          </span>
          <span className="approval-bar-summary" id={summaryId} data-testid="approval-bar-summary">
            {item.botName}: {item.summary}
          </span>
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
        <ApprovalButtons item={item} busy={busy} onDecide={decide} />
      </div>
      {/* Shown with the bar as it is, not only with the details open: the owner who is somewhere else gets the same offer. */}
      <ApprovalLearn item={item} busy={busy} onDecide={decide} />
      <div className="approval-bar-links">
        <button type="button" className="ob-link" data-testid="approval-bar-toggle" aria-expanded={open} aria-controls={detailsId} onClick={() => setOpen(!open)}>
          {open ? BAR_COPY.hideDetails : BAR_COPY.showDetails}
        </button>
        {offerChat && (
          <button type="button" className="ob-link" data-testid="approval-bar-chat" onClick={() => go('chat')}>
            {BAR_COPY.showInChat}
          </button>
        )}
        <button type="button" className="ob-link" data-testid="approval-bar-open" onClick={() => go('approvals')}>
          {BAR_COPY.openApprovals}
        </button>
        {more > 0 && (
          <span className="muted" data-testid="approval-bar-more">
            {BAR_COPY.more(more)}
          </span>
        )}
        {/* Keeps its room when it is not shown, so the bar never changes height under the pointer. */}
        <span className={keys.armed ? 'approval-keys-hint muted' : 'approval-keys-hint approval-keys-hint-off muted'} id={hintId} data-testid="approval-keys-hint">
          {KEYS_HINT}
        </span>
      </div>
    </aside>
  );
}
