import { z } from 'zod';
import type { FinishReason } from './events';
import { type ModelRole } from './ids';

/**
 * Hard ceilings enforced by the orchestrator before every model call and
 * every spawn. They are never shown to the model.
 *
 * The defaults are design values chosen for a small-business desktop, not
 * measurements: revisit them once real usage figures exist.
 */
const limitFields = {
  /** Money ceilings apply only where a price is known; token ceilings always apply. */
  perTaskCostUsd: z.number().min(0).max(10_000),
  perDayCostUsd: z.number().min(0).max(100_000),
  perTaskTokens: z.number().int().min(1_000).max(1_000_000_000),
  perDayTokens: z.number().int().min(1_000).max(10_000_000_000),
  /** Runs alive at once across the whole fleet, sub-agents included. */
  maxWorkers: z.number().int().min(1).max(64),
  /** Delegation depth: 0 means a bot may not delegate at all. */
  maxDepth: z.number().int().min(0).max(8),
  maxRetries: z.number().int().min(0).max(10),
  /** Model calls per round of one turn. */
  stepBudget: z.number().int().min(1).max(200),
  /** Automatic extra rounds granted when a round ends with real progress, per kind of run. */
  extraRounds: z.object({
    chat: z.number().int().min(0).max(10),
    scheduled: z.number().int().min(0).max(10),
    subagent: z.number().int().min(0).max(10),
  }),
};

export const DEFAULT_LIMITS = {
  perTaskCostUsd: 1,
  perDayCostUsd: 5,
  perTaskTokens: 2_000_000,
  perDayTokens: 10_000_000,
  maxWorkers: 16,
  maxDepth: 3,
  maxRetries: 3,
  stepBudget: 50,
  extraRounds: { chat: 3, scheduled: 1, subagent: 0 },
} as const satisfies z.infer<z.ZodObject<typeof limitFields>>;

export const BudgetLimits = z.object({
  perTaskCostUsd: limitFields.perTaskCostUsd.default(DEFAULT_LIMITS.perTaskCostUsd),
  perDayCostUsd: limitFields.perDayCostUsd.default(DEFAULT_LIMITS.perDayCostUsd),
  perTaskTokens: limitFields.perTaskTokens.default(DEFAULT_LIMITS.perTaskTokens),
  perDayTokens: limitFields.perDayTokens.default(DEFAULT_LIMITS.perDayTokens),
  maxWorkers: limitFields.maxWorkers.default(DEFAULT_LIMITS.maxWorkers),
  maxDepth: limitFields.maxDepth.default(DEFAULT_LIMITS.maxDepth),
  maxRetries: limitFields.maxRetries.default(DEFAULT_LIMITS.maxRetries),
  stepBudget: limitFields.stepBudget.default(DEFAULT_LIMITS.stepBudget),
  extraRounds: limitFields.extraRounds.default({ ...DEFAULT_LIMITS.extraRounds }),
});
export type BudgetLimits = z.infer<typeof BudgetLimits>;

/** A bot's own, tighter or looser, values; anything unset falls back to the app-wide limits. */
export const BudgetLimitsPatch = z.object(limitFields).partial();
export type BudgetLimitsPatch = z.infer<typeof BudgetLimitsPatch>;

/**
 * US dollars per million tokens, typed in by the user. There is no bundled
 * price table: a model with no entry has an unknown cost, and local models
 * cost nothing.
 */
export const ModelPrice = z.object({
  inputPerMTok: z.number().min(0).max(100_000),
  cachedInputPerMTok: z.number().min(0).max(100_000).optional(),
  outputPerMTok: z.number().min(0).max(100_000),
});
export type ModelPrice = z.infer<typeof ModelPrice>;

/** One model call, as metered. Holds counts and names only. */
export interface UsageEvent {
  /** ISO 8601. */
  at: string;
  runId: string;
  taskId: string;
  botId: string;
  sessionId: string;
  /** 'memory': the model that finds memory by meaning (section 28), which is no `ModelRole`. */
  role: ModelRole | 'memory';
  provider: string;
  model: string;
  input: number;
  cachedInput?: number;
  output: number;
  reasoning?: number;
  durationMs: number;
  outcome: FinishReason;
  /** Absent when no price is known for the model. */
  costUsd?: number;
}

export const UsageTotals = z.object({
  input: z.number(),
  cachedInput: z.number().optional(),
  output: z.number(),
  reasoning: z.number().optional(),
  /** Sum over the calls whose price was known. */
  costUsd: z.number().optional(),
  /** False as soon as one call in the total had no known price: the figure is then a lower bound. */
  costKnown: z.boolean(),
  calls: z.number(),
});
export type UsageTotals = z.infer<typeof UsageTotals>;

export const MeterSnapshot = z.object({
  task: UsageTotals,
  bot: UsageTotals,
  day: UsageTotals,
  limits: BudgetLimits,
  context: z
    .object({
      used: z.number(),
      budget: z.number(),
      window: z.number().optional(),
      /** True when `used` comes from the estimator rather than a server count. */
      estimated: z.boolean(),
      parts: z.object({
        system: z.number(),
        tools: z.number(),
        messages: z.number(),
        note: z.number(),
        overhead: z.number(),
      }),
    })
    .optional(),
});
export type MeterSnapshot = z.infer<typeof MeterSnapshot>;

export type BudgetVerdict =
  | { allowed: true }
  /** `limit` names the ceiling that was hit (a BudgetLimits key); `message` is plain language for the user. */
  | { allowed: false; limit: string; message: string };

export interface UsageSummary {
  today: UsageTotals;
  byBot: Record<string, UsageTotals>;
  /** Most recent first; `day` is YYYY-MM-DD in local time. */
  days: { day: string; totals: UsageTotals }[];
  recentTasks: { taskId: string; sessionId: string; botId: string; totals: UsageTotals }[];
}

export function emptyTotals(): UsageTotals {
  return { input: 0, output: 0, costKnown: true, calls: 0 };
}
