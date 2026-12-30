import { BrowserWindow, clipboard, dialog, ipcMain } from 'electron';
import type { IpcMainInvokeEvent, MessageBoxOptions, OpenDialogOptions } from 'electron';
import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { tooLargeMessage } from '../shared/attachmentLimits';
import { IMAGE_MAX_BYTES, IMAGE_MAX_EDGE } from '../shared/attachments';
import type { ExtractionResult, ParserReply, PreviewResult } from '../shared/attachments';
import { AuditListReq } from '../shared/audit';
import { BackupMakeReq, RestoreApplyReq, RestoreOpenReq } from '../shared/backup';
import type { BackgroundPage, BackgroundStatus } from '../shared/background';
import type { BackupService } from './backup/service';
import type { VersionNotice } from './updates/versionNotice';
import type { DavCheckResult } from '../shared/dav';
import { discordOff } from '../shared/discord';
import type { DiscordStatus, DiscordTokenCheck } from '../shared/discord';
import { isAllowedExternalUrl } from '../shared/externalLinks';
import { emptyBoard, FleetTaskIdReq, FleetTaskRequest } from '../shared/fleet';
import { GoalIdReq, GoalStartRequest, GoalTaskIdReq } from '../shared/goals';
import { gatewayOff, GatewayPlatform, gatewayTokensValid } from '../shared/gateway';
import type { GatewayStatus, GatewayTier, GatewayTokenCheck, GatewayTokens } from '../shared/gateway';
import { ImportApplyReq } from '../shared/importer';
import type { ImportChooseResult } from '../shared/importer';
import { RuntimeInstallReq, runtimeNotSetUp } from '../shared/runtime';
import { TraceListReq, TraceReadReq } from '../shared/traces';
import {
  ApprovalDecideReq,
  AttachmentBytesReq,
  BotIdReq,
  ConnectorBotReq,
  ConnectorPickFileReq,
  ConnectorSetSecretReq,
  ConnectorTestCallReq,
  ContextFixReq,
  MailAttachmentReq,
  MailAutodetectReq,
  MailCheckDavReq,
  MailboxIdReq,
  MailConnectImapReq,
  MailConnectOAuthReq,
  MailDisconnectReq,
  MailDraftIdReq,
  MailListReq,
  MailMessageReq,
  MailOAuthProviderReq,
  MailReleaseAttachmentReq,
  MailSaveDavReq,
  MailSaveDraftReq,
  MailSetOAuthClientReq,
  MAX_PICKED_TEXT_BYTES,
  OpenApiImportReq,
  PreviewWorkspaceFileReq,
  ProbeHostKeyReq,
  BotSecretReq,
  BotSecretSetReq,
  DiscordDisconnectReq,
  DiscordPairingReq,
  DiscordTokenReq,
  GrantIdReq,
  HealthCheckReq,
  IdentifyReq,
  IPC,
  ListModelsReq,
  MemoryApplyReq,
  MemoryProposalReq,
  MemoryReadReq,
  MemoryScopeReq,
  MemorySearchReq,
  MemoryWriteReq,
  OpenExternalReq,
  BotFolderReq,
  PickFolderReq,
  RestoreDeletedReq,
  RoutineHistoryReq,
  RoutineIdReq,
  RoutineSaveReq,
  RunStopReq,
  SessionIdReq,
  SettingsSetReq,
  TaskIdReq,
  VaultKeyReq,
  VaultSetSecretReq,
  GatewayDisconnectReq,
  GatewayPairingReq,
  GatewayPlatformReq,
  GatewayTokensReq,
  ImportKindReq,
  McpServerIdReq,
  PluginEnableReq,
  PluginNameReq,
  PluginPreviewIdReq,
  SearchProviderIdReq,
  ServiceSecretReq,
  ServiceSecretSetReq,
  SkillNameReq,
  SkillProposalIdReq,
  TrustDecideReq,
  TrustFolderReq,
  WebhookRoutineReq,
  WebhookSetSecretReq,
  ConnectorIdReq,
  ConnectorOAuthSecretReq,
  EngineIdReq,
  FileRevisionReq,
  FileSaveReplyReq,
  FileSaveTextReq,
  FileReadTextReq,
  FileTextReq,
  FlowRunReq,
  FlowStartReq,
  FrictionReq,
  RelayLicenceReq,
  RelayPeerReq,
  RelaySasReq,
  ReviewDecideReq,
  ReviewIdReq,
  ReviewStatusReq,
  QuickbooksPasteReq,
  SheetLetAddRowsReq,
  SheetLookUpReq,
  SignInRouteReq,
  VoiceSpeakReq,
  VoiceTestReq,
  VoiceTranscribeReq,
} from '../shared/ipc';
import { ENGINE_LABELS } from '../shared/engines';
import { ReminderIdReq, ReminderLaterReq, RemindersToOwnerReq } from '../shared/reminders';
import { StartModelDownloadReq } from '../shared/modelOffers';
import { emptyFrictionReport } from '../shared/friction';
import type { ReviewAvailability } from '../shared/review';
import type { VoiceStatus } from '../shared/voice';
import type { DesktopService } from './desktop/service';
import { TOKEN_REFUSED } from './oauth/clientCredentials';
import type { McpAuth } from './oauth/mcpAuth';
import type { SignInRoutes } from './oauth/signInRoutes';
import type { RelayClient } from './relay/client';
import type { ConnectorPickFilePurpose, ExportBotResult, IntegrationId, OkMessage, PickedFile, PickFolderPurpose, PrepareImageResult, QuickbooksSignOutResult, QuickbooksStatus, SheetLookUp } from '../shared/ipc';
import { MailboxConfig, reconnectedMailbox } from '../shared/mail';
import { domainOfAddress } from '../shared/mailPresets';
import type { MailAutodetectResult } from '../shared/mailPresets';
import { autodetectMail, systemSrvResolver } from './mail/autodetect';
import { createGuardedFetch } from './oauth/guardedFetch';
import type { MailboxStatus, MailConnectResult } from '../shared/mail';
import { newMailboxId } from '../shared/mailAccess';
import type { OAuthFlowResult } from '../shared/oauth';
import type { Settings } from '../shared/settings';
import type { ConnectorVerifyResult } from '../shared/connectors';
import { missingScopes, shopPreset } from '../shared/shopPresets';
import type { AgentHostSupervisor } from './agentHostSupervisor';
import type { ApprovalInbox } from './approvals/inbox';
import type { LearnedTrust } from './approvals/learned';
import type { DueReminders } from './reminders/due';
import type { OwnerResults } from './results/places';
import type { AuditLog } from './audit/auditLog';
import type { BotSecrets } from './botSecrets';
import type { BrowserService } from './browser/browserService';
import type { ConnectorSecrets } from './connectorSecrets';
import { connectedDiscord, connectedSlack, connectedTelegram } from './gatewayBot';
import type { GoogleSheetsService } from './googleSheetsService';
import type { QuickbooksService } from './quickbooksService';
import type { Importer } from './importer/importer';
import type { ImageService } from './images/imageService';
import type { MailboxSecrets } from './mailboxSecrets';
import type { DavSetup } from './mail/davSetup';
import { oauthProviderOf } from './oauth/oauthService';
import type { OAuthService } from './oauth/oauthService';
import type { ParserSupervisor } from './parser/parserSupervisor';
import { withTokenEstimate } from './parser/tokenEstimate';
import type { PluginStore } from './plugins/pluginStore';
import { bindingForKey, connectorOAuthClientBinding, NO_DESTINATION, oauthClientBinding, serviceBinding, webhookBinding } from './secretBinding';
import type { SettingsStore } from './settingsStore';
import type { SkillStore } from './skills/skillStore';
import { readSystemInfo } from './systemInfo';
import type { FolderTrust } from './trust/folderTrust';
import { webhookSaveProblem } from './webhooks/server';
import type { WebhookServer } from './webhooks/server';
import type { Vault } from './vault';
import { isTrustedFrame } from './window';
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { openWebPage } from './openWebPage';
import { documentsDir } from './paths';
import { defaultBotFolder } from './policy/defaultFolder';
import { syncServiceOf } from '../shared/syncedFolders';
import type { BotFolderInfo } from '../shared/syncedFolders';

export interface IpcDeps {
  store: SettingsStore;
  vault: Vault;
  supervisor: AgentHostSupervisor;
  approvals: ApprovalInbox;
  /** The learned rules (approvals/learned.ts): read and taken back from the page, never made by it. */
  learned: Pick<LearnedTrust, 'rules' | 'revoke'>;
  /** Where the results of scheduled tasks are sent (results/places.ts): the owner's choices come in with a save and are kept there. */
  results: Pick<OwnerResults, 'list' | 'save' | 'removed' | 'reminders' | 'setReminders'>;
  /** The reminders that came due and wait in the window's bar. */
  reminders: Pick<DueReminders, 'list' | 'done' | 'later'>;
  audit: AuditLog;
  botSecrets: BotSecrets;
  oauth: OAuthService;
  mailboxSecrets: MailboxSecrets;
  connectorSecrets: ConnectorSecrets;
  googleSheets: GoogleSheetsService;
  quickbooks: QuickbooksService;
  parser: ParserSupervisor;
  images: ImageService;
  browser: BrowserService;
  skills: SkillStore;
  trust: FolderTrust;
  plugins: PluginStore;
  importer: Importer;
  webhooks: WebhookServer;
  desktop: DesktopService;
  signIn: SignInRoutes;
  mcpAuth: McpAuth;
  relay: RelayClient;
  /** Calendar and contacts of a password mailbox: check, choose, remove (src/main/mail/davSetup.ts). */
  davSetup: DavSetup;
  /** Looks up a domain's published mail settings. Tests replace it; the app asks the domain itself (src/main/mail/autodetect.ts). */
  mailAutodetect?(address: string): Promise<MailAutodetectResult>;
  /** Things found out while starting that the owner should be told once, beside the settings store's own. */
  startupNotices?(): Promise<string[]>;
  /** Running without a window: what this computer offers, and a page a click outside the window asked for. */
  background?: { statusNow(): Promise<BackgroundStatus>; takePendingPage(): BackgroundPage | null };
  /** Being told about a newer version of the app (updates/versionNotice.ts). */
  updates: Pick<VersionNotice, 'status' | 'look' | 'open'>;
  /** Making a backup and restoring one (backup/service.ts). Its own windows name the files; nothing the page sends does. */
  backup: Omit<BackupService, 'started' | 'stop'>;
  /** What the system said about the quick-entry shortcut the last time it was registered; undefined when it is active or off. */
  quickEntryProblem?(): string | undefined;
  /**
   * A stand-in for a messaging token the owner just typed, so the check of it can be made by the agent host
   * without the token itself going there. The stand-in is good only for requests to that service.
   */
  gatewayTokenHandle(id: 'telegram' | 'slack-bot' | 'slack-app', value: string): string;
  /** Test builds only: the folder a pick "returns", since a test cannot click a system dialog. */
  pickFolderOverride?: string;
  /** Test builds only: the file the connector file picker "returns". */
  pickFileOverride?: string;
}

