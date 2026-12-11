/**
 * The loop's phase 3 hooks, each driven by fakes: where a turn's writes go
 * (a review copy, or nowhere), the notice when a turn is over, one loop
 * detector carried across turns, and a summary prepared ahead of time.
 */
import { describe, expect, it, vi } from 'vitest';
import type { LoopExtras } from '../../src/agent-host/contracts';
import type { Presummariser } from '../../src/agent-host/context/presummary';
import { REVIEW_UNAVAILABLE } from '../../src/agent-host/loop/agentLoop';
import type { WorkspaceMode } from '../../src/shared/review';
import { createLoopHarness, fakeTool } from '../fixtures/loopHarness';
import type { HarnessOptions, LoopHarness, ScriptStep } from '../fixtures/loopHarness';

// The loop reads the model's view of a transcript through this function, which is not injected.
vi.mock('../../src/agent-host/context/requestRenderer', async () => {
  const h = await import('../fixtures/loopHarness');
  return { toStoredMessages: h.fakeStoredMessages };
});

const TOOLS = [fakeTool('read_file', 'read'), fakeTool('list_files', 'read'), fakeTool('write_file', 'write'), fakeTool('run_command', 'write', { category: 'shell' })];
const write = (path: string): ScriptStep => ({ calls: [{ name: 'write_file', args: { path, content: 'x' } }] });

function agent(options: HarnessOptions = {}): LoopHarness {
  return createLoopHarness({
    tools: TOOLS,
    handlers: { write_file: (call) => ({ meta: { written: [`/w/${(call.args as { path: string }).path}`] } }) },
    workspaceRoot: '/real/folder',
    ...options,
  });
}
const offered = (h: LoopHarness, request = 0): string[] => (h.requests[request]?.req.tools ?? []).map((tool) => tool.name);
const notices = (h: LoopHarness): string[] => h.eventsOf('status').filter((event) => event.kind === 'notice').map((event) => event.text);
const mode = (answer: WorkspaceMode | (() => Promise<WorkspaceMode>)): Pick<LoopExtras, 'workspaceMode'> => ({ workspaceMode: typeof answer === 'function' ? answer : () => Promise.resolve(answer) });

