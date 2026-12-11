import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createContextBudget } from '../../../src/agent-host/context/budget';
import { compactIfNeeded } from '../../../src/agent-host/context/compaction';
import { renderRequest } from '../../../src/agent-host/context/requestRenderer';
import { createRetention } from '../../../src/agent-host/context/retention';
import { buildSystemPrompt } from '../../../src/agent-host/context/systemPrompt';
import type { AnyToolSpec } from '../../../src/agent-host/contracts';
import { LOCAL_PROFILE, STANDARD_PROFILE } from '../../../src/agent-host/profile';
import { createToolExecutor } from '../../../src/agent-host/tools/executor';
import { createConcurrencyGate, createRateLimiter } from '../../../src/agent-host/tools/guardrails';
import { createToolRegistry } from '../../../src/agent-host/tools/registry';
import { estimateMessageTokens, estimateTextTokens, estimateToolsTokens, scaleUp } from '../../../src/providers/tokens';
import { MIN_LOCAL_CONTEXT } from '../../../src/shared/settings';
import { createLoopHarness } from '../../fixtures/loopHarness';
import type { ScriptStep } from '../../fixtures/loopHarness';

/**
 * The only proof available in this build environment that the local
 * profile's numbers hold together: a long scripted task with large tool
 * output, run through the real budget, retention, renderer, compaction,
 * system prompt, registry rules and executor caps on the smallest window the
 * profile is meant for. No request may be larger than the window can take.
 *
 * It says nothing about how a real small model behaves with these values.
 */

const WINDOW = MIN_LOCAL_CONTEXT;
const STEPS = 30;

const big = (label: string, chars: number): string => {
  const line = `${label}: the quick brown fox jumps over the lazy dog, invoice 12345, total 678.90\n`;
  return line.repeat(Math.ceil(chars / line.length)).slice(0, chars);
};

function tool(name: string, effect: 'read' | 'write', extra: Partial<AnyToolSpec>): AnyToolSpec {
  return {
    name,
    description: `${name}: a long description that explains in several sentences when to use this tool, which arguments it takes and what comes back, as the real tools do. `.repeat(3),
    shortDescription: `${name}: short description.`,
    category: 'files',
    effect,
    schema: z.object({ path: z.string().describe('A path inside the workspace.'), note: z.string().optional().describe('An optional note.') }),
    timeoutMs: 1000,
    maxInputBytes: 100_000,
    maxOutputBytes: 1_000_000,
    network: 'none',
    run: () => Promise.resolve({ ok: true, modelText: 'ok', summary: name }),
    ...extra,
  };
}

function scenario(seed: number) {
  // A small deterministic generator, so each case is a different mix of output sizes and can be re-run.
  let state = seed;
  const next = (): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const names = ['read_file', 'list_files', 'search_files', 'write_file', 'edit_file', 'delete_file', 'run_command', 'web_fetch', 'manage_todos', 'notes', 'remember', 'memory_search', 'watch_page', 'delegate'];
  const specs = names.map((name) =>
    tool(name, name === 'read_file' || name === 'list_files' || name === 'search_files' || name === 'web_fetch' ? 'read' : 'write', {
      ...(name === 'read_file' ? { contentKind: 'own-file' as const } : name === 'web_fetch' ? { contentKind: 'external' as const } : {}),
      run: (args: unknown) => {
        const path = (args as { path: string }).path;
        // Mostly large: a file of tens of thousands of characters, a long listing, a page.
        const chars = 2000 + Math.floor(next() * 58_000);
        return Promise.resolve({ ok: true, modelText: big(`${name} ${path}`, chars), summary: `${name} ${path}` });
      },
    }),
  );
  const registry = createToolRegistry();
  for (const spec of specs) registry.register(spec);
  const executor = createToolExecutor({
    registry,
    rateLimiter: createRateLimiter(() => Date.now()),
    gate: createConcurrencyGate(STANDARD_PROFILE.toolSlots),
    spill: {
      spill: (_owner, label, text) => Promise.resolve({ path: `/nonexistent-scratch/${label}.txt`, lines: text.split('\n').length, bytes: text.length }),
      preview: (text, ref) => `${text.slice(0, 1500)}\n[... the rest is in ${ref.path} ...]`,
      isSpillPath: () => false,
      prune: () => Promise.resolve(),
    },
    // The executor is built once with the standard profile, as in the app; the turn states its own limits per call.
    profile: STANDARD_PROFILE,
    log: () => undefined,
  });

  const budget = createContextBudget({ window: WINDOW, thinking: true, windowSource: 'measured' }, STANDARD_PROFILE.reply);
  const offered = ['read_file', 'search_files', 'web_fetch', 'list_files'];
  const stepFor = (index: number): ScriptStep => {
    const name = offered[Math.floor(next() * offered.length)] ?? 'read_file';
    return {
      text: next() < 0.3 ? `Looking at part ${index}. `.repeat(1 + Math.floor(next() * 20)) : '',
      calls: [{ name, args: { path: `folder/file-${index}.txt`, note: 'n'.repeat(Math.floor(next() * 300)) } }],
      usage: { input: 0, output: 50 },
    };
  };
  let modelSteps = 0;
  const h = createLoopHarness({
    tools: specs,
    local: true,
    settings: { bots: [{ id: 'assistant', name: 'Assistant', tools: names }] },
    extras: { wantsLocalProfile: () => true },
    context: {
      budgetFor: () => Promise.resolve(budget),
      renderRequest,
      createRetention,
      compaction: compactIfNeeded,
      systemPrompt: buildSystemPrompt,
      tokens: { estimateTextTokens, estimateMessageTokens, estimateToolsTokens, scaleUp },
    },
    script: Array.from({ length: 200 }, () => (req: { tools?: unknown; messages: unknown[] }): ScriptStep => {
      // A request without tools is the summary of older steps (or the last word): answer it in words.
      if (req.tools === undefined) return { text: 'Summary: files were read and nothing was changed. Next: keep reading.', usage: { input: 0, output: 30 } };
      modelSteps += 1;
      if (modelSteps > STEPS) return { text: 'All parts were looked at.' };
      return stepFor(modelSteps);
    }),
  });
  h.deps.executor = executor;
  h.deps.registry = registry;
  h.deps.services.memory.promptSlice = (_scope, chars) => Promise.resolve(big('memory', 5000).slice(0, chars));
  return { h, budget, steps: () => modelSteps };
}

