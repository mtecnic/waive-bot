import { existsSync } from 'node:fs';
import { lookup as dnsLookup } from 'node:dns/promises';
import { join } from 'node:path';
import type { ApprovalToken } from '../../shared/approvals';
import { browserHostAllowed, browserPayload } from '../../shared/browser';
import type { BrowserCommand, BrowserRefusal, BrowserResult, BrowserStatus } from '../../shared/browser';
import type { Settings } from '../../shared/settings';
import type { AuditLog } from '../audit/auditLog';
import { addressBlocked, bareHost, createHostChecker, hostKey, literalHostBlocked, schemeClass } from './addressRules';
import type { HostChecker, Lookup } from './addressRules';
import type { BrowserWindowOptions, ElectronLike, RequestDetails, SessionLike, WebContentsLike, WindowLike } from './electronSeam';
import { loadElectron } from './electronSeam';
import { buildSnapshot, ISOLATED_WORLD_ID, READ_SCRIPT, TypeAnswer, typeScript } from './extract';

export interface BrowserServiceDeps {
  settings(): Settings;
  /**
   * The inbox's own check of an approval: true once per token and only for
   * the exact payload it was given for (`browserPayload(op, host)`). The
   * service calls it itself, so nothing the host says can stand in for it.
   */
  verifyApproval(token: ApprovalToken, payload: unknown): boolean;
  audit: Pick<AuditLog, 'append'>;
  /** `<userData>`: the browser's storage partition lives under it, apart from the app's own session. */
  userDataDir: string;
  /** Test builds only: lets pages on this computer be opened, so a mock site can stand in for the web. */
  allowLoopback?: boolean;
  log(message: string, err?: unknown): void;
  /** Tests only: a stand-in for Electron. Null means "no browser engine here". Unset: the real one. */
  electron?: ElectronLike | null;
  /** Tests only: how a name is resolved for the address check. */
  lookup?: Lookup;
  /** Tests only: shorter waits. */
  loadTimeoutMs?: number;
  settleMs?: number;
  idleCloseMs?: number;
}

export const BROWSER_PARTITION_PREFIX = 'browser-';
const SELF_CHECK_PARTITION = 'browser-selfcheck';
const SELF_CHECK_PAGE = `data:text/html;charset=utf-8,${encodeURIComponent('<!doctype html><title>self-check</title><body><p>waivebot browser ready</p></body>')}`;
const LOAD_TIMEOUT_MS = 20_000;
/** After the page's own structure is there, its scripts get this long to fill it in before it is read. */
const SETTLE_MS = 800;
const SCRIPT_TIMEOUT_MS = 8000;
/** A hidden window nobody has used for this long is closed: a page left open keeps running its scripts. */
const IDLE_CLOSE_MS = 10 * 60 * 1000;
const ERR_ABORTED = -3;

/**
 * The storage partition of one bot's window. In memory unless the owner
 * switched "keep sign-ins" on; never the app's own session, and never one
 * bot's for another.
 */
export function partitionFor(botId: string, keepSignIns: boolean): string {
  return `${keepSignIns ? 'persist:' : ''}${BROWSER_PARTITION_PREFIX}${botId}`;
}

/**
 * Everything a bot's window is created with. One function, so a test can
 * read it: sandboxed, isolated, no Node anywhere, no preload script (the
 * key is absent, not empty), web security on, its own partition. The
 * earlier project ran its headless browser with the sandbox switched
 * off inside the service process; nothing here turns any of Chromium's
 * protections off, and no command-line switch is appended anywhere in this
 * folder.
 */
export function windowOptions(partition: string, title: string): BrowserWindowOptions {
  return {
    show: false,
    width: 1280,
    height: 900,
    title,
    autoHideMenuBar: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      partition,
      devTools: false,
      spellcheck: false,
      safeDialogs: true,
      navigateOnDragDrop: false,
    },
  };
}

type Blocked = { reason: Extract<BrowserRefusal, 'needs-approval' | 'blocked-address' | 'not-allowed'>; host: string; url?: string };
type LoadOutcome = { kind: 'ready' } | { kind: 'blocked'; blocked: Blocked } | { kind: 'failed'; message: string } | { kind: 'download' } | { kind: 'timeout' };

interface Page {
  botId: string;
  win: WindowLike;
  partition: string;
  /** Sites the owner approved for this window, on top of the lists. Gone when the window closes. */
  approved: Set<string>;
  /** HTTP status of the page in the window; 0 when unknown. */
  status: number;
  linkTargets: string[];
  fieldLabels: string[];
  /** The same labels as the bot and the owner were shown them; an approval to type names the box by these words. */
  fieldShown: string[];
  loginWall: boolean;
  pending: { settle(outcome: LoadOutcome): void; started: boolean } | null;
  blocked: Blocked | null;
  download: boolean;
  idle: ReturnType<typeof setTimeout> | undefined;
  asking: boolean;
  refusedByOwner: Set<string>;
}

const MESSAGES: Record<BrowserRefusal, string> = {
  'not-allowed': 'That cannot be opened in the browser.',
  'needs-approval': 'The owner has not allowed this site yet.',
  'blocked-address': 'That address is on this computer or its own network, which the browser does not open.',
  'load-failed': 'The page could not be loaded.',
  'http-error': 'The site answered with an error.',
  unavailable: 'The browser is not available on this computer right now.',
  'no-page': 'No page is open in the browser.',
};

