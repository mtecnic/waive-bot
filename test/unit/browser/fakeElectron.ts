import type { BrowserWindowOptions, ElectronLike, Listener, RequestDetails, SessionLike, WebContentsLike, WindowLike } from '../../../src/main/browser/electronSeam';

/**
 * A stand-in for the parts of Electron the browser service uses. It keeps
 * what the service did (the options of every window, the handlers put on
 * every session) and plays back the events a real window sends for a load,
 * a redirect, a download or a page that navigates by itself, in the order
 * the real one sends them. What the real one does is checked separately, in
 * realWindow.test.ts; this exists so the service's decisions can be tested
 * one at a time without a display.
 */

export interface FakeAnswer {
  status?: number;
  /** A server-side redirect to this address. */
  redirect?: string;
  download?: boolean;
  /** Never finishes loading. */
  hang?: boolean;
  /** Fails with this Chromium error name. */
  fail?: string;
  title?: string;
  /** The address the response "came from" (reported to onResponseStarted). */
  ip?: string;
  /** What the read script returns on this page. Default: a small ordinary page. */
  read?: unknown;
}

const preventable = (extra: Record<string, unknown> = {}) => {
  const event = { prevented: false, preventDefault: () => void (event.prevented = true), ...extra };
  return event;
};

export class FakeSession implements SessionLike {
  permissionRequest: Parameters<SessionLike['setPermissionRequestHandler']>[0] = null;
  permissionCheck: (() => boolean) | null = null;
  devicePermission: (() => boolean) | null = null;
  beforeRequest: ((details: RequestDetails, callback: (response: { cancel?: boolean }) => void) => void) | null = null;
  responseStarted: ((details: RequestDetails) => void) | null = null;
  userAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Electron/45.6.1 Safari/537.36';
  cleared = 0;
  /** What rewrites response headers on this session. The app's own guard puts its content policy here. */
  headersReceived: (() => void) | null = null;
  proxy = 'DIRECT';
  private readonly listeners = new Map<string, Listener[]>();
  constructor(readonly partition: string) {}
  setPermissionRequestHandler(handler: Parameters<SessionLike['setPermissionRequestHandler']>[0]): void {
    this.permissionRequest = handler;
  }
  setPermissionCheckHandler(handler: (() => boolean) | null): void {
    this.permissionCheck = handler;
  }
  setDevicePermissionHandler(handler: (() => boolean) | null): void {
    this.devicePermission = handler;
  }
  on(event: string, listener: Listener): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }
  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
  webRequest = {
    onBeforeRequest: (listener: NonNullable<FakeSession['beforeRequest']>): void => {
      this.beforeRequest = listener;
    },
    onResponseStarted: (listener: NonNullable<FakeSession['responseStarted']>): void => {
      this.responseStarted = listener;
    },
    onHeadersReceived: (listener: null): void => {
      this.headersReceived = listener;
    },
  };
  getUserAgent(): string {
    return this.userAgent;
  }
  setUserAgent(userAgent: string): void {
    this.userAgent = userAgent;
  }
  clearStorageData(): Promise<void> {
    this.cleared += 1;
    return Promise.resolve();
  }
  resolveProxy(): Promise<string> {
    return Promise.resolve(this.proxy);
  }
  /** Asks the installed request filter, as Chromium does before every request. True when the request may go out. */
  allows(details: RequestDetails): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.beforeRequest === null) return resolve(true);
      this.beforeRequest(details, (response) => resolve(response.cancel !== true));
    });
  }
}

export class FakeContents implements WebContentsLike {
  private static next = 1;
  readonly id = (FakeContents.next += 1);
  url = '';
  title = '';
  loading = false;
  destroyed = false;
  muted = false;
  windowOpen: (() => { action: 'deny' }) | null = null;
  /** Every script run in the isolated world, in order. */
  scripts: { world: number; code: string }[] = [];
  /** Addresses actually requested (after the filter said yes). */
  requested: string[] = [];
  stack: string[] = [];
  /** What the type script returns. */
  typeAnswer: unknown = { ok: true, submitted: false };
  /** A navigation the page starts right after the type script ran (a form being sent). */
  afterType: string | null = null;
  debuggerAttached = false;
  debuggerCommands: string[] = [];
  private readonly listeners = new Map<string, Listener[]>();
  private current: FakeAnswer = {};

