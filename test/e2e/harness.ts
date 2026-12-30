import { _electron } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultBot } from '../../src/shared/bots';
import type { TestBackgroundOverrides, TestOAuthOverrides, TestParserOverrides } from '../../src/main/testOverrides';
import type { HostTestOverrides } from '../../src/shared/ipc';
import { startMockLlmServer } from '../fixtures/mockLlmServer';
import type { MockLlmServer, MockLlmServerOptions } from '../fixtures/mockLlmServer';
import { realTmpDir, removeTempDir, revokeContainerRights } from '../fixtures/platform';

// The electron package's main export is the path of the binary.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const electronPath = require('electron') as unknown as string;

export const TEST_KEY = 'sk-e2e-secret-0123456789';

export interface Harness {
  app: ElectronApplication;
  page: Page;
  server: MockLlmServer;
  dir: string;
  /** The default bot's workspace: a temporary folder outside the profile. */
  workspaceDir: string;
}

/** The part of the host overrides that travels in WAIVEBOT_TEST_HOST. */
export type HostOverrides = HostTestOverrides;

export interface LaunchOptions {
  keyed?: boolean;
  sendKey?: 'enter' | 'ctrl-enter';
  /**
   * True starts with no settings file at all, as a first-time user would.
   * The default seeds a provider and a main model, which is an existing
   * user: the app opens on the normal chat, not the first-run guide.
   */
  fresh?: boolean;
  /** Merged over the seeded settings (ignored with `fresh`). */
  settings?: Record<string, unknown>;
  /**
   * Extra environment, e.g. WAIVEBOT_TEST_SCAN_TARGETS or WAIVEBOT_TEST_DISCORD_API.
   * A function receives the mock model server, whose port is only known once it listens.
   */
  env?: Record<string, string> | ((server: MockLlmServer) => Record<string, string> | Promise<Record<string, string>>);
  /** How the mock model server behaves. */
  server?: MockLlmServerOptions;
  /** A profile and server kept by closeApp(), to start the app a second time on them. */
  reuse?: KeptProfile;
  /** Pages are opened by Electron's own call instead of being kept for the test. Linux only, with a stand-in for `xdg-open` on PATH: anywhere else it starts a real browser. */
  opensPages?: true;
  /** Extra command-line switches for Electron. */
  args?: string[];
  /** Shortened timeouts, a forced command runner and the like, handed to the agent host. */
  hostOverrides?: HostOverrides;
  /** Mock sign-in servers on loopback, and `browser: 'fetch'` so the sign-in runs without a browser. Travels in WAIVEBOT_TEST_OAUTH. */
  oauth?: TestOAuthOverrides;
  /** Shorter limits for the parser child. Travels in WAIVEBOT_TEST_PARSER. */
  parser?: TestParserOverrides;
  /**
   * What stands where the notification area would be. Travels in WAIVEBOT_TEST_BACKGROUND. The default is
   * `{ tray: 'none' }`: a computer without one, on which the app quits when its window closes, so every test
   * behaves the same on a build server with no desktop, on Windows and on a developer's own machine, and no test
   * puts an icon or a notification on a real desktop. `{ tray: 'fake' }` keeps the icon, its menu and the
   * notifications in memory for the test to read and press.
   */
  background?: TestBackgroundOverrides;
  /**
   * The folder the default bot works in. Defaults to a new temporary folder,
   * removed with the launch. It is seeded as `bots[0].workspaceRoot`.
   */
  workspaceDir?: string;
  /** Merged over the default bot (ignored with `fresh` or when `settings` carries its own `bots`). */
  bot?: Record<string, unknown>;
  /** More bots, after the default one. A bot without `workspaceRoot` gets a folder under the test's documents folder. */
  moreBots?: Record<string, unknown>[];
  /** Merged over the seeded mock provider, e.g. `{ compat: { supportsThinkingKwargs: true } }`. */
  provider?: Record<string, unknown>;
  /**
   * Linux only: run the app under `strace` and write every `connect` call and every send (`sendto`, `sendmsg`,
   * `sendmmsg`) of every one of its processes to this file, so a test can list the addresses the app really
   * tried to reach, by a connection or by a packet sent without one.
   */
  traceConnectsTo?: string;
}

