/**
 * Where bots get stuck, counted from the trace files on this computer
 * (ledger row P-370). Names, counts and times only: never a prompt, a
 * reply or an argument.
 */
export interface FrictionRow {
  key: string;
  count: number;
  /** ISO 8601. */
  first: string;
  last: string;
}

export interface FrictionReport {
  /** ISO 8601: the start of the period counted. */
  since: string;
  toolCalls: number;
  /** Calls that failed because of the app's own plumbing (bad arguments, unknown tool, timeouts). */
  harnessErrors: number;
  /** Commands that ran and exited with an error. */
  commandFailures: number;
  /** harnessErrors / toolCalls, 0 when there were no calls. */
  errorRate: number;
  longestErrorRun: { count: number; traceId?: string };
  /** Tasks that ended without finishing after an error run. */
  deadEndTasks: number;
  byKind: FrictionRow[];
  byTool: FrictionRow[];
}

export const FRICTION_MAX_DAYS = 90;

/** What the page shows before anything was counted, and when the count cannot be read. */
export function emptyFrictionReport(since: string): FrictionReport {
  return { since, toolCalls: 0, harnessErrors: 0, commandFailures: 0, errorRate: 0, longestErrorRun: { count: 0 }, deadEndTasks: 0, byKind: [], byTool: [] };
}
