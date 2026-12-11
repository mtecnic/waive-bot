import { BrowserWindow, globalShortcut, screen } from 'electron';
import type { Settings } from '../shared/settings';

/**
 * The quick-entry window (requirement S11): a small box opened from anywhere
 * with a shortcut, for typing a message. What is entered is handed to the
 * app's own window, into the message box, for the owner to read and send; it
 * is never sent to a bot from here and never answers an approval. Off unless
 * the owner switches it on, and the shortcut is only registered while it is.
 *
 * NOT VERIFIED HERE: a system-wide shortcut and an always-on-top window
 * behave differently on each desktop. `createQuickEntry` is tested through
 * the seam below; `electronQuickEntrySeam` has not been exercised in this
 * container (no desktop to press a system-wide key on).
 */
export interface QuickEntrySeam {
  /** Registers a system-wide shortcut. False when the system refused (another program has it). */
  register(accelerator: string, onPress: () => void): boolean;
  unregister(accelerator: string): void;
  /** Shows the entry box and resolves with what was entered, or null when it was dismissed. */
  prompt(): Promise<string | null>;
  closePrompt(): void;
}

export interface QuickEntryDeps {
  settings(): Settings;
  seam: QuickEntrySeam;
  /** Hands the text to the app's own window and brings that window forward. */
  deliver(text: string): void;
  log(message: string, err?: unknown): void;
}

export interface QuickEntry {
  /** Registers or drops the shortcut so that it matches the settings. */
  sync(): void;
  /** Plain words when the shortcut could not be registered; undefined otherwise. */
  problem(): string | undefined;
  dispose(): void;
}

/** One message box's worth. The page's own limit on inserted text applies after this. */
export const QUICK_ENTRY_MAX_CHARS = 4000;

export function quickEntryTaken(accelerator: string): string {
  return `The shortcut ${accelerator} is already used by another program, so quick entry is not active. Choose a different shortcut in Settings, under Voice.`;
}

export function createQuickEntry(deps: QuickEntryDeps): QuickEntry {
  /** The shortcut the system currently holds for us, if any. */
  let registered: string | null = null;
  let problem: string | undefined;
  let open = false;
  let disposed = false;

  const wanted = (): string | null => {
    try {
      const quick = deps.settings().voice.quickEntry;
      return quick.enabled ? quick.accelerator : null;
    } catch (err) {
      // Settings that cannot be read mean "off": a system-wide key is not held on a guess.
      deps.log('quick entry: the settings could not be read', err);
      return null;
    }
  };

  const drop = (): void => {
    if (registered === null) return;
    const accelerator = registered;
    registered = null;
    try {
      deps.seam.unregister(accelerator);
    } catch (err) {
      deps.log('quick entry: the shortcut could not be released', err);
    }
  };

  const onPress = (): void => {
    if (disposed) return;
    // The key can still fire between a settings change and the system letting go of it.
    if (wanted() === null) return;
    // A second press while the box is open closes it, like pressing Escape.
    if (open) {
      deps.seam.closePrompt();
      return;
    }
    open = true;
    deps.seam
      .prompt()
      .then((entered) => {
        open = false;
        if (disposed || entered === null) return;
        const text = entered.trim().slice(0, QUICK_ENTRY_MAX_CHARS);
        if (text === '') return;
        // Into the message box only. Nothing here can send it or answer anything with it.
        deps.deliver(text);
      })
      .catch((err: unknown) => {
        open = false;
        deps.log('quick entry: the entry box failed', err);
      });
  };

  const sync = (): void => {
    if (disposed) return;
    const want = wanted();
    if (want !== null && want === registered) return;
    drop();
    problem = undefined;
    if (want === null) {
      if (open) deps.seam.closePrompt();
      return;
    }
    // A shortcut that was refused is tried again on every change: the other program may have gone.
    let ok = false;
    try {
      ok = deps.seam.register(want, onPress);
    } catch (err) {
      deps.log('quick entry: the shortcut could not be registered', err);
    }
    if (ok) registered = want;
    else problem = quickEntryTaken(want);
  };

  return {
    sync,
    problem: () => problem,
    dispose: () => {
      if (disposed) return;
      drop();
      disposed = true;
      try {
        deps.seam.closePrompt();
      } catch {
        // Quitting: nothing more to do about a window that will not close.
      }
    },
  };
}