const refusal = (reason: BrowserRefusal, extra: { host?: string; status?: number; message?: string } = {}): BrowserResult => ({
  ok: false,
  reason,
  ...(extra.host !== undefined ? { host: extra.host } : {}),
  ...(extra.status !== undefined ? { status: extra.status } : {}),
  message: extra.message ?? MESSAGES[reason],
});

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error('failed'));
      },
    );
  });
}

/** The address as it is shown and handed on: no login, no fragment. */
function shownUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    url.hash = '';
    return url.href;
  } catch {
    return '';
  }
}

/** For the owner's status list: where the window is, without the query, which can hold tokens. */
function statusUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return `${url.origin}${url.pathname}`;
  } catch {
    return '';
  }
}

/**
 * One hidden browser window per bot, owned by the main process.
 *
 * - Its own storage partition per bot (`browser-<botId>`), in memory unless
 *   the owner keeps sign-ins; nothing is shared with the app's own session
 *   or with another bot.
 * - Sandboxed, context-isolated, no Node, no preload; permissions denied,
 *   pop-ups and downloads refused; http and https only.
 * - Where the window may go is decided here, never in the agent host: the
 *   bot's own allowed sites, the owner's list, and sites the owner approved
 *   for this window. An approval is checked here against the inbox for
 *   exactly `browserPayload(op, host)`. Redirects and links are held to the
 *   same rule as they happen.
 * - Loopback, private and link-local addresses are refused (see
 *   addressRules.ts for what that check can and cannot promise in a
 *   browser).
 * - A page is read by a fixed script; what comes back is data.
 * - The owner can put the window on screen, watch, and take over.
 *
 * Verified in this repository against a fake Electron (unit tests) and
 * against the real one with pages served from this computer: by
 * test/unit/browser/realWindow.test.ts on Linux only, and by the end-to-end
 * tests (test/e2e/web.spec.ts) on Linux and on the hosted Windows CI
 * runner. Never run on a Windows desktop PC or on macOS, and never against
 * a real website.
 */
export class BrowserService {
  private readonly pages = new Map<string, Page>();
  private readonly sessions = new Map<string, SessionLike>();
  private readonly checker: HostChecker;
  private readonly listeners = new Set<(status: BrowserStatus[]) => void>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly cleared = new Set<string>();
  private readonly allowLoopback: boolean;
  private electron: ElectronLike | null | undefined;
  private check: Promise<{ ok: boolean; detail: string }> | null = null;
  private checked: { ok: boolean; detail: string } | null = null;

  constructor(private readonly deps: BrowserServiceDeps) {
    this.allowLoopback = deps.allowLoopback === true;
    this.electron = deps.electron;
    const lookup: Lookup = deps.lookup ?? ((hostname) => dnsLookup(hostname, { all: true, verbatim: true }));
    this.checker = createHostChecker(lookup, this.allowLoopback);
  }

  // ----- Self-check ---------------------------------------------------------

  /** What the self-check found, without running it. */
  health(): { state: 'unchecked' | 'ok' | 'failed'; detail: string } {
    if (this.checked === null) return { state: 'unchecked', detail: 'The browser has not been tried yet.' };
    return { state: this.checked.ok ? 'ok' : 'failed', detail: this.checked.detail };
  }

  /**
   * Proves that a window can really be created and can load and read a
   * page, by doing it once with a page that needs no network. The earlier
   * project shipped a browser tool whose browser was not installed;
   * every call failed, quietly, for months. Here the first use (or the
   * app's start-up check) finds out, the answer is kept, and the tools are
   * not offered when it is no.
   */
  selfCheck(): Promise<{ ok: boolean; detail: string }> {
    if (this.check !== null) return this.check;
    const run = this.runSelfCheck().then((result) => {
      this.checked = result;
      if (!result.ok) this.deps.log(`[browser] self-check failed: ${result.detail}`);
      // "Not ready yet" is not an answer to keep.
      if (result.detail === NOT_READY) this.check = null;
      return result;
    });
    this.check = run;
    return run;
  }

  private engine(): ElectronLike | null {
    if (this.electron === undefined) {
      try {
        this.electron = loadElectron();
      } catch {
        this.electron = null;
      }
    }
    return this.electron;
  }

