import type { DesktopAccess, DesktopAction, DesktopAppManifest, DesktopRefusal } from '../../shared/desktop';
import type { DesktopControl, DesktopWindow } from './driver';

/**
 * Whether one desktop action may be carried out. A pure function of the
 * owner's settings, the reviewed description of the app, the window and the
 * control as the driver reported them just now. No model output is an input
 * except the action itself, and what the window says about itself can only
 * make the answer stricter.
 *
 * The rules run in a fixed order and the first that applies decides. The
 * order matters for one reason above the others: the rule about the app's
 * own windows comes before anything a manifest or a control could say, so a
 * bot can never be let near the button that answers its own request, however
 * a manifest was written.
 *
 * NOTHING HERE WAS RUN AGAINST A REAL DESKTOP. The rules are tested as a
 * table and against the scripted driver; the names of system programs and
 * roles below are the best reading of the Windows documentation, not
 * something observed on a Windows machine.
 */
export interface DesktopJudgement {
  /**
   * The owner switched desktop control on. Anything but `true` is "off":
   * a caller that forgets to say is refused.
   */
  enabled?: boolean;
  access: DesktopAccess;
  manifest: DesktopAppManifest | undefined;
  window: DesktopWindow | undefined;
  /** The control the action names, as the last look numbered it. Undefined for an action on no control, or when the number is unknown. */
  control: DesktopControl | undefined;
  action: DesktopAction;
  /** Process ids that belong to this app itself. */
  ownProcessIds: readonly number[];
  /** Words that mark a window as this app's own, whoever's process shows it. Defaults to the app's name. */
  ownTitles?: readonly string[];
  /** The roles of every control the window showed at the last look, so a system prompt is recognised by what it contains. */
  surfaceRoles?: readonly string[];
  /** The look the number came from is still the latest one for this bot and app. */
  lookIsCurrent: boolean;
}

/** `ask` is always true for an action: no setting, grant or manifest lets a click or a keystroke happen unasked. */
export type DesktopVerdict = { allowed: true; ask: boolean } | { allowed: false; reason: DesktopRefusal; message: string };

export type DesktopLookJudgement = Pick<DesktopJudgement, 'enabled' | 'access' | 'manifest' | 'window' | 'ownProcessIds' | 'ownTitles' | 'surfaceRoles'>;

/** The app's own name. A window that carries it in its title is treated as the app's own. */
export const OWN_WINDOW_TITLES: readonly string[] = ['waivebot'];

/**
 * Programs whose windows are the system asking the person at the keyboard
 * for consent or for a credential (the elevation prompt, the sign-in and
 * lock screens, credential dialogs, password agents). Compared without case
 * and without a path. Not verified on a real system.
 */
export const SECURITY_PROCESS_NAMES: readonly string[] = [
  'consent.exe',
  'logonui.exe',
  'lockapp.exe',
  'winlogon.exe',
  'credentialuibroker.exe',
  'credentialenrollmentmanager.exe',
  'securityhealthui.exe',
  'lsass.exe',
  'securityagent',
  'loginwindow',
  'polkit-gnome-authentication-agent-1',
  'polkit-kde-authentication-agent-1',
  'pkttyagent',
  'gcr-prompter',
  'ssh-askpass',
];

/** Roles a driver gives to credential, elevation and lock-screen surfaces. */
const SECURITY_ROLE = /(credential|elevation|consent|lock[\s_-]?screen|secure[\s_-]?desktop|uac\b|log[\s_-]?on)/i;
const PASSWORD_ROLE = /pass(word|code|phrase)/i;
/** What a box for a secret is usually called. Used to hold back its value and to refuse typing into it. */
const SECRET_NAME = /(pass(word|code|phrase)|\bpin\b|secret|security code|\bcvv\b|\bcvc\b|recovery (key|code)|one[\s-]?time code)/i;

/**
 * Keys and chords a bot may press, compared without case. A fixed list:
 * nothing that switches windows, opens a system menu, closes a program or
 * reads or fills the clipboard, and never a free sequence.
 */
export const DESKTOP_ALLOWED_KEYS: readonly string[] = [
  'Enter',
  'Tab',
  'Shift+Tab',
  'Escape',
  'Space',
  'Backspace',
  'Delete',
  'Up',
  'Down',
  'Left',
  'Right',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Ctrl+Home',
  'Ctrl+End',
  'Ctrl+A',
  'Ctrl+S',
  'Ctrl+Z',
  'Ctrl+Y',
  'Ctrl+F',
  'F2',
  'F5',
];

const refuse = (reason: DesktopRefusal, message: string): DesktopVerdict => ({ allowed: false, reason, message });

const baseName = (processName: string): string => (processName.split(/[\\/]/).pop() ?? processName).trim().toLowerCase();

/** A password box, by what the driver says about it or by the role it carries. */
export function isPasswordControl(control: Pick<DesktopControl, 'isPassword' | 'role'>): boolean {
  return control.isPassword || PASSWORD_ROLE.test(control.role);
}

/** A control whose value is never read out: a password box, or a box that is named like one. */
export function holdsSecret(control: Pick<DesktopControl, 'isPassword' | 'role' | 'name'>): boolean {
  return isPasswordControl(control) || SECRET_NAME.test(control.name);
}

export function isSecurityRole(role: string): boolean {
  return SECURITY_ROLE.test(role);
}

