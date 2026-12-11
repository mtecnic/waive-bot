import { useAppStore } from '../../state/appStore';
import { badgeRun, badgeText } from './runBadgeText';
import { READ_ONLY_KINDS } from './sessionKinds';
import { loadSession } from './sessionLoader';
import { chatStore, useChatStore } from './store';
import './chat.css';

/**
 * Says from any place in the app that work is going on, where, and offers the
 * way there and the way to stop it. Takes no room while nothing runs.
 */
export function RunBadge() {
  const runs = useAppStore((s) => s.runs);
  const setView = useAppStore((s) => s.setView);
  const view = useAppStore((s) => s.view);
  const openSessionId = useChatStore((s) => s.sessionId);
  const run = badgeRun(runs);
  if (run === null) return null;
  const more = runs.filter((r) => r.parentId === undefined).length - 1;
  const onScreen = view === 'chat' && openSessionId === run.sessionId;

  const open = (): void => {
    setView('chat');
    if (chatStore.getState().sessionId !== run.sessionId) {
      void loadSession(run.sessionId, READ_ONLY_KINDS.has(run.kind));
    }
  };

  const stop = (): void => {
    // The conversation on screen is stopped the way its own Stop button does it, so both agree at once.
    if (chatStore.getState().sessionId === run.sessionId) {
      const turnId = chatStore.getState().abortTurn();
      if (turnId !== null) window.waivebot.chat.abort(turnId);
    }
    void window.waivebot.runs.stop(run.id).catch(() => undefined);
  };

  return (
    <div className="run-badge" role="status" data-testid="run-badge" data-run-state={run.state} data-run-kind={run.kind}>
      <span className="run-badge-dot" aria-hidden="true" />
      <span className="run-badge-text">{badgeText(run, more)}</span>
      <button type="button" className="ghost" data-testid="run-open" disabled={onScreen} title={onScreen ? 'This conversation is open' : undefined} onClick={open}>
        Open
      </button>
      <button type="button" className="ghost" data-testid="run-stop" disabled={run.state === 'stopping'} onClick={stop}>
        Stop
      </button>
    </div>
  );
}
