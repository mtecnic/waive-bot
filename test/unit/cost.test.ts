import { describe, expect, it } from 'vitest';
import { costOf } from '../../src/agent-host/budgets/cost';
import { costLabel, tokenLabel, cachedLabel } from '../../src/renderer/src/features/meters/format';
import { emptyTotals } from '../../src/shared/budgets';

describe('cost of one request (P-272)', () => {
  const price = { inputPerMTok: 3, cachedInputPerMTok: 0.3, outputPerMTok: 15 };

  it('prices the cached part of the prompt at its own rate', () => {
    // 100k prompt of which 80k was cached, 10k out: 20k*3 + 80k*0.3 + 10k*15, per million.
    expect(costOf({ input: 100_000, cachedInput: 80_000, output: 10_000 }, price, false)).toBeCloseTo(0.06 + 0.024 + 0.15, 10);
    // Without a cached rate the whole prompt is at the input rate.
    expect(costOf({ input: 100_000, cachedInput: 80_000, output: 10_000 }, { inputPerMTok: 3, outputPerMTok: 15 }, false)).toBeCloseTo(0.3 + 0.15, 10);
    // A server that reports more cached tokens than prompt tokens cannot make the fresh part negative.
    expect(costOf({ input: 1000, cachedInput: 5000, output: 0 }, price, false)).toBeCloseTo((1000 * 0.3) / 1_000_000, 12);
  });

  it('costs nothing on this PC, and is unknown (never zero) without a price', () => {
    expect(costOf({ input: 5_000_000, output: 1_000_000 }, undefined, true)).toBe(0);
    expect(costOf({ input: 5_000_000, output: 1_000_000 }, price, true)).toBe(0);
    expect(costOf({ input: 5, output: 1 }, undefined, false)).toBeUndefined();
  });

  it('is the sum over requests, not a figure derived from how full the context is', () => {
    // Ten requests that each resend a growing prompt. The cost is every request's own usage added up; the
    // context used is only the last prompt. Presenting one as the other is the mistake this row is about.
    let cost = 0;
    let lastPrompt = 0;
    for (let i = 1; i <= 10; i += 1) {
      lastPrompt = i * 10_000;
      cost += costOf({ input: lastPrompt, cachedInput: (i - 1) * 10_000, output: 500 }, price, false) ?? 0;
    }
    const naive = costOf({ input: lastPrompt, output: 5000 }, price, false) ?? 0;
    expect(cost).toBeGreaterThan(naive);
    expect(cost).toBeCloseTo((10 * 10_000 * 3 + 450_000 * 0.3 + 5000 * 15) / 1_000_000, 10);
  });
});

describe('how the meters word a figure (P-274, M12)', () => {
  it('shows an amount, no charge, or not known, and marks a lower bound with ~', () => {
    expect(costLabel({ ...emptyTotals(), calls: 0 })).toBe('nothing yet');
    expect(costLabel({ ...emptyTotals(), calls: 2, costUsd: 0, costKnown: true })).toBe('no charge');
    expect(costLabel({ ...emptyTotals(), calls: 2, costUsd: 0.1234, costKnown: true })).toBe('$0.12');
    expect(costLabel({ ...emptyTotals(), calls: 2, costUsd: 0.004, costKnown: true })).toBe('under $0.01');
    expect(costLabel({ ...emptyTotals(), calls: 2, costKnown: false })).toBe('cost not known');
    // Some calls had a price and some did not: the figure is a floor, and says so.
    expect(costLabel({ ...emptyTotals(), calls: 3, costUsd: 0.5, costKnown: false })).toBe('~$0.50 or more');
  });

  it('never shows an unreported cached figure as zero', () => {
    expect(cachedLabel({ ...emptyTotals(), calls: 1, input: 100 })).toBe('not reported');
    expect(cachedLabel({ ...emptyTotals(), calls: 1, input: 100, cachedInput: 0 })).toBe('0');
    expect(cachedLabel({ ...emptyTotals(), calls: 1, input: 100, cachedInput: 40 })).toBe('40');
  });

  it('writes token counts short, with ~ for an estimate', () => {
    expect(tokenLabel(950)).toBe('950');
    expect(tokenLabel(12_340)).toBe('12.3k');
    expect(tokenLabel(2_500_000)).toBe('2.5M');
    expect(tokenLabel(12_340, true)).toBe('~12.3k');
  });
});
