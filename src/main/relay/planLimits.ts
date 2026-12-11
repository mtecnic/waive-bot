import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { PlanId, PlanLine } from '../../shared/relay';
import { writeFileAtomic } from '../settingsStore';

/**
 * Relay metering (ledger row P-383, from the earlier project's plan
 * limits and usage checker). Four mechanics are kept:
 *
 * 1. ONE table, `PLAN_LIMITS`, is the only source of truth. Enforcement and
 *    every line of display text read it; no number is written anywhere else.
 * 2. The display text is generated from the table (`limitLines`), so what
 *    the owner is told can never drift from what is enforced.
 * 3. A grandfathering flag: when a limit arrives later than what a profile
 *    already has, the profile keeps what it had (a recorded floor), and no
 *    more.
 * 4. A pre-check before the work and the increment after it, so work that
 *    did not happen is never counted.
 *
 * Two lessons are applied rather than copied:
 *
 * - A plan must not list a feature that has no code behind it. A line in a
 *   plan is a commitment, so ONLY limits that this
 *   client enforces are in the table. Nothing else is promised anywhere.
 * - Unreadable limits must not mean "no limit". Here an unreadable usage file
 *   means the built-in limits apply to a count that starts again at zero
 *   for this run. It never means "unlimited" (do-not-copy X-44).
 *
 * THERE IS NO SERVICE AND NOTHING IS SOLD. The numbers are what this client
 * would enforce if a relay existed; they are not an offer.
 */

export const LIMIT_KEYS = ['pairedDevices', 'pushesPerMonth', 'mailHintsPerMonth', 'relayedWebhooksPerMonth'] as const;
export type LimitKey = (typeof LIMIT_KEYS)[number];

/** A number is a ceiling. Null is "no limit on this plan", and is only ever written here, in this table. */
export type PlanLimits = Readonly<Record<LimitKey, number | null>>;

export const PLAN_LIMITS: Readonly<Record<PlanId, PlanLimits>> = {
  free: { pairedDevices: 1, pushesPerMonth: 0, mailHintsPerMonth: 0, relayedWebhooksPerMonth: 0 },
  pro: { pairedDevices: 3, pushesPerMonth: 3000, mailHintsPerMonth: 10_000, relayedWebhooksPerMonth: 1000 },
  team: { pairedDevices: 10, pushesPerMonth: 30_000, mailHintsPerMonth: 100_000, relayedWebhooksPerMonth: 10_000 },
};

interface LimitWords {
  /** For the plan table on the page. */
  label: string;
  /** 'now': how many exist at this moment. 'month': how many happened this calendar month. */
  period: 'now' | 'month';
  line(limit: number): string;
  none: string;
  unlimited: string;
}

/** The words for each limit. No number appears here: the numbers come from the table. */
export const LIMIT_WORDS: Readonly<Record<LimitKey, LimitWords>> = {
  pairedDevices: {
    label: 'Paired devices',
    period: 'now',
    line: (n) => `${n.toLocaleString('en-US')} paired ${n === 1 ? 'device' : 'devices'}`,
    none: 'No paired devices',
    unlimited: 'Any number of paired devices',
  },
  pushesPerMonth: {
    label: 'Notifications sent to your devices this month',
    period: 'month',
    line: (n) => `${n.toLocaleString('en-US')} ${n === 1 ? 'notification' : 'notifications'} to your devices each month`,
    none: 'No notifications to your devices',
    unlimited: 'Any number of notifications to your devices',
  },
  mailHintsPerMonth: {
    label: 'New-mail hints received this month',
    period: 'month',
    line: (n) => `${n.toLocaleString('en-US')} new-mail ${n === 1 ? 'hint' : 'hints'} each month`,
    none: 'No new-mail hints',
    unlimited: 'Any number of new-mail hints',
  },
  relayedWebhooksPerMonth: {
    label: 'Webhooks received through the relay this month',
    period: 'month',
    line: (n) => `${n.toLocaleString('en-US')} relayed ${n === 1 ? 'webhook' : 'webhooks'} each month`,
    none: 'No relayed webhooks',
    unlimited: 'Any number of relayed webhooks',
  },
};

/** The plan's limits as sentences, generated from the table and from nothing else. */
export function limitLines(plan: PlanId): string[] {
  const limits = PLAN_LIMITS[plan];
  return LIMIT_KEYS.map((key) => {
    const limit = limits[key];
    const words = LIMIT_WORDS[key];
    if (limit === null) return words.unlimited;
    return limit === 0 ? words.none : words.line(limit);
  });
}

/** The highest ceiling any plan gives for a limit. A recorded floor is never honoured above it. */
function highestCeiling(key: LimitKey): number {
  let top = 0;
  for (const plan of Object.keys(PLAN_LIMITS) as PlanId[]) {
    const limit = PLAN_LIMITS[plan][key];
    if (limit !== null && limit > top) top = limit;
  }
  return top;
}

/**
 * The ceiling that applies: the plan's, or the recorded floor when the
 * profile already had more than the plan allows (grandfathering).
 */
export function effectiveLimit(plan: PlanId, key: LimitKey, floor: number | undefined): { limit: number | null; grandfathered: boolean } {
  const limit = PLAN_LIMITS[plan][key];
  if (limit === null) return { limit: null, grandfathered: false };
  const kept = floor !== undefined && Number.isSafeInteger(floor) && floor > 0 ? Math.min(floor, highestCeiling(key)) : 0;
  return kept > limit ? { limit: kept, grandfathered: true } : { limit, grandfathered: false };
}

