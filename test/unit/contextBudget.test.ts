import { afterEach, describe, expect, it, vi } from 'vitest';

// The estimator belongs to the provider layer. Here it is a plain 1 token per 4 characters, so the arithmetic under test is exact.
vi.mock('../../src/providers/tokens', () => {
  const text = (s: string): number => Math.ceil(s.length / 4);
  return {
    // The real figure: the profile takes it from this module.
    CHARS_PER_TOKEN: 3,
    estimateTextTokens: text,
    scaleUp: (estimate: number, reported: number): number => Math.max(estimate, reported),
    estimateMessageTokens: (messages: { content: string | { type: string; text?: string }[]; toolCalls?: { name: string; args: unknown }[] }[]): number => {
      let total = 0;
      for (const message of messages) {
        if (typeof message.content === 'string') total += text(message.content);
        else for (const part of message.content) total += part.type === 'image' ? 1600 : text(part.text ?? '');
        for (const call of message.toolCalls ?? []) total += text(JSON.stringify(call.args ?? {}));
      }
      return total;
    },
    estimateToolsTokens: (tools: unknown[]): number => (tools.length === 0 ? 0 : text(JSON.stringify(tools))),
  };
});

import { UNKNOWN_WINDOW, createContextBudget, trimNotice, trimOldest } from '../../src/agent-host/context/budget';
import type { StoredMessage } from '../../src/agent-host/contracts';
import { STANDARD_PROFILE } from '../../src/agent-host/profile';
import type { ChatMessage, ToolDefinition } from '../../src/shared/events';

const R = STANDARD_PROFILE.reply;
const sys = (chars: number): ChatMessage => ({ role: 'system', content: 's'.repeat(chars) });
const usr = (chars: number): ChatMessage => ({ role: 'user', content: 'u'.repeat(chars) });
const tools = (chars: number): ToolDefinition[] => [{ name: 't', description: 'd'.repeat(chars), parameters: {} }];
const toolCost = (chars: number): number => Math.ceil(JSON.stringify(tools(chars)).length / 4);

afterEach(() => vi.restoreAllMocks());

describe('one measure of every request (P-239)', () => {
  it('counts system prompt, messages with call arguments, tool schemas, the note and the template overhead, each on its own', () => {
    const budget = createContextBudget({ window: 32_768, thinking: true, windowSource: 'measured' });
    const note = 'n'.repeat(400);
    const rendered: ChatMessage[] = [
      sys(4000),
      usr(8000),
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'write_file', args: { content: 'x'.repeat(3986) } }] },
      { role: 'tool', toolCallId: 'c1', content: `${'r'.repeat(1600)}${note}` },
    ];
    const m = budget.measure(rendered, tools(2000), note);
    expect(m.system).toBe(1000);
    expect(m.tools).toBe(toolCost(2000));
    expect(m.note).toBe(100);
    // 2,000 for the user, 1,000 for the call's arguments, 400 for the result; the note inside it is not counted twice.
    expect(m.messages).toBe(2000 + 1000 + 400);
    expect(m.overhead).toBe(512);
    expect(m.overhead).toBe(R.templateOverhead);
    expect(m.used).toBe(m.system + m.tools + m.messages + m.note + m.overhead);
  });

  it('fires a threshold where it should once the schemas are counted', () => {
    // The earlier project left about 5,774 tokens of schemas out and its 85 % threshold fired at 94 %.
    const budget = createContextBudget({ window: 65_536, thinking: true, windowSource: 'measured' });
    const schema = tools(5774 * 4);
    const without = budget.pressure(budget.measure([usr(160_000)], []));
    const withTools = budget.pressure(budget.measure([usr(160_000)], schema));
    expect(without).toBeLessThan(0.85);
    expect(withTools).toBeGreaterThan(0.94);
  });

  it('prices a picture as a picture, not by its base64 text', () => {
    const budget = createContextBudget({ window: 32_768, thinking: false, windowSource: 'measured' });
    const m = budget.measure([{ role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'A'.repeat(2_000_000) }] }], []);
    expect(m.messages).toBe(1600);
  });
});

