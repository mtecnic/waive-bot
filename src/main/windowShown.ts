/**
 * Whether the app's own window is there for somebody to look at: it exists, it is shown, and it is not
 * minimised. A window closed to the notification area is hidden, not destroyed, and counts as not there; so does
 * a minimised one (on Windows a minimised window still reports itself as visible, so that is asked separately).
 * It does not have to be in front: the owner working in another program beside it is still at the PC with it.
 *
 * This is the main process's own look, at its own window. Nothing the agent host or a page says is part of it.
 * Used where "the owner is at the app" must not rest on the agent host's word alone (learnedGate.ts).
 */
export interface ShownWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
}

export function windowIsShown(win: ShownWindow | null | undefined): boolean {
  if (win === null || win === undefined) return false;
  try {
    return !win.isDestroyed() && win.isVisible() && !win.isMinimized();
  } catch {
    return false;
  }
}
