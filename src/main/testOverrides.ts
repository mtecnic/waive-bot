import { z } from 'zod';
import { HostTestOverrides } from '../shared/ipc';
import { RELAY_BUILD_FLAGS } from '../shared/relay';
import { isLoopbackUrl } from '../shared/url';

const LoopbackHttpUrl = z
  .string()
  .url()
  .max(2048)
  .refine((url) => isLoopbackUrl(url) && /^http:\/\//.test(url), 'Only an http loopback address is accepted.');

/**
 * Stand-ins for the sign-in servers. Every address must be http on loopback:
 * the authorization code, the client secret and the refresh token are all
 * sent to them.
 */
export const TestOAuthOverrides = z
  .object({
    endpoints: z
      .object({
        google: z.object({ authUrl: LoopbackHttpUrl, tokenUrl: LoopbackHttpUrl, revokeUrl: LoopbackHttpUrl, userinfoUrl: LoopbackHttpUrl }).strict().optional(),
        microsoft: z.object({ authUrl: LoopbackHttpUrl, tokenUrl: LoopbackHttpUrl, userinfoUrl: LoopbackHttpUrl }).strict().optional(),
        quickbooks: z.object({ authUrl: LoopbackHttpUrl, tokenUrl: LoopbackHttpUrl, revokeUrl: LoopbackHttpUrl }).strict().optional(),
      })
      .strict()
      .optional(),
    /** 'fetch': main requests the authorize address itself instead of opening the system browser, which a test cannot click through. */
    browser: z.literal('fetch').optional(),
    /** Stands in for the registrations a packaging step would have put into the build. Read through the same parser. */
    builtinClients: z.unknown().optional(),
  })
  .strict();
export type TestOAuthOverrides = z.infer<typeof TestOAuthOverrides>;

/** Shortens the parser's limits so a hang or a memory blow-up can be tested quickly. */
export const TestParserOverrides = z
  .object({ wallMs: z.number().int().min(50).max(120_000).optional(), heapMb: z.number().int().min(16).max(4096).optional() })
  .strict();
export type TestParserOverrides = z.infer<typeof TestParserOverrides>;

/**
 * WAIVEBOT_TEST_BROWSER: `allowLoopback` lets the browser tool open pages on this computer, so a mock site can
 * stand in for the web. `failStartupCheck` makes the check of the bots' browser at start-up report a failure, so
 * the notice the owner would get can be tested (P-367); it changes nothing about the browser itself.
 */
export const TestBrowserOverrides = z
  .object({ allowLoopback: z.literal(true).optional(), failStartupCheck: z.literal(true).optional() })
  .strict()
  .refine((value) => value.allowLoopback === true || value.failStartupCheck === true);
export type TestBrowserOverrides = z.infer<typeof TestBrowserOverrides>;

/** WAIVEBOT_TEST_IMPORT_HOMES: folders that stand in for the other assistant apps' homes. */
export const TestImportHomes = z.object({ hermes: z.string().min(1).max(4096).optional(), openclaw: z.string().min(1).max(4096).optional() }).strict();
export type TestImportHomes = z.infer<typeof TestImportHomes>;

/** WAIVEBOT_TEST_DESKTOP: a scripted stand-in for the desktop driver. `fake` is the absolute path of a scenario file. */
export const TestDesktopOverrides = z
  .object({
    fake: z
      .string()
      .min(1)
      .max(4096)
      .refine((path) => /^(\/|[A-Za-z]:[\\/])/.test(path), 'Only an absolute path is accepted.'),
  })
  .strict();
export type TestDesktopOverrides = z.infer<typeof TestDesktopOverrides>;

const LoopbackWsUrl = z
  .string()
  .url()
  .max(2048)
  .refine((url) => /^ws:\/\//.test(url) && isLoopbackUrl(url.replace(/^ws:/, 'http:')), 'Only a ws loopback address is accepted.');

/**
 * WAIVEBOT_TEST_RELAY: a mock relay on this computer and the public keys a
 * test licence is checked against. Loopback only: a shipped build has no
 * relay address at all, and an environment variable must never give it one.
 */
export const TestRelayOverrides = z
  .object({
    url: LoopbackWsUrl,
    /** Ed25519 public keys, hex, that sign the licences a test hands in. */
    licenceKeys: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(8).default([]),
    /**
     * What the mock relay "can do": stands in for the build's own switches (all off in every shipped version) so the
     * paths behind them can be tested end to end. Answering an approval from another device is not on this list
     * and cannot be put on it: no such path exists in the app.
     */
    features: z.object({ push: z.boolean().optional(), mailPush: z.boolean().optional(), inboundWebhooks: z.boolean().optional() }).strict().optional(),
  })
  .strict();
export type TestRelayOverrides = z.infer<typeof TestRelayOverrides>;

/**
 * WAIVEBOT_TEST_BACKGROUND: how the app behaves without its window, for a test. `tray: 'none'` is a computer
 * with no notification area (the app quits when its window closes); `tray: 'fake'` keeps the icon, its menu and
 * every notification in memory, where the test can read and press them, and shows nothing on the real desktop;
 * `tray: 'real'` uses the computer's own notification area (for the one test that checks Windows really has
 * one) and still keeps the notifications in memory.
 * `packagedUi` gives the window the installed app's menu and locks its developer keys, so that can be checked
 * without building an installer. Either way the test also gets a way to quit the app for certain.
 */
export const TestBackgroundOverrides = z.object({ tray: z.enum(['none', 'fake', 'real']), packagedUi: z.literal(true).optional(), wake: z.literal('fake').optional() }).strict();
export type TestBackgroundOverrides = z.infer<typeof TestBackgroundOverrides>;

export interface TestOverrides {
  /** WAIVEBOT_USER_DATA: an isolated profile directory. */
  userDataDir?: string;
  /** Forwarded to the agent host in its init message. */
  host: HostTestOverrides;
  /** WAIVEBOT_TEST_APPROVAL_EXPIRY_MS: how long an approval request waits, instead of the setting. */
  approvalExpiryMs?: number;
  /**
   * WAIVEBOT_TEST_LEARN_GAP_MS: how far apart two of the owner's answers must be to count as two for learned
   * trust, instead of five seconds, so a test need not wait that long between its clicks. It changes nothing
   * else: how many answers it takes, who may give them and what a rule covers are as in every build.
   */
  learnGapMs?: number;
  /** WAIVEBOT_TEST_PICK_FOLDER: what the folder picker "returns", since a test cannot click a system dialog. */
  pickFolder?: string;
  /** WAIVEBOT_TEST_DOCUMENTS: the folder default workspaces are created under, instead of the user's Documents. */
  documentsDir?: string;
  /** WAIVEBOT_TEST_OAUTH: mock sign-in servers, and a browser the test can drive. */
  oauth?: TestOAuthOverrides;
  /** WAIVEBOT_TEST_PARSER: shorter limits for the parser child. */
  parser?: TestParserOverrides;
  /** WAIVEBOT_TEST_PICK_FILE: what the connector file picker "returns". Also answers the runner and model pickers. */
  pickFile?: string;
  /** WAIVEBOT_TEST_PICK_BACKUP: what the windows "Save the backup" and "Choose a backup" "return". */
  pickBackup?: string;
  /** WAIVEBOT_TEST_BROWSER: the browser tool may open pages on this computer. */
  browser?: TestBrowserOverrides;
  /** WAIVEBOT_TEST_IMPORT_HOMES: where the importer looks for another app's setup. */
  importHomes?: TestImportHomes;
  /**
   * WAIVEBOT_TEST_HOST_TAP=1: main keeps a copy of every message it sends the agent host and counts what the
   * credential broker released, so a test can prove that no secret crossed over (src/main/hostTap.ts).
   */
  hostTap?: true;
  /** WAIVEBOT_TEST_DESKTOP: main uses the scripted desktop driver and the scenario's own app list. */
  desktop?: TestDesktopOverrides;
  /** WAIVEBOT_TEST_RELAY: a mock relay on loopback, and the keys test licences are signed with. */
  relay?: TestRelayOverrides;
  /** WAIVEBOT_TEST_BACKGROUND: a stand-in for the notification area, or none at all. */
  background?: TestBackgroundOverrides;
  /** WAIVEBOT_TEST_RELEASES: a mock of the site this app's versions are published on. */
  releasesOrigin?: string;
}

/** The part of the host overrides that arrives as one JSON document in WAIVEBOT_TEST_HOST. */
const HostJson = HostTestOverrides.pick({
  streamTimeouts: true,
  retryDelaysMs: true,
  schedulerTickMs: true,
  carryOn: true,
  ssrfTestHosts: true,
  forceRunner: true,
  disableSqlite: true,
  healthColdLoadMs: true,
  healthLoadingHintMs: true,
  modelDownload: true,
  subagentTimeoutMs: true,
  mailApiBases: true,
  mailTestHosts: true,
  mailTestCaFile: true,
  mailPollMs: true,
  telegramApiBase: true,
  slackApiBase: true,
  googleSheetsApiBase: true,
  quickbooksApiBase: true,
  searchApiBases: true,
  managedRuntime: true,
  gatewayPollMs: true,
  folderPollMs: true,
  mcpConnectTimeoutMs: true,
  readinessDelayMs: true,
  memoryMeaning: true,
  programPaths: true,
  engineTimeoutMs: true,
  worktreeStaleMs: true,
  imapIdleRefreshMs: true,
  flowRetryDelayMs: true,
}).strict();

const isLoopbackHttp = (url: string): boolean => isLoopbackUrl(url) && /^http:\/\//.test(url);

/**
 * Every address in the WAIVEBOT_TEST_HOST document that a saved credential
 * would be sent to, or that code would be fetched from. All of them must be
 * http on loopback, or the whole document is dropped.
 */
function credentialAddresses(host: z.infer<typeof HostJson>): string[] {
  return [
    ...Object.values(host.mailApiBases ?? {}),
    host.telegramApiBase,
    host.slackApiBase,
    host.googleSheetsApiBase,
    host.quickbooksApiBase,
    ...Object.values(host.searchApiBases ?? {}),
    host.managedRuntime?.downloadBase,
  ].filter((value): value is string => value !== undefined);
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The one place test-only environment variables are read. A packaged build
 * ignores all of them: an environment variable must never be able to move a
 * shipped app's profile, widen what it scans, redirect a bot token, shorten
 * a safety timeout, answer a folder or file dialog, move a bot's workspace,
 * point a mailbox, a spreadsheet or bookkeeping connection, a sign-in, a messaging platform, a search provider or the
 * model runner's downloads at another server, trust another certificate
 * authority, loosen the parser's limits, let the browser tool open pages on
 * this computer, make the importer read another folder, make the app
 * keep a copy of what it tells its agent host, swap the programs the host
 * starts (git, docker) for others, put a scripted driver in the place of
 * the desktop, give the app a relay to talk to, or put a stand-in where its
 * icon in the notification area and its notifications would be.
 * (WAIVEBOT_TEST_INSECURE_VAULT is handled next to the cipher it selects,
 * under the same rule.)
 *
 * Takes `isPackaged` as an argument so it can be tested without Electron.
 */
export function readTestOverrides(env: NodeJS.ProcessEnv, isPackaged: boolean): TestOverrides {
  const out: TestOverrides = { host: {} };
  if (isPackaged) return out;

  const userData = env.WAIVEBOT_USER_DATA;
  if (userData !== undefined && userData !== '') out.userDataDir = userData;

  const scanRaw = env.WAIVEBOT_TEST_SCAN_TARGETS;
  if (scanRaw !== undefined && scanRaw !== '') {
    const parsed = HostTestOverrides.shape.scanTargets.safeParse(parseJson(scanRaw));
    if (parsed.success && parsed.data !== undefined) out.host.scanTargets = parsed.data;
    else console.warn('[test] ignored WAIVEBOT_TEST_SCAN_TARGETS: not the expected JSON shape');
  }

  const urlsRaw = env.WAIVEBOT_TEST_PROVIDER_URLS;
  if (urlsRaw !== undefined && urlsRaw !== '') {
    const parsed = HostTestOverrides.shape.providerBaseUrls.safeParse(parseJson(urlsRaw));
    // Loopback only: the provider's saved key is sent to the replacement address.
    const safe =
      parsed.success &&
      parsed.data !== undefined &&
      Object.values(parsed.data).every((to) => isLoopbackUrl(to) && /^http:\/\//.test(to));
    if (safe && parsed.data !== undefined) out.host.providerBaseUrls = parsed.data;
    else console.warn('[test] ignored WAIVEBOT_TEST_PROVIDER_URLS: only http loopback replacements are accepted');
  }

  const discordApi = env.WAIVEBOT_TEST_DISCORD_API;
  if (discordApi !== undefined && discordApi !== '') {
    // Loopback only, even in development: the saved bot token is sent to this address.
    if (isLoopbackUrl(discordApi) && /^http:\/\//.test(discordApi)) out.host.discordApiBase = discordApi.replace(/\/+$/, '');
    else console.warn('[test] ignored WAIVEBOT_TEST_DISCORD_API: only an http loopback address is accepted');
  }

  // Windows, end-to-end tests: one check of the command container, made by the test run's set-up, is shared by
  // every profile the tests start the app on (test/e2e/globalSetup.ts). A full path, or it is ignored.
  const containerCheck = env.WAIVEBOT_TEST_CONTAINER_CHECK;
  if (containerCheck !== undefined && containerCheck !== '') {
    if (/^(\/|[A-Za-z]:[\\/])/.test(containerCheck) && containerCheck.length <= 4096) out.host.containerCheck = { file: containerCheck, trust: true };
    else console.warn('[test] ignored WAIVEBOT_TEST_CONTAINER_CHECK: only a full path is accepted');
  }

  const hostRaw = env.WAIVEBOT_TEST_HOST;
  if (hostRaw !== undefined && hostRaw !== '') {
    // Strict and all-or-nothing: an unknown key means the test and the app disagree about what is being overridden.
    const parsed = HostJson.safeParse(parseJson(hostRaw));
    // Loopback only: a mailbox's saved token or password, a messaging platform's bot token and a search key are
    // sent to these addresses, and the model runner is fetched from one of them.
    // A program the host starts is named by its full path, never by something PATH would have to resolve.
    const absolute = parsed.success && Object.values(parsed.data.programPaths ?? {}).every((path) => /^(\/|[A-Za-z]:[\\/])/.test(path));
    const safe = parsed.success && absolute && credentialAddresses(parsed.data).every(isLoopbackHttp);
    if (parsed.success && safe) {
      const { telegramApiBase, slackApiBase, googleSheetsApiBase, quickbooksApiBase, ...rest } = parsed.data;
      Object.assign(out.host, rest);
      if (telegramApiBase !== undefined) out.host.telegramApiBase = telegramApiBase.replace(/\/+$/, '');
      if (slackApiBase !== undefined) out.host.slackApiBase = slackApiBase.replace(/\/+$/, '');
      if (googleSheetsApiBase !== undefined) out.host.googleSheetsApiBase = googleSheetsApiBase.replace(/\/+$/, '');
      if (quickbooksApiBase !== undefined) out.host.quickbooksApiBase = quickbooksApiBase.replace(/\/+$/, '');
    } else if (parsed.success) console.warn('[test] ignored WAIVEBOT_TEST_HOST: only http loopback addresses and full program paths are accepted');
    else console.warn('[test] ignored WAIVEBOT_TEST_HOST: not the expected JSON shape');
  }

  const oauthRaw = env.WAIVEBOT_TEST_OAUTH;
  if (oauthRaw !== undefined && oauthRaw !== '') {
    const parsed = TestOAuthOverrides.safeParse(parseJson(oauthRaw));
    if (parsed.success) out.oauth = parsed.data;
    else console.warn('[test] ignored WAIVEBOT_TEST_OAUTH: expected http loopback addresses in the documented shape');
  }

  const parserRaw = env.WAIVEBOT_TEST_PARSER;
  if (parserRaw !== undefined && parserRaw !== '') {
    const parsed = TestParserOverrides.safeParse(parseJson(parserRaw));
    if (parsed.success) out.parser = parsed.data;
    else console.warn('[test] ignored WAIVEBOT_TEST_PARSER: not the expected JSON shape');
  }

  const browserRaw = env.WAIVEBOT_TEST_BROWSER;
  if (browserRaw !== undefined && browserRaw !== '') {
    const parsed = TestBrowserOverrides.safeParse(parseJson(browserRaw));
    if (parsed.success) out.browser = parsed.data;
    else console.warn('[test] ignored WAIVEBOT_TEST_BROWSER: not the expected JSON shape');
  }

  const homesRaw = env.WAIVEBOT_TEST_IMPORT_HOMES;
  if (homesRaw !== undefined && homesRaw !== '') {
    const parsed = TestImportHomes.safeParse(parseJson(homesRaw));
    if (parsed.success) out.importHomes = parsed.data;
    else console.warn('[test] ignored WAIVEBOT_TEST_IMPORT_HOMES: not the expected JSON shape');
  }

  const pickFile = env.WAIVEBOT_TEST_PICK_FILE;
  if (pickFile !== undefined && pickFile !== '') out.pickFile = pickFile;

  const pickBackup = env.WAIVEBOT_TEST_PICK_BACKUP;
  if (pickBackup !== undefined && pickBackup !== '') out.pickBackup = pickBackup;

  const expiryRaw = env.WAIVEBOT_TEST_APPROVAL_EXPIRY_MS;
  if (expiryRaw !== undefined && expiryRaw !== '') {
    const expiry = Number(expiryRaw);
    if (Number.isInteger(expiry) && expiry > 0 && expiry <= 86_400_000) out.approvalExpiryMs = expiry;
    else console.warn('[test] ignored WAIVEBOT_TEST_APPROVAL_EXPIRY_MS: expected a whole number of milliseconds');
  }

  const gapRaw = env.WAIVEBOT_TEST_LEARN_GAP_MS;
  if (gapRaw !== undefined && gapRaw !== '') {
    const gap = Number(gapRaw);
    if (Number.isInteger(gap) && gap >= 0 && gap <= 60_000) out.learnGapMs = gap;
    else console.warn('[test] ignored WAIVEBOT_TEST_LEARN_GAP_MS: expected a whole number of milliseconds');
  }

  const pickFolder = env.WAIVEBOT_TEST_PICK_FOLDER;
  if (pickFolder !== undefined && pickFolder !== '') out.pickFolder = pickFolder;

  if (env.WAIVEBOT_TEST_HOST_TAP === '1') out.hostTap = true;

  const desktopRaw = env.WAIVEBOT_TEST_DESKTOP;
  if (desktopRaw !== undefined && desktopRaw !== '') {
    const parsed = TestDesktopOverrides.safeParse(parseJson(desktopRaw));
    if (parsed.success) out.desktop = parsed.data;
    else console.warn('[test] ignored WAIVEBOT_TEST_DESKTOP: not the expected JSON shape');
  }

  const relayRaw = env.WAIVEBOT_TEST_RELAY;
  if (relayRaw !== undefined && relayRaw !== '') {
    const parsed = TestRelayOverrides.safeParse(parseJson(relayRaw));
    if (parsed.success) out.relay = parsed.data;
    else console.warn('[test] ignored WAIVEBOT_TEST_RELAY: only a ws loopback address is accepted');
  }

  const backgroundRaw = env.WAIVEBOT_TEST_BACKGROUND;
  if (backgroundRaw !== undefined && backgroundRaw !== '') {
    const parsed = TestBackgroundOverrides.safeParse(parseJson(backgroundRaw));
    if (parsed.success) out.background = parsed.data;
    else console.warn('[test] ignored WAIVEBOT_TEST_BACKGROUND: not the expected JSON shape');
  }

  const releases = env.WAIVEBOT_TEST_RELEASES;
  if (releases !== undefined && releases !== '') {
    if (isLoopbackHttp(releases)) out.releasesOrigin = releases.replace(/\/+$/, '');
    else console.warn('[test] ignored WAIVEBOT_TEST_RELEASES: only an http loopback address is accepted');
  }

  const documents = env.WAIVEBOT_TEST_DOCUMENTS;
  if (documents !== undefined && documents !== '') out.documentsDir = documents;
  return out;
}

/**
 * The build switches of the relay client for a test run against a mock relay. Nothing (so: the shipped
 * switches, all off) unless the test override names some; remote answers stay off whatever it names.
 */
export function relayTestSwitches(relay: TestRelayOverrides | undefined): { buildFlags?: Record<keyof typeof RELAY_BUILD_FLAGS, boolean> } {
  if (relay?.features === undefined) return {};
  return { buildFlags: { ...RELAY_BUILD_FLAGS, push: relay.features.push === true, mailPush: relay.features.mailPush === true, inboundWebhooks: relay.features.inboundWebhooks === true, remoteApprovals: false } };
}
