import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionSummary } from '../../../../shared/sessions';
import { useAppStore } from '../../state/appStore';
import { loadSession } from '../chat/sessionLoader';
import { chatStore, useChatStore } from '../chat/store';
import { createLatest, sessionRows } from './model';
import './sessions.css';

/**
 * Earlier conversations, newest first, so one can be opened again. The host
 * keeps them; this list only shows what it reports and asks again whenever
 * the host says something changed.
 */
export function SessionsList() {
  const bots = useAppStore((s) => s.settings?.bots);
  const groups = useAppStore((s) => s.settings?.groups);
  const currentId = useChatStore((s) => s.sessionId);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [failed, setFailed] = useState(false);
  /** The row whose delete button was pressed once and waits for the second, confirming press. */
  const [confirming, setConfirming] = useState<string | null>(null);
  const latest = useRef(createLatest());

  const refresh = useCallback(async () => {
    const seq = latest.current.next();
    try {
      const list = await window.waivebot.sessions.list();
      if (!latest.current.isLatest(seq)) return;
      setSessions(list);
      setFailed(false);
    } catch {
      if (latest.current.isLatest(seq)) setFailed(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    return window.waivebot.sessions.onChanged(() => void refresh());
  }, [refresh]);

  const remove = async (id: string): Promise<void> => {
    setConfirming(null);
    try {
      await window.waivebot.sessions.remove(id);
    } catch {
      setFailed(true);
      return;
    }
    // What is on screen no longer exists: leave it rather than show a ghost.
    if (chatStore.getState().sessionId === id) chatStore.getState().newChat();
    void refresh();
  };

  const rows = sessionRows(sessions, bots ?? [], currentId, new Date(), groups ?? []);
  return (
    <section className="sessions" aria-label="Conversations" data-testid="sessions-list">
      <h2 className="sessions-title">Conversations</h2>
      {failed && (
        <p className="muted" role="status">
          The list could not be loaded. It will try again by itself.
        </p>
      )}
      {rows.length === 0 && !failed && <p className="muted">Nothing here yet. Your conversations will be listed here.</p>}
      <ul className="sessions-rows">
        {rows.map((row) => (
          <li
            key={row.id}
            className={row.current ? 'session-row session-row-current' : 'session-row'}
            data-testid="session-row"
            data-session-id={row.id}
            data-read-only={row.readOnly}
          >
            <button
              type="button"
              className="session-open"
              data-testid="session-open"
              aria-current={row.current ? 'true' : undefined}
              onClick={() => {
                setConfirming(null);
                if (!row.current) void loadSession(row.id, row.readOnly, row.groupId);
              }}
            >
              <span className="session-title">{row.title}</span>
              <span className="session-meta">
                {row.mark !== null && (
                  <span className="session-mark" data-testid="session-mark">
                    {row.mark}
                  </span>
                )}
                {row.paused && <span className="session-mark session-mark-paused">Paused</span>}
                <span>{row.botName}</span>
                <span>{row.when}</span>
              </span>
            </button>
            {confirming === row.id ? (
              <span className="session-confirm" role="alertdialog" aria-label={`Delete “${row.title}”?`}>
                <span>Delete for good?</span>
                <button type="button" className="danger" data-testid="session-delete-confirm" onClick={() => void remove(row.id)}>
                  Delete
                </button>
                <button
                  type="button"
                  className="ghost"
                  data-testid="session-delete-cancel"
                  onClick={() => {
                    setConfirming(null);
                  }}
                >
                  Keep
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="ghost session-delete"
                data-testid="session-delete"
                aria-label={`Delete “${row.title}”`}
                title="Delete this conversation"
                onClick={() => {
                  setConfirming(row.id);
                }}
              >
                ×
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
