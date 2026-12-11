#!/usr/bin/env node
// Starts the app as electron-builder packaged it and checks that it really opens.
//
//   node scripts/smoke-packaged.mjs            looks under release/ for the unpacked app of this system
//   node scripts/smoke-packaged.mjs <program>  uses that program file
//
// What it checks, in order: the program starts, a window opens, the page drew something (#root has children), the
// bridge the page talks to the app through is there (window.waivebot), and one harmless call through it is
// answered (settings.get). It then asks the app what it offers for running without a window (an icon in the
// notification area, starting with Windows) and checks the answer against what an installed copy on this system
// must say. Then it closes the app. It exits 0 when all of that held and 1 with the reason when not. It changes
// nothing outside a temporary profile folder, which it removes; in particular it never switches "start with
// Windows" on.
//
// WHAT IT DOES NOT CHECK. That the installed app has no developer tools and no reload is not checked here. The
// only way this script reaches the app is Chromium's debugging port, and a key sent through it goes straight to
// the page: it never passes the window's menu, which is where Reload and the developer tools would be, so such
// a check would pass against a build that still had them. It is checked where it can be: test/e2e/background.spec.ts
// gives a test build the installed app's window and presses the keys as the window itself receives them.
//
// HOW IT ATTACHES. The packaged program is hardened (electron-builder.yml, electronFuses): with
// enableNodeCliInspectArguments off it ignores --inspect, so the usual way a test drives Electron (Playwright's
// _electron.launch, which waits for the Node inspector) cannot attach to it and only times out. That is as
// intended, and this script does not ask for the fuse to be changed. The page is reached instead through
// Chromium's own debugging port, which the program opens on loopback when started with
// --remote-debugging-port, and Playwright connects to that. If the build file ever stops switching that fuse
// off, Playwright's _electron is used, since it then works.
//
// THE PROFILE. The app's test-only environment variables (WAIVEBOT_USER_DATA and the rest) are ignored by a
// packaged build, by design, and this script does not use them. The temporary profile is given with Electron's
// standard --user-data-dir switch.
//
// WHERE IT HAS RUN. On Windows in every CI run, on the hosted Windows runner (the `windows-installer` job of
// .github/workflows/ci.yml), against the unpacked app under release/. On Linux by hand, against
// release/linux-unpacked. Not on a Windows desktop PC, and not against an installed copy.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const START_MS = 90_000;
const STEP_MS = 30_000;
/** How long the command container's first check on this machine is waited for before its answer is printed as it is. */
const RUNNER_CHECK_MS = 120_000;

