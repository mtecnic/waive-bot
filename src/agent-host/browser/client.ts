import type { BrowserCommand, BrowserResult } from '../../shared/browser';
import type { BrowserClient } from '../contracts';
import type { MainLink } from '../mainLink';

const UNAVAILABLE: BrowserResult = { ok: false, reason: 'unavailable', message: 'The browser could not be reached. Try again in a moment.' };

/**
 * The host's end of the browser tool. The window lives in the main process;
 * all this does is pass one command on and hand the answer back. Whether an
 * address may be opened is decided there, on the command itself, so nothing
 * on this side can open a page main would refuse.
 */
export function createBrowserClient(link: Pick<MainLink, 'browserCommand'>): BrowserClient {
  /** Learned from main's own answer: a main process without a browser says 'unavailable' to everything. */
  let available = true;
  return {
    available: () => available,
    async command(botId: string, command: BrowserCommand, signal?: AbortSignal): Promise<BrowserResult> {
      if (signal?.aborted === true) return { ok: false, reason: 'unavailable', message: 'Stopped.' };
      let result: BrowserResult;
      try {
        result = await link.browserCommand(botId, command);
      } catch {
        return UNAVAILABLE;
      }
      available = result.ok || result.reason !== 'unavailable';
      return result;
    },
  };
}