describe('budget from the real window (P-240)', () => {
  it('is min(ceiling, window - reply reserve - tool schemas) for the conversation', () => {
    const open = createContextBudget({ window: 32_768, thinking: true, windowSource: 'measured' });
    const m = open.measure([usr(400)], tools(4000));
    expect(m.budget - m.tools).toBe(32_768 - 8192 - toolCost(4000));

    const capped = createContextBudget({ window: 200_000, thinking: true, ceiling: 20_000, windowSource: 'stated' });
    const c = capped.measure([usr(400)], tools(4000));
    expect(c.budget - c.tools).toBe(20_000);
    // A ceiling above what the window leaves changes nothing.
    const loose = createContextBudget({ window: 32_768, thinking: true, ceiling: 500_000, windowSource: 'measured' });
    expect(loose.measure([usr(400)], tools(4000)).budget).toBe(m.budget);
  });

  it('follows the window, not a fixed number', () => {
    const small = createContextBudget({ window: 8192, thinking: false, windowSource: 'measured' }).measure([usr(4)], []);
    const large = createContextBudget({ window: 262_144, thinking: false, windowSource: 'measured' }).measure([usr(4)], []);
    expect(small.budget).toBe(8192 - 2048);
    expect(large.budget).toBe(262_144 - 32_768);
  });

  it('adopts a window the server stated in a refusal', () => {
    const budget = createContextBudget({ window: 131_072, thinking: false, windowSource: 'catalog' });
    budget.onStatedWindow(16_384);
    expect(budget.window).toBe(16_384);
    expect(budget.windowSource).toBe('stated');
    expect(budget.measure([usr(4)], []).budget).toBe(16_384 - 2048);
    budget.onStatedWindow(Number.NaN);
    budget.onStatedWindow(0);
    expect(budget.window).toBe(16_384);
  });
});

describe('reply reserve (P-241)', () => {
  it('is a quarter of the window with thinking and an eighth without, between the floor and the ceiling', () => {
    expect(createContextBudget({ window: 65_536, thinking: true, windowSource: 'measured' }).replyReserve()).toBe(16_384);
    expect(createContextBudget({ window: 65_536, thinking: false, windowSource: 'measured' }).replyReserve()).toBe(8192);
    expect(createContextBudget({ window: 8192, thinking: false, windowSource: 'measured' }).replyReserve()).toBe(R.reserveMin);
    expect(createContextBudget({ window: 1_000_000, thinking: true, windowSource: 'stated' }).replyReserve()).toBe(R.reserveMax);
  });

  it("never exceeds the model's own output limit", () => {
    expect(createContextBudget({ window: 200_000, maxOutput: 8192, thinking: true, windowSource: 'catalog' }).replyReserve()).toBe(8192);
    expect(createContextBudget({ window: 8192, maxOutput: 512, thinking: true, windowSource: 'measured' }).replyReserve()).toBe(512);
  });

  it('always leaves capacity, for every window from 2,048 to 1,000,000', () => {
    const windows = new Set<number>([2048, 2049, 3000, 4096, 8192, 16_384, 32_768, 65_536, 131_072, 262_144, 999_999, 1_000_000]);
    let seed = 12345;
    for (let i = 0; i < 400; i += 1) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      windows.add(2048 + (seed % (1_000_000 - 2048 + 1)));
    }
    for (const window of windows) {
      for (const thinking of [true, false]) {
        for (const maxOutput of [undefined, 1024, 4096, 128_000]) {
          const budget = createContextBudget({ window, thinking, windowSource: 'measured', ...(maxOutput !== undefined ? { maxOutput } : {}) });
          const reserve = budget.replyReserve();
          const label = `${window}/${thinking}/${maxOutput}`;
          expect(reserve, label).toBeGreaterThan(0);
          expect(reserve, label).toBeLessThanOrEqual(R.reserveMax);
          if (maxOutput !== undefined) expect(reserve, label).toBeLessThanOrEqual(maxOutput);
          // A floor bigger than the window's share once left an 8,192-token server nothing: at least half stays for the conversation.
          expect(window - reserve, label).toBeGreaterThanOrEqual(window / 2);
          expect(reserve, label).toBeLessThanOrEqual(Math.max(R.reserveMin, Math.floor(window / (thinking ? 4 : 8))));
          const empty = budget.measure([], []);
          expect(empty.budget, label).toBeGreaterThan(empty.used);
          expect(budget.wouldOverflow(empty), label).toBe(false);
        }
      }
    }
  });
});

