/**
 * The seam between desktop control and a real desktop (requirement S6).
 *
 * A driver finds windows, reads their controls through the system's
 * accessibility interface, takes a picture of one window and carries out one
 * action on one control. It decides nothing: which app may be looked at,
 * which control may be touched and whether the owner said yes are settled by
 * the service around it (service.ts, policy.ts) before a driver is asked.
 *
 * THIS BUILD SHIPS NO REAL DRIVER. `unavailableDesktopDriver` is the only
 * one in a packaged app, so desktop control is "not available" on every
 * system. A real driver (UI Automation on Windows) has to be written and
 * tested on that system; nothing here was run against a real desktop.
 */
export interface DesktopWindow {
  /** The driver's own name for the window, valid until the window closes. Never shown to a bot. */
  handle: string;
  /** The program's file name, without a path ("EXCEL.EXE"). */
  processName: string;
  processId: number;
  title: string;
}

export interface DesktopControl {
  /** The driver's own name for the control within its window. Never shown to a bot. */
  ref: string;
  role: string;
  /** What the app calls the control. Untrusted. */
  name: string;
  value?: string;
  /** The control holds a password or is marked as protected by the system. */
  isPassword: boolean;
  enabled: boolean;
}

export type DesktopDriverAction =
  | { kind: 'click'; ref: string }
  | { kind: 'type'; ref: string; text: string }
  | { kind: 'key'; key: string }
  | { kind: 'scroll'; ref?: string; direction: 'up' | 'down'; amount: number };

export interface DesktopDriver {
  /** Whether this driver can work at all on this computer, and why not when it cannot. */
  availability(): { available: boolean; reason?: string };
  windows(): Promise<DesktopWindow[]>;
  /** The controls of one window, in reading order, at most `limit`. */
  controls(handle: string, limit: number): Promise<{ controls: DesktopControl[]; truncated: boolean }>;
  /** A PNG of that one window, or null when none can be taken. Never the whole screen. */
  screenshot(handle: string): Promise<Uint8Array | null>;
  act(handle: string, action: DesktopDriverAction): Promise<{ ok: boolean; message?: string }>;
  dispose(): void;
}

/** One plain sentence for the owner. The honest state on every system, Windows included. */
export const DESKTOP_NOT_AVAILABLE = 'Working with apps on your screen is not available in this version: the part that reads and clicks in other apps has not been built and tested for Windows or any other system yet.';

export const unavailableDesktopDriver: DesktopDriver = {
  availability: () => ({ available: false, reason: DESKTOP_NOT_AVAILABLE }),
  windows: () => Promise.resolve([]),
  controls: () => Promise.resolve({ controls: [], truncated: false }),
  screenshot: () => Promise.resolve(null),
  act: () => Promise.resolve({ ok: false, message: DESKTOP_NOT_AVAILABLE }),
  dispose: () => undefined,
};

/**
 * The driver a packaged app uses on a given system. There is no branch in
 * it on purpose: until a driver has been written for a system and tested on
 * that system, every system gets the one that does nothing.
 */
export function desktopDriverFor(_platform: NodeJS.Platform): DesktopDriver {
  return unavailableDesktopDriver;
}
