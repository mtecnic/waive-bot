/**
 * The one permission the app's own page may ever be given: the microphone,
 * for push-to-talk, and only while the owner has voice switched on. A pure
 * function, so the rule can be tested without a window.
 *
 * Everything else a page can ask for (camera, screen capture, location,
 * notifications, USB, clipboard reading and the rest) stays refused, for
 * every page in every window, as before.
 */
export interface MediaPermissionAsk {
  /** Electron's name for what is asked. */
  permission: string;
  /** What kinds of media a 'media' request covers; a check names one kind. */
  mediaTypes: readonly string[];
  /** The page that asks is the top frame of its window, not something embedded in it. */
  isMainFrame: boolean;
  /** The address of the page that asks. */
  requestingUrl: string;
}

export function mediaPermissionAllowed(ask: MediaPermissionAsk, state: { voiceEnabled: boolean; isAppUrl(url: string): boolean }): boolean {
  if (!state.voiceEnabled) return false;
  if (ask.permission !== 'media') return false;
  // Sound only. A request that also asks for the camera, or names no kind at all, is refused whole.
  if (ask.mediaTypes.length !== 1 || ask.mediaTypes[0] !== 'audio') return false;
  if (!ask.isMainFrame) return false;
  return state.isAppUrl(ask.requestingUrl);
}
