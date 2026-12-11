import { describe, expect, it } from 'vitest';
import { appendResult, formatAttempt, listTaskDirs, loadTask, RESULTS_FILE, runTask, TASKS_DIR, verdict } from './runner';

/**
 * Every task folder under test/evals/tasks, run against the scripted model.
 * `npm run evals` runs this and adds one line per attempt to
 * test/evals/results.jsonl (not kept in the repository).
 *
 * A scripted task has no reason to be noisy, so here "pass (noisy)" fails the
 * suite too: it means the harness got in the way of a model that did
 * everything right.
 */
const dirs = listTaskDirs(TASKS_DIR);

describe('scripted eval tasks', () => {
  it('finds the task folders', () => {
    expect(dirs.length).toBeGreaterThanOrEqual(10);
  });

  it.each(dirs.map((dir) => [loadTask(dir).name, dir] as const))('%s', async (_name, dir) => {
    const attempt = await runTask(loadTask(dir));
    await appendResult(RESULTS_FILE, attempt);
    console.log(formatAttempt(attempt));
    expect(['pass', 'skip'], formatAttempt(attempt)).toContain(verdict(attempt));
  });
});
