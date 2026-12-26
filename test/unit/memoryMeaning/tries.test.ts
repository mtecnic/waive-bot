import { afterEach, describe, expect, it, vi } from 'vitest';
import { MEANING_WAITS } from '../../../src/agent-host/memory/meaning';
import { createTextTries, LAST_CHANCE_MS, MOST_TRIES } from '../../../src/agent-host/memory/textTries';
import type { Behaviour, EmbedCall } from '../../fixtures/mockEmbeddings';
import { WAIT } from '../../fixtures/waits';
import { HOSTED_MODEL, LOCAL_MODEL, rig, withClock } from './rig';
import type { Rig, RigOptions } from './rig';

const rigs: Rig[] = [];
const open = async (options: RigOptions = {}): Promise<Rig> => {
  const made = await rig(options);
  rigs.push(made);
  return made;
};
afterEach(async () => {
  for (const made of rigs.splice(0)) await made.end();
});

const POISON = 'Poison';
/** 100 lines, one of which the service cannot handle. Sent shortest first or longest first, it must not matter where it is. */
const withPoison = (bad: string): string => [...Array.from({ length: 99 }, (_, i) => `- Note number ${i} of the week`), `- ${bad}`].join('\n');
const isPoison = (call: EmbedCall): boolean => call.input.some((text) => text.includes(POISON));
/** What was sent and is a line of memory: no question, and not the word of the app. */
const linesSent = (calls: readonly EmbedCall[]): string[] => calls.flatMap((call) => call.input).filter((text) => text.includes('Note number') || text.includes(POISON));

describe('which lines go next', () => {
  const missing = (...hashes: string[]): [string, string][] => hashes.map((hash) => [hash, `text ${hash}`]);
  const picked = (from: Map<string, string>): string => [...from.keys()].join('');

  it('sends lines together, and one by itself after a request with it was turned down or came to nothing twice', () => {
    const tries = createTextTries();
    expect(picked(tries.pick(missing('a', 'b', 'a', 'c'), 2, 0))).toBe('ab');
    tries.failed(['a', 'b'], 0);
    expect(picked(tries.pick(missing('a', 'b', 'c'), 9, 0))).toBe('abc');
    tries.failed(['a'], 0);
    expect(picked(tries.pick(missing('a', 'b', 'c'), 9, 0))).toBe('a');
    tries.separate(['b', 'c']);
    expect(picked(tries.pick(missing('b', 'c'), 9, 0))).toBe('b');
  });

  it('gives a line that was set aside one more chance after an hour, when nothing else is left to send', () => {
    const tries = createTextTries();
    tries.setAside('a', 0);
    expect(tries.isAside('a')).toBe(true);
    expect(tries.pick(missing('a'), 9, LAST_CHANCE_MS - 1).size).toBe(0);
    expect(tries.nextChance(['a', 'b'])).toBe(LAST_CHANCE_MS);
    // Being set aside again before that takes nothing away from it.
    tries.setAside('a', 5);
    expect(picked(tries.pick(missing('a', 'b'), 9, LAST_CHANCE_MS))).toBe('b');
    expect(picked(tries.pick(missing('a'), 9, LAST_CHANCE_MS))).toBe('a');
    tries.setAside('a', LAST_CHANCE_MS);
    expect(tries.pick(missing('a'), 9, LAST_CHANCE_MS * 100).size).toBe(0);
    expect(tries.nextChance(['a'])).toBeUndefined();
    // A text that is gone is no reason to come back.
    expect(tries.nextChance(['b'])).toBeUndefined();
  });

  it('has an end for every line, whatever the reason was', () => {
    const tries = createTextTries();
    let sent = 0;
    for (let now = 0; now < 100 * LAST_CHANCE_MS; now += LAST_CHANCE_MS / 4) {
      if (tries.pick(missing('a'), 9, now).size === 0) continue;
      sent += 1;
      tries.failed(['a'], now);
    }
    expect(sent).toBe(MOST_TRIES + 2);
  });
});

