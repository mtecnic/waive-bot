import type { FileChange, UndoTaskResult } from '../../../../shared/files';

/** "312 B", "4.1 KB", "2.3 MB". */
export function formatBytes(bytes: number): string {
  const n = Math.max(0, bytes);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** When something was deleted, in the reader's own date format. An unreadable date is shown as nothing. */
export function formatWhen(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleString();
}

/** The files a task changed, each once, however many times it was changed. */
export function changedPaths(changes: readonly FileChange[]): string[] {
  return [...new Set(changes.map((change) => change.path))];
}

const files = (n: number): string => `${n} file${n === 1 ? '' : 's'}`;

/** One plain sentence per outcome of an undo, for the line under the button. */
export function describeUndo(result: UndoTaskResult): string {
  const parts: string[] = [];
  if (result.restored.length > 0) parts.push(`Put back ${files(result.restored.length)} as ${result.restored.length === 1 ? 'it was' : 'they were'}.`);
  if (result.removed.length > 0) parts.push(`Removed ${files(result.removed.length)} the bot had created.`);
  const already = result.alreadyBack?.length ?? 0;
  if (already > 0) parts.push(`${files(already)} ${already === 1 ? 'was' : 'were'} already back in place.`);
  if (result.failed.length > 0) parts.push(`${files(result.failed.length)} could not be put back.`);
  return parts.length === 0 ? 'There was nothing to undo.' : parts.join(' ');
}
