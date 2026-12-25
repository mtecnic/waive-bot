import type { MemorySearchHit } from '../../shared/memory';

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
      const key = `${hit.scope}\n${hit.path}\n${String(hit.line ?? '')}`;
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
