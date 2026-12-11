/**
 * Asking a provider for its models, and asking again when the first answer
 * is no use.
 *
 * The first listing is made as the window opens, when the agent host or the
 * model server may not be up yet. A listing that fails, or comes back
 * empty, used to stay that way until somebody pressed Refresh: the chosen
 * model was then shown as "unavailable" although nothing was wrong. So such
 * an answer is asked for again after a short, growing wait, a handful of
 * times, and then left alone (a server that really is down is not polled
 * for ever; Refresh, a settings change or the host coming up asks anew).
 *
 * No React and no store in here: the caller is told each state to show.
 */

/** The waits before each further try. After the last one the answer stands. */
export const MODEL_LIST_RETRY_DELAYS_MS: readonly number[] = [500, 1000, 2000, 4000];

export type ListOutcome<T> = { status: 'loading' } | { status: 'ready'; models: T[] } | { status: 'error'; error: unknown };

export interface ModelListRetryDeps<T> {
  list(providerId: string): Promise<T[]>;
  /** Called with every state worth showing. Never called for a request that a newer one has overtaken. */
  show(providerId: string, outcome: ListOutcome<T>): void;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  delaysMs?: readonly number[];
}

export interface ModelListRetry {
  /** Lists now, from the first try. A listing or a wait already under way for this provider is dropped. */
  load(providerId: string): Promise<void>;
  /** Forgets a provider: nothing more is shown for it and no further try is made. */
  cancel(providerId: string): void;
  /** Whether a further try is still waiting for this provider. */
  waiting(providerId: string): boolean;
}

export function createModelListRetry<T>(deps: ModelListRetryDeps<T>): ModelListRetry {
  const delays = deps.delaysMs ?? MODEL_LIST_RETRY_DELAYS_MS;
  const seqs = new Map<string, number>();
  const timers = new Map<string, unknown>();

  const dropTimer = (providerId: string): void => {
    const handle = timers.get(providerId);
    if (handle === undefined) return;
    timers.delete(providerId);
    deps.clearTimer(handle);
  };

  const attempt = async (providerId: string, seq: number, tried: number): Promise<void> => {
    const current = (): boolean => seqs.get(providerId) === seq;
    let outcome: ListOutcome<T>;
    try {
      outcome = { status: 'ready', models: await deps.list(providerId) };
    } catch (error) {
      outcome = { status: 'error', error };
    }
    if (!current()) return;
    deps.show(providerId, outcome);
    const useless = outcome.status === 'error' || (outcome.status === 'ready' && outcome.models.length === 0);
    const wait = delays[tried];
    if (!useless || wait === undefined) return;
    // What was just shown stays while the next try is waited for and made: no flicker back to "loading".
    timers.set(
      providerId,
      deps.setTimer(() => {
        timers.delete(providerId);
        if (current()) void attempt(providerId, seq, tried + 1);
      }, wait),
    );
  };

  return {
    load(providerId) {
      const seq = (seqs.get(providerId) ?? 0) + 1;
      seqs.set(providerId, seq);
      dropTimer(providerId);
      deps.show(providerId, { status: 'loading' });
      return attempt(providerId, seq, 0);
    },
    cancel(providerId) {
      seqs.set(providerId, (seqs.get(providerId) ?? 0) + 1);
      dropTimer(providerId);
    },
    waiting: (providerId) => timers.has(providerId),
  };
}