export const STRACE = '/usr/bin/strace';


export interface KeptProfile {
  server: MockLlmServer;
  dir: string;
  workspaceDir: string;
}

let current: Harness | null = null;
const ownedWorkspaces = new Set<string>();
const cleanups: (() => Promise<void> | void)[] = [];

/** Registers something (another mock server, say) to be shut down with the current launch. */
export function onClose(cleanup: () => Promise<void> | void): void {
  cleanups.push(cleanup);
}

/** WAIVEBOT_TEST_SCAN_TARGETS for a run that looks only where the test says. */
export function scanTargets(targets: { localPorts?: number[]; scanPorts?: number[] }): Record<string, string> {
  return {
    WAIVEBOT_TEST_SCAN_TARGETS: JSON.stringify({
      subnets: [],
      extraHosts: (targets.scanPorts ?? []).length > 0 ? ['127.0.0.1'] : [],
      ports: targets.scanPorts ?? [],
      localPorts: targets.localPorts ?? [],
    }),
  };
}

export function mockProvider(id: string, server: MockLlmServer, auth: 'none' | 'bearer'): Record<string, unknown> {
  return {
    id,
    label: id === 'mock' ? 'Mock' : 'Keyed',
    adapter: 'openai-chat',
    baseUrl: `${server.url}/v1`,
    auth,
    local: true,
    compat: {},
    enabled: true,
  };
}

/**
 * A small script that starts Electron under strace. A script, because the test runner puts its own switches
 * first on the command line, where strace would take them for its own.
 */
function tracedElectron(traceFile: string, dir: string): string {
  const wrapper = join(dir, 'traced-electron.sh');
  const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;
  writeFileSync(wrapper, `#!/bin/sh\nexec ${STRACE} -f -qq -e trace=connect,sendto,sendmsg,sendmmsg -o ${quote(traceFile)} ${quote(electronPath)} "$@"\n`, { mode: 0o755 });
  return wrapper;
}

export async function launch(opts: LaunchOptions = {}): Promise<Harness> {
  const server = opts.reuse?.server ?? (await startMockLlmServer(opts.server));
  const dir = opts.reuse?.dir ?? mkdtempSync(join(realTmpDir(), 'waivebot-e2e-'));
  const ownsWorkspace = opts.reuse === undefined && opts.workspaceDir === undefined;
  const workspaceDir = opts.reuse?.workspaceDir ?? opts.workspaceDir ?? mkdtempSync(join(realTmpDir(), 'waivebot-ws-'));
  if (ownsWorkspace) ownedWorkspaces.add(workspaceDir);
  // Where default workspaces of other bots would be created: never the real Documents folder.
  const documentsDir = join(workspaceDir, '.documents');
  if (opts.fresh !== true && opts.reuse === undefined) {
    const providers = [{ ...mockProvider('mock', server, 'none'), ...opts.provider }];
    if (opts.keyed === true) providers.push(mockProvider('keyed', server, 'bearer'));
    // No `onboarding` field on purpose: this is what a settings file from
    // before first-run setup looks like, and it must open on the normal chat.
    const settings = {
      version: 1,
      providers,
      roles: { main: opts.keyed === true ? 'keyed/mock-model' : 'mock/mock-model' },
      ui: { sendKey: opts.sendKey ?? 'enter', autoScroll: true, simpleMode: true },
      // Still a version 1 file otherwise, so every launch also exercises the upgrade.
      bots: [{ ...defaultBot(), workspaceRoot: workspaceDir, ...opts.bot }, ...(opts.moreBots ?? [])],
      ...opts.settings,
    };
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings, null, 2));
  }

  const extraEnv = typeof opts.env === 'function' ? await opts.env(server) : opts.env;
  const app = await _electron.launch({
    executablePath: opts.traceConnectsTo !== undefined ? tracedElectron(opts.traceConnectsTo, dir) : electronPath,
    // --no-sandbox always. Chromium's operating-system sandbox cannot start where these tests run: not as root (a
    // container), and not on a hosted Linux runner, where the setuid helper that `npm ci` unpacks is not owned by
    // root and Chromium aborts at start. On Windows the switch is accepted and changes nothing these tests look at.
    // What the tests check is the isolation the app asks for in code (sandbox: true, contextIsolation, no Node in
    // the page), which this switch does not turn off.
    args: ['out/main/index.js', '--no-sandbox', ...(opts.args ?? [])],
    env: {
      ...process.env,
      WAIVEBOT_USER_DATA: dir,
      WAIVEBOT_TEST_INSECURE_VAULT: '1',
      WAIVEBOT_TEST_DOCUMENTS: documentsDir,
      WAIVEBOT_TEST_BACKGROUND: JSON.stringify(opts.background ?? { tray: 'none' }),
      ...(opts.hostOverrides !== undefined ? { WAIVEBOT_TEST_HOST: JSON.stringify(opts.hostOverrides) } : {}),
      ...(opts.oauth !== undefined ? { WAIVEBOT_TEST_OAUTH: JSON.stringify(opts.oauth) } : {}),
      ...(opts.parser !== undefined ? { WAIVEBOT_TEST_PARSER: JSON.stringify(opts.parser) } : {}),
      ...extraEnv,
    } as Record<string, string>,
  });
  // No test opens the system's browser. A sign-in that "waits for the browser" would start a real one where one
  // is installed (a hosted runner has several): it loads a real page from the internet, and it outlives the app
  // holding the app's output pipes open, so closing the app then never finishes. The addresses are kept instead;
  // `recordExternalLinks` in helpers.ts reads them.
  if (opts.opensPages !== true) await app.evaluate(({ shell }) => {
    const opened: string[] = [];
    (globalThis as unknown as { __opened: string[] }).__opened = opened;
    shell.openExternal = (url: string) => {
      opened.push(url);
      return Promise.resolve();
    };
  });
  const page = await app.firstWindow();
  current = { app, page, server, dir, workspaceDir };
  return current;
}

