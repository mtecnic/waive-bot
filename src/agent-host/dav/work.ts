/**
 * How much is worked out for one question to a calendar or an address book.
 *
 * Whoever sends an invitation writes an entry's file, and everything the
 * agent host does for every bot runs in one process: a file made to take
 * minutes would stop all of them. So the readers in this folder count what
 * they do as they do it, inside their loops, and stop in the middle of an
 * entry when it is too much.
 *
 * Counted are steps, which are the same on every computer, and time, which
 * is what the owner notices. One entry over its limit is left out and the
 * rest is still read; the caller says that something was left out.
 */

/** This entry, or this question, needs more than is worked out for one. */
export class TooMuchWorkError extends Error {
  constructor() {
    super('More than is worked out at once.');
    this.name = 'TooMuchWorkError';
  }
}

/** A step is about one comparison. A real entry takes some thousands; one that has repeated daily for fifty years, about a hundred thousand. */
export const MAX_ENTRY_STEPS = 3_000_000;
/** One entry may not use up the time of all the others. */
export const MAX_ENTRY_MS = 500;
/** All entries of one question together. */
export const MAX_QUESTION_MS = 8000;
/** The clock is looked at after so many steps, which take well under a millisecond. */
const STEPS_BETWEEN_LOOKS = 1000;
/** So long the other bots wait at most before it is their turn. */
const MAX_TURN_MS = 25;

export interface WorkLimits {
  steps?: number;
  /** The moment, on `clock`, at which it is over. */
  until?: number;
  /** A test hands in its own. */
  clock?: () => number;
}

const realClock = (): number => performance.now();

/** What may be spent on one piece of work. Made anew for each entry; without anything said, the usual limits hold. */
export class Work {
  private readonly steps: number;
  private readonly until: number;
  private readonly clock: () => number;
  private unseen = 0;
  /** Steps taken so far. */
  done = 0;

  constructor(limits: WorkLimits = {}) {
    this.clock = limits.clock ?? realClock;
    this.steps = limits.steps ?? MAX_ENTRY_STEPS;
    this.until = limits.until ?? this.clock() + MAX_ENTRY_MS;
  }

  /** Call it before doing the `n` steps, never after. Throws when they are not to be done any more. */
  step(n = 1): void {
    this.done += n;
    if (this.done > this.steps) throw new TooMuchWorkError();
    this.unseen += n;
    if (this.unseen < STEPS_BETWEEN_LOOKS) return;
    this.unseen = 0;
    if (this.clock() > this.until) throw new TooMuchWorkError();
  }
}

/** One question: a time for all of its entries, and a share of it for each. */
export class Question {
  private readonly clock: () => number;
  private readonly until: number;
  private turnBegan: number;

  constructor(clock: () => number = realClock) {
    this.clock = clock;
    this.turnBegan = clock();
    this.until = this.turnBegan + MAX_QUESTION_MS;
  }

  /** What one entry may use. */
  entry(): Work {
    const now = this.clock();
    // A step at a time that is over already is one too many, however small the entry is.
    if (now > this.until) throw new TooMuchWorkError();
    return new Work({ until: Math.min(this.until, now + MAX_ENTRY_MS), clock: this.clock });
  }

  /** Between two entries: lets everything else in the process have its turn, and stops when the question was called off. */
  async pause(signal: AbortSignal, stopped: () => Error): Promise<void> {
    if (this.clock() - this.turnBegan >= MAX_TURN_MS) {
      await new Promise((resolve) => setImmediate(resolve));
      this.turnBegan = this.clock();
    }
    if (signal.aborted) throw stopped();
  }
}
