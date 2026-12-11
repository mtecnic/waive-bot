import { describe, expect, it } from 'vitest';
import { createLedger, progressed, progressSignature } from '../../src/agent-host/runs/ledger';
import type { LedgerEvent } from '../../src/agent-host/contracts';

const tool = (over: Partial<Extract<LedgerEvent, { type: 'tool' }>>): LedgerEvent => ({
  type: 'tool',
  name: 'read_file',
  status: 'ok',
  ok: true,
  effect: 'read',
  summary: 'Read a.md',
  ...over,
});

describe('P-077 the ledger records what the turn did', () => {
  it('counts files read and written, commands and failures', () => {
    const ledger = createLedger();
    ledger.record(tool({ read: ['/w/a.md'] }));
    ledger.record(tool({ read: ['/w/a.md'] }));
    ledger.record(tool({ name: 'write_file', effect: 'write', written: ['/w/out.md'], summary: 'Created out.md' }));
    ledger.record(tool({ name: 'write_file', effect: 'write', written: ['/w/out.md'], summary: 'Changed out.md' }));
    ledger.record(tool({ name: 'delete_file', effect: 'write', deleted: ['/w/old.md'], summary: 'Deleted old.md' }));
    ledger.record(tool({ name: 'run_command', effect: 'write', exitCode: 1, ok: false, status: 'error', summary: 'npm test' }));
    ledger.record({ type: 'model-call', finish: 'stop', textChars: 40 });
    expect(ledger.stats()).toEqual({
      modelCalls: 1,
      toolCalls: 6,
      toolFailures: 1,
      filesRead: 1,
      filesWritten: 1,
      filesDeleted: 1,
      commandsRun: 1,
      nonZeroExits: 1,
      notRun: 0,
      textChars: 40,
    });
    expect(ledger.filesWritten()).toEqual(['/w/out.md']);
  });

  it('P-089 / P-090 does not count calls that never ran as tool calls or failures', () => {
    const ledger = createLedger();
    for (const status of ['unknown_tool', 'invalid_args', 'denied', 'skipped', 'blocked', 'cancelled', 'policy_refused', 'rate_limited'] as const) {
      ledger.record(tool({ status, ok: false }));
    }
    ledger.record(tool({ name: 'manage_todos', effect: 'write', bookkeeping: true }));
    expect(ledger.stats()).toMatchObject({ toolCalls: 0, toolFailures: 0, notRun: 6 });
  });

  it('does not count a failed write as a file written', () => {
    const ledger = createLedger();
    ledger.record(tool({ name: 'write_file', effect: 'write', ok: false, status: 'error', written: ['/w/out.md'] }));
    expect(ledger.stats().filesWritten).toBe(0);
    expect(ledger.progressedSince(0)).toBe(false);
  });
});

describe('P-066 / X-40 progress is a pure predicate; reads never count', () => {
  it('is false after any amount of reading, searching and bookkeeping', () => {
    const ledger = createLedger();
    const before = progressSignature(ledger, undefined, undefined);
    for (let i = 0; i < 40; i += 1) ledger.record(tool({ read: [`/w/${i}.md`] }));
    ledger.record(tool({ name: 'search_files', effect: 'read', summary: 'Searched' }));
    ledger.record(tool({ name: 'notes', effect: 'write', bookkeeping: true, written: [] }));
    ledger.record(tool({ name: 'run_command', effect: 'write', exitCode: 0, summary: 'ls' }));
    ledger.record({ type: 'model-call', finish: 'stop', textChars: 10_000 });
    expect(progressed(ledger, before, progressSignature(ledger, undefined, undefined))).toBe(false);
  });

  it('is true when a file changed, a task-list item was finished, or a plan step was finished', () => {
    const ledger = createLedger();
    const before = progressSignature(ledger, [{ id: 'a', text: 'A', status: 'pending' }], [{ n: 1, text: 'One', status: 'pending' }]);
    expect(progressed(ledger, before, progressSignature(ledger, [{ id: 'a', text: 'A', status: 'done' }], undefined))).toBe(true);
    expect(progressed(ledger, before, progressSignature(ledger, undefined, [{ n: 1, text: 'One', status: 'done' }]))).toBe(true);
    expect(progressed(ledger, before, progressSignature(ledger, [{ id: 'a', text: 'A', status: 'in_progress' }], undefined))).toBe(false);
    ledger.record(tool({ name: 'write_file', effect: 'write', written: ['/w/out.md'] }));
    expect(progressed(ledger, before, progressSignature(ledger, undefined, undefined))).toBe(true);
    // Measured from a later point, the same write is no longer news.
    const later = progressSignature(ledger, undefined, undefined);
    ledger.record(tool({ read: ['/w/out.md'] }));
    expect(progressed(ledger, later, progressSignature(ledger, undefined, undefined))).toBe(false);
  });
});

describe('P-075 a report written from the ledger', () => {
  it('names what was changed, how much ran and what is still open', () => {
    const ledger = createLedger();
    ledger.record(tool({ read: ['/w/a.md'] }));
    ledger.record(tool({ name: 'write_file', effect: 'write', written: ['/w/reports/out.md'], summary: 'Created reports/out.md' }));
    ledger.record(tool({ name: 'run_command', effect: 'write', exitCode: 2, ok: false, status: 'error', summary: 'Ran the checker' }));
    const report = ledger.report('This task was paused before it was finished.', { done: 1, total: 3 });
    expect(report.split('\n')[0]).toBe('This task was paused before it was finished.');
    expect(report).toContain('Changed 1 file: out.md');
    expect(report).toContain('Ran 1 command');
    expect(report).toContain('Read 1 file');
    expect(report).toContain('- Ran the checker (failed)');
    expect(report).toContain('Task list: 1 of 3 done');
  });

  it('is never empty, even when nothing ran', () => {
    const report = createLedger().report('The model stopped answering.');
    expect(report).toContain('The model stopped answering.');
    expect(report).toContain('No action was taken.');
  });
});
