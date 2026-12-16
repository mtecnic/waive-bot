import { app, BrowserWindow, session } from 'electron';
import type { Session, WebContents, WebFrameMain } from 'electron';
import { join } from 'node:path';
import { isFileUrlFor, isFileUrlInside } from './appPage';
import { isDeveloperShortcut } from './background/appMenu';
import { mediaPermissionAllowed } from './mediaPermission';
import { quietSession, spellCheckStaysOn } from './quietChromium';

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

function devServerUrl(): string | undefined {
  // electron-vite sets this only while its dev server runs. A packaged build
  // ignores it so the environment cannot point the app at remote content.
  if (app.isPackaged) return undefined;
  const url = process.env.ELECTRON_RENDERER_URL;
  return url === undefined || url === '' ? undefined : url;
}

/**
 * The app's own icon (build/icon.png, made from build/icon.svg), for the window and the taskbar where the system
 * does not take it from the program file. It ships beside `out` in the packaged app (electron-builder.yml).
 */
export function appIconPath(): string {
  return join(__dirname, '../../build/icon.png');
}

function rendererDir(): string {
  return join(__dirname, '../renderer');
}

function rendererIndex(): string {
  return join(rendererDir(), 'index.html');
}

/**
 * True when `url` is the app's own page (query and fragment are ignored). Outside the dev server the two are
 * compared as file paths, not as address strings: see appPage.ts for why.
 */
export function isAppUrl(url: string, platform: NodeJS.Platform = process.platform): boolean {
  const dev = devServerUrl();
  if (dev !== undefined) {
    try {
      return new URL(url).origin === new URL(dev).origin;
    } catch {
      return false;
    }
  }
  return isFileUrlFor(url, rendererIndex(), platform);
}

/** IPC is honoured only from the top-level frame of the app's own page. */
export function isTrustedFrame(frame: WebFrameMain | null): boolean {
  if (frame === null) return false;
  try {
    return frame.parent === null && isAppUrl(frame.url);
  } catch {
    // Accessing a frame that was disposed mid-call throws.
    return false;
  }
}

/** A sub-resource the production page may load: only files shipped with the app, anywhere below the page's own folder. */
export function isAppResource(url: string, platform: NodeJS.Platform = process.platform): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === 'devtools:' || parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
    return true;
  }
  return isFileUrlInside(url, rendererDir(), platform);
}

function hardenWebContents(contents: WebContents): void {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event, url) => {
    if (!isAppUrl(url)) event.preventDefault();
  });
  // A frame inside the app's own page (the file pane's preview of an HTML file a bot wrote) never goes anywhere:
  // a link clicked in it must not load another address into the frame, in a development build either. Only the
  // app's own pages are meant: a bot's browser window shows other people's sites, frames and all, under the
  // browser service's own rules.
  contents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && isAppUrl(contents.getURL())) event.preventDefault();
  });
  contents.on('will-redirect', (event, url) => {
    if (!isAppUrl(url)) event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}

/** Whether the owner has voice switched on, read each time a page asks for the microphone. Off until main says where to look. */
let voiceEnabled: () => boolean = () => false;

/** Called once by the main process with a reader of the owner's voice switch. */
export function setVoiceSwitch(read: () => boolean): void {
  voiceEnabled = read;
}

function microphoneAllowed(ask: { permission: string; mediaTypes: readonly string[]; isMainFrame: boolean; requestingUrl: string }): boolean {
  let enabled = false;
  try {
    enabled = voiceEnabled();
  } catch {
    // Settings that cannot be read mean the switch is off.
  }
  return mediaPermissionAllowed(ask, { voiceEnabled: enabled, isAppUrl });
}

function hardenSession(target: Session): void {
  // No dictionary is fetched for spell checking (see quietChromium.ts).
  quietSession(target);
  // Everything is refused, with one exception decided in mediaPermission.ts: the microphone for the app's own
  // page while voice is switched on. The content security policy is not touched for it.
  target.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const media = details as { mediaTypes?: readonly string[]; isMainFrame?: boolean; requestingUrl?: string };
    callback(microphoneAllowed({ permission, mediaTypes: media.mediaTypes ?? [], isMainFrame: media.isMainFrame === true, requestingUrl: media.requestingUrl ?? '' }));
  });
  target.setPermissionCheckHandler((_contents, permission, _origin, details) => {
    const media = details as { mediaType?: string; isMainFrame?: boolean; requestingUrl?: string };
    return microphoneAllowed({ permission, mediaTypes: media.mediaType === undefined ? [] : [media.mediaType], isMainFrame: media.isMainFrame === true, requestingUrl: media.requestingUrl ?? '' });
  });
  target.setDevicePermissionHandler(() => false);

  // The dev server needs inline scripts and a websocket for hot reload, so
  // the strict policy applies to the built pages only.
  if (devServerUrl() !== undefined) return;

  target.webRequest.onBeforeRequest((details, callback) => {
    // The page never needs the network: model traffic belongs to the agent
    // host. Refusing everything else here backs up the CSP.
    callback({ cancel: !isAppResource(details.url) });
  });
  target.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [CONTENT_SECURITY_POLICY],
      },
    });
  });
}

