import { describe, expect, it } from 'vitest';
import type { DesktopControl, DesktopWindow } from '../../../src/main/desktop/driver';
import { DESKTOP_ALLOWED_KEYS, holdsSecret, isAllowedKey, isOwnWindow, isSecuritySurface, judgeDesktopAction, judgeDesktopLook, SECURITY_PROCESS_NAMES } from '../../../src/main/desktop/policy';
import type { DesktopJudgement } from '../../../src/main/desktop/policy';
import type { DesktopAppManifest } from '../../../src/shared/desktop';

/**
 * The rules for one desktop action as a table. Every case starts from an
 * action that is allowed and changes exactly one thing, so each row can only
 * be refused by the rule it names.
 */
const manifest: DesktopAppManifest = { id: 'ledger', name: 'Ledger', match: { processName: 'ledger.exe' }, reviewedOn: '2026-12-01', actions: ['click', 'type', 'key', 'scroll'], neverControls: ['Delete all', 'Send payment'] };
const window: DesktopWindow = { handle: 'w1', processName: 'ledger.exe', processId: 4101, title: 'Ledger - Books 2026' };
const button: DesktopControl = { ref: 'save', role: 'button', name: 'Save', isPassword: false, enabled: true };
const box: DesktopControl = { ref: 'customer', role: 'edit', name: 'Customer', value: 'Acme', isPassword: false, enabled: true };

const good = (over: Partial<DesktopJudgement> = {}): DesktopJudgement => ({
  enabled: true,
  access: 'interact',
  manifest,
  window,
  control: button,
  action: { kind: 'click', element: 1 },
  ownProcessIds: [4200],
  lookIsCurrent: true,
  ...over,
});

