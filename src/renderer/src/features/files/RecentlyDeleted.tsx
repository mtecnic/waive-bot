import { useCallback, useEffect, useState } from 'react';
import { DEFAULT_BOT_ID } from '../../../../shared/bots';
import type { DeletedFile } from '../../../../shared/files';
import { formatBytes, formatWhen } from './describe';
import './files.css';

export interface RecentlyDeletedProps {
  /** Whose workspace to show. Unset means the default bot. */
  botId?: string;
}

/**
 * Files a bot deleted. Nothing a bot deletes is destroyed: it is moved here,
 * and one click puts it back where it was. Paths come from the bot's work and
 * are shown as plain text.
 */
export function RecentlyDeleted({ botId = DEFAULT_BOT_ID }: RecentlyDeletedProps) {
  const [items, setItems] = useState<DeletedFile[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const refresh = useCallback(async () => {
    try {
      setItems(await window.waivebot.files.recentlyDeleted(botId));
    } catch {
      setItems([]);
    } finally {
      setLoaded(true);
    }
  }, [botId]);

  useEffect(() => {
    void refresh();
    return window.waivebot.files.onChanged((changed) => {
      if (changed === botId) void refresh();
    });
  }, [botId, refresh]);

  const restore = async (item: DeletedFile): Promise<void> => {
    setBusyId(item.id);
    setNotice(null);
    try {
      const result = await window.waivebot.files.restoreDeleted(botId, item.id);
      setNotice(result.ok ? { ok: true, text: `Put back ${result.path ?? item.path}.${result.note !== undefined ? ` ${result.note}` : ''}` } : { ok: false, text: result.error ?? 'It could not be put back.' });
    } catch {
      setNotice({ ok: false, text: 'It could not be put back. Please try again.' });
    } finally {
      setBusyId(null);
      void refresh();
    }
  };

  return (
    <section className="files-deleted" data-testid="recently-deleted" aria-label="Recently deleted">
      <h3>Recently deleted</h3>
      <p className="muted">When a bot deletes a file it is kept here for 30 days, so you can put it back.</p>
      {notice !== null && (
        <p className={notice.ok ? 'files-notice' : 'files-notice files-notice-bad'} role="status" data-testid="restore-result">
          {notice.text}
        </p>
      )}
      {loaded && items.length === 0 ? (
        <p className="muted" data-testid="recently-deleted-empty">
          Nothing has been deleted.
        </p>
      ) : (
        <ul className="files-list">
          {items.map((item) => (
            <li key={item.id} className="files-row" data-testid="deleted-item">
              <span className="files-path">{item.path}</span>
              <span className="muted files-meta">
                {formatBytes(item.bytes)}
                {formatWhen(item.deletedAt) !== '' ? `, deleted ${formatWhen(item.deletedAt)}` : ''}
              </span>
              <button type="button" className="ghost" data-testid="restore-deleted" disabled={busyId !== null} onClick={() => void restore(item)}>
                {busyId === item.id ? 'Putting back…' : 'Put back'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