/** The product name electron-builder gives the program file (electron-builder.yml, productName). */
function productName() {
  try {
    const line = readFileSync(join(root, 'electron-builder.yml'), 'utf8')
      .split(/\r?\n/)
      .find((entry) => /^productName\s*:/.test(entry));
    const name = line?.split(':')[1]?.trim().replace(/^['"]|['"]$/g, '');
    if (name) return name;
  } catch {
    // Falls through to the package name.
  }
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name;
}

/** True when the build file switches off the fuse that lets --inspect through, as it does today. */
function inspectFuseOff() {
  try {
    return /^\s*enableNodeCliInspectArguments\s*:\s*false\s*$/m.test(readFileSync(join(root, 'electron-builder.yml'), 'utf8'));
  } catch {
    return true;
  }
}

/**
 * The unpacked app for this system. electron-builder names the folder after the system and, for anything but
 * x64, the processor: win-unpacked, win-arm64-unpacked, linux-unpacked, linux-arm64-unpacked, and on macOS
 * mac/<name>.app or mac-arm64/<name>.app. The folder for this machine's processor is preferred; a build made
 * for one processor only is still found.
 */
function findPackaged() {
  const release = join(root, 'release');
  const name = productName();
  const arch = process.arch;
  const candidates = [];
  if (process.platform === 'win32') {
    for (const folder of [arch === 'x64' ? 'win-unpacked' : `win-${arch}-unpacked`, 'win-unpacked', 'win-arm64-unpacked', 'win-ia32-unpacked']) candidates.push(join(release, folder, `${name}.exe`));
  } else if (process.platform === 'darwin') {
    for (const folder of [arch === 'x64' ? 'mac' : `mac-${arch}`, 'mac', 'mac-arm64', 'mac-universal']) candidates.push(join(release, folder, `${name}.app`, 'Contents', 'MacOS', name));
  } else {
    for (const folder of [arch === 'x64' ? 'linux-unpacked' : `linux-${arch}-unpacked`, 'linux-unpacked', 'linux-arm64-unpacked']) candidates.push(join(release, folder, name));
  }
  const found = candidates.find((file) => existsSync(file));
  if (found !== undefined) return found;
  const have = existsSync(release) ? readdirSync(release).join(', ') : 'no release folder';
  throw new Error(`no packaged app was found. Looked for:\n  ${[...new Set(candidates)].join('\n  ')}\nrelease/ holds: ${have}\nBuild one first: npm run dist:dir (or npm run dist:win on Windows).`);
}

function withTimeout(promise, ms, what) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${Math.round(ms / 1000)} s waiting for ${what}`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** The checks themselves, against a page however it was reached. */
async function checkPage(page) {
  await page.waitForSelector('#root > *', { state: 'attached', timeout: STEP_MS });
  // Given as text: these lines run in the page, not here.
  const drawn = await page.evaluate("document.querySelector('#root')?.childElementCount ?? 0");
  if (!(drawn > 0)) throw new Error('the page drew nothing: #root has no children');
  const bridge = await page.evaluate('typeof window.waivebot');
  if (bridge !== 'object') throw new Error(`the page has no bridge to the app: typeof window.waivebot is ${bridge}`);
  // Only the shape is looked at and only its field names are returned: nothing a settings file holds is printed.
  const keys = await withTimeout(
    page.evaluate("window.waivebot.settings.get().then((settings) => (settings !== null && typeof settings === 'object' ? Object.keys(settings) : null))"),
    STEP_MS,
    'settings.get() to answer',
  );
  if (!Array.isArray(keys) || !keys.includes('version')) throw new Error(`settings.get() did not answer with settings: ${JSON.stringify(keys)}`);
  // How commands are contained in this packaged copy, as the app itself reports it once its self-test has run.
  // Printed, never judged here: on Windows it says whether the shipped helper was found and its container is in
  // force on this machine, which is exactly what a failed run needs to show. A slow or missing answer is noted.
  //
  // This is a first start on a new profile, so on Windows the container is still being checked: the app answers
  // at once with `checking: true` and no claim, and is asked again until the check has ended. How long that
  // took is printed with the answer.
  const ask = "window.waivebot.exec.status().then((c) => ({ kind: c.kind, available: c.available, fsWriteConfined: c.fsWriteConfined, fsReadDenied: c.fsReadDenied, networkOff: c.networkOff, processTreeKill: c.processTreeKill, verifiedHere: c.verifiedHere, checking: c.checking === true, fallbackReason: c.fallbackReason, note: c.note }))";
  const asked = Date.now();
  let runner;
  let questions = 0;
  let firstAnswerMs;
  try {
    for (;;) {
      questions += 1;
      runner = await withTimeout(page.evaluate(ask), STEP_MS, 'exec.status() to answer');
      firstAnswerMs ??= Date.now() - asked;
      if (runner.checking !== true || Date.now() - asked > RUNNER_CHECK_MS) break;
      await new Promise((again) => setTimeout(again, 1000));
    }
    runner = { ...runner, firstAnswerMs, settledAfterMs: Date.now() - asked, questions };
  } catch (err) {
    runner = { error: err instanceof Error ? err.message : String(err), lastAnswer: runner, questions };
  }
  // Running without a window, as this packaged copy reports it. An installed copy on Windows must offer both the
  // notification area and starting with Windows; a packaged copy anywhere else must not offer the second.
  const background = await withTimeout(page.evaluate('window.waivebot.background.status()'), STEP_MS, 'background.status() to answer');
  if (background === null || typeof background !== 'object' || typeof background.trayAvailable !== 'boolean' || typeof background.startWithSystem?.available !== 'boolean') {
    throw new Error(`background.status() did not answer with a status: ${JSON.stringify(background)}`);
  }
  if (process.platform === 'win32' && !background.trayAvailable) throw new Error(`the packaged app says Windows has no notification area for it: ${JSON.stringify(background)}`);
  if (background.startWithSystem.available !== (process.platform === 'win32')) {
    throw new Error(`"start with Windows" is ${background.startWithSystem.available ? 'offered' : 'not offered'} by this packaged copy on ${process.platform}: ${JSON.stringify(background)}`);
  }
  // On Windows the app stays in the notification area when its window is closed. This run must end, so in its
  // temporary profile that is switched off before the app is asked to close.
  await withTimeout(
    page.evaluate('window.waivebot.settings.get().then((settings) => window.waivebot.settings.set({ ...settings, background: { ...settings.background, keepRunning: false } })).then(() => true)'),
    STEP_MS,
    'the setting to be saved',
  );
  return { drawn, keys: keys.length, title: await page.title(), runner, background };
}

/** The ordinary way: works only on a build that accepts --inspect. */
async function viaPlaywrightElectron(playwright, program, args) {
  const app = await playwright._electron.launch({ executablePath: program, args, timeout: 15_000 });
  try {
    const page = await app.firstWindow({ timeout: START_MS });
    return await checkPage(page);
  } finally {
    await app.close().catch(() => undefined);
  }
}

/** Through Chromium's debugging port, which the hardened build still opens when asked on its command line. */
async function viaDebuggingPort(playwright, program, args, profile) {
  let output = '';
  let ended = null;
  const child = spawn(program, [...args, '--remote-debugging-port=0'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const gone = new Promise((done) => child.once('exit', (code, signal) => done((ended = { code, signal }))));
  child.once('error', (err) => {
    output += `\n${String(err)}`;
    ended ??= { code: null, signal: null };
  });
  const address = new Promise((found) => {
    const read = (chunk) => {
      output += chunk.toString('utf8');
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(output);
      if (match) found(match[1]);
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    // The same address, from the file Chromium writes into the profile (port on the first line, path on the
    // second), for a system where a windowed program's output does not reach a pipe.
    const portFile = join(profile, 'DevToolsActivePort');
    const look = setInterval(() => {
      if (ended !== null) return clearInterval(look);
      try {
        const [port, path] = readFileSync(portFile, 'utf8').split(/\r?\n/);
        if (/^\d+$/.test(port ?? '') && (path ?? '').startsWith('/')) {
          clearInterval(look);
          found(`ws://127.0.0.1:${port}${path}`);
        }
      } catch {
        // Not written yet.
      }
    }, 250);
    child.once('exit', () => clearInterval(look));
  });
  let browser;
  try {
    const endpoint = await withTimeout(
      Promise.race([address, gone.then(() => Promise.reject(new Error(`the program ended before it opened a window (${JSON.stringify(ended)})`)))]),
      START_MS,
      'the program to say where its debugging port is',
    );
    browser = await playwright.chromium.connectOverCDP(endpoint, { timeout: STEP_MS });
    const deadline = Date.now() + START_MS;
    let page;
    // The first window, not a helper page: the app's own page is the one with a #root to draw into.
    while (page === undefined) {
      for (const context of browser.contexts()) {
        for (const candidate of context.pages()) {
          if (await candidate.evaluate("document.querySelector('#root') !== null").catch(() => false)) page = candidate;
        }
      }
      if (page !== undefined) break;
      if (ended !== null) throw new Error(`the program ended before it opened a window (${JSON.stringify(ended)})`);
      if (Date.now() > deadline) throw new Error('timed out waiting for the first window');
      await new Promise((again) => setTimeout(again, 250));
    }
    const result = await checkPage(page);
    // Asked to close the way a person closes it; the kill below is only for a program that does not go. The
    // answer to the request is not waited for: the connection it would come back on closes with the program.
    const session = await withTimeout(browser.newBrowserCDPSession(), 5000, 'a session to close the program through').catch(() => null);
    session?.send('Browser.close').catch(() => undefined);
    await withTimeout(gone, 15_000, 'the program to quit').catch(() => undefined);
    return result;
  } catch (err) {
    const tail = output.trim().split('\n').slice(-15).join('\n');
    throw new Error(`${err instanceof Error ? err.message : String(err)}${tail === '' ? '' : `\n--- the program's last output ---\n${tail}`}`, { cause: err });
  } finally {
    if (browser !== undefined) await withTimeout(browser.close(), 5000, 'the connection to close').catch(() => undefined);
    if (ended === null) {
      child.kill();
      await withTimeout(gone, 10_000, 'the program to end').catch(() => child.kill('SIGKILL'));
    }
  }
}