describe('one line the service cannot handle', () => {
  const answers: [string, Behaviour][] = [
    ['turned down (400)', { kind: 'status', status: 400 }],
    ['a fault (500)', { kind: 'status', status: 500 }],
    ['an answer without numbers', { kind: 'body', body: JSON.stringify({ data: [{ index: 0, embedding: [null, null] }] }) }],
  ];
  const lengths: [string, string][] = [
    ['the shortest', POISON],
    ['the longest', `${POISON} ${'and more of it '.repeat(40)}`],
  ];
  it.each(answers.flatMap(([how, odd]) => lengths.map(([which, bad]) => [which, how, bad, odd] as const)))('%s, %s: the others are found, and no search sends lines again', async (_which, _how, bad, odd) => {
    const r = await open({ files: { 'books/MEMORY.md': withPoison(bad) }, model: HOSTED_MODEL, start: false });
    r.service.behave = (call) => (isPoison(call) ? odd : undefined);
    r.meaning.start();
    await r.meaning.settled();
    expect(r.meaning.status()).toMatchObject({ lines: 100, ready: 99, skipped: 1, trouble: null });
    expect(linesSent(r.service.calls).filter((text) => text.includes(POISON))).toHaveLength(3);

    const before = r.service.calls.length;
    for (let i = 0; i < 20; i += 1) {
      await r.meaning.search('books', `How was week ${i}?`);
      await r.meaning.settled();
    }
    expect(r.service.calls).toHaveLength(before + 20);
    expect(linesSent(r.service.calls.slice(before))).toEqual([]);
  });

  it('is sent once more after an hour, and as soon as it reads differently', async () => {
    await withClock(async (pass) => {
      const r = await rig({ files: { 'books/MEMORY.md': withPoison(POISON) }, model: LOCAL_MODEL, start: false });
      r.service.behave = (call) => (isPoison(call) ? { kind: 'status', status: 500 } : undefined);
      r.meaning.start();
      await vi.waitFor(async () => {
        await pass(1);
        expect(r.meaning.status()).toMatchObject({ ready: 99, skipped: 1, trouble: null });
      }, WAIT);
      const sent = r.service.calls.length;
      await pass(LAST_CHANCE_MS - 60_000, 600_000);
      expect(r.service.calls).toHaveLength(sent);
      // It was the service that had a bad moment.
      r.service.behave = () => undefined;
      await pass(120_000, 30_000);
      await vi.waitFor(() => expect(r.meaning.status()).toMatchObject({ ready: 100, skipped: 0, trouble: null }), WAIT);
      expect(r.service.calls.slice(sent).map((call) => call.input)).toEqual([[POISON]]);
      await r.end();
    });
    const r = await open({ files: { 'books/MEMORY.md': withPoison(POISON) }, model: LOCAL_MODEL, start: false });
    r.service.behave = (call) => (isPoison(call) ? { kind: 'status', status: 500 } : undefined);
    r.meaning.start();
    await r.meaning.settled();
    await r.put('books', 'MEMORY.md', withPoison('Harmless'));
    expect(r.meaning.status()).toMatchObject({ ready: 100, skipped: 0 });
  });
});

