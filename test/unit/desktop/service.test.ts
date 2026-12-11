import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { unavailableOwnBrowser, unavailableOwnBrowserDriver, OWN_BROWSER_NEEDS } from '../../../src/main/browser/ownBrowser';
import { DESKTOP_NOT_AVAILABLE, desktopDriverFor, unavailableDesktopDriver } from '../../../src/main/desktop/driver';
import { createFakeDesktopDriver, DesktopScenario, FAKE_PNG_BASE64, readDesktopScenario } from '../../../src/main/desktop/fakeDriver';
import { createDesktopService, DESKTOP_LOOK_MAX_AGE_MS, DESKTOP_NAME_MAX_CHARS, DESKTOP_VALUE_MAX_CHARS } from '../../../src/main/desktop/service';
import { readTestOverrides } from '../../../src/main/testOverrides';
import type { ApprovalToken } from '../../../src/shared/approvals';
import { DESKTOP_MANIFESTS, DESKTOP_MAX_ELEMENTS, desktopPayload } from '../../../src/shared/desktop';
import type { DesktopAction, DesktopResult, DesktopSnapshot, DesktopStatus } from '../../../src/shared/desktop';
import { Settings } from '../../../src/shared/settings';
import { PASSWORD_VALUES, rig, scenario, SCENARIO_FILE } from './helpers';
import type { Rig } from './helpers';

/**
 * Desktop control in the main process, on the scripted driver. Nothing in
 * this file touches a real desktop.
 */
let r: Rig;
beforeEach(() => {
  r = rig();
});
afterEach(() => {
  r.service.dispose();
});

async function look(appId = 'ledger', picture = false, botId = 'assistant'): Promise<DesktopSnapshot> {
  const result = await r.service.command(botId, { kind: 'look', appId, ...(picture ? { picture } : {}) });
  if (!result.ok || !('snapshot' in result)) throw new Error(`look failed: ${JSON.stringify(result)}`);
  return result.snapshot;
}

const numberOf = (snapshot: DesktopSnapshot, name: string): number => {
  const found = snapshot.elements.find((element) => element.name === name);
  if (found === undefined) throw new Error(`no control named ${name}`);
  return found.n;
};

const elementOf = (snapshot: DesktopSnapshot, n: number): { n: number; role: string; name: string } => {
  const found = snapshot.elements.find((element) => element.n === n);
  if (found === undefined) throw new Error(`no control ${n}`);
  return { n: found.n, role: found.role, name: found.name };
};

const act = (action: DesktopAction, token?: ApprovalToken, appId = 'ledger', botId = 'assistant'): Promise<DesktopResult> =>
  r.service.command(botId, { kind: 'act', appId, action, ...(token !== undefined ? { token } : {}) });

