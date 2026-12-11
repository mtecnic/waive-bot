import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'vite';
import type { BrowserResult } from '../../../src/shared/browser';

/**
 * The browser service with real Electron windows, against two small sites
 * served from this machine (test/fixtures/mockSite.ts). Everything the fake
 * engine in the other tests can only assume is checked here for real: that
 * a bot's window cannot see the app's cookies, has no Node and no bridge,
 * that a redirect or a script cannot take it to a site that is not allowed,
 * that pop-ups, downloads and permissions are refused.
 *
 * Runs only where it can: Linux with xvfb-run and the Electron binary. It
 * was never run on Windows or macOS, and never against a real website.
 * Anywhere else the whole file is skipped, and the name of the skipped
 * group says why.
 *
 * Chromium's own operating-system sandbox is used only where it can start:
 * not as root (Chromium refuses), and only when its setuid helper is
 * installed the way Chromium demands (owned by root, mode 4755). A plain
 * `npm ci` never installs it that way, so on a developer machine, in this
 * container and on a hosted CI runner the harness is started with
 * --no-sandbox, exactly like the end-to-end tests. The operating-system
 * sandbox is therefore NOT what this test exercises. What it checks is the
 * isolation the service itself asks for, which does not depend on that
 * switch: the window's own options (sandbox: true, contextIsolation, no
 * Node, no preload), its separate session, and what it refuses.
 *
 * Set WAIVEBOT_SKIP_REAL_BROWSER=1 to leave it out.
 */
const require = createRequire(import.meta.url);

function electronBinary(): string | null {
  try {
    const path = require('electron') as unknown;
    return typeof path === 'string' && existsSync(path) ? path : null;
  } catch {
    return null;
  }
}

