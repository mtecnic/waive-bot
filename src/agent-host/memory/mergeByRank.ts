import type { MemorySearchHit } from '../../shared/memory';

/** So many lines longer than asked for a list may get, so that what was found by meaning is seen beside a full list of words. */
export const EXTRA_BY_MEANING = 4;

const keyOf = (hit: MemorySearchHit): string => `${hit.scope}\n${hit.path}\n${String(hit.line ?? '')}`;

/** The usual constant of reciprocal rank fusion: large enough that being first in one list does not beat being near the front in both. */
const RANK_CONSTANT = 60;

/**
 * One list out of several, best first, each line once. The lists measure different things (how rare a shared word
 * is, how close two meanings are), and their scores cannot be compared; their order can. Each line gets
 * 1 / (60 + its place) from every list it is in, and the sums are sorted. A tie goes to the earlier list.
 */
export function mergeByRank(lists: readonly (readonly MemorySearchHit[])[], limit: number): MemorySearchHit[] {
  const merged = new Map<string, { hit: MemorySearchHit; score: number }>();
  for (const list of lists) {
    list.forEach((hit, at) => {
      const key = keyOf(hit);
      const entry = merged.get(key);
      const share = 1 / (RANK_CONSTANT + at + 1);
      if (entry === undefined) merged.set(key, { hit, score: share });
      else entry.score += share;
    });
  }
  return [...merged.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ hit, score }) => ({ ...hit, score }));
}

/**
 * What the words found, with what was found by meaning added, in the order of both. `words` may go deeper than
 * `max`: its first `max` are the answer of the word search, and every one of them stays, however well anything
 * else does. A line found by meaning is added while there is room: up to `max`, and at least EXTRA_BY_MEANING.
 */
export function addByMeaning(words: readonly MemorySearchHit[], near: readonly MemorySearchHit[], max: number): MemorySearchHit[] {
  const found = new Set(words.slice(0, max).map(keyOf));
  const close = new Set(near.map(keyOf));
  let room = Math.max(EXTRA_BY_MEANING, max - found.size);
  return mergeByRank([words, near], Infinity).filter((hit) => found.has(keyOf(hit)) || (close.has(keyOf(hit)) && room-- > 0));
}
