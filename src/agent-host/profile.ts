import { CHARS_PER_TOKEN } from '../providers/tokens';
import type { BudgetLimits } from '../shared/budgets';
import { DEFAULT_LIMITS } from '../shared/budgets';
import type { RunKind } from '../shared/runs';

/**
 * Every number the agent loop runs on, in one place. A constant that exists
 * here must not be repeated anywhere else: two copies of one limit drift, and
 * one then silently overrides the other.
 *
 * The standard profile starts from the earlier project's values
 * (hosted and large local models). They are design values until measured
 * here; a profile for small local models can replace any of them as data.
 */
export interface LoopProfile {
  /** Which profile this is. The loop and the prompt branch on it only where the two ways of working really differ. */
  kind: 'standard' | 'local';
  /**
   * 'model-default': thinking is left to the model and the owner's setting.
   * 'hybrid': thinking is on for planning steps and off for routine ones, so a small window is not spent on it.
   */
  thinkingDial: 'model-default' | 'hybrid';
  /**
   * How many tools a turn is offered at most, and the largest share of the
   * window their definitions may take. Null means no cap.
   */
  tools: { maxOffered: number | null; overheadShare: number | null };
  /** Whether malformed tool-call arguments are mended (and counted) before a call is refused. */
  argRepair: boolean;
  /** Model calls in one round. Never told to the model. */
  stepBudget: number;
  /** Automatic further rounds when a round ended with real progress, by kind of run. */
  extraRounds: { chat: number; scheduled: number; subagent: number };
  /** Steps handed back to the budget for calls that did not run (blocked, denied, skipped), at most. */
  maxRefunds: number;
  /** Empty replies in a row before a summary is forced. */
  emptyReplyCap: number;
  /** Times a model request that failed (rate limit, overload, timeout, network) is sent again. The owner's limit; one number, read per call. */
  maxRetries: number;
  /** "Continue" requests after an output cut-off, per turn. */
  cutoffContinues: number;
  /** Re-sends of a call that failed after output had started. */
  midstreamRetries: number;
  /**
   * When reasoning with no answer and no tool call counts as a thinking runaway: a share of the reply limit the
   * call was sent with, in characters, between a floor and a ceiling.
   */
  runaway: { fraction: number; charsPerToken: number; minChars: number; maxChars: number };
  /** Wall-clock cap of one model call; time the machine spent asleep is credited back. */
  wallClockMs: number;
  /** Read-only tool calls of one step that may run at once. */
  maxParallelTools: number;
  /** Tool calls in flight across the whole host. */
  toolSlots: number;
  /** Steering messages held for a running turn. */
  steerQueue: number;
  guard: {
    /** The Nth identical call with no change in between is blocked. */
    blockAt: number;
    /** This many blocks inside `blockDecayIterations` iterations halts the turn. */
    haltBlocks: number;
    blockDecayIterations: number;
    /** Failures in a row that pause one tool. */
    breakerFailures: number;
    /** Iterations a paused tool stays unavailable. */
    breakerPause: number;
    /** Counters that only add a note for the model; none of them blocks. */
    advisory: {
      alternationWindow: number;
      alternationAt: readonly number[];
      sameResultErrorAt: readonly number[];
      sameResultSuccessAt: readonly number[];
      sameErrorAt: readonly number[];
      consecutiveFailuresAt: readonly number[];
      /** Same output from command-like tools, however the call was spelled. Fires once per turn. */
      tallyAt: number;
      tallyTools: readonly string[];
      /** Fetches of one resolved path or URL in a turn. Fires once. */
      fetchAt: number;
    };
  };
  /** How often each kind of nudge may be given in one turn. */
  nudgeCaps: { todo: number; plan: number; announce: number; act: number; claim: number; verify: number; deliverable: number };
  retention: {
    /** Context pressure at which old tool output starts being replaced by stubs. */
    high: number;
    /** Pressure the eviction aims for. */
    low: number;
    minEvictChars: number;
    /** Most recent iterations whose output is never stubbed. */
    protectIterations: number;
    argHeadChars: number;
  };
  compaction: {
    /** Context pressure at which the conversation is summarised. */
    at: number;
    keepRecent: number;
    keepOnOverflow: number;
    toolClipChars: number;
    minReclaimTokens: number;
  };
  results: {
    trimAtChars: number;
    head: number;
    tail: number;
    contentCapChars: number;
    /** A single result may take at most this share of the context window. */
    contentCapShare: number;
    lineClip: number;
    /** Results longer than this go to a spill file and the model gets a preview. */
    spillAtChars: number;
    hardCapBytes: number;
    maxSpills: number;
  };
  subagent: { steps: number; timeoutMs: number; reportChars: number };
  reply: {
    reserveMin: number;
    reserveMax: number;
    /** Safety margin on the window when the prompt size was counted by the server. */
    marginMeasured: number;
    /** Wider margin when it is only estimated. */
    marginEstimated: number;
    /** Tokens allowed for what a chat template adds around the messages. */
    templateOverhead: number;
  };
}

