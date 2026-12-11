import type { ApprovalToken } from '../../shared/approvals';
import type { DesktopAppManifest, DesktopCommand, DesktopResult, DesktopStatus } from '../../shared/desktop';
import type { Settings } from '../../shared/settings';
import type { AuditLog } from '../audit/auditLog';
import { DESKTOP_MAX_ELEMENTS, desktopPayload } from '../../shared/desktop';
import type { DesktopAccess, DesktopAction, DesktopElement, DesktopRefusal, DesktopSnapshot } from '../../shared/desktop';
import { DESKTOP_NOT_AVAILABLE } from './driver';
import type { DesktopControl, DesktopDriver, DesktopDriverAction, DesktopWindow } from './driver';
import { holdsSecret, isOwnWindow, judgeDesktopAction, judgeDesktopLook } from './policy';

/**
 * Desktop control as the rest of the main process sees it (requirement S6).
 * The agent host sends one command; this decides, on the owner's settings
 * and the reviewed app descriptions, whether it may happen, and only then
 * asks the driver. Controls are numbered here per look; a bot names a
 * number, never a position or a selector. Every action needs an approval
 * token that this process issued for exactly that action on exactly that
 * control, and uses it up. A picture of a window goes to quarantine and is
 * named by its hash. Everything read from a window is untrusted.
 *
 * Tested against the scripted driver only. No real desktop was read or
 * driven by this code, and a packaged app has no driver to give it.
 */
export interface DesktopServiceDeps {
  driver: DesktopDriver;
  /** The reviewed apps: the build's own list (empty), or a test scenario's. */
  manifests: readonly DesktopAppManifest[];
  settings(): Settings;
  /** The approvals inbox's own check: true once per approval, and only for the payload it was given for. */
  verifyApproval(token: ApprovalToken, payload: unknown): boolean;
  /** Puts a picture into quarantine and answers with the hash it is kept under. */
  quarantine(bytes: Uint8Array): Promise<{ sha256: string }>;
  /** Process ids of this app itself, whose windows are never controlled. */
  ownProcessIds(): number[];
  audit: Pick<AuditLog, 'append'>;
  now(): Date;
  log(message: string, err?: unknown): void;
}

export interface DesktopService {
  status(): DesktopStatus;
  /** Never rejects. */
  command(botId: string, command: DesktopCommand): Promise<DesktopResult>;
  onStatus(listener: (status: DesktopStatus) => void): () => void;
  /** The owner changed which apps may be looked at or touched. */
  onSettingsChanged(): void;
  dispose(): void;
}