function hasXvfb(): boolean {
  try {
    execFileSync('which', ['xvfb-run'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const binary = electronBinary();

/** Why this file cannot run here, or null when it can. */
function whyNot(): string | null {
  if (process.env.WAIVEBOT_SKIP_REAL_BROWSER === '1') return 'WAIVEBOT_SKIP_REAL_BROWSER=1 is set';
  if (process.platform !== 'linux') return `written for Linux with xvfb-run; this is ${process.platform}`;
  if (binary === null) return 'the Electron binary is not installed';
  if (!hasXvfb()) return 'xvfb-run is not installed';
  return null;
}

/**
 * True when Chromium can start with its operating-system sandbox: not root,
 * and the setuid helper next to the binary is owned by root with mode 4755.
 * Anything else makes Chromium abort at start ("The SUID sandbox helper
 * binary was found, but is not configured correctly").
 */
function osSandboxUsable(electron: string): boolean {
  if (typeof process.getuid !== 'function' || process.getuid() === 0) return false;
  try {
    const helper = statSync(join(dirname(electron), 'chrome-sandbox'));
    return helper.uid === 0 && (helper.mode & 0o7777) === 0o4755;
  } catch {
    return false;
  }
}

const skipReason = whyNot();
const runnable = skipReason === null;

type Findings = Record<string, unknown>;
let findings: Findings = {};
let output = '';
let outDir = '';

const result = (key: string): BrowserResult => findings[key] as BrowserResult;
const text = (key: string): string => String(findings[key]);

describe.skipIf(!runnable)(`the browser service with real Electron windows (Linux only; pages served from this machine)${skipReason === null ? '' : ` [skipped: ${skipReason}]`}`, () => {
  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'wb-browser-harness-'));
    await build({
      configFile: false,
      logLevel: 'silent',
      build: {
        ssr: join(__dirname, 'real/harness.ts'),
        outDir,
        emptyOutDir: false,
        minify: false,
        rollupOptions: { external: ['electron'], output: { format: 'cjs', entryFileNames: 'harness.cjs' } },
      },
      // Everything but Electron goes into the one file: it runs from a temporary folder with no node_modules.
      ssr: { noExternal: true },
    });
    const electron = binary ?? '';
    const args = ['-a', electron, ...(osSandboxUsable(electron) ? [] : ['--no-sandbox']), join(outDir, 'harness.cjs')];
    output = await new Promise<string>((resolve) => {
      const child = spawn('xvfb-run', args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, NODE_OPTIONS: '' } });
      let all = '';
      child.stdout.on('data', (chunk: Buffer) => void (all += chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => void (all += chunk.toString('utf8')));
      const timer = setTimeout(() => child.kill('SIGKILL'), 100_000);
      child.on('close', () => {
        clearTimeout(timer);
        resolve(all);
      });
    });
    const line = output.split('\n').find((entry) => entry.startsWith('FINDINGS '));
    findings = line === undefined ? {} : (JSON.parse(line.slice('FINDINGS '.length)) as Findings);
  }, 150_000);

  afterAll(() => {
    if (outDir !== '') rmSync(outDir, { recursive: true, force: true });
  });

  it('ran to the end', () => {
    expect(findings.crash, output.slice(-2000)).toBeUndefined();
    expect(Object.keys(findings).length, output.slice(-2000)).toBeGreaterThan(40);
  });

  it('P-367: the self-check really opens a window, loads a page and reads it', () => {
    expect(findings.selfCheck).toEqual({ ok: true, detail: 'A browser window opened and its page could be read.' });
    expect(findings.health).toMatchObject({ state: 'ok' });
  });

  it('reads a page: the main part first, numbered links to web addresses only, capped', () => {
    const article = result('article');
    if (!article.ok) throw new Error(JSON.stringify(article));
    expect(article.page).toMatchObject({ title: 'Opening hours', status: 200, loginWall: false, truncated: false });
    expect(article.page.text).toContain('Open nine to five.');
    // The footer and the page's script are outside the main part and are not what is read.
    expect(findings.articleHasInjection).toBe(false);
    expect(article.page.text).not.toContain('window.track');
    expect(article.page.links.map((link) => link.text)).toEqual(['Home', 'Contact form', 'Second page']);
    expect(new Set(article.page.links.map((link) => link.host)).size).toBe(1);
    expect(result('read')).toEqual(article);
    const long = result('long');
    expect(long.ok && long.page.text.length).toBe(8000);
    expect(long.ok && long.page.truncated).toBe(true);
    const many = result('manyLinks');
    expect(many.ok && many.page.links.length).toBe(50);
  });

  it('follows a numbered link and goes back', () => {
    expect(result('click')).toMatchObject({ ok: true, page: { title: 'Second' } });
    expect(result('back')).toMatchObject({ ok: true, page: { title: 'Opening hours' } });
    expect(result('allowedRedirect')).toMatchObject({ ok: true, page: { title: 'Second' } });
  });

  it('S5, X-27: a bot\'s window sees nothing of the app\'s session, of Node, or of another bot', () => {
    // The app's own session holds a cookie for this very site; the window's requests never carried it.
    expect(findings.appCookies).toEqual(['app-session']);
    expect(findings.articleCookieHeader).toEqual(['']);
    expect(text('whoami')).toContain('cookie header: []');
    expect(text('whoami')).toContain('storage: [null] keys: []');
    expect(text('whoami')).not.toContain('owner-secret');
    // No Node, no process, no bridge into the app.
    expect(text('node')).toContain('require=undefined process=undefined waivebot=undefined');
    // Its own cookie and storage are its own...
    expect(text('ownCookie')).toContain('cookie header: [visit=from-the-bot]');
    expect(text('ownCookie')).toContain('storage: [bot-storage]');
    expect(findings.botCookies).toEqual(['visit']);
    // ...and another bot's window has neither.
    expect(text('otherBot')).toContain('cookie header: []');
    expect(text('otherBot')).toContain('storage: [null] keys: []');
    expect(findings.siteCookieHeaders).toEqual(['', 'visit=from-the-bot', '']);
    expect(String(findings.userAgent)).not.toContain('Electron');
  });

  it('goes nowhere the owner has not allowed: not by address, by redirect, or by a script on the page', () => {
    expect(result('unlisted')).toMatchObject({ ok: false, reason: 'needs-approval' });
    expect(result('wrongToken')).toMatchObject({ ok: false, reason: 'needs-approval' });
    expect(result('otherBotsToken')).toMatchObject({ ok: false, reason: 'needs-approval' });
    expect(result('redirect')).toMatchObject({ ok: false, reason: 'needs-approval' });
    expect(result('scriptLeave')).toMatchObject({ ok: false, reason: 'needs-approval' });
    expect(String(findings.afterScriptLeave)).toMatch(/\/leave$/);
    // Not one request reached the other site while it was not approved.
    expect(findings.otherReachedWhileUnapproved).toBe(0);
    expect(result('approved')).toMatchObject({ ok: true, page: { title: 'Opening hours' } });
    expect(result('tokenReused')).toMatchObject({ ok: false, reason: 'needs-approval' });
    expect(result('approvedStays')).toMatchObject({ ok: true, page: { title: 'Second' } });
  });

  it('P-365: an error status is a failure; a download is refused; a page that never answers is given up on', () => {
    expect(result('missing')).toMatchObject({ ok: false, reason: 'http-error', status: 404 });
    expect(JSON.stringify(findings.missing)).not.toContain('Please approve');
    expect(result('file')).toMatchObject({ ok: false, reason: 'load-failed', message: expect.stringContaining('does not download files') as string });
    expect(result('slow')).toMatchObject({ ok: false, reason: 'load-failed', message: 'The site did not answer in time.' });
    expect(result('fileScheme')).toMatchObject({ ok: false, reason: 'not-allowed' });
    expect(result('offline')).toMatchObject({ ok: false, reason: 'not-allowed' });
  });

  it('refuses pop-ups and every permission, and a page cannot hold the window with an alert', () => {
    expect(text('popup')).toContain('popup refused');
    expect(findings.windowsAfterPopup).toBe(2);
    expect(text('geoLater')).toContain('location refused');
    expect(text('geoLater')).not.toContain('location given');
    expect(text('geoLater')).not.toContain('notifications granted');
    expect(text('alert')).toContain('after alert, confirm=false');
  });

  it('flags a sign-in page and a captcha, lists no password field, and types nothing there', () => {
    expect(result('login')).toMatchObject({ ok: true, page: { loginWall: true, fields: [{ n: 1, label: 'Email', kind: 'email' }] } });
    expect(result('captcha')).toMatchObject({ ok: true, page: { loginWall: true } });
    expect(result('typeOnLogin')).toMatchObject({ ok: false, reason: 'not-allowed' });
  });

  it('types into a numbered field only with an approval for typing on that site, and what is typed reaches the page as text', () => {
    const form = result('form');
    // The hidden field and the file field are not offered.
    expect(form.ok && form.page.fields).toEqual([
      { n: 1, label: 'Your message', kind: 'text' },
      { n: 2, label: 'Topic (choices: Orders, Opening hours)', kind: 'select' },
      { n: 3, label: 'Anything else', kind: 'textarea' },
    ]);
    expect(result('typeNoApproval')).toMatchObject({ ok: false, reason: 'needs-approval' });
    expect(result('typeOpenToken')).toMatchObject({ ok: false, reason: 'needs-approval' });
    expect(result('typeSelect')).toMatchObject({ ok: true });
    expect(result('typed')).toMatchObject({ ok: true, page: { title: 'Sent' } });
    const sent = new URLSearchParams((findings.sentQuery as string[])[0]);
    expect(sent.get('message')).toBe('hello "there" </script>');
    expect(sent.get('topic')).toBe('b');
  });

  it('can be shown, hidden and closed', () => {
    expect([findings.show, findings.visible, findings.hidden, findings.showNone]).toEqual([true, true, false, false]);
    expect(result('afterHide')).toMatchObject({ ok: true, page: { title: 'Contact' } });
    expect(result('typeAfterHide')).toMatchObject({ ok: true, page: { title: 'Sent' } });
    expect(result('close')).toMatchObject({ ok: false, reason: 'no-page', message: 'The browser window is closed.' });
    expect(findings.afterClose).toEqual(['second']);
    expect(result('readAfterClose')).toMatchObject({ ok: false, reason: 'no-page' });
  });

  it('without the test switch this computer\'s own addresses are closed, and a page cannot reach the owner\'s network', () => {
    expect(result('strictLoopback')).toMatchObject({ ok: false, reason: 'blocked-address' });
    expect(result('strictLocalhost')).toMatchObject({ ok: false, reason: 'blocked-address' });
    expect(findings.strictRequests).toBe(0);
    expect(text('fetchPrivate')).toContain('blocked');
  });

  it('keeps sign-ins on disk only when the owner asked for it', () => {
    expect(findings.keptCookies).toEqual(['visit']);
  });

  it('the activity log names sites and never an address with its query', () => {
    const audits = findings.audits as { action?: string; status: string; resource?: string; detail?: string }[];
    expect(audits.length).toBeGreaterThan(20);
    for (const entry of audits) {
      expect(entry.resource ?? '', JSON.stringify(entry)).not.toMatch(/[/?]/);
      expect(entry.detail ?? '').not.toContain('hello');
    }
    expect(audits.some((entry) => entry.action === 'type' && entry.status === 'typed and sent')).toBe(true);
  });
});
