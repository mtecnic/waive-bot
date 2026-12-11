import { useCallback, useEffect, useState } from 'react';
import type { UndoTaskResult } from '../../../../shared/files';
import { changedPaths, describeUndo } from './describe';
import './files.css';

export interface UndoTaskButtonProps {
  taskId: string;
}

/**
 * One click puts every file a task changed back as it was before the task.
 * It works in any folder; no version-control tool is needed. Shown only when
 * the task changed something.
 */
export function UndoTaskButton({ taskId }: UndoTaskButtonProps) {
  const [paths, setPaths] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<UndoTaskResult | null>(null);
  const [failed, setFailed] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setPaths(changedPaths(await window.waivebot.files.taskChanges(taskId)));
    } catch {
      setPaths([]);
    }
  }, [taskId]);

  useEffect(() => {
    setResult(null);
    setFailed(false);
    void refresh();
    return window.waivebot.files.onChanged(() => void refresh());
  }, [taskId, refresh]);

  const undo = async (): Promise<void> => {
    setBusy(true);
    setFailed(false);
    try {
      setResult(await window.waivebot.files.undoTask(taskId));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  if (paths.length === 0 && result === null && !failed) return null;
  const count = paths.length;
  return (
    <div className="files-undo">
      {count > 0 && (
        <button type="button" className="ghost" data-testid="undo-task" disabled={busy} title={paths.slice(0, 12).join('\n')} onClick={() => void undo()}>
          {busy ? 'Undoing…' : `Undo changes to ${count} file${count === 1 ? '' : 's'}`}
        </button>
      )}
      {result !== null && (
        <div className="files-notice" role="status" data-testid="undo-result">
          <span>{describeUndo(result)}</span>
          {[...result.restored, ...result.removed, ...(result.alreadyBack ?? [])].length > 0 && (
            <ul className="files-undo-list">
              {result.restored.map((path) => (
                <li key={`r:${path}`}>
                  <span className="files-path">{path}</span> <span className="muted">put back</span>
                </li>
              ))}
              {result.removed.map((path) => (
                <li key={`x:${path}`}>
                  <span className="files-path">{path}</span> <span className="muted">removed</span>
                </li>
              ))}
              {(result.alreadyBack ?? []).map((path) => (
                <li key={`a:${path}`}>
                  <span className="files-path">{path}</span> <span className="muted">is already back in place</span>
                </li>
              ))}
            </ul>
          )}
          {result.failed.length > 0 && (
            <ul className="files-undo-list files-notice-bad">
              {result.failed.map((path) => (
                <li key={`f:${path}`}>
                  <span className="files-path">{path}</span> <span>could not be put back{result.reasons?.[path] !== undefined ? `: ${result.reasons[path] ?? ''}` : ''}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {failed && (
        <p className="files-notice files-notice-bad" role="status" data-testid="undo-result">
          The changes could not be undone. Please try again.
        </p>
      )}
    </div>
  );
}