async function main() {
  const program = process.argv[2] !== undefined ? resolve(process.argv[2]) : findPackaged();
  if (!existsSync(program)) throw new Error(`there is no program at ${program}`);
  const playwright = await import('@playwright/test');
  const profile = mkdtempSync(join(tmpdir(), 'waivebot-smoke-'));
  // --no-sandbox on Linux only: Chromium's sandbox cannot start as root or without its setuid helper set up, which
  // is how a CI runner and a container are. It is not needed, and not passed, on Windows or macOS.
  const args = [`--user-data-dir=${profile}`, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])];
  console.log(`smoke: starting ${program}`);
  try {
    const inspectable = !inspectFuseOff();
    const how = inspectable ? 'Playwright _electron' : 'Playwright over the Chromium debugging port';
    const result = inspectable ? await viaPlaywrightElectron(playwright, program, args) : await viaDebuggingPort(playwright, program, args, profile);
    // The profile given on the command line is the one the app used: its settings file is in it and nowhere else.
    if (!existsSync(profile) || readdirSync(profile).length === 0) throw new Error(`the app did not use the temporary profile at ${profile}`);
    console.log(`smoke: ok (${how}). Window "${result.title}", ${result.drawn} element(s) under #root, window.waivebot present, settings.get() answered with ${result.keys} fields.`);
    console.log(`smoke: command runner in this copy: ${JSON.stringify(result.runner)}`);
    console.log(`smoke: running without a window in this copy: ${JSON.stringify(result.background)}`);
    if (process.platform === 'win32') {
      // The helper is a separate program beside the archive; a build that forgot it would still start and would
      // silently run every command uncontained. That is a packaging fault, and it fails here.
      const helper = join(dirname(program), 'resources', 'win', 'waivebot-run.exe');
      if (!existsSync(helper)) throw new Error(`the command container's helper was not packaged: ${helper} is missing`);
      console.log(`smoke: the command container's helper is packaged at ${helper}`);
    }
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

// A promise left waiting on a connection that has gone would otherwise let Node end quietly with "success" and
// no verdict printed. While this timer runs, the only ways out are the two below.
setInterval(() => undefined, 60_000);
main().then(
  () => process.exit(0),
  (err) => {
    console.error(`smoke: FAILED\n${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
