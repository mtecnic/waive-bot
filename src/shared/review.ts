import { z } from 'zod';

/**
 * Contract for worktree review (requirement S3). A bot whose `review` is
 * 'worktree' never writes into the owner's folder: its turn works in a git
 * worktree under the folder's own `.git`, and what it changed lands only
 * file by file, when the owner accepts it. Diff text is the bot's output and
 * the content of files: untrusted, shown as data, and it decides nothing.
 */

/** Names a worktree. No dot, slash or colon, so it is always one path segment and never `..`. */
export const WORKTREE_ID_PATTERN = /^[a-z0-9-]{1,48}$/;
export const WorktreeId = z.string().regex(WORKTREE_ID_PATTERN);
export type WorktreeId = z.infer<typeof WorktreeId>;

/** The folder under `<workspace>/.git/` that holds every review worktree. */
export const WORKTREE_DIRNAME = 'waivebot-worktrees';

/**
 * Where a turn's writes go. 'refused' means a review was wanted and no
 * worktree could be made: the turn is then read-only, never a silent write
 * to the real folder.
 */
export type WorkspaceMode = { mode: 'direct' } | { mode: 'worktree'; worktreeId: string } | { mode: 'refused'; message: string };

/** Whether this computer can do reviews at all. */
export interface ReviewAvailability {
  git: boolean;
  version?: string;
  /** Plain words when `git` is false. */
  reason?: string;
  /**
   * Asked for one bot: whether a review copy could be made of that bot's folder as it is now, and in plain
   * words why not. Absent when no bot was named or Git is missing.
   */
  folder?: { ok: boolean; reason?: string };
}

export interface ReviewFile {
  /** Relative to the workspace, forward slashes. */
  path: string;
  change: 'added' | 'modified' | 'deleted' | 'renamed';
  binary: boolean;
  additions: number;
  deletions: number;
  /** Unified diff text. Empty for a binary file. Untrusted. */
  diff: string;
  diffTruncated: boolean;
  state: 'pending' | 'accepted' | 'rejected' | 'applied' | 'skipped';
  /** Plain words when state is 'skipped'. */
  skipReason?: string;
}

export interface ReviewSummary {
  id: string;
  botId: string;
  botName: string;
  sessionId: string;
  title: string;
  /** ISO 8601. */
  createdAt: string;
  updatedAt: string;
  /** How many files the review holds. */
  files: number;
  /** How many of them still wait for an answer. */
  pending: number;
}

/** `files` stays the count, as in the summary; the files themselves are `fileList`. */
export type ReviewDetail = ReviewSummary & {
  fileList: ReviewFile[];
  /** The owner's folder the accepted files land in. */
  folder: string;
};

/** The only thing the page can say about a file: its path and yes or no. It carries no content. */
export const ReviewDecision = z.object({ path: z.string().min(1).max(4096), accept: z.boolean() });
export type ReviewDecision = z.infer<typeof ReviewDecision>;

export const MAX_REVIEW_DECISIONS = 2000;
/** A file's diff is cut here for display; applying always uses the whole patch. */
export const MAX_REVIEW_DIFF_CHARS = 200_000;

export interface ReviewApplyReport {
  applied: string[];
  skipped: { path: string; reason: string }[];
  rejected: string[];
  /** The task whose changes "undo" takes back, when anything was applied. */
  undoTaskId?: string;
}