describe('what trying again may cost', () => {
  it('a service that fails every second time costs no line its place', async () => {
    const r = await open({ files: { 'books/MEMORY.md': withPoison('Harmless') }, model: HOSTED_MODEL, start: false });
    let n = 0;
    r.service.behave = () => ((n += 1) % 2 === 1 ? { kind: 'status', status: 500 } : undefined);
    r.meaning.start();
    await r.meaning.settled();
    expect(r.meaning.status()).toMatchObject({ ready: 100, skipped: 0, trouble: null });
  });

  it('while the service is down a word goes out now and then, and no line', async () => {
    await withClock(async (pass) => {
      const r = await rig({ files: { 'books/MEMORY.md': withPoison('Harmless') }, model: HOSTED_MODEL, start: false, waits: { ...MEANING_WAITS, startMs: 0 } });
      r.service.behave = () => ({ kind: 'drop' });
      r.meaning.start();
      await pass(6 * 3_600_000, 15_000);
      expect(linesSent(r.service.calls)).toHaveLength(32);
      // After 0.5, 1, 2, 5, 15 minutes and every 30 from then on.
      expect(r.service.calls.length).toBeGreaterThan(10);
      expect(r.service.calls.length).toBeLessThan(20);
      await r.end();
    });
  }, 60_000);

  it('a service that takes a word and none of the lines is asked less and less often', async () => {
    await withClock(async (pass) => {
      const r = await rig({ files: { 'books/MEMORY.md': withPoison('Harmless') }, model: HOSTED_MODEL, start: false, waits: { ...MEANING_WAITS, startMs: 0 } });
      r.service.behave = (call) => (linesSent([call]).length > 0 ? { kind: 'status', status: 503 } : undefined);
      r.meaning.start();
      await pass(3_600_000, 15_000);
      // A word and lines each time, after 0.5, 1, 2, 5, 15 and 30 minutes.
      expect(r.service.calls.length).toBeLessThanOrEqual(14);
      await r.end();
    });
  }, 60_000);

  it('a search that works does not make the lines go sooner', async () => {
    const r = await open({ files: { 'books/MEMORY.md': '- Mrs. Keller was unhappy\n' }, model: HOSTED_MODEL });
    // It takes one text and is too busy for many.
    r.service.behave = (call) => (call.input.length > 1 ? { kind: 'status', status: 503 } : undefined);
    await r.put('books', 'USER.md', withPoison('Harmless'));
    expect(r.meaning.status()).toMatchObject({ trouble: 'refused', ready: 1 });
    const sent = r.service.calls.length;
    for (let i = 0; i < 10; i += 1) {
      expect((await r.meaning.search('books', 'Was there a complaint?')).length).toBeGreaterThan(0);
      await r.meaning.settled();
    }
    expect(linesSent(r.service.calls.slice(sent))).toEqual([]);
    // The page says how far it is.
    expect(r.meaning.status().trouble).toBeNull();
  });

  it('a day with a line it cannot handle, a service that fails every second time, and 200 searches', async () => {
    await withClock(async (pass) => {
      const r = await rig({ files: { 'books/MEMORY.md': withPoison(POISON) }, model: HOSTED_MODEL, start: false, waits: MEANING_WAITS });
      let n = 0;
      r.service.behave = (call) => (isPoison(call) || (n += 1) % 2 === 1 ? { kind: 'status', status: 500 } : undefined);
      r.meaning.start();
      const SEARCHES = 200;
      for (let i = 0; i < SEARCHES; i += 1) {
        await pass(86_400_000 / SEARCHES, 86_400_000 / SEARCHES / 6);
        await r.meaning.search('books', `How was the day ${i}?`);
      }
      const texts = r.service.texts();
      const lines = linesSent(r.service.calls);
      const questions = texts.filter((text) => text.startsWith('How was'));
      const words = texts.length - lines.length - questions.length;
      // Every line by itself after its batch failed, and once more after that: about 330. With each search sending a batch it was 6,400.
      expect(lines.length).toBeLessThanOrEqual(4 * 100);
      expect(lines.filter((text) => text.includes(POISON)).length).toBeLessThanOrEqual(MOST_TRIES + 2);
      // One word of a few letters for each search that failed, and a few for the lines.
      expect(words).toBeLessThanOrEqual(SEARCHES + 60);
      expect(questions.length).toBeLessThanOrEqual(SEARCHES);
      expect(r.meaning.status().ready).toBeGreaterThan(80);
      await r.end();
    });
  }, 120_000);
});