describe('max_tokens is the room actually left (P-016, P-242)', () => {
  it('asks for window - used - margin, with the wider margin while the count is only an estimate', () => {
    const budget = createContextBudget({ window: 65_536, thinking: true, windowSource: 'measured' });
    const m = budget.measure([usr(40_000)], []);
    expect(m.used).toBe(10_000 + 512);
    expect(budget.estimated).toBe(true);
    expect(budget.maxTokensFor(m)).toBe(65_536 - m.used - Math.ceil(65_536 * 0.05) - 512);

    budget.setAnchor(m.used, 'r1');
    expect(budget.estimated).toBe(false);
    const again = budget.measure([usr(40_000)], []);
    expect(budget.maxTokensFor(again)).toBe(65_536 - again.used - Math.ceil(65_536 * 0.02) - 512);
    // Reserve and request size are different numbers: early in a conversation far more than the reserve is free.
    expect(budget.maxTokensFor(again)).toBeGreaterThan(budget.replyReserve());
  });

  it('never asks for less than the reserve, and never for more than the model can emit', () => {
    const budget = createContextBudget({ window: 65_536, thinking: true, windowSource: 'measured' });
    const full = budget.measure([usr(240_000)], []);
    expect(budget.maxTokensFor(full)).toBe(budget.replyReserve());

    const limited = createContextBudget({ window: 200_000, maxOutput: 8192, thinking: true, windowSource: 'catalog' });
    expect(limited.maxTokensFor(limited.measure([usr(400)], []))).toBe(8192);
    // With no stated output limit the profile's ceiling is the most that is asked for, however empty a huge window is.
    const huge = createContextBudget({ window: 1_000_000, thinking: true, windowSource: 'stated' });
    expect(huge.maxTokensFor(huge.measure([usr(400)], []))).toBe(R.reserveMax);
  });

  it('always gives a positive value to send, for any window and any prompt', () => {
    for (const window of [2048, 4096, 8192, 65_536, 1_000_000]) {
      for (const chars of [0, 4000, 400_000, 8_000_000]) {
        const budget = createContextBudget({ window, thinking: true, windowSource: 'measured' });
        const value = budget.maxTokensFor(budget.measure([usr(chars)], []));
        expect(Number.isInteger(value) && value > 0, `${window}/${chars}`).toBe(true);
      }
    }
  });
});

