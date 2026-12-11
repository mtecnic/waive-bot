import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';

// Saves run one after another: each reads the settings the previous one
// stored, so two quick ticks in the table cannot overwrite each other.
let queue: Promise<unknown> = Promise.resolve();

/** Applies `change` to the settings as they are now and saves. False when nothing could be saved. */
export function changeSettings(change: (current: Settings) => Settings): Promise<boolean> {
  const job = async (): Promise<boolean> => {
    const app = useAppStore.getState();
    const settings = app.settings;
    if (settings === null) return false;
    const next = change(settings);
    if (next === settings) return true;
    return app.saveSettings(next);
  };
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  return run;
}
