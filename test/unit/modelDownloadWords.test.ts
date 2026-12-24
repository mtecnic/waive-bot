import { describe, expect, it } from 'vitest';
import { canGoOn, copy, endedWords, labelOf, lineWords, memoryWords, percentOf, sizeWords } from '../../src/renderer/src/features/modelDownload/copy';
import { MODEL_OFFERS, ModelDownloadFailure } from '../../src/shared/modelOffers';

const GIB = 1024 ** 3;
const about = { run: 'r', offerId: 'qwen3.5-9b' } as const;

describe('the figures of a model download', () => {
  it('writes a download as Ollama’s pages do, and memory as computers are sold with it', () => {
    expect(MODEL_OFFERS.map((row) => sizeWords(row.downloadBytes))).toEqual(['3.3 GB', '6.6 GB', '7.7 GB', '14 GB', '18 GB', '37 GB']);
    expect(sizeWords(400_000_000)).toBe('400 MB');
    expect(sizeWords(0)).toBe('0 MB');
    // A PC of 16 GB reports a little less; what a model needs is rounded up, never down.
    expect(memoryWords(15.8 * GIB)).toBe('16 GB');
    expect(memoryWords(14.1 * GIB, 'up')).toBe('15 GB');
  });

  it('never says 100 percent while something is on its way, and is no figure without a total', () => {
    expect(percentOf(0, 100)).toBe(0);
    expect(percentOf(66, 100)).toBe(66);
    expect(percentOf(100, 100)).toBe(99);
    expect(percentOf(300, 100)).toBe(99);
    expect(percentOf(5, 0)).toBe(0);
    expect(copy.progress(3_300_000_000, 6_600_000_000)).toBe('3.3 GB of about 6.6 GB (50%)');
  });
});

describe('what is said when a download is over', () => {
  it('has a sentence of its own for each way it can fail', () => {
    const said = ModelDownloadFailure.options.map((reason) => endedWords({ state: 'failed', ...about, doneBytes: 1, reason }));
    expect(new Set(said).size).toBe(ModelDownloadFailure.options.length);
    expect(endedWords({ state: 'cancelled', ...about, doneBytes: 1 })).toBe(copy.cancelled);
  });

  it('offers to go on only where something is there to go on from', () => {
    expect(canGoOn({ state: 'cancelled', ...about, doneBytes: 5 })).toBe(true);
    expect(canGoOn({ state: 'cancelled', ...about, doneBytes: 0 })).toBe(false);
    expect(canGoOn({ state: 'failed', ...about, doneBytes: 5, reason: 'no-internet' })).toBe(true);
    expect(canGoOn({ state: 'failed', ...about, doneBytes: 5, reason: 'damaged' })).toBe(false);
  });

  it('is one line below the other pages, by the name on the list', () => {
    expect(labelOf('qwen3.5-9b')).toBe('Qwen 3.5 (9B)');
    expect(lineWords({ state: 'running', ...about, phase: 'downloading', doneBytes: 1, totalBytes: 2 })).toBe('Ollama is downloading Qwen 3.5 (9B).');
    expect(lineWords({ state: 'done', ...about })).toBe('Qwen 3.5 (9B) is on this PC now.');
    // Ollama's own words are not part of it.
    expect(lineWords({ state: 'failed', ...about, doneBytes: 0, reason: 'other', said: 'strange words' })).toBe(`Qwen 3.5 (9B): ${copy.failed.other}`);
  });
});