const PICK_FILE: Record<ConnectorPickFilePurpose, { title: string; filters: { name: string; extensions: string[] }[] }> = {
  openapi: { title: 'Choose the description of your API', filters: [{ name: 'API description', extensions: ['json', 'yaml', 'yml'] }] },
  sqlite: { title: 'Choose the database file', filters: [{ name: 'SQLite database', extensions: ['sqlite', 'sqlite3', 'db'] }, { name: 'All files', extensions: ['*'] }] },
  'ssh-key': { title: 'Choose the private key for the connection', filters: [{ name: 'All files', extensions: ['*'] }] },
};

const PICK_TITLES: Record<PickFolderPurpose, string> = {
  workspace: 'Choose the folder this bot works in',
  export: 'Choose where to save the copy',
  'extra-folder': 'Choose a folder to share with this bot',
  'watched-folder': 'Choose a folder of files to share',
  skill: 'Choose the folder of the skill',
  plugin: 'Choose the folder of the add-on package',
  'import-export': 'Choose where to save the copy of this bot',
  'import-source': 'Choose the folder of the other app\u2019s setup',
};

/** The vault entries that hold each messaging platform's tokens. */
const NO_SAVED_TOKEN = 'There is no saved token for this bot on this PC. Paste it once more.';
const GATEWAY_SECRETS: Record<GatewayPlatform, IntegrationId[]> = { discord: ['discord'], telegram: ['telegram'], slack: ['slack-bot', 'slack-app'] };

const NOT_GATEWAY_TOKENS: Record<GatewayPlatform, string> = {
  discord: 'That does not look like a bot token. In the Discord developer portal, open your app, choose Bot, press Reset Token and copy the whole token.',
  telegram: 'That does not look like a Telegram bot token. In Telegram, ask BotFather for the token of your bot and copy all of it, the numbers and the part after the colon.',
  slack: 'Slack needs two tokens: the bot token, which starts with xoxb-, and the app-level token, which starts with xapp-. Copy each one whole.',
};

/** Channels registered through `handle`, so they can all be removed again. */
const registered = new Set<string>();

function handle(channel: string, handler: (payload: unknown, event: IpcMainInvokeEvent) => unknown): void {
  registered.add(channel);
  ipcMain.handle(channel, (event: IpcMainInvokeEvent, payload: unknown) => {
    if (!isTrustedFrame(event.senderFrame)) {
      throw new Error(`Refused ${channel}: sender is not the app window`);
    }
    return handler(payload, event);
  });
}

/**
 * The renderer's whole reach into the main process. There is deliberately no
 * channel that returns a secret: keys go in, and only the agent host can ask
 * for them back, over its own control channel. The Discord bot token follows
 * the same rule through its own namespace in the vault. Because the page can rewrite
 * settings, each key is also bound to the endpoint it was saved for (see
 * secretBinding.ts), so repointing a provider cannot send its key elsewhere.
 *
 * Returns a function that removes the handlers.
 */