/** Where the entry box's form "goes". Never loaded: the navigation is stopped and only the typed text is read from it. */
const SUBMIT_URL = 'https://quick-entry.invalid/submit';

/**
 * The page of the entry box. No script at all: it is one form, and
 * submitting it is a navigation that main stops and reads. So the window
 * needs no preload and no bridge, and nothing a page could do there reaches
 * anything.
 */
const PROMPT_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action https://quick-entry.invalid">
<title>Quick entry</title>
<style>
html,body{margin:0;height:100%;font:15px system-ui,sans-serif;background:#1f2430;color:#f2f4f8}
form{display:flex;gap:8px;align-items:center;height:100%;padding:0 12px;box-sizing:border-box}
input{flex:1;font:inherit;padding:8px 10px;border-radius:6px;border:1px solid #556;background:#2a3040;color:inherit}
button{font:inherit;padding:8px 12px;border-radius:6px;border:0;background:#4c7dff;color:#fff}
</style></head><body>
<form action="${SUBMIT_URL}" method="get">
<input name="t" maxlength="${String(QUICK_ENTRY_MAX_CHARS)}" autofocus autocomplete="off" aria-label="Message" placeholder="Type a message. It goes into the message box; nothing is sent until you send it.">
<button type="submit">Add</button>
</form></body></html>`;

/**
 * The seam over Electron: a system-wide shortcut and a small window of the
 * app's own, sandboxed like every other and with no preload.
 *
 * NOT VERIFIED HERE (see the top of this file).
 */
export function electronQuickEntrySeam(): QuickEntrySeam {
  let win: BrowserWindow | null = null;
  let settle: ((text: string | null) => void) | null = null;

  const finish = (text: string | null): void => {
    const done = settle;
    settle = null;
    const current = win;
    win = null;
    if (current !== null && !current.isDestroyed()) current.destroy();
    done?.(text);
  };

  return {
    register: (accelerator, onPress) => {
      try {
        return globalShortcut.register(accelerator, onPress);
      } catch {
        // Electron throws on a shortcut it cannot parse; to the owner that is the same as "not available".
        return false;
      }
    },
    unregister: (accelerator) => {
      globalShortcut.unregister(accelerator);
    },
    prompt: () => {
      if (win !== null) finish(null);
      return new Promise<string | null>((resolve) => {
        settle = resolve;
        const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
        const width = Math.min(640, area.width);
        const created = new BrowserWindow({
          width,
          height: 64,
          x: Math.round(area.x + (area.width - width) / 2),
          y: Math.round(area.y + area.height / 4),
          frame: false,
          resizable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          skipTaskbar: true,
          alwaysOnTop: true,
          show: false,
          title: 'Quick entry',
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            webSecurity: true,
            javascript: false,
            // No dictionary is fetched for the words typed here (see quietChromium.ts).
            spellcheck: false,
            // Its own throwaway session: nothing typed here is kept, and it shares nothing with the app's page.
            partition: 'quick-entry',
          },
        });
        win = created;
        created.webContents.on('will-navigate', (event, url) => {
          event.preventDefault();
          if (!url.startsWith(`${SUBMIT_URL}?`)) return;
          let text: string | null;
          try {
            text = new URL(url).searchParams.get('t');
          } catch {
            text = null;
          }
          finish(text);
        });
        created.webContents.on('before-input-event', (event, input) => {
          if (input.type === 'keyDown' && input.key === 'Escape') {
            event.preventDefault();
            finish(null);
          }
        });
        created.on('blur', () => finish(null));
        created.on('closed', () => {
          if (win === created) {
            win = null;
            const done = settle;
            settle = null;
            done?.(null);
          }
        });
        created.once('ready-to-show', () => {
          if (created.isDestroyed()) return;
          created.show();
          created.focus();
        });
        created.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PROMPT_PAGE)}`).catch(() => finish(null));
      });
    },
    closePrompt: () => {
      if (win !== null) finish(null);
    },
  };
}