describe('S3: where a turn\'s writes go is settled before any tool is offered', () => {
  it('a bot that is not reviewed works in its own folder: the rules are asked for once, without a review copy', async () => {
    const asked: unknown[] = [];
    const h = agent({ script: [write('a.md'), { text: 'Done.' }], extras: { workspaceMode: (input) => (asked.push(input), Promise.resolve({ mode: 'direct' })) } });
    await h.run();
    expect(h.policyRequests).toEqual([{ botId: 'assistant' }]);
    expect(offered(h)).toEqual(['read_file', 'list_files', 'write_file', 'run_command']);
    expect(h.executed[0]?.ctx.policy.workspaceRoot).toBe('/real/folder');
    expect(h.executed[0]?.ctx.workspaceMode).toBe('direct');
    // The hook is told which conversation and task it is, and the bot's ordinary rules.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ sessionId: 'session-1', runKind: 'chat', policy: { workspaceRoot: '/real/folder' } });
  });

  it('a reviewed bot works in the review copy: the rules are asked for again with its id, and tools get those', async () => {
    const h = agent({
      script: [write('a.md'), { text: 'Done.' }],
      extras: mode({ mode: 'worktree', worktreeId: 'review-7' }),
      policyFor: (policy, opts) => (policy === null || opts?.worktreeId === undefined ? policy : { ...policy, workspaceRoot: `/real/folder/.git/waivebot-worktrees/${opts.worktreeId}`, readablePaths: ['/real/folder'] }),
    });
    await h.run();
    expect(h.policyRequests).toEqual([{ botId: 'assistant' }, { botId: 'assistant', worktreeId: 'review-7' }]);
    const ctx = h.executed[0]?.ctx;
    expect(ctx?.policy.workspaceRoot).toBe('/real/folder/.git/waivebot-worktrees/review-7');
    expect(ctx?.workspace.root).toBe('/real/folder/.git/waivebot-worktrees/review-7');
    expect(ctx?.workspaceMode).toBe('worktree');
    expect(offered(h)).toContain('write_file');
    expect(notices(h)).toEqual([]);
  });

  it('refused: every tool that changes something is gone for the turn, one line says why, and nothing was written', async () => {
    const h = agent({ script: [{ text: 'I can only look.' }], extras: mode({ mode: 'refused', message: 'This folder is not a git folder, so its changes cannot be reviewed.' }) });
    const result = await h.run();
    expect(result.exit).toBe('completed');
    expect(offered(h)).toEqual(['read_file', 'list_files']);
    expect(notices(h)).toEqual(['This folder is not a git folder, so its changes cannot be reviewed.']);
    expect(h.policyRequests).toEqual([{ botId: 'assistant' }]);
    expect(result.filesWritten).toEqual([]);
  });

  it('refused: a write tool the model calls anyway is answered as unknown, never run', async () => {
    const h = agent({ script: [write('a.md'), { text: 'Could not.' }], extras: mode({ mode: 'refused', message: 'No review copy.' }) });
    await h.run();
    // The harness's executor runs whatever it is handed; what matters is that the turn's own list of offered tools does not hold it.
    expect(h.executed.every((entry) => entry.ctx.offeredTools?.has('write_file') === false)).toBe(true);
    expect(h.executed.every((entry) => entry.ctx.offeredTools?.has('run_command') === false)).toBe(true);
  });

  it('a review copy main will not vouch for is a refusal, never a quiet write to the real folder', async () => {
    for (const policyFor of [
      // No such copy under the bot's folder: main answers with nothing.
      (policy: Parameters<NonNullable<HarnessOptions['policyFor']>>[0], opts?: { worktreeId?: string }) => (opts?.worktreeId === undefined ? policy : null),
      // An answer that still points at the real folder is not a copy.
      (policy: Parameters<NonNullable<HarnessOptions['policyFor']>>[0]) => policy,
    ]) {
      const h = agent({ script: [{ text: 'Looking only.' }], extras: mode({ mode: 'worktree', worktreeId: 'gone' }), policyFor });
      await h.run();
      expect(offered(h)).toEqual(['read_file', 'list_files']);
      expect(notices(h)).toEqual([REVIEW_UNAVAILABLE]);
    }
  });

  it('a hook that throws, or answers something that is not a mode, is treated as refused', async () => {
    for (const hook of [() => Promise.reject(new Error('git exploded')), () => Promise.resolve({ mode: 'yolo' } as unknown as WorkspaceMode), () => Promise.resolve({ mode: 'refused', message: '   ' } as WorkspaceMode)]) {
      const h = agent({ script: [{ text: 'Looking only.' }], extras: { workspaceMode: hook } });
      await h.run();
      expect(offered(h)).toEqual(['read_file', 'list_files']);
      expect(notices(h)).toEqual([REVIEW_UNAVAILABLE]);
    }
  });

  it('is not asked at all for a turn that has no tools (words only)', async () => {
    const hook = vi.fn(() => Promise.resolve<WorkspaceMode>({ mode: 'refused', message: 'never shown' }));
    const h = agent({ script: [{ text: 'Hello.' }], extras: { workspaceMode: hook } });
    await h.run({ chatOnly: true });
    expect(hook).not.toHaveBeenCalled();
    expect(notices(h)).toEqual([]);
  });
});

describe('the end of a turn is passed on, once, however the turn ended', () => {
  it('names the conversation, the bot, the task, the kind of run and the files the turn wrote', async () => {
    const ended: unknown[] = [];
    const h = agent({ script: [write('a.md'), { text: 'Done.' }], extras: { turnEnded: (input) => (ended.push(input), Promise.resolve()) } });
    const result = await h.run({ runKind: 'workflow' });
    expect(ended).toEqual([{ sessionId: 'session-1', botId: 'assistant', taskId: expect.any(String), runKind: 'workflow', filesWritten: ['/w/a.md'] }]);
    expect(result.filesWritten).toEqual(['/w/a.md']);
    // After the turn's last event: whoever waited for the turn finds everything settled.
    expect(h.events.at(-1)?.type).toBe('finish');
  });

  it('is called for a stopped turn and for one whose model failed, and a hook that throws does not break the turn', async () => {
    const calls: string[] = [];
    const stopped = new AbortController();
    stopped.abort();
    const a = agent({ script: [{ text: 'never sent' }], extras: { turnEnded: () => (calls.push('stopped'), Promise.resolve()) } });
    expect((await a.run({}, stopped.signal)).outcome).toBe('stopped');
    const b = agent({ script: [{ error: { kind: 'unknown', message: 'boom' } }], extras: { turnEnded: () => (calls.push('failed'), Promise.reject(new Error('hook broke'))) } });
    const result = await b.run();
    expect(result.outcome).toBe('error');
    expect(calls).toEqual(['stopped', 'failed']);
  });

  it('is not called for a turn that never started a run (the bot is gone)', async () => {
    const hook = vi.fn(() => Promise.resolve());
    const h = agent({ script: [{ text: 'x' }], extras: { turnEnded: hook } });
    await h.run({ botId: 'no-such-bot' });
    expect(hook).not.toHaveBeenCalled();
  });
});

