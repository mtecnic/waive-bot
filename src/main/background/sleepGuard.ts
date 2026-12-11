import type { RunSummary } from '../../shared/runs';

/** The two calls of Electron's `powerSaveBlocker` this needs, so the rule can be tested without Electron. */
export interface SleepBlockerSeam {
  /** Starts keeping the computer awake and returns the id to stop it with. */
  start(): number;
  stop(id: number): void;
}

export interface SleepGuard {
  /** The list of work in flight changed (empty when the agent host is gone). */
  onRuns(runs: readonly Pick<RunSummary, 'state'>[]): void;
  /** The owner's switch may have changed. */
  onSettingsChanged(): void;
  /** Lets the computer sleep again whatever is running. Called when the app quits. */
  release(): void;
  /** Whether the computer is being kept awake right now. */
  active(): boolean;
}

/** A task that is waiting for the owner's answer is not working: keeping the computer awake for it would last all night. */
export function someTaskWorking(runs: readonly Pick<RunSummary, 'state'>[]): boolean {
  return runs.some((run) => run.state === 'running' || run.state === 'stopping');
}

/**
 * Keeps the computer from going to sleep only while a bot's task is really
 * running, and only when the owner switched that on. One blocker at most is
 * ever held, and every path that ends the need for it lets it go: the last
 * task ending, the task starting to wait for an answer, the agent host
 * going away, the switch being turned off, and the app quitting.
 */
export function createSleepGuard(options: { wanted(): boolean; blocker: SleepBlockerSeam; log?(message: string, err?: unknown): void }): SleepGuard {
  let held: number | null = null;
  let working = false;

  const apply = (): void => {
    let wanted: boolean;
    try {
      wanted = options.wanted();
    } catch {
      wanted = false;
    }
    const need = wanted && working;
    if (need && held === null) {
      try {
        held = options.blocker.start();
      } catch (err) {
        options.log?.('the computer could not be kept awake', err);
      }
    } else if (!need && held !== null) {
      const id = held;
      held = null;
      try {
        options.blocker.stop(id);
      } catch (err) {
        options.log?.('the computer could not be allowed to sleep again', err);
      }
    }
  };

  return {
    onRuns(runs) {
      working = someTaskWorking(runs);
      apply();
    },
    onSettingsChanged: apply,
    release() {
      working = false;
      apply();
    },
    active: () => held !== null,
  };
}
