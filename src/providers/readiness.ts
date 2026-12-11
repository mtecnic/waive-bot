import type { RoleReadiness as RoleLine } from '../shared/insights';
import type { RoleReadiness } from '../shared/providersExtra';
import type { ModelRef, ModelRole, Settings } from '../shared/settings';
import { resolveModel } from './router';

const ROLES: readonly ModelRole[] = ['main', 'planner', 'fast', 'vision'];

/**
 * One line per model role: which model it resolves to and whether that model
 * answers. `reach` is the caller's cheap reachability check; roles sharing a
 * model are checked once.
 *
 * The point is that this is shown, not logged: in an earlier project dozens
 * of "provider is down" warnings sat for weeks in a log nobody opened while
 * sessions ran on whatever still answered. Never rejects.
 */
export async function roleReadiness(
  settings: Settings,
  reach: (ref: ModelRef) => Promise<{ reachable: boolean; detail: string }>,
): Promise<RoleReadiness[]> {
  const checks = new Map<ModelRef, Promise<{ reachable: boolean; detail: string }>>();
  const check = (ref: ModelRef): Promise<{ reachable: boolean; detail: string }> => {
    let pending = checks.get(ref);
    if (pending === undefined) {
      pending =
        resolveModel(settings, ref) === undefined
          ? Promise.resolve({ reachable: false, detail: 'The provider of this model was removed or switched off.' })
          : Promise.resolve()
              .then(() => reach(ref))
              .catch(() => ({ reachable: false, detail: 'The check could not be run.' }));
      checks.set(ref, pending);
    }
    return pending;
  };

  return Promise.all(
    ROLES.map(async (role): Promise<RoleReadiness> => {
      const own = settings.roles[role];
      const ref = own ?? settings.roles.main;
      if (ref === undefined) return { role, resolvedFrom: 'none', detail: 'No model has been chosen.' };
      const result = await check(ref);
      return { role, ref, resolvedFrom: own !== undefined ? 'role' : 'main', reachable: result.reachable, detail: result.detail };
    }),
  );
}

export interface CheckReadinessDeps {
  settings: Settings;
  /** A cheap "does this model's server answer" check: a listing, never a prompt. May reject; that reads as unreachable. */
  reach(ref: ModelRef, signal: AbortSignal): Promise<{ reachable: boolean; detail: string }>;
  /** How long one server gets to answer. Short: this runs unasked, and a server that is down must not hold the answer back. */
  timeoutMs?: number;
  now(): Date;
  signal?: AbortSignal;
}

export const READINESS_TIMEOUT_MS = 5000;

/**
 * The readiness line for every role, in the shape the app shows without the
 * owner pressing anything: which model the role uses and whether its server
 * answers right now. Meant to be run when the app starts and whenever the
 * providers or the role choices change. Costs one listing per distinct
 * model, each with a short time limit, and never sends a prompt. Never
 * rejects.
 */
export async function checkReadiness(deps: CheckReadinessDeps): Promise<RoleLine[]> {
  const timeoutMs = deps.timeoutMs ?? READINESS_TIMEOUT_MS;
  const reach = (ref: ModelRef): Promise<{ reachable: boolean; detail: string }> => {
    const controller = new AbortController();
    const onOuter = (): void => controller.abort();
    if (deps.signal?.aborted === true) controller.abort();
    else deps.signal?.addEventListener('abort', onOuter, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<{ reachable: boolean; detail: string }>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ reachable: false, detail: 'It did not answer in time.' });
      }, timeoutMs);
    });
    return Promise.race([deps.reach(ref, controller.signal), late]).finally(() => {
      clearTimeout(timer);
      deps.signal?.removeEventListener('abort', onOuter);
    });
  };
  const lines = await roleReadiness(deps.settings, reach);
  const checkedAt = deps.now().toISOString();
  return lines.map((line): RoleLine => {
    if (line.ref === undefined) return { role: line.role, state: 'not-set', detail: line.detail };
    return {
      role: line.role,
      model: line.ref,
      state: line.reachable === true ? 'ready' : 'unreachable',
      ...(line.detail !== undefined && line.detail !== '' ? { detail: line.detail } : {}),
      checkedAt,
    };
  });
}

/** The lines before anything was checked: every role with a model reads "checking", so nothing is claimed either way. */
export function pendingReadiness(settings: Settings): RoleLine[] {
  return ROLES.map((role): RoleLine => {
    const ref = settings.roles[role] ?? settings.roles.main;
    return ref === undefined ? { role, state: 'not-set', detail: 'No model has been chosen.' } : { role, model: ref, state: 'checking' };
  });
}
