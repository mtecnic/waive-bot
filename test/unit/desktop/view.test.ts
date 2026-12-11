import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import { OWN_BROWSER_NOT_AVAILABLE } from '../../../src/main/browser/ownBrowser';
import { DESKTOP_NOT_AVAILABLE } from '../../../src/main/desktop/driver';
import { ACCESS_LABELS, DESKTOP_COPY, desktopRows, setDesktopAccess, setDesktopEnabled, toAccess } from '../../../src/renderer/src/features/desktop/model';
import type { DesktopAppRow } from '../../../src/renderer/src/features/desktop/model';
import type { DesktopAccess, DesktopStatus } from '../../../src/shared/desktop';
import { Settings } from '../../../src/shared/settings';

/**
 * The component is a .tsx file, which the type check of the tests does not
 * compile; it is loaded by path at run time and typed here by its props.
 */
interface CardsProps {
  status: DesktopStatus | null;
  rows: readonly DesktopAppRow[];
  enabled: boolean;
  busy: boolean;
  message: string | null;
  onEnable(enabled: boolean): void;
  onAccess(appId: string, access: DesktopAccess): void;
}
const FEATURE = '../../../src/renderer/src/features/desktop';
let DesktopCards: FunctionComponent<CardsProps>;
let panelModule: Record<string, unknown>;
let viewModule: Record<string, unknown>;
beforeAll(async () => {
  viewModule = (await import(`${FEATURE}/DesktopView`)) as Record<string, unknown>;
  DesktopCards = viewModule['DesktopCards'] as typeof DesktopCards;
  panelModule = (await import(`${FEATURE}/DesktopPanel`)) as Record<string, unknown>;
});

const noop = (): void => undefined;
const render = (over: Partial<CardsProps> = {}): string =>
  renderToStaticMarkup(createElement(DesktopCards, { status: { available: false, reason: DESKTOP_NOT_AVAILABLE, apps: [] }, rows: [], enabled: false, busy: false, message: null, onEnable: noop, onAccess: noop, ...over }));

const withApps: DesktopStatus = { available: true, apps: [{ appId: 'ledger', name: 'Ledger <b>', access: 'interact' }, { appId: 'viewer', name: 'Viewer', access: 'off' }] };

describe('S6: "Apps on your screen" on the Power tools page', () => {
  it('as shipped: not available on this computer, with the reason, nothing to switch on, and every rule in plain words', () => {
    const html = render();
    for (const id of ['desktop-panel', 'desktop-view', 'desktop-status', 'desktop-unavailable', 'desktop-asks-first', 'own-browser-status', 'desktop-no-apps']) expect(html, id).toContain(`data-testid="${id}"`);
    expect(html).toContain('Not available on this computer.');
    expect(html).toContain('not available in this version');
    expect(html).toContain('data-available="no"');
    expect(html).not.toContain('data-testid="desktop-enable"');
    expect(html).toContain('asks you first');
    expect(html).toContain('There is no &quot;always allow&quot; for this.');
    expect(html).toContain('No app has been checked for this version yet');
    // The owner's own browser: not in this version, in the same words as the main process uses.
    expect(html).toContain('Your own signed-in browser');
    expect(DESKTOP_COPY.ownBrowser.startsWith('Not available in this version.')).toBe(true);
    expect(OWN_BROWSER_NOT_AVAILABLE).toContain('not available in this version');
    // Plain language: no names of techniques, systems or vendors.
    expect(html).not.toMatch(/UI Automation|accessibility API|driver|CDP|DevTools|manifest|Anthropic|OpenAI|Claude/i);
  });

  it('while the first answer is on its way it claims nothing', () => {
    const html = render({ status: null });
    expect(html).toContain('Checking whether this computer can do it');
    expect(html).not.toContain('data-testid="desktop-unavailable"');
    expect(html).toContain('data-available="no"');
  });

  it('with a stand-in driver: a switch, one row per reviewed app with the three choices, and the note that it is untested on real apps', () => {
    const settings = Settings.parse({ desktop: { enabled: true, apps: [{ appId: 'ledger', access: 'read' }] } });
    const rows = desktopRows(settings, withApps);
    // The choice shown is the one in settings, not the one the status happened to carry.
    expect(rows).toEqual([
      { appId: 'ledger', name: 'Ledger <b>', access: 'read' },
      { appId: 'viewer', name: 'Viewer', access: 'off' },
    ]);
    const html = render({ status: withApps, rows, enabled: true });
    expect(html).toContain('data-available="yes"');
    expect(html).toContain('only been tried against a stand-in');
    expect(html).toMatch(/data-testid="desktop-enable"[^>]*checked=""/);
    for (const id of ['desktop-app-ledger', 'desktop-access-ledger', 'desktop-app-viewer', 'desktop-access-viewer']) expect(html, id).toContain(`data-testid="${id}"`);
    expect(html).toMatch(/<option value="off">Off<\/option><option value="read" selected="">Look only<\/option><option value="interact">Look and act<\/option>/);
    expect(ACCESS_LABELS).toEqual({ off: 'Off', read: 'Look only', interact: 'Look and act' });
    // A name is text, never markup.
    expect(html).toContain('Ledger &lt;b&gt;');
    expect(html).not.toContain('Ledger <b>');
    expect(html).not.toContain('data-testid="desktop-no-apps"');
    // Unavailable but with a list (it cannot happen in the shipped build): the choices are shown, not offered.
    expect(render({ status: { ...withApps, available: false, reason: 'x' }, rows })).toMatch(/data-testid="desktop-access-ledger"[^>]*disabled=""/);
    expect(render({ status: withApps, rows, message: DESKTOP_COPY.saveFailed })).toContain('data-testid="desktop-message"');
  });

  it('changes are made to settings and nothing else; "off" removes the entry', () => {
    const start = Settings.parse({ desktop: { enabled: false, apps: [{ appId: 'ledger', access: 'read' }] } });
    const on = setDesktopEnabled(start, true);
    expect(on.desktop).toEqual({ enabled: true, apps: [{ appId: 'ledger', access: 'read' }] });
    expect(start.desktop.enabled).toBe(false);
    const more = setDesktopAccess(on, 'viewer', 'interact');
    expect(more.desktop.apps).toEqual([{ appId: 'ledger', access: 'read' }, { appId: 'viewer', access: 'interact' }]);
    expect(setDesktopAccess(more, 'ledger', 'interact').desktop.apps).toEqual([{ appId: 'viewer', access: 'interact' }, { appId: 'ledger', access: 'interact' }]);
    expect(setDesktopAccess(more, 'ledger', 'off').desktop.apps).toEqual([{ appId: 'viewer', access: 'interact' }]);
    for (const next of [on, more]) expect(Settings.safeParse(next).success).toBe(true);
    expect({ ...more, desktop: start.desktop }).toEqual(start);
    expect([toAccess('read'), toAccess('interact'), toAccess('off'), toAccess('everything'), toAccess('')]).toEqual(['read', 'interact', 'off', 'off', 'off']);
  });

  it('keeps the name the Power tools page imports', () => {
    expect(typeof panelModule['DesktopPanel']).toBe('function');
    expect(panelModule['DesktopPanel']).toBe(viewModule['DesktopView']);
  });
});
