import * as electronModule from 'electron';

/**
 * The few parts of Electron the browser service uses, as narrow types. The
 * real module satisfies them; a unit test hands in a stand-in with the same
 * shape and reads back what the service did with it (the options a window
 * was created with, the handlers it installed). Listeners are loosely typed
 * on purpose: Electron's own overloads cannot be written down narrowly here
 * without importing the whole module into every test.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- event listeners of many shapes; see the note above
export type Listener = (...args: any[]) => void;

export interface DebuggerLike {
  attach(version?: string): void;
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: Listener): unknown;
}

export interface RequestDetails {
  url: string;
  resourceType?: string;
  webContentsId?: number;
  /** The address the request really went to. Only on a response. */
  ip?: string;
}

export interface SessionLike {
  setPermissionRequestHandler(handler: ((webContents: unknown, permission: string, callback: (granted: boolean) => void) => void) | null): void;
  setPermissionCheckHandler(handler: (() => boolean) | null): void;
  setDevicePermissionHandler?(handler: (() => boolean) | null): void;
  setDisplayMediaRequestHandler?(handler: null): void;
  on(event: string, listener: Listener): unknown;
  webRequest: {
    onBeforeRequest(listener: (details: RequestDetails, callback: (response: { cancel?: boolean }) => void) => void): void;
    onResponseStarted(listener: (details: RequestDetails) => void): void;
    /** Only ever called with null here: to take a listener off. */
    onHeadersReceived?(listener: null): void;
  };
  getUserAgent(): string;
  setUserAgent(userAgent: string): void;
  clearStorageData(): Promise<void>;
}

export interface WebContentsLike {
  id: number;
  session: SessionLike;
  loadURL(url: string, options?: { httpReferrer?: string }): Promise<void>;
  stop(): void;
  getURL(): string;
  getTitle(): string;
  isLoading(): boolean;
  isDestroyed(): boolean;
  setAudioMuted(muted: boolean): void;
  setWebRTCIPHandlingPolicy?(policy: 'disable_non_proxied_udp'): void;
  setWindowOpenHandler(handler: () => { action: 'deny' }): void;
  executeJavaScriptInIsolatedWorld(worldId: number, scripts: { code: string }[]): Promise<unknown>;
  navigationHistory: { canGoBack(): boolean; goBack(): void };
  debugger: DebuggerLike;
  on(event: string, listener: Listener): unknown;
  removeAllListeners?(event: string): unknown;
}

export interface WindowLike {
  webContents: WebContentsLike;
  show(): void;
  hide(): void;
  isVisible(): boolean;
  isDestroyed(): boolean;
  destroy(): void;
  on(event: string, listener: Listener): unknown;
}

/** Exactly what a bot's window is created with. Kept as a named type so a test can state what it must and must not hold. */
export interface BrowserWindowOptions {
  show: false;
  width: number;
  height: number;
  title: string;
  autoHideMenuBar: true;
  webPreferences: {
    sandbox: true;
    contextIsolation: true;
    nodeIntegration: false;
    nodeIntegrationInSubFrames: false;
    nodeIntegrationInWorker: false;
    webviewTag: false;
    webSecurity: true;
    allowRunningInsecureContent: false;
    partition: string;
    devTools: false;
    spellcheck: false;
    safeDialogs: true;
    navigateOnDragDrop: false;
  };
}

export interface ElectronLike {
  app: { isReady(): boolean };
  BrowserWindow: new (options: BrowserWindowOptions) => WindowLike;
  session: { fromPartition(partition: string): SessionLike };
  dialog?: {
    showMessageBox(window: WindowLike, options: { type: 'question'; buttons: string[]; defaultId: number; cancelId: number; title: string; message: string; detail: string; noLink: boolean }): Promise<{ response: number }>;
  };
}

/**
 * The real Electron, or null where there is none (a unit test under plain
 * Node, where the package is only the path of its program). Nothing is
 * assumed: a module without a window class is "no browser".
 */
export function loadElectron(): ElectronLike | null {
  const candidate = electronModule as unknown as Partial<ElectronLike> | undefined;
  if (candidate === undefined || candidate === null) return null;
  if (typeof candidate.BrowserWindow !== 'function' || candidate.session === undefined || candidate.app === undefined) return null;
  if (typeof candidate.session.fromPartition !== 'function' || typeof candidate.app.isReady !== 'function') return null;
  return candidate as ElectronLike;
}
