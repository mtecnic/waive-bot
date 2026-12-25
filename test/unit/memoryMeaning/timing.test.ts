import { afterEach, describe, expect, it } from 'vitest';
import { createSqliteVectors, createVectorsInMemory } from '../../../src/agent-host/memory/vectorIndex';
import type { VectorIndex } from '../../../src/agent-host/memory/vectorIndex';
import { openSqlite, SqliteUnavailableError } from '../../../src/agent-host/storage/sqlite';
import { MAX_MEANING_LINES } from '../../../src/shared/meaning';
import { LOCAL_MODEL, rig } from './rig';
import type { Rig } from './rig';

/**
 * What the largest memory costs: how long a search takes, and how long this process stands still at a stretch (no
 * other turn gets a word in meanwhile). Measured on a machine with 4 cores that was busy with other work: a search
 * 0.1 to 0.5 s, the longest standstill 5 to 70 ms. The limits here are far wider, so that a slow computer does not
 * fail them. That the work is done in slices is therefore tested by counting them (index.test.ts, search.test.ts).
 */
const LINES = MAX_MEANING_LINES;
const DIM = 768;

let made: Rig | null = null;
afterEach(async () => {
  await made?.end();
  made = null;
});

/** Runs `work` and says how long it took and the longest time in which no timer came through. */
async function measured<T>(work: () => Promise<T>): Promise<{ result: T; tookMs: number; standstillMs: number }> {
  let last = performance.now();
  let standstillMs = 0;
  const beat = (): void => {
    const now = performance.now();
    standstillMs = Math.max(standstillMs, now - last);
    last = now;
  };
  const timer = setInterval(beat, 1);
  const begun = performance.now();
  const result = await work();
  const tookMs = performance.now() - begun;
  beat();
  clearInterval(timer);
  return { result, tookMs, standstillMs };
}

function vectorAt(n: number): Float32Array {
  const vector = new Float32Array(DIM);
  let state = (n + 1) * 2654435761;
  let sum = 0;
  for (let i = 0; i < DIM; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) | 0;
    vector[i] = state / 2 ** 31;
    sum += vector[i]! ** 2;
  }
  return vector.map((value) => value / Math.sqrt(sum));
}

describe('with 20,000 lines', () => {
  it.each<[string, () => VectorIndex]>([
    ['SQLite', () => createSqliteVectors(openSqlite(':memory:'), 'm')],
    ['memory', () => createVectorsInMemory()],
  ])('comparing all of them takes a fraction of a second and lets others in between (%s)', async (_name, make) => {
    const index = make();
    for (let file = 0; file < 200; file += 1) {
      index.update('books', `daily/${file}.md`, [], Array.from({ length: LINES / 200 }, (_, i) => ({ line: i + 1, hash: `${file}-${i}`, vector: vectorAt(file * 1000 + i) })));
    }
    const wanted = vectorAt(77 * 1000 + 5);
    const scan = (): ReturnType<VectorIndex['scan']> => index.scan({ scopes: ['books', 'shared'], vector: wanted, count: 20, minScore: 0.2, current: () => true });
    await scan();
    const { result, tookMs, standstillMs } = await measured(scan);
    expect(result.compared).toBe(LINES);
    expect(result.near[0]).toMatchObject({ path: 'daily/77.md', line: 6 });
    expect(tookMs).toBeLessThan(1500);
    expect(standstillMs).toBeLessThan(250);
    console.info(`20,000 lines, ${_name}: search ${tookMs.toFixed(0)} ms, longest standstill ${standstillMs.toFixed(0)} ms`);
    index.close();
  }, 60_000);

  it('a whole search answers in time, and filling the index does not hold up the process', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 200; i += 1) {
      const day = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
      files[`books/daily/${day}.md`] = Array.from({ length: LINES / 200 }, (_, line) => `- Entry ${i}-${line} of the day`).join('\n');
    }
    files['shared/MEMORY.md'] = '- Mrs. Keller was unhappy\n';
    made = await rig({
      files,
      model: LOCAL_MODEL,
      start: false,
      openDb: () => {
        throw new SqliteUnavailableError('kept in memory, so that the disk of the test machine is not what is measured');
      },
    });
    const r = made;
    // An answer never comes in the same breath as the question, as it would with the stand-in in this process.
    r.service.behave = () => ({ kind: 'late', ms: 0 });
    // The word index does its own first reading here, as it does without any of this.
    await r.store.search('books', 'Keller');
    const filling = await measured(async () => {
      r.meaning.start();
      await r.meaning.settled();
    });
    expect(r.meaning.status()).toMatchObject({ lines: LINES, ready: LINES, leftOut: 1 });
    expect(r.service.texts()).toHaveLength(LINES);

    const { result, tookMs, standstillMs } = await measured(() => r.meaning.search('books', 'a complaint'));
    expect(result[0]?.snippet).toBe('- Mrs. Keller was unhappy');
    expect(tookMs).toBeLessThan(2500);
    console.info(`filling: ${filling.tookMs.toFixed(0)} ms, longest standstill ${filling.standstillMs.toFixed(0)} ms; a search: ${tookMs.toFixed(0)} ms, longest standstill ${standstillMs.toFixed(0)} ms`);
    expect(filling.standstillMs).toBeLessThan(400);
    expect(standstillMs).toBeLessThan(400);
  }, 120_000);
});