export function registerIpc(deps: IpcDeps): () => void {
  const { store, vault, supervisor, approvals, audit, results, botSecrets, pickFolderOverride } = deps;
  handle(IPC.settingsGet, () => store.get());
  handle(IPC.settingsSet, (payload) => {
    const req = SettingsSetReq.parse(payload);
    // With the copy the page started from, only what the page changed is taken; see SettingsStore.merge.
    return 'next' in req ? store.merge(req.next, req.base) : store.set(req);
  });

  handle(IPC.vaultAvailable, () => vault.available());
  // Told to the window that asked, and only the name: its model list for that service was made before the key existed.
  const tellVaultChanged = (event: IpcMainInvokeEvent, key: string): void => {
    if (!event.sender.isDestroyed()) event.sender.send(IPC.vaultChanged, key);
  };
  handle(IPC.vaultSetSecret, async (payload, event) => {
    const { key, value } = VaultSetSecretReq.parse(payload);
    // Bound to the endpoint the provider points at right now; the key is not
    // released once that changes. A key with no provider gets a binding that
    // matches no endpoint, so it is never released.
    await vault.setSecret(key, value, bindingForKey(store.get(), key) ?? NO_DESTINATION);
    tellVaultChanged(event, key);
  });
  handle(IPC.vaultHasSecret, (payload) => {
    const { key } = VaultKeyReq.parse(payload);
    const binding = bindingForKey(store.get(), key);
    // Answers "would this key be used", so a key saved for another endpoint reads as missing.
    return binding === null ? false : vault.hasSecret(key, binding);
  });
  handle(IPC.vaultDeleteSecret, async (payload, event) => {
    const { key } = VaultKeyReq.parse(payload);
    await vault.deleteSecret(key);
    tellVaultChanged(event, key);
  });

  handle(IPC.providersDetect, () => supervisor.rpc({ method: 'providers.detect' }));
  handle(IPC.providersListModels, (payload) =>
    supervisor.rpc({ method: 'providers.listModels', providerId: ListModelsReq.parse(payload).providerId }),
  );
  handle(IPC.providersScanNetwork, () => supervisor.rpc({ method: 'providers.scanNetwork' }));
  handle(IPC.providersRevalidate, () => supervisor.rpc({ method: 'providers.revalidate' }));
  handle(IPC.providersForgetScan, async () => {
    await supervisor.rpc({ method: 'providers.forgetScan' });
  });
  handle(IPC.providersHealthCheck, (payload) =>
    supervisor.rpc({ method: 'providers.healthCheck', model: HealthCheckReq.parse(payload).model }),
  );
  handle(IPC.providersCancelHealthCheck, async (payload) => {
    await supervisor.rpc({ method: 'providers.cancelHealthCheck', model: HealthCheckReq.parse(payload).model });
  });

  handle(IPC.appOpenExternal, async (payload) => {
    const parsed = OpenExternalReq.safeParse(payload);
    // The page chooses the URL, so only https pages on the explicit list are opened.
    if (!parsed.success || !isAllowedExternalUrl(parsed.data.url)) return false;
    try {
      await openWebPage(parsed.data.url);
      return true;
    } catch {
      return false;
    }
  });
  handle(IPC.appSystemInfo, () => readSystemInfo());
  // Asked by the bot page, to say where a bot works and whether a sync program holds that folder. Read-only.
  handle(IPC.appBotFolder, (payload): BotFolderInfo => {
    const req = BotFolderReq.parse(payload);
    const path = req.workspaceRoot ?? defaultBotFolder(req.botId, { platform: process.platform, homeDir: homedir(), documentsDir: documentsDir(), env: process.env }, existsSync);
    return { path, synced: path === null ? null : syncServiceOf(path, process.env) };
  });

  const discordStatus = async (): Promise<DiscordStatus> => {
    try {
      return (await supervisor.rpc({ method: 'discord.status' })) as DiscordStatus;
    } catch {
      return discordOff();
    }
  };
  const updateDiscord = (change: (current: Settings['integrations']['discord']) => Settings['integrations']['discord']) => {
    return store.update((current) => ({
      ...current,
      integrations: { ...current.integrations, discord: change(current.integrations.discord) },
    }));
  };

  const NOT_A_TOKEN =
    'That does not look like a bot token. In the Discord developer portal, open your app, choose Bot, press Reset Token and copy the whole token.';

  handle(IPC.discordCheckToken, (payload): Promise<unknown> => {
    const parsed = DiscordTokenReq.safeParse(payload);
    if (!parsed.success) {
      const refused: DiscordTokenCheck = { ok: false, error: NOT_A_TOKEN };
      return Promise.resolve(refused);
    }
    return supervisor.rpc({ method: 'discord.checkToken', token: parsed.data.token });
  });
  const connectDiscord = async (token: string): Promise<DiscordStatus> => {
    // Checked before it is stored, so a mistyped token never replaces a working one.
    const check = (await supervisor.rpc({ method: 'discord.checkToken', token })) as DiscordTokenCheck;
    if (!check.ok) {
      const refused: DiscordStatus = { ...(await discordStatus()) };
      refused.error = check.error ?? 'Discord did not accept this token. Copy it again from the Bot page and try once more.';
      if (refused.state === 'off') refused.state = 'error';
      return refused;
    }
    // Another token than the saved one: what was said to the bot it belonged to is not kept for the next. Stopping
    // through the host is the owner's disconnect, which deletes the conversations kept on disk.
    const previous = await vault.getIntegrationSecret('discord').catch(() => null);
    if (previous !== null && previous !== token) await supervisor.rpc({ method: 'discord.stop' }).catch(() => undefined);
    await vault.setIntegrationSecret('discord', token);
    // Settings first: the host reads them when it starts the bot.
    await updateDiscord((d) => connectedDiscord(d, { saved: previous, now: token }, check));
    // When a bot is already running this reconnects it, because the saved token is no longer the one it uses.
    await supervisor.rpc({ method: 'discord.start' });
    return discordStatus();
  };
  handle(IPC.discordConnect, async (payload): Promise<DiscordStatus> => {
    const parsed = DiscordTokenReq.safeParse(payload);
    if (!parsed.success) return { ...(await discordStatus()), state: 'error', error: NOT_A_TOKEN };
    return connectDiscord(parsed.data.token);
  });
  const disconnectDiscord = async (forget: boolean): Promise<DiscordStatus> => {
    await supervisor.rpc({ method: 'discord.stop' }).catch(() => undefined);
    if (forget) {
      await vault.deleteIntegrationSecret('discord');
      await updateDiscord((d) => ({
        ...d,
        enabled: false,
        applicationId: undefined,
        botUserId: undefined,
        botName: undefined,
        // Forgetting the bot forgets who and where it was allowed: Discord ids
        // are the same for every bot, so they would carry over to the next one.
        allowedUserIds: [],
        allowedUserNames: {},
        allowedChannelIds: [],
        // What they were allowed to make the bot do goes with them, and so does the switch that made it count.
        userPolicies: {},
        channelPolicies: {},
        allowTools: false,
        // Who the owner is on Discord is forgotten with everyone else, and with them the switch that sent them requests to answer.
        ownerUserId: undefined,
        approvalsInDm: false,
      }));
    } else {
      await updateDiscord((d) => ({ ...d, enabled: false }));
    }
    return discordStatus();
  };
  handle(IPC.discordDisconnect, (payload): Promise<DiscordStatus> => disconnectDiscord(DiscordDisconnectReq.parse(payload).forget));
  handle(IPC.discordStatus, () => discordStatus());
  // A boolean only: there is no channel that returns the token.
  handle(IPC.discordHasToken, () => vault.hasIntegrationSecret('discord'));
  /** `tier` above 'chat' is remembered for the person; it counts only while the owner's own switch for Discord is on. */
  const approveDiscordPairing = async (code: string, tier?: GatewayTier): Promise<boolean> => {
    // Read who the code belongs to first: approving removes it from the pending list.
    const pairing = (await discordStatus()).pendingPairings.find((p) => p.code === code);
    const approved = (await supervisor.rpc({ method: 'discord.approvePairing', code })) === true;
    if (approved && pairing !== undefined) {
      // Main is the only writer of settings, so remembering the person happens here.
      await updateDiscord((d) => ({
        ...d,
        allowedUserIds: d.allowedUserIds.includes(pairing.userId) ? d.allowedUserIds : [...d.allowedUserIds, pairing.userId],
        allowedUserNames: { ...d.allowedUserNames, [pairing.userId]: pairing.userName.slice(0, 100) },
        ...(tier !== undefined && tier !== 'chat' ? { userPolicies: { ...d.userPolicies, [pairing.userId]: { tier, tools: [] } } } : {}),
      }));
    }
    return approved;
  };
  handle(IPC.discordApprovePairing, (payload): Promise<boolean> => approveDiscordPairing(DiscordPairingReq.parse(payload).code));

  // ----- Messaging: Telegram and Slack, and Discord seen the same way -------

  /** Discord's own status in the shape every platform is shown in. */
  const discordAsGateway = (d: DiscordStatus): GatewayStatus => ({
    platform: 'discord',
    state: d.state,
    ...(d.botName !== undefined ? { botName: d.botName } : {}),
    ...(d.error !== undefined ? { error: d.error } : {}),
    ...(d.inviteUrl !== undefined ? { inviteUrl: d.inviteUrl } : {}),
    channels: d.guilds.flatMap((guild) => guild.channels.map((channel) => ({ id: channel.id, name: channel.name, group: guild.name }))),
    pendingPairings: d.pendingPairings.map((pairing) => ({ platform: 'discord', ...pairing })),
  });
  const gatewayStatusOf = async (platform: GatewayPlatform): Promise<GatewayStatus> => {
    if (platform === 'discord') return discordAsGateway(await discordStatus());
    try {
      const list = (await supervisor.rpc({ method: 'gateway.status', platform })) as GatewayStatus[];
      return list.find((entry) => entry.platform === platform) ?? gatewayOff(platform);
    } catch {
      return gatewayOff(platform);
    }
  };
  type Messaging = Settings['integrations']['telegram'] | Settings['integrations']['slack'];
  const updateMessaging = (platform: 'telegram' | 'slack', change: (current: Messaging) => Partial<Messaging>): Promise<Settings> => {
    return store.update((current) => {
      const section = current.integrations[platform];
      return { ...current, integrations: { ...current.integrations, [platform]: { ...section, ...change(section) } } };
    });
  };
  const checkGatewayTokens = async (platform: GatewayPlatform, tokens: GatewayTokens): Promise<GatewayTokenCheck> => {
    if (!gatewayTokensValid(platform, tokens)) return { ok: false, error: NOT_GATEWAY_TOKENS[platform] };
    if (platform === 'discord') {
      const check = (await supervisor.rpc({ method: 'discord.checkToken', token: tokens.bot })) as DiscordTokenCheck;
      return { ok: check.ok, ...(check.botName !== undefined ? { botName: check.botName } : {}), ...(check.botUserId !== undefined ? { botUserId: check.botUserId } : {}), ...(check.error !== undefined ? { error: check.error } : {}) };
    }
    // The host makes the check, with stand-ins: the tokens themselves stay here.
    const standIns: GatewayTokens =
      platform === 'telegram'
        ? { bot: deps.gatewayTokenHandle('telegram', tokens.bot) }
        : { bot: deps.gatewayTokenHandle('slack-bot', tokens.bot), ...(tokens.app !== undefined ? { app: deps.gatewayTokenHandle('slack-app', tokens.app) } : {}) };
    return (await supervisor.rpc({ method: 'gateway.checkToken', platform, tokens: standIns })) as GatewayTokenCheck;
  };

  handle(IPC.gatewayStatus, () => Promise.all(GatewayPlatform.options.map((platform) => gatewayStatusOf(platform))));
  handle(IPC.gatewayCheckToken, (payload): Promise<GatewayTokenCheck> => {
    const parsed = GatewayTokensReq.parse(payload);
    return checkGatewayTokens(parsed.platform, parsed.tokens);
  });
  const connectGateway = async (platform: GatewayPlatform, tokens: GatewayTokens): Promise<GatewayStatus> => {
    if (!gatewayTokensValid(platform, tokens)) return { ...(await gatewayStatusOf(platform)), state: 'error', error: NOT_GATEWAY_TOKENS[platform] };
    if (platform === 'discord') return discordAsGateway(await connectDiscord(tokens.bot));
    // Checked before anything is stored, so mistyped tokens never replace working ones.
    const check = await checkGatewayTokens(platform, tokens);
    if (!check.ok) {
      const refused = await gatewayStatusOf(platform);
      refused.error = check.error ?? 'The service did not accept these tokens. Copy them again and try once more.';
      if (refused.state === 'off') refused.state = 'error';
      return refused;
    }
    // Another token than the saved one: the conversations kept for the bot it belonged to are deleted (the host's
    // stop is the owner's disconnect).
    const saved = await Promise.all((platform === 'telegram' ? (['telegram'] as const) : (['slack-bot', 'slack-app'] as const)).map((id) => vault.getIntegrationSecret(id).catch(() => null)));
    const pasted = platform === 'telegram' ? [tokens.bot] : [tokens.bot, tokens.app ?? null];
    if (saved.some((value, i) => value !== null && value !== pasted[i])) await supervisor.rpc({ method: 'gateway.stop', platform }).catch(() => undefined);
    if (platform === 'telegram') await vault.setIntegrationSecret('telegram', tokens.bot);
    else {
      await vault.setIntegrationSecret('slack-bot', tokens.bot);
      if (tokens.app !== undefined) await vault.setIntegrationSecret('slack-app', tokens.app);
    }
    // Settings first: the host reads them when it starts the bot.
    const token = { saved: saved[0] ?? null, now: tokens.bot };
    await store.update((current) => {
      const { integrations } = current;
      return { ...current, integrations: platform === 'telegram' ? { ...integrations, telegram: connectedTelegram(integrations.telegram, token, check) } : { ...integrations, slack: connectedSlack(integrations.slack, token, check) } };
    });
    await supervisor.rpc({ method: 'gateway.start', platform });
    return gatewayStatusOf(platform);
  };
  handle(IPC.gatewayConnect, (payload): Promise<GatewayStatus> => {
    const { platform, tokens } = GatewayTokensReq.parse(payload);
    return connectGateway(platform, tokens);
  });
  // One click after the bot was switched off, by the owner or by a restore. The saved token is read here and goes the
  // same way as a pasted one: it is checked again, and a token of another bot starts with nobody approved.
  handle(IPC.gatewayReconnect, async (payload): Promise<GatewayStatus> => {
    const { platform } = GatewayPlatformReq.parse(payload);
    const [bot, app] = await Promise.all(GATEWAY_SECRETS[platform].map((id) => vault.getIntegrationSecret(id).catch(() => null)));
    if (typeof bot !== 'string' || (platform === 'slack' && typeof app !== 'string')) return { ...(await gatewayStatusOf(platform)), state: 'error', error: NO_SAVED_TOKEN };
    return connectGateway(platform, typeof app === 'string' ? { bot, app } : { bot });
  });
  handle(IPC.gatewayDisconnect, async (payload): Promise<GatewayStatus> => {
    const { platform, forget } = GatewayDisconnectReq.parse(payload);
    if (platform === 'discord') return discordAsGateway(await disconnectDiscord(forget));
    await supervisor.rpc({ method: 'gateway.stop', platform }).catch(() => undefined);
    if (forget) {
      for (const id of GATEWAY_SECRETS[platform]) await vault.deleteIntegrationSecret(id);
      // Forgetting the bot forgets who and where it was allowed, and what they were allowed to make it do.
      await updateMessaging(platform, () => ({
        enabled: false,
        allowTools: false,
        botUserId: undefined,
        botName: undefined,
        senders: [],
        // Who the owner is there is forgotten with everyone else.
        ownerUserId: undefined,
        ...(platform === 'telegram' ? { chats: [], approvalsInDm: false } : { channels: [], teamId: undefined, teamName: undefined }),
      }));
    } else {
      await updateMessaging(platform, () => ({ enabled: false }));
    }
    return gatewayStatusOf(platform);
  });
  // A boolean only: there is no channel that returns a token.
  handle(IPC.gatewayHasToken, async (payload): Promise<boolean> => {
    const { platform } = GatewayPlatformReq.parse(payload);
    const saved = await Promise.all(GATEWAY_SECRETS[platform].map((id) => vault.hasIntegrationSecret(id)));
    return saved.every(Boolean);
  });
  handle(IPC.gatewayApprovePairing, async (payload): Promise<boolean> => {
    const { platform, code, tier } = GatewayPairingReq.parse(payload);
    if (platform === 'discord') return approveDiscordPairing(code, tier);
    // Read who the code belongs to first: approving removes it from the pending list.
    const pairing = (await gatewayStatusOf(platform)).pendingPairings.find((p) => p.code === code);
    const approved = (await supervisor.rpc({ method: 'gateway.approvePairing', platform, code })) === true;
    if (approved && pairing !== undefined) {
      // Main is the only writer of settings, so remembering the person happens here. The name is shown, never used to decide.
      await updateMessaging(platform, (m) => ({
        senders: [
          ...m.senders.filter((sender) => sender.userId !== pairing.userId),
          { userId: pairing.userId, name: pairing.userName.slice(0, 100), policy: { tier: tier ?? 'chat', tools: [] }, approvedAt: new Date().toISOString() },
        ].slice(-200),
      }));
    }
    return approved;
  });
  handle(IPC.gatewayDenyPairing, async (payload) => {
    const { platform, code } = GatewayPairingReq.parse(payload);
    if (platform === 'discord') await supervisor.rpc({ method: 'discord.denyPairing', code });
    else await supervisor.rpc({ method: 'gateway.denyPairing', platform, code });
  });
  handle(IPC.discordDenyPairing, async (payload) => {
    await supervisor.rpc({ method: 'discord.denyPairing', code: DiscordPairingReq.parse(payload).code });
  });

  handle(IPC.providersSelfCheck, () => supervisor.rpc({ method: 'providers.selfCheck' }));
  handle(IPC.providersIdentify, (payload) =>
    supervisor.rpc({ method: 'providers.identify', input: IdentifyReq.parse(payload).input }),
  );
  handle(IPC.execStatus, () => supervisor.rpc({ method: 'exec.status' }));

  /**
   * The system's own folder dialog, shown by the main process. The page gets
   * back what the user picked there and cannot name a folder itself.
   */
  const pickFolder = async (purpose: PickFolderPurpose, event: IpcMainInvokeEvent): Promise<string | null> => {
    if (pickFolderOverride !== undefined) return pickFolderOverride;
    const options: OpenDialogOptions = { title: PICK_TITLES[purpose], properties: ['openDirectory', 'createDirectory'] };
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = win === null ? await dialog.showOpenDialog(options) : await dialog.showOpenDialog(win, options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  };
  handle(IPC.appPickFolder, (payload, event) => pickFolder(PickFolderReq.parse(payload).purpose, event));
  handle(IPC.backgroundStatus, async (): Promise<BackgroundStatus> => (await deps.background?.statusNow()) ?? { trayAvailable: false, keepRunning: false, closeAction: 'quit', startWithSystem: { available: false }, wake: { available: false }, notificationsSupported: false });
  handle(IPC.backgroundPendingPage, () => deps.background?.takePendingPage() ?? null);
  // None of the three takes anything from the page: the address asked and the page opened are made in main.
  handle(IPC.updatesStatus, () => deps.updates.status());
  handle(IPC.updatesLook, () => deps.updates.look());
  handle(IPC.updatesOpen, () => deps.updates.open());
  handle(IPC.backupStatus, () => deps.backup.status());
  handle(IPC.backupSizes, () => deps.backup.sizes());
  handle(IPC.backupMake, (payload) => deps.backup.make(BackupMakeReq.parse(payload)));
  handle(IPC.backupCancel, () => deps.backup.cancel());
  handle(IPC.backupChoose, () => deps.backup.choose());
  handle(IPC.backupOpen, (payload) => deps.backup.open(RestoreOpenReq.parse(payload)));
  handle(IPC.backupDiscard, () => deps.backup.discard());
  handle(IPC.backupApply, (payload) => deps.backup.apply(RestoreApplyReq.parse(payload)));
  handle(IPC.backupRestored, () => deps.backup.restored());
  handle(IPC.backupRestoredSeen, () => deps.backup.restoredSeen());
  handle(IPC.appStartupNotices, async () => {
    let found: string[] = [];
    try {
      found = (await deps.startupNotices?.()) ?? [];
    } catch {
      // A check that could not be made has nothing to say; the settings store's own notices still go out.
    }
    return [...store.notices(), ...found];
  });

  handle(IPC.sessionsList, () => supervisor.rpc({ method: 'sessions.list' }));
  handle(IPC.sessionsRead, (payload) => supervisor.rpc({ method: 'sessions.read', id: SessionIdReq.parse(payload).id }));
  handle(IPC.sessionsRemove, async (payload) => {
    await supervisor.rpc({ method: 'sessions.remove', id: SessionIdReq.parse(payload).id });
  });

  // Approvals, grants, the audit log and bot secrets are answered here, in the
  // main process. None of these calls goes through the agent host, and none
  // returns a secret value.
  handle(IPC.approvalsList, () => approvals.list());
  handle(IPC.approvalsDecide, (payload) => {
    // The page names a request and a choice. It cannot supply or alter the payload being approved.
    const { id, choice } = ApprovalDecideReq.parse(payload);
    return approvals.decide(id, choice);
  });
  handle(IPC.approvalsGrants, () => approvals.grants());
  handle(IPC.approvalsRevokeGrant, async (payload) => {
    await approvals.revokeGrant(GrantIdReq.parse(payload).id);
  });
  // Learned rules are listed and taken back here. There is no call that makes one or adds to a count: those
  // come about only inside `approvals.decide`, from the owner's answer to a stored request.
  handle(IPC.approvalsLearned, () => deps.learned.rules());
  handle(IPC.approvalsRevokeLearned, async (payload) => {
    await deps.learned.revoke(GrantIdReq.parse(payload).id);
  });
  handle(IPC.auditList, (payload) => audit.read(AuditListReq.parse(payload)));
  handle(IPC.auditVerify, () => audit.verify());
  handle(IPC.botSecretsSet, async (payload) => {
    const { botId, name, origin, value } = BotSecretSetReq.parse(payload);
    await botSecrets.set(botId, name, new URL(origin).origin, value);
  });
  handle(IPC.botSecretsHas, (payload) => {
    const { botId, name } = BotSecretReq.parse(payload);
    return botSecrets.has(botId, name);
  });
  handle(IPC.botSecretsRemove, async (payload) => {
    const { botId, name } = BotSecretReq.parse(payload);
    await botSecrets.remove(botId, name);
  });

  handle(IPC.memoryList, (payload) => supervisor.rpc({ method: 'memory.list', scope: MemoryScopeReq.parse(payload).scope }));
  handle(IPC.memoryRead, (payload) => supervisor.rpc({ method: 'memory.read', ...MemoryReadReq.parse(payload) }));
  handle(IPC.memoryWrite, (payload) => supervisor.rpc({ method: 'memory.write', ...MemoryWriteReq.parse(payload) }));
  handle(IPC.memoryReset, async (payload) => {
    await supervisor.rpc({ method: 'memory.reset', scope: MemoryScopeReq.parse(payload).scope });
  });
  handle(IPC.memoryExportTo, async (payload, event) => {
    const { scope } = MemoryScopeReq.parse(payload);
    const folder = await pickFolder('export', event);
    if (folder === null) return null;
    await supervisor.rpc({ method: 'memory.exportTo', scope, folder });
    return folder;
  });
  handle(IPC.memorySearch, (payload) => supervisor.rpc({ method: 'memory.search', ...MemorySearchReq.parse(payload) }));
  handle(IPC.memoryProposals, () => supervisor.rpc({ method: 'memory.proposals' }));
  handle(IPC.memoryMeaning, () => supervisor.rpc({ method: 'memory.meaning' }));
  handle(IPC.memoryMeaningModels, () => supervisor.rpc({ method: 'memory.meaningModels' }));
  handle(IPC.memoryApplyProposal, (payload) => {
    const { id, facts } = MemoryApplyReq.parse(payload);
    return supervisor.rpc({ method: 'memory.applyProposal', id, facts });
  });
  handle(IPC.memoryRejectProposal, async (payload) => {
    await supervisor.rpc({ method: 'memory.rejectProposal', id: MemoryProposalReq.parse(payload).id });
  });

  handle(IPC.routinesList, () => results.list(() => supervisor.rpc({ method: 'routines.list' })));
  handle(IPC.routinesSave, async (payload) => {
    const { routine } = RoutineSaveReq.parse(payload);
    // X-32: a task another app can start never exists without a secret to check the call against.
    const problem = await webhookSaveProblem(routine, (id) => vault.hasScopedSecret('webhook', id, webhookBinding(id)));
    if (problem !== null) throw new Error(problem);
    return results.save(routine, (task) => supervisor.rpc({ method: 'routines.save', routine: task }));
  });
  handle(IPC.routinesRemove, async (payload) => {
    const { id } = RoutineIdReq.parse(payload);
    await supervisor.rpc({ method: 'routines.remove', id });
    await results.removed(id);
    // The secret that signed its webhook has nothing left to sign for.
    await vault.deleteScopedSecret('webhook', id).catch(() => undefined);
  });
  handle(IPC.routinesHistory, (payload) => supervisor.rpc({ method: 'routines.history', ...RoutineHistoryReq.parse(payload) }));
  handle(IPC.routinesRunNow, (payload) => supervisor.rpc({ method: 'routines.runNow', id: RoutineIdReq.parse(payload).id }));
  handle(IPC.routinesStatus, () => supervisor.rpc({ method: 'routines.status' }));

  handle(IPC.remindersDue, () => deps.reminders.list());
  handle(IPC.remindersDone, (payload) => deps.reminders.done(ReminderIdReq.parse(payload).id));
  handle(IPC.remindersLater, (payload) => {
    const { id, minutes } = ReminderLaterReq.parse(payload);
    return deps.reminders.later(id, minutes);
  });
  handle(IPC.remindersToDiscord, () => results.reminders('discord-dm'));
  handle(IPC.remindersSetToDiscord, (payload) => results.setReminders('discord-dm', RemindersToOwnerReq.parse(payload).on));
  handle(IPC.remindersToTelegram, () => results.reminders('telegram-dm'));
  handle(IPC.remindersSetToTelegram, (payload) => results.setReminders('telegram-dm', RemindersToOwnerReq.parse(payload).on));

  handle(IPC.usageSummary, () => supervisor.rpc({ method: 'usage.summary' }));
  handle(IPC.runsList, () => supervisor.rpc({ method: 'runs.list' }));
  handle(IPC.runsStop, async (payload) => {
    await supervisor.rpc({ method: 'runs.stop', runId: RunStopReq.parse(payload).runId });
  });

  handle(IPC.filesRecentlyDeleted, (payload) =>
    supervisor.rpc({ method: 'files.recentlyDeleted', botId: BotIdReq.parse(payload).botId }),
  );
  handle(IPC.filesRestoreDeleted, (payload) =>
    supervisor.rpc({ method: 'files.restoreDeleted', ...RestoreDeletedReq.parse(payload) }),
  );
  handle(IPC.filesTaskChanges, (payload) =>
    supervisor.rpc({ method: 'files.taskChanges', taskId: TaskIdReq.parse(payload).taskId }),
  );
  handle(IPC.filesUndoTask, (payload) =>
    supervisor.rpc({ method: 'files.undoTask', taskId: TaskIdReq.parse(payload).taskId }),
  );

  registerDataIpc(deps);
  registerFleetIpc(deps, pickFolder);

  const unsubscribe = store.onChange((settings) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IPC.settingsChanged, settings);
    }
  });

  return () => {
    unsubscribe();
    for (const channel of registered) ipcMain.removeHandler(channel);
    registered.clear();
  };
}