  constructor(
    readonly session: FakeSession,
    private readonly world: FakeElectron,
  ) {}

  on(event: string, listener: Listener): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }
  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
  has(event: string): boolean {
    return (this.listeners.get(event) ?? []).length > 0;
  }
  removeAllListeners(event: string): this {
    this.listeners.delete(event);
    return this;
  }

  loadURL(url: string): Promise<void> {
    return this.navigate(url, false);
  }

  /** The page itself (a link, a script, a form) tries to take the window somewhere. */
  pageNavigates(url: string): Promise<void> {
    return this.navigate(url, true).catch(() => undefined);
  }

  private async navigate(first: string, byPage: boolean): Promise<void> {
    let url = first;
    if (byPage) {
      const event = preventable({ url, isMainFrame: true });
      this.emit('will-navigate', event, url, false, true);
      if (event.prevented) return;
    }
    this.loading = true;
    this.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }, url, false, true);
    for (let hop = 0; hop < 10; hop += 1) {
      if (!(await this.session.allows({ url, resourceType: 'mainFrame', webContentsId: this.id }))) return this.failed(-20, 'ERR_BLOCKED_BY_CLIENT', url);
      if (this.destroyed) return;
      this.requested.push(url);
      const answer = this.world.answer(url);
      if (answer.ip !== undefined) this.session.responseStarted?.({ url, resourceType: 'mainFrame', webContentsId: this.id, ip: answer.ip });
      if (this.destroyed) return;
      if (answer.redirect !== undefined) {
        const target = new URL(answer.redirect, url).href;
        const event = preventable({ url: target, isMainFrame: true });
        this.emit('will-redirect', event, target, false, true);
        if (event.prevented) return this.failed(-3, 'ERR_ABORTED', url);
        url = target;
        continue;
      }
      if (answer.download === true) {
        const event = preventable();
        this.session.emit('will-download', event, { cancel: () => undefined });
        this.world.downloadsPrevented += event.prevented ? 1 : 0;
        return this.failed(-3, 'ERR_ABORTED', url);
      }
      if (answer.fail !== undefined) return this.failed(-105, answer.fail, url);
      if (answer.hang === true) return new Promise<void>(() => undefined);
      this.url = url;
      this.title = answer.title ?? 'A page';
      this.current = answer;
      this.stack.push(url);
      this.emit('did-navigate', {}, url, answer.status ?? 200);
      this.emit('page-title-updated', {});
      this.emit('dom-ready', {});
      this.loading = false;
      this.emit('did-finish-load', {});
      return;
    }
  }

  private failed(code: number, description: string, url: string): Promise<void> {
    this.loading = false;
    this.emit('did-fail-load', {}, code, description, url, true);
    return Promise.reject(new Error(description));
  }

  stop(): void {
    this.loading = false;
  }
  getURL(): string {
    return this.url;
  }
  getTitle(): string {
    return this.title;
  }
  isLoading(): boolean {
    return this.loading;
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  setAudioMuted(muted: boolean): void {
    this.muted = muted;
  }
  setWindowOpenHandler(handler: () => { action: 'deny' }): void {
    this.windowOpen = handler;
  }
  executeJavaScriptInIsolatedWorld(world: number, scripts: { code: string }[]): Promise<unknown> {
    const code = scripts[0]?.code ?? '';
    this.scripts.push({ world, code });
    if (code.includes('dispatchEvent')) {
      const next = this.afterType;
      this.afterType = null;
      if (next !== null) setTimeout(() => void this.pageNavigates(next), 0);
      return Promise.resolve(this.typeAnswer);
    }
    return Promise.resolve(this.current.read ?? this.world.defaultRead);
  }
  navigationHistory = {
    canGoBack: (): boolean => this.stack.length > 1,
    goBack: (): void => {
      this.stack.pop();
      const previous = this.stack.pop();
      if (previous !== undefined) void this.navigate(previous, false).catch(() => undefined);
    },
  };
  debugger = {
    attach: (): void => {
      this.debuggerAttached = true;
    },
    sendCommand: (method: string): Promise<unknown> => {
      this.debuggerCommands.push(method);
      return Promise.resolve({});
    },
    on: (): void => undefined,
  };
}

