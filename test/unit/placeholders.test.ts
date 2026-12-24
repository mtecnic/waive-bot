/**
 * Tests of modules that the phase 1b builders own, written with the
 * placeholders so that the contract was proven before the builders started.
 *
 * THE BUILDER WHO OWNS A MODULE MAY EDIT OR DELETE ITS BLOCK HERE. A block
 * marked "inert" asserts that an unbuilt part refuses rather than pretends;
 * it is expected to be deleted when the part becomes real and its own test
 * file takes over. Blocks marked "real" pin behaviour that already exists.
 */
import { describe, expect, it } from 'vitest';
import { costOf } from '../../src/agent-host/budgets/cost';
import { STANDARD_PROFILE } from '../../src/agent-host/profile';
import { createRoster } from '../../src/agent-host/roster/roster';
import { createCommandRunner, windowsSandboxRunner } from '../../src/agent-host/sandbox/runner';
import { REFUSALS, refusalText } from '../../src/agent-host/tools/refusals';
import { createToolRegistry } from '../../src/agent-host/tools/registry';
import { todoTool } from '../../src/agent-host/tools/builtin/todo';
import { mergeLearned } from '../../src/providers/compatLearning';
import { timeoutsFor } from '../../src/providers/streamWatch';
import { Settings } from '../../src/shared/settings';
import { BUILTIN_TOOL_NAMES } from '../../src/shared/tools';

describe('real: stream timeouts (providers builder)', () => {
  it('keeps the three stream timeouts as separate numbers, with a long stall for local servers', () => {
    expect(timeoutsFor({ local: true })).toEqual({ firstOutputMs: 120_000, stallMs: 600_000 });
    expect(timeoutsFor({ local: false })).toEqual({ firstOutputMs: 120_000, stallMs: 120_000 });
    expect(timeoutsFor({ local: true, timeouts: { stallMs: 45_000 } })).toEqual({ firstOutputMs: 120_000, stallMs: 45_000 });
    expect(timeoutsFor({ local: true, timeouts: { stallMs: 45_000 } }, { firstOutputMs: 50, stallMs: 60 })).toEqual({
      firstOutputMs: 50,
      stallMs: 60,
    });
    // The third number, the wall-clock cap, lives in the loop profile.
    expect(STANDARD_PROFILE.wallClockMs).toBe(900_000);
  });
});

describe('real: small pieces (fleet, providers and tools builders)', () => {
  it('prices a call: free when local, unknown without a price, cached tokens at their own rate', () => {
    const usage = { input: 1_000_000, cachedInput: 400_000, output: 100_000 };
    expect(costOf(usage, undefined, true)).toBe(0);
    expect(costOf(usage, undefined, false)).toBeUndefined();
    expect(costOf(usage, { inputPerMTok: 2, outputPerMTok: 10 }, false)).toBeCloseTo(3);
    expect(costOf(usage, { inputPerMTok: 2, cachedInputPerMTok: 0.5, outputPerMTok: 10 }, false)).toBeCloseTo(2.4);
  });

  it('reads the roster live from settings and offers a chat-only bot no tools', () => {
    let settings = Settings.parse({});
    const roster = createRoster(() => settings);
    expect(roster.list().map((b) => b.id)).toEqual(['assistant']);
    expect(roster.defaultBot().id).toBe('assistant');
    settings = Settings.parse({ bots: [{ id: 'talker', name: 'Talker', chatOnly: true, tools: ['read_file'] }] });
    expect(roster.list().map((b) => b.id)).toEqual(['assistant', 'talker']);
    const registry = { ...createToolRegistry(), names: () => ['read_file', 'write_file'] };
    expect(roster.allowedTools(roster.get('talker')!, registry)).toEqual([]);
    // A name on the allowlist that nothing implements is never offered.
    expect(roster.allowedTools({ ...roster.defaultBot(), tools: ['read_file', 'made_up_tool'] }, registry)).toEqual(['read_file']);
  });

  it('merges what was learned about a model without losing earlier lessons', () => {
    expect(mergeLearned(undefined, { drop: ['top_k'] })).toEqual({ drop: ['top_k'] });
    expect(mergeLearned({ drop: ['top_k'], thinkBoolean: true }, { drop: ['min_p', 'top_k'], maxTokensField: 'max_tokens' })).toEqual({
      drop: ['top_k', 'min_p'],
      maxTokensField: 'max_tokens',
      thinkBoolean: true,
    });
  });

  it('gives every refusal a text, and names every built-in tool once', () => {
    for (const [key, refusal] of Object.entries(REFUSALS)) {
      expect(refusal.text.length, key).toBeGreaterThan(5);
      expect(refusalText(key as keyof typeof REFUSALS)).toContain(refusal.text);
    }
    expect(new Set(BUILTIN_TOOL_NAMES).size).toBe(BUILTIN_TOOL_NAMES.length);
    // 36 through phase 2, the seven of phase 3 (test/unit/placeholders3.test.ts), and the lead bot's tool for handing out the tasks of a goal, reminders, and looking people up in the contacts.
    expect(BUILTIN_TOOL_NAMES).toHaveLength(47);
  });
});

describe('inert: parts that are not built yet refuse rather than pretend (safety, sandbox and tools builders)', () => {
  // The approvals inbox, the audit log and the sandbox policy are real now: see approvals.test.ts,
  // approvalInbox.test.ts, approvalRules.test.ts, auditLog.test.ts and sandboxPolicy.test.ts.

  it('has no sandbox policy, no command runner and no offered tool', async () => {
    const log = (): void => undefined;
    // The command runners are real now (see commandRunner.test.ts and linuxNamespaceRunner.test.ts). What stays
    // true on every platform: no runner claims a per-site network allowlist, and the Windows sandbox is an
    // interface only and says so.
    expect((await createCommandRunner({ platform: 'win32', log }).capabilities()).networkAllowlist).toBe(false);
    expect(await windowsSandboxRunner(log).capabilities()).toMatchObject({ kind: 'windows-sandbox', available: false, verifiedHere: false });
    // The tool registry and the task-list tool are real now (see toolRegistry.test.ts, todoTool.test.ts); what
    // stays true is that a registered tool is never offered to a chat-only run.
    const registry = createToolRegistry();
    registry.register(todoTool);
    expect(registry.definitions({ bot: { chatOnly: true, tools: [todoTool.name] }, chatOnly: true } as never)).toEqual([]);
  });
});