describe('P-339 the local profile on a 16,384-token window', () => {
  it.each([1, 7, 42, 1234, 99_991])('no request of a 30-step task with large tool output outgrows the window (case %i)', async (seed) => {
    const { h, steps } = scenario(seed);
    const result = await h.run({ input: { text: `Please go through all the files and tell me what is in them. ${big('request', 1500)}` } });

    // The task really ran its thirty steps and ended by itself, not by overflowing.
    expect(steps()).toBeGreaterThan(STEPS);
    expect(result.exit).toBe('completed');
    expect(h.eventsOf('error')).toEqual([]);

    const reply = LOCAL_PROFILE.reply;
    const reserve = Math.min(Math.max(Math.floor(WINDOW / 4), reply.reserveMin), reply.reserveMax);
    let withTools = 0;
    let largest = 0;
    for (const { req } of h.requests) {
      const size = estimateMessageTokens(req.messages) + estimateToolsTokens(req.tools ?? []) + reply.templateOverhead;
      largest = Math.max(largest, size);
      // The prompt leaves the reply its reserve, and prompt plus the reply limit asked for is never more than the window.
      expect(size).toBeLessThanOrEqual(WINDOW - reserve);
      expect(size + (req.maxOutputTokens ?? 0)).toBeLessThanOrEqual(WINDOW);
      if (req.tools !== undefined) {
        withTools += 1;
        expect(req.tools.length).toBeLessThanOrEqual(LOCAL_PROFILE.tools.maxOffered ?? 0);
        // Instructions and tool descriptions together stay inside their share.
        const fixed = estimateMessageTokens(req.messages.filter((m) => m.role === 'system')) + estimateToolsTokens(req.tools);
        expect(fixed).toBeLessThanOrEqual(WINDOW * (LOCAL_PROFILE.tools.overheadShare ?? 1));
      }
    }
    expect(withTools).toBeGreaterThan(STEPS);
    // The window was really under pressure: the test would prove nothing on a conversation that never filled up.
    expect(largest).toBeGreaterThan(WINDOW * 0.5);
    // One result is never larger than the profile allows, whatever the tool returned.
    for (const record of h.recordsOf()) {
      if (record.kind === 'tool') expect(record.modelText.length).toBeLessThanOrEqual(LOCAL_PROFILE.results.contentCapChars + 600);
    }
  });

  it('three turns in one conversation still fit, with the earlier turns stubbed or summarised', async () => {
    const { h } = scenario(5);
    // Ten steps per turn: the script counts steps across turns, so the last turn ends the task.
    let turnSteps = 0;
    const base = h.deps.completion;
    h.deps.completion = (plan, req, signal, options) => {
      if (req.tools !== undefined) turnSteps += 1;
      if (req.tools !== undefined && turnSteps % 11 === 0) {
        return (async function* () {
          yield { type: 'start' as const, turnId: 's', provider: 'local', model: 'test-model' };
          yield { type: 'text-delta' as const, text: 'That part is done.' };
          yield { type: 'finish' as const, reason: 'stop' as const };
        })();
      }
      return base(plan, req, signal, options);
    };
    const sent: { size: number; max: number }[] = [];
    for (const turnId of ['turn-1', 'turn-2', 'turn-3']) {
      const before = h.requests.length;
      const result = await h.run({ turnId, input: { text: `Next part please (${turnId}).` } });
      expect(result.exit).toBe('completed');
      for (const { req } of h.requests.slice(before)) {
        sent.push({ size: estimateMessageTokens(req.messages) + estimateToolsTokens(req.tools ?? []) + LOCAL_PROFILE.reply.templateOverhead, max: req.maxOutputTokens ?? 0 });
      }
    }
    expect(sent.length).toBeGreaterThanOrEqual(30);
    for (const { size, max } of sent) expect(size + max).toBeLessThanOrEqual(WINDOW);
  });

  it('the same task on the standard profile numbers does not fit: the local values are what makes it work', async () => {
    const { h } = scenario(42);
    h.deps.extras = { wantsLocalProfile: () => false };
    const result = await h.run({ input: { text: 'Please go through all the files and tell me what is in them.' } });
    const reserve = Math.min(Math.max(Math.floor(WINDOW / 4), STANDARD_PROFILE.reply.reserveMin), STANDARD_PROFILE.reply.reserveMax);
    const sizes = h.requests.map(({ req }) => estimateMessageTokens(req.messages) + estimateToolsTokens(req.tools ?? []) + STANDARD_PROFILE.reply.templateOverhead);
    const fits = result.exit === 'completed' && sizes.every((size) => size <= WINDOW - reserve) && h.requests.some((r) => r.req.tools !== undefined);
    expect(fits).toBe(false);
  });
});