export class FakeWindow implements WindowLike {
  readonly webContents: FakeContents;
  visible = false;
  private gone = false;
  private readonly listeners = new Map<string, Listener[]>();
  constructor(
    readonly options: BrowserWindowOptions,
    world: FakeElectron,
  ) {
    this.webContents = new FakeContents(world.sessionOf(options.webPreferences.partition), world);
  }
  on(event: string, listener: Listener): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }
  private emit(event: string): void {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }
  show(): void {
    this.visible = true;
    this.emit('show');
  }
  hide(): void {
    this.visible = false;
    this.emit('hide');
  }
  isVisible(): boolean {
    return this.visible;
  }
  isDestroyed(): boolean {
    return this.gone;
  }
  destroy(): void {
    if (this.gone) return;
    this.gone = true;
    this.webContents.destroyed = true;
    this.emit('closed');
  }
}

export const ORDINARY_READ = {
  title: 'A page',
  text: 'Some text on the page.',
  fromMain: true,
  links: [
    { text: 'Same site', href: 'https://shop.example/next' },
    { text: 'Elsewhere', href: 'https://other.example/landing?ref=1' },
  ],
  fields: [{ label: 'Your message', kind: 'text' }],
  password: false,
  captcha: false,
};

export class FakeElectron implements ElectronLike {
  ready = true;
  windows: FakeWindow[] = [];
  sessions = new Map<string, FakeSession>();
  answers = new Map<string, FakeAnswer>();
  defaultRead: unknown = ORDINARY_READ;
  downloadsPrevented = 0;
  /** What the owner answers when asked at the window: 1 is "open this site". */
  dialogAnswer = 0;
  dialogs: { message: string; detail: string; buttons: string[]; defaultId: number }[] = [];
  /** Stands for the guards the app puts on every window and session it creates. */
  appHardening = false;
  /** Makes creating a window throw, as on a machine where the engine cannot start. */
  broken = false;

  app = { isReady: (): boolean => this.ready };
  session = { fromPartition: (partition: string): FakeSession => this.sessionOf(partition) };
  dialog = {
    showMessageBox: (_window: WindowLike, options: { message: string; detail: string; buttons: string[]; defaultId: number }): Promise<{ response: number }> => {
      this.dialogs.push(options);
      return Promise.resolve({ response: this.dialogAnswer });
    },
  };
  // A class expression, so `new electron.BrowserWindow(options)` builds a window that knows this world.
  BrowserWindow: new (options: BrowserWindowOptions) => FakeWindow = ((world: FakeElectron) =>
    class extends FakeWindow {
      constructor(options: BrowserWindowOptions) {
        if (world.broken) throw new Error('no display');
        super(options, world);
        if (world.appHardening) {
          // What src/main/window.ts does to every window the app creates: it may not leave the app's own page.
          this.webContents.on('will-navigate', (event: { preventDefault(): void }) => event.preventDefault());
          this.webContents.on('will-redirect', (event: { preventDefault(): void }) => event.preventDefault());
        }
        world.windows.push(this);
      }
    })(this);

  sessionOf(partition: string): FakeSession {
    let session = this.sessions.get(partition);
    if (session === undefined) {
      session = new FakeSession(partition);
      if (this.appHardening) session.headersReceived = () => undefined;
      this.sessions.set(partition, session);
    }
    return session;
  }

  answer(url: string): FakeAnswer {
    if (url.startsWith('data:')) return { title: 'self-check', read: { ...ORDINARY_READ, text: 'waivebot browser ready', links: [], fields: [] } };
    return this.answers.get(url) ?? this.answers.get(new URL(url).origin + new URL(url).pathname) ?? {};
  }

  /** The window of a bot, not the self-check's. */
  windowOf(botId: string): FakeWindow | undefined {
    return [...this.windows].reverse().find((window) => window.options.webPreferences.partition.endsWith(`browser-${botId}`) && !window.isDestroyed());
  }
}
