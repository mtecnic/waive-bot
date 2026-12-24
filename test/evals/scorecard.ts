import { whyNotReal } from './runner';
import type { Attempt, EvalTask } from './runner';

/**
 * The scorecard: how one real model did on every job, over several runs.
 * Pure, so what it says about a set of runs is tested by itself.
 */
export interface JobRuns {
  task: Pick<EvalTask, 'name' | 'real' | 'dir'>;
  attempts: Attempt[];
}

const mean = (values: readonly number[]): number => (values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length);

/** "8 s", "2 min 5 s". */
export function duration(seconds: number): string {
  const whole = Math.round(seconds);
  if (whole < 60) return `${seconds < 10 ? seconds.toFixed(1) : String(whole)} s`;
  const rest = whole % 60;
  return `${String(Math.floor(whole / 60))} min${rest === 0 ? '' : ` ${String(rest)} s`}`;
}

const thousands = (value: number): string => String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** A cell of a Markdown table: one line, no bar that would start a new cell. */
const cell = (text: string): string => text.replace(/\s+/g, ' ').replaceAll('|', '/').trim();

/** The reasons runs of one job failed, each once, the most frequent first, at most two. */
function reasons(attempts: readonly Attempt[]): string {
  const counted = new Map<string, number>();
  for (const attempt of attempts) if (!attempt.passed) counted.set(attempt.detail, (counted.get(attempt.detail) ?? 0) + 1);
  return [...counted.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([detail, times]) => (times > 1 ? `${detail} (${String(times)} times)` : detail))
    .join('; ')
    .slice(0, 400);
}

export function scorecard(model: string, jobs: readonly JobRuns[], at: Date): string {
  const lines: string[] = [];
  let done = 0;
  let clean = 0;
  let runs = 0;
  let seconds = 0;
  let input = 0;
  let output = 0;
  let counted = true;
  const skipped: string[] = [];
  for (const { task, attempts } of jobs) {
    const ran = attempts.filter((attempt) => attempt.skipped === '');
    if (task.real === undefined || 'skip' in task.real || ran.length === 0) {
      skipped.push(`- ${task.name}: ${whyNotReal(task) ?? attempts[0]?.skipped ?? 'did not run'}`);
      continue;
    }
    const passed = ran.filter((attempt) => attempt.passed);
    const smooth = passed.filter((attempt) => !attempt.noisy);
    const wasted = mean(ran.map((attempt) => attempt.harnessErrors));
    const tokens = ran.every((attempt) => attempt.tokens !== undefined) ? ran.map((attempt) => attempt.tokens ?? { input: 0, output: 0 }) : null;
    runs += ran.length;
    done += passed.length;
    clean += smooth.length;
    seconds += ran.reduce((sum, attempt) => sum + attempt.seconds, 0);
    if (tokens === null) counted = false;
    else for (const one of tokens) [input, output] = [input + one.input, output + one.output];
    lines.push(
      `| ${cell(task.real.title)} | ${String(passed.length)} of ${String(ran.length)} | ${String(smooth.length)} of ${String(ran.length)} | ${wasted.toFixed(1)} | ${duration(mean(ran.map((attempt) => attempt.seconds)))} | ` +
        `${mean(ran.map((attempt) => attempt.requests)).toFixed(1)} | ${tokens === null ? 'not said' : `${thousands(mean(tokens.map((one) => one.input)))} / ${thousands(mean(tokens.map((one) => one.output)))}`} | ${cell(reasons(ran))} |`,
    );
  }
  return [
    `# Scorecard: ${cell(model)}`,
    '',
    `${at.toISOString().slice(0, 10)}. Jobs done: **${String(done)} of ${String(runs)}**. Done without a wasted step: ${String(clean)} of ${String(runs)}. ` +
      `Time in all: ${duration(seconds)}.${counted && runs > 0 ? ` Tokens in all: ${thousands(input)} in, ${thousands(output)} out.` : ''}`,
    '',
    '| Job | Done | Without a wasted step | Wasted steps, per run | Time, per run | Questions to the model | Tokens in / out | What went wrong |',
    '|---|---|---|---|---|---|---|---|',
    ...lines,
    '',
    'A job counts as done when the files, labels, drafts and records are right, or, where the answer is the work, when the answer holds the facts. What the model says about its own work never counts. ' +
      'A wasted step is a call that was malformed, refused or failed. Mail, web pages, documents and the database are made up and served on this computer.',
    ...(skipped.length > 0 ? ['', 'Not run:', '', ...skipped] : []),
    '',
  ].join('\n');
}