/** What a pre-check says. The same fields the earlier project's checker returned, so the caller can explain a refusal. */
export interface PrecheckResult {
  allowed: boolean;
  plan: PlanId;
  key: LimitKey;
  grandfathered: boolean;
  used: number;
  limit: number | null;
  requested: number;
  projected: number;
  /** After this request, when allowed; before it, when refused. Null with no limit. */
  remaining: number | null;
  message?: string;
}

const Counts = z.partialRecord(z.enum(LIMIT_KEYS), z.number().int().min(0).max(Number.MAX_SAFE_INTEGER));
const UsageFile = z.object({
  v: z.literal(1),
  /** The calendar month (UTC) the counts belong to, as YYYY-MM. */
  period: z.string().regex(/^\d{4}-\d{2}$/),
  counts: Counts.default({}),
  /** What this profile already had when a limit was introduced. */
  floors: Counts.default({}),
});
type UsageFile = z.infer<typeof UsageFile>;

export interface UsageMeterOptions {
  /** `<userData>/relay/usage.json`. */
  file: string;
  now(): Date;
  log(message: string, err?: unknown): void;
}

export interface UsageMeter {
  /**
   * Before the work. `current` is given for limits counted "now" (how many
   * devices are paired); monthly limits are counted here.
   */
  precheck(plan: PlanId, key: LimitKey, requested?: number, current?: number): Promise<PrecheckResult>;
  /** After the work, and only when it happened. */
  increment(key: LimitKey, amount?: number): Promise<void>;
  /** Records what the profile already has, so a limit introduced later does not take it away. Never lowers a floor. */
  grandfather(key: LimitKey, had: number): Promise<void>;
  /** One line per limit, for the page. */
  lines(plan: PlanId, current: Partial<Record<LimitKey, number>>): Promise<PlanLine[]>;
  /** True when the stored usage could not be read this run and the built-in limits are being applied to a fresh count. */
  degraded(): boolean;
}

function periodOf(date: Date): string {
  return date.toISOString().slice(0, 7);
}

function refusal(key: LimitKey, limit: number): string {
  const words = LIMIT_WORDS[key];
  if (limit === 0) return `${words.none} on this plan.`;
  return words.period === 'month' ? `This month's limit has been reached: ${words.line(limit)}.` : `The limit has been reached: ${words.line(limit)}.`;
}

export function createUsageMeter(options: UsageMeterOptions): UsageMeter {
  let state: UsageFile | null = null;
  let unreadable = false;
  let queue: Promise<unknown> = Promise.resolve();

  const fresh = (): UsageFile => ({ v: 1, period: periodOf(options.now()), counts: {}, floors: {} });

  const load = async (): Promise<UsageFile> => {
    if (state === null) {
      try {
        state = UsageFile.parse(JSON.parse(await readFile(options.file, 'utf8')));
      } catch (err) {
        const missing = typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT';
        if (!missing) {
          // X-44: unreadable never means unlimited. The built-in table applies, to a count that starts again.
          unreadable = true;
          options.log('relay: the usage file could not be read; the built-in limits apply to a fresh count');
        }
        state = fresh();
      }
    }
    // The period turns over lazily, on the first use after the boundary. Floors are not counts and stay.
    const period = periodOf(options.now());
    if (state.period !== period) state = { ...state, period, counts: {} };
    return state;
  };

  const save = async (): Promise<void> => {
    if (state === null) return;
    try {
      await writeFileAtomic(options.file, `${JSON.stringify(state, null, 2)}\n`);
    } catch (err) {
      // The count in memory still holds for this run; a failed write must not turn into "no limit".
      options.log('relay: the usage file could not be written', err);
    }
  };

  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const usedOf = (file: UsageFile, key: LimitKey, current: number | undefined): number => (LIMIT_WORDS[key].period === 'now' ? Math.max(0, Math.floor(current ?? 0)) : (file.counts[key] ?? 0));

  return {
    precheck: (plan, key, requested = 1, current) =>
      serial(async () => {
        const file = await load();
        const asked = Number.isSafeInteger(requested) && requested > 0 ? requested : 1;
        const used = usedOf(file, key, current);
        const { limit, grandfathered } = effectiveLimit(plan, key, file.floors[key]);
        const projected = used + asked;
        if (limit === null) return { allowed: true, plan, key, grandfathered, used, limit, requested: asked, projected, remaining: null };
        if (projected > limit) return { allowed: false, plan, key, grandfathered, used, limit, requested: asked, projected, remaining: Math.max(0, limit - used), message: refusal(key, limit) };
        return { allowed: true, plan, key, grandfathered, used, limit, requested: asked, projected, remaining: limit - projected };
      }),
    increment: (key, amount = 1) =>
      serial(async () => {
        // A limit counted "now" has no counter: the thing itself (a stored device) is the count.
        if (LIMIT_WORDS[key].period === 'now') return;
        const file = await load();
        const add = Number.isSafeInteger(amount) && amount > 0 ? amount : 1;
        file.counts[key] = Math.min(Number.MAX_SAFE_INTEGER, (file.counts[key] ?? 0) + add);
        await save();
      }),
    grandfather: (key, had) =>
      serial(async () => {
        const file = await load();
        if (!Number.isSafeInteger(had) || had <= (file.floors[key] ?? 0)) return;
        file.floors[key] = had;
        await save();
      }),
    lines: (plan, current) =>
      serial(async () => {
        const file = await load();
        return LIMIT_KEYS.map((key): PlanLine => {
          const { limit, grandfathered } = effectiveLimit(plan, key, file.floors[key]);
          return { key, label: LIMIT_WORDS[key].label, limit, used: usedOf(file, key, current[key]), grandfathered };
        });
      }),
    degraded: () => unreadable,
  };
}
