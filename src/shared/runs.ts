import { z } from 'zod';

export const RunKind = z.enum(['chat', 'scheduled', 'subagent', 'gateway', 'background', 'workflow']);
export type RunKind = z.infer<typeof RunKind>;

/** One piece of work in flight, as the fleet view shows it. */
export const RunSummary = z.object({
  id: z.string(),
  kind: RunKind,
  botId: z.string(),
  botName: z.string(),
  sessionId: z.string(),
  parentId: z.string().optional(),
  depth: z.number().int().min(0),
  /** ISO 8601. */
  startedAt: z.string(),
  state: z.enum(['running', 'waiting-approval', 'stopping']),
  step: z.number().int().min(0),
  title: z.string(),
  /**
   * The app started this turn by itself, because a background job came back to a conversation nobody was
   * writing in: the how-manieth such turn in a row it is (from 1). Absent for every other run.
   */
  carryOn: z.number().int().min(1).optional(),
});
export type RunSummary = z.infer<typeof RunSummary>;
