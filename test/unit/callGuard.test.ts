import { describe, expect, it } from 'vitest';
import type { ExecutedCall, PendingCall } from '../../src/agent-host/contracts';
import { callKey, createCallGuard, outcomeSignature } from '../../src/agent-host/loop/callGuard';
import { STANDARD_PROFILE } from '../../src/agent-host/profile';
import { NEUTRAL_STATUSES } from '../../src/shared/tools';
import type { ToolResultStatus } from '../../src/shared/tools';

const CONFIG = STANDARD_PROFILE.guard;
let nextId = 0;

function call(name: string, args: unknown): PendingCall {
  nextId += 1;
  return { id: `c${nextId}`, name, args, argsText: JSON.stringify(args), index: 0 };
}

function result(c: PendingCall, ok: boolean, text: string, extra: Partial<ExecutedCall> = {}): ExecutedCall {
  return { call: c, status: ok ? 'ok' : 'error', ok, modelText: text, summary: '', durationMs: 1, ...extra };
}

type Guard = ReturnType<typeof createCallGuard>;

/** Check then record, as the loop does for a call that runs. Returns the notes it produced. */
function run(guard: Guard, name: string, args: unknown, ok: boolean, text: string, extra: Partial<ExecutedCall> = {}): string[] {
  const c = call(name, args);
  const verdict = guard.check(c);
  if (verdict.action !== 'run') throw new Error(`expected ${name} to run, got ${verdict.action}`);
  return guard.record(c, result(c, ok, text, extra));
}

/** Record only: the advisory counters on their own, as the earlier project's detector was tested. */
function outcome(guard: Guard, name: string, args: unknown, ok: boolean, text: string, extra: Partial<ExecutedCall> = {}): string[] {
  const c = call(name, args);
  return guard.record(c, result(c, ok, text, extra));
}

