import type { RunnerCapabilities } from '../../../shared/sandbox';

/** How often the question is put again while the answer is still "being checked", and for how long at most. */
const ASK_AGAIN_MS = 1500;
const GIVE_UP_AFTER_MS = 3 * 60_000;

/**
 * Asks how commands are contained on this PC and hands every answer to `onAnswer`.
 *
 * Usually that is one answer. Right after the app's first start on a PC the protective container is still being
 * checked (`checking`), which can take a while; the question is then put again until the check has ended, so a
 * page that was opened early does not go on saying "checking" for good. Returns how to stop.
 */
export function watchRunnerStatus(onAnswer: (capabilities: RunnerCapabilities) => void, onSettled?: () => void): () => void {
  let live = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const started = Date.now();
  const ask = (): void => {
    window.waivebot.exec.status().then(
      (capabilities) => {
        if (!live) return;
        onAnswer(capabilities);
        if (capabilities.checking === true && Date.now() - started < GIVE_UP_AFTER_MS) timer = setTimeout(ask, ASK_AGAIN_MS);
        else onSettled?.();
      },
      () => {
        if (live) onSettled?.();
      },
    );
  };
  ask();
  return () => {
    live = false;
    if (timer !== undefined) clearTimeout(timer);
  };
}
