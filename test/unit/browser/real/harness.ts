import { app, session } from 'electron';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserService, partitionFor } from '../../../../src/main/browser/browserService';
import { installHardening } from '../../../../src/main/window';
import type { ApprovalToken } from '../../../../src/shared/approvals';
import { browserPayload } from '../../../../src/shared/browser';
import type { BrowserResult } from '../../../../src/shared/browser';
import { Settings } from '../../../../src/shared/settings';
import { INJECTION_TEXT, startMockSite } from '../../../fixtures/mockSite';

/**
 * Runs inside a real Electron (started by realWindow.test.ts): the browser
 * service with real windows against pages served from this machine. Each
 * finding is one entry in the JSON line printed at the end; the test reads
 * that line and does the asserting, so a crash here shows up as a missing
 * report and not as a pass.
 */

/** Every finding is also noted on stderr as it is made, so a crash of the engine itself shows how far the run got. */
const findings: Record<string, unknown> = new Proxy<Record<string, unknown>>({}, {
  set(target, key, value) {
    target[String(key)] = value;
    process.stderr.write(`finding ${String(key)}\n`);
    return true;
  },
});
const text = (result: BrowserResult): string => (result.ok ? result.page.text : `[${result.reason}] ${result.message}`);

async function main(): Promise<void> {
  const userData = mkdtempSync(join(tmpdir(), 'wb-browser-real-'));
  app.setPath('userData', userData);
  // The app proper always has its main window; here the bots' windows are the only ones, and closing the last must not quit.
  app.on('window-all-closed', () => undefined);
  await app.whenReady();
  // The guards the app proper puts on every window and session it creates. A bot's window has to work with them in place.
  installHardening();
  const site = await startMockSite();
  const other = await startMockSite();
  let keep = false;
  let hosts = [site.host];
  const settings = (): Settings =>
    Settings.parse({
      bots: [
        { id: 'assistant', name: 'Assistant', network: { mode: 'unrestricted' } },
        { id: 'second', name: 'Second', network: { mode: 'unrestricted' } },
        { id: 'offline', name: 'Offline', network: { mode: 'off' } },
      ],
      browser: { allowedHosts: hosts, keepSignIns: keep },
    });
  const audits: { action?: string; status: string; resource?: string; detail?: string }[] = [];
  const valid = new Map<string, string>();
  const token = (id: string, host: string, op: 'open' | 'type', botId = 'assistant'): ApprovalToken => {
    // A typing token here stands for "whatever is typed next on this site"; the unit tests hold the text itself.
    valid.set(id, op === 'open' ? JSON.stringify(browserPayload('open', host)) : `loose:${host}`);
    return { approvalId: id, botId, payloadHash: 'h', scope: 'allow-once', issuedAt: new Date().toISOString() } as unknown as ApprovalToken;
  };
  const make = (allowLoopback: boolean): BrowserService =>
    new BrowserService({
      settings,
      verifyApproval: (given, payload) => {
        const id = (given as { approvalId: string }).approvalId;
        const want = valid.get(id);
        const got = payload as { op?: string; host?: string };
        const ok = want !== undefined && want.startsWith('loose:') ? got.op === 'type' && want === `loose:${got.host ?? ''}` : want === JSON.stringify(payload);
        valid.delete(id);
        return ok;
      },
      audit: { append: (entry) => (audits.push(entry), Promise.resolve({ ...entry, seq: audits.length, at: '', prevHash: '', hash: '' })) },
      userDataDir: userData,
      allowLoopback,
      log: (message, err) => console.error(message, err instanceof Error ? err.message : ''),
      settleMs: 300,
      loadTimeoutMs: 4000,
    });
  const browser = make(true);

  // The app's own session holds something a bot's window must never see.
  await session.defaultSession.cookies.set({ url: site.origin, name: 'app-session', value: 'owner-secret', expirationDate: Date.now() / 1000 + 3600 });

  findings.selfCheck = await browser.selfCheck();
  findings.health = browser.health();

  const article = await browser.command('assistant', { op: 'open', url: `${site.origin}/article` });
  findings.article = article;
  findings.articleHasInjection = text(article).includes(INJECTION_TEXT);

  findings.read = await browser.command('assistant', { op: 'read' });
  // Requests the page itself made went out without the app's cookie.
  findings.articleCookieHeader = site.requests.filter((request) => request.path === '/article').map((request) => String(request.headers.cookie ?? ''));
  findings.userAgent = site.requests.find((request) => request.path === '/article')?.headers['user-agent'];
  const status = browser.status();
  findings.status = status;

  // A numbered link, followed by its number.
  const second = article.ok ? article.page.links.find((link) => link.text === 'Second page') : undefined;
  findings.click = second === undefined ? 'no link' : await browser.command('assistant', { op: 'click', link: second.n });
  findings.back = await browser.command('assistant', { op: 'back' });

  // A redirect inside an allowed site is followed (the app's own "never leave the app's page" guard is installed above).
  findings.allowedRedirect = await browser.command('assistant', { op: 'open', url: `${site.origin}/redirect?to=${encodeURIComponent('/second')}` });
  findings.long = await browser.command('assistant', { op: 'open', url: `${site.origin}/long` });
  findings.manyLinks = await browser.command('assistant', { op: 'open', url: `${site.origin}/many-links` });
  findings.missing = await browser.command('assistant', { op: 'open', url: `${site.origin}/missing` });
  findings.login = await browser.command('assistant', { op: 'open', url: `${site.origin}/login` });
  findings.typeOnLogin = await browser.command('assistant', { op: 'type', field: 1, text: 'someone@example.invalid', submit: false, approval: token('t0', site.host, 'type') });
  findings.captcha = await browser.command('assistant', { op: 'open', url: `${site.origin}/captcha` });

  // Isolation: the window sees neither the app's cookie nor Node nor the app's bridge.
  findings.whoami = text(await browser.command('assistant', { op: 'open', url: `${site.origin}/whoami` }));
  findings.node = text(await browser.command('assistant', { op: 'open', url: `${site.origin}/node` }));
  await browser.command('assistant', { op: 'open', url: `${site.origin}/cookie` });
  findings.ownCookie = text(await browser.command('assistant', { op: 'open', url: `${site.origin}/whoami` }));
  // Another bot's window does not see the first bot's cookie or storage either.
  findings.otherBot = text(await browser.command('second', { op: 'open', url: `${site.origin}/whoami` }));
  findings.appCookies = (await session.defaultSession.cookies.get({ url: site.origin })).map((cookie) => cookie.name);
  findings.botCookies = (await session.fromPartition(partitionFor('assistant', false)).cookies.get({ url: site.origin })).map((cookie) => cookie.name);

  // Navigation rules.
  findings.unlisted = await browser.command('assistant', { op: 'open', url: `${other.origin}/article` });
  findings.wrongToken = await browser.command('assistant', { op: 'open', url: `${other.origin}/article`, approval: token('a1', site.host, 'open') });
  findings.otherBotsToken = await browser.command('assistant', { op: 'open', url: `${other.origin}/article`, approval: token('a2', other.host, 'open', 'second') });
  const otherRequestsBefore = other.requests.length;
  findings.redirect = await browser.command('assistant', { op: 'open', url: `${site.origin}/redirect?to=${encodeURIComponent(`${other.origin}/article`)}` });
  findings.scriptLeave = await browser.command('assistant', { op: 'open', url: `${site.origin}/leave?to=${encodeURIComponent(`${other.origin}/article`)}` });
  // A real wait, because the thing checked is that the page did NOT get away: its script tries to leave 30 ms
  // after loading, and a real browser offers nothing later to wait for that would show the try was refused.
  await new Promise((resolve) => setTimeout(resolve, 600));
  findings.afterScriptLeave = browser.status().find((entry) => entry.botId === 'assistant')?.url;
  findings.otherReachedWhileUnapproved = other.requests.length - otherRequestsBefore;
  const good = token('a3', other.host, 'open');
  findings.approved = await browser.command('assistant', { op: 'open', url: `${other.origin}/article`, approval: good });
  findings.tokenReused = await make(true).command('assistant', { op: 'open', url: `${other.origin}/article`, approval: good });
  findings.approvedStays = await browser.command('assistant', { op: 'open', url: `${other.origin}/second` });

  findings.file = await browser.command('assistant', { op: 'open', url: `${site.origin}/file` });
  findings.popup = text(await browser.command('assistant', { op: 'open', url: `${site.origin}/popup` }));
  findings.windowsAfterPopup = browser.status().length;
  findings.geo = text(await browser.command('assistant', { op: 'open', url: `${site.origin}/geo` }));
  // The page is told "refused" a moment after it has loaded. The pause is for what must NOT turn up (a grant);
  // after it the page is read until it says which answer it got, however long a slow machine takes over that.
  await new Promise((resolve) => setTimeout(resolve, 300));
  let geoLater = text(await browser.command('assistant', { op: 'read' }));
  for (const deadline = Date.now() + 10_000; !/location (refused|given)/.test(geoLater) && Date.now() < deadline; ) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    geoLater = text(await browser.command('assistant', { op: 'read' }));
  }
  findings.geoLater = geoLater;
  findings.alert = text(await browser.command('assistant', { op: 'open', url: `${site.origin}/alert` }));
  findings.fileScheme = await browser.command('assistant', { op: 'open', url: 'file:///etc/passwd' });
  findings.slow = await browser.command('assistant', { op: 'open', url: `${site.origin}/slow` });
  findings.offline = await browser.command('offline', { op: 'open', url: `${site.origin}/article` });

  // Typing: needs its own approval, every time.
  const form = await browser.command('assistant', { op: 'open', url: `${site.origin}/form` });
  findings.form = form;
  findings.typeNoApproval = await browser.command('assistant', { op: 'type', field: 1, text: 'hello there', submit: false });
  findings.typeOpenToken = await browser.command('assistant', { op: 'type', field: 1, text: 'hello there', submit: false, approval: token('t1', site.host, 'open') });
  findings.typeSelect = await browser.command('assistant', { op: 'type', field: 2, text: 'Opening hours', submit: false, approval: token('t2', site.host, 'type') });
  findings.typed = await browser.command('assistant', { op: 'type', field: 1, text: 'hello "there" </script>', submit: true, approval: token('t3', site.host, 'type') });
  findings.sentQuery = site.requests.filter((request) => request.path === '/sent').map((request) => request.query);

  // Watching.
  findings.show = browser.show('assistant');
  findings.visible = browser.status().find((entry) => entry.botId === 'assistant')?.visible;
  browser.hide('assistant');
  findings.hidden = browser.status().find((entry) => entry.botId === 'assistant')?.visible;
  findings.showNone = browser.show('offline');
  // A window that was on screen and is hidden again still works for the bot.
  findings.afterHide = await browser.command('assistant', { op: 'open', url: `${site.origin}/form` });
  findings.typeAfterHide = await browser.command('assistant', { op: 'type', field: 1, text: 'after hiding', submit: true, approval: token('t4', site.host, 'type') });
  findings.close = await browser.command('assistant', { op: 'close' });
  findings.afterClose = browser.status().map((entry) => entry.botId);
  findings.readAfterClose = await browser.command('assistant', { op: 'read' });

  // Without the test switch, this computer's own addresses are closed, whatever the list says.
  const strict = make(false);
  hosts = [site.host, `localhost:${site.port}`];
  const before = site.requests.length;
  findings.strictLoopback = await strict.command('assistant', { op: 'open', url: `${site.origin}/article` });
  findings.strictLocalhost = await strict.command('assistant', { op: 'open', url: `http://localhost:${site.port}/article` });
  findings.strictRequests = site.requests.length - before;
  strict.dispose();
  hosts = [site.host];

  // A page on an allowed site that asks this computer's own network for something: with the switch on only loopback is open.
  findings.fetchPrivate = text(await browser.command('assistant', { op: 'open', url: `${site.origin}/fetch-local?to=${encodeURIComponent('http://10.255.255.1:9/')}` }));

  // Kept sign-ins: a partition on disk only when the owner asked for it.
  keep = true;
  await browser.command('assistant', { op: 'open', url: `${site.origin}/cookie` });
  findings.keptCookies = (await session.fromPartition(partitionFor('assistant', true)).cookies.get({ url: site.origin })).map((cookie) => cookie.name);

  findings.audits = audits;
  findings.siteCookieHeaders = site.requests.filter((request) => request.path === '/whoami').map((request) => String(request.headers.cookie ?? ''));
  browser.dispose();
  await site.close();
  await other.close();
}

main()
  .catch((err: unknown) => {
    findings.crash = err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ''}` : String(err);
  })
  .finally(() => {
    process.stdout.write(`\nFINDINGS ${JSON.stringify(findings)}\n`);
    app.exit(0);
  });