export const STANDARD_PROFILE: LoopProfile = {
  kind: 'standard',
  thinkingDial: 'model-default',
  tools: { maxOffered: null, overheadShare: null },
  argRepair: false,
  stepBudget: DEFAULT_LIMITS.stepBudget,
  extraRounds: { ...DEFAULT_LIMITS.extraRounds },
  maxRefunds: 10,
  emptyReplyCap: 2,
  maxRetries: DEFAULT_LIMITS.maxRetries,
  cutoffContinues: 2,
  midstreamRetries: 2,
  runaway: { fraction: 0.75, charsPerToken: CHARS_PER_TOKEN, minChars: 12_000, maxChars: 48_000 },
  wallClockMs: 900_000,
  maxParallelTools: 4,
  toolSlots: 10,
  steerQueue: 5,
  guard: {
    blockAt: 3,
    haltBlocks: 5,
    blockDecayIterations: 8,
    breakerFailures: 3,
    breakerPause: 3,
    advisory: {
      alternationWindow: 8,
      alternationAt: [3, 5, 8],
      sameResultErrorAt: [3, 5, 8],
      sameResultSuccessAt: [5, 8],
      sameErrorAt: [3, 5, 8],
      consecutiveFailuresAt: [5, 9],
      tallyAt: 5,
      tallyTools: ['run_command'],
      fetchAt: 8,
    },
  },
  nudgeCaps: { todo: 4, plan: 4, announce: 2, act: 1, claim: 1, verify: 2, deliverable: 1 },
  retention: { high: 0.9, low: 0.72, minEvictChars: 600, protectIterations: 1, argHeadChars: 400 },
  compaction: { at: 0.85, keepRecent: 8, keepOnOverflow: 4, toolClipChars: 1000, minReclaimTokens: 2000 },
  results: {
    trimAtChars: 4000,
    head: 1500,
    tail: 1500,
    contentCapChars: 24_000,
    contentCapShare: 0.15,
    lineClip: 2000,
    spillAtChars: 32_000,
    hardCapBytes: 1_048_576,
    maxSpills: 40,
  },
  subagent: { steps: 10, timeoutMs: 600_000, reportChars: 4000 },
  reply: { reserveMin: 2048, reserveMax: 65_536, marginMeasured: 0.02, marginEstimated: 0.05, templateOverhead: 512 },
};

/**
 * The profile for models with a small window (16-32K), usually on the
 * owner's own PC. Where it differs from the standard profile:
 *
 * - One tool call at a time, in the order the model wrote them. Small models
 *   write calls that depend on each other in one reply far more often than
 *   they write independent ones.
 * - Thinking on the steps where being wrong is expensive only (see
 *   loop/thinking.ts); on one measured 50-step turn of the earlier
 *   project 38 minutes went to the model and 0.2 to tools.
 * - At most twelve tools, and their descriptions may take at most 35 % of
 *   the window together with the instructions.
 * - Old tool output is replaced by stubs earlier, single results are cut
 *   shorter and less is kept back for the reply.
 *
 * EVERY NUMBER HERE IS A DESIGN VALUE. None was measured against a real
 * small model in this build environment; the only proof is the scripted
 * 30-step run in test/unit/localProfile/windowFit.test.ts, which shows that
 * no request outgrows a 16,384-token window. Re-measure before relying on
 * them (ledger P-339).
 */
export const LOCAL_PROFILE: LoopProfile = {
  ...STANDARD_PROFILE,
  kind: 'local',
  thinkingDial: 'hybrid',
  tools: { maxOffered: 12, overheadShare: 0.35 },
  argRepair: true,
  maxParallelTools: 1,
  retention: { high: 0.7, low: 0.5, minEvictChars: 300, protectIterations: 1, argHeadChars: 200 },
  compaction: { at: 0.75, keepRecent: 6, keepOnOverflow: 2, toolClipChars: 500, minReclaimTokens: 800 },
  results: {
    ...STANDARD_PROFILE.results,
    trimAtChars: 2000,
    head: 800,
    tail: 800,
    contentCapChars: 6000,
    contentCapShare: 0.1,
    lineClip: 1000,
    spillAtChars: 12_000,
  },
  subagent: { ...STANDARD_PROFILE.subagent, steps: 8, reportChars: 2000 },
  reply: { ...STANDARD_PROFILE.reply, reserveMin: 1024, reserveMax: 8192 },
};

/** Characters of memory the trimmed prompt carries at most (the standard prompt takes what the memory service cut). */
export const LOCAL_MEMORY_CHARS = 1200;

/**
 * Which of the profile's "further rounds" entries a kind of run uses. A
 * background task has nobody watching, like a routine. A gateway reply
 * answers one message from outside and never continues by itself.
 */
export function extraRoundsFor(profile: LoopProfile, kind: RunKind): number {
  if (kind === 'gateway') return 0;
  // A workflow step, like a background task, has nobody watching.
  return profile.extraRounds[kind === 'background' || kind === 'workflow' ? 'scheduled' : kind];
}

/**
 * The profile for a turn with the user's limits laid over it. Limits are the
 * user's; the rest is the profile's. `local` picks the local profile; who
 * decides that is localProfile/select.ts.
 */
export function profileFor(limits: BudgetLimits, options?: { local?: boolean }): LoopProfile {
  return {
    ...(options?.local === true ? LOCAL_PROFILE : STANDARD_PROFILE),
    stepBudget: limits.stepBudget,
    extraRounds: { ...limits.extraRounds },
    maxRetries: limits.maxRetries,
  };
}