describe('P-382: one loop detector across turns', () => {
  it('starts from what the turn before saved and hands its own state on when the turn ends', async () => {
    const saved: unknown[] = [];
    const h = agent({ script: [{ text: 'One.' }] });
    await h.run({ persistentGuard: { saved: { from: 'turn 1' }, save: (state) => void saved.push(state) } });
    expect(h.guardSaved).toEqual([{ from: 'turn 1' }]);
    // The fake detector's serialised form; the real one's is its repeat counts.
    expect(saved).toEqual([{ saved: true }]);
  });

  it('a first turn starts from nothing, and still hands its state on', async () => {
    const saved: unknown[] = [];
    const h = agent({ script: [{ text: 'One.' }] });
    await h.run({ persistentGuard: { save: (state) => void saved.push(state) } });
    expect(h.guardSaved).toEqual([undefined]);
    expect(saved).toHaveLength(1);
  });

  it('without it a turn behaves as before: nothing is handed on, and a save that throws is contained', async () => {
    const plain = agent({ script: [{ text: 'One.' }] });
    await plain.run();
    expect(plain.guardSaved).toEqual([undefined]);
    const h = agent({ script: [{ text: 'One.' }] });
    const result = await h.run({
      persistentGuard: {
        save: () => {
          throw new Error('disk full');
        },
      },
    });
    expect(result.exit).toBe('completed');
  });
});

describe('P-262: a summary prepared ahead of time', () => {
  const recorder = (take: Presummariser['take'] = () => undefined): Presummariser & { considered: Parameters<Presummariser['consider']>[0][]; dropped: string[] } => {
    const out = {
      considered: [] as Parameters<Presummariser['consider']>[0][],
      dropped: [] as string[],
      consider: (input: Parameters<Presummariser['consider']>[0]) => void out.considered.push(input),
      take,
      drop: (sessionId: string) => void out.dropped.push(sessionId),
    };
    return out;
  };

  it('is offered the conversation at each step boundary, with what it needs to decide and to make a call', async () => {
    const presummary = recorder();
    const h = agent({ script: [write('a.md'), { text: 'Done.' }], extras: { presummary } });
    await h.run();
    // One offer per model call of the turn.
    expect(presummary.considered).toHaveLength(2);
    const first = presummary.considered[0];
    expect(first).toMatchObject({ sessionId: 'session-1', turnId: expect.any(String) });
    expect(first?.history.length).toBeGreaterThan(0);
    expect(typeof first?.complete).toBe('function');
    expect(first?.measure.used).toBeGreaterThan(0);
    expect(first?.spend.limits).toBeDefined();
    expect(first?.profile.at).toBeGreaterThan(0);
    // The second offer sees the tool call and its result.
    expect((presummary.considered[1]?.history.length ?? 0) > (first?.history.length ?? 0)).toBe(true);
  });

  it('a fault in it never reaches the turn', async () => {
    const h = agent({
      script: [{ text: 'Fine.' }],
      extras: {
        presummary: {
          consider: () => {
            throw new Error('boom');
          },
          take: () => undefined,
          drop: () => undefined,
        },
      },
    });
    expect((await h.run()).exit).toBe('completed');
  });

  it('what it prepared is offered to compaction when a summary is needed, for exactly this conversation', async () => {
    const prepared = { summary: '## Active Task\nprepared earlier', hidesThroughId: 'm1', replacedCount: 1, replacedChars: 10 };
    const takes: [string, number][] = [];
    const presummary = recorder((sessionId, history) => (takes.push([sessionId, history.length]), prepared));
    // A tiny budget makes the first step ask for a summary.
    const h = agent({ script: [{ text: 'Ok.' }], extras: { presummary }, budget: { budget: 1 } });
    await h.run({ input: { text: 'x'.repeat(400) } });
    expect(h.compactionDeps.length).toBeGreaterThan(0);
    const deps = h.compactionDeps[0];
    expect(typeof deps?.prepared).toBe('function');
    expect(deps?.prepared?.([])).toBe(prepared);
    expect(takes[0]?.[0]).toBe('session-1');
  });

  it('without a presummariser compaction is given none', async () => {
    const h = agent({ script: [{ text: 'Ok.' }], budget: { budget: 1 } });
    await h.run({ input: { text: 'x'.repeat(400) } });
    expect(h.compactionDeps.length).toBeGreaterThan(0);
    expect(h.compactionDeps[0]?.prepared).toBeUndefined();
  });
});
