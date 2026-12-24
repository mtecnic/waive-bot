import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { tryModel } from './realModel';
import type { RealModel } from './realModel';
import { appendResult, formatAttempt, listTaskDirs, loadTask, RESULTS_FILE, runTask, TASKS_DIR, whyNotReal } from './runner';
import { scorecard } from './scorecard';
import type { JobRuns } from './scorecard';

/**
 * Every job, several times, with a real model. Started by `npm run scorecard`
 * (scripts/scorecard.mjs), which sets the values below. Never part of CI: it
 * needs a model server, and its result is a figure about that model, not a
 * verdict on the code. So a job that is not done is reported and is not a
 * failed test.
 */
const env = (name: string): string | undefined => {
  const value = process.env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
};
const baseUrl = env('WAIVEBOT_EVAL_URL');
const model = env('WAIVEBOT_EVAL_MODEL');
if (baseUrl === undefined || model === undefined) throw new Error('Start this with `npm run scorecard -- --url <address> --model <name>`.');
const apiKey = env('WAIVEBOT_EVAL_KEY');
const contextWindow = env('WAIVEBOT_EVAL_CONTEXT');
const turnSeconds = env('WAIVEBOT_EVAL_TURN_SECONDS');
const real: RealModel = {
  baseUrl,
  model,
  ...(apiKey !== undefined ? { apiKey } : {}),
  ...(contextWindow !== undefined ? { contextWindow: Number(contextWindow) } : {}),
  ...(turnSeconds !== undefined ? { turnSeconds: Number(turnSeconds) } : {}),
};
const runs = Number(env('WAIVEBOT_EVAL_RUNS') ?? '3');
const only = env('WAIVEBOT_EVAL_JOBS')?.split(',');

const jobs: JobRuns[] = listTaskDirs(TASKS_DIR)
  .map((dir) => loadTask(dir))
  .filter((task) => only === undefined || only.includes(task.name))
  .map((task) => ({ task, attempts: [] }));

/** Written after every run, so an evaluation that is stopped half way still leaves what it found. */
const save = (): void => {
  if (jobs.some((job) => job.attempts.length > 0)) writeFileSync(join(__dirname, 'scorecard.md'), scorecard(model, jobs, new Date()));
};

describe(`jobs with ${model}`, () => {
  beforeAll(async () => {
    const wrong = await tryModel(real);
    if (wrong !== null) throw new Error(wrong);
  }, 330_000);
  afterAll(save);

  for (const job of jobs) {
    const times = whyNotReal(job.task) !== null ? 1 : runs;
    for (let n = 1; n <= times; n += 1) {
      it(`${job.task.name}, run ${String(n)} of ${String(times)}`, async () => {
        const attempt = await runTask(loadTask(job.task.dir ?? ''), { real });
        job.attempts.push(attempt);
        await appendResult(RESULTS_FILE, attempt);
        console.log(formatAttempt(attempt));
        save();
      });
    }
  }
});
