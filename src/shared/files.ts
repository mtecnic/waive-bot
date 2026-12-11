/** A file a bot deleted, kept in the workspace's trash so the user can put it back. */
export interface DeletedFile {
  id: string;
  /** Path relative to the workspace root, with forward slashes. */
  path: string;
  /** ISO 8601. */
  deletedAt: string;
  bytes: number;
  taskId?: string;
}

/** One change a task made to a file, with the revision that undoes it when there is one. */
export interface FileChange {
  path: string;
  change: 'created' | 'modified' | 'deleted';
  /** ISO 8601. */
  at: string;
  taskId: string;
  revId?: string;
}

export interface RestoreResult {
  ok: boolean;
  path?: string;
  error?: string;
  /** Something the owner should know about how it was put back (for example: as a copy, because a link could not be made). */
  note?: string;
}

export interface UndoTaskResult {
  restored: string[];
  removed: string[];
  failed: string[];
  /** Files that were already as they had been before the task (for example, put back by hand). Nothing was done to them. */
  alreadyBack?: string[];
  /** Why each path in `failed` could not be put back, in plain words. */
  reasons?: Record<string, string>;
}
