import { describe, expect, it } from 'vitest';
import { buildStepNote, cutoffNote, NOTE_PREFIX, SUMMARY_NOTE } from '../../src/agent-host/loop/notes';

const BUDGET_WORDS = /\bstep \d+\b|\bof \d+ steps\b|steps? (?:left|remaining)|iterations?|rounds? (?:left|remaining)|budget|\blimit of \d+/i;

describe('P-102 what the per-request note holds', () => {
  it('is null when there is nothing to say, so most requests carry no note at all', () => {
    expect(buildStepNote({ advisories: [] })).toBeNull();
    expect(buildStepNote({ advisories: [''], todo: [], soloSteps: 2, surveyCalls: 3 })).toBeNull();
  });

  it('says who is speaking', () => {
    expect(buildStepNote({ advisories: ['Something to know.'] })).toMatch(new RegExp(`^${NOTE_PREFIX.replace(/[[\]]/g, '\\$&')}\n`));
  });

  it('carries the approved plan while a step of it is open, and drops it once all are done', () => {
    const open = buildStepNote({
      advisories: [],
      plan: [
        { n: 1, text: 'Collect the invoices', status: 'done' },
        { n: 2, text: 'Add up the totals', status: 'pending' },
      ],
    });
    expect(open).toContain('[x] 1. Collect the invoices');
    expect(open).toContain('[ ] 2. Add up the totals');
    expect(buildStepNote({ advisories: [], plan: [{ n: 1, text: 'Collect the invoices', status: 'done' }] })).toBeNull();
  });

  it('carries the task list with its progress, guard advisories, the interrupted note and a nudge', () => {
    const note = buildStepNote({
      advisories: ['You have fetched this page several times.'],
      todo: [
        { id: 'a', text: 'Draft the letter', status: 'done' },
        { id: 'b', text: 'Check the address', status: 'in_progress' },
      ],
      interrupted: 'Interrupted: the previous turn was cut short.',
      nudge: 'Keep working on the open items.',
    });
    expect(note).toContain('Your task list (1 of 2 done)');
    expect(note).toContain('[~] Check the address');
    expect(note).toContain('You have fetched this page several times.');
    expect(note).toContain('Interrupted: the previous turn was cut short.');
    expect(note).toContain('Keep working on the open items.');
  });
});

describe('P-147 batching and delegating advice', () => {
  it('suggests batching after five single-call steps in a row, only when calls can run together', () => {
    expect(buildStepNote({ advisories: [], soloSteps: 4, parallel: 4 })).toBeNull();
    expect(buildStepNote({ advisories: [], soloSteps: 5, parallel: 4 })).toMatch(/sent together/);
    // Sequential mode: the advice would be wrong.
    expect(buildStepNote({ advisories: [], soloSteps: 9, parallel: 1 })).toBeNull();
  });

  it('suggests delegating after twelve read calls with no edit, only when delegating is possible', () => {
    expect(buildStepNote({ advisories: [], surveyCalls: 11, canDelegate: true })).toBeNull();
    expect(buildStepNote({ advisories: [], surveyCalls: 12, canDelegate: true })).toMatch(/delegate/);
    expect(buildStepNote({ advisories: [], surveyCalls: 40, canDelegate: false })).toBeNull();
  });
});

describe('P-068 / X-43 the note never talks about budgets', () => {
  it('holds no step count, remaining budget or mention of a ceiling in any combination', () => {
    const everything = buildStepNote({
      advisories: ['Advice.'],
      nudge: 'Nudge.',
      steer: ['also do this'],
      todo: [{ id: 'a', text: 'One', status: 'pending' }],
      pinnedNotes: 'remember the client name',
      interrupted: 'Interrupted.',
      date: '2026-12-04',
      plan: [{ n: 1, text: 'One', status: 'pending' }],
      cutoff: cutoffNote(['write_file'], 1),
      soloSteps: 50,
      surveyCalls: 50,
      parallel: 4,
      canDelegate: true,
    });
    expect(everything).not.toBeNull();
    expect(everything).not.toMatch(BUDGET_WORDS);
    expect(SUMMARY_NOTE).not.toMatch(BUDGET_WORDS);
  });
});

describe('P-082 the note after a cut-off', () => {
  it('names the dropped calls and tells the model to write in parts', () => {
    const note = cutoffNote(['write_file', 'write_file', 'run_command'], 2);
    expect(note).toContain('write_file, run_command');
    expect(note).toMatch(/not run/);
    expect(note).toMatch(/smaller parts/);
    expect(note).toMatch(/2 complete read-only calls did run/);
    // The size of one reply is stated when the caller knows it, and it is not a budget of steps.
    const sized = cutoffNote(['write_file'], 0, 4096);
    expect(sized).toContain('One reply can hold about 4,096 tokens.');
    expect(sized).not.toMatch(BUDGET_WORDS);
    expect(note).not.toContain('One reply can hold');
  });
});