/** The window is this app's own: one of its processes shows it, or it carries the app's name. */
export function isOwnWindow(window: DesktopWindow, ownProcessIds: readonly number[], ownTitles: readonly string[] = OWN_WINDOW_TITLES): boolean {
  if (ownProcessIds.includes(window.processId)) return true;
  const title = window.title.toLowerCase();
  const process = baseName(window.processName).replace(/\.exe$/, '');
  return ownTitles.some((word) => {
    const needle = word.trim().toLowerCase();
    return needle !== '' && (title.includes(needle) || process === needle);
  });
}

export function isSecuritySurface(window: DesktopWindow, surfaceRoles: readonly string[] = []): boolean {
  return SECURITY_PROCESS_NAMES.includes(baseName(window.processName)) || surfaceRoles.some(isSecurityRole);
}

/** True when the manifest's never-list names this control (a part of its name, without case). */
export function isNeverControl(manifest: DesktopAppManifest, control: Pick<DesktopControl, 'name'>): boolean {
  const name = control.name.toLowerCase();
  return manifest.neverControls.some((entry) => {
    const needle = entry.trim().toLowerCase();
    return needle !== '' && name.includes(needle);
  });
}

export function isAllowedKey(key: string): boolean {
  const wanted = key.replace(/\s+/g, '').toLowerCase();
  return DESKTOP_ALLOWED_KEYS.some((allowed) => allowed.toLowerCase() === wanted);
}

/** Rules 1 to 5, which looking and acting share. Null means none of them applies. */
function judgeSurface(input: DesktopLookJudgement, acting: boolean): { refusal: DesktopVerdict } | { manifest: DesktopAppManifest; window: DesktopWindow } {
  // 1. The whole feature is off.
  if (input.enabled !== true) return { refusal: refuse('off', 'Working with apps on the screen is switched off.') };
  // 2. Only apps a person has reviewed for this version.
  const manifest = input.manifest;
  if (manifest === undefined) return { refusal: refuse('no-such-app', 'That app has not been reviewed for this version, so a bot cannot look at it or use it.') };
  // 3. The owner's own choice for this app.
  if (input.access === 'off') return { refusal: refuse('not-allowed', `The owner has not allowed bots to look at ${manifest.name}.`) };
  if (acting && input.access !== 'interact') return { refusal: refuse('not-allowed', `The owner allows bots to look at ${manifest.name}, not to click or type in it.`) };
  const window = input.window;
  if (window === undefined) return { refusal: refuse('no-such-app', `${manifest.name} has no window open right now.`) };
  // 4. Never the app's own windows, whatever a manifest says: that is where approvals are answered.
  if (isOwnWindow(window, input.ownProcessIds, input.ownTitles)) return { refusal: refuse('own-window', 'That window belongs to this app itself. A bot can never look at it or use it.') };
  // 5. Never a window where the system asks for consent or a credential.
  if (isSecuritySurface(window, input.surfaceRoles)) return { refusal: refuse('not-allowed', 'That window is a security prompt of the system. Only the person at the computer may answer it.') };
  return { manifest, window };
}

/** Whether a window may be read at all. */
export function judgeDesktopLook(input: DesktopLookJudgement): DesktopVerdict {
  const surface = judgeSurface(input, false);
  return 'refusal' in surface ? surface.refusal : { allowed: true, ask: false };
}

export function judgeDesktopAction(input: DesktopJudgement): DesktopVerdict {
  const surface = judgeSurface(input, true);
  if ('refusal' in surface) return surface.refusal;
  const { manifest } = surface;
  const { action, control } = input;

  // 6. Password boxes and the controls the review said are never touched.
  if (control !== undefined) {
    if (isPasswordControl(control)) return refuse('password-field', 'That is a password box. A bot never clicks or types in one.');
    if (action.kind === 'type' && holdsSecret(control)) return refuse('password-field', 'That box is for a password or a code. A bot never types in one.');
    if (isSecurityRole(control.role)) return refuse('not-allowed', 'That control belongs to a security prompt of the system. Only the person at the computer may use it.');
    if (isNeverControl(manifest, control)) return refuse('never-control', `That control in ${manifest.name} is on the list of controls a bot never uses.`);
  }

  // 7. Only the kinds of action the review allowed for this app, and within them only what is on the fixed lists.
  if (!manifest.actions.includes(action.kind)) return refuse('not-allowed', `That kind of action is not allowed in ${manifest.name}.`);
  if (action.kind === 'key' && !isAllowedKey(action.key)) return refuse('not-allowed', 'That key is not one a bot may press.');
  // A line break or another control character in typed text would act as a key press nobody was shown as one.
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is looked for
  if (action.kind === 'type' && /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(action.text)) {
    return refuse('not-allowed', 'Text to type may not contain line breaks, tabs or other control characters. Press a key as its own step.');
  }

  // 8. The number has to come from the latest look at this window, and still mean the same control.
  const needsControl = action.kind === 'click' || action.kind === 'type' || (action.kind === 'scroll' && action.element !== undefined);
  if (needsControl) {
    if (!input.lookIsCurrent) return refuse('stale', 'The window changed since it was last looked at, so the numbers no longer hold. Look at it again first.');
    if (control === undefined) return refuse('no-such-element', 'No control has that number in the last look at this window.');
    if (!control.enabled) return refuse('failed', 'That control is switched off in the app right now.');
  } else if (!input.lookIsCurrent) {
    // A key press goes wherever the window's attention is: it too needs a look that is still true.
    return refuse('stale', 'The window has not been looked at recently. Look at it first.');
  }

  return { allowed: true, ask: true };
}