describe('anchor on the server count (P-243)', () => {
  const first: ChatMessage[] = [sys(4000), usr(8000)];

  it('keeps the counted prefix at the server figure and estimates only the tail', () => {
    const budget = createContextBudget({ window: 65_536, thinking: false, windowSource: 'measured' });
    const estimate = budget.measure(first, tools(400));
    // The server counted more tokens than the estimate: 5,000 for everything it was sent.
    expect(estimate.used).toBeLessThan(5000);
    budget.setAnchor(5000, 'a1');
    const next = budget.measure([...first, { role: 'assistant', content: 'a'.repeat(400) }, usr(800)], tools(400));
    expect(next.used).toBe(5000 + 100 + 200);
    expect(next.system + next.tools + next.messages + next.note + next.overhead).toBe(next.used);
  });

  it('a server count below the estimate never lowers it: the count can leave out cached tokens (P-041)', () => {
    // An 8,192-token window with a prompt estimated just over what it can hold beside the reply.
    const budget = createContextBudget({ window: 8192, thinking: false, windowSource: 'measured' });
    const sent: ChatMessage[] = [sys(2000), usr(22_100)];
    const before = budget.measure(sent, []);
    expect(budget.wouldOverflow(before)).toBe(true);
    // A server that reports only the uncached part of the prompt.
    budget.setAnchor(300, 'a1');
    const after = budget.measure(sent, []);
    expect(after.used).toBe(before.used);
    expect(budget.wouldOverflow(after)).toBe(true);
    const grown = budget.measure([...sent, usr(400)], []);
    expect(grown.used).toBe(before.used + 100);
    expect(budget.pressure(grown)).toBeGreaterThan(1);
  });

  it('survives a note folded into the last counted message', () => {
    const budget = createContextBudget({ window: 65_536, thinking: false, windowSource: 'measured' });
    const sent: ChatMessage[] = [sys(4000), usr(8000), { role: 'tool', toolCallId: 'c1', content: `${'r'.repeat(400)}${'n'.repeat(400)}` }];
    budget.measure(sent, [], 'n'.repeat(400));
    budget.setAnchor(4000, 'a1');
    // Next step: the same result without that step's note, then new messages.
    const next = budget.measure([sys(4000), usr(8000), { role: 'tool', toolCallId: 'c1', content: 'r'.repeat(400) }, usr(4000)], []);
    expect(budget.estimated).toBe(false);
    // 4,000 less the 200 the old last message was estimated at, plus the 100 it is now and 1,000 new.
    expect(next.used).toBe(4000 - 200 + 100 + 1000);
  });

  it('drops the anchor when history is rewritten or the tools change', () => {
    const budget = createContextBudget({ window: 65_536, thinking: false, windowSource: 'measured' });
    budget.measure([sys(4000), usr(8000), usr(8000)], tools(400));
    budget.setAnchor(2500, 'a1');
    // A stub replaced the first user message: same position, different length.
    const rewritten = budget.measure([sys(4000), usr(100), usr(8000), usr(400)], tools(400));
    expect(budget.estimated).toBe(true);
    expect(rewritten.used).toBe(1000 + 25 + 2000 + 100 + toolCost(400) + 512);

    budget.setAnchor(2500, 'a2');
    expect(budget.estimated).toBe(false);
    budget.measure([sys(4000), usr(100), usr(8000), usr(400)], tools(800));
    expect(budget.estimated).toBe(true);

    budget.setAnchor(2500, 'a3');
    budget.measure([sys(4000)], tools(800));
    expect(budget.estimated).toBe(true);
  });

  it('ignores a count of nothing and a count with no request before it', () => {
    const budget = createContextBudget({ window: 65_536, thinking: false, windowSource: 'measured' });
    budget.setAnchor(5000, 'early');
    expect(budget.estimated).toBe(true);
    budget.measure(first, []);
    budget.setAnchor(0, 'zero');
    expect(budget.estimated).toBe(true);
  });
});

describe('refusing an oversized prompt (P-040)', () => {
  it('says a prompt would overflow before it is sent to a runtime that truncates silently', () => {
    const budget = createContextBudget({ window: 8192, thinking: false, windowSource: 'measured' });
    const fits = budget.measure([sys(2000), usr(20_000)], []);
    expect(budget.wouldOverflow(fits)).toBe(false);
    expect(budget.pressure(fits)).toBeLessThan(1);
    // 6,144 tokens are the most this window can hold beside the reply; this is one over.
    const over = budget.measure([usr((6144 - 512 + 1) * 4)], []);
    expect(over.used).toBe(6145);
    expect(budget.wouldOverflow(over)).toBe(true);
    expect(budget.pressure(over)).toBeGreaterThan(1);
    expect(budget.wouldOverflow(budget.measure([usr((6144 - 512) * 4)], []))).toBe(false);
  });

  it('overflows at once when the tool schemas alone leave no room', () => {
    const budget = createContextBudget({ window: 4096, thinking: false, windowSource: 'measured' });
    const m = budget.measure([usr(40)], tools(40_000));
    expect(budget.wouldOverflow(m)).toBe(true);
    expect(Number.isFinite(budget.pressure(m))).toBe(true);
  });
});