describe('call key and outcome signature (P-126, P-144)', () => {
  it('is the tool name plus a hash of the key-sorted arguments', () => {
    expect(callKey('read_file', { path: 'a', startLine: 1 })).toBe(callKey('read_file', { startLine: 1, path: 'a' }));
    expect(callKey('read_file', { path: 'a' })).not.toBe(callKey('read_file', { path: 'b' }));
    expect(callKey('read_file', { path: 'a' })).not.toBe(callKey('list_files', { path: 'a' }));
    expect(callKey('read_file', { a: { y: 1, x: 2 } })).toBe(callKey('read_file', { a: { x: 2, y: 1 } }));
    expect(callKey('notes', undefined)).toBe(callKey('notes', {}));
    expect(callKey('read_file', { path: 'a' })).toMatch(/^read_file:[0-9a-f]{16}$/);
  });

  it('ignores durations, clock times and addresses, and keeps counts', () => {
    // The vector from the earlier project: pytest timings made 17 identical verdicts look like 22 different ones.
    expect(outcomeSignature('1 failed, 41 passed in 2.03s')).toBe(outcomeSignature('1 failed, 41 passed in 1.98s'));
    expect(outcomeSignature('done in 90061ms')).toBe(outcomeSignature('done in 12ms'));
    expect(outcomeSignature('took 3m')).toBe(outcomeSignature('took 14 min'));
    expect(outcomeSignature('at 2026-10-25T10:00:00Z ok')).toBe(outcomeSignature('at 2026-10-26 23:59:59 ok'));
    expect(outcomeSignature('started 10:00:01')).toBe(outcomeSignature('started 23:59:59'));
    expect(outcomeSignature('<Foo object at 0x7f3a2c1d9e80>')).toBe(outcomeSignature('<Foo object at 0x7f3a2c000010>'));
    // "1 failed" versus "3 failed" is progress and must not be flattened.
    expect(outcomeSignature('1 failed, 41 passed in 2.03s')).not.toBe(outcomeSignature('3 failed, 39 passed in 2.03s'));
    expect(outcomeSignature('exit code 1')).not.toBe(outcomeSignature('exit code 2'));
  });

  it('hashes only the first 2,000 characters', () => {
    const head = 'x'.repeat(2000);
    expect(outcomeSignature(`${head}spill file 1`)).toBe(outcomeSignature(`${head}spill file 2`));
    expect(outcomeSignature(`a${head}`)).not.toBe(outcomeSignature(`b${head}`));
    expect(outcomeSignature('same')).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('blocking tier: exact repeats only (P-127 to P-131, P-134)', () => {
  it('skips the second identical search while the first result is in view', () => {
    const guard = createCallGuard(CONFIG);
    const args = { query: 'invoice total' };
    const first = call('search_files', args);
    expect(guard.check(first)).toEqual({ action: 'run' });
    guard.record(first, result(first, true, 'a.md:3: invoice total'));
    const second = guard.check(call('search_files', { query: 'invoice total' }));
    expect(second.action).toBe('skip');
    expect(second.text).toContain('already in your context');
    expect(second.audit).toMatchObject({ kind: 'guard', tool: 'search_files', status: 'skipped' });
    // A different search is not a repeat.
    expect(guard.check(call('search_files', { query: 'delivery address' })).action).toBe('run');
  });

  it('runs the search again once the first result has been removed from view, or never succeeded', () => {
    const guard = createCallGuard(CONFIG);
    const args = { query: 'invoice total' };
    const first = call('search_files', args);
    guard.check(first);
    guard.record(first, result(first, true, 'a.md:3'));
    guard.markEvicted([first.id]);
    expect(guard.check(call('search_files', args)).action).toBe('run');

    const failing = createCallGuard(CONFIG);
    const failed = call('search_files', args);
    failing.check(failed);
    failing.record(failed, result(failed, false, 'the folder could not be read'));
    expect(failing.check(call('search_files', args)).action).toBe('run');
    // But it is still the same call: without any answer or change, the third is blocked like any other.
    expect(failing.check(call('search_files', args)).action).toBe('block');
  });

  it('runs the second identical call of any other tool with a note, and blocks the third with a recovery hint', () => {
    const guard = createCallGuard(CONFIG);
    const args = { command: 'npm test' };
    expect(guard.check(call('run_command', args))).toEqual({ action: 'run' });
    const second = guard.check(call('run_command', args));
    expect(second.action).toBe('run');
    expect(second.note).toContain('second identical run_command call');
    const third = guard.check(call('run_command', args));
    expect(third.action).toBe('block');
    expect(third.text).toMatch(/^NOT DONE: this is the same run_command call/);
    expect(third.text).toContain('third time');
    expect(third.text).toContain('Change something first');
    expect(third.audit).toMatchObject({ kind: 'guard', tool: 'run_command', status: 'blocked' });
    expect(third.audit?.payloadHash).toMatch(/^[0-9a-f]{16}$/);
    // Each tool has its own hint; a tool without one still gets a way forward.
    for (const name of ['edit_file', 'write_file', 'web_fetch', 'made_up_tool']) {
      guard.check(call(name, {}));
      guard.check(call(name, {}));
      expect(guard.check(call(name, {})).text).toMatch(/approach|read|Check|different address/i);
    }
  });

  it('adds no "second identical call" note for file reads: the read tracker answers those', () => {
    const guard = createCallGuard(CONFIG);
    guard.check(call('read_file', { path: 'a.md' }));
    expect(guard.check(call('read_file', { path: 'a.md' }))).toEqual({ action: 'run' });
    expect(guard.check(call('read_file', { path: 'a.md' })).action).toBe('block');
  });

  it('halts after five blocks within eight iterations, and old blocks stop counting (ported: blocked loops count toward the halt only while recent)', () => {
    const guard = createCallGuard(CONFIG);
    const args = { command: 'a' };
    guard.setIteration(1);
    for (let i = 0; i < 2; i += 1) guard.check(call('run_command', args));
    for (let i = 0; i < 4; i += 1) expect(guard.check(call('run_command', args)).action).toBe('block');
    expect(guard.halt()).toBe(false);
    // Four blocks long ago are forgotten: one more block does not halt.
    guard.setIteration(1 + CONFIG.blockDecayIterations);
    expect(guard.check(call('run_command', args)).action).toBe('block');
    expect(guard.halt()).toBe(false);
    // Five within a few steps still halt.
    for (let i = 0; i < 3; i += 1) guard.check(call('run_command', args));
    expect(guard.halt()).toBe(false);
    const fifth = guard.check(call('run_command', args));
    expect(fifth.audit?.status).toBe('halt');
    expect(guard.halt()).toBe(true);
    guard.setIteration(1 + 2 * CONFIG.blockDecayIterations);
    expect(guard.halt()).toBe(false);
  });

  it('pauses a tool for three iterations after three failures in a row, never the read tools (ported)', () => {
    const guard = createCallGuard(CONFIG);
    guard.setIteration(4);
    for (let i = 0; i < 3; i += 1) outcome(guard, 'web_fetch', { url: `https://example.com/${i}` }, false, 'boom');
    guard.setIteration(5);
    const paused = guard.check(call('web_fetch', { url: 'https://example.com/other1' }));
    expect(paused.action).toBe('block');
    expect(paused.text).toContain('it is paused for now; do other steps first and use it again later in this task');
    // No countdown reaches the model (X-43); the number is in the audit row.
    expect(paused.text).not.toMatch(/\d/);
    expect(paused.audit?.detail ?? JSON.stringify(paused.audit)).toContain(`${String(CONFIG.breakerPause)} steps left`);
    expect(paused.audit?.status).toBe('paused');
    guard.setIteration(4 + CONFIG.breakerPause);
    const still = guard.check(call('web_fetch', { url: 'https://example.com/other2' }));
    expect(still.action).toBe('block');
    expect(still.text).toContain('paused for now');
    guard.setIteration(5 + CONFIG.breakerPause);
    expect(guard.check(call('web_fetch', { url: 'https://example.com/other4' })).action).toBe('run');
    // Read tools are never paused: reading is how the model recovers.
    for (const name of ['read_file', 'list_files', 'search_files', 'memory_search']) {
      for (let i = 0; i < 5; i += 1) outcome(guard, name, { path: `a${i}.md`, query: `q${i}` }, false, 'not found');
      expect(guard.check(call(name, { path: 'z.md', query: 'zzz' })).action).toBe('run');
    }
    // A paused tool is not a halt-worthy loop, and a paused call does not count as a repeat of itself.
    expect(guard.halt()).toBe(false);
  });

  it('a success resets the failure count, and a successful read brings a paused edit_file back at once (ported)', () => {
    const guard = createCallGuard(CONFIG);
    outcome(guard, 'write_file', { path: 'a' }, false, 'disk full');
    outcome(guard, 'write_file', { path: 'b' }, false, 'disk full');
    outcome(guard, 'write_file', { path: 'c' }, true, 'written');
    outcome(guard, 'write_file', { path: 'd' }, false, 'disk full');
    expect(guard.check(call('write_file', { path: 'e' })).action).toBe('run');

    for (let i = 0; i < 3; i += 1) outcome(guard, 'edit_file', { path: 'p.md', oldText: `x${i}` }, false, 'the text to replace was found 2 times');
    const paused = guard.check(call('edit_file', { path: 'p.md', oldText: 'x' }));
    expect(paused.action).toBe('block');
    expect(paused.text).toContain('Read the file again with read_file');
    outcome(guard, 'read_file', { path: 'p.md' }, true, '1| x');
    expect(guard.check(call('edit_file', { path: 'p.md', oldText: 'y' })).action).toBe('run');
  });

  it('never counts a neutral status as a failure (ported: neutral statuses never count as the tool failing)', () => {
    const guard = createCallGuard(CONFIG);
    expect(NEUTRAL_STATUSES.length).toBeGreaterThan(5);
    for (const status of NEUTRAL_STATUSES) {
      for (let i = 0; i < 4; i += 1) {
        const c = call('delete_file', { path: `x${status}${i}` });
        expect(guard.record(c, { ...result(c, false, 'whatever'), status })).toEqual([]);
      }
    }
    expect(guard.check(call('delete_file', { path: 'y' })).action).toBe('run');
    // A real failure still counts.
    for (const status of ['error', 'timeout', 'invalid_args'] as ToolResultStatus[]) {
      const c = call('delete_file', { path: `real-${status}` });
      guard.record(c, { ...result(c, false, 'disk full'), status });
    }
    expect(guard.check(call('delete_file', { path: 'z' })).action).toBe('block');
  });

  it('a non-zero exit code is a result, not a failure (P-146)', () => {
    const guard = createCallGuard(CONFIG);
    for (let i = 0; i < 6; i += 1) {
      // rg and findstr exit 1 when nothing matches; the tool may report that as not ok.
      const notes = outcome(guard, 'run_command', { command: `rg pattern${i}` }, false, `no matches ${i}`, { meta: { exitCode: 1 } });
      expect(notes).toEqual([]);
    }
    expect(guard.check(call('run_command', { command: 'rg another' })).action).toBe('run');
    // A command that could not run at all (no exit code) is a failure.
    for (let i = 0; i < 3; i += 1) outcome(guard, 'run_command', { command: `x${i}` }, false, 'could not start', { status: 'timeout', meta: { exitCode: null } });
    expect(guard.check(call('run_command', { command: 'y' })).action).toBe('block');
  });

  it('running the same command after a file change is new work, not a loop (ported)', () => {
    const guard = createCallGuard(CONFIG);
    const code = { command: 'python main.py' };
    guard.check(call('run_command', code));
    guard.check(call('run_command', code));
    guard.onMutation(['/ws/main.py']);
    expect(guard.check(call('run_command', code)).action).toBe('run');
    guard.check(call('run_command', code));
    expect(guard.check(call('run_command', code)).action).toBe('block');
    // No change, nothing forgotten.
    guard.onMutation([]);
    expect(guard.check(call('run_command', code)).action).toBe('block');
  });

  it('edit, run the same check, fix, run again is never blocked (ported loop test)', () => {
    const guard = createCallGuard(CONFIG);
    for (let i = 0; i < 6; i += 1) {
      guard.setIteration(i * 2);
      run(guard, 'write_file', { path: 'calc.py', content: 'x'.repeat(i + 1) }, true, 'written', { meta: { written: ['/ws/calc.py'] } });
      guard.onMutation(['/ws/calc.py']);
      guard.setIteration(i * 2 + 1);
      const verdict = guard.check(call('run_command', { command: 'python calc.py' }));
      expect(verdict.action).toBe('run');
      expect(verdict.note).toBeUndefined();
    }
    expect(guard.halt()).toBe(false);
  });

  it('a mutation invalidates repeats only for the paths it names', () => {
    const guard = createCallGuard(CONFIG);
    for (let i = 0; i < 2; i += 1) {
      guard.check(call('read_file', { path: 'src/a.ts' }));
      guard.check(call('read_file', { path: 'src/b.ts' }));
      guard.check(call('list_files', { path: 'src' }));
      guard.check(call('list_files', { path: 'docs' }));
      guard.check(call('web_fetch', { url: 'https://example.com/' }));
      guard.check(call('search_files', { query: 'unique words here', path: 'docs' }));
    }
    guard.onMutation(['/home/u/ws/src/a.ts']);
    // The changed file and the folder it is in are new work.
    expect(guard.check(call('read_file', { path: 'src/a.ts' })).action).toBe('run');
    expect(guard.check(call('list_files', { path: 'src' })).action).toBe('run');
    // Everything else is still the third identical call.
    expect(guard.check(call('read_file', { path: 'src/b.ts' })).action).toBe('block');
    expect(guard.check(call('list_files', { path: 'docs' })).action).toBe('block');
    expect(guard.check(call('web_fetch', { url: 'https://example.com/' })).action).toBe('block');
    expect(guard.check(call('search_files', { query: 'unique words here', path: 'docs' })).action).toBe('block');
  });

  it('a listing or search of the whole workspace is new work after any change', () => {
    const guard = createCallGuard(CONFIG);
    for (let i = 0; i < 2; i += 1) {
      guard.check(call('list_files', {}));
      guard.check(call('list_files', { path: '.' }));
    }
    guard.onMutation(['/ws/deep/inside/x.md']);
    expect(guard.check(call('list_files', {})).action).toBe('run');
    expect(guard.check(call('list_files', { path: '.' })).action).toBe('run');
  });
});

describe('near-duplicate searches (P-136)', () => {
  it('adds a note when a query overlaps an earlier one by more than 65 % of its words, and never blocks', () => {
    const guard = createCallGuard(CONFIG);
    expect(guard.check(call('search_files', { query: 'quarterly sales report totals' }))).toEqual({ action: 'run' });
    const similar = guard.check(call('search_files', { query: 'the quarterly sales reports total' }));
    expect(similar.action).toBe('run');
    expect(similar.note).toContain('very similar to one you already ran');
    // Half the words shared is a different question.
    expect(guard.check(call('search_files', { query: 'quarterly staff rota' })).note).toBeUndefined();
    // A different numbered thing is a different question even with the same words.
    guard.check(call('search_files', { query: 'invoice 1042 total' }));
    expect(guard.check(call('search_files', { query: 'invoice 1043 total' })).note).toBeUndefined();
    expect(guard.check(call('search_files', { query: 'total invoice 1042' })).note).toContain('very similar');
  });
});

describe('advisory tier: notes only, never a veto (P-138 to P-143; vectors from the earlier project)', () => {
  const ADVISORY_ONLY = { ...CONFIG, blockAt: 1000 };

  it('never changes a verdict: with exact-repeat blocking out of the way every call runs', () => {
    const guard = createCallGuard({ ...ADVISORY_ONLY, breakerFailures: 1000 });
    let notes = 0;
    for (let i = 0; i < 12; i += 1) {
      const c = call('delegate', { task: 'the same task' });
      expect(guard.check(c).action).toBe('run');
      notes += guard.record(c, result(c, false, 'ERR: refused')).length;
    }
    expect(notes).toBe(3);
    expect(guard.halt()).toBe(false);
  });

  it('same call, same error: notes at 3, 5 and 8, each once', () => {
    const guard = createCallGuard(CONFIG);
    const fired: number[] = [];
    for (let n = 1; n < 10; n += 1) if (outcome(guard, 'web_fetch', { u: 1 }, false, 'E').length > 0) fired.push(n);
    expect(fired).toEqual([3, 5, 8]);
  });

  it('same call, same error survives edits landing in between (the original miss)', () => {
    const guard = createCallGuard(CONFIG);
    const args = { command: 'curl http://localhost:3000/health' };
    let fired: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      // Runs every time: the edit makes the same command new work for the blocking tier.
      fired = fired.concat(run(guard, 'run_command', args, false, 'ERR: refused'));
      guard.onMutation(['/ws/fix.ts']); // an edit landed; it does not touch what this call observes
    }
    expect(fired).toHaveLength(1);
    expect(fired[0]).toContain('failed 3 times with the same error, including after your changes');
  });

  it('a changed outcome resets the run: X, Y, X is a probe seeing something change', () => {
    const guard = createCallGuard(CONFIG);
    const args = { command: 'pytest' };
    expect(outcome(guard, 'run_command', args, false, 'X')).toEqual([]);
    expect(outcome(guard, 'run_command', args, false, 'Y')).toEqual([]);
    expect(outcome(guard, 'run_command', args, false, 'X')).toEqual([]);
  });

  it('identical successes are noted later than identical errors: at 5 and 8', () => {
    const guard = createCallGuard(CONFIG);
    const args = { command: 'git status' };
    const fired: number[] = [];
    for (let n = 1; n <= 9; n += 1) if (outcome(guard, 'web_fetch', args, true, 'clean').length > 0) fired.push(n);
    expect(fired).toEqual([5, 8]);
  });

  it('different arguments never pair: two empty files are not a loop', () => {
    const guard = createCallGuard(CONFIG);
    for (let i = 0; i < 6; i += 1) expect(outcome(guard, 'read_file', { path: `${i}.py` }, true, '[file is empty]')).toEqual([]);
  });

  it('the same error from calls that never repeat: notes at 3, 5, 8, cleared by any success', () => {
    const guard = createCallGuard({ ...CONFIG, breakerFailures: 1000 });
    const error = 'invalid arguments for delegate: title: Field required';
    expect(outcome(guard, 'delegate', { plan: '# A plan x' }, false, error)).toEqual([]);
    expect(outcome(guard, 'delegate', { plan: '# A plan xy' }, false, error)).toEqual([]);
    const third = outcome(guard, 'delegate', { plan: '# A plan xyz' }, false, error);
    expect(third).toHaveLength(1);
    expect(third[0]).toContain('although you changed the arguments each time');
    expect(outcome(guard, 'delegate', { plan: '4' }, false, error)).toEqual([]);
    expect(outcome(guard, 'delegate', { plan: '5' }, false, error)[0]).toContain('The last 5 tool calls all failed with the same error');
    // Any success clears it.
    outcome(guard, 'read_file', { path: 'a' }, true, 'content');
    expect(outcome(guard, 'delegate', { plan: '6' }, false, error)).toEqual([]);
    expect(outcome(guard, 'delegate', { plan: '7' }, false, error)).toEqual([]);
    expect(outcome(guard, 'delegate', { plan: '8' }, false, error)[0]).toContain('The last 3 tool calls');
  });

  it('a different error restarts that run', () => {
    const guard = createCallGuard(CONFIG);
    expect(outcome(guard, 'read_file', { path: 'a' }, false, 'not found')).toEqual([]);
    expect(outcome(guard, 'read_file', { path: 'b' }, false, 'denied')).toEqual([]);
    expect(outcome(guard, 'read_file', { path: 'c' }, false, 'not found')).toEqual([]);
  });

  it('five different failures in a row are noted, then nine; one success clears the run; an edit does not', () => {
    const guard = createCallGuard({ ...CONFIG, breakerFailures: 1000 });
    const fired: number[] = [];
    for (let n = 1; n <= 12; n += 1) {
      const notes = outcome(guard, 'run_command', { command: `c${n}` }, false, `refused: c${n} is not allowed`);
      if (notes.some((note) => note.includes('tool calls in a row have failed'))) fired.push(n);
    }
    expect(fired).toEqual([5, 9]);

    const cleared = createCallGuard({ ...CONFIG, breakerFailures: 1000 });
    for (let i = 0; i < 4; i += 1) outcome(cleared, 'run_command', { command: `c${i}` }, false, `err ${i}`);
    outcome(cleared, 'run_command', { command: 'ls' }, true, 'a.py');
    for (let i = 0; i < 4; i += 1) expect(outcome(cleared, 'run_command', { command: `d${i}` }, false, `other ${i}`)).toEqual([]);

    const edited = createCallGuard({ ...CONFIG, breakerFailures: 1000 });
    for (let i = 0; i < 4; i += 1) {
      outcome(edited, 'run_command', { command: `c${i}` }, false, `err ${i}`);
      edited.onMutation(['/ws/a.ts']);
    }
    expect(outcome(edited, 'run_command', { command: 'c9' }, false, 'err 9')[0]).toContain('5 tool calls in a row have failed');
  });

  it('one call failing over and over is said once, by the counter that owns it', () => {
    const guard = createCallGuard(CONFIG);
    const all: string[] = [];
    for (let n = 1; n <= 9; n += 1) all.push(...outcome(guard, 'delegate', { task: 'u' }, false, 'E'));
    expect(all).toHaveLength(3);
    expect(all.every((note) => note.includes('with the same error, including after your changes'))).toBe(true);
  });

  it('the same result five times from command tools, however spelled and whether or not adjacent, once per turn', () => {
    const guard = createCallGuard(CONFIG);
    const fired: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      // Eleven spellings of the test command, other results in between, timings that differ every run.
      const text = i % 2 === 0 ? `1 failed, 41 passed in ${(2 + i / 100).toFixed(2)}s` : `${i} failed, 30 passed`;
      const notes = outcome(guard, 'run_command', { command: `pytest -q --maybe ${i % 11}` }, true, text, { meta: { exitCode: 1 } });
      if (notes.some((note) => note.includes('same result back'))) fired.push(i);
    }
    // The fifth occurrence of the repeated verdict is the ninth call; it is said once and never again.
    expect(fired).toEqual([8]);
    // Other tools are not tallied: two different files being empty is a coincidence.
    const reads = createCallGuard(CONFIG);
    for (let i = 0; i < 9; i += 1) expect(outcome(reads, 'read_file', { path: `f${i}` }, true, '[file is empty]')).toEqual([]);
  });

  it('eight fetches of one path or address, whatever the range or spelling, noted once', () => {
    const guard = createCallGuard(CONFIG);
    const fired: number[] = [];
    for (let n = 1; n <= 12; n += 1) {
      const notes = outcome(guard, 'read_file', { path: n % 2 === 0 ? 'src/main.ts' : './src/main.ts', startLine: n * 100 }, true, `chunk ${n}`, {
        meta: { read: ['/ws/src/main.ts'] },
      });
      if (notes.length > 0) fired.push(n);
    }
    expect(fired).toEqual([8]);
    const web = createCallGuard(CONFIG);
    let said = 0;
    for (let n = 1; n <= 9; n += 1) said += outcome(web, 'web_fetch', { url: 'https://example.com/a', page: n }, true, `page ${n}`).length;
    expect(said).toBe(1);
  });

  it('A-B-A-B alternation is noted at 3, 5 and 8 repeats and cleared by a landed edit', () => {
    const guard = createCallGuard(ADVISORY_ONLY);
    const fired: number[] = [];
    let step = 0;
    const alternate = (pairs: number): void => {
      for (let i = 0; i < pairs; i += 1) {
        step += 1;
        // Results differ every time, so only the alternation counter can speak.
        const a = outcome(guard, 'web_fetch', { url: 'https://example.com/a' }, true, `a ${step}`);
        const b = outcome(guard, 'web_fetch', { url: 'https://example.com/b', x: 1 }, true, `b ${step}`);
        if ([...a, ...b].some((note) => note.includes('alternated'))) fired.push(i + 1);
      }
    };
    alternate(4);
    expect(fired).toEqual([3]);
    guard.onMutation(['/ws/x.ts']);
    fired.length = 0;
    alternate(2);
    expect(fired).toEqual([]);
    alternate(1);
    expect(fired).toEqual([1]); // the third pair since the edit
  });

  it('work that alternates between different things is not a cycle', () => {
    const guard = createCallGuard(ADVISORY_ONLY);
    for (let i = 0; i < 8; i += 1) {
      expect(outcome(guard, 'read_file', { path: `f${i}.ts` }, true, `content ${i}`)).toEqual([]);
      expect(outcome(guard, 'edit_file', { path: `f${i}.ts`, oldText: 'a' }, true, `edited ${i}`)).toEqual([]);
    }
  });

  it('bookkeeping tools neither count nor reset anything (P-145)', () => {
    const guard = createCallGuard(CONFIG);
    // They are never repeats themselves.
    for (let i = 0; i < 9; i += 1) {
      const c = call('manage_todos', { items: [] });
      expect(guard.check(c)).toEqual({ action: 'run' });
      expect(guard.record(c, result(c, true, 'same list'))).toEqual([]);
      const n = call('notes', {});
      expect(guard.check(n)).toEqual({ action: 'run' });
      expect(guard.record(n, result(n, false, 'nothing changed'))).toEqual([]);
    }
    // And a list update between two identical failures does not launder the run or count as the success that clears it.
    const fired: number[] = [];
    for (let n = 1; n <= 5; n += 1) {
      if (outcome(guard, 'web_fetch', { url: 'u' }, false, 'E').length > 0) fired.push(n);
      const todo = call('manage_todos', { items: [{ text: `step ${n}` }] });
      guard.check(todo);
      guard.record(todo, result(todo, true, 'OK: saved'));
    }
    expect(fired).toEqual([3, 5]);
  });

  it('hands each note out twice at most: from record, and once more through advisories() for the step note', () => {
    const guard = createCallGuard(CONFIG);
    expect(guard.advisories()).toEqual([]);
    let returned: string[] = [];
    for (let n = 1; n <= 3; n += 1) returned = outcome(guard, 'web_fetch', { url: 'u' }, false, 'E');
    expect(returned).toHaveLength(1);
    expect(guard.advisories()).toEqual(returned);
    expect(guard.advisories()).toEqual([]);
  });
});

describe('guard state survives rounds (P-126)', () => {
  it('serialises to plain JSON and continues from it', () => {
    const guard = createCallGuard(CONFIG);
    guard.setIteration(3);
    const args = { command: 'npm test' };
    guard.check(call('run_command', args));
    guard.check(call('run_command', args));
    for (let i = 0; i < 2; i += 1) outcome(guard, 'web_fetch', { url: 'u' }, false, 'E');
    const saved = JSON.parse(JSON.stringify(guard.serialize())) as unknown;

    const resumed = createCallGuard(CONFIG, saved);
    expect(resumed.check(call('run_command', args)).action).toBe('block');
    expect(outcome(resumed, 'web_fetch', { url: 'u' }, false, 'E')).toHaveLength(1);
    // The saved copy is a snapshot: later changes to the guard do not reach into it.
    expect(JSON.stringify(saved)).toBe(JSON.stringify(JSON.parse(JSON.stringify(saved))));
    expect(createCallGuard(CONFIG, saved).check(call('run_command', args)).action).toBe('block');
  });

  it('starts afresh from saved state it cannot trust, and a fresh guard blocks nothing', () => {
    for (const bad of [null, 'text', 42, [], { counts: 'no' }, { iteration: 'x' }, { ...(createCallGuard(CONFIG).serialize() as object), blockIterations: ['a'] }]) {
      const guard = createCallGuard(CONFIG, bad);
      expect(guard.check(call('run_command', { command: 'x' }))).toEqual({ action: 'run' });
      expect(guard.halt()).toBe(false);
    }
  });
});

describe('a result that left the model\u2019s view, a read that was never run, a command that may have changed anything (P-126 to P-129, P-134, P-148)', () => {
  /** Check, record, and hand back the call so its result can be evicted. */
  const ran = (guard: Guard, name: string, args: unknown, extra: Partial<ExecutedCall> = {}): PendingCall => {
    const c = call(name, args);
    const verdict = guard.check(c);
    if (verdict.action !== 'run') throw new Error(`expected ${name} to run, got ${verdict.action}: ${verdict.text ?? ''}`);
    guard.record(c, result(c, true, 'content', extra));
    return c;
  };

  it('forgets a call of any tool once its result has been stubbed out: read, evicted, read, evicted, read all run', () => {
    for (const [name, args] of [
      ['read_file', { path: 'a.txt' }],
      ['list_files', { path: 'docs' }],
      ['web_fetch', { url: 'https://example.test/a' }],
      ['run_command', { command: 'cat big.log' }],
      ['search_files', { query: 'invoice' }],
    ] as const) {
      const guard = createCallGuard(CONFIG);
      for (let round = 0; round < 5; round += 1) {
        const c = ran(guard, name, args);
        // Retention replaced the result with a placeholder that says to ask again for the exact text.
        guard.markEvicted([c.id]);
      }
      expect(guard.check(call(name, args)).action, name).toBe('run');
    }
  });

  it('still blocks the third identical call while the copy is in view, and when only an older copy was stubbed', () => {
    const guard = createCallGuard(CONFIG);
    const first = ran(guard, 'read_file', { path: 'a.txt' });
    ran(guard, 'read_file', { path: 'a.txt' });
    // The older copy went; the newer one is still in front of the model.
    guard.markEvicted([first.id]);
    expect(guard.check(call('read_file', { path: 'a.txt' })).action).toBe('block');
  });

  it('does not count a read the read tracker answered instead of running it', () => {
    const guard = createCallGuard(CONFIG);
    const args = { path: 'a.txt' };
    ran(guard, 'read_file', args);
    // The immediate re-read is answered by the tracker: "asking for exactly this again will read the file once more".
    const skipped = call('read_file', args);
    expect(guard.check(skipped).action).toBe('run');
    guard.record(skipped, result(skipped, false, 'NOT DONE: this file has not changed since you read it', { status: 'skipped' }));
    // The model does exactly that. It is the second read that runs, not a third identical call.
    expect(guard.check(call('read_file', args)).action).toBe('run');
    // A skip of another tool (nobody answered an approval) is not uncounted.
    const other = createCallGuard(CONFIG);
    const cmd = { command: 'ls' };
    ran(other, 'run_command', cmd, { meta: { exitCode: 0 } });
    const unanswered = call('run_command', cmd);
    other.check(unanswered);
    other.record(unanswered, result(unanswered, false, 'NOT DONE: nobody answered', { status: 'skipped' }));
    expect(other.check(call('run_command', cmd)).action).toBe('block');
  });

  it('edit through the shell, run the tests, edit through the shell, run the tests: never a repeat', () => {
    const guard = createCallGuard(CONFIG);
    const test = { command: 'npm test' };
    const shell = (args: unknown): void => {
      const c = ran(guard, 'run_command', args, { meta: { exitCode: 0 } });
      guard.onUnknownMutation(c);
    };
    for (let round = 0; round < 6; round += 1) {
      shell(test);
      shell({ command: `sed -i s/a/b${round}/ x.ts` });
    }
    expect(guard.check(call('run_command', test)).action).toBe('run');
  });

  it('a command makes an identical search, listing or read new work again, but not a fetch of a web address', () => {
    const guard = createCallGuard(CONFIG);
    ran(guard, 'search_files', { query: 'TODO' });
    ran(guard, 'list_files', { path: 'src' });
    ran(guard, 'read_file', { path: 'src/x.ts' });
    ran(guard, 'read_file', { path: 'src/x.ts' });
    ran(guard, 'web_fetch', { url: 'https://example.test/a' });
    ran(guard, 'web_fetch', { url: 'https://example.test/a' });
    const cmd = ran(guard, 'run_command', { command: 'sed -i s/TODO/DONE/ src/x.ts' }, { meta: { exitCode: 0 } });
    guard.onUnknownMutation(cmd);
    // Not answered from the stale result that is "already in your context".
    expect(guard.check(call('search_files', { query: 'TODO' })).action).toBe('run');
    expect(guard.check(call('list_files', { path: 'src' })).action).toBe('run');
    expect(guard.check(call('read_file', { path: 'src/x.ts' })).action).toBe('run');
    expect(guard.check(call('web_fetch', { url: 'https://example.test/a' })).action).toBe('block');
  });

  it('one command sent again and again with nothing else in between is still an exact repeat', () => {
    const guard = createCallGuard(CONFIG);
    const args = { command: 'npm test' };
    for (let i = 0; i < 2; i += 1) guard.onUnknownMutation(ran(guard, 'run_command', args, { meta: { exitCode: 1 } }));
    expect(guard.check(call('run_command', args)).action).toBe('block');
  });
});