/** How much of what an app says about itself is passed on. A window can hold megabytes of text; a bot gets a bounded view. */
export const DESKTOP_NAME_MAX_CHARS = 200;
export const DESKTOP_VALUE_MAX_CHARS = 500;
export const DESKTOP_ROLE_MAX_CHARS = 40;
/** A picture larger than this is not kept: one window does not need more, and quarantine is not a dump. */
export const DESKTOP_MAX_PICTURE_BYTES = 8 * 1024 * 1024;
/** Numbers from a look older than this are not acted on: the window has had time to become something else. */
export const DESKTOP_LOOK_MAX_AGE_MS = 10 * 60 * 1000;

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** One line of another program's text: no control characters, no runs of space, cut to a bound. */
function clean(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

const baseName = (processName: string): string => (processName.split(/[\\/]/).pop() ?? processName).trim().toLowerCase();

function matches(manifest: DesktopAppManifest, window: DesktopWindow): boolean {
  if (baseName(window.processName) !== baseName(manifest.match.processName)) return false;
  if (manifest.match.titlePattern === undefined) return true;
  try {
    return new RegExp(manifest.match.titlePattern, 'i').test(window.title.slice(0, 2000));
  } catch {
    // A pattern that cannot be read matches nothing.
    return false;
  }
}

/** What one look showed, as the bot was told it: the numbers a later action may name. */
interface Look {
  handle: string;
  processId: number;
  atMs: number;
  /** Index + 1 is the number. Role and name are the cut ones the bot saw. */
  controls: { ref: string; role: string; name: string; isPassword: boolean; enabled: boolean }[];
}

const refusal = (reason: DesktopRefusal, message: string): DesktopResult => ({ ok: false, reason, message });

export function createDesktopService(deps: DesktopServiceDeps): DesktopService {
  const looks = new Map<string, Look>();
  const listeners = new Set<(status: DesktopStatus) => void>();
  let queue: Promise<unknown> = Promise.resolve();
  let lastStatus = '';
  let disposed = false;

  const lookKey = (botId: string, appId: string): string => `${botId}\u0000${appId}`;

  const availability = (): { available: boolean; reason?: string } => {
    if (disposed) return { available: false, reason: DESKTOP_NOT_AVAILABLE };
    try {
      const answer = deps.driver.availability();
      return answer.available ? { available: true } : { available: false, reason: answer.reason ?? DESKTOP_NOT_AVAILABLE };
    } catch (err) {
      deps.log('the desktop driver could not say whether it works', err);
      return { available: false, reason: DESKTOP_NOT_AVAILABLE };
    }
  };

  /** The owner's choice for one app, read now. An app the owner never set is off. */
  const accessFor = (settings: Settings, appId: string): DesktopAccess => settings.desktop.apps.find((app) => app.appId === appId)?.access ?? 'off';

  const status = (): DesktopStatus => {
    const { available, reason } = availability();
    let settings: Settings | null = null;
    try {
      settings = deps.settings();
    } catch (err) {
      deps.log('settings could not be read for the desktop status', err);
    }
    return {
      available,
      ...(reason !== undefined ? { reason } : {}),
      apps: deps.manifests.map((manifest) => ({ appId: manifest.id, name: manifest.name, access: settings === null ? 'off' : accessFor(settings, manifest.id) })),
    };
  };

  /** Names only: which bot, which app, which kind of step, how it ended. Never a control's name, a value or typed text. */
  const audit = (botId: string, action: string, outcome: string, appId?: string, detail?: string): void => {
    deps.audit
      .append({ kind: 'desktop', botId, tool: action === 'act' ? 'desktop_act' : 'desktop_look', action, status: outcome, ...(appId !== undefined ? { resource: appId } : {}), ...(detail !== undefined ? { detail } : {}) })
      .catch((err: unknown) => deps.log('a desktop step could not be written to the activity log', err));
  };

  /**
   * The window a manifest stands for right now. One of the app's own windows
   * is picked first when a manifest happens to match it, so that it is
   * refused and never passed over in favour of another.
   */
  const windowFor = (manifest: DesktopAppManifest, windows: DesktopWindow[], own: readonly number[], preferred?: string): DesktopWindow | undefined => {
    const candidates = windows.filter((window) => matches(manifest, window));
    return candidates.find((window) => isOwnWindow(window, own)) ?? candidates.find((window) => window.handle === preferred) ?? candidates[0];
  };

  const element = (control: DesktopControl, n: number): DesktopElement => {
    const value = control.value === undefined || holdsSecret(control) ? undefined : clean(control.value, DESKTOP_VALUE_MAX_CHARS);
    return { n, role: clean(control.role, DESKTOP_ROLE_MAX_CHARS), name: clean(control.name, DESKTOP_NAME_MAX_CHARS), ...(value !== undefined ? { value } : {}) };
  };

  /** Reads one window into a numbered snapshot and remembers the numbers. The window was judged before this is called. */
  const snapshotOf = async (botId: string, manifest: DesktopAppManifest, window: DesktopWindow, read: { controls: DesktopControl[]; truncated: boolean }, picture: boolean): Promise<DesktopSnapshot> => {
    const shown = read.controls.slice(0, DESKTOP_MAX_ELEMENTS);
    const elements = shown.map((control, at) => element(control, at + 1));
    looks.set(lookKey(botId, manifest.id), {
      handle: window.handle,
      processId: window.processId,
      atMs: deps.now().getTime(),
      controls: shown.map((control, at) => ({ ref: control.ref, role: elements[at]?.role ?? '', name: elements[at]?.name ?? '', isPassword: control.isPassword, enabled: control.enabled })),
    });
    const snapshot: DesktopSnapshot = { appId: manifest.id, title: clean(window.title, DESKTOP_NAME_MAX_CHARS), elements, truncated: read.truncated || read.controls.length > shown.length };
    if (picture) {
      try {
        const bytes = await deps.driver.screenshot(window.handle);
        // Only a real PNG of a sane size is kept, and only by its hash: a bot never gets a path or the bytes from here.
        if (bytes !== null && bytes.byteLength <= DESKTOP_MAX_PICTURE_BYTES && PNG_MAGIC.every((byte, at) => bytes[at] === byte)) {
          snapshot.screenshotSha256 = (await deps.quarantine(bytes)).sha256;
        }
      } catch (err) {
        deps.log('a picture of a window could not be kept', err);
      }
    }
    return snapshot;
  };

  const windowsCommand = async (botId: string, settings: Settings): Promise<DesktopResult> => {
    if (!settings.desktop.enabled) {
      audit(botId, 'windows', 'refused:off');
      return refusal('off', 'Working with apps on the screen is switched off.');
    }
    const own = deps.ownProcessIds();
    const open = await deps.driver.windows();
    const windows: { appId: string; name: string; title: string }[] = [];
    for (const manifest of deps.manifests) {
      if (accessFor(settings, manifest.id) === 'off') continue;
      const window = windowFor(manifest, open, own);
      // The app's own windows are not even listed.
      if (window === undefined || isOwnWindow(window, own)) continue;
      windows.push({ appId: manifest.id, name: manifest.name, title: clean(window.title, DESKTOP_NAME_MAX_CHARS) });
    }
    audit(botId, 'windows', 'ok');
    return { ok: true, windows };
  };

  const lookCommand = async (botId: string, settings: Settings, command: Extract<DesktopCommand, { kind: 'look' }>): Promise<DesktopResult> => {
    const manifest = deps.manifests.find((entry) => entry.id === command.appId);
    const own = deps.ownProcessIds();
    const access = accessFor(settings, command.appId);
    const window = manifest === undefined ? undefined : windowFor(manifest, await deps.driver.windows(), own, looks.get(lookKey(botId, command.appId))?.handle);
    const judgement = { enabled: settings.desktop.enabled, access, manifest, window, ownProcessIds: own };
    // Judged once before the window is read at all, and again with what it contains before any of it is passed on.
    let verdict = judgeDesktopLook(judgement);
    let read: { controls: DesktopControl[]; truncated: boolean } = { controls: [], truncated: false };
    if (verdict.allowed && window !== undefined) {
      read = await deps.driver.controls(window.handle, DESKTOP_MAX_ELEMENTS);
      verdict = judgeDesktopLook({ ...judgement, surfaceRoles: read.controls.map((control) => control.role) });
    }
    if (!verdict.allowed || manifest === undefined || window === undefined) {
      looks.delete(lookKey(botId, command.appId));
      const reason = verdict.allowed ? 'no-such-app' : verdict.reason;
      audit(botId, 'look', `refused:${reason}`, command.appId);
      return verdict.allowed ? refusal('no-such-app', 'That app has no window open right now.') : refusal(verdict.reason, verdict.message);
    }
    const snapshot = await snapshotOf(botId, manifest, window, read, command.picture === true);
    audit(botId, 'look', 'ok', manifest.id, `${snapshot.elements.length} controls${snapshot.screenshotSha256 !== undefined ? ', with a picture' : ''}`);
    return { ok: true, snapshot };
  };

  const driverAction = (action: DesktopAction, ref: string | undefined): DesktopDriverAction | null => {
    switch (action.kind) {
      case 'click':
        return ref === undefined ? null : { kind: 'click', ref };
      case 'type':
        return ref === undefined ? null : { kind: 'type', ref, text: action.text };
      case 'key':
        return { kind: 'key', key: action.key.replace(/\s+/g, '') };
      case 'scroll':
        if (action.element !== undefined && ref === undefined) return null;
        return { kind: 'scroll', ...(ref !== undefined ? { ref } : {}), direction: action.direction, amount: action.amount };
    }
  };

  const actCommand = async (botId: string, settings: Settings, command: Extract<DesktopCommand, { kind: 'act' }>): Promise<DesktopResult> => {
    const { appId, action } = command;
    const done = (result: DesktopResult, detail?: string): DesktopResult => {
      audit(botId, 'act', result.ok ? 'ok' : `refused:${result.reason}`, appId, detail ?? action.kind);
      return result;
    };
    const manifest = deps.manifests.find((entry) => entry.id === appId);
    const own = deps.ownProcessIds();
    const look = looks.get(lookKey(botId, appId));
    const window = manifest === undefined ? undefined : windowFor(manifest, await deps.driver.windows(), own, look?.handle);

    const number = action.kind === 'key' ? undefined : action.element;
    const looked = number === undefined || look === undefined ? undefined : look.controls[number - 1];
    // The window is read again now: what is judged is the control as it is at this moment, not as it was when it was numbered.
    const fresh = window === undefined ? [] : (await deps.driver.controls(window.handle, DESKTOP_MAX_ELEMENTS)).controls;
    const current = looked === undefined ? undefined : fresh.find((control) => control.ref === looked.ref);
    const sameWindow = look !== undefined && window !== undefined && look.handle === window.handle && look.processId === window.processId;
    const recent = look !== undefined && deps.now().getTime() - look.atMs <= DESKTOP_LOOK_MAX_AGE_MS && deps.now().getTime() >= look.atMs;
    const sameControl =
      number === undefined ||
      looked === undefined ||
      (current !== undefined && clean(current.role, DESKTOP_ROLE_MAX_CHARS) === looked.role && clean(current.name, DESKTOP_NAME_MAX_CHARS) === looked.name);
    const control: DesktopControl | undefined =
      looked === undefined
        ? undefined
        : current !== undefined
          ? // A box that was a password box at either moment is treated as one.
            { ...current, isPassword: current.isPassword || looked.isPassword }
          : { ref: looked.ref, role: looked.role, name: looked.name, isPassword: looked.isPassword, enabled: looked.enabled };

    const verdict = judgeDesktopAction({
      enabled: settings.desktop.enabled,
      access: accessFor(settings, appId),
      manifest,
      window,
      control,
      action,
      ownProcessIds: own,
      surfaceRoles: fresh.map((entry) => entry.role),
      lookIsCurrent: sameWindow && recent && sameControl,
    });
    if (!verdict.allowed) return done(refusal(verdict.reason, verdict.message));
    if (manifest === undefined || window === undefined) return done(refusal('no-such-app', 'That app has no window open right now.'));
    const step = driverAction(action, control?.ref);
    if (step === null) return done(refusal('no-such-element', 'No control has that number in the last look at this window.'));

    // The owner's yes, checked here and nowhere else, against the action as this process is about to carry it out:
    // this app, this kind of step, this control as the bot was shown it, and every character of the text. The
    // check uses the approval up, so it is the last thing before the driver is asked.
    const payload = desktopPayload(appId, action, number === undefined || looked === undefined ? null : { n: number, role: looked.role, name: looked.name });
    const token = command.token;
    if (token === undefined || token.botId !== botId || !deps.verifyApproval(token, payload)) {
      return done(refusal('needs-approval', 'The owner has to say yes to exactly this step first.'));
    }

    const outcome = await deps.driver.act(window.handle, step);
    if (!outcome.ok) {
      deps.log(`a desktop step failed in the driver: ${clean(outcome.message ?? '', 200)}`);
      return done(refusal('failed', 'The app did not carry that out.'));
    }
    // The kind of control is the driver's own word for it ("button", "edit"); its name is the app's text and stays out.
    const detail = `${action.kind}${looked !== undefined && looked.role !== '' ? ` (${looked.role})` : ''}${action.kind === 'type' ? `, ${action.text.length} characters` : ''}`;

    // What the window looks like now, with new numbers: the old ones are not carried past an action.
    const after = (await deps.driver.windows()).find((entry) => entry.handle === window.handle && entry.processId === window.processId);
    if (after === undefined) {
      looks.delete(lookKey(botId, appId));
      return done({ ok: true, snapshot: { appId, title: '', elements: [], truncated: false } }, detail);
    }
    const read = await deps.driver.controls(after.handle, DESKTOP_MAX_ELEMENTS);
    const still = judgeDesktopLook({ enabled: settings.desktop.enabled, access: accessFor(settings, appId), manifest, window: after, ownProcessIds: own, surfaceRoles: read.controls.map((entry) => entry.role) });
    if (!still.allowed) {
      // The step was done, but what the window turned into may not be read (a system prompt came up, say).
      looks.delete(lookKey(botId, appId));
      return done({ ok: true, snapshot: { appId, title: '', elements: [], truncated: false } }, detail);
    }
    return done({ ok: true, snapshot: await snapshotOf(botId, manifest, after, read, false) }, detail);
  };

  const run = async (botId: string, command: DesktopCommand): Promise<DesktopResult> => {
    const { available, reason } = availability();
    if (!available) return refusal('unavailable', reason ?? DESKTOP_NOT_AVAILABLE);
    // Read for this one command: what the owner changed a moment ago already counts.
    const settings = deps.settings();
    switch (command.kind) {
      case 'windows':
        return windowsCommand(botId, settings);
      case 'look':
        return lookCommand(botId, settings, command);
      case 'act':
        return actCommand(botId, settings, command);
    }
  };

  const tell = (): void => {
    const next = status();
    const key = JSON.stringify(next);
    if (key === lastStatus) return;
    lastStatus = key;
    for (const listener of listeners) {
      try {
        listener(next);
      } catch (err) {
        deps.log('a listener for the desktop status failed', err);
      }
    }
  };
  lastStatus = JSON.stringify(status());

  return {
    status,
    command(botId, command) {
      // One step at a time: there is one screen, and a look must not interleave with an action on the same window.
      const next = queue.then(
        () => run(botId, command),
        () => run(botId, command),
      );
      const safe = next.catch((err: unknown): DesktopResult => {
        deps.log('a desktop step failed', err);
        return refusal('failed', 'That could not be carried out.');
      });
      queue = safe;
      return safe;
    },
    onStatus(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onSettingsChanged() {
      // Numbers from before the change are dropped for every app the owner no longer allows.
      try {
        const settings = deps.settings();
        for (const key of [...looks.keys()]) {
          const appId = key.split('\u0000')[1] ?? '';
          if (!settings.desktop.enabled || accessFor(settings, appId) === 'off') looks.delete(key);
        }
      } catch (err) {
        deps.log('settings could not be read after a change', err);
        looks.clear();
      }
      tell();
    },
    dispose() {
      disposed = true;
      looks.clear();
      listeners.clear();
      deps.driver.dispose();
    },
  };
}