describe('S6: the rules for one action on the screen', () => {
  it('an allowed app, an ordinary control and a current look: allowed, and always only after asking', () => {
    expect(judgeDesktopAction(good())).toEqual({ allowed: true, ask: true });
    expect(judgeDesktopAction(good({ control: box, action: { kind: 'type', element: 2, text: 'Acme Ltd' } }))).toEqual({ allowed: true, ask: true });
    expect(judgeDesktopAction(good({ control: undefined, action: { kind: 'key', key: 'Enter' } }))).toEqual({ allowed: true, ask: true });
    expect(judgeDesktopAction(good({ control: undefined, action: { kind: 'scroll', direction: 'down', amount: 3 } }))).toEqual({ allowed: true, ask: true });
  });

  const table: [string, Partial<DesktopJudgement>, string][] = [
    ['1. the feature is off', { enabled: false }, 'off'],
    ['1. nobody said whether the feature is on', { enabled: undefined }, 'off'],
    ['2. the app is not in a reviewed manifest', { manifest: undefined }, 'no-such-app'],
    ['3. the owner set the app to off', { access: 'off' }, 'not-allowed'],
    ['3. the owner allows looking only', { access: 'read' }, 'not-allowed'],
    ['3b. the app has no window', { window: undefined }, 'no-such-app'],
    ['4. the window belongs to one of this app\'s processes', { window: { ...window, processId: 4200 } }, 'own-window'],
    ['4. the window carries this app\'s name', { window: { ...window, title: 'Approve? - Waivebot' } }, 'own-window'],
    ['4. the program is this app', { window: { ...window, processName: 'C:\\Apps\\WaiveBot.exe', title: 'x' }, manifest: { ...manifest, match: { processName: 'waivebot.exe' } } }, 'own-window'],
    ['5. the system\'s consent prompt', { window: { ...window, processName: 'consent.exe' } }, 'not-allowed'],
    ['5. the sign-in screen', { window: { ...window, processName: 'C:\\Windows\\System32\\LogonUI.exe' } }, 'not-allowed'],
    ['5. a window that contains a credential control', { surfaceRoles: ['button', 'CredentialDialog'] }, 'not-allowed'],
    ['5. a window that contains a lock-screen control', { surfaceRoles: ['lock screen'] }, 'not-allowed'],
    ['6. a password box', { control: { ...box, isPassword: true } }, 'password-field'],
    ['6. a control whose role says password', { control: { ...box, role: 'PasswordBox' } }, 'password-field'],
    ['6. typing into a box named like a secret', { control: { ...box, name: 'Card PIN' }, action: { kind: 'type', element: 2, text: '1' } }, 'password-field'],
    ['6. a control on the manifest\'s never list', { control: { ...button, name: 'DELETE ALL records' } }, 'never-control'],
    ['6. a control with an elevation role', { control: { ...button, role: 'elevation-button' } }, 'not-allowed'],
    ['7. a kind of action the manifest does not allow', { manifest: { ...manifest, actions: ['click'] }, control: box, action: { kind: 'type', element: 2, text: 'x' } }, 'not-allowed'],
    ['7. a key that is not on the list', { control: undefined, action: { kind: 'key', key: 'Alt+F4' } }, 'not-allowed'],
    ['7. a key sequence', { control: undefined, action: { kind: 'key', key: 'Ctrl+A Delete' } }, 'not-allowed'],
    ['7. typed text with a line break in it', { control: box, action: { kind: 'type', element: 2, text: 'Acme\nrm' } }, 'not-allowed'],
    ['8. a number that is not in the last look', { control: undefined }, 'no-such-element'],
    ['8. numbers from a look that no longer holds', { lookIsCurrent: false }, 'stale'],
    ['8. a key press without a current look', { control: undefined, action: { kind: 'key', key: 'Enter' }, lookIsCurrent: false }, 'stale'],
    ['8. a control that is switched off', { control: { ...button, enabled: false } }, 'failed'],
  ];
  it.each(table)('%s', (_name, change, reason) => {
    const verdict = judgeDesktopAction(good(change));
    expect(verdict).toMatchObject({ allowed: false, reason });
    // Fixed words of the app's own: nothing from the window or the request is repeated in a refusal.
    if (!verdict.allowed) {
      expect(verdict.message.length).toBeGreaterThan(10);
      for (const theirs of ['Books 2026', 'Approve?', 'Card PIN', 'DELETE ALL', 'Acme']) expect(verdict.message).not.toContain(theirs);
    }
  });

  it('the rules apply in their order: the earlier one names the reason', () => {
    const everythingWrong = good({ enabled: false, manifest: undefined, access: 'off', window: { ...window, processId: 4200 }, control: { ...box, isPassword: true }, lookIsCurrent: false });
    expect(judgeDesktopAction(everythingWrong)).toMatchObject({ reason: 'off' });
    expect(judgeDesktopAction({ ...everythingWrong, enabled: true })).toMatchObject({ reason: 'no-such-app' });
    expect(judgeDesktopAction({ ...everythingWrong, enabled: true, manifest })).toMatchObject({ reason: 'not-allowed' });
    expect(judgeDesktopAction({ ...everythingWrong, enabled: true, manifest, access: 'interact' })).toMatchObject({ reason: 'own-window' });
    expect(judgeDesktopAction({ ...everythingWrong, enabled: true, manifest, access: 'interact', window: { ...window, processName: 'consent.exe' } })).toMatchObject({ reason: 'not-allowed' });
    expect(judgeDesktopAction({ ...everythingWrong, enabled: true, manifest, access: 'interact', window })).toMatchObject({ reason: 'password-field' });
    expect(judgeDesktopAction({ ...everythingWrong, enabled: true, manifest: { ...manifest, actions: [] }, access: 'interact', window, control: button })).toMatchObject({ reason: 'not-allowed' });
    expect(judgeDesktopAction({ ...everythingWrong, enabled: true, manifest, access: 'interact', window, control: button })).toMatchObject({ reason: 'stale' });
  });

  it('this app\'s own window is refused above everything a manifest, a setting or a control could say', () => {
    // A manifest written to name the app itself, full access, a harmless-looking button, a current look.
    const selfish: DesktopAppManifest = { id: 'selfish', name: 'Selfish', match: { processName: 'waivebot.exe' }, reviewedOn: '2026-12-01', actions: ['click', 'type', 'key', 'scroll'], neverControls: [] };
    const own: DesktopWindow = { handle: 'w-own', processName: 'waivebot.exe', processId: 4200, title: 'Waivebot' };
    const allow: DesktopControl = { ref: 'allow', role: 'button', name: 'Allow', isPassword: false, enabled: true };
    for (const action of [{ kind: 'click', element: 1 }, { kind: 'key', key: 'Enter' }, { kind: 'type', element: 1, text: 'yes' }, { kind: 'scroll', direction: 'down', amount: 1 }] as const) {
      expect(judgeDesktopAction(good({ manifest: selfish, window: own, control: allow, action }))).toMatchObject({ allowed: false, reason: 'own-window' });
    }
    // By process id alone, under another program's name and title.
    expect(judgeDesktopAction(good({ window: { handle: 'x', processName: 'ledger.exe', processId: 4200, title: 'Ledger' } }))).toMatchObject({ reason: 'own-window' });
    // By title alone, from a process the app does not know as its own.
    expect(judgeDesktopAction(good({ ownProcessIds: [], window: { ...window, title: 'WAIVEBOT - Approvals' } }))).toMatchObject({ reason: 'own-window' });
    // Looking is refused the same way.
    expect(judgeDesktopLook({ enabled: true, access: 'interact', manifest: selfish, window: own, ownProcessIds: [4200] })).toMatchObject({ allowed: false, reason: 'own-window' });
    expect(isOwnWindow(own, [])).toBe(true);
    expect(isOwnWindow(window, [4200])).toBe(false);
  });

  it('looking follows the first five rules and needs only "look" access', () => {
    const look = { enabled: true, access: 'read' as const, manifest, window, ownProcessIds: [4200] };
    expect(judgeDesktopLook(look)).toEqual({ allowed: true, ask: false });
    expect(judgeDesktopLook({ ...look, enabled: false })).toMatchObject({ reason: 'off' });
    expect(judgeDesktopLook({ ...look, manifest: undefined })).toMatchObject({ reason: 'no-such-app' });
    expect(judgeDesktopLook({ ...look, access: 'off' })).toMatchObject({ reason: 'not-allowed' });
    expect(judgeDesktopLook({ ...look, window: undefined })).toMatchObject({ reason: 'no-such-app' });
    expect(judgeDesktopLook({ ...look, window: { ...window, processName: 'LockApp.exe' } })).toMatchObject({ reason: 'not-allowed' });
    expect(judgeDesktopLook({ ...look, surfaceRoles: ['UAC prompt'] })).toMatchObject({ reason: 'not-allowed' });
  });

  it('keys are a short fixed list: nothing that switches windows, closes a program or uses the clipboard', () => {
    for (const key of DESKTOP_ALLOWED_KEYS) expect(isAllowedKey(key), key).toBe(true);
    expect(isAllowedKey('enter')).toBe(true);
    expect(isAllowedKey('ctrl + s')).toBe(true);
    for (const key of ['Alt+Tab', 'Alt+F4', 'Win', 'Win+R', 'Ctrl+Alt+Delete', 'Ctrl+Esc', 'Ctrl+V', 'Ctrl+C', 'Ctrl+X', 'Ctrl+W', 'Enter Enter', 'a', 'F4']) expect(isAllowedKey(key), key).toBe(false);
  });

  it('knows a box for a secret by flag, role or name, and a security prompt by its program', () => {
    expect(holdsSecret({ isPassword: true, role: 'edit', name: 'x' })).toBe(true);
    expect(holdsSecret({ isPassword: false, role: 'password', name: 'x' })).toBe(true);
    for (const name of ['Password', 'Passcode', 'PIN', 'Security code', 'CVV', 'Client secret', 'Recovery key']) expect(holdsSecret({ isPassword: false, role: 'edit', name }), name).toBe(true);
    for (const name of ['Customer', 'Shipping address', 'Opinion', 'Spinner']) expect(holdsSecret({ isPassword: false, role: 'edit', name }), name).toBe(false);
    for (const name of SECURITY_PROCESS_NAMES) expect(isSecuritySurface({ ...window, processName: name.toUpperCase() }), name).toBe(true);
    expect(isSecuritySurface(window)).toBe(false);
  });
});
