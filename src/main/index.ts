import { app, dialog, powerMonitor, shell, utilityProcess } from 'electron';
import type { BrowserWindow, OpenDialogOptions, SaveDialogOptions } from 'electron';
import { readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApprovalAnsweredElsewhere, ApprovalItem } from '../shared/approvals';
import { againRequest, FleetTaskRequest } from '../shared/fleet';
import type { FleetBoard } from '../shared/fleet';
import type { DavCheckResult } from '../shared/dav';
import { isAllowedExternalUrl } from '../shared/externalLinks';
import { IPC } from '../shared/ipc';
import type { FireResult, Routine, SchedulerStatus } from '../shared/routines';
import { commandsAreContained, commandsFullyContained, holdsAnyProgram, programsHeldOffline, RunnerCapabilities } from '../shared/sandbox';
import type { TrifectaFacts } from '../shared/trifecta';
import { grantFor } from '../shared/mail';
import { BACKUP_EXTENSION, BACKUP_WINDOWS, RESTORE_ASK, RESTORE_STUCK } from '../shared/backup';
import { BotDefinition } from '../shared/bots';
import type { Settings } from '../shared/settings';
import type { PolicyEnv } from './policy/protectedPaths';
import { HIDDEN_ARG } from './background/closeBehaviour';
import { createBackupService } from './backup/service';
import type { BackupService } from './backup/service';
import { finishRestore } from './backup/swap';
import { defaultWorkspaceOf, openPlaceOf, resolveSandboxPolicy } from './policy/sandboxPolicy';
import { SignInRouteId } from '../shared/signin';
import { AgentHostSupervisor } from './agentHostSupervisor';
import { DiscordApprovalPosted } from '../shared/discordApprovals';
import { forgetWithCalendars, forgetWithConnections } from './approvals/connectionGrants';
import { DiscordResultPosted } from '../shared/discordResults';
import type { GatewayStatus } from '../shared/gateway';
import { TelegramApprovalPosted } from '../shared/telegramDm';
import type { SessionView } from '../shared/sessions';
import { DiscordApprovals } from './approvals/discordApprovals';
import { TelegramApprovals } from './approvals/telegramApprovals';
import { ApprovalInbox } from './approvals/inbox';
import { LearnedTrust } from './approvals/learned';
import { LearnedGate } from './approvals/learnedGate';
import { createSendRules } from './approvals/sendRules';
import { AuditLog } from './audit/auditLog';
import { BotSecrets } from './botSecrets';
import { createCredentialBroker } from './broker/credentialBroker';
import { createBackgroundService } from './background/service';
import type { BackgroundService } from './background/service';
import { createVersionNotice } from './updates/versionNotice';
import { version as OWN_VERSION } from '../../package.json';
import { createHostTap } from './hostTap';
import { createDavSetup } from './mail/davSetup';
import { BrowserService } from './browser/browserService';
import { createImporter } from './importer/importer';
import { createPluginStore } from './plugins/pluginStore';
import { createSkillStore } from './skills/skillStore';
import { readHardwareInfo } from './systemInfo';
import { createFolderTrust } from './trust/folderTrust';
import { createWebhookServer } from './webhooks/server';
import { DESKTOP_MANIFESTS } from '../shared/desktop';
import { RELAY_URL } from '../shared/relay';
import { unavailableDesktopDriver } from './desktop/driver';
import { createFakeDesktopDriver, readDesktopScenario } from './desktop/fakeDriver';
import { createDesktopService } from './desktop/service';
import { createGuardedFetch } from './oauth/guardedFetch';
import { createMcpAuth } from './oauth/mcpAuth';
import { createSignInRoutes } from './oauth/signInRoutes';
import { mailAccessChanges } from './audit/mailAccessChanges';
import { trustChanges } from './audit/trustChanges';
import { createQuickEntry, electronQuickEntrySeam } from './quickEntry';
import { createRelayClient } from './relay/client';
import { botsUseBrowser, startupBrowserCheck } from './startupChecks';
import { ConnectorSecrets } from './connectorSecrets';
import { createGoogleSheetsService } from './googleSheetsService';
import { quickbooksEndpoints } from './oauth/providers';
import { createQuickbooksService, quickbooksSignInConfig } from './quickbooksService';
import { ImageService } from './images/imageService';
import { MailboxSecrets } from './mailboxSecrets';
import { createOAuthService } from './oauth/oauthService';
import { ParserSupervisor } from './parser/parserSupervisor';
import { registerIpc } from './ipc';
import { configureUserDataDir, documentsDir, testOverrides, userDataDir } from './paths';
import { relayTestSwitches } from './testOverrides';
import { bindingForKey, INTEGRATION_ORIGINS, NO_DESTINATION, webhookBinding } from './secretBinding';
import { DueReminders } from './reminders/due';
import { OwnerResults } from './results/places';
import { selectCipher } from './safeStorageCipher';
import { SettingsStore } from './settingsStore';
import { sheetTickChanges } from './sheetTicks';
import { Vault } from './vault';
import { createMainWindow, setVoiceSwitch } from './window';
import { windowIsShown } from './windowShown';
import { applyQuietSwitches } from './quietChromium';

// Before the lock: Electron keys the single-instance lock on the userData path.
configureUserDataDir();

/** A little longer than the host itself waits for its runs (8 s), so it normally exits on its own. */
const HOST_SHUTDOWN_WAIT_MS = 10_000;

/** Credential kinds that leave this process only as broker handles. Kept in step with BROKERED in the agent host. */
const BROKER_ENFORCED = ['bot', 'provider', 'connector', 'search', 'mcp', 'gateway', 'voice'] as const;

let mainWindow: BrowserWindow | null = null;
let supervisor: AgentHostSupervisor | null = null;
/** Making and restoring backups. Null until the app has started. */
let backups: BackupService | null = null;
/** The parser children and the hidden picture window, ended with the app. */
let disposeHelpers: (() => void) | null = null;
/** The icon in the notification area and what goes with it. Null until the app has started. */
let background: BackgroundService | null = null;
/** Set by the first sign that the app is to end (Quit in a menu or the tray, the system closing it). From then on closing a window closes it. */
let quitRequested = false;
/** Test builds only: the window gets the installed app's menu and locked developer keys. */
let packagedUi = false;
/** Only the first window of a `--hidden` start is made without being shown; one made later was asked for. */
let mainWindowsMade = 0;