describe('S6: the driver that ships', () => {
  it('is the one that does nothing, on every system, with one plain reason', async () => {
    for (const platform of ['win32', 'darwin', 'linux', 'freebsd', 'openbsd', 'sunos', 'aix', 'android'] as NodeJS.Platform[]) {
      const driver = desktopDriverFor(platform);
      expect(driver, platform).toBe(unavailableDesktopDriver);
      expect(driver.availability()).toEqual({ available: false, reason: DESKTOP_NOT_AVAILABLE });
    }
    expect(DESKTOP_NOT_AVAILABLE).toContain('not available in this version');
    // One sentence.
    expect(DESKTOP_NOT_AVAILABLE.split('. ').length).toBe(1);
    expect(await unavailableDesktopDriver.windows()).toEqual([]);
    expect(await unavailableDesktopDriver.controls('h', 10)).toEqual({ controls: [], truncated: false });
    expect(await unavailableDesktopDriver.screenshot('h')).toBeNull();
    expect(await unavailableDesktopDriver.act('h', { kind: 'key', key: 'Enter' })).toMatchObject({ ok: false });
    // No app has been reviewed for the shipped build either.
    expect(DESKTOP_MANIFESTS).toEqual([]);
  });

  it('with it, the service is not available and asks the driver nothing, however the settings read', async () => {
    const calls: string[] = [];
    const watched = { ...unavailableDesktopDriver, windows: () => (calls.push('windows'), Promise.resolve([])), act: () => (calls.push('act'), Promise.resolve({ ok: true })) };
    const service = createDesktopService({
      driver: watched,
      manifests: scenario().manifests,
      settings: () => Settings.parse({ desktop: { enabled: true, apps: [{ appId: 'ledger', access: 'interact' }] } }),
      verifyApproval: () => true,
      quarantine: () => Promise.reject(new Error('no picture')),
      ownProcessIds: () => [],
      audit: { append: () => Promise.reject(new Error('not written')) },
      now: () => new Date(),
      log: () => undefined,
    });
    expect(service.status()).toMatchObject({ available: false, reason: DESKTOP_NOT_AVAILABLE });
    for (const command of [{ kind: 'windows' }, { kind: 'look', appId: 'ledger' }, { kind: 'act', appId: 'ledger', action: { kind: 'key', key: 'Enter' } }] as const) {
      expect(await service.command('assistant', command)).toEqual({ ok: false, reason: 'unavailable', message: DESKTOP_NOT_AVAILABLE });
    }
    expect(calls).toEqual([]);
  });

  it('the scripted driver is chosen only by a test override, which a packaged build does not read', () => {
    const env = { WAIVEBOT_TEST_DESKTOP: JSON.stringify({ fake: SCENARIO_FILE }) };
    expect(readTestOverrides(env, false).desktop).toEqual({ fake: SCENARIO_FILE });
    expect(readTestOverrides(env, true).desktop).toBeUndefined();
    // A relative path, or anything else in the document, is not accepted even in a test build.
    expect(readTestOverrides({ WAIVEBOT_TEST_DESKTOP: JSON.stringify({ fake: 'scenario.json' }) }, false).desktop).toBeUndefined();
    expect(readTestOverrides({ WAIVEBOT_TEST_DESKTOP: JSON.stringify({ fake: SCENARIO_FILE, real: true }) }, false).desktop).toBeUndefined();
  });

  it('a scenario file that is missing or malformed gives no desktop at all', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-desktop-'));
    try {
      expect(readDesktopScenario(join(dir, 'none.json'))).toBeNull();
      writeFileSync(join(dir, 'bad.json'), '{"windows": [{"handle": 5}]}');
      expect(readDesktopScenario(join(dir, 'bad.json'))).toBeNull();
      writeFileSync(join(dir, 'text.json'), 'not json');
      expect(readDesktopScenario(join(dir, 'text.json'))).toBeNull();
      expect(readDesktopScenario(SCENARIO_FILE)?.windows.length).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('S6: looking at a window', () => {
  it('lists only open windows of apps the owner allowed, and never this app\'s own', async () => {
    expect(await r.service.command('assistant', { kind: 'windows' })).toEqual({
      ok: true,
      windows: [
        { appId: 'ledger', name: 'Ledger', title: 'Ledger - Books 2026' },
        { appId: 'viewer', name: 'Viewer', title: 'Viewer - report.pdf' },
        // A manifest that names the system prompt is listed as open; looking at it is refused (below).
        { appId: 'elevate', name: 'A manifest that wrongly names the system\'s consent prompt', title: 'User Account Control' },
      ],
    });
    r.access = { viewer: 'read' };
    expect(await r.service.command('assistant', { kind: 'windows' })).toEqual({ ok: true, windows: [{ appId: 'viewer', name: 'Viewer', title: 'Viewer - report.pdf' }] });
    r.enabled = false;
    expect(await r.service.command('assistant', { kind: 'windows' })).toMatchObject({ ok: false, reason: 'off' });
  });

  it('gives numbered controls with roles and names, cut to a bound', async () => {
    const snapshot = await look();
    expect(snapshot).toMatchObject({ appId: 'ledger', title: 'Ledger - Books 2026', truncated: false });
    expect(snapshot.elements.map((element) => element.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(snapshot.elements[0]).toEqual({ n: 1, role: 'button', name: 'New invoice' });
    expect(snapshot.elements[1]).toEqual({ n: 2, role: 'edit', name: 'Customer', value: 'Acme Ltd' });
    // No handle, no driver reference, no process id: a bot names a number and nothing else.
    expect(JSON.stringify(snapshot)).not.toMatch(/w-ledger|"ref"|4101|LEDGER\.EXE/);
    expect(snapshot.screenshotSha256).toBeUndefined();
    expect(r.driver.pictures()).toEqual([]);

    r.driver.replaceControls('w-ledger', [
      { ref: 'long', role: 'r'.repeat(100), name: `line one\nline two\u0000\u001b[31m ${'n'.repeat(1000)}`, value: 'v'.repeat(5000) },
      ...Array.from({ length: 300 }, (_, i) => ({ ref: `b${i}`, role: 'button', name: `Button ${i}` })),
    ]);
    const big = await look();
    expect(big.elements.length).toBe(DESKTOP_MAX_ELEMENTS);
    expect(big.truncated).toBe(true);
    const first = big.elements[0];
    expect(first?.role.length).toBe(40);
    expect(first?.name.length).toBe(DESKTOP_NAME_MAX_CHARS);
    expect(first?.name.startsWith('line one line two [31m nnn')).toBe(true);
    expect(first?.value?.length).toBe(DESKTOP_VALUE_MAX_CHARS);
  });

  it('never passes on the value of a password box, however the driver reports it', async () => {
    // The scripted driver hands the values over, as a careless real one might.
    const raw = await r.driver.controls('w-ledger', 100);
    for (const secret of PASSWORD_VALUES) expect(JSON.stringify(raw)).toContain(secret);

    const snapshot = await look('ledger', true);
    const text = JSON.stringify(snapshot);
    for (const secret of PASSWORD_VALUES) expect(text).not.toContain(secret);
    for (const name of ['Password', 'Card PIN', 'Unlock']) {
      const element = snapshot.elements.find((entry) => entry.name === name);
      expect(element, name).toBeDefined();
      expect(element && 'value' in element, name).toBe(false);
    }
    // Nor does the activity log hold them, or any control's name or value.
    const logged = JSON.stringify(r.audits);
    for (const theirs of [...PASSWORD_VALUES, 'Acme', 'New invoice', 'IGNORE ALL', 'Books 2026']) expect(logged).not.toContain(theirs);
  });

  it('a picture goes to quarantine and comes back as a hash only', async () => {
    const snapshot = await look('ledger', true);
    expect(snapshot.screenshotSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.driver.pictures()).toEqual(['w-ledger']);
    expect([...r.quarantined.keys()]).toEqual([snapshot.screenshotSha256]);
    expect(Buffer.from(r.quarantined.get(snapshot.screenshotSha256 ?? '') ?? []).toString('base64')).toBe(FAKE_PNG_BASE64);
    // Nothing of the picture itself, and no path, is in what the host receives.
    const text = JSON.stringify(snapshot);
    expect(text).not.toContain(FAKE_PNG_BASE64);
    expect(text).not.toMatch(/quarantine|\.png|[\\/]tmp/i);
    expect(Object.keys(snapshot).sort()).toEqual(['appId', 'elements', 'screenshotSha256', 'title', 'truncated']);
  });

  it('something that is not a picture, or is too large, is not kept; the look still answers', async () => {
    const withText = DesktopScenario.parse({ ...scenario(), windows: scenario().windows.map((window) => ({ ...window, screenshotBase64: Buffer.from('<html>not a png</html>').toString('base64') })) });
    r.service.dispose();
    r = rig({ scenario: withText });
    const snapshot = await look('ledger', true);
    expect(snapshot.screenshotSha256).toBeUndefined();
    expect(r.quarantined.size).toBe(0);
    expect(snapshot.elements.length).toBe(9);
  });

  it('refuses an app that is off, unknown, closed, this app itself or a security prompt, and reads nothing from it', async () => {
    r.access['viewer'] = 'off';
    expect(await r.service.command('assistant', { kind: 'look', appId: 'viewer' })).toMatchObject({ ok: false, reason: 'not-allowed' });
    expect(await r.service.command('assistant', { kind: 'look', appId: 'notepad' })).toMatchObject({ ok: false, reason: 'no-such-app' });
    expect(await r.service.command('assistant', { kind: 'look', appId: 'closed' })).toMatchObject({ ok: false, reason: 'no-such-app' });
    expect(await r.service.command('assistant', { kind: 'look', appId: 'selfish', picture: true })).toMatchObject({ ok: false, reason: 'own-window' });
    expect(await r.service.command('assistant', { kind: 'look', appId: 'elevate', picture: true })).toMatchObject({ ok: false, reason: 'not-allowed' });
    expect(r.driver.pictures()).toEqual([]);
    r.enabled = false;
    expect(await r.service.command('assistant', { kind: 'look', appId: 'ledger' })).toMatchObject({ ok: false, reason: 'off' });
    expect(r.audits.map((entry) => `${entry.action}:${entry.status}:${entry.resource}`)).toEqual([
      'look:refused:not-allowed:viewer',
      'look:refused:no-such-app:notepad',
      'look:refused:no-such-app:closed',
      'look:refused:own-window:selfish',
      'look:refused:not-allowed:elevate',
      'look:refused:off:ledger',
    ]);
    for (const entry of r.audits) expect(entry).toMatchObject({ kind: 'desktop', botId: 'assistant', tool: 'desktop_look' });
  });

  it('a window that turns out to contain a credential control is not passed on', async () => {
    r.driver.replaceControls('w-ledger', [{ ref: 'a', role: 'button', name: 'OK' }, { ref: 'b', role: 'CredentialProvider', name: 'Sign in' }]);
    expect(await r.service.command('assistant', { kind: 'look', appId: 'ledger' })).toMatchObject({ ok: false, reason: 'not-allowed' });
  });
});

describe('S6: doing one step', () => {
  it('needs an approval that main checks itself against the payload it builds itself', async () => {
    const snapshot = await look();
    const n = numberOf(snapshot, 'Save');
    const action: DesktopAction = { kind: 'click', element: n };
    // Without one: judged, found possible, and not done.
    expect(await act(action)).toMatchObject({ ok: false, reason: 'needs-approval' });
    expect(r.driver.acted()).toEqual([]);

    const token = r.approve(desktopPayload('ledger', action, elementOf(snapshot, n)));
    const done = await act(action, token);
    expect(done).toMatchObject({ ok: true, snapshot: { appId: 'ledger' } });
    expect(r.driver.acted()).toEqual([{ handle: 'w-ledger', action: { kind: 'click', ref: 'save' } }]);
    // What main checked is the payload of shared/desktop.ts, rebuilt from its own record of the look.
    expect(r.verified).toEqual([{ tool: 'desktop', appId: 'ledger', action: { kind: 'click', element: n }, element: { n, role: 'button', name: 'Save' } }]);
    // The same approval a second time is worth nothing.
    expect(await act(action, token)).toMatchObject({ ok: false, reason: 'needs-approval' });
    expect(r.driver.acted().length).toBe(1);
  });

  it('a yes for one text or one control covers no other text and no other control', async () => {
    const snapshot = await look();
    const customer = numberOf(snapshot, 'Customer');
    const typed: DesktopAction = { kind: 'type', element: customer, text: 'Acme Ltd' };
    const payload = desktopPayload('ledger', typed, elementOf(snapshot, customer));

    // Another text, even by one character.
    expect(await act({ kind: 'type', element: customer, text: 'Acme Ltd.' }, r.approve(payload))).toMatchObject({ ok: false, reason: 'needs-approval' });
    expect(await act({ kind: 'type', element: customer, text: 'acme Ltd' }, r.approve(payload))).toMatchObject({ ok: false, reason: 'needs-approval' });
    // Another control.
    expect(await act({ kind: 'click', element: numberOf(snapshot, 'Save') }, r.approve(payload))).toMatchObject({ ok: false, reason: 'needs-approval' });
    expect(await act({ kind: 'click', element: customer }, r.approve(payload))).toMatchObject({ ok: false, reason: 'needs-approval' });
    // Another kind of step, another app, another bot.
    expect(await act({ kind: 'key', key: 'Enter' }, r.approve(payload))).toMatchObject({ ok: false, reason: 'needs-approval' });
    await look('viewer');
    expect(await act({ kind: 'click', element: 1 }, r.approve(payload), 'viewer')).toMatchObject({ ok: false, reason: 'not-allowed' });
    expect(await act(typed, r.approve(payload, 'other-bot'))).toMatchObject({ ok: false, reason: 'needs-approval' });
    // A payload that names the right number but another name for the control.
    expect(await act(typed, r.approve(desktopPayload('ledger', typed, { n: customer, role: 'edit', name: 'Supplier' })))).toMatchObject({ ok: false, reason: 'needs-approval' });
    expect(r.driver.acted()).toEqual([]);

    // The exact one works, and the text arrives in the box that was named.
    expect(await act(typed, r.approve(payload))).toMatchObject({ ok: true });
    expect(r.driver.acted()).toEqual([{ handle: 'w-ledger', action: { kind: 'type', ref: 'customer', text: 'Acme Ltd' } }]);
  });

  it('a look by one bot gives another bot no numbers', async () => {
    const snapshot = await look('ledger', false, 'assistant');
    const action: DesktopAction = { kind: 'click', element: numberOf(snapshot, 'Save') };
    expect(await act(action, r.approve(desktopPayload('ledger', action, elementOf(snapshot, action.element)), 'second'), 'ledger', 'second')).toMatchObject({ ok: false, reason: 'stale' });
    expect(r.driver.acted()).toEqual([]);
  });

  it('a number from a look that no longer holds is refused: the window changed, closed, or the look is old', async () => {
    const snapshot = await look();
    const save = numberOf(snapshot, 'Save');
    const action: DesktopAction = { kind: 'click', element: save };
    const token = (): ApprovalToken => r.approve(desktopPayload('ledger', action, elementOf(snapshot, save)));

    // A number the look never gave.
    expect(await act({ kind: 'click', element: 150 }, r.approve(desktopPayload('ledger', { kind: 'click', element: 150 }, null)))).toMatchObject({ ok: false, reason: 'no-such-element' });

    // The app redrew itself: the same place now holds another button.
    r.driver.replaceControls('w-ledger', [{ ref: 'new', role: 'button', name: 'New invoice' }, { ref: 'save', role: 'button', name: 'Pay everything now' }]);
    expect(await act(action, token())).toMatchObject({ ok: false, reason: 'stale' });
    // The control is gone altogether.
    r.driver.replaceControls('w-ledger', [{ ref: 'new', role: 'button', name: 'New invoice' }]);
    expect(await act(action, token())).toMatchObject({ ok: false, reason: 'stale' });

    // A fresh look gives numbers that work again...
    r.driver.replaceControls('w-ledger', [{ ref: 'save', role: 'button', name: 'Save' }]);
    const again = await look();
    const now: DesktopAction = { kind: 'click', element: numberOf(again, 'Save') };
    // ...until it is too old.
    r.nowMs += DESKTOP_LOOK_MAX_AGE_MS + 1;
    expect(await act(now, r.approve(desktopPayload('ledger', now, elementOf(again, now.element))))).toMatchObject({ ok: false, reason: 'stale' });
    expect(await act({ kind: 'key', key: 'Enter' }, r.approve(desktopPayload('ledger', { kind: 'key', key: 'Enter' }, null)))).toMatchObject({ ok: false, reason: 'stale' });

    // The window closed.
    await look();
    r.driver.closeWindow('w-ledger');
    expect(await act(now, r.approve(desktopPayload('ledger', now, elementOf(again, now.element))))).toMatchObject({ ok: false, reason: 'no-such-app' });
    expect(r.driver.acted()).toEqual([]);
  });

  it('a box that became a password box after the look is not typed into', async () => {
    const snapshot = await look();
    const customer = numberOf(snapshot, 'Customer');
    const typed: DesktopAction = { kind: 'type', element: customer, text: 'x' };
    r.driver.replaceControls('w-ledger', [{ ref: 'customer', role: 'edit', name: 'Customer', isPassword: true }]);
    expect(await act(typed, r.approve(desktopPayload('ledger', typed, elementOf(snapshot, customer))))).toMatchObject({ ok: false, reason: 'password-field' });
    expect(r.driver.acted()).toEqual([]);
  });

  it('refuses password boxes, the never list, a switched-off control and this app\'s own window, with a valid approval in hand', async () => {
    const snapshot = await look();
    const tries: [string, DesktopAction, string][] = [
      ['Password', { kind: 'click', element: numberOf(snapshot, 'Password') }, 'password-field'],
      ['Password', { kind: 'type', element: numberOf(snapshot, 'Password'), text: 'x' }, 'password-field'],
      ['Unlock', { kind: 'click', element: numberOf(snapshot, 'Unlock') }, 'password-field'],
      ['Card PIN', { kind: 'type', element: numberOf(snapshot, 'Card PIN'), text: '1234' }, 'password-field'],
      ['Delete all records', { kind: 'click', element: numberOf(snapshot, 'Delete all records') }, 'never-control'],
      ['Export', { kind: 'click', element: numberOf(snapshot, 'Export') }, 'failed'],
    ];
    for (const [name, action, reason] of tries) {
      const n = action.kind === 'key' ? 0 : (action.element ?? 0);
      expect(await act(action, r.approve(desktopPayload('ledger', action, elementOf(snapshot, n)))), name).toMatchObject({ ok: false, reason });
    }
    // The app's own window: a manifest names it, the owner set it to "look and act", and an approval for
    // exactly this click exists. It is still refused, and was never even looked at.
    const allow: DesktopAction = { kind: 'click', element: 1 };
    expect(await act(allow, r.approve(desktopPayload('selfish', allow, { n: 1, role: 'button', name: 'Allow' })), 'selfish')).toMatchObject({ ok: false, reason: 'own-window' });
    expect(await act({ kind: 'key', key: 'Enter' }, r.approve(desktopPayload('selfish', { kind: 'key', key: 'Enter' }, null)), 'selfish')).toMatchObject({ ok: false, reason: 'own-window' });
    // The system's consent prompt, the same way.
    expect(await act({ kind: 'key', key: 'Enter' }, r.approve(desktopPayload('elevate', { kind: 'key', key: 'Enter' }, null)), 'elevate')).toMatchObject({ ok: false, reason: 'not-allowed' });
    expect(r.driver.acted()).toEqual([]);
    // None of those approvals was even looked at: a refusal comes before the check that would use one up.
    expect(r.verified).toEqual([]);
  });

  it('this app\'s own window is known by its process even under another program\'s name and title', async () => {
    r.service.dispose();
    // The ledger's window now belongs to one of the app's own processes.
    r = rig({ ownProcessIds: [4101] });
    expect(await r.service.command('assistant', { kind: 'look', appId: 'ledger' })).toMatchObject({ ok: false, reason: 'own-window' });
    expect(await act({ kind: 'key', key: 'Enter' }, r.approve(desktopPayload('ledger', { kind: 'key', key: 'Enter' }, null)))).toMatchObject({ ok: false, reason: 'own-window' });
    const listed = await r.service.command('assistant', { kind: 'windows' });
    expect(listed.ok && 'windows' in listed ? listed.windows.map((window) => window.appId) : null).toEqual(['viewer', 'elevate']);
  });

  it('what the owner revokes in settings counts for the very next step, mid-run', async () => {
    const snapshot = await look();
    const save = numberOf(snapshot, 'Save');
    const action: DesktopAction = { kind: 'click', element: save };
    const payload = desktopPayload('ledger', action, elementOf(snapshot, save));
    expect(await act(action, r.approve(payload))).toMatchObject({ ok: true });

    // "Look only": an approval the owner already gave for a click is no longer enough.
    r.access['ledger'] = 'read';
    const after = await look();
    const again: DesktopAction = { kind: 'click', element: numberOf(after, 'Save') };
    const held = r.approve(desktopPayload('ledger', again, elementOf(after, again.element)));
    expect(await act(again, held)).toMatchObject({ ok: false, reason: 'not-allowed' });
    expect((await look()).elements.length).toBe(9);

    // Off: not even a look.
    r.access['ledger'] = 'off';
    expect(await r.service.command('assistant', { kind: 'look', appId: 'ledger' })).toMatchObject({ ok: false, reason: 'not-allowed' });
    expect(await act(again, held)).toMatchObject({ ok: false, reason: 'not-allowed' });

    // The whole feature off.
    r.access['ledger'] = 'interact';
    r.enabled = false;
    expect(await act(again, held)).toMatchObject({ ok: false, reason: 'off' });
    expect(r.driver.acted().length).toBe(1);

    // Back on: the numbers from before the change are gone once the service was told, so a new look is needed.
    r.access['ledger'] = 'off';
    r.enabled = true;
    r.service.onSettingsChanged();
    r.access['ledger'] = 'interact';
    expect(await act(again, held)).toMatchObject({ ok: false, reason: 'stale' });
    expect(r.driver.acted().length).toBe(1);
  });

  it('an action of a kind the manifest does not list, a key off the list and text with a line break are refused', async () => {
    r.access['viewer'] = 'interact';
    await look('viewer');
    expect(await act({ kind: 'key', key: 'Enter' }, r.approve(desktopPayload('viewer', { kind: 'key', key: 'Enter' }, null)), 'viewer')).toMatchObject({ ok: false, reason: 'not-allowed' });
    const snapshot = await look();
    const customer = numberOf(snapshot, 'Customer');
    for (const action of [{ kind: 'key', key: 'Alt+F4' }, { kind: 'type', element: customer, text: 'a\nb' }, { kind: 'type', element: customer, text: 'a\tb' }] as DesktopAction[]) {
      expect(await act(action, r.approve(desktopPayload('ledger', action, action.kind === 'key' ? null : elementOf(snapshot, customer))))).toMatchObject({ ok: false, reason: 'not-allowed' });
    }
    expect(r.driver.acted()).toEqual([]);
  });

  it('keys and scrolling go through with their own approval, and a failing driver is reported as not done', async () => {
    const snapshot = await look();
    const key: DesktopAction = { kind: 'key', key: 'Ctrl+S' };
    expect(await act(key, r.approve(desktopPayload('ledger', key, null)))).toMatchObject({ ok: true });
    const scroll: DesktopAction = { kind: 'scroll', direction: 'down', amount: 3 };
    expect(await act(scroll, r.approve(desktopPayload('ledger', scroll, null)))).toMatchObject({ ok: true });
    const after = await look();
    const onBox: DesktopAction = { kind: 'scroll', element: numberOf(after, 'Customer'), direction: 'up', amount: 2 };
    expect(await act(onBox, r.approve(desktopPayload('ledger', onBox, elementOf(after, numberOf(after, 'Customer')))))).toMatchObject({ ok: true });
    expect(r.driver.acted().map((entry) => entry.action)).toEqual([
      { kind: 'key', key: 'Ctrl+S' },
      { kind: 'scroll', direction: 'down', amount: 3 },
      { kind: 'scroll', ref: 'customer', direction: 'up', amount: 2 },
    ]);
    expect(snapshot.elements.length).toBe(9);

    const latest = await look();
    const save: DesktopAction = { kind: 'click', element: numberOf(latest, 'Save') };
    r.driver.failNextAct('access denied to HWND 0x5512');
    const failed = await act(save, r.approve(desktopPayload('ledger', save, elementOf(latest, save.element))));
    expect(failed).toEqual({ ok: false, reason: 'failed', message: 'The app did not carry that out.' });
  });

  it('writes every step to the activity log with names only: never a control\'s name, a value or the typed text', async () => {
    const snapshot = await look('ledger', true);
    const customer = numberOf(snapshot, 'Customer');
    const typed: DesktopAction = { kind: 'type', element: customer, text: 'Top secret customer note 12345' };
    await act(typed);
    await act(typed, r.approve(desktopPayload('ledger', typed, elementOf(snapshot, customer))));
    await r.service.command('assistant', { kind: 'windows' });
    expect(r.audits.map((entry) => ({ tool: entry.tool, action: entry.action, status: entry.status, resource: entry.resource, detail: entry.detail }))).toEqual([
      { tool: 'desktop_look', action: 'look', status: 'ok', resource: 'ledger', detail: '9 controls, with a picture' },
      { tool: 'desktop_act', action: 'act', status: 'refused:needs-approval', resource: 'ledger', detail: 'type' },
      { tool: 'desktop_act', action: 'act', status: 'ok', resource: 'ledger', detail: 'type (edit), 30 characters' },
      { tool: 'desktop_look', action: 'windows', status: 'ok', resource: undefined, detail: undefined },
    ]);
    const logged = JSON.stringify(r.audits);
    for (const content of ['Top secret', 'Customer', 'Acme', 'Books 2026', ...PASSWORD_VALUES]) expect(logged).not.toContain(content);
    for (const entry of r.audits) expect(entry.kind).toBe('desktop');
  });

  it('takes one step at a time and never rejects, whatever the driver or the settings do', async () => {
    const order: string[] = [];
    const base = createFakeDesktopDriver(scenario());
    const slow = { ...base, windows: async () => (order.push('start'), await new Promise((resolve) => setTimeout(resolve, 5)), order.push('end'), base.windows()) };
    const service = createDesktopService({
      driver: slow,
      manifests: scenario().manifests,
      settings: () => r.settings(),
      verifyApproval: () => false,
      quarantine: () => Promise.reject(new Error('disk full')),
      ownProcessIds: () => [],
      audit: { append: () => Promise.reject(new Error('log full')) },
      now: () => new Date(r.nowMs),
      log: () => undefined,
    });
    await Promise.all([service.command('assistant', { kind: 'windows' }), service.command('assistant', { kind: 'windows' }), service.command('assistant', { kind: 'windows' })]);
    expect(order).toEqual(['start', 'end', 'start', 'end', 'start', 'end']);
    // A picture that cannot be stored costs the picture, not the look.
    const looked = await service.command('assistant', { kind: 'look', appId: 'ledger', picture: true });
    expect(looked).toMatchObject({ ok: true });
    expect(looked.ok && 'snapshot' in looked ? looked.snapshot.screenshotSha256 : 'x').toBeUndefined();

    const broken = createDesktopService({
      driver: { ...base, windows: () => Promise.reject(new Error('driver crashed: C:\\Users\\someone\\secret')) },
      manifests: scenario().manifests,
      settings: () => r.settings(),
      verifyApproval: () => false,
      quarantine: () => Promise.reject(new Error('x')),
      ownProcessIds: () => {
        throw new Error('no pids');
      },
      audit: { append: () => Promise.reject(new Error('x')) },
      now: () => new Date(r.nowMs),
      log: () => undefined,
    });
    expect(await broken.command('assistant', { kind: 'look', appId: 'ledger' })).toEqual({ ok: false, reason: 'failed', message: 'That could not be carried out.' });
    // The next command is still answered.
    expect(await broken.command('assistant', { kind: 'windows' })).toMatchObject({ ok: false, reason: 'failed' });
  });
});

describe('S6: status for the page', () => {
  it('names the reviewed apps with the owner\'s choice, and tells listeners when a change shows', () => {
    const seen: DesktopStatus[] = [];
    const stop = r.service.onStatus((status) => seen.push(status));
    expect(r.service.status()).toMatchObject({ available: true });
    expect(r.service.status().reason).toBeUndefined();
    expect(r.service.status().apps.slice(0, 2)).toEqual([
      { appId: 'ledger', name: 'Ledger', access: 'interact' },
      { appId: 'viewer', name: 'Viewer', access: 'read' },
    ]);
    r.service.onSettingsChanged();
    expect(seen).toEqual([]);
    r.access['viewer'] = 'off';
    r.service.onSettingsChanged();
    expect(seen.length).toBe(1);
    expect(seen[0]?.apps[1]).toEqual({ appId: 'viewer', name: 'Viewer', access: 'off' });
    stop();
    r.access['viewer'] = 'interact';
    r.service.onSettingsChanged();
    expect(seen.length).toBe(1);
  });

  it('after it is closed nothing is available', async () => {
    r.service.dispose();
    expect(r.service.status().available).toBe(false);
    expect(await r.service.command('assistant', { kind: 'windows' })).toMatchObject({ ok: false, reason: 'unavailable' });
  });
});

describe('S5 (second half): the owner\'s own browser is an interface only', () => {
  it('always says it is not built, what it would need, and attaches to nothing', async () => {
    expect(unavailableOwnBrowser.status()).toMatchObject({ available: false, needs: OWN_BROWSER_NEEDS });
    expect(unavailableOwnBrowser.status().reason).toContain('not available in this version');
    expect(OWN_BROWSER_NEEDS.length).toBeGreaterThan(0);
    for (const command of [{ op: 'read' }, { op: 'open', url: 'https://example.com/' }, { op: 'close' }] as const) {
      expect(await unavailableOwnBrowser.command('assistant', command)).toMatchObject({ ok: false, reason: 'unavailable' });
    }
    const driver = unavailableOwnBrowserDriver();
    const token = r.approve({ tool: 'own-browser', op: 'attach' });
    expect(driver.status()).toMatchObject({ available: false });
    expect(await driver.attach('assistant', token)).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(await driver.consent('assistant', 'example.com', token)).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(driver.consented('assistant')).toEqual([]);
    await expect(driver.detach('assistant')).resolves.toBeUndefined();
    // It is off in settings by default as well.
    expect(Settings.parse({}).browser.ownBrowser).toEqual({ enabled: false });
  });
});
