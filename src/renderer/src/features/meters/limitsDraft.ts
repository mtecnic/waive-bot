import { BudgetLimits } from '../../../../shared/budgets';

type FlatKey = 'perTaskCostUsd' | 'perDayCostUsd' | 'perTaskTokens' | 'perDayTokens' | 'maxWorkers' | 'maxDepth' | 'maxRetries' | 'stepBudget';
type RoundKey = keyof BudgetLimits['extraRounds'];

/** Every field of the limits, in plain words. A field missing here would be a limit nobody can see or change. */
export const LIMIT_FIELDS: { key: FlatKey; label: string; hint: string; money?: boolean }[] = [
  { key: 'perTaskCostUsd', label: 'Most to spend on one task (US dollars)', hint: 'Applies to models you entered a price for.', money: true },
  { key: 'perDayCostUsd', label: 'Most to spend in one day (US dollars)', hint: 'All bots together, from midnight to midnight.', money: true },
  { key: 'perTaskTokens', label: 'Most tokens for one task', hint: 'Applies to every model, including ones on this PC.' },
  { key: 'perDayTokens', label: 'Most tokens in one day', hint: 'All bots together.' },
  { key: 'maxWorkers', label: 'Tasks running at the same time', hint: 'Chats, scheduled tasks and helper bots all count.' },
  { key: 'maxDepth', label: 'How many levels a bot may hand work down', hint: '0 means bots never hand work to other bots.' },
  { key: 'maxRetries', label: 'Tries after a failed request', hint: 'How often a request that failed is sent again.' },
  { key: 'stepBudget', label: 'Steps in one go', hint: 'How many times a bot may act before it stops to report.' },
];

export const ROUND_FIELDS: { key: RoundKey; label: string }[] = [
  { key: 'chat', label: 'Extra goes in a chat, while it is making progress' },
  { key: 'scheduled', label: 'Extra goes for a scheduled task' },
  { key: 'subagent', label: 'Extra goes for a helper bot' },
];

export type Draft = Record<FlatKey | `round-${RoundKey}`, string>;

export function toDraft(limits: BudgetLimits): Draft {
  return {
    perTaskCostUsd: String(limits.perTaskCostUsd),
    perDayCostUsd: String(limits.perDayCostUsd),
    perTaskTokens: String(limits.perTaskTokens),
    perDayTokens: String(limits.perDayTokens),
    maxWorkers: String(limits.maxWorkers),
    maxDepth: String(limits.maxDepth),
    maxRetries: String(limits.maxRetries),
    stepBudget: String(limits.stepBudget),
    'round-chat': String(limits.extraRounds.chat),
    'round-scheduled': String(limits.extraRounds.scheduled),
    'round-subagent': String(limits.extraRounds.subagent),
  };
}

export const num = (text: string): number => (text.trim() === '' ? Number.NaN : Number(text));

/** The draft as limits, or null when a value is missing or outside what the app accepts. */
export function parseLimitsDraft(draft: Draft): BudgetLimits | null {
  const parsed = BudgetLimits.safeParse({
    perTaskCostUsd: num(draft.perTaskCostUsd),
    perDayCostUsd: num(draft.perDayCostUsd),
    perTaskTokens: num(draft.perTaskTokens),
    perDayTokens: num(draft.perDayTokens),
    maxWorkers: num(draft.maxWorkers),
    maxDepth: num(draft.maxDepth),
    maxRetries: num(draft.maxRetries),
    stepBudget: num(draft.stepBudget),
    extraRounds: { chat: num(draft['round-chat']), scheduled: num(draft['round-scheduled']), subagent: num(draft['round-subagent']) },
  });
  return parsed.success ? parsed.data : null;
}