  private async runSelfCheck(): Promise<{ ok: boolean; detail: string }> {
    const electron = this.engine();
    if (electron === null) return { ok: false, detail: 'No browser engine is available in this process.' };
    if (!electron.app.isReady()) return { ok: false, detail: NOT_READY };
    let win: WindowLike | undefined;
    try {
      const session = electron.session.fromPartition(SELF_CHECK_PARTITION);
      if (!this.sessions.has(SELF_CHECK_PARTITION)) {
        this.sessions.set(SELF_CHECK_PARTITION, session);
        this.lockDown(session);
        // The check page is inline; this session never reaches the network at all.
        session.webRequest.onBeforeRequest((details, callback) => {
          let inline: boolean;
          try {
            inline = schemeClass(new URL(details.url).protocol) === 'inline';
          } catch {
            inline = false;
          }
          callback({ cancel: !inline });
        });
      }
      win = new electron.BrowserWindow(windowOptions(SELF_CHECK_PARTITION, 'waivebot'));
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      await withDeadline(win.webContents.loadURL(SELF_CHECK_PAGE), 10_000);
      const raw = await withDeadline(win.webContents.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{ code: READ_SCRIPT }]), SCRIPT_TIMEOUT_MS);
      const read = buildSnapshot(raw, { url: 'about:blank', status: 200 });
      if (read === null || !read.snapshot.text.includes('waivebot browser ready')) return { ok: false, detail: 'A window opened, but its page could not be read.' };
      return { ok: true, detail: 'A browser window opened and its page could be read.' };
    } catch (err) {
      return { ok: false, detail: `A browser window could not be opened (${err instanceof Error ? err.name : 'error'}).` };
    } finally {
      try {
        if (win !== undefined && !win.isDestroyed()) win.destroy();
      } catch {
        // Already gone.
      }
    }
  }

  // ----- Commands -----------------------------------------------------------

  /** One command at a time per bot: a window has one page, and a read must see the page the open before it loaded. */
  command(botId: string, command: BrowserCommand): Promise<BrowserResult> {
    const previous = this.queues.get(botId) ?? Promise.resolve();
    const next = previous.then(
      () => this.run(botId, command),
      () => this.run(botId, command),
    );
    const guarded = next.catch((err: unknown): BrowserResult => {
      this.deps.log('[browser] a command failed', err);
      return refusal('unavailable', { message: 'The browser could not carry that out.' });
    });
    this.queues.set(botId, guarded);
    void guarded.finally(() => {
      if (this.queues.get(botId) === guarded) this.queues.delete(botId);
    });
    return guarded;
  }

  private async run(botId: string, command: BrowserCommand): Promise<BrowserResult> {
    const ready = await this.selfCheck();
    if (!ready.ok) return refusal('unavailable');
    const bot = this.deps.settings().bots.find((entry) => entry.id === botId);
    if (bot === undefined) return refusal('unavailable', { message: 'This bot no longer exists.' });
    // A bot that may not use the network has no browser at all, whatever is open or approved.
    if (bot.network.mode === 'off') {
      this.close(botId);
      return refusal('not-allowed', { message: 'This bot has no network access, so it has no browser.' });
    }
    switch (command.op) {
      case 'open':
        return this.open(botId, command.url, command.approval);
      case 'read': {
        const page = this.livePage(botId);
        if (page === undefined) return refusal('no-page');
        this.touch(page);
        return this.snapshot(page);
      }
      case 'click':
        return this.click(botId, command.link);
      case 'type':
        return this.type(botId, command);
      case 'back':
        return this.back(botId);
      case 'close':
        this.close(botId);
        return refusal('no-page', { message: 'The browser window is closed.' });
    }
  }

  /**
   * Whether this window may go to this address, as far as can be told
   * without a lookup. Used before a load and again, by the window's own
   * events, for every redirect and link.
   */
  private decide(botId: string, url: URL, approved: ReadonlySet<string>): { ok: true; host: string } | { ok: false; blocked: Blocked } {
    const host = url.host === '' ? url.protocol : hostKey(url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, blocked: { reason: 'not-allowed', host } };
    // A password in an address ends up in the site's logs and in the page's own records.
    if (url.username !== '' || url.password !== '') return { ok: false, blocked: { reason: 'not-allowed', host } };
    if (literalHostBlocked(bareHost(url), this.allowLoopback) === true) return { ok: false, blocked: { reason: 'blocked-address', host } };
    const settings = this.deps.settings();
    const bot = settings.bots.find((entry) => entry.id === botId);
    if (bot === undefined || bot.network.mode === 'off') return { ok: false, blocked: { reason: 'not-allowed', host } };
    if (approved.has(host)) return { ok: true, host };
    if (bot.network.mode === 'allowlist') {
      // A bot the owner limited to named sites is held to that list here as it is by web_fetch. The app-wide
      // list of browser sites was written with other bots in mind and does not widen this one: a site that is
      // not on the bot's own list opens only after the owner says yes to it for this bot.
      if (bot.network.hosts.some((entry) => entry.trim().toLowerCase() === host)) return { ok: true, host };
      return { ok: false, blocked: { reason: 'needs-approval', host, url: url.href } };
    }
    if (browserHostAllowed(settings.browser, host)) return { ok: true, host };
    return { ok: false, blocked: { reason: 'needs-approval', host, url: url.href } };
  }

  private async open(botId: string, rawUrl: string, approval: ApprovalToken | undefined): Promise<BrowserResult> {
    let url: URL;
    try {
      url = new URL(rawUrl.trim());
    } catch {
      return refusal('not-allowed', { message: 'That is not a complete web address.' });
    }
    url.hash = '';
    const existing = this.livePage(botId);
    const approved = new Set(existing?.approved ?? []);
    let decision = this.decide(botId, url, approved);
    if (!decision.ok && decision.blocked.reason === 'needs-approval' && approval !== undefined) {
      // The yes is checked here, with the inbox, for exactly this site: once, for this bot, and for opening only.
      // What the agent host believes about its own approval counts for nothing.
      const host = decision.blocked.host;
      if (approval.botId === botId && this.deps.verifyApproval(approval, browserPayload('open', host))) {
        approved.add(host);
        decision = this.decide(botId, url, approved);
      }
    }
    if (!decision.ok) {
      this.note(botId, 'open', `refused: ${decision.blocked.reason}`, decision.blocked.host);
      return refusal(decision.blocked.reason, { host: decision.blocked.host, ...(decision.blocked.reason === 'not-allowed' ? { message: 'Only http and https addresses without a user name or password can be opened.' } : {}) });
    }
    const host = decision.host;
    if (await this.checker.blocked(bareHost(url))) {
      this.note(botId, 'open', 'refused: blocked-address', host);
      return refusal('blocked-address', { host });
    }
    let page: Page;
    try {
      page = this.pageFor(botId);
    } catch (err) {
      this.deps.log('[browser] a window could not be created', err);
      return refusal('unavailable');
    }
    for (const entry of approved) page.approved.add(entry);
    return this.finish(page, 'open', host, await this.load(page, () => void page.win.webContents.loadURL(url.href).catch(() => undefined), false));
  }

  private async click(botId: string, link: number): Promise<BrowserResult> {
    const page = this.livePage(botId);
    if (page === undefined) return refusal('no-page');
    const target = page.linkTargets[link - 1];
    if (target === undefined) return refusal('no-page', { message: `There is no link ${link} on the page as it was last read. Read the page again.` });
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return refusal('no-page', { message: 'That link cannot be followed.' });
    }
    // The link is followed by its address, not by a click the page's scripts could turn into something else,
    // so where it leads is known and judged before anything is requested.
    const decision = this.decide(botId, url, page.approved);
    if (!decision.ok) {
      this.note(botId, 'click', `refused: ${decision.blocked.reason}`, decision.blocked.host);
      return refusal(decision.blocked.reason, { host: decision.blocked.host });
    }
    if (await this.checker.blocked(bareHost(url))) {
      this.note(botId, 'click', 'refused: blocked-address', decision.host);
      return refusal('blocked-address', { host: decision.host });
    }
    const from = shownUrl(page.win.webContents.getURL());
    const outcome = await this.load(page, () => void page.win.webContents.loadURL(url.href, from === '' ? undefined : { httpReferrer: from }).catch(() => undefined), false);
    return this.finish(page, 'click', decision.host, outcome);
  }

  private async type(botId: string, command: Extract<BrowserCommand, { op: 'type' }>): Promise<BrowserResult> {
    const page = this.livePage(botId);
    if (page === undefined) return refusal('no-page');
    let current: URL;
    try {
      current = new URL(page.win.webContents.getURL());
    } catch {
      return refusal('no-page');
    }
    const host = hostKey(current);
    const label = page.fieldLabels[command.field - 1];
    if (label === undefined) return refusal('no-page', { message: `There is no field ${command.field} on the page as it was last read. Read the page again.` });
    // A sign-in page is the owner's to fill in. A bot is never the one typing next to a password box.
    if (page.loginWall) {
      this.note(botId, 'type', 'refused: sign-in page', host);
      return refusal('not-allowed', { host, message: 'This page asks for a sign-in or a check that a person is present. Nothing is typed into it; the owner has to do that in the window.' });
    }
    // Typing always needs a fresh yes: there is no list and no earlier approval that covers it. The yes is
    // checked against what is about to be done (this site, this box, every character of this text, sent or
    // not), rebuilt here from the command itself, so an approval given for one text cannot carry another.
    const typed = { field: command.field, label: page.fieldShown[command.field - 1] ?? '', text: command.text, submit: command.submit };
    if (command.approval === undefined || command.approval.botId !== botId || !this.deps.verifyApproval(command.approval, browserPayload('type', host, typed))) {
      this.note(botId, 'type', 'refused: needs-approval', host);
      return refusal('needs-approval', { host });
    }
    this.touch(page);
    let answer: TypeAnswer;
    try {
      const raw = await withDeadline(page.win.webContents.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{ code: typeScript(command.field, label, command.text, command.submit) }]), SCRIPT_TIMEOUT_MS);
      answer = TypeAnswer.parse(raw);
    } catch {
      return refusal('load-failed', { host, message: 'The page did not take the text.' });
    }
    if (!answer.ok) {
      const why = answer.why === 'no-option' ? 'That list has no such choice. Read the page again to see the choices.' : 'The page has changed since it was read. Read the page again.';
      return refusal('no-page', { host, message: why });
    }
    // The text itself is not recorded: only that something was typed, where, and how long it was.
    this.note(botId, 'type', answer.submitted ? 'typed and sent' : 'typed', host, `${command.text.length} characters into field ${command.field}`);
    // Sending a form may or may not load another page; wait for one only if it starts.
    const outcome = await this.load(page, () => undefined, true);
    return this.finish(page, 'type', host, outcome, false);
  }

  private async back(botId: string): Promise<BrowserResult> {
    const page = this.livePage(botId);
    if (page === undefined) return refusal('no-page');
    const history = page.win.webContents.navigationHistory;
    if (!history.canGoBack()) return refusal('no-page', { message: 'There is no earlier page to go back to.' });
    const outcome = await this.load(page, () => history.goBack(), true);
    let host: string;
    try {
      host = hostKey(new URL(page.win.webContents.getURL()));
    } catch {
      host = '';
    }
    return this.finish(page, 'back', host, outcome);
  }

  /** Turns how a load ended into the answer for the host, and records where the window went (by site, never by full address). */
  private async finish(page: Page, action: string, host: string, outcome: LoadOutcome, record = true): Promise<BrowserResult> {
    this.emit();
    switch (outcome.kind) {
      case 'blocked':
        this.note(page.botId, action, `refused: ${outcome.blocked.reason}`, outcome.blocked.host, host !== outcome.blocked.host ? `on the way from ${host}` : undefined);
        return refusal(outcome.blocked.reason, {
          host: outcome.blocked.host,
          ...(outcome.blocked.reason === 'needs-approval' ? { message: 'The page tried to go on to a site the owner has not allowed, and was stopped.' } : {}),
        });
      case 'download':
        this.note(page.botId, action, 'refused: download', host);
        return refusal('load-failed', { host, message: 'That address is a file to download, not a page. The browser does not download files.' });
      case 'failed':
        this.note(page.botId, action, 'failed', host);
        return refusal('load-failed', { host, message: outcome.message });
      case 'timeout':
        this.note(page.botId, action, 'failed: timeout', host);
        return refusal('load-failed', { host, message: 'The site did not answer in time.' });
      case 'ready':
        break;
    }
    if (page.win.isDestroyed()) return refusal('no-page');
    // An error page is not the page. It is reported as a failure, with the status, and its text is not handed on as the answer.
    if (page.status >= 400) {
      this.note(page.botId, action, `http ${page.status}`, host);
      return refusal('http-error', { host, status: page.status, message: `The site answered with an error (HTTP ${page.status}). What the window shows is the site's error page, not the page that was asked for.` });
    }
    if (record) this.note(page.botId, action, 'opened', host);
    return this.snapshot(page);
  }

  private async snapshot(page: Page): Promise<BrowserResult> {
    const contents = page.win.webContents;
    const url = shownUrl(contents.getURL());
    if (url === '' || !/^https?:/i.test(url)) return refusal('no-page');
    let raw: unknown;
    try {
      raw = await withDeadline(contents.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{ code: READ_SCRIPT }]), SCRIPT_TIMEOUT_MS);
    } catch {
      return refusal('load-failed', { message: 'The page could not be read.' });
    }
    const read = buildSnapshot(raw, { url, status: page.status });
    // An answer of the wrong shape did not come from the script as written. Nothing of it is passed on.
    if (read === null) return refusal('load-failed', { message: 'The page could not be read.' });
    page.linkTargets = read.linkTargets;
    page.fieldLabels = read.fieldLabels;
    page.fieldShown = read.snapshot.fields.map((field) => field.label);
    page.loginWall = read.snapshot.loginWall;
    return { ok: true, page: read.snapshot };
  }

  // ----- Loading ------------------------------------------------------------

  /**
   * Starts something that may load a page and waits for how it ends. With
   * `optional`, no load starting at all within the settle time is a normal
   * end (a form that changed the page in place).
   */
  private load(page: Page, start: () => void, optional: boolean): Promise<LoadOutcome> {
    this.touch(page);
    const timeout = this.deps.loadTimeoutMs ?? LOAD_TIMEOUT_MS;
    const settleMs = this.deps.settleMs ?? SETTLE_MS;
    return new Promise<LoadOutcome>((resolve) => {
      let done = false;
      const timers: ReturnType<typeof setTimeout>[] = [];
      const pending = {
        started: !optional,
        settle: (outcome: LoadOutcome): void => {
          if (done) return;
          done = true;
          for (const timer of timers) clearTimeout(timer);
          if (page.pending === pending) page.pending = null;
          resolve(outcome);
        },
      };
      page.pending = pending;
      page.blocked = null;
      page.download = false;
      if (!optional) page.status = 0;
      timers.push(
        setTimeout(() => {
          try {
            if (!page.win.isDestroyed()) page.win.webContents.stop();
          } catch {
            // The window went away while waiting.
          }
          pending.settle({ kind: 'timeout' });
        }, timeout),
      );
      if (optional) {
        timers.push(
          setTimeout(() => {
            if (!pending.started) pending.settle({ kind: 'ready' });
          }, settleMs + 100),
        );
      }
      try {
        start();
      } catch {
        pending.settle({ kind: 'failed', message: 'The page could not be loaded.' });
      }
    });
  }

  private blockedNavigation(page: Page, blocked: Blocked): void {
    page.blocked = blocked;
    if (page.pending !== null) {
      page.pending.settle({ kind: 'blocked', blocked });
      return;
    }
    // Nothing was waiting: the page itself, or the owner at the window, tried to leave.
    this.note(page.botId, 'navigate', `refused: ${blocked.reason}`, blocked.host);
    if (blocked.reason === 'needs-approval' && blocked.url !== undefined) void this.askAtWindow(page, blocked.host, blocked.url);
  }

  /**
   * The owner is at the window and it was stopped from leaving for a site
   * that is not allowed yet: ask them, in a box the app draws and a page
   * cannot reach. Only while the window is on screen; a hidden window never
   * asks anybody anything.
   */
  private async askAtWindow(page: Page, host: string, url: string): Promise<void> {
    const dialog = this.engine()?.dialog;
    if (dialog === undefined || page.asking || page.win.isDestroyed() || !page.win.isVisible() || page.refusedByOwner.has(host)) return;
    page.asking = true;
    try {
      const answer = await dialog.showMessageBox(page.win, {
        type: 'question',
        buttons: ["Don't open", 'Open this site'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: 'Open another site?',
        message: `This page wants to go to ${host}.`,
        detail: 'You have not allowed that site for this bot. If you open it, the bot can read pages there until this window is closed.',
      });
      if (answer.response !== 1) {
        page.refusedByOwner.add(host);
        return;
      }
      if (page.win.isDestroyed()) return;
      page.approved.add(host);
      this.note(page.botId, 'navigate', 'allowed by the owner at the window', host);
      void page.win.webContents.loadURL(url).catch(() => undefined);
    } catch (err) {
      this.deps.log('[browser] could not ask at the window', err);
    } finally {
      page.asking = false;
    }
  }

  // ----- Windows and sessions ------------------------------------------------

  private livePage(botId: string): Page | undefined {
    const page = this.pages.get(botId);
    if (page === undefined) return undefined;
    if (page.win.isDestroyed()) {
      this.forget(page);
      return undefined;
    }
    return page;
  }

  private pageFor(botId: string): Page {
    const electron = this.engine();
    if (electron === null) throw new Error('no browser engine');
    const settings = this.deps.settings();
    const keep = settings.browser.keepSignIns;
    const partition = partitionFor(botId, keep);
    const existing = this.livePage(botId);
    if (existing !== undefined) {
      if (existing.partition === partition) return existing;
      // "Keep sign-ins" was switched since the window opened: it starts again on the right storage.
      this.close(botId);
    }
    if (!keep) this.clearKept(electron, botId);
    this.prepareSession(electron, partition, botId);
    const name = settings.bots.find((bot) => bot.id === botId)?.name ?? botId;
    const win = new electron.BrowserWindow(windowOptions(partition, `${name}: browser`));
    const page: Page = { botId, win, partition, approved: new Set(), status: 0, linkTargets: [], fieldLabels: [], fieldShown: [], loginWall: false, pending: null, blocked: null, download: false, idle: undefined, asking: false, refusedByOwner: new Set() };
    this.pages.set(botId, page);
    this.wire(page);
    return page;
  }

  /** Sign-ins kept earlier are removed once "keep sign-ins" is off, the first time the bot's browser is used after that. */
  private clearKept(electron: ElectronLike, botId: string): void {
    if (this.cleared.has(botId)) return;
    this.cleared.add(botId);
    try {
      // Only when something was kept: asking for the session would otherwise create the very folder this removes.
      if (!existsSync(join(this.deps.userDataDir, 'Partitions', `${BROWSER_PARTITION_PREFIX}${botId}`))) return;
      void electron.session
        .fromPartition(partitionFor(botId, true))
        .clearStorageData()
        .catch((err: unknown) => this.deps.log('[browser] kept sign-ins could not be removed', err));
    } catch (err) {
      this.deps.log('[browser] kept sign-ins could not be removed', err);
    }
  }

  /** Everything a page could ask the computer for is refused, and nothing is saved to disk by a page. */
  private lockDown(session: SessionLike): void {
    // The app guards every session it creates as if it were its own window's: it adds the app's own content
    // policy to every answer. On a website that policy is not protection, it is breakage (the site's own scripts
    // and styles would be refused), so it is taken off here. The request filter the app also installs is replaced
    // by this service's own below, which is the rule that fits a browser: the web yes, this computer no.
    session.webRequest.onHeadersReceived?.(null);
    session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.setPermissionCheckHandler(() => false);
    session.setDevicePermissionHandler?.(() => false);
    session.on('will-download', (event: { preventDefault(): void }, item?: { cancel?(): void }) => {
      event.preventDefault();
      try {
        item?.cancel?.();
      } catch {
        // Already cancelled.
      }
    });
    try {
      // Some sites refuse a browser that names the app it is embedded in. Nothing is hidden beyond that: it is still Chromium.
      const agent = session.getUserAgent();
      const plain = agent.replace(/ Electron\/\S+/, '').replace(/ waivebot\/\S+/i, '');
      if (plain !== agent && plain !== '') session.setUserAgent(plain);
    } catch {
      // The default user agent stays.
    }
  }

  private prepareSession(electron: ElectronLike, partition: string, botId: string): SessionLike {
    const known = this.sessions.get(partition);
    if (known !== undefined) return known;
    const session = electron.session.fromPartition(partition);
    this.sessions.set(partition, session);
    this.lockDown(session);
    session.on('will-download', () => {
      const page = this.pages.get(botId);
      if (page === undefined) return;
      page.download = true;
      page.pending?.settle({ kind: 'download' });
    });
    // Every request the window makes: the page itself, redirects, pictures, scripts, background calls.
    session.webRequest.onBeforeRequest((details, callback) => {
      this.requestAllowed(botId, details).then(
        (allowed) => callback({ cancel: !allowed }),
        // A fault while deciding is a no.
        () => callback({ cancel: true }),
      );
    });
    // The address a response really came from. Chromium resolved the name itself, so this is the first moment the
    // real address is known; a closed one means the name was pointed somewhere it should not go, and the window is shut.
    session.webRequest.onResponseStarted((details) => {
      if (details.ip === undefined || details.ip === '' || !addressBlocked(details.ip, this.allowLoopback)) return;
      void this.viaProxy(session, details.url).then((proxied) => {
        // Through a proxy the address is the proxy's, which says nothing about the site.
        if (proxied) return;
        const page = this.pages.get(botId);
        if (page === undefined) return;
        let host: string;
        try {
          host = hostKey(new URL(details.url));
        } catch {
          host = '';
        }
        this.deps.log(`[browser] a response came from a closed address; the window of ${botId} was closed`);
        this.note(botId, 'navigate', 'refused: blocked-address', host, 'the site answered from an address on this computer or its network; the window was closed');
        page.pending?.settle({ kind: 'blocked', blocked: { reason: 'blocked-address', host } });
        this.close(botId);
      });
    });
    return session;
  }

  private async viaProxy(session: SessionLike, url: string): Promise<boolean> {
    const resolve = (session as SessionLike & { resolveProxy?(url: string): Promise<string> }).resolveProxy;
    if (typeof resolve !== 'function') return false;
    try {
      const answer = await resolve.call(session, url);
      return typeof answer === 'string' && answer.trim() !== '' && !/^DIRECT\b/i.test(answer.trim());
    } catch {
      return false;
    }
  }

  private async requestAllowed(botId: string, details: RequestDetails): Promise<boolean> {
    let url: URL;
    try {
      url = new URL(details.url);
    } catch {
      return false;
    }
    const mainFrame = details.resourceType === 'mainFrame';
    const page = this.pages.get(botId);
    const kind = schemeClass(url.protocol);
    if (kind === 'refused') {
      if (mainFrame && page !== undefined) this.blockedNavigation(page, { reason: 'not-allowed', host: url.protocol });
      return false;
    }
    if (kind === 'inline') {
      // Inline content inside a page is the page. As the page itself, only the empty page is allowed.
      return !mainFrame || url.href === 'about:blank';
    }
    // Only where the window itself goes is held to the lists. What an allowed page loads into itself (pictures,
    // styles, scripts from other public hosts) is that page's own doing and is let through, for a limited bot
    // too: a bot cannot choose those addresses, since it can only open, follow a numbered link, or type with
    // the owner's yes. Closed addresses are refused for every request, below.
    if (mainFrame) {
      if (page === undefined) return false;
      const decision = this.decide(botId, url, page.approved);
      if (!decision.ok) {
        this.blockedNavigation(page, decision.blocked);
        return false;
      }
    }
    if (await this.checker.blocked(bareHost(url))) {
      if (mainFrame && page !== undefined) this.blockedNavigation(page, { reason: 'blocked-address', host: hostKey(url) });
      return false;
    }
    return true;
  }

  private wire(page: Page): void {
    const { win, botId } = page;
    const contents: WebContentsLike = win.webContents;
    contents.setAudioMuted(true);
    // A page's peer-to-peer connections may not go around the request filter or show the addresses of the owner's network.
    contents.setWebRTCIPHandlingPolicy?.('disable_non_proxied_udp');
    // No second window, ever: a link that wants one is followed in this window by its number, or not at all.
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-attach-webview', (event: { preventDefault(): void }) => event.preventDefault());
    // A page may not hold the window open with an "are you sure you want to leave" box.
    contents.on('will-prevent-unload', (event: { preventDefault(): void }) => event.preventDefault());

    // Links, scripts and forms that take the window somewhere, and redirects a site answers with. The request filter
    // above would stop them too; stopping them here as well means the load never starts and the reason is exact.
    const guard = (event: { preventDefault(): void; url?: string; isMainFrame?: boolean }, legacyUrl?: unknown, _inPlace?: unknown, legacyMainFrame?: unknown): void => {
      const target = typeof event.url === 'string' ? event.url : typeof legacyUrl === 'string' ? legacyUrl : '';
      const mainFrame = typeof event.isMainFrame === 'boolean' ? event.isMainFrame : legacyMainFrame !== false;
      if (!mainFrame) return;
      let url: URL;
      try {
        url = new URL(target);
      } catch {
        event.preventDefault();
        return;
      }
      const decision = this.decide(botId, url, page.approved);
      if (decision.ok) return;
      event.preventDefault();
      this.blockedNavigation(page, decision.blocked);
    };
// The app stops every window it creates from leaving the app's own page (src/main/window.ts). A browser
    // window has to be able to move between websites, so that rule is replaced, on this window only and in the
    // same breath, by the one above: allowed and approved sites, nothing else.
    contents.removeAllListeners?.('will-navigate');
    contents.removeAllListeners?.('will-redirect');
    contents.on('will-navigate', guard);
    contents.on('will-redirect', guard);

    contents.on('did-start-navigation', (event: { isMainFrame?: boolean; isSameDocument?: boolean }, _url?: unknown, legacyInPlace?: unknown, legacyMainFrame?: unknown) => {
      const mainFrame = typeof event.isMainFrame === 'boolean' ? event.isMainFrame : legacyMainFrame !== false;
      const sameDocument = typeof event.isSameDocument === 'boolean' ? event.isSameDocument : legacyInPlace === true;
      if (mainFrame && !sameDocument && page.pending !== null) page.pending.started = true;
    });
    contents.on('did-navigate', (_event: unknown, _url: unknown, httpResponseCode: unknown) => {
      page.status = typeof httpResponseCode === 'number' && httpResponseCode > 0 ? httpResponseCode : 0;
      // A new page: the numbers of the old one mean nothing on it.
      page.linkTargets = [];
      page.fieldLabels = [];
      page.fieldShown = [];
      page.loginWall = false;
      this.emit();
    });
    contents.on('did-navigate-in-page', () => this.emit());
    contents.on('page-title-updated', () => this.emit());
    contents.on('dom-ready', () => {
      const pending = page.pending;
      if (pending === null || !pending.started) return;
      // The structure is there; the page's own scripts get a moment to fill it in before it is read.
      setTimeout(() => pending.settle({ kind: 'ready' }), this.deps.settleMs ?? SETTLE_MS);
    });
    contents.on('did-fail-load', (_event: unknown, errorCode: unknown, errorDescription: unknown, _validatedUrl: unknown, isMainFrame: unknown) => {
      if (isMainFrame === false) return;
      const pending = page.pending;
      if (pending === null) return;
      if (page.blocked !== null) return pending.settle({ kind: 'blocked', blocked: page.blocked });
      if (page.download) return pending.settle({ kind: 'download' });
      if (errorCode === ERR_ABORTED) {
        // Replaced by another load (a script sent the page on), or stopped by one of the rules above, whose own
        // report arrives a moment later. Only if nothing follows was it simply interrupted.
        setTimeout(() => {
          if (page.pending !== pending) return;
          if (page.blocked !== null) return pending.settle({ kind: 'blocked', blocked: page.blocked });
          if (page.download) return pending.settle({ kind: 'download' });
          let loading: boolean;
          try {
            loading = !contents.isDestroyed() && contents.isLoading();
          } catch {
            loading = false;
          }
          if (!loading) pending.settle({ kind: 'failed', message: 'The page stopped loading before it was there.' });
        }, 1000);
        return;
      }
      const code = typeof errorDescription === 'string' && /^[A-Z_]{3,60}$/.test(errorDescription) ? ` (${errorDescription})` : '';
      pending.settle({ kind: 'failed', message: `The page could not be loaded${code}. The address may be wrong, or the site may be down.` });
    });
    this.quietDialogs(contents);

    win.on('closed', () => this.forget(page));
    win.on('show', () => this.emit());
    win.on('hide', () => this.emit());
  }

  /**
   * alert, confirm and prompt would each put up a box and stop the page
   * until someone answers; in a hidden window nobody can. They are answered
   * "no" at once. Best effort: a window where this cannot be set up still
   * works, and a stuck page runs into the load deadline.
   */
  private quietDialogs(contents: WebContentsLike): void {
    try {
      contents.debugger.attach('1.3');
      contents.debugger.on('message', (_event: unknown, method: unknown) => {
        if (method === 'Page.javascriptDialogOpening') void contents.debugger.sendCommand('Page.handleJavaScriptDialog', { accept: false }).catch(() => undefined);
      });
      void contents.debugger.sendCommand('Page.enable').catch(() => undefined);
    } catch {
      // Left as it is.
    }
  }

  private touch(page: Page): void {
    if (page.idle !== undefined) clearTimeout(page.idle);
    const timer = setTimeout(() => {
      // A window the owner is looking at is theirs to close.
      if (!page.win.isDestroyed() && page.win.isVisible()) return this.touch(page);
      this.close(page.botId);
    }, this.deps.idleCloseMs ?? IDLE_CLOSE_MS);
    (timer as { unref?(): void }).unref?.();
    page.idle = timer;
  }

  private forget(page: Page): void {
    if (page.idle !== undefined) clearTimeout(page.idle);
    page.pending?.settle({ kind: 'failed', message: 'The browser window was closed.' });
    if (this.pages.get(page.botId) === page) {
      this.pages.delete(page.botId);
      this.emit();
    }
  }

  private note(botId: string, action: string, status: string, host: string, detail?: string): void {
    // By site only. A full address can carry a search, a token or a name in its query, and none of that belongs in the log.
    void this.deps.audit
      .append({ kind: 'browser', botId, tool: 'browser', action, status: status.slice(0, 64), ...(host !== '' ? { resource: host.slice(0, 300) } : {}), ...(detail !== undefined ? { detail } : {}) })
      .catch((err: unknown) => this.deps.log('[browser] an audit line could not be written', err));
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    const status = this.status();
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch (err) {
        this.deps.log('[browser] a status listener failed', err);
      }
    }
  }

  // ----- For the owner -------------------------------------------------------

  status(): BrowserStatus[] {
    const out: BrowserStatus[] = [];
    for (const page of this.pages.values()) {
      if (page.win.isDestroyed()) continue;
      const contents = page.win.webContents;
      out.push({ botId: page.botId, url: statusUrl(contents.getURL()), title: contents.getTitle().replace(/\s+/g, ' ').trim().slice(0, 200), visible: page.win.isVisible() });
    }
    return out;
  }

  /** Puts a bot's window on screen for the owner to look at. False when it has none. */
  show(botId: string): boolean {
    const page = this.livePage(botId);
    if (page === undefined) return false;
    page.win.show();
    this.note(botId, 'show', 'shown', '');
    this.emit();
    return true;
  }

  hide(botId: string): void {
    const page = this.livePage(botId);
    if (page === undefined) return;
    page.win.hide();
    this.emit();
  }

  close(botId: string): void {
    const page = this.pages.get(botId);
    if (page === undefined) return;
    try {
      if (!page.win.isDestroyed()) page.win.destroy();
    } catch {
      // Already gone.
    }
    this.forget(page);
  }

  /** Closes every window. Called when the app quits or its main window closes. */
  dispose(): void {
    for (const botId of [...this.pages.keys()]) this.close(botId);
  }

  /** Subscribes to changes of the open windows. Returns the function that unsubscribes. */
  onStatus(cb: (status: BrowserStatus[]) => void): () => void {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  }
}

const NOT_READY = 'The app has not finished starting.';
