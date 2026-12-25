import { describe, expect, it } from 'vitest';
import {
  findOffer,
  fitsMemory,
  leastMemory,
  MEANING_OFFER,
  MODEL_OFFERS,
  MODEL_OFFERS_DATE,
  ModelDownloadStatus,
  ModelOfferId,
  offersFor,
  StartModelDownloadReq,
  SYSTEM_ROOM_BYTES,
  WINDOW_ROOM_BYTES,
} from '../../src/shared/modelOffers';
import { modelCatalogue, runtimeBuilds } from '../../src/providers/local/managed/catalogue';
import { isEmbeddingModelId } from '../../src/shared/presets';
import { MIN_AGENT_CONTEXT } from '../../src/shared/settings';

const GIB = 1024 ** 3;
const tags = (memoryGib: number): string[] => offersFor(memoryGib * GIB).map((row) => row.tag);

describe('the models the app can have Ollama download', () => {
  it('is the dated table, as Ollama states it', () => {
    expect(MODEL_OFFERS_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(MODEL_OFFERS.map((row) => [row.tag, row.downloadBytes / 1e9, row.window, row.readsPictures])).toEqual([
      ['qwen3.5:4b', 3.3, 256_000, true],
      ['qwen3.5:9b', 6.6, 256_000, true],
      ['gemma4:12b', 7.7, 256_000, true],
      ['gpt-oss:20b', 14, 128_000, false],
      ['qwen3.8:27b', 18, 256_000, true],
      ['qwen4:35b-a3b', 37, 1_000_000, true],
    ]);
    // Every id has exactly one row, and every model holds the window bots need.
    expect(MODEL_OFFERS.map((row) => row.id)).toEqual(ModelOfferId.options);
    expect(MODEL_OFFERS.every((row) => row.window >= MIN_AGENT_CONTEXT)).toBe(true);
  });

  it('estimates the least memory: the file, room for 64,000 tokens, room for Windows', () => {
    expect(WINDOW_ROOM_BYTES).toBe(64_000 * 65_536);
    expect(SYSTEM_ROOM_BYTES).toBe(4 * GIB);
    expect(leastMemory(6_600_000_000)).toBe(6_600_000_000 + 64_000 * 65_536 + 4 * GIB);
    for (const row of MODEL_OFFERS) expect(row.leastMemoryBytes).toBe(leastMemory(row.downloadBytes));
  });

  it('offers only what fits, largest first', () => {
    expect(tags(8)).toEqual([]);
    expect(tags(12)).toEqual(['qwen3.5:4b']);
    expect(tags(16)).toEqual(['gemma4:12b', 'qwen3.5:9b', 'qwen3.5:4b']);
    expect(tags(32)).toEqual(['qwen3.8:27b', 'gpt-oss:20b', 'gemma4:12b', 'qwen3.5:9b', 'qwen3.5:4b']);
    expect(tags(64)[0]).toBe('qwen4:35b-a3b');
    // To the byte: one less than a model needs, and it is not offered.
    for (const row of MODEL_OFFERS) {
      expect(offersFor(row.leastMemoryBytes)[0]).toBe(row);
      expect(offersFor(row.leastMemoryBytes - 1)).not.toContain(row);
    }
  });

  it('offers nothing when the memory is not known', () => {
    for (const unknown of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(offersFor(unknown)).toEqual([]);
    expect(fitsMemory({ leastMemoryBytes: 0 }, Number.NaN)).toBe(false);
  });

  it('knows its rows by id only', () => {
    expect(findOffer('gemma4-12b')?.tag).toBe('gemma4:12b');
    for (const other of ['gemma4:12b', 'llama3', '', '__proto__']) expect(findOffer(other)).toBeUndefined();
  });

  it('knows the one model for finding memory by meaning, and never offers it as one to talk to', () => {
    expect(findOffer('embeddinggemma-2-270m')).toBe(MEANING_OFFER);
    expect(MEANING_OFFER.tag).toBe('embeddinggemma-2:270m');
    expect(MODEL_OFFERS.some((row) => row.tag === MEANING_OFFER.tag)).toBe(false);
    expect(offersFor(1024 * GIB).some((row) => row.tag === MEANING_OFFER.tag)).toBe(false);
    expect(isEmbeddingModelId(MEANING_OFFER.tag)).toBe(true);
    expect(StartModelDownloadReq.safeParse({ offerId: MEANING_OFFER.id }).success).toBe(true);
    // A small computer has room for it.
    expect(fitsMemory(MEANING_OFFER, 8 * GIB)).toBe(true);
    expect(fitsMemory(MEANING_OFFER, 0)).toBe(false);
  });

  it('leaves the catalogue of the built-in runner empty', () => {
    expect(modelCatalogue()).toEqual([]);
    expect(runtimeBuilds()).toEqual([]);
  });
});

describe('what may be asked for', () => {
  it('takes an id of the list and refuses everything else', () => {
    expect(StartModelDownloadReq.parse({ offerId: 'qwen3.5-9b' })).toEqual({ offerId: 'qwen3.5-9b' });
    expect(StartModelDownloadReq.parse({ offerId: 'qwen3.5-9b', anyway: true })).toEqual({ offerId: 'qwen3.5-9b', anyway: true });
    for (const bad of [
      undefined,
      null,
      'qwen3.5-9b',
      {},
      { offerId: 'qwen3.5:9b' },
      { offerId: 'registry.example/someone/model' },
      { offerId: ['qwen3.5-9b'] },
      { offerId: 'qwen3.5-9b', anyway: false },
      { offerId: 'qwen3.5-9b', insecure: true },
      { offerId: 'qwen3.5-9b', tag: 'other:1b' },
      { offerId: 'qwen3.5-9b', rootUrl: 'http://127.0.0.1:1' },
    ]) {
      expect(StartModelDownloadReq.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('lets nothing but the described status through to the page', () => {
    const running = { state: 'running', run: 'r', offerId: 'qwen3.5-9b', phase: 'downloading', doneBytes: 1, totalBytes: 2 };
    expect(ModelDownloadStatus.safeParse(running).success).toBe(true);
    for (const bad of [
      { ...running, status: 'pulling <b>x</b>' },
      { ...running, doneBytes: -1 },
      { ...running, totalBytes: 1e300 },
      { ...running, phase: 'whatever' },
      { state: 'failed', run: 'r', offerId: 'qwen3.5-9b', doneBytes: 0, reason: 'free text' },
      { state: 'failed', run: 'r', offerId: 'qwen3.5-9b', doneBytes: 0, reason: 'other', said: 'x'.repeat(201) },
    ]) {
      expect(ModelDownloadStatus.safeParse(bad).success, JSON.stringify(bad).slice(0, 120)).toBe(false);
    }
  });
});
