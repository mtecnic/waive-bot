import type { ExtractionFailure, ParserLimits } from '../shared/attachments';

/** A refusal with a reason the rest of the app understands. Anything else thrown inside the parser is a fault. */
export class ParseFailure extends Error {
  constructor(
    readonly reason: ExtractionFailure,
    message: string,
  ) {
    super(message);
    this.name = 'ParseFailure';
  }
}

export interface Budget {
  readonly limits: ParserLimits;
  /** Throws 'timeout' or 'memory' when this job has used what it may. Called at page, entry and row boundaries. */
  check(): void;
}

export interface BudgetProbes {
  now(): number;
  memory(): { heapUsed: number; external: number };
}

const MB = 1024 * 1024;
/**
 * The parser stops itself a little before the process that started it would
 * end it: a refusal with a reason is a better answer than a killed process.
 */
const COOPERATIVE_SHARE = 0.85;

export const TIMEOUT_MESSAGE = 'This file took too long to read, so reading it was stopped.';
export const MEMORY_MESSAGE = 'This file needed more memory than is allowed for reading one file, so reading it was stopped.';

/**
 * Time is wall-clock time since the job began: processor time is not
 * measured, here or by the supervisor. Memory is what the process reports
 * about itself; the hard bound on the heap is the flag the process was
 * started with, and memory held outside the heap (inflated parts, pixel
 * data) is bounded only by this check and by the size caps on each read.
 */
export function createBudget(limits: ParserLimits, inputBytes: number, probes?: Partial<BudgetProbes>): Budget {
  const now = probes?.now ?? ((): number => Date.now());
  const memory = probes?.memory ?? ((): { heapUsed: number; external: number } => process.memoryUsage());
  const started = now();
  const deadline = started + limits.wallMs * COOPERATIVE_SHARE;
  const heapCap = limits.heapMb * MB * COOPERATIVE_SHARE;
  // The input itself, and copies a reader makes of it, live outside the heap.
  const externalCap = limits.heapMb * MB + inputBytes * 4;
  return {
    limits,
    check(): void {
      if (now() > deadline) throw new ParseFailure('timeout', TIMEOUT_MESSAGE);
      const used = memory();
      if (used.heapUsed > heapCap || used.external > externalCap) throw new ParseFailure('memory', MEMORY_MESSAGE);
    },
  };
}
