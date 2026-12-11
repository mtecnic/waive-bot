import { describe, expect, it, vi } from 'vitest';
import { createLoopHarness, fakeTool } from '../../fixtures/loopHarness';
import type { SandboxPolicy } from '../../../src/shared/sandbox';

vi.mock('../../../src/agent-host/context/requestRenderer', async () => {
  const h = await import('../../fixtures/loopHarness');
  return { toStoredMessages: h.fakeStoredMessages };
});

/**
 * What the agent loop itself does for a turn that is work on a goal: the
 * extra ceilings, the narrowed rules and the bot's notes kept out. The goal
 * service only sets these; the loop is what holds to them.
 */

const TOOLS = [fakeTool('read_file', 'read'), fakeTool('write_file', 'write')];
const read = { calls: [{ name: 'read_file', args: { path: 'a.txt' } }] };

describe('a turn that is work on a goal', () => {
  it('asks the goal\'s own check before every model call, after the meter, and stops when it says no', async () => {
    let asked = 0;
    const h = createLoopHarness({ tools: TOOLS, script: [read, read, { text: 'never sent' }] });
    const result = await h.run({
      runKind: 'subagent',
      goal: {
        goalId: 'g1',
        role: 'task',
        mayDelegate: false,
        check: () => {
          asked += 1;
          return asked <= 2 ? { allowed: true } : { allowed: false, limit: 'goalTokens', message: 'The goal has reached its limit.' };
        },
      },
    });
    expect(h.requests).toHaveLength(2);
    expect(asked).toBe(3);
    expect(result.exit).toBe('budget_stop');
  });

  it('the meter\'s own no comes first: the goal is not asked about a call the meter already refused', async () => {
    let asked = 0;
    const h = createLoopHarness({ tools: TOOLS, script: [{ text: 'never sent' }], meter: () => ({ allowed: false, limit: 'perTaskTokens', message: 'over' }) });
    const result = await h.run({ goal: { goalId: 'g1', role: 'task', mayDelegate: false, check: () => ((asked += 1), { allowed: true }) } });
    expect(result.exit).toBe('budget_stop');
    expect(asked).toBe(0);
    expect(h.requests).toHaveLength(0);
  });

  it('a check that throws is a no, never a yes', async () => {
    const h = createLoopHarness({ tools: TOOLS, script: [{ text: 'never sent' }] });
    const result = await h.run({
      goal: {
        goalId: 'g1',
        role: 'task',
        mayDelegate: false,
        check: () => {
          throw new Error('the goal is gone');
        },
      },
    });
    expect(result.exit).toBe('budget_stop');
    expect(h.requests).toHaveLength(0);
  });

  it('makes as many model calls as the goal allows one task, then is asked for a report without tools', async () => {
    const h = createLoopHarness({ tools: TOOLS, script: [read, read, read, { text: 'Report: three files read.' }, { text: 'not reached' }] });
    const result = await h.run({ runKind: 'subagent', goal: { goalId: 'g1', role: 'task', mayDelegate: false, steps: 3 } });
    expect(h.requests).toHaveLength(4);
    expect(h.requests[3]?.req.tools ?? []).toEqual([]);
    expect(result.exit).toBe('max_iterations_forced_summary');
    expect(result.finalText).toBe('Report: three files read.');
    // Never more than any run may make, whatever the goal's own number says.
    const capped = createLoopHarness({ tools: TOOLS, profile: (p) => ({ ...p, stepBudget: 2 }), script: [read, read, { text: 'Report.' }, { text: 'not reached' }] });
    await capped.run({ runKind: 'subagent', goal: { goalId: 'g1', role: 'task', mayDelegate: false, steps: 50 } });
    expect(capped.requests).toHaveLength(3);
  });

  it('passes its token ceiling to the meter with its own conversation, so the meter counts that conversation alone', async () => {
    const h = createLoopHarness({ tools: TOOLS, script: [{ text: 'done' }] });
    const seen: unknown[] = [];
    const check = h.deps.services.meter.check.bind(h.deps.services.meter);
    h.deps.services.meter.check = (scope) => {
      seen.push(scope);
      return check(scope);
    };
    await h.run({ sessionId: 'sub-g1-t1', runKind: 'subagent', goal: { goalId: 'g1', role: 'task', mayDelegate: false, tokenBudget: 4000 } });
    expect(seen[0]).toMatchObject({ sessionId: 'sub-g1-t1', sessionTokenBudget: 4000 });
    // A turn that is not a goal's task sends neither.
    const plain = createLoopHarness({ tools: TOOLS, script: [{ text: 'done' }] });
    const scopes: object[] = [];
    plain.deps.services.meter.check = (scope) => {
      scopes.push(scope);
      return { allowed: true };
    };
    await plain.run({});
    expect(scopes[0]).not.toHaveProperty('sessionTokenBudget');
  });

  it('works under the narrowed rules, and the tools see only those', async () => {
    const h = createLoopHarness({ tools: TOOLS, workspaceRoot: '/work/shared', script: [read, { text: 'done' }] });
    const narrowed: SandboxPolicy[] = [];
    await h.run({
      goal: { goalId: 'g1', role: 'task', mayDelegate: false },
      restrictPolicy: (policy) => {
        const next: SandboxPolicy = { ...policy, preset: 'locked', network: { mode: 'off' }, deniedPaths: [...policy.deniedPaths, '/work/shared/private'] };
        narrowed.push(next);
        return next;
      },
    });
    expect(narrowed).toHaveLength(1);
    const ctx = h.executed[0]?.ctx;
    expect(ctx?.policy.preset).toBe('locked');
    expect(ctx?.policy.deniedPaths).toContain('/work/shared/private');
    expect(ctx?.goal).toEqual({ goalId: 'g1', role: 'task', mayDelegate: false });
  });

  it('a narrowing that fails leaves the turn with no tool at all, never with the bot\'s full rules', async () => {
    const h = createLoopHarness({ tools: TOOLS, script: [{ text: 'I can only talk.' }] });
    const result = await h.run({
      goal: { goalId: 'g1', role: 'task', mayDelegate: false },
      restrictPolicy: () => {
        throw new Error('the lead has no rules');
      },
    });
    expect(result.finalText).toBe('I can only talk.');
    expect(h.requests[0]?.req.tools ?? []).toEqual([]);
    expect(String(h.requests[0]?.req.messages[0]?.content)).toContain('tools=');
    expect(String(h.requests[0]?.req.messages[0]?.content)).not.toContain('read_file');
  });

  it('keeps the bot\'s notes out of the prompt when told to, and puts them in otherwise', async () => {
    const without = createLoopHarness({ tools: TOOLS, script: [{ text: 'done' }] });
    await without.run({ goal: { goalId: 'g1', role: 'task', mayDelegate: false, noMemory: true } });
    expect(String(without.requests[0]?.req.messages[0]?.content)).not.toContain('MEMORY-SLICE');
    const withNotes = createLoopHarness({ tools: TOOLS, script: [{ text: 'done' }] });
    await withNotes.run({ goal: { goalId: 'g1', role: 'task', mayDelegate: false } });
    expect(String(withNotes.requests[0]?.req.messages[0]?.content)).toContain('MEMORY-SLICE');
  });
});
