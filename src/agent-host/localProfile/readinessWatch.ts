import type { RoleReadiness } from '../../shared/insights';
import type { ModelRef, Settings } from '../../shared/settings';
import { checkReadiness, pendingReadiness } from '../../providers/readiness';
import type { Timers } from '../../providers/types';
import type { Log } from '../contracts';

export interface ReadinessWatchDeps {
  settings(): Settings;
  /** A cheap "does this model's server answer" check, supplied by the host. Never rejects. */
  reach(ref: ModelRef, signal: AbortSignal): Promise<{ reachable: boolean; detail: string }>;
  onUpdate(rows: RoleReadiness[]): void;
  /** The wait before the first check after start. Test builds may shorten it. */
  delayMs?: number;
  timers: Timers;
  now(): Date;
  log: Log;
}

export interface ReadinessWatch {
  start(): void;
  stop(): void;
  /** What is known right now, without contacting anything. */
  rows(): RoleReadiness[];
  onSettingsChanged(settings: Settings): void;
}

/** After start: long enough for the window to come up first, short enough that the line is there when Settings is opened. */
const START_DELAY_MS = 3000;
/** After a settings change: a person adding a provider changes several fields in a row. */
const CHANGE_DELAY_MS = 800;
/** While a role's server does not answer it is asked again at this pace, so starting the server is noticed without a button. */
const RETRY_UNREACHABLE_MS = 60_000;

/** What decides reachability: which model each role uses and where each enabled provider lives. Nothing else restarts a check. */
function fingerprint(settings: Settings): string {
  return JSON.stringify({
    roles: settings.roles,
    providers: settings.providers.map((p) => [p.id, p.enabled, p.baseUrl, p.adapter, p.auth]),
  });
}

/**
 * Keeps the owner told whether the model behind each role can be reached, so
 * a role whose server is down is seen in the app and not only in a log. In
 * the earlier project 64 "provider is down" warnings sat in a
 * log nobody opened while sessions ran on whatever still answered.
 *
 * Checks when the app starts and when the providers or the role choices
 * change; while something is unreachable it looks again once a minute. Each
 * check is a model listing with a short time limit: no prompt is ever sent.
 */
export function createReadinessWatch(deps: ReadinessWatchDeps): ReadinessWatch {
  let rows: RoleReadiness[] = [];
  let started = false;
  let timer: unknown = null;
  let running: AbortController | null = null;
  let seen = '';

  const publish = (next: RoleReadiness[]): void => {
    rows = next;
    try {
      deps.onUpdate(next.map((row) => ({ ...row })));
    } catch (err) {
      deps.log('readiness could not be reported', err);
    }
  };

  const schedule = (delayMs: number): void => {
    if (!started) return;
    if (timer !== null) deps.timers.clearTimeout(timer);
    timer = deps.timers.setTimeout(() => {
      timer = null;
      void check();
    }, delayMs);
  };

  const check = async (): Promise<void> => {
    if (!started) return;
    running?.abort();
    const controller = new AbortController();
    running = controller;
    const settings = deps.settings();
    seen = fingerprint(settings);
    try {
      const next = await checkReadiness({ settings, reach: deps.reach, now: deps.now, signal: controller.signal });
      // A newer check, or a stop, owns the answer now.
      if (running !== controller || !started) return;
      running = null;
      publish(next);
      if (next.some((row) => row.state === 'unreachable')) schedule(RETRY_UNREACHABLE_MS);
    } catch (err) {
      deps.log('readiness check failed', err);
    }
  };

  return {
    start() {
      if (started) return;
      started = true;
      seen = fingerprint(deps.settings());
      // Nothing is claimed before it was checked: the lines read "checking".
      rows = pendingReadiness(deps.settings());
      schedule(deps.delayMs ?? START_DELAY_MS);
    },
    stop() {
      started = false;
      if (timer !== null) deps.timers.clearTimeout(timer);
      timer = null;
      running?.abort();
      running = null;
    },
    rows: () => rows.map((row) => ({ ...row })),
    onSettingsChanged(settings) {
      if (!started || fingerprint(settings) === seen) return;
      seen = fingerprint(settings);
      // The old answer is about another model or another address.
      publish(pendingReadiness(settings));
      schedule(CHANGE_DELAY_MS);
    },
  };
}
