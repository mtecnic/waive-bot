/**
 * The side panel beside a chat that shows a file a bot is working on, and
 * lets the owner edit it and step back through its earlier versions. The
 * owner's own view of their own folder: nothing here is sent to a model.
 */
export interface CanvasFile {
  /** Relative to the bot's folder, forward slashes. */
  path: string;
  bytes: number;
  /** SHA-256 (hex) of the file as read; a save names it so that a change made meanwhile is not overwritten. */
  hash: string;
  kind: 'text' | 'image' | 'binary';
  text?: string;
  /** For a picture small enough to show. */
  dataBase64?: string;
  truncated: boolean;
  /**
   * Read from the copy a reviewed bot works in, not from the owner's folder: the change is still waiting
   * under "Changes to review". Such a file is shown and never edited or restored from the panel.
   */
  inReviewCopy?: boolean;
}

export interface FileRevision {
  id: string;
  /** The task that replaced this version. */
  taskId: string;
  /** ISO 8601. */
  at: string;
  bytes: number;
}

export const MAX_CANVAS_TEXT_BYTES = 2 * 1024 * 1024;

export type CanvasReadResult = { ok: true; file: CanvasFile } | { ok: false; message: string };
export type CanvasSaveResult = { ok: true; hash: string } | { ok: false; conflict?: boolean; message: string };
