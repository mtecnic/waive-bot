import { emptyFrictionReport } from '../../shared/friction';
import type { FrictionReport, FrictionRow } from '../../shared/friction';
import type { TraceSpan } from '../../shared/traces';

/**
 * Where bots get stuck (ledger row P-381): how often a tool call failed
 * because of the app's own plumbing, by how it failed and by tool; the
 * longest run of failures in a row within one task; tasks whose last act
 * was a failed call. Built from the trace files on this computer.
 *
 * Three lessons from the earlier project's report are kept:
 *
 * - Every row carries the first and the last day it happened. A count with
 *   no date is how a solved problem stays at the top of a table: the first
 *   real use of that report ranked a failure first, 114 times, every one of
 *   them from before its fix.
 * - A command that ran and failed, or ran out of time, is counted apart. A
 *   failing test is the work, not friction; counting it overstated the
 *   error rate there by a quarter.
 * - Nothing here is new data. Every figure is a count of records that
 *   already exist.
 *
 * Traces hold no content (no message, argument or output), so unlike the
 * earlier report, rows cannot be grouped by error message: they are keyed
 * by tool and by how the call ended.
 */

/** How a call ended that counts as the app getting in the way: refused, malformed, unknown, failed, out of time. */
export const HARNESS_ERROR_STATUSES: readonly string[] = ['error', 'invalid_args', 'unknown_tool', 'timeout', 'policy_refused', 'blocked', 'rate_limited'];
/** A call that did its job. It ends a run of failures. */
const SUCCESS_STATUSES: readonly string[] = ['ok', 'truncated'];
/** Rows per table. Enough to show a pattern, few enough to read. */
export const FRICTION_TOP_ROWS = 8;
const COMMAND_TOOL = 'run_command';
const KEY_CHARS = 80;

type Outcome = 'success' | 'harness-error' | 'command-failure' | 'neutral';

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function outcomeOf(tool: string, status: string): Outcome {
  // The command's own failure: it could not be started, or it ran out of time. (A non-zero exit code is an
  // answer, recorded as a call that worked.) Arguments the app rejected or a refusal are still the app's doing.
  if (tool === COMMAND_TOOL && (status === 'error' || status === 'timeout')) return 'command-failure';
  if (HARNESS_ERROR_STATUSES.includes(status)) return 'harness-error';
  if (SUCCESS_STATUSES.includes(status)) return 'success';
  // The owner said no, the turn was stopped, the call was skipped: nobody's failure and nobody's success.
  return 'neutral';
}

interface Tally {
  count: number;
  first: number;
  last: number;
}

function tally(seen: Map<string, Tally>, key: string, when: number): void {
  const found = seen.get(key);
  if (found === undefined) seen.set(key, { count: 1, first: when, last: when });
  else {
    found.count += 1;
    found.first = Math.min(found.first, when);
    found.last = Math.max(found.last, when);
  }
}

/** Most frequent first, then by name so equal counts do not change places between two looks. */
function rank(seen: Map<string, Tally>): FrictionRow[] {
  return [...seen.entries()]
    .sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, FRICTION_TOP_ROWS)
    .map(([key, value]) => ({ key, count: value.count, first: new Date(value.first).toISOString(), last: new Date(value.last).toISOString() }));
}

export function buildFrictionReport(spans: Iterable<TraceSpan>, options: { since: Date; now: Date }): FrictionReport {
  const report = emptyFrictionReport(options.since.toISOString());
  const from = options.since.getTime();
  const until = options.now.getTime();
  const byKind = new Map<string, Tally>();
  const byTool = new Map<string, Tally>();
  /** Per task: its calls in the window, whether it has ended, and when its model last spoke. */
  const tasks = new Map<string, { calls: { at: number; end: number; outcome: Outcome }[]; ended: boolean; lastModelCall: number }>();
  const taskOf = (traceId: string) => {
    let task = tasks.get(traceId);
    if (task === undefined) {
      task = { calls: [], ended: false, lastModelCall: -Infinity };
      tasks.set(traceId, task);
    }
    return task;
  };

  for (const span of spans) {
    if (typeof span !== 'object' || span === null) continue;
    if (!Number.isFinite(span.startUnixMs) || span.startUnixMs < from || span.startUnixMs > until) continue;
    if (span.kind === 'task') {
      taskOf(span.traceId).ended = true;
      continue;
    }
    if (span.kind === 'model-call') {
      const task = taskOf(span.traceId);
      task.lastModelCall = Math.max(task.lastModelCall, span.startUnixMs);
      continue;
    }
    if (span.kind !== 'tool-call') continue;
    const tool = text(span.attributes['gen_ai.tool.name']).slice(0, KEY_CHARS) || 'unknown';
    const status = text(span.attributes['waivebot.tool.status']).slice(0, KEY_CHARS) || 'unknown';
    const outcome = outcomeOf(tool, status);
    report.toolCalls += 1;
    taskOf(span.traceId).calls.push({ at: span.startUnixMs, end: Number.isFinite(span.endUnixMs) ? span.endUnixMs : span.startUnixMs, outcome });
    if (outcome === 'command-failure') report.commandFailures += 1;
    if (outcome !== 'harness-error') continue;
    report.harnessErrors += 1;
    tally(byKind, status, span.startUnixMs);
    tally(byTool, tool, span.startUnixMs);
  }

  for (const [traceId, task] of tasks) {
    task.calls.sort((a, b) => a.at - b.at);
    // The longest run of failures with no success between them. A failing command is part of a run: three
    // refusals and two failed commands in a row are five steps that got nowhere.
    let run = 0;
    for (const call of task.calls) {
      if (call.outcome === 'success') run = 0;
      else if (call.outcome !== 'neutral') run += 1;
      if (run > report.longestErrorRun.count) report.longestErrorRun = { count: run, traceId };
    }
    // A task that ended with a failed call as its last act: the model never got to answer after it.
    const last = task.calls[task.calls.length - 1];
    if (task.ended && last !== undefined && (last.outcome === 'harness-error' || last.outcome === 'command-failure') && task.lastModelCall < last.end) report.deadEndTasks += 1;
  }

  report.errorRate = report.toolCalls === 0 ? 0 : report.harnessErrors / report.toolCalls;
  report.byKind = rank(byKind);
  report.byTool = rank(byTool);
  return report;
}