function openMainWindow(host: AgentHostSupervisor): BrowserWindow {
  const win = createMainWindow({ show: background?.startsHidden() !== true || mainWindowsMade > 0, ...(packagedUi ? { locked: true } : {}) });
  mainWindowsMade += 1;
  mainWindow = win;
  // Closing the window puts it away instead when the app is set to stay in the notification area.
  background?.watchWindow(win);
  // did-finish-load rather than once at creation: a reload destroys the
  // page's MessagePort, so every load needs a fresh one.
  win.webContents.on('did-finish-load', () => {
    host.attachWindow(win.webContents);
  });
  // Windows is shutting down or the owner is signing out: the window must really close, not be put away.
  win.on('session-end', () => {
    quitRequested = true;
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
    // The hidden picture worker is a window too: left open it would keep the app alive after its only visible window closed.
    // Not while the app is staying in the notification area: its helpers are still needed there.
    if (process.platform !== 'darwin' && (quitRequested || background?.staysWithoutWindow() !== true)) disposeHelpers?.();
  });
  return win;
}

async function main(): Promise<void> {
  await app.whenReady();

  const dir = userDataDir();
  const cipher = selectCipher();
  // Before anything opens a file in there: a restore the owner started in the window is put in place now.
  const swapped = await finishRestore({
    dir,
    cipher,
    now: () => new Date(),
    ask: async (what) => (await dialog.showMessageBox({ type: 'warning', title: 'waivebot', message: RESTORE_ASK[what].message, detail: RESTORE_ASK.detail, buttons: [RESTORE_ASK[what].yes, RESTORE_ASK.no], defaultId: 1, cancelId: 1, noLink: true })).response === 0,
    log: (message, err) => console.error(`[main] ${message}`, err instanceof Error ? err.message : (err ?? '')),
    // The two places policy/defaultFolder.ts gives bots a folder in.
    botsFolders: [join(documentsDir(), 'waivebot'), join(homedir(), 'waivebot')],
  });
  if (swapped === 'stuck') {
    // Half of one state and half of another: starting with that could damage both. Every start tries again.
    dialog.showErrorBox(RESTORE_STUCK.title, RESTORE_STUCK.text);
    app.exit(1);
    return;
  }
  const store = new SettingsStore(dir);
  await store.load();
  const vault = new Vault(dir, cipher);
  // Before any window exists: keys saved by a build without endpoint bindings
  // are tied to where their provider points now.
  const startupSettings = store.get();
  await vault
    .bindUnbound((key) => bindingForKey(startupSettings, key))
    .catch((err: unknown) => {
      console.error('[vault] could not bind stored keys', err instanceof Error ? err.name : typeof err);
    });

  // Policy lives here, in the main process: the audit log, the approvals
  // inbox and per-bot secrets. The agent host can only ask them.
  const overrides = testOverrides();
  // Every value the vault has handed out this run is replaced, by exact match, before an audit line is written.
  const audit = new AuditLog(join(dir, 'audit'), {
    now: () => new Date(),
    // Those of a backup that is open come on top, and go with it. They are never put in the vault's own list.
    secrets: () => [...vault.releasedValues(), ...(backups?.openedSecrets() ?? [])],
    // A notification may follow from an entry's kind and status (a bot stopped by a limit, a background task that ended).
    onAppended: (entry) => background?.onAudit(entry),
  });
  /**
   * Whether the command runner in the agent host confines what a command can
   * write, as that runner reported after really running a probe. False until
   * it says so and again whenever the host is gone, so the rule that every
   * command asks first is the default, not the exception.
   */
  let commandsContained = false;
  /** The same, and the container also keeps a command from reading protected places: what a level relies on. */
  let commandsHeld = false;
  /** And it keeps in whatever a script tries: what "Full auto" relies on when it runs one without asking. */
  let anyProgramHeld = false;
  /**
   * What the runner reported, for SEC5: whether a program started here with its network off is really kept
   * offline (the Linux namespace container or the Windows AppContainer, tried on this computer). Unknown, and
   * so "no", until the host has said so and again whenever it is gone.
   */
  let heldOffline = false;
  const trifectaFacts = (): TrifectaFacts => ({ programsHeldOffline: heldOffline && store.get().agent.executionBackend === 'local' });
  /** What a bot's folders are resolved from. The same values the agent host's policies are made of. */
  const policyEnv: PolicyEnv = {
    platform: process.platform,
    homeDir: homedir(),
    documentsDir: documentsDir(),
    userDataDir: dir,
    tempDir: tmpdir(),
    env: process.env,
    trifectaFacts,
  };
  const sendRules = createSendRules({ settings: () => store.get(), dir: join(dir, 'approvals'), now: () => new Date(), trifectaFacts });
  // Learned trust: counts of the owner's own answers and the rules made of them, kept beside the standing
  // permissions. Only the approvals inbox adds to it, and only from an answer given in the app's window.
  const learnedRules = new LearnedTrust({
    dir: join(dir, 'approvals'),
    now: () => new Date(),
    audit,
    onChange: () => {
      if (mainWindow !== null && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.approvalsLearnedChanged, null);
    },
    ...(overrides.learnGapMs !== undefined ? { minGapMsOverride: overrides.learnGapMs } : {}),
  });
  await learnedRules.load().catch((err: unknown) => {
    console.error('[approvals] could not read the learned rules', err instanceof Error ? err.name : typeof err);
  });
  /** What the learned rules stand on, read from settings: a removed bot, another folder or another mailbox ends them. */
  const reconcileLearned = (settings: Settings): void => {
    const workspaces = new Map<string, string>();
    for (const bot of settings.bots) {
      let root: string | undefined;
      try {
        root = resolveSandboxPolicy(settings, bot.id, policyEnv)?.workspaceRoot;
      } catch {
        root = undefined;
      }
      if (root !== undefined) workspaces.set(bot.id, root);
    }
    void learnedRules
      .reconcile({
        botIds: new Set(settings.bots.map((bot) => bot.id)),
        workspaces,
        mailboxes: new Map(settings.mail.mailboxes.map((mailbox) => [mailbox.id, mailbox.address.toLowerCase()])),
        gitPush: settings.approvals.learning.gitPush,
        maySend: new Set(settings.mail.mailboxes.flatMap((mailbox) => settings.bots.filter((bot) => grantFor(settings, bot.id, mailbox.id).send).map((bot) => `${bot.id}|${mailbox.id}`))),
      })
      .catch((err: unknown) => console.error('[approvals] could not tidy the learned rules', err instanceof Error ? err.name : typeof err));
  };
  reconcileLearned(store.get());
  store.onChange((settings) => reconcileLearned(settings));
  // The owner's own direct messages on Discord, and their private chat with the bot on Telegram, as two more places
  // to answer a waiting request. They only ever hear that a request started waiting or ended, and answer through
  // `approvals.decide` like the window does. The first answer wins, and the message on the other place says so.
  const answerable = {
    settings: () => store.get(),
    audit,
    inbox: () => approvals,
    // What the Approvals page does after a yes to a background task's request: the task ran once and ended when
    // it had to ask, so it is started again, exactly as it was given, once the last of its requests is answered.
    restartTask: async (item: ApprovalItem): Promise<'started' | 'more-waiting' | 'failed'> => {
      if (supervisor === null || item.sessionId === undefined) return 'failed';
      if (approvals.list().some((other) => other.sessionId === item.sessionId && other.state === 'queued')) return 'more-waiting';
      const board = (await supervisor.rpc({ method: 'fleet.board' })) as Partial<FleetBoard> | null;
      const task = (Array.isArray(board?.tasks) ? board.tasks : []).find((candidate) => candidate.sessionId === item.sessionId);
      if (task === undefined) return 'failed';
      const request = FleetTaskRequest.safeParse(againRequest(task));
      if (!request.success) return 'failed';
      const started = (await supervisor.rpc({ method: 'fleet.startTask', req: request.data })) as { ok?: unknown } | null;
      return started?.ok === true ? 'started' : 'failed';
    },
  };
  const hostRpc: AgentHostSupervisor['rpc'] = (call) => (supervisor === null ? Promise.reject(new Error('The app is still starting. Try again in a moment.')) : supervisor.rpc(call));
  /** Whether a bot is connected to its service right now. Rejects while the agent host is not there, and then neither is the connection. */
  const online = {
    discord: async (): Promise<boolean> => ((await hostRpc({ method: 'discord.status' })) as { state?: unknown } | null)?.state === 'online',
    telegram: async (): Promise<boolean> => ((await hostRpc({ method: 'gateway.status', platform: 'telegram' })) as Partial<GatewayStatus>[] | null)?.[0]?.state === 'online',
  };
  const wasDone = (done: unknown): boolean => typeof done === 'object' && done !== null && (done as { ok?: unknown }).ok === true;
  const discordApprovals: DiscordApprovals = new DiscordApprovals({
    ...answerable,
    // Asked first, so that an agent host that is not there means "later" and not "nobody knows what became of it".
    post: async (message) => {
      if (!(await online.discord().catch(() => false))) return { ok: false, why: 'later' };
      const posted = DiscordApprovalPosted.safeParse(await hostRpc({ method: 'discord.approvalPost', message }));
      return posted.success ? posted.data : { ok: false, why: 'unknown' };
    },
    edit: async (edit) => supervisor !== null && wasDone(await supervisor.rpc({ method: 'discord.approvalEdit', edit })),
    onNotTheOwners: (id) => telegramApprovals.withdraw(id),
  });
  const telegramApprovals: TelegramApprovals = new TelegramApprovals({
    ...answerable,
    post: async (message) => {
      if (!(await online.telegram().catch(() => false))) return { ok: false, why: 'later' };
      const posted = TelegramApprovalPosted.safeParse(await hostRpc({ method: 'telegram.approvalPost', message }));
      return posted.success ? posted.data : { ok: false, why: 'unknown' };
    },
    edit: async (edit) => supervisor !== null && wasDone(await supervisor.rpc({ method: 'telegram.approvalEdit', edit })),
    onNotTheOwners: (id) => discordApprovals.withdraw(id),
  });
  const answerPlaces = [discordApprovals, telegramApprovals];
  // A change of what a switch was given for withdraws what is open there at once.
  store.onChange(() => answerPlaces.forEach((place) => place.onSettingsChanged()));
  const approvals: ApprovalInbox = new ApprovalInbox({
    onWaiting: (item) => answerPlaces.forEach((place) => place.onWaiting(item)),
    onQueued: (item) => answerPlaces.forEach((place) => place.onQueued(item)),
    // A turn on a messaging platform is waited on only where answering from that platform is switched on for its bot.
    ownerAtMessaging: (request) => answerPlaces.some((place) => place.mayWait(request)),
    onSettled: (item, how) => {
      answerPlaces.forEach((place) => place.onSettled(item, how));
      // An answer given on Discord or Telegram: the page only saw the request leave its list, so it is told what the answer
      // was and can say so under the call, as it does for an answer given in the window. Only the request that
      // was answered itself, as in the window; one that another answer covered says nothing there either.
      const queued = item.state === 'queued';
      if (how.origin !== undefined && how.origin !== 'app' && (how.outcome === 'denied' || how.scope !== undefined || queued) && mainWindow !== null && !mainWindow.isDestroyed()) {
        const answer: ApprovalAnsweredElsewhere = { id: item.id, kind: item.kind, state: queued ? 'queued' : 'pending', choice: how.outcome === 'denied' ? { decision: 'deny' } : { decision: 'allow', ...(how.scope !== undefined ? { scope: how.scope } : {}) }, from: how.origin };
        mainWindow.webContents.send(IPC.approvalsAnsweredElsewhere, answer);
      }
    },
    dir: join(dir, 'approvals'),
    settings: () => store.get(),
    audit,
    // Commands sent to a container are never counted as contained by this build: its container backend was only
    // ever run against a stand-in for Docker, so each of them asks.
    commandsContained: () => commandsContained && store.get().agent.executionBackend === 'local',
    commandsFullyContained: () => commandsHeld && store.get().agent.executionBackend === 'local',
    programsHeld: () => anyProgramHeld && store.get().agent.executionBackend === 'local',
    trifectaFacts,
    now: () => new Date(),
    // The standing send rules are judged here, in the main process, on the exact message about to leave.
    sendRules,
    learned: new LearnedGate({
      store: learnedRules,
      settings: () => store.get(),
      sendRules,
      policy: (botId) => {
        try {
          return resolveSandboxPolicy(store.get(), botId, policyEnv);
        } catch {
          return null;
        }
      },
      // The same folder the agent host keeps everything binary from outside in, each file named by the hash of its content.
      quarantineDir: join(dir, 'attachments', 'quarantine'),
      // A learned Git rule answers only while the app's window is shown: this process's own look at its window.
      ownerAtWindow: () => windowIsShown(mainWindow),
    }),
    onLearned: (notice) => {
      if (mainWindow !== null && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.approvalsLearnedNotice, notice);
    },
    // A message or an event the owner allowed from the inbox is carried out by the host once it is told.
    onQueuedApproved: (item) => supervisor?.notifyApprovalResolved(item, 'approved'),
    onQueuedDenied: (item) => supervisor?.notifyApprovalResolved(item, 'denied'),
    ...(overrides.approvalExpiryMs !== undefined ? { expiryMsOverride: overrides.approvalExpiryMs } : {}),
    onChange: (items) => {
      // Only the app's own window: the hidden picture worker is told nothing.
      if (mainWindow !== null && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.approvalsChanged, items);
      // The count in the tray menu, and a notification when the owner is not looking at the window.
      background?.onApprovalsChanged(items);
    },
  });
  await approvals.load().catch((err: unknown) => {
    console.error('[approvals] could not read the inbox', err instanceof Error ? err.name : typeof err);
  });
  // A removed connection, or one that points somewhere else now, takes what was allowed for it with it.
  forgetWithConnections(store, approvals);
  forgetWithCalendars(store, approvals);
  const botSecrets = new BotSecrets(vault, { audit });
  // A deleted bot's saved logins go with it.
  botSecrets.attach(store);

  const log = (message: string, err?: unknown): void => {
    // Name only: an error from a parser or a sign-in could echo what it was handling.
    if (err === undefined) console.error(`[main] ${message}`);
    else console.error(`[main] ${message}:`, err instanceof Error ? err.name : typeof err);
  };
  // Sign-in for mailboxes and connectors. Token endpoints are called from here so a refresh token never leaves main.
  // For addresses a stranger's document named (an add-on server's sign-in service): resolved once, checked, and connected to as checked.
  const strangerFetch = createGuardedFetch({ allowLoopback: overrides.oauth !== undefined });
  const oauth = createOAuthService({
    settings: () => store.get(),
    vault,
    // The same list the page's links go through: a sign-in address that is not a known sign-in site is never opened.
    openExternal: (url) => (isAllowedExternalUrl(url) ? shell.openExternal(url) : Promise.reject(new Error('sign-in address not allowed'))),
    fetch: (input, init) => fetch(input, init),
    strangerFetch,
    now: () => new Date(),
    audit,
    ...(overrides.oauth !== undefined ? { overrides: overrides.oauth } : {}),
  });
  const mailboxSecrets = new MailboxSecrets(vault, oauth, { audit });
  const connectorSecrets = new ConnectorSecrets(vault, { settings: () => store.get(), audit, oauth, quickbooksConfig: (connector, clientSecret) => quickbooksSignInConfig(connector, clientSecret, overrides.oauth), quickbooksRevoke: (config, token) => oauth.revokeAt(quickbooksEndpoints(overrides.oauth).revokeUrl, config, token), tokens: { listedFetch: createGuardedFetch({ allowLoopback: false, ownNetwork: true }), guardedFetch: createGuardedFetch({ allowLoopback: false }) } });
  const googleSheets = createGoogleSheetsService({
    store,
    secrets: connectorSecrets,
    oauth,
    vaultAvailable: () => vault.available(),
    fetch: (input, init) => fetch(input, init),
    ...(overrides.host.googleSheetsApiBase !== undefined ? { apiBase: overrides.host.googleSheetsApiBase } : {}),
    audit,
  });
  const quickbooks = createQuickbooksService({
    store,
    secrets: connectorSecrets,
    oauth,
    vault,
    fetch: (input, init) => fetch(input, init),
    ...(overrides.oauth !== undefined ? { overrides: overrides.oauth } : {}),
    ...(overrides.host.quickbooksApiBase !== undefined ? { apiBase: overrides.host.quickbooksApiBase } : {}),
    audit,
  });
  // A removed mailbox, connector or bot takes its saved sign-ins with it.
  mailboxSecrets.attach(store);
  connectorSecrets.attach(store);
  // Everything binary from outside lives in one folder, outside every workspace, named by the hash of its content.
  const quarantineDir = join(dir, 'attachments', 'quarantine');
  const parser = new ParserSupervisor({
    quarantineDir,
    fork: (modulePath, args, options) => utilityProcess.fork(modulePath, args, options),
    ...(overrides.parser !== undefined ? { limits: overrides.parser } : {}),
    log,
  });
  const images = new ImageService({ quarantineDir, log });

  // ----- Phase 2. Each of these comes from its own factory; one that is still a placeholder refuses or is empty. -----
  const now = (): Date => new Date();
  /** Only the app's own window is told anything: the hidden picture worker and a bot's browser window are not. */
  const tellWindow = (channel: string, payload: unknown): void => {
    if (mainWindow !== null && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
  };
  /** Main is the only writer of settings. A change is made on what is stored at the moment it is applied, after every write asked for before it. */
  const updateSettings = (change: (current: Settings) => Settings): Promise<Settings> => store.update(change);
  // The broker sees the same replacement addresses as the host, so under test a handle's destination is the mock server.
  // `enforce` names the kinds the host asks for as handles (BROKERED in src/agent-host/index.ts plus bot logins):
  // for those a raw value is never released, whatever the host asks.
  // Under test only (the overrides are empty in a packaged build): the made-up authority behind the stand-in servers.
  const mailTestCa = overrides.host.mailTestCaFile !== undefined ? readFileSync(overrides.host.mailTestCaFile, 'utf8') : undefined;
  const broker = createCredentialBroker({ fetch: (input, init) => fetch(input, init), hostOverrides: overrides.host, settings: () => store.get(), sheetsTokenStands: (connectorId, token) => connectorSecrets.sheetsTokenStands(connectorId, token), quickbooksCompany: (connectorId, token) => connectorSecrets.quickbooksCompany(connectorId, token), enforce: BROKER_ENFORCED, audit, now, log, ...(mailTestCa !== undefined ? { testCa: mailTestCa } : {}) });
  // Test builds only: what main told the host and what the broker released, for a test that drives this process.
  const hostTap = overrides.hostTap === true ? createHostTap() : null;
  if (hostTap !== null) {
    (globalThis as { __waivebotHostTap?: unknown }).__waivebotHostTap = { found: (needles: readonly string[]) => hostTap.found(needles), count: () => hostTap.count(), broker: () => broker.stats() };
  }
  const browser = new BrowserService({
    settings: () => store.get(),
    // The inbox's own check: once per approval, and only for the payload it was given for.
    verifyApproval: (token, payload) => approvals.verify(token, payload),
    audit,
    userDataDir: dir,
    ...(overrides.browser?.allowLoopback === true ? { allowLoopback: true } : {}),
    log,
  });
  browser.onStatus((status) => tellWindow(IPC.browserStatusChanged, status));
  // What was reviewed and what was trusted is recorded here, where the agent host can ask and cannot write.
  const skills = createSkillStore({ dir: join(dir, 'skills'), settings: () => store.get(), audit, now, log });
  skills.onChanged(() => {
    tellWindow(IPC.skillsChanged, null);
    // The host drops what it had read; a host that is not there has nothing to drop.
    void supervisor?.rpc({ method: 'skills.changed' }).catch(() => undefined);
  });
  // A trusted folder's own skills go to quarantine like any other: trusting the folder is not reviewing them.
  const trust = createFolderTrust({ dir: join(dir, 'trust'), skills, audit, now, log });
  trust.onChanged(() => tellWindow(IPC.trustChanged, null));
  const plugins = createPluginStore({
    dir: join(dir, 'plugins'),
    settings: () => store.get(),
    updateSettings,
    skills,
    audit,
    now,
    log,
    // Before a package's files are deleted the host is asked to end its program and to say when it has gone.
    // No host means no program of its is running.
    stopServer: async (id) => {
      if (supervisor !== null) await supervisor.rpc({ method: 'mcp.release', id });
    },
  });
  plugins.onChanged(() => tellWindow(IPC.pluginsChanged, null));
  /** The check of installed packages made at every start; the startup notices wait for it. */
  let pluginsChecked: Promise<void> = Promise.resolve();
  // The results of scheduled tasks in the owner's own direct messages on Discord or Telegram, for the tasks the owner
  // chose. The choices, the decision and the text are this process's; the agent host is asked for the task and posts.
  const results = new OwnerResults({
    file: join(dir, 'results', 'state.json'),
    settings: () => store.get(),
    audit,
    routines: () => hostRpc({ method: 'routines.list' }),
    session: async (id) => (await hostRpc({ method: 'sessions.read', id })) as SessionView | null,
    discord: {
      online: online.discord,
      post: async (message) => {
        const posted = DiscordResultPosted.safeParse(await hostRpc({ method: 'discord.resultPost', message }));
        return posted.success ? posted.data : { ok: false, why: 'unknown' };
      },
      withdraw: () => void hostRpc({ method: 'discord.resultWithdraw' }).catch(() => undefined),
    },
    telegram: {
      online: online.telegram,
      post: async (message) => {
        const posted = DiscordResultPosted.safeParse(await hostRpc({ method: 'telegram.resultPost', message }));
        return posted.success ? posted.data : { ok: false, why: 'unknown' };
      },
      // Nothing to call off: the host has begun the one request it takes when the message reaches it.
      withdraw: () => undefined,
    },
    secrets: () => vault.releasedValues(),
    onChoicesChanged: () => tellWindow(IPC.routinesChanged, null),
  });
  await results.load().catch((err: unknown) => log('where results are sent could not be read', err));
  // The owner's mark on Discord or Telegram may have moved, and "Pause all bots" may have ended.
  store.onChange(() => results.onSettingsChanged());
  // Reminders that came due stay in a bar in the window until the owner has dealt with them.
  const reminders = new DueReminders({
    file: join(dir, 'reminders', 'due.json'),
    saveRoutine: (routine) => hostRpc({ method: 'routines.save', routine }),
    onChanged: (due) => tellWindow(IPC.remindersChanged, due),
    paused: () => store.get().background.paused,
  });
  await reminders.load();
  // Those that came with a restored backup wait for "Resume".
  store.onChange(() => reminders.onSettingsChanged());
  const importer = createImporter({
    homeDir: homedir(),
    ...(overrides.importHomes !== undefined ? { homes: overrides.importHomes } : {}),
    dir: join(dir, 'importer'),
    documentsDir: () => documentsDir(),
    settings: () => store.get(),
    updateSettings,
    secrets: {
      available: () => vault.available(),
      // Bound to where that provider points right now, exactly like a key the owner pastes.
      setProviderKey: (providerId, value) => vault.setSecret(providerId, value, bindingForKey(store.get(), providerId) ?? NO_DESTINATION),
      setTelegramToken: (value) => vault.setIntegrationSecret('telegram', value),
    },
    skills,
    memory: {
      write: async (scope, path, content) => {
        // A write the host refused must not read as imported.
        const result = (await hostRpc({ method: 'memory.write', scope, path, content })) as { ok?: boolean } | null;
        if (result !== null && typeof result === 'object' && result.ok === false) throw new Error('The memory file could not be written.');
      },
      exportTo: async (scope, folder) => {
        await hostRpc({ method: 'memory.exportTo', scope, folder });
      },
    },
    audit,
    now,
    log,
  });
  const webhooks = createWebhookServer({
    settings: () => store.get().webhooks,
    routines: async () => (await hostRpc({ method: 'routines.list' })) as Routine[],
    // Read for the one check and used nowhere else; it never leaves this process.
    secret: (routineId) => vault.getScopedSecret('webhook', routineId, webhookBinding(routineId)),
    fire: async (routineId, event) => (await hostRpc({ method: 'routines.fireEvent', routineId, event })) as FireResult,
    audit,
    onStatus: (status) => tellWindow(IPC.webhooksStatusChanged, status),
    now,
    log,
  });
  // ----- Phase 3. Each of these comes from its own factory; one that is still a placeholder refuses or is empty. -----
  // Signing in to a model provider and to add-on servers. Tokens stay in this process's vault.
  const signIn = createSignInRoutes({
    settings: () => store.get(),
    // The provider entry that goes with a sign-in is added and removed here, never by the page.
    updateSettings,
    vault,
    oauth,
    fetch: (input, init) => fetch(input, init),
    // Sign-in addresses on this computer are for a test build's mock only.
    allowLoopback: overrides.oauth !== undefined,
    revokedFile: join(dir, 'signin', 'revoked.json'),
    audit,
    now,
    log,
  });
  const mcpAuth = createMcpAuth({ settings: () => store.get(), updateSettings, vault, oauth, fetch: (input, init) => fetch(input, init), strangerFetch, allowLoopback: overrides.oauth !== undefined, audit, now, log });
  // Desktop control. A packaged app has no driver at all; a test build may put a scripted one in its place.
  const scenario = overrides.desktop === undefined ? null : readDesktopScenario(overrides.desktop.fake);
  const fakeDesktop = scenario === null ? null : createFakeDesktopDriver(scenario);
  // Tests read what the scripted desktop was told to do. There is no scripted desktop outside a test build.
  if (fakeDesktop !== null) (globalThis as { __waivebotFakeDesktop?: unknown }).__waivebotFakeDesktop = fakeDesktop;
  const desktop = createDesktopService({
    driver: fakeDesktop ?? unavailableDesktopDriver,
    manifests: scenario === null ? DESKTOP_MANIFESTS : scenario.manifests,
    settings: () => store.get(),
    verifyApproval: (token, payload) => approvals.verify(token, payload),
    quarantine: (bytes) => parser.putBytes(bytes),
    // A scripted desktop names which of its windows stand for this app's own.
    ownProcessIds: () => [process.pid, ...app.getAppMetrics().map((metric) => metric.pid), ...(fakeDesktop?.ownProcessIds() ?? [])],
    audit,
    now,
    log,
  });
  desktop.onStatus((status) => tellWindow(IPC.desktopStatusChanged, status));
  // The relay client. There is no relay: the address is null unless a test build names a mock on this computer.
  const relay = createRelayClient({
    url: overrides.relay?.url ?? RELAY_URL,
    licenceKeys: overrides.relay?.licenceKeys ?? [],
    ...relayTestSwitches(overrides.relay),
    settings: () => store.get(),
    dir: join(dir, 'relay'),
    vault,
    acceptWebhook: (input) => webhooks.acceptRelayed(input),
    mailHint: (mailboxId) => void hostRpc({ method: 'mail.syncNow', mailboxId }).catch(() => undefined),
    audit,
    onStatus: (status) => tellWindow(IPC.relayStatusChanged, status),
    now,
    log,
  });
  // Tests read what the client dropped and why (counts only). Only in a test build that named a mock relay.
  if (overrides.relay !== undefined) (globalThis as { __waivebotRelay?: unknown }).__waivebotRelay = { diagnostics: () => relay.diagnostics() };
  const quickEntry = createQuickEntry({
    settings: () => store.get(),
    seam: electronQuickEntrySeam(),
    deliver: (text) => {
      // Into the message box of the app's own window, for the owner to read and send. Never to a bot from here.
      tellWindow(IPC.voiceQuickEntry, text);
      if (mainWindow !== null && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        // It may have been put away in the notification area.
        if (!mainWindow.isVisible()) mainWindow.show();
        mainWindow.focus();
      }
    },
    log,
  });
  // Asks nobody until the owner switched it on.
  const versionNotice = createVersionNotice({
    settings: () => store.get(),
    // Not app.getVersion(): started from its built file, as from source, that names Electron's version.
    current: OWN_VERSION,
    fetch: (url, init) => fetch(url, init),
    openExternal: (url) => shell.openExternal(url),
    onChanged: (status) => tellWindow(IPC.updatesChanged, status),
    now: () => Date.now(),
    ...(overrides.releasesOrigin !== undefined ? { origin: overrides.releasesOrigin } : {}),
  });
  // Backups and restoring begin with the owner's click in the window and with nothing else: only ipc.ts is handed this.
  const botFolderOf = (settings: Settings, botId: string): string | null => resolveSandboxPolicy(settings, botId, policyEnv)?.workspaceRoot ?? null;
  const backupService = createBackupService({
    dir,
    settings: () => store.get(),
    vault,
    cipher,
    audit,
    appVersion: OWN_VERSION,
    here: { platform: process.platform, home: homedir(), documents: documentsDir() },
    botFolder: botFolderOf,
    defaultFolder: (botId) => defaultWorkspaceOf(botId, policyEnv),
    usableFolder: (path) => botFolderOf({ ...store.get(), bots: [BotDefinition.parse({ id: 'check', name: 'check', workspaceRoot: path })] }, 'check') !== null,
    leadsTo: (path) => openPlaceOf(path, policyEnv),
    pickTarget: async (name) => {
      if (overrides.pickBackup !== undefined) return overrides.pickBackup;
      const options: SaveDialogOptions = { title: BACKUP_WINDOWS.save, defaultPath: join(documentsDir(), name), filters: [{ name: BACKUP_WINDOWS.kind, extensions: [BACKUP_EXTENSION] }], properties: ['createDirectory', 'showOverwriteConfirmation'] };
      const picked = mainWindow === null ? await dialog.showSaveDialog(options) : await dialog.showSaveDialog(mainWindow, options);
      return picked.canceled || picked.filePath === '' ? null : picked.filePath;
    },
    pickSource: async () => {
      if (overrides.pickBackup !== undefined) return overrides.pickBackup;
      const options: OpenDialogOptions = { title: BACKUP_WINDOWS.open, filters: [{ name: BACKUP_WINDOWS.kind, extensions: [BACKUP_EXTENSION] }], properties: ['openFile'] };
      const picked = mainWindow === null ? await dialog.showOpenDialog(options) : await dialog.showOpenDialog(mainWindow, options);
      return picked.canceled ? null : (picked.filePaths[0] ?? null);
    },
    onChanged: (status) => tellWindow(IPC.backupChanged, status),
    restart: () => {
      // A moment for the page to say so. Without the switch of a quiet start: whoever restores wants to see a window.
      setTimeout(() => {
        app.relaunch({ args: process.argv.slice(1).filter((arg) => arg !== HIDDEN_ARG) });
        app.quit();
      }, 400);
    },
    now: () => new Date(),
    log,
  });
  backups = backupService;
  void backupService.started().catch((err: unknown) => log('the note about the last restore could not be read', err));
  // The microphone may be used by the app's own page only while the owner has voice switched on.
  setVoiceSwitch(() => store.get().voice.enabled);
  // Who may use which mailbox is part of the settings; every change of it is written to the activity log (E18).
  // So is how much each bot may do without asking, and the owner's "I accept this risk" for a bot at Full auto.
  let mailBefore = store.get().mail;
  let botsBefore = store.get().bots;
  let settingsBefore = store.get();
  store.onChange((settings) => {
    const changes = mailAccessChanges(mailBefore, settings.mail);
    mailBefore = settings.mail;
    for (const entry of changes) void audit.append(entry).catch((err: unknown) => log('a change of mailbox access could not be written to the activity log', err));
    const trust = trustChanges(botsBefore, settings.bots);
    botsBefore = settings.bots;
    for (const entry of trust) void audit.append(entry).catch((err: unknown) => log('a change of a bot\'s level could not be written to the activity log', err));
    // And which spreadsheets rows may be added to without asking, since when, and what ended it.
    const ticks = sheetTickChanges(settingsBefore, settings);
    settingsBefore = settings;
    for (const entry of ticks) void audit.append(entry).catch((err: unknown) => log('a change of what may be added to a spreadsheet unasked could not be written to the activity log', err));
    webhooks.onSettingsChanged(settings.webhooks);
    for (const tell of [() => desktop.onSettingsChanged(), () => relay.onSettingsChanged(), () => quickEntry.sync(), () => background?.onSettingsChanged(), () => versionNotice.onSettingsChanged()]) {
      try {
        tell();
      } catch (err) {
        log('a part of the app could not take the new settings', err);
      }
    }
    // A search provider or an add-on server that was removed takes its saved key with it.
    // So does a speech service whose address was taken out, an add-on server that no longer signs in, a connector
    // whose own sign-in registration is gone and a model sign-in that is no longer set up.
    const kept = {
      search: new Set(settings.search.providers.map((p) => p.id)),
      mcp: new Set(settings.mcp.servers.map((m) => m.id)),
      voice: new Set((['stt', 'tts'] as const).filter((id) => settings.voice[id].baseUrl !== undefined)),
      mcpoauth: new Set(settings.mcp.servers.filter((m) => m.transport.kind === 'http' && m.transport.auth === 'oauth').map((m) => m.id)),
      connectoroauth: new Set(settings.connectors.filter((c) => c.kind === 'quickbooks' || (c.kind === 'http-api' && c.auth.type === 'oauth2' && c.auth.clientAuth !== 'none')).map((c) => c.id)),
      signin: new Set(SignInRouteId.options.filter((route) => settings.integrations.signIn[route].clientId !== undefined)),
    };
    for (const ns of ['search', 'mcp', 'voice', 'mcpoauth', 'connectoroauth', 'signin'] as const) {
      void vault
        .scopedSecretKeys(ns)
        .then((keys) => Promise.all(keys.filter((key) => !(kept[ns] as ReadonlySet<string>).has(key)).map((key) => vault.deleteScopedSecret(ns, key))))
        // A vault that cannot be read right now has nothing that could be cleared; the next change tries again.
        .catch(() => undefined);
    }
  });
  disposeHelpers = () => {
    background?.dispose();
    versionNotice.dispose();
    parser.dispose();
    images.dispose();
    browser.dispose();
    desktop.dispose();
    quickEntry.dispose();
    void relay.stop().catch(() => undefined);
    void webhooks.stop().catch(() => undefined);
  };

  // The bots' browser is checked once at start-up, so a computer on which no browser window can be made says so
  // then instead of failing quietly at the first use (P-367). Only when some bot could use a browser at all: for
  // everyone else there is nothing to check and no reason to open a window. It runs once the app's own window
  // has loaded (see below), and whoever asks for the start-up notices waits for its answer, for a bounded time.
  const checkBrowserAtStart = botsUseBrowser(store.get());
  let browserChecked: (notice: string | null) => void = () => undefined;
  const browserNotice: Promise<string | null> = checkBrowserAtStart ? new Promise((resolve) => (browserChecked = resolve)) : Promise.resolve(null);
  let browserCheckStarted = false;
  const runBrowserCheck = (): void => {
    if (!checkBrowserAtStart || browserCheckStarted) return;
    browserCheckStarted = true;
    // A test build can ask for the failure the owner would be told about; the check itself is the real one otherwise.
    const check = overrides.browser?.failStartupCheck === true ? () => Promise.resolve({ ok: false, detail: 'forced by a test' }) : () => browser.selfCheck();
    void startupBrowserCheck(check, log).then(browserChecked);
  };

  /** Each question to the host about its runner; only the answer to the latest one counts. */
  let runnerAsked = 0;
  // The helper program on Windows: beside the archive in an installed copy; in a checkout, in the build folder two
  // levels above this bundle (out/main), wherever the app was started from. It holds the command container and the
  // timer that wakes the computer.
  const windowsHelper = process.platform !== 'win32' ? undefined : app.isPackaged ? join(process.resourcesPath, 'win', 'waivebot-run.exe') : join(__dirname, '..', '..', 'build', 'win', 'waivebot-run.exe');
  const host = new AgentHostSupervisor({
    store,
    vault,
    userDataDir: dir,
    testOverrides: overrides.host,
    approvals,
    discordApprovals,
    telegramApprovals,
    // What waits in the inbox without a message (left for later before a restart, or asked while the bot was offline) is sent now.
    // So are the results of scheduled tasks that ended meanwhile.
    onDiscordOnline: () => {
      discordApprovals.onOnline();
      results.onOnline('discord-dm');
    },
    onTelegramOnline: () => {
      telegramApprovals.onOnline();
      results.onOnline('telegram-dm');
    },
    // Whether a message that was allowed from Discord or Telegram really went out is read from the host's own record of it.
    onHostRecord: (entry) => answerPlaces.forEach((place) => place.onHostRecord(entry)),
    audit,
    botSecrets,
    mailboxSecrets,
    connectorSecrets,
    parser,
    images,
    broker,
    browser,
    skills,
    trust,
    hardware: () => readHardwareInfo(),
    ...(hostTap !== null ? { onPostToHost: (message) => hostTap.record(message) } : {}),
    // An installed package is checked again each time its program is about to be started.
    verifyService: (id) => plugins.verifyServer(id),
    desktop,
    signIn,
    mcpAuth,
    policyEnv,
    // The host uses it only if the file is there (and only after its self-test passed).
    ...(windowsHelper !== undefined ? { windowsHelperPath: windowsHelper } : {}),
    appVersion: app.getVersion(),
    // Ollama's own variable, not one of this app's: only for the look at the free space before a model is downloaded.
    ...(process.env.OLLAMA_MODELS !== undefined ? { ollamaModelsDir: process.env.OLLAMA_MODELS } : {}),
    // Keeping the computer awake follows what is really running; scheduled runs that end may be announced, and
    // their result sent to the owner where they chose that for the task.
    onRuns: (runs) => background?.onRuns(runs),
    onRoutineRunFinished: (run) => {
      background?.onRoutineRunFinished(run);
      reminders.onRunFinished(run);
      results.onRunFinished(run);
    },
    // A task whose result the owner is sent is compared with what they saved as soon as it changes.
    onRoutinesChanged: () => {
      results.onRoutinesChanged();
      background?.onRoutinesChanged();
    },
    onHostState: (state) => {
      commandsContained = false;
      commandsHeld = false;
      anyProgramHeld = false;
      heldOffline = false;
      runnerAsked += 1;
      if (state !== 'ready') return;
      // The page asks again for whatever it could not get while the host was away (its model lists).
      tellWindow(IPC.appHostReady, null);
      askRunner();
      background?.onRoutinesChanged();
    },
    // The host's runner has just become another one (its container's check ended, or disagrees with the result
    // remembered from an earlier start). What was believed is dropped BEFORE anything else the host sends is
    // looked at: until the new answer is in, every command asks. Then the host is asked afresh.
    onRunnerChanged: () => {
      commandsContained = false;
      commandsHeld = false;
      anyProgramHeld = false;
      heldOffline = false;
      askRunner();
    },
  });
  function askRunner(): void {
    const asked = (runnerAsked += 1);
    void host.rpc({ method: 'exec.status' }).then(
      (value) => {
        if (asked !== runnerAsked) return;
        const parsed = RunnerCapabilities.safeParse(value);
        // Keyed on what the runner measured, never on the kind of computer: the Linux namespace container and
        // the Windows AppContainer are treated alike, and so is their absence. While the container is still
        // being checked the answer claims nothing, and the host says so again when the check has ended.
        commandsContained = parsed.success && commandsAreContained(parsed.data);
        commandsHeld = parsed.success && commandsFullyContained(parsed.data);
        anyProgramHeld = parsed.success && holdsAnyProgram(parsed.data);
        heldOffline = parsed.success && programsHeldOffline(parsed.data);
      },
      () => {
        if (asked !== runnerAsked) return;
        commandsContained = false;
        commandsHeld = false;
        anyProgramHeld = false;
        heldOffline = false;
      },
    );
  }
  supervisor = host;
  // Running without a window: the icon in the notification area, notifications, starting with Windows.
  packagedUi = overrides.background?.packagedUi === true;
  const lookAtTimes = (): void => void host.rpc({ method: 'routines.wake' }).catch(() => undefined);
  const service = createBackgroundService({
    settings: () => store.get(),
    updateSettings,
    window: () => mainWindow,
    openWindow: () => openMainWindow(host),
    pendingApprovals: () => approvals.list().filter((item) => item.state === 'pending' || item.state === 'queued').length,
    quit: () => {
      quitRequested = true;
      app.quit();
    },
    quitting: () => quitRequested,
    argv: process.argv,
    ...(windowsHelper !== undefined ? { wakeHelper: windowsHelper } : {}),
    nextWake: async () => ((await host.rpc({ method: 'routines.status' })) as SchedulerStatus).nextWakeAt,
    woken: lookAtTimes,
    ...(overrides.background !== undefined ? { test: overrides.background } : {}),
    log,
  });
  background = service;
  // The computer woke up: scheduled times that passed while it slept are looked at now, not at the next tick.
  powerMonitor.on('resume', lookAtTimes);
  registerIpc({
    store,
    vault,
    supervisor: host,
    approvals,
    learned: learnedRules,
    results,
    reminders,
    audit,
    botSecrets,
    oauth,
    mailboxSecrets,
    davSetup: createDavSetup({
      settings: () => store.get(),
      updateSettings,
      vaultAvailable: () => vault.available(),
      secrets: mailboxSecrets,
      mint: (secret, destination) => broker.mint(secret, destination),
      revoke: (handle) => broker.revoke(handle),
      check: (request) => host.rpc({ method: 'mail.checkDav', ...request }) as Promise<DavCheckResult>,
      audit,
      now,
    }),
    connectorSecrets,
    googleSheets,
    quickbooks,
    parser,
    images,
    browser,
    skills,
    trust,
    plugins,
    importer,
    webhooks,
    desktop,
    signIn,
    mcpAuth,
    relay,
    quickEntryProblem: () => quickEntry.problem(),
    background: { statusNow: () => service.statusNow(), takePendingPage: () => service.takePendingPage() },
    updates: versionNotice,
    backup: backupService,
    startupNotices: async () => {
      const notice = await browserNotice;
      // The quick-entry key may be held by another program; said once at start, where the owner will see it.
      const quick = quickEntry.problem();
      // Only remains of a removed package that could not be deleted at this start either.
      await pluginsChecked;
      return [...(notice === null ? [] : [notice]), ...(quick === undefined ? [] : [quick]), ...plugins.notices()];
    },
    gatewayTokenHandle: (id, value) => {
      const standIn = id === 'telegram' ? overrides.host.telegramApiBase : overrides.host.slackApiBase;
      return broker.mint(value, { origins: [INTEGRATION_ORIGINS[id], ...(standIn !== undefined ? [standIn] : [])], label: `integration ${id} (being checked)` });
    },
    ...(overrides.pickFolder !== undefined ? { pickFolderOverride: overrides.pickFolder } : {}),
    ...(overrides.pickFile !== undefined ? { pickFileOverride: overrides.pickFile } : {}),
  });
  host.start();
  // Listens only when the owner switched webhooks on; a failure to listen is shown, not thrown.
  void webhooks.start().catch((err: unknown) => log('the webhook listener did not start', err));
  // Installed packages are checked again at every start: a revoked key or a changed file switches a package off.
  pluginsChecked = plugins.verifyAll().catch((err: unknown) => log('add-on packages could not be checked', err));
  void skills.rescan().catch((err: unknown) => log('skills could not be checked', err));
  // Connects to nothing: there is no relay address in this build. Under test it reaches a mock on this computer.
  void relay.start().catch((err: unknown) => log('the relay client did not start', err));
  quickEntry.sync();

  openMainWindow(host);
  // After the app's own page is up, never before it: the check opens a hidden window of its own for a moment.
  mainWindow?.webContents.once('did-finish-load', runBrowserCheck);

  app.on('activate', () => {
    if (mainWindow === null) openMainWindow(host);
    else if (!mainWindow.isVisible()) mainWindow.show();
  });
}

// Before the app is ready, which is when Chromium reads them: its own background services stay off.
applyQuietSwitches(app.commandLine);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Starting the app again brings up the one that is already running, also when its window was put away in the
  // notification area or the app was started there with no window. Nothing is taken from the second start's
  // command line.
  app.on('second-instance', () => {
    if (background !== null) {
      background.showWindow();
      return;
    }
    if (mainWindow === null) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.on('window-all-closed', () => {
    // With an icon in the notification area the app goes on without a window; Quit there ends it.
    if (!quitRequested && background?.staysWithoutWindow() === true) return;
    if (process.platform !== 'darwin') app.quit();
  });

  // The host gets a moment to stop routines and running tasks and to save what they did, then the app quits.
  // A second request to quit while that is going on (Quit pressed twice, or chosen in the tray and then in a
  // menu) waits for the same stop: it must not cut the first one short and leave a run half saved.
  let hostStopping = false;
  let hostStopped = false;
  app.on('before-quit', (event) => {
    // From here on a window that is closed really closes, however the quit was asked for.
    quitRequested = true;
    const host = supervisor;
    if (hostStopped || host === null) return;
    event.preventDefault();
    if (hostStopping) return;
    hostStopping = true;
    // A backup being written ends as well, and takes its unfinished file with it.
    void Promise.allSettled([host.shutdown(HOST_SHUTDOWN_WAIT_MS), backups?.stop()]).finally(() => {
      hostStopped = true;
      app.quit();
    });
  });

  app.on('will-quit', () => {
    supervisor?.stop();
    disposeHelpers?.();
  });

  main().catch((err: unknown) => {
    console.error('[main] failed to start', err);
    app.exit(1);
  });
}
