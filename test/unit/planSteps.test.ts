import { describe, expect, it } from 'vitest';
import { parsePlanSteps, planAsTodo, planStepBudget, syncPlanFromTodo } from '../../src/agent-host/loop/plan';

describe('P-238 parsePlanSteps reads the strict format', () => {
  it('reads a numbered list into pending steps', () => {
    expect(parsePlanSteps('Here is the plan:\n\n1. Collect the invoices\n2. **Add up** the totals\n3) Write the summary\n\nShall I start?')).toEqual([
      { n: 1, text: 'Collect the invoices', status: 'pending' },
      { n: 2, text: 'Add up the totals', status: 'pending' },
      { n: 3, text: 'Write the summary', status: 'pending' },
    ]);
  });

  it('reads nothing from prose, bullets, or a list that does not start at 1', () => {
    expect(parsePlanSteps('I think we should look at the 2024 numbers first.')).toEqual([]);
    expect(parsePlanSteps('- first\n- second')).toEqual([]);
    expect(parsePlanSteps('3. third\n4. fourth')).toEqual([]);
    expect(parsePlanSteps('')).toEqual([]);
  });

  it('stops at a gap in the numbering or a second list, and ignores indented detail', () => {
    expect(parsePlanSteps('1. one\n2. two\n4. four').map((s) => s.n)).toEqual([1, 2]);
    expect(parsePlanSteps('1. one\n   - detail\n      1. nested detail\n2. two\n\nNotes:\n1. unrelated').map((s) => s.text)).toEqual(['one', 'two']);
  });

  it('caps the number of steps', () => {
    const many = Array.from({ length: 80 }, (_, i) => `${i + 1}. step`).join('\n');
    expect(parsePlanSteps(many)).toHaveLength(50);
  });
});

describe('P-067 step budget with an approved plan', () => {
  it('is the base, or open steps x 3 + 8 when that is more', () => {
    expect(planStepBudget(50, 0)).toBe(50);
    expect(planStepBudget(50, 5)).toBe(50);
    expect(planStepBudget(50, 20)).toBe(68);
    expect(planStepBudget(10, 4)).toBe(20);
  });
});

describe('plan steps follow the task list', () => {
  it('turns steps into task-list items and reads their status back', () => {
    const steps = parsePlanSteps('1. one\n2. two');
    const todo = planAsTodo(steps);
    expect(todo).toEqual([
      { id: 'plan-1', text: 'one', status: 'pending' },
      { id: 'plan-2', text: 'two', status: 'pending' },
    ]);
    expect(syncPlanFromTodo(steps, todo)).toBe(steps);
    const updated = syncPlanFromTodo(steps, [{ ...todo[0]!, status: 'done' }, todo[1]!, { id: 'extra', text: 'x', status: 'done' }]);
    expect(updated.map((s) => s.status)).toEqual(['done', 'pending']);
  });
});