describe('unknown window (X-19)', () => {
  it('budgets against 64,000 only while saying it is a guess', () => {
    const budget = createContextBudget({ thinking: false, windowSource: 'unknown' });
    expect(UNKNOWN_WINDOW).toBe(64_000);
    expect(budget.window).toBeUndefined();
    expect(budget.windowSource).toBe('unknown');
    expect(budget.estimated).toBe(true);
    const m = budget.measure([usr(400)], []);
    // An eighth of the window is kept for the reply when the model does not think first.
    expect(m.budget).toBe(64_000 - 8000);
    // Even a server count does not make a guessed window a measured one.
    budget.setAnchor(m.used, 'a1');
    budget.measure([usr(400)], []);
    expect(budget.estimated).toBe(true);
    expect(budget.windowSource).toBe('unknown');
  });

  it('treats a window of zero or nonsense as unknown, whatever source was claimed', () => {
    const budget = createContextBudget({ window: 0, thinking: false, windowSource: 'measured' });
    expect(budget.window).toBeUndefined();
    expect(budget.windowSource).toBe('unknown');
    expect(budget.estimated).toBe(true);
  });

  it('stops being a guess once the server states its window', () => {
    const budget = createContextBudget({ thinking: false, windowSource: 'unknown' });
    budget.onStatedWindow(32_768);
    expect(budget.windowSource).toBe('stated');
    expect(budget.window).toBe(32_768);
  });
});

describe('trimOldest, the last resort (P-264)', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const msg = (id: string, role: StoredMessage['role'], extra: Partial<StoredMessage> = {}): StoredMessage => ({ id, role, content: id, turnId: 't', at, ...extra });

  it('drops the oldest and keeps the last 4', () => {
    const history = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'].map((id, i) => msg(id, i % 2 === 0 ? 'user' : 'assistant'));
    const cut = trimOldest(history, STANDARD_PROFILE.compaction.keepOnOverflow);
    expect(cut.kept.map((m) => m.id)).toEqual(['m4', 'm5', 'm6', 'm7']);
    expect(cut.droppedThroughId).toBe('m3');
    expect(cut.dropped).toBe(3);
  });

  it('never separates a tool result from its call', () => {
    const history = [
      msg('u1', 'user'),
      msg('a1', 'assistant', { toolCalls: [{ id: 'c1', name: 'read_file', args: {} }, { id: 'c2', name: 'read_file', args: {} }] }),
      msg('r1', 'tool', { toolCallId: 'c1' }),
      msg('r2', 'tool', { toolCallId: 'c2' }),
      msg('a2', 'assistant'),
      msg('u2', 'user'),
    ];
    const cut = trimOldest(history, 4);
    expect(cut.kept.map((m) => m.id)).toEqual(['a1', 'r1', 'r2', 'a2', 'u2']);
    expect(cut.droppedThroughId).toBe('u1');
  });

  it('drops nothing when there is nothing beyond the kept tail', () => {
    const history = [msg('u1', 'user'), msg('a1', 'assistant')];
    expect(trimOldest(history, 4)).toEqual({ kept: history, dropped: 0 });
    expect(trimOldest([], 4)).toEqual({ kept: [], dropped: 0 });
  });

  it('words the notice for the user and the model alike', () => {
    expect(trimNotice(1)).toContain('1 earlier message was left out');
    expect(trimNotice(12)).toContain('12 earlier messages were left out');
    expect(trimNotice(12)).toContain('no longer available');
  });
});