let hardeningInstalled = false;

/**
 * Applies the guards to every webContents and session the app ever creates,
 * not just the main window, so a future window cannot be opened unguarded.
 * Call once, after the app is ready.
 */
export function installHardening(): void {
  if (hardeningInstalled) return;
  hardeningInstalled = true;
  app.on('web-contents-created', (_event, contents) => {
    hardenWebContents(contents);
  });
  app.on('session-created', (created) => {
    hardenSession(created);
  });
  hardenSession(session.defaultSession);
}

/** One line per problem, capped, so a page that floods the console cannot fill memory. */
export function startupProblemLine(kind: string, detail: string): string {
  return `${kind}: ${detail.replace(/\s+/g, ' ').trim().slice(0, 600)}`;
}

/**
 * A window that stays empty tells its owner nothing. This collects what went wrong while the page
 * started (a failed load, a preload that threw, an error on the page, a crashed process), prints
 * each to the terminal, and if the page has drawn nothing after a few seconds writes the list into it.
 */
function watchStartup(win: BrowserWindow): void {
  const problems: string[] = [];
  const note = (kind: string, detail: string): void => {
    const line = startupProblemLine(kind, detail);
    if (problems.length < 20) problems.push(line);
    console.error(`[waivebot] ${line}`);
  };
  const contents = win.webContents;
  contents.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
    if (isMainFrame) note('The page did not load', `${description} (${code}) ${url}`);
  });
  contents.on('preload-error', (_e, path, error) => note('The preload script failed', `${path}: ${error.message}`));
  contents.on('render-process-gone', (_e, details) => note('The page process stopped', `${details.reason} (exit code ${details.exitCode})`));
  contents.on('console-message', (event) => {
    const e = event as unknown as { level?: string | number; message?: string; sourceId?: string; lineNumber?: number };
    if (e.level === 'error' || e.level === 3) note('Error on the page', `${e.message ?? ''} (${e.sourceId ?? ''}:${e.lineNumber ?? 0})`);
  });
  contents.once('did-finish-load', () => {
    setTimeout(() => {
      if (win.isDestroyed()) return;
      const lines = problems.length > 0 ? problems : [app.isPackaged ? 'No error was reported.' : 'No error was reported. Open View, Toggle Developer Tools, Console to look further.'];
      const text = ['waivebot did not start.', '', ...lines, '', 'These lines are also in the terminal that started the app.'].join('\n');
      const script = `(() => { const r = document.getElementById('root'); if (!r || r.childElementCount > 0) return false; const p = document.createElement('pre'); p.textContent = ${JSON.stringify(text)}; p.style.cssText = 'white-space:pre-wrap;padding:24px;font:14px/1.5 system-ui,sans-serif;user-select:text'; r.appendChild(p); return true; })()`;
      contents.executeJavaScript(script).then((shown) => {
        if (shown === true) console.error('[waivebot] The window drew nothing within 6 seconds of loading.');
      }, () => undefined);
    }, 6000);
  });
}

export interface MainWindowOptions {
  /** False for a start in the notification area (`--hidden`): the window is made and loaded, and shown only when asked for. */
  show?: boolean;
  /**
   * The installed app: no developer tools, and the keys that would open them or reload the page do nothing.
   * Defaults to whether the app is packaged; a test build can ask for it to check exactly this.
   */
  locked?: boolean;
}

export function createMainWindow(options: MainWindowOptions = {}): BrowserWindow {
  installHardening();
  const locked = options.locked ?? app.isPackaged;

  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 640,
    minHeight: 480,
    show: false,
    title: 'Waivebot',
    icon: appIconPath(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      // The installed app has no developer tools at all: with this off, nothing can open them, by key, menu or code.
      devTools: !locked,
      // Off where checking would fetch a dictionary from the network (see quietChromium.ts).
      spellcheck: spellCheckStaysOn(process.platform),
    },
  });

  win.once('ready-to-show', () => {
    if (options.show !== false) win.show();
  });
  if (locked) {
    // Before the page or a menu sees the key: F12, Ctrl+Shift+I and Ctrl+R do nothing in the installed app.
    win.webContents.on('before-input-event', (event, input) => {
      if (isDeveloperShortcut(input)) event.preventDefault();
    });
  }

  watchStartup(win);

  const dev = devServerUrl();
  if (dev !== undefined) void win.loadURL(dev);
  else void win.loadFile(rendererIndex());

  return win;
}
