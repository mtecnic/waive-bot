/**
 * Which lines of memory go to the service next, and what trying again may cost (docs/ARCHITECTURE.md, section 28.4).
 *
 * One line a service cannot handle must not keep the others from it, a service that fails now and then must not
 * cost a line its place, and neither may cost much: a hosted service can charge for every try. So a line goes with
 * others first, by itself once a request with it came to nothing, and after a second refusal by itself it is set
 * aside. An hour later it gets one more chance. The number of times it is sent in vain is counted, whatever the
 * reason was, and has an end.
 */

/** A text is sent in vain so many times at most before it is set aside, whatever the service says to a word of ours. */
export const MOST_TRIES = 5;
/** The last chance, an hour later: by itself, and once more if that fails. */
const LAST_TRIES = 2;
/** Refused so many times by itself, the text is the likely reason. Once could be the service having a bad moment. */
const REFUSALS_ALONE = 2;
/** How long a text that was set aside waits for its last chance. */
export const LAST_CHANCE_MS = 3_600_000;

interface Tried {
  /** Sent, and no vector came back. */
  inVain: number;
  /** Not together with others any more. */
  alone: boolean;
  /** Turned down when it was sent by itself. */
  refused: number;
  /** Set aside. `until` is the time of its last chance, or Infinity after that. */
  until?: number;
}

export interface TextTries {
  /** What to send next out of `missing` (fingerprint and text): up to `size` together, or one that has to go by itself. */
  pick(missing: Iterable<readonly [string, string]>, size: number, now: number): Map<string, string>;
  /** These were sent and no vectors came back. */
  failed(hashes: Iterable<string>, now: number): void;
  /** A request with all of these was turned down, and a word of ours was not: one of them may be the reason. */
  separate(hashes: Iterable<string>): void;
  /** Turned down by itself. True when that is enough to set it aside, should the service take a word of ours. */
  refusedAlone(hash: string): boolean;
  setAside(hash: string, now: number): void;
  isAside(hash: string): boolean;
  /** When the next of these gets its last chance, if one of them was set aside and still has it. */
  nextChance(hashes: Iterable<string>): number | undefined;
}

export function createTextTries(): TextTries {
  const known = new Map<string, Tried>();
  const of = (hash: string): Tried => {
    let tried = known.get(hash);
    if (tried === undefined) known.set(hash, (tried = { inVain: 0, alone: false, refused: 0 }));
    return tried;
  };
  const setAside = (hash: string, now: number): void => {
    const tried = of(hash);
    // Aside already, and its last chance is still to come.
    if (tried.until !== undefined && tried.until > now) return;
    tried.alone = true;
    tried.refused = 0;
    tried.until = tried.until === undefined ? now + LAST_CHANCE_MS : Infinity;
  };

  return {
    pick(missing, size, now) {
      const batch = new Map<string, string>();
      let lastChance: readonly [string, string] | undefined;
      for (const entry of missing) {
        const [hash, text] = entry;
        const tried = known.get(hash);
        if (tried?.until !== undefined) {
          if (tried.until <= now) lastChance ??= entry;
          continue;
        }
        if (batch.has(hash)) continue;
        if (tried?.alone === true) {
          if (batch.size === 0) return new Map([[hash, text]]);
          continue;
        }
        batch.set(hash, text);
        if (batch.size >= size) return batch;
      }
      // Everything else goes first.
      return batch.size === 0 && lastChance !== undefined ? new Map([lastChance]) : batch;
    },
    failed(hashes, now) {
      for (const hash of hashes) {
        const tried = of(hash);
        tried.inVain += 1;
        if (tried.inVain >= 2) tried.alone = true;
        if (tried.inVain >= (tried.until === undefined ? MOST_TRIES : MOST_TRIES + LAST_TRIES)) setAside(hash, now);
      }
    },
    separate(hashes) {
      for (const hash of hashes) of(hash).alone = true;
    },
    refusedAlone(hash) {
      const tried = of(hash);
      tried.refused += 1;
      return tried.refused >= REFUSALS_ALONE;
    },
    setAside,
    isAside: (hash) => known.get(hash)?.until !== undefined,
    nextChance(hashes) {
      let next = Infinity;
      for (const hash of hashes) next = Math.min(next, known.get(hash)?.until ?? Infinity);
      return next === Infinity ? undefined : next;
    },
  };
}
