import { NEUTRAL_STATUSES } from '../../shared/tools';
import type { PlanStep, TodoItem } from '../../shared/tools';
import type { Ledger, LedgerEvent, LedgerMark, LedgerStats } from '../contracts';

type ToolEvent = Extract<LedgerEvent, { type: 'tool' }>;

/** A call that never ran, or was answered without running, is not a failure of the tool or of the model's work. */
function isNeutral(event: ToolEvent): boolean {
  // Unparseable arguments are answered with an error the model can act on; counting them as failures
  // made a single typo look like a broken tool to the claim check.
  return NEUTRAL_STATUSES.includes(event.status) || event.status === 'invalid_args';
}

/**
 * A successful call that changed a file. Reads, listings and searches never
 * count, and neither does a command by itself: a model stuck re-running a
 * failing build would otherwise look like it was getting somewhere.
 */
function isMutation(event: LedgerEvent): boolean {
  if (event.type !== 'tool' || !event.ok || event.bookkeeping === true) return false;
  return (event.written?.length ?? 0) > 0 || (event.deleted?.length ?? 0) > 0;
}

const REPORT_STEPS = 12;
const REPORT_FILES = 10;

function names(paths: string[]): string {
  const base = (path: string): string => path.split(/[\\/]/).pop() ?? path;
  const shown = paths.slice(0, REPORT_FILES).map(base).join(', ');
  return paths.length > REPORT_FILES ? `${shown} and ${paths.length - REPORT_FILES} more` : shown;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * What one turn actually did, counted by the host as it happens. It is the
 * source for end-of-turn reports, for "did this round get anywhere", and for
 * checking a reply's claims against what really ran. It is not the audit
 * log: that is written by the main process and survives the turn.
 */
export function createLedger(): Ledger {
  const events: LedgerEvent[] = [];
  const read = new Set<string>();
  const written: string[] = [];
  const writtenSet = new Set<string>();
  const deleted = new Set<string>();

  const stats = (): LedgerStats => {
    let modelCalls = 0;
    let toolCalls = 0;
    let toolFailures = 0;
    let commandsRun = 0;
    let nonZeroExits = 0;
    let notRun = 0;
    let textChars = 0;
    for (const event of events) {
      if (event.type === 'model-call') {
        modelCalls += 1;
        textChars += event.textChars;
        continue;
      }
      if (event.bookkeeping === true) continue;
      if (isNeutral(event)) {
        // A call for a tool that does not exist, or with arguments that could not be read, is the model's own
        // slip and nothing to report; the rest were held back by a rule, a person or a limit.
        if (event.status !== 'unknown_tool' && event.status !== 'invalid_args') notRun += 1;
        continue;
      }
      toolCalls += 1;
      if (!event.ok) toolFailures += 1;
      if (event.exitCode !== undefined) commandsRun += 1;
      if (typeof event.exitCode === 'number' && event.exitCode !== 0) nonZeroExits += 1;
    }
    return {
      modelCalls,
      toolCalls,
      toolFailures,
      filesRead: read.size,
      filesWritten: writtenSet.size,
      filesDeleted: deleted.size,
      commandsRun,
      nonZeroExits,
      notRun,
      textChars,
    };
  };

  return {
    record(event) {
      events.push(event);
      if (event.type !== 'tool' || !event.ok) return;
      for (const path of event.read ?? []) read.add(path);
      for (const path of event.written ?? []) {
        if (!writtenSet.has(path)) {
          writtenSet.add(path);
          written.push(path);
        }
        deleted.delete(path);
      }
      for (const path of event.deleted ?? []) deleted.add(path);
    },
    stats,
    mark(): LedgerMark {
      return events.length;
    },
    progressedSince(mark) {
      for (let i = Math.max(0, mark); i < events.length; i += 1) {
        const event = events[i];
        if (event !== undefined && isMutation(event)) return true;
      }
      return false;
    },
    filesWritten() {
      return [...written];
    },
    report(headline, open) {
      const s = stats();
      const lines: string[] = [headline.trim()];
      const did: string[] = [];
      if (written.length > 0) did.push(`Changed ${plural(written.length, 'file', 'files')}: ${names(written)}`);
      if (deleted.size > 0) did.push(`Deleted ${plural(deleted.size, 'file', 'files')}: ${names([...deleted])}`);
      if (s.commandsRun > 0) did.push(`Ran ${plural(s.commandsRun, 'command', 'commands')}`);
      if (read.size > 0) did.push(`Read ${plural(read.size, 'file', 'files')}`);
      if (s.toolFailures > 0) did.push(`${plural(s.toolFailures, 'action', 'actions')} failed`);
      if (did.length === 0) {
        lines.push('', s.toolCalls === 0 ? 'No action was taken.' : `${plural(s.toolCalls, 'action was', 'actions were')} taken; no file was changed.`);
      } else {
        lines.push('', 'What was done:', ...did.map((line) => `- ${line}`));
      }
      const steps = events.filter((event): event is ToolEvent => event.type === 'tool' && event.bookkeeping !== true && !isNeutral(event));
      if (steps.length > 0) {
        lines.push('', steps.length > REPORT_STEPS ? `The last ${REPORT_STEPS} steps:` : 'Steps:');
        for (const step of steps.slice(-REPORT_STEPS)) lines.push(`- ${step.summary}${step.ok ? '' : ' (failed)'}`);
      }
      if (open !== undefined && open.total > 0) {
        lines.push('', `Task list: ${open.done} of ${open.total} done${open.done < open.total ? '; the rest is still open.' : '.'}`);
      }
      return lines.join('\n');
    },
  };
}

/** Where a turn stands, as numbers. Two of these compared say whether a round got anywhere. */
export interface ProgressSignature {
  /** The ledger position: anything that changed files or ran since counts. */
  mark: LedgerMark;
  todoDone: number;
  planDone: number;
}

export function progressSignature(ledger: Ledger, todo: TodoItem[] | undefined, plan: PlanStep[] | undefined): ProgressSignature {
  return {
    mark: ledger.mark(),
    todoDone: (todo ?? []).filter((item) => item.status === 'done').length,
    planDone: (plan ?? []).filter((step) => step.status === 'done').length,
  };
}

/**
 * Did the turn get anywhere between two points: a task-list item or plan
 * step finished, or something was changed. Reading never counts, however
 * much of it there was. This is a comparison of counts kept by the host; no
 * model is asked whether a step was productive, because a model asked that
 * says yes.
 */
export function progressed(ledger: Ledger, before: ProgressSignature, after: ProgressSignature): boolean {
  return after.todoDone > before.todoDone || after.planDone > before.planDone || ledger.progressedSince(before.mark);
}