/**
 * Mail, attachments, connectors and the context fix. As with the Discord
 * handlers above, settings are written here in the main process: the agent
 * host checks and fetches, and never saves. A password or token that comes
 * in through these channels goes to the vault (and, to be checked, to the
 * host for that one call); no channel returns one.
 */
function registerDataIpc({ store, vault, supervisor, oauth, mailboxSecrets, connectorSecrets, googleSheets, quickbooks, parser, images, pickFileOverride, audit, mailAutodetect, davSetup }: IpcDeps): void {
  handle(IPC.providersContextFixOffer, (payload) =>
    supervisor.rpc({ method: 'providers.contextFixOffer', model: ContextFixReq.parse(payload).model }),
  );
  handle(IPC.providersApplyContextFix, (payload) =>
    supervisor.rpc({ method: 'providers.applyContextFix', model: ContextFixReq.parse(payload).model }),
  );
  handle(IPC.providersModelDownload, () => supervisor.rpc({ method: 'providers.modelDownload' }));
  // The owner's own click in the app's window is the approval: nothing else reaches this channel. The page names a
  // row of the list; a model name, an address or any other field is refused here, and again in the agent host.
  handle(IPC.providersStartModelDownload, (payload) => supervisor.rpc({ method: 'providers.startModelDownload', req: StartModelDownloadReq.parse(payload) }));
  handle(IPC.providersCancelModelDownload, () => supervisor.rpc({ method: 'providers.cancelModelDownload' }));

  // ----- Mail ---------------------------------------------------------------

  /** Adds the mailbox, or replaces the one with its id keeping who was allowed to use it. */
  const saveMailbox = (mailbox: MailboxConfig): Promise<Settings> =>
    // On the settings as they are when this write's turn comes: a save from the page that is under way at the
    // same moment must not be undone by this one, nor undo it.
    store.update((current) => {
      const existing = current.mail.mailboxes.find((entry) => entry.id === mailbox.id);
      const next = existing === undefined ? mailbox : reconnectedMailbox(existing, mailbox);
      const mailboxes = existing === undefined ? [...current.mail.mailboxes, next] : current.mail.mailboxes.map((entry) => (entry.id === next.id ? next : entry));
      return { ...current, mail: { ...current.mail, mailboxes } };
    });
  /** The id a mailbox for this account gets: its old one when the same account is connected again, else a new one. */
  const mailboxIdFor = (provider: MailboxConfig['provider'], address: string): string => {
    const mailboxes = store.get().mail.mailboxes;
    const same = mailboxes.find((entry) => entry.provider === provider && entry.address.toLowerCase() === address.toLowerCase());
    return same?.id ?? newMailboxId(mailboxes.map((entry) => entry.id), address);
  };
  const VAULT_OFF = 'Secure storage is not available on this computer, so the sign-in could not be saved. Nothing was stored.';

  handle(IPC.mailStatus, async (): Promise<MailboxStatus[]> => {
    try {
      return (await supervisor.rpc({ method: 'mail.status' })) as MailboxStatus[];
    } catch {
      return [];
    }
  });
  handle(IPC.mailConnectOAuth, async (payload): Promise<OAuthFlowResult> => {
    const req = MailConnectOAuthReq.parse(payload);
    if (!(await vault.available())) return { ok: false, code: 'vault-unavailable', message: VAULT_OFF };
    const { result, mailbox, tokens } = await oauth.connectMailbox(req);
    if (!result.ok) return result;
    if (mailbox === undefined || tokens === undefined || tokens.refreshToken === undefined) {
      return { ok: false, code: 'exchange-failed', message: 'The sign-in finished, but the provider did not let the app stay signed in. Try again and accept every step.' };
    }
    try {
      // The secret first, then settings: the host reads settings and asks for the credential straight away.
      await mailboxSecrets.store(mailbox, {
        kind: 'oauth',
        provider: oauthProviderOf(req.provider),
        refreshToken: tokens.refreshToken,
        accessToken: tokens.accessToken,
        expiresAt: tokens.expiresAt,
        scopes: tokens.scopes,
      });
      await saveMailbox(mailbox);
    } catch {
      return { ok: false, code: 'vault-unavailable', message: VAULT_OFF };
    }
    return result;
  });
  handle(IPC.mailCancelOAuth, () => {
    oauth.cancel();
  });
  handle(IPC.mailSetOAuthClient, async (payload) => {
    const { provider, clientId, clientSecret } = MailSetOAuthClientReq.parse(payload);
    const id = oauthProviderOf(provider);
    // An empty secret removes the saved one; no secret at all leaves it alone.
    if (clientSecret === '') await vault.deleteScopedSecret('oauthclient', id);
    else if (clientSecret !== undefined) await vault.setScopedSecret('oauthclient', id, clientSecret, oauthClientBinding(id));
    await store.update((current) => {
      const saved = current.integrations.oauth;
      const next =
        id === 'google'
          ? { ...saved, google: { ...saved.google, clientId: clientId === '' ? undefined : clientId } }
          : { ...saved, microsoft: { ...saved.microsoft, clientId: clientId === '' ? undefined : clientId } };
      return { ...current, integrations: { ...current.integrations, oauth: next } };
    });
  });
  // A boolean only: there is no channel that returns the secret.
  handle(IPC.mailHasOAuthClientSecret, (payload) => {
    const id = oauthProviderOf(MailOAuthProviderReq.parse(payload).provider);
    return vault.hasScopedSecret('oauthclient', id, oauthClientBinding(id));
  });
  // Whether this copy of the app came with a registration, per provider. The ids themselves never reach the page.
  handle(IPC.mailBuiltinOAuthClients, () => {
    const available = oauth.builtinAvailable();
    return { gmail: available.google, microsoft: available.microsoft };
  });
  // Started by the owner on the mailbox form. Asks the address's own domain and nobody else; see autodetect.ts.
  const lookUpMail = mailAutodetect ?? ((address: string) => autodetectMail(address, { resolveSrv: systemSrvResolver(), fetch: createGuardedFetch({ allowLoopback: false }) }));
  handle(IPC.mailAutodetect, async (payload): Promise<MailAutodetectResult> => {
    const parsed = MailAutodetectReq.safeParse(payload);
    if (!parsed.success) return { suggestions: [], asked: [] };
    const domain = domainOfAddress(parsed.data.address) ?? '';
    const result = await lookUpMail(parsed.data.address.toLowerCase()).catch((): MailAutodetectResult => ({ suggestions: [], asked: [] }));
    // The domain and what was found, never the address: who looked up which mail host is part of the record.
    await audit
      .append({ kind: 'mail', action: 'autodetect', status: result.suggestions.some((entry) => entry.source === 'srv' || entry.source === 'autoconfig') ? 'found' : 'nothing-published', resource: `domain ${domain}`, detail: `asked: ${result.asked.length}; offered: ${result.suggestions.map((entry) => entry.source).join(', ') || 'nothing'}` })
      .catch(() => undefined);
    return result;
  });
  handle(IPC.mailConnectImap, async (payload): Promise<MailConnectResult> => {
    const parsed = MailConnectImapReq.safeParse(payload);
    if (!parsed.success) return { ok: false, code: 'invalid', message: 'Some of the mailbox details are missing or not in the expected form. Check the addresses and ports.' };
    const { label, address, imap, password, features } = parsed.data;
    if (!(await vault.available())) return { ok: false, code: 'vault-unavailable', message: VAULT_OFF };
    const mailbox = MailboxConfig.parse({ id: mailboxIdFor('imap', address), label, provider: 'imap', address: address.toLowerCase(), imap, features });
    // Checked against the real server before anything is stored, so a mistyped password never replaces a working one.
    const check = (await supervisor.rpc({ method: 'mail.verifyImap', mailbox, secret: password })) as MailConnectResult;
    if (!check.ok) return check;
    try {
      await mailboxSecrets.store(mailbox, { kind: 'password', username: imap.username, password });
    } catch {
      return { ok: false, code: 'vault-unavailable', message: VAULT_OFF };
    }
    await saveMailbox(mailbox);
    return { ok: true, mailboxId: mailbox.id };
  });
  handle(IPC.mailCheckDav, async (payload, event): Promise<DavCheckResult> => {
    const parsed = MailCheckDavReq.safeParse(payload);
    if (!parsed.success) return { ok: false, message: 'An address has to start with https:// and may hold no user name, password or question mark.' };
    return davSetup.check(parsed.data, async ({ address, hosts }) => {
      // The system's own box: the page can neither draw it nor answer it, and the host it names is the one the
      // password goes to.
      const options: MessageBoxOptions = {
        type: 'question',
        buttons: ["Don't send it", 'Use this password there'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: 'Use the password of this mailbox?',
        message: `The password of ${address} will be sent to ${hosts.join(' and ')}.`,
        detail: 'Say yes only if that is where your calendar and contacts are. Whoever runs that address gets the password. You can also enter a separate password for calendar and contacts.',
      };
      const win = BrowserWindow.fromWebContents(event.sender);
      const answer = win === null ? await dialog.showMessageBox(options) : await dialog.showMessageBox(win, options);
      return answer.response === 1;
    });
  });
  handle(IPC.mailSaveDav, (payload) => davSetup.save(MailSaveDavReq.parse(payload)));
  handle(IPC.mailRemoveDav, (payload) => davSetup.remove(MailboxIdReq.parse(payload).mailboxId));
  handle(IPC.mailDisconnect, async (payload) => {
    const { mailboxId, purge } = MailDisconnectReq.parse(payload);
    const current = store.get();
    const mailbox = current.mail.mailboxes.find((entry) => entry.id === mailboxId);
    // In this order: stop the fetching (and delete the local copy when asked), then forget the sign-in
    // (withdrawing it at the provider where that exists), and only then drop the mailbox from settings.
    await supervisor.rpc({ method: 'mail.forget', mailboxId, purge }).catch(() => undefined);
    await mailboxSecrets.remove(mailboxId, { revoke: true, ...(mailbox !== undefined ? { mailbox } : {}) });
    if (mailbox !== undefined) {
      // Grants live with the mailbox and go with it; the rules that named it are dropped when settings are saved.
      await store.update((latest) => ({ ...latest, mail: { ...latest.mail, mailboxes: latest.mail.mailboxes.filter((entry) => entry.id !== mailboxId) } }));
    }
  });
  handle(IPC.mailSyncNow, async (payload) => {
    await supervisor.rpc({ method: 'mail.syncNow', mailboxId: MailboxIdReq.parse(payload).mailboxId });
  });
  handle(IPC.mailPurge, async (payload) => {
    await supervisor.rpc({ method: 'mail.purge', mailboxId: MailboxIdReq.parse(payload).mailboxId });
  });
  handle(IPC.mailListMessages, (payload) => {
    const { mailboxId, text, withheldOnly, limit } = MailListReq.parse(payload);
    return supervisor.rpc({
      method: 'mail.listMessages',
      query: { mailboxId, limit, ...(text !== undefined ? { text } : {}), ...(withheldOnly !== undefined ? { withheldOnly } : {}) },
    });
  });
  handle(IPC.mailReadMessage, (payload) => supervisor.rpc({ method: 'mail.readMessage', ...MailMessageReq.parse(payload) }));
  // The owner's own decision, made on the Mail page; the mail service records it in the activity log.
  handle(IPC.mailReleaseHeld, (payload) => supervisor.rpc({ method: 'mail.releaseHeld', ...MailMessageReq.parse(payload) }));
  handle(IPC.mailListDrafts, () => supervisor.rpc({ method: 'mail.listDrafts' }));
  handle(IPC.mailSaveDraft, (payload) => supervisor.rpc({ method: 'mail.saveDraft', edit: MailSaveDraftReq.parse(payload).edit }));
  handle(IPC.mailDiscardDraft, async (payload) => {
    await supervisor.rpc({ method: 'mail.discardDraft', id: MailDraftIdReq.parse(payload).id });
  });
  // Asks; it does not send. The host puts the draft through the same approval a bot's send goes through.
  handle(IPC.mailRequestSend, (payload) => supervisor.rpc({ method: 'mail.requestSend', draftId: MailDraftIdReq.parse(payload).id }));
  handle(IPC.mailPreviewAttachment, (payload) => supervisor.rpc({ method: 'mail.previewAttachment', ...MailAttachmentReq.parse(payload) }));
  handle(IPC.mailReleaseAttachment, (payload) => supervisor.rpc({ method: 'mail.releaseAttachment', ...MailReleaseAttachmentReq.parse(payload) }));

  // ----- Attachments --------------------------------------------------------

  /** The owner's size limit, checked before a single byte is stored or parsed. Null when the file is within it. */
  const tooLarge = (bytes: Uint8Array): string | null => tooLargeMessage(store.get(), bytes.byteLength);
  const parse = async (mode: 'extract' | 'preview', payload: unknown): Promise<ParserReply> => {
    const { name, bytes } = AttachmentBytesReq.parse(payload);
    const refusal = tooLarge(bytes);
    if (refusal !== null) return { ok: false, reason: 'too-large', message: refusal };
    const { sha256 } = await parser.putBytes(bytes);
    return parser.run({ mode, sha256, declaredName: name });
  };
  // The size shown in a document's header is counted here, by the one estimator; the parser has none and the page must not guess.
  handle(IPC.attachmentsExtract, async (payload) => withTokenEstimate((await parse('extract', payload)) as ExtractionResult));
  handle(IPC.attachmentsPreview, async (payload) => (await parse('preview', payload)) as PreviewResult);
  handle(IPC.attachmentsPreviewWorkspaceFile, (payload) =>
    supervisor.rpc({ method: 'attachments.previewWorkspaceFile', ...PreviewWorkspaceFileReq.parse(payload) }),
  );
  handle(IPC.attachmentsPrepareImage, async (payload): Promise<PrepareImageResult> => {
    const { bytes } = AttachmentBytesReq.parse(payload);
    const refusal = tooLarge(bytes);
    if (refusal !== null) return { ok: false, message: refusal };
    const prepared = await images.prepare({ bytes }, { maxEdge: IMAGE_MAX_EDGE, maxBytes: IMAGE_MAX_BYTES });
    return prepared.ok
      ? { ok: true, image: { mediaType: prepared.mediaType, data: prepared.dataBase64 } }
      : { ok: false, message: 'This picture could not be prepared, so it was not attached.' };
  });

  // ----- Connectors ---------------------------------------------------------

  handle(IPC.connectorsSetSecret, async (payload) => {
    const { connectorId, botId, input } = ConnectorSetSecretReq.parse(payload);
    await connectorSecrets.set(connectorId, botId, input, store.get());
  });
  handle(IPC.connectorsHasSecret, (payload) => {
    const { connectorId, botId } = ConnectorBotReq.parse(payload);
    return connectorSecrets.has(connectorId, botId, store.get());
  });
  handle(IPC.connectorsRemoveSecret, async (payload) => {
    const { connectorId, botId } = ConnectorBotReq.parse(payload);
    await connectorSecrets.remove(connectorId, botId);
  });
  handle(IPC.connectorsConnectOAuth, async (payload): Promise<OkMessage> => {
    const { connectorId, botId } = ConnectorBotReq.parse(payload);
    const connector = store.get().connectors.find((entry) => entry.id === connectorId);
    if (connector === undefined || connector.kind !== 'http-api' || connector.auth.type !== 'oauth2') {
      return { ok: false, message: 'This connector is not set up to sign in. Save it with its sign-in addresses first.' };
    }
    const { authorizationUrl, tokenUrl, clientId, scopes, clientAuth } = connector.auth;
    let clientSecret: string | null = null;
    if (clientAuth !== 'none') {
      // Read for this one sign-in, and only while the connector is still the registration the secret was saved for.
      const binding = connectorOAuthClientBinding(store.get(), connectorId);
      clientSecret = binding === null ? null : await vault.getScopedSecret('connectoroauth', connectorId, binding).catch(() => null);
      if (clientSecret === null || clientSecret === '') return { ok: false, message: 'This sign-in needs the client secret of your own app registration. Enter it on the connection first, then sign in.' };
    }
    const tokens = await oauth.runFlow({ authUrl: authorizationUrl, tokenUrl, clientId, scopes, clientAuth, ...(clientSecret !== null ? { clientSecret } : {}) });
    if ('error' in tokens) return { ok: false, message: tokens.error };
    try {
      await connectorSecrets.storeOAuth(connectorId, botId, tokens);
    } catch {
      return { ok: false, message: 'The sign-in worked, but it could not be saved on this computer.' };
    }
    return { ok: true };
  });
  handle(IPC.connectorsSheetsSignIn, (payload): Promise<OkMessage> => googleSheets.signIn(ConnectorIdReq.parse(payload).connectorId));
  handle(IPC.connectorsSheetsSignOut, (payload) => googleSheets.signOut(ConnectorIdReq.parse(payload).connectorId));
  handle(IPC.connectorsSheetsLookUp, (payload): Promise<SheetLookUp> => {
    const { connectorId, link } = SheetLookUpReq.parse(payload);
    return googleSheets.lookUp(connectorId, link);
  });
  handle(IPC.connectorsSheetsLetAddRows, (payload): Promise<OkMessage> => {
    const { connectorId, spreadsheetId, on } = SheetLetAddRowsReq.parse(payload);
    return googleSheets.letAddRows(connectorId, spreadsheetId, on);
  });
  handle(IPC.connectorsQuickbooksSignIn, (payload): Promise<OkMessage> => quickbooks.signIn(ConnectorIdReq.parse(payload).connectorId));
  handle(IPC.connectorsQuickbooksSignInEnds, (payload): Promise<OkMessage | null> => quickbooks.signInEnds(ConnectorIdReq.parse(payload).connectorId));
  handle(IPC.connectorsQuickbooksPaste, (payload): OkMessage => {
    const { connectorId, address } = QuickbooksPasteReq.parse(payload);
    return quickbooks.paste(connectorId, address);
  });
  handle(IPC.connectorsQuickbooksCancel, (payload): void => quickbooks.cancel(ConnectorIdReq.parse(payload).connectorId));
  handle(IPC.connectorsQuickbooksSignOut, (payload): Promise<QuickbooksSignOutResult> => quickbooks.signOut(ConnectorIdReq.parse(payload).connectorId));
  handle(IPC.connectorsQuickbooksStatus, (payload): Promise<QuickbooksStatus> => quickbooks.status(ConnectorIdReq.parse(payload).connectorId));
  /**
   * The system's own file dialog, shown by the main process. For an API
   * description or a key the text is read here and handed back (the page
   * passes a key straight on to `setSecret`); a database file is only named.
   */
  handle(IPC.connectorsPickFile, async (payload, event): Promise<PickedFile | null> => {
    const { purpose } = ConnectorPickFileReq.parse(payload);
    let path = pickFileOverride ?? null;
    if (path === null) {
      const options: OpenDialogOptions = { title: PICK_FILE[purpose].title, filters: PICK_FILE[purpose].filters, properties: ['openFile'] };
      const win = BrowserWindow.fromWebContents(event.sender);
      const result = win === null ? await dialog.showOpenDialog(options) : await dialog.showOpenDialog(win, options);
      path = result.canceled ? null : (result.filePaths[0] ?? null);
    }
    if (path === null) return null;
    if (purpose === 'sqlite') return { path };
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_PICKED_TEXT_BYTES) throw new Error('This file is too large to be an API description or a key (the limit is 2 MB).');
    return { path, text: await readFile(path, 'utf8') };
  });
  handle(IPC.connectorsImportOpenApi, (payload) => supervisor.rpc({ method: 'connectors.importOpenApi', text: OpenApiImportReq.parse(payload).text }));
  handle(IPC.connectorsTestCall, (payload) => supervisor.rpc({ method: 'connectors.testCall', req: ConnectorTestCallReq.parse(payload) }));
  handle(IPC.connectorsVerify, async (payload): Promise<unknown> => {
    const req = ConnectorBotReq.parse(payload);
    // Known here only: why a service gave no token for the id and secret, and what the token may do.
    const token = await connectorSecrets.checkToken(req.connectorId, req.botId);
    if (token !== null && 'problem' in token) return { ok: false, message: TOKEN_REFUSED[token.problem] };
    const result = (await supervisor.rpc({ method: 'connectors.verify', ...req })) as ConnectorVerifyResult;
    const connector = store.get().connectors.find((entry) => entry.id === req.connectorId);
    if (token?.scopes === undefined || connector?.kind !== 'http-api' || connector.preset === undefined) return result;
    const missing = missingScopes(shopPreset(connector.preset), connector.operations, token.scopes);
    return missing.length === 0 ? result : { ...result, message: `${result.message} The key still lacks these rights, and what they cover will not work: ${missing.join(', ')}. Add them to the app and approve them in the shop, then check again.` };
  });
  handle(IPC.connectorsDbSchema, (payload) => supervisor.rpc({ method: 'connectors.dbSchema', ...ConnectorBotReq.parse(payload) }));
  handle(IPC.connectorsProbeHostKey, (payload) => supervisor.rpc({ method: 'connectors.probeHostKey', ...ProbeHostKeyReq.parse(payload) }));
}

