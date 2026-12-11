import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { DesktopAppManifest } from '../../shared/desktop';
import type { DesktopControl, DesktopDriver, DesktopDriverAction, DesktopWindow } from './driver';

/**
 * A scripted desktop for tests: windows and controls from a JSON file, and a
 * record of every action a test's driver was asked to carry out. Used by the
 * unit tests and, through the desktop test override, by a test build of the app.
 * A packaged app never loads it (the override that names a scenario file is
 * not read there).
 *
 * It stands in for a driver, not for a desktop: nothing here shows that a
 * real window can be read or clicked.
 */
export const DesktopScenario = z
  .object({
    /** The apps this scenario treats as reviewed, in the place of the build's own (empty) list. */
    manifests: z.array(DesktopAppManifest).max(16).default([]),
    windows: z
      .array(
        z.object({
          handle: z.string().min(1).max(64),
          processName: z.string().min(1).max(260),
          processId: z.number().int().min(1),
          title: z.string().max(300),
          /** True for a window that stands for the app's own: it must never be controllable. */
          own: z.boolean().default(false),
          controls: z
            .array(
              z.object({
                ref: z.string().min(1).max(64),
                role: z.string().max(40),
                name: z.string().max(400),
                value: z.string().max(4000).optional(),
                isPassword: z.boolean().default(false),
                enabled: z.boolean().default(true),
              }),
            )
            .max(500)
            .default([]),
          /** Base64 of a PNG the "screenshot" returns. */
          screenshotBase64: z.string().max(2_000_000).optional(),
        }),
      )
      .max(32)
      .default([]),
  })
  .strict();
export type DesktopScenario = z.infer<typeof DesktopScenario>;

/** Reads a scenario file. Null when it is missing or not in the expected shape: the app then has no desktop at all. */
export function readDesktopScenario(file: string): DesktopScenario | null {
  try {
    const parsed = DesktopScenario.safeParse(JSON.parse(readFileSync(file, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

type ScenarioWindow = DesktopScenario['windows'][number];
type ScenarioControl = ScenarioWindow['controls'][number];

export interface FakeDesktopDriver extends DesktopDriver {
  /** Everything `act` was asked to do, in order. */
  acted(): { handle: string; action: DesktopDriverAction }[];
  /** Process ids of the scenario's windows marked `own`. */
  ownProcessIds(): number[];
  /** How often a picture was taken, per window handle. */
  pictures(): string[];
  /** Tests: the app redrew itself. The window's controls are replaced as given. */
  replaceControls(handle: string, controls: readonly Partial<ScenarioControl>[]): void;
  /** Tests: the window was closed. */
  closeWindow(handle: string): void;
  /** Tests: the next `act` fails with this message. */
  failNextAct(message: string): void;
}

/**
 * The smallest PNG there is (one transparent pixel), for a scenario window
 * that names no picture of its own.
 */
export const FAKE_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=';

const control = (raw: Partial<ScenarioControl>, at: number): ScenarioControl => ({
  ref: raw.ref ?? `c${at + 1}`,
  role: raw.role ?? 'button',
  name: raw.name ?? '',
  ...(raw.value !== undefined ? { value: raw.value } : {}),
  isPassword: raw.isPassword ?? false,
  enabled: raw.enabled ?? true,
});

export function createFakeDesktopDriver(scenario: DesktopScenario): FakeDesktopDriver {
  // A copy: a test that changes what the driver shows must not change the scenario it was made from.
  let windows: ScenarioWindow[] = scenario.windows.map((window) => ({ ...window, controls: window.controls.map((entry) => ({ ...entry })) }));
  const acted: { handle: string; action: DesktopDriverAction }[] = [];
  const pictures: string[] = [];
  let failure: string | null = null;
  let disposed = false;

  const find = (handle: string): ScenarioWindow | undefined => (disposed ? undefined : windows.find((window) => window.handle === handle));

  return {
    availability: () => ({ available: true }),
    windows: (): Promise<DesktopWindow[]> =>
      Promise.resolve(disposed ? [] : windows.map((window) => ({ handle: window.handle, processName: window.processName, processId: window.processId, title: window.title }))),
    controls(handle, limit): Promise<{ controls: DesktopControl[]; truncated: boolean }> {
      const window = find(handle);
      if (window === undefined) return Promise.resolve({ controls: [], truncated: false });
      const shown = window.controls.slice(0, Math.max(0, limit)).map((entry) => ({
        ref: entry.ref,
        role: entry.role,
        name: entry.name,
        // A stand-in for the worst driver there could be: it hands over a password box's value. The service must not pass it on.
        ...(entry.value !== undefined ? { value: entry.value } : {}),
        isPassword: entry.isPassword,
        enabled: entry.enabled,
      }));
      return Promise.resolve({ controls: shown, truncated: window.controls.length > shown.length });
    },
    screenshot(handle): Promise<Uint8Array | null> {
      const window = find(handle);
      if (window === undefined) return Promise.resolve(null);
      pictures.push(handle);
      return Promise.resolve(new Uint8Array(Buffer.from(window.screenshotBase64 ?? FAKE_PNG_BASE64, 'base64')));
    },
    act(handle, action): Promise<{ ok: boolean; message?: string }> {
      const window = find(handle);
      if (window === undefined) return Promise.resolve({ ok: false, message: 'The window is gone.' });
      if (failure !== null) {
        const message = failure;
        failure = null;
        return Promise.resolve({ ok: false, message });
      }
      if (action.kind !== 'key' && action.ref !== undefined) {
        const target = window.controls.find((entry) => entry.ref === action.ref);
        if (target === undefined) return Promise.resolve({ ok: false, message: 'The control is gone.' });
        // What a real box would do, so a test can see that the text arrived in the box that was named.
        if (action.kind === 'type') target.value = action.text;
      }
      acted.push({ handle, action: { ...action } });
      return Promise.resolve({ ok: true });
    },
    dispose: () => {
      disposed = true;
    },
    acted: () => acted.map((entry) => ({ handle: entry.handle, action: { ...entry.action } })),
    ownProcessIds: () => scenario.windows.filter((window) => window.own).map((window) => window.processId),
    pictures: () => [...pictures],
    replaceControls(handle, controls) {
      const window = windows.find((entry) => entry.handle === handle);
      if (window !== undefined) window.controls = controls.map(control);
    },
    closeWindow(handle) {
      windows = windows.filter((window) => window.handle !== handle);
    },
    failNextAct(message) {
      failure = message;
    },
  };
}