const CLOSE_WAIT_MS = 30_000;

/**
 * Quits the app and waits for it, but not for ever: the app gives its host ten seconds to stop, so one that has
 * not gone after half a minute is not going to, and is ended. A test then fails on what it checked, not on a
 * two-minute wait in its clean-up that says nothing about why.
 */
async function quit(app: ElectronApplication): Promise<void> {
  // Quit, not "close the window": an app that is set to stay in the notification area only puts its window away
  // when that is closed, and would then never end. The app offers this to a test build for exactly this purpose
  // (src/main/background/service.ts); it goes through the app's ordinary shutdown. An app that has already gone,
  // or goes while it is being asked, has nothing to answer.
  const asked = app
    .evaluate(() => {
      (globalThis as unknown as { __waivebotBackground?: { quit(): void } }).__waivebotBackground?.quit();
    })
    .catch(() => undefined);
  await Promise.race([asked, new Promise((resolve) => setTimeout(resolve, 5000))]);
  const closed = app.close().then(
    () => true,
    () => true,
  );
  const waited = (ms: number): Promise<boolean> => Promise.race([closed, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);
  if (await waited(CLOSE_WAIT_MS)) return;
  console.error('[e2e] the app did not quit within 30 seconds of being asked to and was ended');
  try {
    app.process().kill('SIGKILL');
  } catch {
    // Already gone.
  }
  await waited(5000);
}

/** Register with `test.afterEach(closeCurrent)` in every spec file that calls launch(). */
export async function closeCurrent(): Promise<void> {
  const h = current;
  current = null;
  if (h === null) return;
  await quit(h.app);
  await h.server.close();
  for (const cleanup of cleanups.splice(0)) await cleanup();
  // Windows: what the command container was allowed to reach during the test is taken off the disk again
  // before the record of it goes with the profile.
  revokeContainerRights(h.dir);
  // Retried: on Windows a file the app has only just let go of (its database, its log) cannot be deleted for a moment.
  removeTempDir(h.dir);
  // Only folders this harness made: one handed in by a test is the test's to remove.
  for (const workspace of ownedWorkspaces) removeTempDir(workspace);
  ownedWorkspaces.clear();
}

/** Quits the app but keeps its profile and model server, for `launch({ reuse })`. */
export async function closeApp(): Promise<KeptProfile> {
  const h = current;
  if (h === null) throw new Error('no app is running');
  await quit(h.app);
  return { server: h.server, dir: h.dir, workspaceDir: h.workspaceDir };
}
