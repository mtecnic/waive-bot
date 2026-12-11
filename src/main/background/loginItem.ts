import { BACKGROUND_TEXTS } from '../../shared/background';
import { HIDDEN_ARG } from './closeBehaviour';

/** What is handed to Electron's `app.setLoginItemSettings`, and again to `getLoginItemSettings` to read it back. */
export interface LoginItemSettings {
  openAtLogin: boolean;
  /** The program Windows starts: the installed app itself. */
  path: string;
  /** Start in the notification area, with no window. */
  args: string[];
  /** The name of the entry in the list of programs Windows starts, as the owner sees it in Task Manager. */
  name: string;
}

export type LoginItemPlan = { available: true; settings: LoginItemSettings } | { available: false; reason: string };

export interface LoginItemFacts {
  platform: string;
  /** False for a run from a checkout (`npm run dev`, `npm start`, the tests). */
  isPackaged: boolean;
  /** `process.execPath`: in the installed app, the app's own program file. */
  execPath: string;
  /** The owner's switch. */
  wanted: boolean;
}

/**
 * Whether "start with Windows" can be offered here, and exactly what to
 * register when it can.
 *
 * Only the installed Windows app qualifies. The installer (NSIS) puts the
 * app's own program file where `execPath` points and nothing in front of it,
 * so that file is what Windows must start. In a development run `execPath`
 * is the Electron binary inside node_modules: registering that would start
 * a bare Electron at every sign-in, so the switch is shown as unavailable
 * with the reason instead. The entry is always described in full, also when
 * it is being switched off, because Windows removes an entry only when told
 * the same program and arguments it was made with.
 */
export function loginItemPlan(facts: LoginItemFacts): LoginItemPlan {
  if (facts.platform !== 'win32') return { available: false, reason: BACKGROUND_TEXTS.loginOnlyWindows };
  if (!facts.isPackaged) return { available: false, reason: BACKGROUND_TEXTS.loginOnlyInstalled };
  return { available: true, settings: { openAtLogin: facts.wanted, path: facts.execPath, args: [HIDDEN_ARG], name: 'waivebot' } };
}
