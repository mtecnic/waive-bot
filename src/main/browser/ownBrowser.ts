import type { ApprovalToken } from '../../shared/approvals';
import type { BrowserCommand, BrowserResult } from '../../shared/browser';

/**
 * Driving the owner's own, signed-in browser (requirement S5, second half).
 *
 * AN INTERFACE ONLY. Attaching to a real browser needs that browser started
 * with its remote-control port open, or an extension in it; neither exists
 * in this build and neither can be tested in this environment. What is fixed
 * here is the seam, so that the day an implementation exists it is held to
 * the same rules as the bots' own browser window: the same commands, the
 * same numbered links and fields, the same allowed sites and approvals,
 * judged in the main process. Until then `unavailableOwnBrowser` is the only
 * implementation and every command is refused.
 */
export interface OwnBrowser {
  status(): { available: boolean; reason: string; needs?: readonly string[] };
  /** Never rejects. */
  command(botId: string, command: BrowserCommand): Promise<BrowserResult>;
  dispose(): void;
}

export type OwnBrowserRefusal = 'unavailable' | 'off' | 'needs-approval' | 'not-attached' | 'site-not-allowed' | 'failed';
export type OwnBrowserAnswer = { ok: true } | { ok: false; reason: OwnBrowserRefusal; message: string };

/**
 * What an implementation has to offer before any command is carried out in
 * the owner's browser. The three steps are separate on purpose:
 *
 * - `attach` connects to the browser at all. It carries an approval the
 *   main process issued for exactly "attach this bot to my browser"; a
 *   setting alone, or anything a page or a model says, never attaches.
 * - `consent` records the owner's yes for one site. A signed-in browser
 *   holds every account the owner has, so a yes for one site covers that
 *   site only, and a bot sees no tab of any other site, not even its title.
 * - `detach` ends it, for one bot, and is also what happens when the owner
 *   switches the feature off or the app closes.
 *
 * Nothing implements this in this version.
 */
export interface OwnBrowserDriver {
  status(): { available: boolean; reason: string; needs?: readonly string[] };
  attach(botId: string, approval: ApprovalToken): Promise<OwnBrowserAnswer>;
  /** `host` as the bots' own browser names a site (the host, with a port only when it is unusual). */
  consent(botId: string, host: string, approval: ApprovalToken): Promise<OwnBrowserAnswer>;
  /** Sites this bot may see in the owner's browser right now. */
  consented(botId: string): string[];
  detach(botId: string): Promise<void>;
  dispose(): void;
}

export const OWN_BROWSER_NOT_AVAILABLE = 'Using your own signed-in browser is not available in this version. Bots use their own separate browser window.';

/** What would have to exist first, in plain words, for the page that says the feature is missing. */
export const OWN_BROWSER_NEEDS: readonly string[] = [
  'A way to connect to your browser that you start yourself and can see is on (a browser extension, or the browser opened with remote control switched on).',
  'A yes from you each time a bot connects, and a yes for each website it may see there.',
  'Testing against real browsers, which has not been done.',
];

export const unavailableOwnBrowser: OwnBrowser = {
  status: () => ({ available: false, reason: OWN_BROWSER_NOT_AVAILABLE, needs: OWN_BROWSER_NEEDS }),
  command: () => Promise.resolve({ ok: false, reason: 'unavailable', message: OWN_BROWSER_NOT_AVAILABLE }),
  dispose: () => undefined,
};

/** The only driver there is: it attaches to nothing and says so. */
export function unavailableOwnBrowserDriver(): OwnBrowserDriver {
  const no: OwnBrowserAnswer = { ok: false, reason: 'unavailable', message: OWN_BROWSER_NOT_AVAILABLE };
  return {
    status: () => ({ available: false, reason: OWN_BROWSER_NOT_AVAILABLE, needs: OWN_BROWSER_NEEDS }),
    attach: () => Promise.resolve(no),
    consent: () => Promise.resolve(no),
    consented: () => [],
    detach: () => Promise.resolve(),
    dispose: () => undefined,
  };
}
