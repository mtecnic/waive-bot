/**
 * The window's menu and the keys that go with it.
 *
 * Electron's default menu offers Reload and Toggle Developer Tools to
 * whoever sits at the computer. In the installed app neither exists: the
 * developer tools would let anyone at the keyboard run script in the app's
 * own page, and a reload throws away what the owner was doing. A
 * development run keeps both.
 */
export interface MenuEntry {
  label?: string;
  role?: string;
  type?: 'separator';
  submenu?: MenuEntry[];
}

/** Menu roles that only a development run may offer. */
export const DEVELOPER_ROLES: readonly string[] = ['reload', 'forceReload', 'toggleDevTools'];

export function appMenuTemplate(options: { packaged: boolean; platform: string }): MenuEntry[] {
  const mac = options.platform === 'darwin';
  const view: MenuEntry[] = [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }];
  if (!options.packaged) view.unshift({ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' });
  return [
    ...(mac ? [{ role: 'appMenu' } satisfies MenuEntry] : []),
    { label: 'File', submenu: [mac ? { role: 'close' } : { role: 'quit' }] },
    { role: 'editMenu' },
    { label: 'View', submenu: view },
    { role: 'windowMenu' },
  ];
}

/** Every role named anywhere in a menu, for the check that a packaged menu holds no developer item. */
export function rolesIn(menu: readonly MenuEntry[]): string[] {
  return menu.flatMap((entry) => [...(entry.role !== undefined ? [entry.role] : []), ...rolesIn(entry.submenu ?? [])]);
}

/** A key press as Electron reports it in `before-input-event`. */
export interface KeyInput {
  type: string;
  key: string;
  control?: boolean;
  meta?: boolean;
  shift?: boolean;
  alt?: boolean;
}

/**
 * True for the keys that open the developer tools or reload the page:
 * F12, Ctrl+Shift+I / J / C, Cmd+Alt+I / J / C, F5 and Ctrl+R with or
 * without Shift. In the installed app these presses are swallowed before
 * the page or any menu sees them. With the menu items gone they have nothing
 * left to trigger, so this is the second lock on the same door.
 */
export function isDeveloperShortcut(input: KeyInput): boolean {
  if (input.type !== 'keyDown') return false;
  const key = input.key.toLowerCase();
  const mod = input.control === true || input.meta === true;
  if (key === 'f12' || key === 'f5') return true;
  if (mod && key === 'r') return true;
  if (mod && (input.shift === true || input.alt === true) && (key === 'i' || key === 'j' || key === 'c')) return true;
  return false;
}