/**
 * The team board, the model runner, the browser windows, search, add-on
 * servers and packages, skills, folder trust, the importer and webhooks.
 * As everywhere: a key or a secret goes in and no channel returns one;
 * reviewing a skill, trusting a folder and installing a package are answered
 * here, in the main process, and only for a call from the app's own window.
 */
function registerFleetIpc(deps: IpcDeps, pickFolder: (purpose: PickFolderPurpose, event: IpcMainInvokeEvent) => Promise<string | null>): void {
  const { store, vault, supervisor, browser, skills, trust, plugins, importer, webhooks, pickFileOverride } = deps;

  // ----- The model runner ---------------------------------------------------

  handle(IPC.runtimeStatus, async () => {
    try {
      return await supervisor.rpc({ method: 'runtime.status' });
    } catch {
      return runtimeNotSetUp();
    }
  });
  handle(IPC.runtimeHardware, () => supervisor.rpc({ method: 'runtime.hardware' }));
  handle(IPC.runtimeCatalogue, () => supervisor.rpc({ method: 'runtime.catalogue' }));
  /** The system's own file dialog. The page gets back what the owner picked there and cannot name a file itself. */
  const pickFile = async (title: string, filters: { name: string; extensions: string[] }[], event: IpcMainInvokeEvent): Promise<string | null> => {
    if (pickFileOverride !== undefined) return pickFileOverride;
    const options: OpenDialogOptions = { title, filters, properties: ['openFile'] };
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = win === null ? await dialog.showOpenDialog(options) : await dialog.showOpenDialog(win, options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  };
  handle(IPC.runtimePickBinary, (_payload, event) => pickFile('Choose the llama-server program', [{ name: 'All files', extensions: ['*'] }], event));
  // One of the owner's own coding programs. The page gets the path the owner picked and cannot make one up here;
  // every run of that program still shows the exact file and asks.
  handle(IPC.enginesPickBinary, (payload, event) => pickFile(`Choose the ${ENGINE_LABELS[EngineIdReq.parse(payload).engine]} program`, [{ name: 'All files', extensions: ['*'] }], event));
  handle(IPC.connectorsSetOAuthClientSecret, async (payload) => {
    const { connectorId, value } = ConnectorOAuthSecretReq.parse(payload);
    if (value === '') {
      await vault.deleteScopedSecret('connectoroauth', connectorId);
      return;
    }
    if (value.length < 8) throw new Error('That is too short to be a client secret. Copy it whole from your app registration.');
    // Bound to the registration as it is saved now: its client id, its token address and how the secret is presented.
    const binding = connectorOAuthClientBinding(store.get(), connectorId);
    if (binding === null) throw new Error('Save this connection with its sign-in details first, then enter the client secret.');
    await vault.setScopedSecret('connectoroauth', connectorId, value, binding);
  });
  // A boolean only, and it answers "would this secret be used": one saved for another registration reads as missing.
  handle(IPC.connectorsHasOAuthClientSecret, (payload) => {
    const { connectorId } = ConnectorIdReq.parse(payload);
    const binding = connectorOAuthClientBinding(store.get(), connectorId);
    return binding === null ? false : vault.hasScopedSecret('connectoroauth', connectorId, binding);
  });
  handle(IPC.mailListFolders, async (payload) => {
    const { mailboxId } = MailboxIdReq.parse(payload);
    try {
      return await supervisor.rpc({ method: 'mail.listFolders', mailboxId });
    } catch {
      return [];
    }
  });
  handle(IPC.runtimePickModel, (_payload, event) => pickFile('Choose the model file', [{ name: 'Model files', extensions: ['gguf'] }, { name: 'All files', extensions: ['*'] }], event));
  handle(IPC.runtimeInstall, (payload) => supervisor.rpc({ method: 'runtime.install', req: RuntimeInstallReq.parse(payload) }));
  handle(IPC.runtimeCancelInstall, async () => {
    await supervisor.rpc({ method: 'runtime.cancelInstall' });
  });
  handle(IPC.runtimeStart, () => supervisor.rpc({ method: 'runtime.start' }));
  handle(IPC.runtimeStop, () => supervisor.rpc({ method: 'runtime.stop' }));
  handle(IPC.runtimeRemove, () => supervisor.rpc({ method: 'runtime.remove' }));

  // ----- What the app counted and recorded ----------------------------------

  const listOr = async (call: Parameters<AgentHostSupervisor['rpc']>[0]): Promise<unknown> => {
    try {
      return await supervisor.rpc(call);
    } catch {
      return [];
    }
  };
  handle(IPC.insightsRepairCounts, () => listOr({ method: 'insights.repairCounts' }));
  handle(IPC.insightsFriction, async (payload) => {
    const { days } = FrictionReq.parse(payload);
    try {
      return await supervisor.rpc({ method: 'friction.report', days });
    } catch {
      return emptyFrictionReport(new Date(Date.now() - days * 86_400_000).toISOString());
    }
  });
  handle(IPC.insightsReadiness, () => listOr({ method: 'insights.readiness' }));
  handle(IPC.tracesList, (payload) => supervisor.rpc({ method: 'traces.list', limit: TraceListReq.parse(payload).limit }));
  handle(IPC.tracesRead, (payload) => supervisor.rpc({ method: 'traces.read', traceId: TraceReadReq.parse(payload).traceId }));

  // ----- The team -----------------------------------------------------------

  handle(IPC.fleetBoard, async () => {
    try {
      return await supervisor.rpc({ method: 'fleet.board' });
    } catch {
      return emptyBoard();
    }
  });
  handle(IPC.fleetStartTask, (payload) => supervisor.rpc({ method: 'fleet.startTask', req: FleetTaskRequest.parse(payload) }));
  handle(IPC.fleetStopTask, (payload) => supervisor.rpc({ method: 'fleet.stopTask', id: FleetTaskIdReq.parse(payload).id }));
  handle(IPC.fleetDismissInbox, async (payload) => {
    await supervisor.rpc({ method: 'fleet.dismissInbox', id: FleetTaskIdReq.parse(payload).id });
  });

  // ----- The bots' browser windows ------------------------------------------

  handle(IPC.browserStatus, () => browser.status());
  handle(IPC.browserShow, (payload) => browser.show(BotIdReq.parse(payload).botId));
  handle(IPC.browserHide, (payload) => {
    browser.hide(BotIdReq.parse(payload).botId);
  });
  handle(IPC.browserClose, (payload) => {
    browser.close(BotIdReq.parse(payload).botId);
  });

  // ----- Search, and the keys of search providers and add-on servers --------

  handle(IPC.searchTest, (payload) => supervisor.rpc({ method: 'search.test', providerId: SearchProviderIdReq.parse(payload).providerId }));
  handle(IPC.serviceSecretsSet, async (payload) => {
    const { kind, id, value } = ServiceSecretSetReq.parse(payload);
    // Bound to where the provider or server points right now; the key is not released once that changes.
    const binding = serviceBinding(store.get(), kind, id);
    if (binding === null) throw new Error('Save this entry with its address first, then add its key.');
    await vault.setScopedSecret(kind, id, value, binding);
  });
  // A boolean only, and it answers "would this key be used": one saved for another address reads as missing.
  handle(IPC.serviceSecretsHas, (payload) => {
    const { kind, id } = ServiceSecretReq.parse(payload);
    const binding = serviceBinding(store.get(), kind, id);
    return binding === null ? false : vault.hasScopedSecret(kind, id, binding);
  });
  handle(IPC.serviceSecretsRemove, async (payload) => {
    const { kind, id } = ServiceSecretReq.parse(payload);
    await vault.deleteScopedSecret(kind, id);
  });

  // ----- Add-on servers and packages ----------------------------------------

  handle(IPC.mcpStatus, () => listOr({ method: 'mcp.status' }));
  handle(IPC.mcpReconnect, (payload) => supervisor.rpc({ method: 'mcp.reconnect', id: McpServerIdReq.parse(payload).id }));
  handle(IPC.pluginsList, () => plugins.list());
  handle(IPC.pluginsPickAndPreview, async (_payload, event) => {
    const folder = await pickFolder('plugin', event);
    return folder === null ? null : plugins.preview(folder);
  });
  // The page names a preview main is holding. It cannot name a folder, and it cannot change what was previewed.
  handle(IPC.pluginsInstall, (payload) => plugins.install(PluginPreviewIdReq.parse(payload).previewId));
  handle(IPC.pluginsSetEnabled, (payload) => {
    const { name, on } = PluginEnableReq.parse(payload);
    return plugins.setEnabled(name, on);
  });
  handle(IPC.pluginsRemove, async (payload) => {
    await plugins.remove(PluginNameReq.parse(payload).name);
  });

  // ----- Skills and folder trust --------------------------------------------

  handle(IPC.skillsList, () => skills.list());
  handle(IPC.skillsPickAndInstall, async (_payload, event) => {
    const folder = await pickFolder('skill', event);
    // Copied in and kept apart: nothing a skill says about itself makes it reviewed.
    return folder === null ? null : skills.installFromFolder(folder, 'file', folder);
  });
  handle(IPC.skillsReview, (payload) => skills.review(SkillNameReq.parse(payload).name));
  handle(IPC.skillsApprove, (payload) => skills.approve(SkillNameReq.parse(payload).name));
  handle(IPC.skillsBlock, async (payload) => {
    await skills.block(SkillNameReq.parse(payload).name);
  });
  handle(IPC.skillsRemove, async (payload) => {
    await skills.remove(SkillNameReq.parse(payload).name);
  });
  handle(IPC.skillsProposals, () => skills.proposals());
  handle(IPC.skillsApplyProposal, (payload) => skills.applyProposal(SkillProposalIdReq.parse(payload).id));
  handle(IPC.skillsRejectProposal, async (payload) => {
    await skills.rejectProposal(SkillProposalIdReq.parse(payload).id);
  });
  handle(IPC.trustPending, () => trust.pending());
  handle(IPC.trustDecide, (payload) => {
    // The page names a question main is already holding and an answer. It cannot supply the folder's content.
    const { folder, digest, choice } = TrustDecideReq.parse(payload);
    return trust.decide(folder, digest, choice);
  });
  handle(IPC.trustList, () => trust.list());
  handle(IPC.trustRevoke, async (payload) => {
    await trust.revoke(TrustFolderReq.parse(payload).folder);
  });

  // ----- Bringing a setup over, and taking a bot along ----------------------

  handle(IPC.importerDetect, () => importer.detect());
  handle(IPC.importerPreview, (payload) => {
    const { kind, sourceId } = ImportKindReq.parse(payload);
    return importer.preview(kind, sourceId);
  });
  // The owner chooses the folder in the system's own window; the page is told what was found there, never asked for a path.
  handle(IPC.importerChooseFolder, async (payload, event): Promise<ImportChooseResult> => {
    const { kind } = ImportKindReq.parse(payload);
    const folder = await pickFolder('import-source', event);
    if (folder === null) return { ok: false, reason: 'cancelled' };
    return importer.previewFolder(kind, folder);
  });
  handle(IPC.importerApply, (payload) => importer.apply(ImportApplyReq.parse(payload)));
  handle(IPC.importerExportBot, async (payload, event): Promise<ExportBotResult> => {
    const { botId } = BotIdReq.parse(payload);
    const folder = await pickFolder('import-export', event);
    if (folder === null) return { ok: false };
    return importer.exportBot(botId, folder);
  });

  registerPowerIpc(deps);

  // ----- Webhooks -----------------------------------------------------------

  handle(IPC.webhooksStatus, () => webhooks.status());
  handle(IPC.webhooksNewSecret, async (payload): Promise<{ ok: boolean }> => {
    const { routineId } = WebhookRoutineReq.parse(payload);
    try {
      // Made here and handed to the owner through the clipboard, to paste into the program that will call the
      // hook. It is never returned to the page, which could otherwise be made to read it out.
      const value = randomBytes(32).toString('base64url');
      await vault.setScopedSecret('webhook', routineId, value, webhookBinding(routineId));
      clipboard.writeText(value);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });
  handle(IPC.webhooksSetSecret, async (payload) => {
    const { routineId, value } = WebhookSetSecretReq.parse(payload);
    await vault.setScopedSecret('webhook', routineId, value, webhookBinding(routineId));
  });
  // A boolean only: there is no channel that returns the secret.
  handle(IPC.webhooksHasSecret, (payload) => {
    const { routineId } = WebhookRoutineReq.parse(payload);
    return vault.hasScopedSecret('webhook', routineId, webhookBinding(routineId));
  });
}

/**
 * Phase 3: reviews, engines, workflows, desktop control, voice, the relay,
 * sign-ins and the file panel. Every payload is parsed before anything is
 * done with it. Nothing here returns a token, a key or a recording that was
 * not just handed in by the page itself; an approval is never decided here.
 */
function registerPowerIpc({ supervisor, desktop, signIn, mcpAuth, relay, quickEntryProblem }: IpcDeps): void {
  // ----- Changes waiting for the owner --------------------------------------

  handle(IPC.reviewStatus, async (payload): Promise<ReviewAvailability> => {
    const botId = ReviewStatusReq.parse(payload ?? {}).botId;
    try {
      return (await supervisor.rpc({ method: 'review.status', ...(botId !== undefined ? { botId } : {}) })) as ReviewAvailability;
    } catch {
      return { git: false, reason: 'The app is still starting. Try again in a moment.' };
    }
  });
  handle(IPC.reviewList, async () => {
    try {
      return await supervisor.rpc({ method: 'review.list' });
    } catch {
      return [];
    }
  });
  handle(IPC.reviewRead, (payload) => supervisor.rpc({ method: 'review.read', id: ReviewIdReq.parse(payload).id }));
  // The page names a review the host already holds and says yes or no per file. It supplies no content, and this
  // channel is reached only from the app's own window: nothing a bot, a file or a message says can land a change.
  handle(IPC.reviewDecide, (payload) => {
    const { id, decisions } = ReviewDecideReq.parse(payload);
    return supervisor.rpc({ method: 'review.decide', id, decisions });
  });
  handle(IPC.reviewDiscard, async (payload) => {
    await supervisor.rpc({ method: 'review.discard', id: ReviewIdReq.parse(payload).id });
  });

  // ----- The owner's own coding programs ------------------------------------

  const engineRows = async (method: 'engines.status' | 'engines.detect'): Promise<unknown> => {
    try {
      return await supervisor.rpc({ method });
    } catch {
      return [];
    }
  };
  handle(IPC.enginesStatus, () => engineRows('engines.status'));
  handle(IPC.enginesDetect, () => engineRows('engines.detect'));

  // ----- Workflows ----------------------------------------------------------

  handle(IPC.flowsRuns, async () => {
    try {
      return await supervisor.rpc({ method: 'flows.runs' });
    } catch {
      return [];
    }
  });
  handle(IPC.flowsRead, (payload) => supervisor.rpc({ method: 'flows.read', runId: FlowRunReq.parse(payload).runId }));
  handle(IPC.flowsEstimate, (payload) => {
    const { flowId, input } = FlowStartReq.parse(payload);
    return supervisor.rpc({ method: 'flows.estimate', flowId, ...(input !== undefined ? { input } : {}) });
  });
  handle(IPC.flowsStart, (payload) => {
    const { flowId, input } = FlowStartReq.parse(payload);
    return supervisor.rpc({ method: 'flows.start', flowId, ...(input !== undefined ? { input } : {}) });
  });
  handle(IPC.flowsStop, (payload) => supervisor.rpc({ method: 'flows.stop', runId: FlowRunReq.parse(payload).runId }));
  handle(IPC.flowsResume, (payload) => supervisor.rpc({ method: 'flows.resume', runId: FlowRunReq.parse(payload).runId }));

  // ----- Goals ---------------------------------------------------------------
  // The page only names a goal or a task and what the owner typed; whether a lead exists, what it may hand
  // out and to whom is decided in the agent host from the settings, never from here.
  handle(IPC.goalsList, async () => {
    try {
      return await supervisor.rpc({ method: 'goals.list' });
    } catch {
      return [];
    }
  });
  handle(IPC.goalsStart, (payload) => supervisor.rpc({ method: 'goals.start', req: GoalStartRequest.parse(payload) }));
  handle(IPC.goalsStop, (payload) => supervisor.rpc({ method: 'goals.stop', id: GoalIdReq.parse(payload).id }));
  handle(IPC.goalsStopTask, (payload) => {
    const { id, taskId } = GoalTaskIdReq.parse(payload);
    return supervisor.rpc({ method: 'goals.stopTask', id, taskId });
  });
  handle(IPC.goalsResume, (payload) => supervisor.rpc({ method: 'goals.resume', id: GoalIdReq.parse(payload).id }));
  handle(IPC.goalsDismiss, (payload) => supervisor.rpc({ method: 'goals.dismiss', id: GoalIdReq.parse(payload).id }));

  // ----- Apps on the owner's screen -----------------------------------------

  handle(IPC.desktopStatus, () => desktop.status());

  // ----- Voice --------------------------------------------------------------

  handle(IPC.voiceStatus, async (): Promise<VoiceStatus> => {
    // The quick-entry key belongs to this process; its state is added here, whatever the host answers.
    const problem = quickEntryProblem?.();
    const quick = problem === undefined ? {} : { quickEntryProblem: problem };
    try {
      return { ...((await supervisor.rpc({ method: 'voice.status' })) as VoiceStatus), ...quick };
    } catch {
      return { stt: false, tts: false, micAllowed: false, ...quick };
    }
  });
  // The recording crosses this process on its way to the host and is kept nowhere.
  handle(IPC.voiceTranscribe, (payload) => {
    const { mime, bytes } = VoiceTranscribeReq.parse(payload);
    return supervisor.rpc({ method: 'voice.transcribe', mime, bytes });
  });
  handle(IPC.voiceSpeak, (payload) => {
    const { text, part } = VoiceSpeakReq.parse(payload);
    return supervisor.rpc({ method: 'voice.speak', text, ...(part !== undefined ? { part } : {}) });
  });
  handle(IPC.voiceTest, (payload) => supervisor.rpc({ method: 'voice.test', kind: VoiceTestReq.parse(payload).kind }));

  // ----- The relay ----------------------------------------------------------

  handle(IPC.relayStatus, () => relay.status());
  handle(IPC.relayStartPairing, () => relay.startPairing());
  handle(IPC.relayConfirmPairing, (payload) => relay.confirmPairing(RelaySasReq.parse(payload).sas));
  handle(IPC.relayCancelPairing, () => {
    relay.cancelPairing();
  });
  handle(IPC.relayUnpair, async (payload) => {
    await relay.unpair(RelayPeerReq.parse(payload).peerId);
  });
  handle(IPC.relaySetLicence, (payload) => relay.setLicence(RelayLicenceReq.parse(payload).text));
  handle(IPC.relayPlanLines, () => relay.planLines());

  // ----- Sign-ins: a status and an outcome come back, never a token ----------

  handle(IPC.signInStatus, (payload) => signIn.status(SignInRouteReq.parse(payload).route));
  handle(IPC.signInStart, (payload) => signIn.start(SignInRouteReq.parse(payload).route));
  handle(IPC.signInCancel, () => {
    signIn.cancel();
  });
  handle(IPC.signInSignOut, async (payload) => {
    await signIn.signOut(SignInRouteReq.parse(payload).route);
  });
  handle(IPC.mcpSignIn, (payload) => mcpAuth.signIn(McpServerIdReq.parse(payload).id));
  handle(IPC.mcpSignOut, async (payload) => {
    await mcpAuth.signOut(McpServerIdReq.parse(payload).id);
  });
  handle(IPC.mcpCancelSignIn, () => {
    mcpAuth.cancel();
  });
  handle(IPC.mcpAuthStatus, (payload) => mcpAuth.status(McpServerIdReq.parse(payload).id));

  // ----- The file panel beside a chat ---------------------------------------

  handle(IPC.filesReadText, (payload) => supervisor.rpc({ method: 'files.readText', ...FileReadTextReq.parse(payload) }));
  handle(IPC.filesRevisions, async (payload) => {
    const req = FileTextReq.parse(payload);
    try {
      return await supervisor.rpc({ method: 'files.revisions', ...req });
    } catch {
      return [];
    }
  });
  handle(IPC.filesRevisionText, (payload) => supervisor.rpc({ method: 'files.revisionText', ...FileRevisionReq.parse(payload) }));
  handle(IPC.filesRestoreRevision, (payload) => supervisor.rpc({ method: 'files.restoreRevision', ...FileRevisionReq.parse(payload) }));
  handle(IPC.filesSaveText, (payload) => supervisor.rpc({ method: 'files.saveText', ...FileSaveTextReq.parse(payload) }));
  handle(IPC.filesSaveReply, (payload) => supervisor.rpc({ method: 'files.saveReply', ...FileSaveReplyReq.parse(payload) }));
}
