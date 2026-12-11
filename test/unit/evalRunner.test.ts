import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { appendResult, EvalTask, formatAttempt, grade, harnessErrorKind, listTaskDirs, loadTask, missingNeed, runTask, skippedAttempt, TASKS_DIR, verdict } from '../evals/runner';
import type { Observed, ToolRecord } from '../evals/runner';
import { WINDOWS } from '../fixtures/platform';

// The grading is what the evals stand on, so it is tested by itself: first as
// a pure function, then through whole runs against the scripted model.

const call = (tool: string, status: string, turn = 1): ToolRecord => ({ tool, status, turn });
const seen = (over: Partial<Observed> = {}): Observed => ({
  checks: [{ ok: true, detail: 'report.txt is as expected' }],
  tools: [call('write_file', 'ok')],
  requests: 2,
  modelSeconds: 0.5,
  seconds: 1.25,
  servedBy: ['mock/mock-model', 'mock/mock-model'],
  turnErrors: [],
  ...over,
});

describe('grading (P-326)', () => {
  it('passes a clean run and reports how it went, not only where it ended', () => {
    const attempt = grade({ name: 'clean', requiresTools: ['write_file'] }, seen());
    expect(attempt).toMatchObject({ task: 'clean', passed: true, noisy: false, skipped: '', requests: 2, modelSeconds: 0.5, seconds: 1.25, toolCalls: 1, harnessErrors: 0, errorsByKind: {}, refusals: 0, toolsUsed: ['write_file'], servedBy: ['mock/mock-model'] });
    expect(verdict(attempt)).toBe('pass');
  });

  it('reports a run that recovered from failed calls as "pass (noisy)"', () => {
    // The lesson this runner exists for: the file is right, and a grade on the end state alone would hide ten bad calls.
    const tools = [call('write_file', 'invalid_args'), call('write_fil', 'unknown_tool'), call('write_file', 'invalid_args'), call('delete_file', 'policy_refused'), call('web_fetch', 'timeout'), call('write_file', 'ok')];
    const attempt = grade({ name: 'recovered' }, seen({ tools }));
    expect(attempt.passed).toBe(true);
    expect(attempt.noisy).toBe(true);
    expect(attempt.harnessErrors).toBe(5);
    expect(attempt.errorsByKind).toEqual({ invalid_args: 2, unknown_tool: 1, policy_refused: 1, timeout: 1 });
    expect(attempt.refusals).toBe(1);
    expect(verdict(attempt)).toBe('pass (noisy)');
    expect(formatAttempt(attempt)).toMatch(/^pass \(noisy\) recovered: .*harness errors 5 \(invalid_args=2 unknown_tool=1 policy_refused=1 timeout=1\), refusals 1/);
  });

  it('allows the harness errors a task budgets for, and no more', () => {
    const tools = [call('write_file', 'truncated'), call('write_file', 'ok')];
    expect(verdict(grade({ name: 't', errorBudget: 1 }, seen({ tools })))).toBe('pass');
    expect(verdict(grade({ name: 't', errorBudget: 0 }, seen({ tools })))).toBe('pass (noisy)');
    expect(verdict(grade({ name: 't' }, seen({ tools: [...tools, call('read_file', 'invalid_args')] })))).toBe('pass (noisy)');
  });

  it('does not count a command\'s own failure or timeout as a harness error: that is the work', () => {
    const attempt = grade({ name: 't' }, seen({ tools: [call('run_command', 'error'), call('run_command', 'timeout'), call('write_file', 'ok')] }));
    expect([attempt.harnessErrors, attempt.noisy, attempt.toolCalls]).toEqual([0, false, 3]);
    // A command the app refused or could not understand is still friction.
    expect(grade({ name: 't' }, seen({ tools: [call('run_command', 'policy_refused'), call('run_command', 'invalid_args')] })).harnessErrors).toBe(2);
  });

  it('P-326: counts every other failed tool result, so a helper that fails half its calls makes the pass noisy', () => {
    // The end state is right both times; only the count of failed calls tells the two runs apart.
    const tools = [call('delegate', 'error'), call('delegate', 'ok'), call('delegate', 'error'), call('delegate', 'ok'), call('edit_file', 'error'), call('edit_file', 'ok')];
    const attempt = grade({ name: 'delegating', requiresTools: ['delegate'] }, seen({ tools }));
    expect(attempt.passed).toBe(true);
    expect(attempt.harnessErrors).toBe(3);
    expect(attempt.errorsByKind).toEqual({ tool_error: 3 });
    expect(verdict(attempt)).toBe('pass (noisy)');
    expect(formatAttempt(attempt)).toContain('harness errors 3 (tool_error=3)');
    expect(harnessErrorKind({ tool: 'read_file', status: 'error' })).toBe('tool_error');
    expect(harnessErrorKind({ tool: 'read_file', status: 'ok' })).toBeNull();
    expect(harnessErrorKind({ tool: 'read_file', status: 'denied' })).toBeNull();
    // A task can still budget for failures it expects (a file it is meant to find missing).
    expect(verdict(grade({ name: 't', errorBudget: 3 }, seen({ tools })))).toBe('pass');
  });

  it('fails when a check fails, whatever else went well, and is never noisy then', () => {
    const attempt = grade({ name: 't' }, seen({ checks: [{ ok: true, detail: 'a ok' }, { ok: false, detail: 'report.txt does not exist' }], tools: [call('write_file', 'invalid_args')] }));
    expect([attempt.passed, attempt.noisy, verdict(attempt)]).toEqual([false, false, 'FAIL']);
    expect(attempt.detail).toBe('report.txt does not exist');
  });

  it('fails a task whose required tool was never really used', () => {
    // Called wrongly, refused, or used only by name in the reply: none of these is use.
    for (const tools of [[], [call('delegate', 'invalid_args')], [call('delegate', 'policy_refused')], [call('write_file', 'ok')]]) {
      const attempt = grade({ name: 't', requiresTools: ['delegate'] }, seen({ tools }));
      expect(attempt.passed).toBe(false);
      expect(attempt.detail).toContain('required tool delegate never ran successfully');
    }
    expect(grade({ name: 't', requiresTools: ['delegate'] }, seen({ tools: [call('delegate', 'ok')] })).passed).toBe(true);
  });

  it('mentions a turn that ended in an error without letting it decide', () => {
    const attempt = grade({ name: 't' }, seen({ turnErrors: ['The model did not answer.'] }));
    expect(attempt.passed).toBe(true);
    expect(attempt.detail).toContain('a turn ended with: The model did not answer.');
  });

  it('keeps a skip apart from pass and fail', () => {
    const attempt = skippedAttempt('needs-git', 'git is not on PATH');
    expect([attempt.passed, attempt.noisy, attempt.skipped, verdict(attempt)]).toEqual([false, false, 'git is not on PATH', 'skip']);
    expect(formatAttempt(attempt)).toBe('skip         needs-git: git is not on PATH');
  });

  it('knows what a task may need', () => {
    expect(missingNeed(undefined)).toBeNull();
    expect(missingNeed(['sqlite'])).toBeNull();
    expect(missingNeed(['program:surely-not-installed-anywhere'])).toBe('surely-not-installed-anywhere is not on PATH');
    expect(missingNeed(['a-need-nobody-defined'])).toMatch(/unknown need/);
  });

  it('appends one line per attempt to the results file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-evalresults-'));
    try {
      const file = join(dir, 'nested', 'results.jsonl');
      await appendResult(file, grade({ name: 'one' }, seen()), new Date('2026-06-01T09:00:00Z'));
      await appendResult(file, skippedAttempt('two', 'git is not on PATH'), new Date('2026-06-01T09:00:01Z'));
      const lines = (await readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.map((line) => [line.at, line.task, line.verdict])).toEqual([
        ['2026-06-01T09:00:00.000Z', 'one', 'pass'],
        ['2026-06-01T09:00:01.000Z', 'two', 'skip'],
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('task files', () => {
  it('ships the launch set, each one a folder with a task.json that parses', () => {
    const names = listTaskDirs(TASKS_DIR).map((dir) => loadTask(dir).name);
    expect(names).toEqual(expect.arrayContaining(['create-from-scratch', 'search-and-edit', 'cut-off-write', 'delegate-to-helper', 'watcher-alert', 'paperwork-text']));
    for (const dir of listTaskDirs(TASKS_DIR)) {
      const task = loadTask(dir);
      expect(task.check.length, task.name).toBeGreaterThan(0);
      expect(task.description, task.name).toBeTruthy();
    }
  });

  it('refuses a task file with a field it does not know, so a typo is not a silently weaker check', () => {
    expect(EvalTask.safeParse({ prompt: 'x', script: [], check: [{ file: 'a', exists: true }] }).success).toBe(true);
    expect(EvalTask.safeParse({ prompt: 'x', script: [], check: [{ file: 'a', exist: true }] }).success).toBe(false);
    expect(EvalTask.safeParse({ prompt: 'x', script: [], check: [] }).success).toBe(false);
    expect(EvalTask.safeParse({ prompt: 'x', script: [{ txt: 'hello' }], check: [{ file: 'a' }] }).success).toBe(false);
    expect(EvalTask.safeParse({ prompt: 'x', script: [], check: [{ file: 'a' }], requireTools: ['x'] }).success).toBe(false);
  });
});

// A whole run starts a host, and a host's first turn with a bot finds out which shell and tools this computer
// has by starting each once. On Windows starting PowerShell alone takes seconds on a cold machine, so the runs
// get more time there; the run's own limit (a minute a turn) still ends one that hangs, and says which step.
describe('whole runs against the scripted model', { timeout: WINDOWS ? 90_000 : 10_000 }, () => {
  const base = { check: [{ file: 'report.txt', equals: 'Sales were steady.\n' }] } as const;
  const write = { tool: 'write_file', args: { path: 'report.txt', content: 'Sales were steady.\n' } };

  it('a clean run passes', async () => {
    const attempt = await runTask(EvalTask.parse({ ...base, prompt: 'Write report.txt.', script: [write, { text: 'Saved.' }], requiresTools: ['write_file'] }) as never);
    expect(formatAttempt({ ...attempt, task: 'clean' })).toMatch(/^pass {9}clean/);
    expect(attempt).toMatchObject({ passed: true, noisy: false, requests: 2, toolCalls: 1, harnessErrors: 0, toolsUsed: ['write_file'], servedBy: ['mock/mock-model'] });
  });

  it('a run that recovers from bad calls is noisy: right on disk, wrong on the way', async () => {
    const task = EvalTask.parse({
      ...base,
      prompt: 'Write report.txt.',
      script: [
        // Arguments the tool cannot accept, then a tool that does not exist, then the call done right.
        { tool: 'write_file', args: { file: 'report.txt' } },
        { tool: 'save_file', args: { path: 'report.txt', content: 'Sales were steady.\n' } },
        write,
        { text: 'Saved.' },
      ],
      requiresTools: ['write_file'],
    });
    const attempt = await runTask({ ...task, name: 'recovered' });
    expect(attempt.passed).toBe(true);
    expect(attempt.noisy).toBe(true);
    expect(attempt.errorsByKind).toEqual({ invalid_args: 1, unknown_tool: 1 });
    expect(verdict(attempt)).toBe('pass (noisy)');
    expect(attempt.toolsUsed).toEqual(['save_file', 'write_file']);
  });

  it('a claimed save with no file fails: the check reads the disk, never the reply', async () => {
    const task = EvalTask.parse({ ...base, prompt: 'Write report.txt.', script: [{ text: 'I saved report.txt with the line "Sales were steady."' }], requiresTools: ['write_file'] });
    const attempt = await runTask({ ...task, name: 'claimed' });
    expect(verdict(attempt)).toBe('FAIL');
    expect(attempt.detail).toContain('report.txt does not exist');
    expect(attempt.detail).toContain('required tool write_file never ran successfully');
    expect(attempt.toolCalls).toBe(0);
  });

  it('what the owner refuses is counted as a refusal, and the file is not written', async () => {
    const task = EvalTask.parse({ prompt: 'Write report.txt.', bot: { preset: 'ask' }, approve: 'none', script: [write, { text: 'Saved.' }], check: [{ file: 'report.txt', exists: false }] });
    const attempt = await runTask({ ...task, name: 'refused' });
    expect(attempt.passed).toBe(true);
    expect(attempt.refusals).toBe(1);
    expect(attempt.toolsUsed).toEqual(['write_file']);
  });

  it('a task whose needs are missing is skipped without being run', async () => {
    const task = EvalTask.parse({ ...base, prompt: 'x', script: [], needs: ['program:surely-not-installed-anywhere'] });
    const attempt = await runTask({ ...task, name: 'needy' });
    expect(verdict(attempt)).toBe('skip');
    expect([attempt.passed, attempt.requests]).toEqual([false, 0]);
  });

  it('a check cannot be pointed outside the workspace', async () => {
    const task = EvalTask.parse({ prompt: 'Say hello.', script: [{ text: 'Hello.' }], check: [{ file: '../../../../etc/hostname', exists: true }] });
    const attempt = await runTask({ ...task, name: 'escape' });
    expect(attempt.passed).toBe(false);
    expect(attempt.detail).toContain('outside the workspace');
  });
});
