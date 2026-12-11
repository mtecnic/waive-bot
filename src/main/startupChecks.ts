import type { Settings } from '../shared/settings';

/**
 * Whether any bot could use the browser at all: it has one of the browser
 * tools on its list and is allowed on the network. Only then is the browser
 * checked at start-up; a profile whose bots never browse has nothing to
 * check, and no hidden window is opened for it.
 */
export function botsUseBrowser(settings: Pick<Settings, 'bots'>): boolean {
  return settings.bots.some((bot) => !bot.chatOnly && bot.network.mode !== 'off' && bot.tools.some((tool) => tool.startsWith('browser_')));
}

/** How long whoever asked waits for the check of the bots' browser before going on without its answer. */
export const BROWSER_CHECK_WAIT_MS = 12_000;

export const BROWSER_CHECK_NOTICE =
  'The separate browser window that bots use could not be opened on this computer, so bots cannot browse sites for now. Everything else works. Restarting the app sometimes helps.';

/**
 * Runs the check of the bots' browser once at start-up (ledger row P-367).
 * Returns the sentence to show the owner when the check said no, or null
 * when it passed or gave no answer in time. Never rejects, and never waits
 * longer than `waitMs`: a check that hangs is logged and the app starts.
 *
 * The earlier project shipped a browser tool whose browser was not
 * installed; every call failed quietly for months. Here the answer is known,
 * logged and shown before the first bot ever asks for a page.
 */
export async function startupBrowserCheck(
  check: () => Promise<{ ok: boolean; detail: string }>,
  log: (message: string, err?: unknown) => void,
  waitMs: number = BROWSER_CHECK_WAIT_MS,
): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), waitMs);
  });
  try {
    const result = await Promise.race([check(), late]);
    if (result === 'late') {
      log('the check of the bots\' browser did not finish in time; it is made again at first use');
      return null;
    }
    if (result.ok) {
      log('the bots\' browser was checked at start-up: a window opened and its page could be read');
      return null;
    }
    log(`the bots' browser failed its start-up check: ${result.detail.slice(0, 200)}`);
    return BROWSER_CHECK_NOTICE;
  } catch (err) {
    log('the check of the bots\' browser could not be run', err);
    return BROWSER_CHECK_NOTICE;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
