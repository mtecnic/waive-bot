import { z } from 'zod';
import { ApprovalChoice, type ApprovalDecision, ApprovalKind, ApprovalRequestInput, ApprovalToken } from './approvals';
import type { ApprovalAnsweredElsewhere, ApprovalItem, Grant } from './approvals';
import type { LearnedNotice, LearnedRule } from './learnedTrust';
import { ModelDownloadStatus, StartModelDownloadReq } from './modelOffers';
import type { StartModelDownloadResult } from './modelOffers';
import { ParserJob, Sha256Hex } from './attachments';
import type { ExtractionResult, ParserReply, PreviewResult } from './attachments';
import { AuditInput, type AuditListReq } from './audit';
import type { AuditEntry, AuditVerifyResult } from './audit';
import { BROKER_MAX_BODY_BYTES, BROKER_MAX_HEADERS, BROKER_MAX_URL_CHARS } from './broker';
import type { BrokerErrorKind } from './broker';
import { BrowserCommand } from './browser';
import type { CanvasReadResult, CanvasSaveResult, FileRevision } from './canvas';
import { DavAddress, MAX_DAV_COLLECTIONS } from './dav';
import type { DavCheckResult } from './dav';
import { DesktopCommand } from './desktop';
import type { DesktopResult, DesktopStatus } from './desktop';
import { EngineId } from './engines';
import type { EngineStatus } from './engines';
import { FlowId } from './flows';
import { GoalStartRequest } from './goals';
import type { Goal, GoalActionResult, GoalStartResult } from './goals';
import type { FlowEstimate, FlowRun, FlowRunSummary, FlowStartResult } from './flows';
import { FRICTION_MAX_DAYS } from './friction';
import type { FrictionReport } from './friction';
import type { BrowserResult, BrowserStatus } from './browser';
import { MeterSnapshot } from './budgets';
import type { UsageSummary } from './budgets';
import { ConnectorId, ConnectorSecretInput, SpreadsheetId } from './connectors';
import type { ConnectorTestResult, ConnectorVerifyResult, DbSchema, OpenApiImportResult } from './connectors';
import type { StreamEvent } from './events';
import type { DiscordStatus, DiscordTokenCheck } from './discord';
import { DiscordApprovalEdit, DiscordApprovalPost, DiscordApprovalPress } from './discordApprovals';
import type { DiscordApprovalVerdict } from './discordApprovals';
import { DiscordResultPost } from './discordResults';
import type { DeletedFile, FileChange, RestoreResult, UndoTaskResult } from './files';
import { FleetTaskRequest } from './fleet';
import type { FleetBoard, FleetStartResult } from './fleet';
import { GatewayPlatform, GatewayTier, GatewayTokens } from './gateway';
import type { GatewayStatus, GatewayTokenCheck } from './gateway';
import { ImportSourceKind } from './importer';
import type { ImportApplyReq, ImportChooseResult, ImportPreview, ImportResult, ImportSource } from './importer';
import type { RepairCountRow, RoleReadiness } from './insights';
import { McpServerId } from './mcp';
import type { McpAuthStatus, McpServerStatus } from './mcp';
import { PluginName } from './plugins';
import type { LicenceStatus, PairingOffer, PlanLine, RelayStatus } from './relay';
import { MAX_REVIEW_DECISIONS, ReviewDecision, WorktreeId } from './review';
import type { ReviewApplyReport, ReviewAvailability, ReviewDetail, ReviewSummary } from './review';
import type { SignInResult, SignInRouteId, SignInStatus } from './signin';
import { MAX_TTS_CHARS, MAX_VOICE_AUDIO_BYTES, VoiceKind, VoiceSpeakReq, VoiceTranscribeReq } from './voice';
import type { VoiceSpeech, VoiceStatus, VoiceTranscript } from './voice';
import type { InstalledPlugin, PluginInstallPreview } from './plugins';
import { RuntimeInstallReq } from './runtime';
import type { HardwareInfo, ManagedRuntimeStatus, RuntimeCatalogue } from './runtime';
import type { SearchTestResult } from './search';
import { SKILL_BODY_MAX_CHARS, SkillName } from './skills';
import type { SkillContent, SkillIndexEntry, SkillInstallResult, SkillProposal, SkillReview, SkillSummary } from './skills';
import { TraceListReq, TraceReadReq } from './traces';
import type { TraceSpan, TraceSummary } from './traces';
import type { TrustAnswer, TrustChoice, TrustedFolder, TrustPrompt } from './trust';
import type { WebhookStatus } from './webhooks';
import { BotId, ID_PATTERN, OpaqueId, SessionId } from './ids';
import { EmailAddress, ImapSettings, MailboxConfig, MailboxStatus, MailDraftEdit, MailFeatures, MailQuery, MailUse } from './mail';
import type { MailAutodetectResult } from './mailPresets';
import type { MailConnectResult, MailDraft, MailFolderInfo, MailMessageMeta, MailMessageView, MailReleaseHeldResult } from './mail';
import { MeaningStatus } from './meaning';
import type { MeaningModels } from './meaning';
import { MemoryPath, MemoryScopeId } from './memory';
import type { MemoryEntry, MemoryProposal, MemorySearchHit, MemoryWriteResult } from './memory';
import type { DetectedRuntime, HealthProgress, HealthReport, ModelInfo, ScanProgress, SystemInfo } from './models';
import type { OAuthFlowResult } from './oauth';
import type { ContextFixOffer, ContextFixResult, IdentifyResult, SelfCheckRow } from './providersExtra';
import type { DueReminder, RemindersToOwner } from './reminders';
import { Routine, RoutineEvent, RoutineRun } from './routines';
import type { RunNowResult, SchedulerStatus } from './routines';
import { RunSummary } from './runs';
import { type RunnerCapabilities, type SandboxPolicy } from './sandbox';
import { ChatControlsPatch } from './sessions';
import type { SessionSummary, SessionView } from './sessions';
import { TelegramApprovalEdit, TelegramApprovalPost, TelegramApprovalPress, TelegramResultPost } from './telegramDm';
import type { BackgroundPage, BackgroundStatus } from './background';
import type { BackupMakeReq, BackupMakeResult, BackupSizes, BackupStatus, BackupStepResult, RestoreApplyReq, RestoredNote, RestoreOpenReq } from './backup';
import type { UpdateStatus } from './updates';
import { LearnedCompat, ModelRef, Settings } from './settings';
import type { BotFolderInfo } from './syncedFolders';

/** ipcMain.handle channels. Every payload is parsed with zod on receipt. */
export const IPC = {
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  settingsChanged: 'settings:changed',
  vaultSetSecret: 'vault:setSecret',
  vaultHasSecret: 'vault:hasSecret',
  vaultDeleteSecret: 'vault:deleteSecret',
  vaultAvailable: 'vault:available',
  vaultChanged: 'vault:changed',
  providersDetect: 'providers:detect',
  providersListModels: 'providers:listModels',
  providersScanNetwork: 'providers:scanNetwork',
  /** main -> renderer: ScanProgress while a network scan runs. */
  providersScanProgress: 'providers:scanProgress',
  providersHealthCheck: 'providers:healthCheck',
  providersCancelHealthCheck: 'providers:cancelHealthCheck',
  /** main -> renderer: where a running model check is. */
  providersHealthProgress: 'providers:healthProgress',
  providersRevalidate: 'providers:revalidate',
  providersForgetScan: 'providers:forgetScan',
  providersSelfCheck: 'providers:selfCheck',
  providersIdentify: 'providers:identify',
  appOpenExternal: 'app:openExternal',
  appSystemInfo: 'app:systemInfo',
  appBotFolder: 'app:botFolder',
  appPickFolder: 'app:pickFolder',
  appStartupNotices: 'app:startupNotices',
  appHostReady: 'app:hostReady',
  /** What this computer offers for running without a window (a notification area, starting with Windows). */
  backgroundStatus: 'background:status',
  /** The page a click outside the window asked for before the window could be told. Taken once. */
  backgroundPendingPage: 'background:pendingPage',
  /** main -> renderer: open this page (a click on the tray menu or on a notification). */
  backgroundNavigate: 'background:navigate',
  /** Whether a newer version of the app has been published: what is known, a look right now, its page in the browser, and a change of any of it. */
  updatesStatus: 'updates:status',
  updatesLook: 'updates:look',
  updatesOpen: 'updates:open',
  updatesChanged: 'updates:changed',
  /** Making a backup and restoring one. The files are chosen in the system's own windows; the page never names one. */
  backupStatus: 'backup:status',
  backupSizes: 'backup:sizes',
  backupMake: 'backup:make',
  backupCancel: 'backup:cancel',
  backupChoose: 'backup:choose',
  backupOpen: 'backup:open',
  backupDiscard: 'backup:discard',
  backupApply: 'backup:apply',
  /** How the last restore went, and that the owner has read it. */
  backupRestored: 'backup:restored',
  backupRestoredSeen: 'backup:restoredSeen',
  /** main -> renderer: BackupStatus, whenever it changes. */
  backupChanged: 'backup:changed',
  sessionsList: 'sessions:list',
  sessionsRead: 'sessions:read',
  sessionsRemove: 'sessions:remove',
  /** main -> renderer: the list of stored conversations changed. No payload. */
  sessionsChanged: 'sessions:changed',
  approvalsList: 'approvals:list',
  approvalsDecide: 'approvals:decide',
  approvalsGrants: 'approvals:grants',
  approvalsRevokeGrant: 'approvals:revokeGrant',
  /** main -> renderer: ApprovalItem[] (everything still waiting) whenever the inbox changes. */
  approvalsChanged: 'approvals:changed',
  approvalsLearned: 'approvals:learned',
  approvalsRevokeLearned: 'approvals:revokeLearned',
  /** main -> renderer: the list of learned rules changed. No payload. */
  approvalsLearnedChanged: 'approvals:learnedChanged',
  /** main -> renderer: LearnedNotice, when a rule was made without a button at Full auto. */
  approvalsLearnedNotice: 'approvals:learnedNotice',
  /** main -> page: a request was answered by the owner outside this window (shared/approvals.ts, ApprovalAnsweredElsewhere). */
  approvalsAnsweredElsewhere: 'approvals:answeredElsewhere',
  auditList: 'audit:list',
  auditVerify: 'audit:verify',
  botSecretsSet: 'botSecrets:set',
  botSecretsHas: 'botSecrets:has',
  botSecretsRemove: 'botSecrets:remove',
  memoryList: 'memory:list',
  memoryRead: 'memory:read',
  memoryWrite: 'memory:write',
  memoryReset: 'memory:reset',
  memoryExportTo: 'memory:exportTo',
  memorySearch: 'memory:search',
  memoryProposals: 'memory:proposals',
  memoryApplyProposal: 'memory:applyProposal',
  memoryRejectProposal: 'memory:rejectProposal',
  /** main -> renderer: memory files or proposals changed. No payload. */
  memoryChanged: 'memory:changed',
  memoryMeaning: 'memory:meaning',
  memoryMeaningModels: 'memory:meaningModels',
  /** main -> renderer: MeaningStatus, whenever it changed. */
  memoryMeaningChanged: 'memory:meaningChanged',
  routinesList: 'routines:list',
  routinesSave: 'routines:save',
  routinesRemove: 'routines:remove',
  routinesHistory: 'routines:history',
  routinesRunNow: 'routines:runNow',
  routinesStatus: 'routines:status',
  /** main -> renderer: the set of routines changed. No payload. */
  routinesChanged: 'routines:changed',
  /**
   * main -> renderer: { run, routineName } when a run ends. Its own channel
   * on purpose: reusing the list-changed event would reload a form the user
   * is half-way through filling in.
   */
  routinesRunFinished: 'routines:runFinished',
  remindersDue: 'reminders:due',
  remindersDone: 'reminders:done',
  remindersLater: 'reminders:later',
  remindersToDiscord: 'reminders:toDiscord',
  remindersSetToDiscord: 'reminders:setToDiscord',
  remindersToTelegram: 'reminders:toTelegram',
  remindersSetToTelegram: 'reminders:setToTelegram',
  /** main -> renderer: the reminders in the bar, whenever one came due or was dealt with. */
  remindersChanged: 'reminders:changed',
  usageSummary: 'usage:summary',
  /** main -> renderer: MeterSnapshot while a run spends tokens. */
  usageMeter: 'usage:meter',
  runsList: 'runs:list',
  runsStop: 'runs:stop',
  /** main -> renderer: RunSummary[] whenever a run starts, changes state or ends. */
  runsStatus: 'runs:status',
  filesRecentlyDeleted: 'files:recentlyDeleted',
  filesRestoreDeleted: 'files:restoreDeleted',
  filesTaskChanges: 'files:taskChanges',
  filesUndoTask: 'files:undoTask',
  /** main -> renderer: the bot id whose workspace changed. */
  filesChanged: 'files:changed',
  execStatus: 'exec:status',
  discordCheckToken: 'discord:checkToken',
  discordConnect: 'discord:connect',
  discordDisconnect: 'discord:disconnect',
  discordStatus: 'discord:status',
  /** main -> renderer: DiscordStatus whenever it changes. */
  discordStatusChanged: 'discord:statusChanged',
  discordHasToken: 'discord:hasToken',
  discordApprovePairing: 'discord:approvePairing',
  discordDenyPairing: 'discord:denyPairing',
  /** main -> renderer: carries the MessagePort for the chat stream. */
  chatPort: 'chat:port',
  /** main -> renderer: the agent host exited; the current chat port is dead until a new one arrives. */
  chatHostDown: 'chat:hostDown',
  providersContextFixOffer: 'providers:contextFixOffer',
  providersApplyContextFix: 'providers:applyContextFix',
  providersModelDownload: 'providers:modelDownload',
  providersStartModelDownload: 'providers:startModelDownload',
  providersCancelModelDownload: 'providers:cancelModelDownload',
  /** main -> renderer: ModelDownloadStatus while Ollama downloads a model the owner asked for, and when that ends. */
  providersModelDownloadChanged: 'providers:modelDownloadChanged',
  mailStatus: 'mail:status',
  /** main -> renderer: MailboxStatus[] whenever a mailbox's state changes. */
  mailStatusChanged: 'mail:statusChanged',
  /** main -> renderer: the id of a mailbox whose messages or drafts changed. */
  mailChanged: 'mail:changed',
  mailConnectOAuth: 'mail:connectOAuth',
  mailCancelOAuth: 'mail:cancelOAuth',
  mailSetOAuthClient: 'mail:setOAuthClient',
  mailHasOAuthClientSecret: 'mail:hasOAuthClientSecret',
  mailBuiltinOAuthClients: 'mail:builtinOAuthClients',
  mailConnectImap: 'mail:connectImap',
  mailAutodetect: 'mail:autodetect',
  mailDisconnect: 'mail:disconnect',
  mailSyncNow: 'mail:syncNow',
  mailPurge: 'mail:purge',
  mailListMessages: 'mail:listMessages',
  mailReadMessage: 'mail:readMessage',
  mailReleaseHeld: 'mail:releaseHeld',
  mailListDrafts: 'mail:listDrafts',
  mailSaveDraft: 'mail:saveDraft',
  mailDiscardDraft: 'mail:discardDraft',
  mailRequestSend: 'mail:requestSend',
  mailPreviewAttachment: 'mail:previewAttachment',
  mailReleaseAttachment: 'mail:releaseAttachment',
  attachmentsExtract: 'attachments:extract',
  attachmentsPreview: 'attachments:preview',
  attachmentsPreviewWorkspaceFile: 'attachments:previewWorkspaceFile',
  attachmentsPrepareImage: 'attachments:prepareImage',
  connectorsSetSecret: 'connectors:setSecret',
  connectorsHasSecret: 'connectors:hasSecret',
  connectorsRemoveSecret: 'connectors:removeSecret',
  connectorsConnectOAuth: 'connectors:connectOAuth',
  connectorsPickFile: 'connectors:pickFile',
  connectorsImportOpenApi: 'connectors:importOpenApi',
  connectorsTestCall: 'connectors:testCall',
  connectorsVerify: 'connectors:verify',
  connectorsDbSchema: 'connectors:dbSchema',
  connectorsProbeHostKey: 'connectors:probeHostKey',
  // ----- Phase 2 -----------------------------------------------------------
  runtimeStatus: 'runtime:status',
  runtimeHardware: 'runtime:hardware',
  runtimeCatalogue: 'runtime:catalogue',
  runtimePickBinary: 'runtime:pickBinary',
  runtimePickModel: 'runtime:pickModel',
  runtimeInstall: 'runtime:install',
  runtimeCancelInstall: 'runtime:cancelInstall',
  runtimeStart: 'runtime:start',
  runtimeStop: 'runtime:stop',
  runtimeRemove: 'runtime:remove',
  /** main -> renderer: ManagedRuntimeStatus whenever it changes. */
  runtimeStatusChanged: 'runtime:statusChanged',
  insightsRepairCounts: 'insights:repairCounts',
  insightsReadiness: 'insights:readiness',
  /** main -> renderer: RoleReadiness[] whenever a role's model becomes reachable or stops being so. */
  insightsReadinessChanged: 'insights:readinessChanged',
  tracesList: 'traces:list',
  tracesRead: 'traces:read',
  fleetBoard: 'fleet:board',
  /** main -> renderer: tasks or the inbox changed. No payload. */
  fleetChanged: 'fleet:changed',
  fleetStartTask: 'fleet:startTask',
  fleetStopTask: 'fleet:stopTask',
  fleetDismissInbox: 'fleet:dismissInbox',
  gatewayStatus: 'gateway:status',
  /** main -> renderer: one platform's GatewayStatus whenever it changes. */
  gatewayStatusChanged: 'gateway:statusChanged',
  gatewayCheckToken: 'gateway:checkToken',
  gatewayConnect: 'gateway:connect',
  /** Connects again with the token that is saved. */
  gatewayReconnect: 'gateway:reconnect',
  gatewayDisconnect: 'gateway:disconnect',
  gatewayHasToken: 'gateway:hasToken',
  gatewayApprovePairing: 'gateway:approvePairing',
  gatewayDenyPairing: 'gateway:denyPairing',
  browserStatus: 'browser:status',
  /** main -> renderer: BrowserStatus[] whenever a bot's browser opens, moves or closes. */
  browserStatusChanged: 'browser:statusChanged',
  browserShow: 'browser:show',
  browserHide: 'browser:hide',
  browserClose: 'browser:close',
  searchTest: 'search:test',
  serviceSecretsSet: 'serviceSecrets:set',
  serviceSecretsHas: 'serviceSecrets:has',
  serviceSecretsRemove: 'serviceSecrets:remove',
  mcpStatus: 'mcp:status',
  /** main -> renderer: McpServerStatus[] whenever a server connects, fails or lists its tools. */
  mcpStatusChanged: 'mcp:statusChanged',
  mcpReconnect: 'mcp:reconnect',
  pluginsList: 'plugins:list',
  pluginsPickAndPreview: 'plugins:pickAndPreview',
  pluginsInstall: 'plugins:install',
  pluginsSetEnabled: 'plugins:setEnabled',
  pluginsRemove: 'plugins:remove',
  /** main -> renderer: the installed packages changed. No payload. */
  pluginsChanged: 'plugins:changed',
  skillsList: 'skills:list',
  /** main -> renderer: skills or proposals changed. No payload. */
  skillsChanged: 'skills:changed',
  skillsPickAndInstall: 'skills:pickAndInstall',
  skillsReview: 'skills:review',
  skillsApprove: 'skills:approve',
  skillsBlock: 'skills:block',
  skillsRemove: 'skills:remove',
  skillsProposals: 'skills:proposals',
  skillsApplyProposal: 'skills:applyProposal',
  skillsRejectProposal: 'skills:rejectProposal',
  trustPending: 'trust:pending',
  trustDecide: 'trust:decide',
  trustList: 'trust:list',
  trustRevoke: 'trust:revoke',
  /** main -> renderer: a folder is waiting for an answer, or the trusted list changed. No payload. */
  trustChanged: 'trust:changed',
  importerDetect: 'importer:detect',
  importerPreview: 'importer:preview',
  importerChooseFolder: 'importer:chooseFolder',
  importerApply: 'importer:apply',
  importerExportBot: 'importer:exportBot',
  webhooksStatus: 'webhooks:status',
  /** main -> renderer: WebhookStatus whenever the listener starts, stops or fails. */
  webhooksStatusChanged: 'webhooks:statusChanged',
  webhooksNewSecret: 'webhooks:newSecret',
  webhooksSetSecret: 'webhooks:setSecret',
  webhooksHasSecret: 'webhooks:hasSecret',
  // ----- Phase 3 -----------------------------------------------------------
  reviewStatus: 'review:status',
  reviewList: 'review:list',
  reviewRead: 'review:read',
  reviewDecide: 'review:decide',
  reviewDiscard: 'review:discard',
  /** main -> renderer: the reviews waiting changed. No payload. */
  reviewChanged: 'review:changed',
  enginesStatus: 'engines:status',
  enginesDetect: 'engines:detect',
  enginesPickBinary: 'engines:pickBinary',
  flowsRuns: 'flows:runs',
  flowsRead: 'flows:read',
  flowsEstimate: 'flows:estimate',
  flowsStart: 'flows:start',
  flowsStop: 'flows:stop',
  flowsResume: 'flows:resume',
  /** main -> renderer: a workflow run started, moved on or ended. No payload. */
  flowsChanged: 'flows:changed',
  // Goals: a lead bot's plan and the tasks it hands out.
  goalsList: 'goals:list',
  goalsStart: 'goals:start',
  goalsStop: 'goals:stop',
  goalsStopTask: 'goals:stopTask',
  goalsResume: 'goals:resume',
  goalsDismiss: 'goals:dismiss',
  goalsChanged: 'goals:changed',
  desktopStatus: 'desktop:status',
  /** main -> renderer: DesktopStatus whenever it changes. */
  desktopStatusChanged: 'desktop:statusChanged',
  voiceStatus: 'voice:status',
  voiceTranscribe: 'voice:transcribe',
  voiceSpeak: 'voice:speak',
  voiceTest: 'voice:test',
  /** main -> renderer: text typed or spoken into the quick-entry window, for the message box. */
  voiceQuickEntry: 'voice:quickEntry',
  relayStatus: 'relay:status',
  relayStartPairing: 'relay:startPairing',
  relayConfirmPairing: 'relay:confirmPairing',
  relayCancelPairing: 'relay:cancelPairing',
  relayUnpair: 'relay:unpair',
  relaySetLicence: 'relay:setLicence',
  relayPlanLines: 'relay:planLines',
  /** main -> renderer: RelayStatus whenever it changes. */
  relayStatusChanged: 'relay:statusChanged',
  signInStatus: 'signIn:status',
  signInStart: 'signIn:start',
  signInCancel: 'signIn:cancel',
  signInSignOut: 'signIn:signOut',
  mcpSignIn: 'mcp:signIn',
  mcpSignOut: 'mcp:signOut',
  mcpCancelSignIn: 'mcp:cancelSignIn',
  mcpAuthStatus: 'mcp:authStatus',
  connectorsSetOAuthClientSecret: 'connectors:setOAuthClientSecret',
  connectorsHasOAuthClientSecret: 'connectors:hasOAuthClientSecret',
  connectorsSheetsSignIn: 'connectors:sheetsSignIn',
  connectorsSheetsSignOut: 'connectors:sheetsSignOut',
  connectorsSheetsLookUp: 'connectors:sheetsLookUp',
  connectorsSheetsLetAddRows: 'connectors:sheetsLetAddRows',
  connectorsQuickbooksSignIn: 'connectors:quickbooksSignIn',
  connectorsQuickbooksSignInEnds: 'connectors:quickbooksSignInEnds',
  connectorsQuickbooksPaste: 'connectors:quickbooksPaste',
  connectorsQuickbooksCancel: 'connectors:quickbooksCancel',
  connectorsQuickbooksSignOut: 'connectors:quickbooksSignOut',
  connectorsQuickbooksStatus: 'connectors:quickbooksStatus',
  mailListFolders: 'mail:listFolders',
  mailCheckDav: 'mail:checkDav',
  mailSaveDav: 'mail:saveDav',
  mailRemoveDav: 'mail:removeDav',
  filesReadText: 'files:readText',
  filesRevisions: 'files:revisions',
  filesRevisionText: 'files:revisionText',
  filesRestoreRevision: 'files:restoreRevision',
  filesSaveText: 'files:saveText',
  filesSaveReply: 'files:saveReply',
  insightsFriction: 'insights:friction',
} as const;

export const SecretKey = z.string().regex(ID_PATTERN);

export const VaultSetSecretReq = z.object({ key: SecretKey, value: z.string().min(1).max(8192) });
export const VaultKeyReq = z.object({ key: SecretKey });
/**
 * The settings to save. With `base` (the copy the page started from) only the top-level parts that differ between
 * the two are taken and the rest stays as main has it; without, the whole is replaced.
 */
export const SettingsSetReq = z.union([z.object({ next: Settings, base: Settings }).strict(), Settings]);
export const ListModelsReq = z.object({ providerId: SecretKey });
export const HealthCheckReq = z.object({ model: ModelRef });
export const OpenExternalReq = z.object({ url: z.string().min(1).max(2048) });

/** Discord bot tokens are three dot-separated base64url parts; the bound only rejects obvious junk. */
export const DiscordToken = z
  .string()
  .trim()
  .min(20)
  .max(256)
  .regex(/^[A-Za-z0-9._-]+$/);
export const DiscordTokenReq = z.object({ token: DiscordToken });
export const DiscordDisconnectReq = z.object({ forget: z.boolean() });
export const DiscordPairingCode = z.string().regex(/^[A-Za-z0-9-]{4,32}$/);
export const DiscordPairingReq = z.object({ code: DiscordPairingCode });

/** Secrets that belong to an integration rather than a model provider. */
export const IntegrationId = z.enum(['discord', 'telegram', 'slack-bot', 'slack-app']);
export type IntegrationId = z.infer<typeof IntegrationId>;

export const IdentifyReq = z.object({ input: z.string().trim().min(1).max(2048) });
export const PickFolderPurpose = z.enum(['workspace', 'export', 'extra-folder', 'watched-folder', 'skill', 'plugin', 'import-export', 'import-source']);
export type PickFolderPurpose = z.infer<typeof PickFolderPurpose>;
export const PickFolderReq = z.object({ purpose: PickFolderPurpose });
/** Which bot, and the folder chosen for it on the page (not necessarily saved yet); without one the bot's default folder is meant. */
export const BotFolderReq = z.object({ botId: BotId, workspaceRoot: z.string().min(1).max(4096).optional() });

export const SessionIdReq = z.object({ id: SessionId });
export const ApprovalDecideReq = z.object({ id: OpaqueId, choice: ApprovalChoice });
export const GrantIdReq = z.object({ id: OpaqueId });

/** The https origin a bot's secret may be sent to. Stored with the secret; it is released nowhere else. */
export const HttpsOrigin = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.origin === value.replace(/\/+$/, '');
    } catch {
      return false;
    }
  }, 'Expected an https origin such as https://api.example.com');
export const BotSecretSetReq = z.object({
  botId: BotId,
  name: SecretKey,
  origin: HttpsOrigin,
  value: z.string().min(1).max(8192),
});
export const BotSecretReq = z.object({ botId: BotId, name: SecretKey });

export const MEMORY_WRITE_MAX_CHARS = 200_000;
export const MemoryScopeReq = z.object({ scope: MemoryScopeId });
export const MemoryReadReq = z.object({ scope: MemoryScopeId, path: MemoryPath });
export const MemoryWriteReq = z.object({
  scope: MemoryScopeId,
  path: MemoryPath,
  content: z.string().max(MEMORY_WRITE_MAX_CHARS),
  expectedHash: z.string().max(128).optional(),
});
export const MemorySearchReq = z.object({ scope: MemoryScopeId, query: z.string().min(1).max(500) });
export const MemoryApplyReq = z.object({
  id: OpaqueId,
  /** The facts to keep, when the user edited the proposal; absent applies it as proposed. */
  facts: z.array(z.string().max(2000)).max(100).optional(),
});
export const MemoryProposalReq = z.object({ id: OpaqueId });

export const RoutineSaveReq = z.object({ routine: Routine });
export const RoutineIdReq = z.object({ id: OpaqueId });
export const RoutineHistoryReq = z.object({ id: OpaqueId, limit: z.number().int().min(1).max(200) });

export const RunStopReq = z.object({ runId: OpaqueId });
export const BotIdReq = z.object({ botId: BotId });
export const RestoreDeletedReq = z.object({ botId: BotId, id: OpaqueId });
export const TaskIdReq = z.object({ taskId: OpaqueId });

// ---------------------------------------------------------------------------
// Mail, attachments, connectors (phase 1c)
// ---------------------------------------------------------------------------

export const MailboxId = z.string().regex(ID_PATTERN);
/** Provider message ids are opaque; this only bounds them. */
export const MailMessageId = z.string().min(1).max(512);
export const MailAttachmentId = z.string().min(1).max(256);
export const MailDraftId = z.string().regex(/^[a-zA-Z0-9_.:-]{1,96}$/);

export const MailOAuthProvider = z.enum(['gmail', 'microsoft']);
export type MailOAuthProvider = z.infer<typeof MailOAuthProvider>;

export const MailConnectOAuthReq = z.object({
  provider: MailOAuthProvider,
  features: MailFeatures,
  /** Present to sign an existing mailbox in again (a lapsed sign-in, or to add a feature). */
  mailboxId: MailboxId.optional(),
});
export type MailConnectOAuthReq = z.infer<typeof MailConnectOAuthReq>;

export const MailSetOAuthClientReq = z.object({
  provider: MailOAuthProvider,
  /** Empty clears it. */
  clientId: z.string().trim().max(256),
  /** Goes to the vault, never to settings. Absent leaves a saved one alone; empty removes it. */
  clientSecret: z.string().max(512).optional(),
});
export const MailOAuthProviderReq = z.object({ provider: MailOAuthProvider });

export const MailConnectImapReq = z.object({
  label: z.string().trim().min(1).max(80),
  address: EmailAddress,
  imap: ImapSettings,
  /** Checked against the server, then stored in the vault. Never written to settings and never returned. */
  password: z.string().min(1).max(1024),
  features: MailFeatures,
});
export type MailConnectImapReq = z.infer<typeof MailConnectImapReq>;

/** Looks at the owner's calendar and contacts addresses with their sign-in. Nothing is saved by it. */
export const MailCheckDavReq = z.object({
  mailboxId: MailboxId,
  calendarUrl: DavAddress.optional(),
  contactsUrl: DavAddress.optional(),
  /** Absent: the mailbox's own user name. */
  username: z.string().trim().min(1).max(320).optional(),
  /** A password for calendar and contacts alone. Kept in the vault once saved, never returned. Absent: the one in use. */
  password: z.string().min(1).max(1024).optional(),
  /** Goes back to the mailbox's own password where one of its own was saved before. */
  useMailboxPassword: z.boolean().optional(),
});
export type MailCheckDavReq = z.infer<typeof MailCheckDavReq>;
/** The owner's choice among what the last check of this mailbox found. Anything the check did not find is refused. */
export const MailSaveDavReq = z.object({
  mailboxId: MailboxId,
  calendars: z.array(z.string().max(1000)).max(MAX_DAV_COLLECTIONS),
  newEntriesIn: z.string().max(1000).optional(),
  addressBooks: z.array(z.string().max(1000)).max(MAX_DAV_COLLECTIONS),
});
export type MailSaveDavReq = z.infer<typeof MailSaveDavReq>;

export const MailAutodetectReq = z.object({ address: EmailAddress });
export const MailboxIdReq = z.object({ mailboxId: MailboxId });
export const MailDisconnectReq = z.object({ mailboxId: MailboxId, purge: z.boolean() });
export const MailListReq = z.object({
  mailboxId: MailboxId,
  text: z.string().max(500).optional(),
  withheldOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(200),
});
export type MailListReq = z.infer<typeof MailListReq>;
export const MailMessageReq = z.object({ mailboxId: MailboxId, messageId: MailMessageId });
export const MailAttachmentReq = z.object({ mailboxId: MailboxId, messageId: MailMessageId, attachmentId: MailAttachmentId });
export const MailReleaseAttachmentReq = MailAttachmentReq.extend({ botId: BotId });
export const MailSaveDraftReq = z.object({ edit: MailDraftEdit });
export const MailDraftIdReq = z.object({ id: MailDraftId });

export interface MailRequestSendResult {
  /** 'asked': waiting in Approvals. 'sent': a send rule covered it. 'refused': nothing was sent. */
  state: 'asked' | 'sent' | 'refused';
  message?: string;
}
export interface ReleaseAttachmentResult {
  ok: boolean;
  /** Where in the bot's workspace the file was put. */
  path?: string;
  message?: string;
}

/** The schema's own ceiling; the owner's `attachments.maxFileMb` is checked in main before anything else. */
export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const FileBytes = z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength > 0 && bytes.byteLength <= MAX_ATTACHMENT_BYTES, 'The file is empty or too large.');
export const AttachmentBytesReq = z.object({ name: z.string().min(1).max(255), bytes: FileBytes });
/** `sessionId`: the conversation asking. When its bot works in a review copy, the file is read from that copy. */
export const PreviewWorkspaceFileReq = z.object({ botId: BotId, path: z.string().min(1).max(4096), sessionId: SessionId.optional() });
export type PrepareImageResult = { ok: true; image: ChatImage } | { ok: false; message: string };

export const ConnectorBotReq = z.object({ connectorId: ConnectorId, botId: BotId });
export const SheetLookUpReq = z.object({ connectorId: ConnectorId, link: z.string().max(4096) });
export const SheetLetAddRowsReq = z.object({ connectorId: ConnectorId, spreadsheetId: SpreadsheetId, on: z.boolean() });
/** What a pasted link leads to. The title and the names of the tabs are somebody's text: shown, never trusted. */
export const QuickbooksPasteReq = z.object({ connectorId: ConnectorId, address: z.string().max(16_384) });
/**
 * Whether a QuickBooks connection is signed in, and to which company. `unsaved`: the renewed sign-in could not be
 * written down yet. `lapsed`: Intuit did not accept it when it was last to be renewed. `waiting`: a sign-in for this
 * connection is under way.
 */
export type QuickbooksStatus = ({ signedIn: false } | { signedIn: true; company: { id: string; name?: string }; unsaved?: true; lapsed?: true }) & { waiting?: true };
/** `atIntuit`: whether the sign-in has ended there too, was left because another connection needs it, or Intuit did not say. */
export type QuickbooksSignOutResult = OkMessage & { atIntuit?: 'ended' | 'still-used' | 'not-confirmed' };
export type SheetLookUp = { ok: true; id: string; title: string; tabs: string[] } | { ok: false; message: string };
export const ConnectorSetSecretReq = ConnectorBotReq.extend({ input: ConnectorSecretInput });
export const ConnectorPickFilePurpose = z.enum(['openapi', 'sqlite', 'ssh-key']);
export type ConnectorPickFilePurpose = z.infer<typeof ConnectorPickFilePurpose>;
export const ConnectorPickFileReq = z.object({ purpose: ConnectorPickFilePurpose });
/** A description or a key read from a picked file is returned as text up to this size; a larger file is refused. */
export const MAX_PICKED_TEXT_BYTES = 2 * 1024 * 1024;
export interface PickedFile {
  path: string;
  /** For 'openapi' and 'ssh-key'. A database file is only ever named, never read by the page. */
  text?: string;
}
export const OpenApiImportReq = z.object({ text: z.string().min(1).max(MAX_PICKED_TEXT_BYTES) });
export const ConnectorTestCallReq = z.object({
  connectorId: ConnectorId,
  botId: BotId,
  tool: z.string().min(1).max(64),
  args: z.record(z.string(), z.unknown()),
  /** The owner pressed "run it" on a call that changes something. Only ever set by a click in the app's window. */
  confirmWrite: z.boolean().optional(),
});
export type ConnectorTestCallReq = z.infer<typeof ConnectorTestCallReq>;
export const ProbeHostKeyReq = z.object({ host: z.string().min(1).max(253).regex(/^[A-Za-z0-9.-]+$/), port: z.number().int().min(1).max(65535) });
export interface OkMessage {
  ok: boolean;
  message?: string;
}
export type DbSchemaResult = { ok: true; schema: DbSchema } | { ok: false; message: string };
export type ProbeHostKeyResult = { ok: true; fingerprint: string; keyType: string } | { ok: false; message: string };

export const ContextFixReq = z.object({ model: ModelRef });

// ---------------------------------------------------------------------------
// Fleet, gateway, browser, search, add-ons, skills, importer, webhooks (phase 2)
// ---------------------------------------------------------------------------

/** One code shape for every platform's pairing. */
export const GatewayPairingCode = DiscordPairingCode;
export const GatewayPlatformReq = z.object({ platform: GatewayPlatform });
export const GatewayTokensReq = z.object({ platform: GatewayPlatform, tokens: GatewayTokens });
export const GatewayDisconnectReq = z.object({ platform: GatewayPlatform, forget: z.boolean() });
export const GatewayPairingReq = z.object({
  platform: GatewayPlatform,
  code: GatewayPairingCode,
  /** What the person may make the bot do. Absent means chat only. Takes effect only while the platform's own switch is on. */
  tier: GatewayTier.optional(),
});

export const SearchProviderIdReq = z.object({ providerId: z.string().regex(ID_PATTERN).max(24) });

/**
 * A key for a search provider, for an add-on server reached over the network, or for a speech service (ids
 * `stt` and `tts`). Values go in; no call returns one.
 */
export const ServiceSecretKind = z.enum(['search', 'mcp', 'voice']);
export type ServiceSecretKind = z.infer<typeof ServiceSecretKind>;
export const ServiceSecretReq = z.object({ kind: ServiceSecretKind, id: z.string().regex(ID_PATTERN).max(24) });
export const ServiceSecretSetReq = ServiceSecretReq.extend({ value: z.string().min(1).max(8192) });

export const McpServerIdReq = z.object({ id: McpServerId });
export const PluginPreviewIdReq = z.object({ previewId: OpaqueId });
export const PluginNameReq = z.object({ name: PluginName });
export const PluginEnableReq = z.object({ name: PluginName, on: z.boolean() });
export const SkillNameReq = z.object({ name: SkillName });
export const SkillProposalIdReq = z.object({ id: OpaqueId });
/** `folder` and `digest` name a prompt main is already holding; a decision for anything else is refused. */
export const TrustDecideReq = z.object({
  folder: z.string().min(1).max(4096),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  choice: z.enum(['trust', 'dont']),
});
export const TrustFolderReq = z.object({ folder: z.string().min(1).max(4096) });
export const ImportKindReq = z.object({ kind: ImportSourceKind, sourceId: z.string().regex(/^wsl-\d{1,3}$/).optional() });
export const WebhookRoutineReq = z.object({ routineId: OpaqueId });
/** The owner's own secret for a hook, at least 16 characters: a short one could be guessed by another program on the PC. */
export const WebhookSetSecretReq = z.object({ routineId: OpaqueId, value: z.string().min(16).max(512) });

// ---------------------------------------------------------------------------
// Review, engines, workflows, desktop, voice, relay, sign-in, canvas (phase 3)
// ---------------------------------------------------------------------------

export const ReviewIdReq = z.object({ id: WorktreeId });
export const ReviewStatusReq = z.object({ botId: BotId.optional() });
/** The page names a review main and the host already hold, and yes or no per file. It supplies no content. */
export const ReviewDecideReq = z.object({ id: WorktreeId, decisions: z.array(ReviewDecision).min(1).max(MAX_REVIEW_DECISIONS) });
export const EngineIdReq = z.object({ engine: EngineId });
export const FlowStartReq = z.object({ flowId: FlowId, input: z.string().max(20_000).optional() });
export const FlowRunReq = z.object({ runId: OpaqueId });
export { RelayLicenceReq, RelayPeerReq, RelaySasReq } from './relay';
export { SignInRouteReq } from './signin';
export { VoiceSpeakReq, VoiceTestReq, VoiceTranscribeReq } from './voice';
/** The client secret of a connector's own sign-in registration. At least 8 characters: shorter is a typing mistake. Empty removes it. */
export const ConnectorOAuthSecretReq = z.object({ connectorId: ConnectorId, value: z.string().max(4096) });
export const ConnectorIdReq = z.object({ connectorId: ConnectorId });

/** A path inside a bot's folder, as the page names it. Resolved and checked by the host before anything is read. */
const WorkspacePath = z.string().min(1).max(4096);
export const MAX_CANVAS_SAVE_CHARS = 2 * 1024 * 1024;
export const FileTextReq = z.object({ botId: BotId, path: WorkspacePath });
/** `sessionId`: the conversation asking. When its bot works in a review copy, the file is read from that copy. */
export const FileReadTextReq = FileTextReq.extend({ sessionId: SessionId.optional() });
export const FileRevisionReq = z.object({ botId: BotId, revId: OpaqueId });
export const FileSaveTextReq = z.object({
  botId: BotId,
  path: WorkspacePath,
  content: z.string().max(MAX_CANVAS_SAVE_CHARS),
  /** The hash the page was shown; a file that changed meanwhile is not overwritten. */
  expectedHash: z.string().regex(/^[0-9a-f]{64}$/),
});
/** A reply saved as a new file. `name` is one file name, never a path. */
export const FileSaveReplyReq = z.object({
  botId: BotId,
  name: z
    .string()
    .min(1)
    .max(120)
    .refine((name) => name !== '.' && name !== '..' && !/[\\/:*?"<>|]/.test(name) && [...name].every((ch) => ch.charCodeAt(0) >= 32), 'Not a file name.'),
  content: z.string().min(1).max(MAX_CANVAS_SAVE_CHARS),
});
export const FrictionReq = z.object({ days: z.number().int().min(1).max(FRICTION_MAX_DAYS) });

export interface SaveReplyResult {
  ok: boolean;
  /** Where in the bot's folder the reply was written. */
  path?: string;
  message?: string;
}
export type RelayPairingResult = { ok: true; offer: PairingOffer } | { ok: false; message: string };

export interface ExportBotResult {
  ok: boolean;
  /** Where the copy was written. */
  folder?: string;
  message?: string;
}

const TurnId = z.string().min(1).max(64);

/** About 4.5 MB of image once decoded; larger pictures are refused rather than sent. */
export const MAX_IMAGE_BASE64_CHARS = 6 * 1024 * 1024;
export const MAX_CHAT_TEXT_CHARS = 400_000;

export const ChatImage = z.object({
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  /** Base64 without a data: prefix. */
  data: z.string().min(1).max(MAX_IMAGE_BASE64_CHARS),
});
export type ChatImage = z.infer<typeof ChatImage>;

/**
 * renderer -> agent host over the MessagePort.
 *
 * The page sends only what is new. The host owns the conversation: it
 * rebuilds context from its own transcript, so nothing the page holds (or a
 * compromised page invents) can rewrite history.
 */
export const ChatClientMessage = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('chat.start'),
      turnId: TurnId,
      sessionId: SessionId,
      model: ModelRef,
      /** Unset means the default bot. */
      botId: BotId.optional(),
      /** The new message. May be empty only when resuming. */
      text: z.string().max(MAX_CHAT_TEXT_CHARS),
      images: z.array(ChatImage).max(4).optional(),
      /** The user picked this model by hand: do not fail over to another. */
      pinModel: z.boolean().optional(),
      /** Continue a paused turn instead of starting from a new message. */
      resume: z.boolean().optional(),
      /** Ask for a plan and wait for it to be approved before acting. */
      planFirst: z.boolean().optional(),
      /** The message goes to a group chat: its members answer in turn, each as itself. `botId` is then ignored. */
      groupId: z.string().regex(ID_PATTERN).optional(),
      /**
       * A side chat about another conversation's task. Only tells the host where the new conversation
       * belongs; it carries no content and gives the side chat nothing its bot did not already have.
       */
      sideOf: z.object({ sessionId: SessionId, taskId: OpaqueId.optional() }).optional(),
    })
    .refine((m) => m.resume === true || m.text.trim() !== '' || (m.images?.length ?? 0) > 0, {
      message: 'A message needs text unless it resumes a paused turn.',
      path: ['text'],
    }),
  z.object({ type: z.literal('chat.abort'), turnId: TurnId }),
  /** Extra guidance for a turn that is running; injected at the next step boundary. */
  z.object({ type: z.literal('chat.steer'), turnId: TurnId, text: z.string().min(1).max(20_000) }),
  z.object({
    type: z.literal('chat.controls'),
    sessionId: SessionId,
    permissionMode: ChatControlsPatch.shape.permissionMode,
    thinking: ChatControlsPatch.shape.thinking,
  }),
  /** The owner is typing in this conversation: the app starts no turn of its own there meanwhile. Carries no text. */
  z.object({ type: z.literal('chat.typing'), sessionId: SessionId }),
]);
export type ChatClientMessage = z.infer<typeof ChatClientMessage>;

/** agent host -> renderer over the MessagePort. */
export interface ChatHostMessage {
  turnId: string;
  event: StreamEvent;
  /** In a group chat: the bot this event belongs to. */
  speaker?: { botId: string; name: string };
}

export interface ChatStartRequest {
  turnId: string;
  sessionId: string;
  model: ModelRef;
  botId?: BotId;
  text: string;
  images?: ChatImage[];
  pinModel?: boolean;
  resume?: boolean;
  planFirst?: boolean;
  groupId?: string;
  sideOf?: { sessionId: string; taskId?: string };
}

/** The only surface the page can reach. Exposed by the preload as window.waivebot. */
export interface WaivebotApi {
  settings: {
    get(): Promise<Settings>;
    /**
     * Saves. With `base`, the copy of the settings `next` was made from, only the top-level parts that differ
     * between the two are saved, and whatever else changed meanwhile is kept. Without it the whole is replaced.
     */
    set(next: Settings, base?: Settings): Promise<Settings>;
    onChange(cb: (s: Settings) => void): () => void;
  };
  vault: {
    /** False when the OS offers no encryption; secrets are then refused, never stored in plaintext. */
    available(): Promise<boolean>;
    setSecret(key: string, value: string): Promise<void>;
    hasSecret(key: string): Promise<boolean>;
    deleteSecret(key: string): Promise<void>;
    /**
     * A key was saved or removed, whoever asked for it. Only the name it is kept under is told (for a model
     * service, the provider's id), never the key. The page lists that service's models again, so a key that
     * arrived after the first look is used without anyone pressing Refresh.
     */
    onChanged(cb: (key: string) => void): () => void;
  };
  providers: {
    /**
     * Looks on this computer, and asks the model servers already saved as
     * providers. Safe to call without a click: it never contacts an address
     * the user has not chosen.
     */
    detect(): Promise<DetectedRuntime[]>;
    /**
     * Asks the servers found by an earlier network look whether they are
     * still there. Only those found on the network this PC is on right now
     * are contacted, and only once per launch; later calls repeat the answer.
     */
    revalidate(): Promise<DetectedRuntime[]>;
    /** Forgets the servers found by earlier network looks. Saved providers are not touched. */
    forgetScan(): Promise<void>;
    listModels(providerId: string): Promise<ModelInfo[]>;
    /** Looks on the local network. Only ever started by the user. Progress arrives through onScanProgress. */
    scanNetwork(): Promise<DetectedRuntime[]>;
    onScanProgress(cb: (progress: ScanProgress) => void): () => void;
    /** Sends a short real prompt to the model and reports how it did. Never rejects for a model problem. */
    healthCheck(model: ModelRef): Promise<HealthReport>;
    /** Stops a check that is still waiting. The check then answers with a report that says it was stopped. */
    cancelHealthCheck(model: ModelRef): Promise<void>;
    /** Where a running check is: waiting, the model probably still loading, answering, checking tools. */
    onHealthProgress(cb: (update: { model: ModelRef; progress: HealthProgress }) => void): () => void;
    /** One live call per configured service, as a pass / fail / skip table. Only started by the user. */
    selfCheck(): Promise<SelfCheckRow[]>;
    /**
     * Works out what the user typed (an address, host:port, a URL or a
     * provider name). Contacts only that address. Never rejects for a server problem.
     */
    identify(input: string): Promise<IdentifyResult>;
    /** Whether this model's context can be enlarged with one click on its own server, and how. Null when not. */
    contextFixOffer(model: ModelRef): Promise<ContextFixOffer | null>;
    /** Carries the fix out. Only started by the user. Never rejects for a server problem. */
    applyContextFix(model: ModelRef): Promise<ContextFixResult>;
    /** The model download that is running, or how the last one of this run of the app ended. */
    modelDownload(): Promise<ModelDownloadStatus>;
    /**
     * Asks the Ollama on this computer to download one model of the app's own list (shared/modelOffers.ts). Only
     * started by the owner's click. The answer says whether it began; the rest arrives through onModelDownload.
     */
    startModelDownload(req: StartModelDownloadReq): Promise<StartModelDownloadResult>;
    /** Stops it. What was fetched so far stays with Ollama. */
    cancelModelDownload(): Promise<void>;
    onModelDownload(cb: (status: ModelDownloadStatus) => void): () => void;
  };
  app: {
    /** Opens an allowlisted https page in the system browser. False when the URL was refused. */
    openExternal(url: string): Promise<boolean>;
    systemInfo(): Promise<SystemInfo>;
    /** Shows the system folder picker. Null when the user cancelled. The page never names a path itself. */
    pickFolder(purpose: PickFolderPurpose): Promise<string | null>;
    /**
     * Where a bot works (the folder chosen for it, else its default one) and whether that folder lies inside one
     * a sync program copies to the internet. Nothing is created and nothing on disk is changed by asking.
     */
    botFolder(req: { botId: string; workspaceRoot?: string }): Promise<BotFolderInfo>;
    /** Things the user should be told once after start-up, e.g. that a damaged settings file was set aside. */
    startupNotices(): Promise<string[]>;
    /** The agent host is up and answering: at start, and again each time it had to be restarted. Returns an unsubscribe function. */
    onHostReady(cb: () => void): () => void;
  };
  /** Running without a window. The choices themselves are in the settings (`settings.background`). */
  background: {
    status(): Promise<BackgroundStatus>;
    /** A page asked for by a click on the tray menu or a notification while this page was not listening yet. Null when none. */
    pendingPage(): Promise<BackgroundPage | null>;
    onNavigate(cb: (page: BackgroundPage) => void): () => void;
  };
  /** Being told about a newer version of the app. The switch is in the settings (`settings.updates`), and with it off nothing is asked. */
  updates: {
    status(): Promise<UpdateStatus>;
    /** Asks now. With the switch off it only says what is known, which is nothing. */
    look(): Promise<UpdateStatus>;
    /** Opens the page of the newer version in the browser. Takes no address: the main process makes it. False when it did not open. */
    open(): Promise<boolean>;
    onChanged(cb: (status: UpdateStatus) => void): () => void;
  };
  /** A backup in one file locked with a password, and restoring one. Only the owner's click in this window starts either. */
  backup: {
    status(): Promise<BackupStatus>;
    /** About how large a backup would be, with and without the files in the bots' folders. */
    sizes(): Promise<BackupSizes>;
    /** Opens the system's "save" window, then makes the backup. Resolves when it is done. */
    make(req: BackupMakeReq): Promise<BackupMakeResult>;
    cancel(): Promise<void>;
    /** Opens the system's "open" window. The chosen file is in the status then, by its name. */
    choose(): Promise<BackupStepResult>;
    /** Opens the chosen file and checks all of it. What is inside is in the status then; nothing on this PC has changed. */
    open(req: RestoreOpenReq): Promise<BackupStepResult>;
    discard(): Promise<void>;
    /** Replaces what is on this PC: prepares it, then restarts the app. */
    apply(req: RestoreApplyReq): Promise<BackupStepResult>;
    /** How the last restore went. Null when there was none. */
    restored(): Promise<RestoredNote | null>;
    restoredSeen(): Promise<RestoredNote | null>;
    onChanged(cb: (status: BackupStatus) => void): () => void;
  };
  sessions: {
    list(): Promise<SessionSummary[]>;
    /** Null when there is no such conversation. */
    read(id: string): Promise<SessionView | null>;
    remove(id: string): Promise<void>;
    onChanged(cb: () => void): () => void;
  };
  approvals: {
    /** Requests still waiting for an answer, oldest first. */
    list(): Promise<ApprovalItem[]>;
    /** False when the request is no longer waiting (answered, lapsed or withdrawn). */
    decide(id: string, choice: ApprovalChoice): Promise<boolean>;
    grants(): Promise<Grant[]>;
    revokeGrant(id: string): Promise<void>;
    onChanged(cb: (items: ApprovalItem[]) => void): () => void;
    /** The learned rules in force (shared/learnedTrust.ts), oldest first. */
    learned(): Promise<LearnedRule[]>;
    /** Takes a learned rule back. The bot asks again from the next request on. */
    revokeLearned(id: string): Promise<void>;
    onLearnedChanged(cb: () => void): () => void;
    /** A rule was made by the app itself, at Full auto, after the owner's last counted yes. */
    onLearnedNotice(cb: (notice: LearnedNotice) => void): () => void;
    /** The owner answered a request outside this window (on Discord): what the answer was, so the chat can say so. */
    onAnsweredElsewhere(cb: (answer: ApprovalAnsweredElsewhere) => void): () => void;
  };
  audit: {
    /** Newest first. */
    list(query: AuditListReq): Promise<AuditEntry[]>;
    /** Re-computes the hash chain of the whole log. */
    verify(): Promise<AuditVerifyResult>;
  };
  /** Secrets a bot may use. Values go in; no call returns one. */
  botSecrets: {
    set(botId: string, name: string, origin: string, value: string): Promise<void>;
    has(botId: string, name: string): Promise<boolean>;
    remove(botId: string, name: string): Promise<void>;
  };
  memory: {
    list(scope: MemoryScopeId): Promise<MemoryEntry[]>;
    read(scope: MemoryScopeId, path: string): Promise<MemoryEntry | null>;
    write(scope: MemoryScopeId, path: string, content: string, expectedHash?: string): Promise<MemoryWriteResult>;
    /** Empties the scope's files. Proposals for it are dropped too. */
    reset(scope: MemoryScopeId): Promise<void>;
    /** Asks where to save, then copies the scope's files there. The chosen folder, or null when cancelled. */
    exportTo(scope: MemoryScopeId): Promise<string | null>;
    search(scope: MemoryScopeId, query: string): Promise<MemorySearchHit[]>;
    proposals(): Promise<MemoryProposal[]>;
    applyProposal(id: string, facts?: string[]): Promise<boolean>;
    rejectProposal(id: string): Promise<void>;
    onChanged(cb: () => void): () => void;
    /** How finding by meaning stands. Which model does it is `roles.memory` in the settings. */
    meaning(): Promise<MeaningStatus>;
    /** The models that could do it, as the connected services list them now. */
    meaningModels(): Promise<MeaningModels>;
    onMeaning(cb: (status: MeaningStatus) => void): () => void;
  };
  routines: {
    list(): Promise<Routine[]>;
    save(routine: Routine): Promise<Routine>;
    remove(id: string): Promise<void>;
    /** Newest first. */
    history(id: string, limit: number): Promise<RoutineRun[]>;
    /** Starts a run now and returns at once; the outcome arrives through onRunFinished. */
    runNow(id: string): Promise<RunNowResult>;
    status(): Promise<SchedulerStatus>;
    onChanged(cb: () => void): () => void;
    onRunFinished(cb: (event: RoutineRunFinished) => void): () => void;
  };
  /** Reminders that came due (shared/reminders.ts). Setting one up is a scheduled task like any other: `routines`. */
  reminders: {
    /** The ones the owner has not dealt with yet, oldest first. */
    due(): Promise<DueReminder[]>;
    done(id: string): Promise<void>;
    /** The same words once more, in this many minutes. */
    later(id: string, minutes: number): Promise<void>;
    /** Whether they also go to the owner's direct messages on Discord. */
    toDiscord(): Promise<RemindersToOwner>;
    /** Rejects with a plain sentence when it cannot be switched on. */
    setToDiscord(on: boolean): Promise<RemindersToOwner>;
    /** The same for the owner's private chat with their bot on Telegram: a choice of its own. */
    toTelegram(): Promise<RemindersToOwner>;
    setToTelegram(on: boolean): Promise<RemindersToOwner>;
    onChanged(cb: (due: DueReminder[]) => void): () => void;
  };
  usage: {
    summary(): Promise<UsageSummary>;
    onMeter(cb: (snapshot: MeterSnapshot) => void): () => void;
  };
  runs: {
    list(): Promise<RunSummary[]>;
    stop(runId: string): Promise<void>;
    onStatus(cb: (runs: RunSummary[]) => void): () => void;
  };
  files: {
    recentlyDeleted(botId: string): Promise<DeletedFile[]>;
    restoreDeleted(botId: string, id: string): Promise<RestoreResult>;
    taskChanges(taskId: string): Promise<FileChange[]>;
    undoTask(taskId: string): Promise<UndoTaskResult>;
    onChanged(cb: (botId: string) => void): () => void;
    // The side panel beside a chat: the owner's own view of a file in a bot's folder.
    /** With `sessionId`, a file of a conversation whose bot works in a review copy is read from that copy and marked so. */
    readText(botId: string, path: string, sessionId?: string): Promise<CanvasReadResult>;
    /** Earlier versions of a file that the app kept, newest first. */
    revisions(botId: string, path: string): Promise<FileRevision[]>;
    revisionText(botId: string, revId: string): Promise<CanvasReadResult>;
    restoreRevision(botId: string, revId: string): Promise<OkMessage>;
    /** Saves the owner's own edit. Refused when the file changed since `expectedHash` was read. The old version is kept. */
    saveText(botId: string, path: string, content: string, expectedHash: string): Promise<CanvasSaveResult>;
    /** Saves a reply as a new file in the bot's folder; an existing file is never replaced. */
    saveReply(botId: string, name: string, content: string): Promise<SaveReplyResult>;
  };
  exec: {
    /** What the command runner on this machine can really contain. Shown to the user as is. */
    status(): Promise<RunnerCapabilities>;
  };
  discord: {
    /** Asks Discord who the token belongs to. Nothing is saved. */
    checkToken(token: string): Promise<DiscordTokenCheck>;
    /** Checks the token, saves it in the vault and starts the bot. The token is never returned. */
    connect(token: string): Promise<DiscordStatus>;
    /** Stops the bot; with `forget` the saved token is deleted too. */
    disconnect(forget: boolean): Promise<DiscordStatus>;
    status(): Promise<DiscordStatus>;
    onStatus(cb: (status: DiscordStatus) => void): () => void;
    /** Whether a bot token is saved. The token itself cannot be read back. */
    hasToken(): Promise<boolean>;
    approvePairing(code: string): Promise<boolean>;
    denyPairing(code: string): Promise<void>;
  };
  /**
   * Mailboxes. Passwords and tokens go in and are never returned; what the
   * page reads here is the owner's own view of their mail, which no model sees.
   */
  mail: {
    status(): Promise<MailboxStatus[]>;
    onStatus(cb: (statuses: MailboxStatus[]) => void): () => void;
    onChanged(cb: (mailboxId: string) => void): () => void;
    /** Opens the system browser to sign in. Resolves when the sign-in ends, however it ends. */
    connectOAuth(req: MailConnectOAuthReq): Promise<OAuthFlowResult>;
    cancelOAuth(): Promise<void>;
    /** The owner's own app registration: the id goes to settings, a secret to the vault. */
    setOAuthClient(provider: MailOAuthProvider, clientId: string, clientSecret?: string): Promise<void>;
    hasOAuthClientSecret(provider: MailOAuthProvider): Promise<boolean>;
    /** Which providers this copy of the app came with an app registration for. Yes or no only; the ids stay in main. */
    builtinOAuthClients(): Promise<{ gmail: boolean; microsoft: boolean }>;
    /** Checks the account against its server, then saves the password in the vault and the rest in settings. */
    connectImap(req: MailConnectImapReq): Promise<MailConnectResult>;
    /**
     * Asks the address's own domain for its mail server settings: its DNS service records, and its settings file
     * over https. Only the domain is sent, to nobody but the domain and this computer's DNS. The answer is a list
     * of suggestions for the owner to choose from; nothing is connected to and nothing is saved.
     */
    autodetect(address: string): Promise<MailAutodetectResult>;
    disconnect(mailboxId: string, options: { purge: boolean }): Promise<void>;
    syncNow(mailboxId: string): Promise<void>;
    /** Deletes this computer's copy of the mailbox: messages, index, quarantined attachments. The mailbox itself is untouched. */
    purge(mailboxId: string): Promise<void>;
    listMessages(req: MailListReq): Promise<MailMessageMeta[]>;
    readMessage(mailboxId: string, messageId: string): Promise<MailMessageView | null>;
    /**
     * The owner's decision that a message the security filter held back is ordinary mail: from then on bots can
     * find and read it. Recorded in the activity log with the rule that had held it. There is no way back.
     */
    releaseHeld(mailboxId: string, messageId: string): Promise<MailReleaseHeldResult>;
    listDrafts(): Promise<MailDraft[]>;
    saveDraft(edit: MailDraftEdit): Promise<MailDraft>;
    discardDraft(id: string): Promise<void>;
    /** Asks to send a draft. It goes through the same approval as a bot's send; nothing here sends by itself. */
    requestSend(draftId: string): Promise<MailRequestSendResult>;
    previewAttachment(mailboxId: string, messageId: string, attachmentId: string): Promise<PreviewResult>;
    /** Copies a checked attachment into a bot's workspace. Only ever started by the owner. */
    releaseAttachment(mailboxId: string, messageId: string, attachmentId: string, botId: string): Promise<ReleaseAttachmentResult>;
    /** The folders the mailbox's server has, for choosing which to keep besides the inbox. Empty when it cannot be asked. */
    listFolders(mailboxId: string): Promise<MailFolderInfo[]>;
    /**
     * Calendar and contacts of a password mailbox. `checkDav` signs in at the addresses given and lists what is
     * there; `saveDav` keeps the owner's choice from that list; `removeDav` forgets addresses, choice and password.
     */
    checkDav(req: MailCheckDavReq): Promise<DavCheckResult>;
    saveDav(req: MailSaveDavReq): Promise<OkMessage>;
    removeDav(mailboxId: string): Promise<void>;
  };
  /** Files the owner hands to the app. Every one goes through the isolated parser; none is opened by the page. */
  attachments: {
    extract(name: string, bytes: Uint8Array): Promise<ExtractionResult>;
    preview(name: string, bytes: Uint8Array): Promise<PreviewResult>;
    previewWorkspaceFile(botId: string, path: string, sessionId?: string): Promise<PreviewResult>;
    /** Checks, and where needed shrinks, a picture before it is attached to a message. */
    prepareImage(name: string, bytes: Uint8Array): Promise<PrepareImageResult>;
  };
  /** Connector credentials go in; no call returns one. */
  connectors: {
    setSecret(connectorId: string, botId: string, input: ConnectorSecretInput): Promise<void>;
    hasSecret(connectorId: string, botId: string): Promise<boolean>;
    removeSecret(connectorId: string, botId: string): Promise<void>;
    connectOAuth(connectorId: string, botId: string): Promise<OkMessage>;
    /** The system's own file dialog. Null when cancelled. The page never names a path itself. */
    pickFile(purpose: ConnectorPickFilePurpose): Promise<PickedFile | null>;
    importOpenApi(text: string): Promise<OpenApiImportResult>;
    testCall(req: ConnectorTestCallReq): Promise<ConnectorTestResult>;
    verify(connectorId: string, botId: string): Promise<ConnectorVerifyResult>;
    dbSchema(connectorId: string, botId: string): Promise<DbSchemaResult>;
    /** Asks an SSH server for its host key so the owner can compare and pin it. Nothing is sent to it. */
    probeHostKey(host: string, port: number): Promise<ProbeHostKeyResult>;
    /** The client secret of the owner's own sign-in registration for a connector. Goes to the vault; empty removes it. */
    setOAuthClientSecret(connectorId: string, value: string): Promise<void>;
    hasOAuthClientSecret(connectorId: string): Promise<boolean>;
    /** Google Sheets: signs in for the connection as it is saved, for reading only or for changes too. */
    sheetsSignIn(connectorId: string): Promise<OkMessage>;
    sheetsSignOut(connectorId: string): Promise<void>;
    /** Which spreadsheet a pasted link belongs to. Nothing is saved: that is the owner's Save. */
    sheetsLookUp(connectorId: string, link: string): Promise<SheetLookUp>;
    /** The owner's tick "Bots may add rows here without asking" for one spreadsheet in the list. The one way to set it: a save of the settings cannot. */
    sheetsLetAddRows(connectorId: string, spreadsheetId: string, on: boolean): Promise<OkMessage>;
    /** QuickBooks: opens the sign-in in the browser and answers when it is finished, which takes the pasted address. */
    quickbooksSignIn(connectorId: string): Promise<OkMessage>;
    /** How the sign-in of this connection that is under way ends, for a page that was left and opened again. Null when there is none. */
    quickbooksSignInEnds(connectorId: string): Promise<OkMessage | null>;
    /** The whole address of the page the browser ended on. False with a message when it is not that address; the sign-in then goes on waiting. */
    quickbooksPaste(connectorId: string, address: string): Promise<OkMessage>;
    /** Ends the sign-in of this connection that is under way, and no other. How it ended is what `quickbooksSignIn` answers. */
    quickbooksCancel(connectorId: string): Promise<void>;
    quickbooksSignOut(connectorId: string): Promise<QuickbooksSignOutResult>;
    quickbooksStatus(connectorId: string): Promise<QuickbooksStatus>;
  };
  /** The model runner the app starts and stops itself. */
  runtime: {
    status(): Promise<ManagedRuntimeStatus>;
    hardware(): Promise<HardwareInfo>;
    catalogue(): Promise<RuntimeCatalogue>;
    /** The system's own file dialog. Null when cancelled. The page never names a path itself. */
    pickBinary(): Promise<string | null>;
    pickModel(): Promise<string | null>;
    /** Fetches the runner and a model. Only started by the owner. Progress arrives through onStatus. */
    install(req: RuntimeInstallReq): Promise<OkMessage>;
    cancelInstall(): Promise<void>;
    start(): Promise<ManagedRuntimeStatus>;
    stop(): Promise<ManagedRuntimeStatus>;
    /** Stops the runner and deletes what the app downloaded for it. Files the owner chose themselves are not touched. */
    remove(): Promise<OkMessage>;
    onStatus(cb: (status: ManagedRuntimeStatus) => void): () => void;
  };
  insights: {
    repairCounts(): Promise<RepairCountRow[]>;
    readiness(): Promise<RoleReadiness[]>;
    onReadiness(cb: (rows: RoleReadiness[]) => void): () => void;
    /** Where bots got stuck over the last `days` days. Counts and names only. */
    friction(days: number): Promise<FrictionReport>;
  };
  /** What each task did, read from files on this computer. Names, counts and times only. */
  traces: {
    /** Newest first. */
    list(limit: number): Promise<TraceSummary[]>;
    read(traceId: string): Promise<TraceSpan[]>;
  };
  fleet: {
    board(): Promise<FleetBoard>;
    onChanged(cb: () => void): () => void;
    startTask(req: FleetTaskRequest): Promise<FleetStartResult>;
    /** False when there is no such task or it has already ended. */
    stopTask(id: string): Promise<boolean>;
    dismissInbox(id: string): Promise<void>;
  };
  /** Telegram and Slack, and Discord seen the same way. Tokens go in; no call returns one. */
  gateway: {
    /** One entry per platform. */
    status(): Promise<GatewayStatus[]>;
    onStatus(cb: (status: GatewayStatus) => void): () => void;
    /** Asks the platform who the token belongs to. Nothing is saved. */
    checkToken(platform: GatewayPlatform, tokens: GatewayTokens): Promise<GatewayTokenCheck>;
    /** Checks the tokens, saves them in the vault and starts the bot. */
    connect(platform: GatewayPlatform, tokens: GatewayTokens): Promise<GatewayStatus>;
    /** The same with the token that is saved already, after the bot was switched off. The page never sees it. */
    reconnect(platform: GatewayPlatform): Promise<GatewayStatus>;
    disconnect(platform: GatewayPlatform, forget: boolean): Promise<GatewayStatus>;
    hasToken(platform: GatewayPlatform): Promise<boolean>;
    /** `tier` is what the person may make the bot do; absent means chat only. */
    approvePairing(platform: GatewayPlatform, code: string, tier?: GatewayTier): Promise<boolean>;
    denyPairing(platform: GatewayPlatform, code: string): Promise<void>;
  };
  /** The bots' own browser windows. The page can look at and close them; it cannot drive one. */
  browser: {
    status(): Promise<BrowserStatus[]>;
    onStatus(cb: (status: BrowserStatus[]) => void): () => void;
    /** Puts a bot's browser window on screen. False when it has none open. */
    show(botId: string): Promise<boolean>;
    hide(botId: string): Promise<void>;
    close(botId: string): Promise<void>;
  };
  search: {
    /** One real search through the provider. Only started by the owner. */
    test(providerId: string): Promise<SearchTestResult>;
  };
  /** Keys for search providers and add-on servers. Values go in; no call returns one. */
  serviceSecrets: {
    set(kind: ServiceSecretKind, id: string, value: string): Promise<void>;
    has(kind: ServiceSecretKind, id: string): Promise<boolean>;
    remove(kind: ServiceSecretKind, id: string): Promise<void>;
  };
  mcp: {
    status(): Promise<McpServerStatus[]>;
    onStatus(cb: (statuses: McpServerStatus[]) => void): () => void;
    reconnect(id: string): Promise<McpServerStatus[]>;
    /** Opens the system browser to sign in at the server's own sign-in service. Resolves when the sign-in ends, however it ends. */
    signIn(id: string): Promise<OkMessage>;
    signOut(id: string): Promise<void>;
    cancelSignIn(): Promise<void>;
    authStatus(id: string): Promise<McpAuthStatus>;
  };
  plugins: {
    list(): Promise<InstalledPlugin[]>;
    /** The system's own folder dialog, then a look at the package. Null when cancelled. Nothing is installed. */
    pickAndPreview(): Promise<PluginInstallPreview | null>;
    /** Installs exactly the package that was previewed. */
    install(previewId: string): Promise<OkMessage>;
    setEnabled(name: string, on: boolean): Promise<OkMessage>;
    remove(name: string): Promise<void>;
    onChanged(cb: () => void): () => void;
  };
  skills: {
    list(): Promise<SkillSummary[]>;
    onChanged(cb: () => void): () => void;
    /** The system's own folder dialog, then the skill is copied in and kept apart until reviewed. Null when cancelled. */
    pickAndInstall(): Promise<SkillInstallResult | null>;
    review(name: string): Promise<SkillReview | null>;
    /** Marks exactly the content shown by `review` as looked at. Only ever a click in the app's window. */
    approve(name: string): Promise<OkMessage>;
    block(name: string): Promise<void>;
    remove(name: string): Promise<void>;
    proposals(): Promise<SkillProposal[]>;
    /** Installs a bot's suggestion as a skill that still has to be reviewed. */
    applyProposal(id: string): Promise<SkillInstallResult>;
    rejectProposal(id: string): Promise<void>;
  };
  /** Whether a folder's own instructions and skills may be used. Asked by the app, answered only here. */
  trust: {
    pending(): Promise<TrustPrompt[]>;
    /** False when no such question is waiting. */
    decide(folder: string, digest: string, choice: TrustChoice): Promise<boolean>;
    list(): Promise<TrustedFolder[]>;
    revoke(folder: string): Promise<void>;
    onChanged(cb: () => void): () => void;
  };
  /** Bringing a setup over from another assistant app. The folder is read by the app, never by the page. */
  importer: {
    detect(): Promise<ImportSource[]>;
    /**
     * Null when there is nothing of that kind there. Nothing is brought over yet. `sourceId` is the id of an extra
     * place `detect` found (a setup inside WSL); without it the app's usual folder is read.
     */
    preview(kind: ImportSourceKind, sourceId?: string): Promise<ImportPreview | null>;
    /** Shows the system's folder window and previews the folder the owner picks there. The page never names a path. */
    chooseFolder(kind: ImportSourceKind): Promise<ImportChooseResult>;
    apply(req: ImportApplyReq): Promise<ImportResult>;
    /** Asks where to save, then writes a bot's definition, memory and skills there. No secret is written. */
    exportBot(botId: string): Promise<ExportBotResult>;
  };
  webhooks: {
    status(): Promise<WebhookStatus>;
    onStatus(cb: (status: WebhookStatus) => void): () => void;
    /** Makes a new secret, saves it and puts it on the clipboard for the owner to paste. It is never returned. */
    newSecret(routineId: string): Promise<{ ok: boolean }>;
    setSecret(routineId: string, value: string): Promise<void>;
    hasSecret(routineId: string): Promise<boolean>;
  };
  /** Changes a bot made in a separate copy of its folder, waiting for the owner. Nothing lands without a yes per file. */
  review: {
    /** With a bot: also whether that bot's own folder can be reviewed. */
    status(botId?: string): Promise<ReviewAvailability>;
    list(): Promise<ReviewSummary[]>;
    /** Null when there is no such review. */
    read(id: string): Promise<ReviewDetail | null>;
    /** Applies the accepted files to the owner's folder and drops the rejected ones. Only ever a click in the app's window. */
    decide(id: string, decisions: ReviewDecision[]): Promise<ReviewApplyReport>;
    /** Throws the whole review away. The owner's folder is not touched. */
    discard(id: string): Promise<void>;
    onChanged(cb: () => void): () => void;
  };
  /** The owner's own coding programs (Claude Code, Codex CLI, GitHub Copilot CLI), run as they are. */
  engines: {
    status(): Promise<EngineStatus[]>;
    /** Looks for the programs on this computer again. */
    detect(): Promise<EngineStatus[]>;
    /** The system's own file dialog. Null when cancelled. The page never names a path itself. */
    pickBinary(engine: EngineId): Promise<string | null>;
  };
  flows: {
    /** Newest first. */
    runs(): Promise<FlowRunSummary[]>;
    read(runId: string): Promise<FlowRun | null>;
    /** How many turns the flow would start, before anything runs. */
    estimate(flowId: string, input?: string): Promise<FlowEstimate>;
    start(flowId: string, input?: string): Promise<FlowStartResult>;
    /** False when there is no such run or it has already ended. */
    stop(runId: string): Promise<boolean>;
    resume(runId: string): Promise<FlowStartResult>;
    onChanged(cb: () => void): () => void;
  };
  /** Goals a lead bot works on: the plan as a tree of tasks, live. */
  goals: {
    /** Newest first. */
    list(): Promise<Goal[]>;
    start(req: GoalStartRequest): Promise<GoalStartResult>;
    /** Stops the lead and every task. False when there is no such goal or it has ended. */
    stop(id: string): Promise<boolean>;
    /** Stops one task; the rest of the goal goes on. */
    stopTask(id: string, taskId: string): Promise<boolean>;
    /** Continues a goal that was interrupted when the app closed. */
    resume(id: string): Promise<GoalActionResult>;
    dismiss(id: string): Promise<boolean>;
    onChanged(cb: () => void): () => void;
  };
  desktop: {
    status(): Promise<DesktopStatus>;
    onStatus(cb: (status: DesktopStatus) => void): () => void;
  };
  /** Speech in and out. What is heard goes into the message box for the owner to send; audio is never kept. */
  voice: {
    status(): Promise<VoiceStatus>;
    transcribe(req: { mime: string; bytes: Uint8Array }): Promise<VoiceTranscript>;
    /** One part (sentence) of the text per call; the answer says whether more follow. */
    speak(req: { text: string; part?: number }): Promise<VoiceSpeech>;
    /** One real call to the speech service. Only started by the owner. */
    test(kind: VoiceKind): Promise<OkMessage>;
    onQuickEntry(cb: (text: string) => void): () => void;
  };
  /** The optional hosted relay. There is none yet: every call answers "not available" and nothing is contacted. */
  relay: {
    status(): Promise<RelayStatus>;
    startPairing(): Promise<RelayPairingResult>;
    /** The owner confirms that both devices show the same six digits. */
    confirmPairing(sas: string): Promise<OkMessage>;
    cancelPairing(): Promise<void>;
    unpair(peerId: string): Promise<void>;
    /** Checked on this computer; nothing is contacted. Empty removes the licence. */
    setLicence(text: string): Promise<LicenceStatus>;
    planLines(): Promise<PlanLine[]>;
    onStatus(cb: (status: RelayStatus) => void): () => void;
  };
  /** Signing in to a model provider with a subscription. Tokens stay in the main process; no call returns one. */
  signIn: {
    status(route: SignInRouteId): Promise<SignInStatus>;
    /** Opens the system browser. Resolves when the sign-in ends, however it ends. */
    start(route: SignInRouteId): Promise<SignInResult>;
    cancel(): Promise<void>;
    signOut(route: SignInRouteId): Promise<void>;
  };
  chat: {
    send(req: ChatStartRequest): void;
    abort(turnId: string): void;
    /** Adds guidance to a running turn. Ignored when the turn has ended. */
    steer(turnId: string, text: string): void;
    setControls(sessionId: string, controls: ChatControlsPatch): void;
    /** The owner is typing in this conversation. Says only that, never what. */
    typing(sessionId: string): void;
    onEvent(cb: (msg: ChatHostMessage) => void): () => void;
  };
}

export interface RoutineRunFinished {
  run: RoutineRun;
  routineName: string;
}

/**
 * Values that exist only so automated tests can point the host at mock
 * servers. Read in one place (main/testOverrides.ts) and never in a packaged build.
 */
export const HostTestOverrides = z.object({
  scanTargets: z
    .object({
      subnets: z.array(z.string().max(64)).max(16).optional(),
      extraHosts: z.array(z.string().max(255)).max(64).optional(),
      ports: z.array(z.number().int().min(1).max(65535)).max(64).optional(),
      /**
       * Loopback ports the instant "this PC" detection looks at instead of
       * the well-known ones, so a test neither depends on nor finds whatever
       * model app happens to run on the machine. Absent means none.
       */
      localPorts: z.array(z.number().int().min(1).max(65535)).max(64).optional(),
    })
    .optional(),
  /**
   * Provider base URL -> the mock server that stands in for it. Lets the
   * online-provider path be tested without contacting the real service.
   */
  providerBaseUrls: z.record(z.string().url(), z.string().url()).optional(),
  /** Base URL of a mock Discord REST server; its /gateway/bot answer names the gateway. */
  discordApiBase: z.string().url().optional(),
  /** Shortens the stream watchdogs so a hang can be tested in milliseconds. */
  streamTimeouts: z
    .object({
      firstOutputMs: z.number().int().min(1).optional(),
      stallMs: z.number().int().min(1).optional(),
      wallClockMs: z.number().int().min(1).optional(),
    })
    .optional(),
  /** Replaces the retry back-off schedule, one delay per attempt. */
  retryDelaysMs: z.array(z.number().int().min(0).max(60_000)).max(16).optional(),
  schedulerTickMs: z.number().int().min(10).max(600_000).optional(),
  /** Shortens the waits before a bot carries on by itself with a background job that came back (fleet/carryOn.ts). */
  carryOn: z
    .object({
      gatherMs: z.number().int().min(1).max(600_000).optional(),
      gatherMaxMs: z.number().int().min(1).max(600_000).optional(),
      startMs: z.number().int().min(1).max(600_000).optional(),
      typingMs: z.number().int().min(1).max(600_000).optional(),
      retryMs: z.number().int().min(1).max(600_000).optional(),
    })
    .strict()
    .optional(),
  /**
   * Hostname -> "127.0.0.1:port". Lets the web-fetch path be exercised
   * against a local mock while every address check still runs. Targets must
   * be loopback; main drops the whole map otherwise.
   */
  ssrfTestHosts: z.record(z.string().min(1).max(253), z.string().regex(/^127\.0\.0\.1:\d{1,5}$/)).optional(),
  forceRunner: z.enum(['restricted-process', 'linux-namespaces']).optional(),
  /**
   * Windows, the end-to-end tests only. `file` is where the command container's remembered check is read from
   * and written to, instead of the app's data folder: every test starts on a new, empty profile, and with this
   * one real check at the start of the whole run (test/e2e/globalSetup.ts) serves them all. With `trust` a
   * result found there is not checked again by each start of the app.
   */
  containerCheck: z.object({ file: z.string().min(1).max(4096), trust: z.boolean().optional() }).optional(),
  /** Makes node:sqlite look missing, to exercise the fallbacks. */
  disableSqlite: z.boolean().optional(),
  /** How long a model check waits for a model that may still be loading, instead of five minutes. */
  healthColdLoadMs: z.number().int().min(100).max(600_000).optional(),
  /** After how long without a first word a model check says "the model may be loading", instead of eight seconds. */
  healthLoadingHintMs: z.number().int().min(10).max(60_000).optional(),
  /**
   * For the model download: what the computer's memory and the free space where Ollama keeps its models are taken
   * to be, so a test does not depend on the machine it runs on, and a shorter wait before a download that stands
   * still is given up.
   */
  modelDownload: z
    .object({ memoryBytes: z.number().int().min(0).optional(), freeBytes: z.number().int().min(0).optional(), stallMs: z.number().int().min(50).max(3_600_000).optional() })
    .strict()
    .optional(),
  subagentTimeoutMs: z.number().int().min(1).max(3_600_000).optional(),
  /** Base URLs of mock Gmail, Microsoft Graph and Google Calendar servers. Http loopback only; main drops anything else. */
  mailApiBases: z
    .object({ gmail: z.string().url().optional(), graph: z.string().url().optional(), googleCalendar: z.string().url().optional() })
    .optional(),
  /** Mail server name -> "127.0.0.1:port", the same shape and the same loopback-only rule as ssrfTestHosts. */
  mailTestHosts: z.record(z.string().min(1).max(253), z.string().regex(/^127\.0\.0\.1:\d{1,5}$/)).optional(),
  /** Path of a PEM file holding the test certificate authority the mock mail servers' certificates chain to. */
  mailTestCaFile: z.string().min(1).max(4096).optional(),
  /** Replaces every mailbox's poll interval. */
  mailPollMs: z.number().int().min(50).max(600_000).optional(),
  /** Base URL of a mock Telegram Bot API server. Http loopback only; main drops anything else. */
  telegramApiBase: z.string().url().optional(),
  /** Base URL of a mock Slack Web API server; it also permits the `ws://127.0.0.1` socket address that server hands out. */
  slackApiBase: z.string().url().optional(),
  /** Base URL of a mock Google Sheets server. Http loopback only; main drops anything else. */
  googleSheetsApiBase: z.string().url().optional(),
  /** Base URL of a mock QuickBooks server, for the test company and real books alike. Http loopback only; main drops anything else. */
  quickbooksApiBase: z.string().url().optional(),
  /** Search provider kind -> the mock server that stands in for it. Http loopback only. */
  searchApiBases: z.partialRecord(z.enum(['searxng', 'brave', 'tavily']), z.string().url()).optional(),
  managedRuntime: z
    .object({
      /** Where the runner and models are "downloaded" from. Http loopback only. */
      downloadBase: z.string().url().optional(),
      /** A JSON catalogue used in place of the built-in one. */
      cataloguePath: z.string().min(1).max(4096).optional(),
      /** Lets a `.mjs` stand-in for the runner be started with the app's own executable. */
      nodeBinary: z.boolean().optional(),
    })
    .strict()
    .optional(),
  /** Replaces the wait between two polls of a messaging platform. */
  gatewayPollMs: z.number().int().min(10).max(600_000).optional(),
  /** Replaces the wait between two looks at the watched folders. */
  folderPollMs: z.number().int().min(10).max(600_000).optional(),
  mcpConnectTimeoutMs: z.number().int().min(10).max(600_000).optional(),
  /** Replaces the wait before the roles' models are first checked. */
  readinessDelayMs: z.number().int().min(0).max(600_000).optional(),
  /** Finding memory by meaning: replaces the wait after the start, the one after a change, and the first wait after a failure. */
  memoryMeaning: z
    .object({ startMs: z.number().int().min(0).max(600_000).optional(), changeMs: z.number().int().min(0).max(600_000).optional(), retryMs: z.number().int().min(10).max(3_600_000).optional() })
    .strict()
    .optional(),
  // ----- Phase 3 -----
  /** Stand-ins for programs the host starts itself: a git with a known version, a fake docker. Absolute paths. */
  programPaths: z
    .object({ git: z.string().min(1).max(4096).optional(), docker: z.string().min(1).max(4096).optional() })
    .strict()
    .optional(),
  /** Replaces every engine's time limit. */
  engineTimeoutMs: z.number().int().min(50).max(3_600_000).optional(),
  /** Replaces the age after which an abandoned worktree is cleared away. */
  worktreeStaleMs: z.number().int().min(0).max(604_800_000).optional(),
  /** Replaces the time after which an IMAP IDLE is renewed. */
  imapIdleRefreshMs: z.number().int().min(50).max(3_600_000).optional(),
  /** Replaces the wait before a workflow step is tried again. */
  flowRetryDelayMs: z.number().int().min(0).max(600_000).optional(),
});
export type HostTestOverrides = z.infer<typeof HostTestOverrides>;

/**
 * main <-> agent host control channel (utilityProcess parentPort).
 * The host asks main for secrets, settings, approvals, sandbox policy and
 * audit writes; main asks the host to run provider and integration work
 * (detection, scans, health checks, the Discord bot) so that main makes no
 * outside calls itself. Policy lives in main: the host only asks.
 */
const RequestId = z.string().min(1).max(96);

/**
 * 'broker': the host does not want the secret itself. Main answers with a
 * handle that is worth nothing except on a request made through
 * `broker.fetch` to the one destination the secret belongs to. Absent means
 * the raw value, which main gives only where no proxy can attach it.
 */
const SecretVia = z.literal('broker').optional();

export const SecretResolveRequest = z.union([
  /**
   * 'provider' (the default): `key` is a provider id and the secret is
   * released only for that provider's saved endpoint. `keyId` picks one of
   * the provider's credentials: its own id or one of its `extraKeyIds`.
   */
  z.object({
    type: z.literal('secret.resolve'),
    requestId: RequestId,
    scope: z.literal('provider').optional(),
    key: z.string().max(128),
    keyId: z.string().max(128).optional(),
    via: SecretVia,
  }),
  /** `key` is an IntegrationId. Never resolves a provider's or a bot's secret. */
  z.object({
    type: z.literal('secret.resolve'),
    requestId: RequestId,
    scope: z.literal('integration'),
    key: z.string().max(128),
    via: SecretVia,
  }),
  /** Released only when the bot's definition lists this name for this origin and the value was saved for it. */
  z.object({
    type: z.literal('secret.resolve'),
    requestId: RequestId,
    scope: z.literal('bot'),
    botId: BotId,
    name: SecretKey,
    origin: z.string().max(2048),
    via: SecretVia,
  }),
  /**
   * A mailbox's credential, for one use. Main releases it only when the
   * mailbox exists and is switched on and, where a bot is named, that bot was
   * granted exactly this use. `sync` names no bot: it is the app's own
   * background fetch. The reply's value is a JSON MailboxCredential; an OAuth
   * mailbox yields a short-lived access token and never the refresh token.
   */
  z.object({
    type: z.literal('secret.resolve'),
    requestId: RequestId,
    scope: z.literal('mailbox'),
    mailboxId: MailboxId,
    botId: BotId.optional(),
    use: MailUse,
    /** The service refused the token released before: fetch a new one instead of handing the saved one over again. */
    fresh: z.boolean().optional(),
    via: SecretVia,
  }),
  /** A connector's credential for one bot. The reply's value is a JSON ConnectorCredential. */
  z.object({
    type: z.literal('secret.resolve'),
    requestId: RequestId,
    scope: z.literal('connector'),
    connectorId: ConnectorId,
    botId: BotId,
    via: SecretVia,
  }),
  /**
   * The key of a search provider or of an add-on server reached over the
   * network. Released only for the origin that provider or server points at
   * now, exactly like a model provider's key.
   */
  z.object({
    type: z.literal('secret.resolve'),
    requestId: RequestId,
    scope: z.literal('service'),
    kind: ServiceSecretKind,
    id: z.string().regex(ID_PATTERN).max(24),
    via: SecretVia,
  }),
]);
export type SecretResolveRequest = z.infer<typeof SecretResolveRequest>;

/**
 * One outgoing request main makes on the host's behalf. Any broker handle in
 * the headers or the URL is replaced by the secret it stands for, but only
 * when the request goes to that secret's own destination; otherwise the
 * request is refused and nothing is sent. Answered by a stream: one
 * `broker.head`, any number of `broker.chunk`, one `broker.end`.
 */
export const BrokerFetchRequest = z.object({
  type: z.literal('broker.fetch'),
  requestId: RequestId,
  url: z.string().min(1).max(BROKER_MAX_URL_CHARS),
  // The last two are the reading methods of calendar and contacts servers (RFC 4918, RFC 3253).
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'PROPFIND', 'REPORT']),
  headers: z.record(z.string().min(1).max(256), z.string().max(16_384)).refine((headers) => Object.keys(headers).length <= BROKER_MAX_HEADERS, 'Too many headers.'),
  body: z
    .instanceof(Uint8Array)
    .refine((bytes) => bytes.byteLength <= BROKER_MAX_BODY_BYTES, 'The request body is too large.')
    .optional(),
  /**
   * The address the host's own checks resolved the name to. Over https main connects to exactly this one and to no
   * other; over plain http it resolves the name and checks every answer itself, and does not take this one.
   */
  pinnedAddress: z.string().min(1).max(64).optional(),
  timeoutMs: z.number().int().min(100).max(3_600_000).optional(),
});

export const HostControlRequest = z.union([
  SecretResolveRequest,
  z.object({ type: z.literal('settings.snapshot'), requestId: RequestId }),
  /** Answered by `approval.decided`, possibly much later. An unattended request is answered `queued` at once. */
  z.object({ type: z.literal('approval.request'), requestId: RequestId, input: ApprovalRequestInput }),
  /**
   * Presented immediately before an approved action runs: the token main issued and the exact payload about
   * to be acted on. Answered by `approval.redeemed`. Main says yes once per token, and only for that payload.
   */
  z.object({ type: z.literal('approval.redeem'), requestId: RequestId, token: ApprovalToken, payload: z.unknown() }),
  /** The turn that asked is gone; withdraw the request. No reply. */
  z.object({ type: z.literal('approval.cancel'), approvalRequestId: RequestId }),
  /** Withdraw everything a run still has waiting. No reply. */
  z.object({ type: z.literal('approval.cancelRun'), runId: OpaqueId }),
  z.object({ type: z.literal('audit.append'), requestId: RequestId, entry: AuditInput }),
  /**
   * With `worktreeId` the answer is the bot's policy with its writes moved to that review worktree and its real
   * folder made read-only. Main checks that the worktree exists under that bot's own folder; the host cannot
   * name a path. Main makes the bot's folder if it is not there, unless `look` says that nothing is about to run.
   */
  z.object({ type: z.literal('policy.sandbox'), requestId: RequestId, botId: BotId, worktreeId: WorktreeId.optional(), look: z.literal(true).optional() }),
  /** No reply. Main merges it into settings: the host never writes settings. */
  z.object({
    type: z.literal('compat.learned'),
    providerId: SecretKey,
    modelId: z.string().min(1).max(256),
    learned: LearnedCompat,
  }),
  /**
   * No reply. The model chosen for finding memory by meaning is passed on to a service on the internet by now
   * (shared/meaning.ts). Main takes the choice out of the settings, if it is still this one; it can only end it.
   */
  z.object({ type: z.literal('meaning.passedOn'), model: ModelRef }),
  /** One job for the isolated parser, which only main can start. The bytes are already in quarantine under `job.sha256`. Answered by `parser.done`. */
  z.object({ type: z.literal('parser.run'), requestId: RequestId, job: ParserJob }),
  /** A picture in quarantine, checked and shrunk to fit by the image worker. Answered by `image.prepared`. */
  z.object({
    type: z.literal('image.prepare'),
    requestId: RequestId,
    sha256: Sha256Hex,
    maxEdge: z.number().int().min(16).max(8192),
    maxBytes: z.number().int().min(1024).max(20 * 1024 * 1024),
  }),
  BrokerFetchRequest,
  /** The host no longer wants the answer to a `broker.fetch`. No reply. */
  z.object({ type: z.literal('broker.abort'), fetchId: RequestId }),
  /** One step for a bot's browser window, which only main owns. Answered by `browser.result`. */
  z.object({ type: z.literal('browser.command'), requestId: RequestId, botId: BotId, command: BrowserCommand }),
  /** The skills that are reviewed and switched on for a bot. Answered by `skills.listed`. */
  z.object({ type: z.literal('skills.list'), requestId: RequestId, botId: BotId }),
  /** The text of one of a bot's skills, or of one other file in it. Answered by `skills.content`. */
  z.object({ type: z.literal('skills.read'), requestId: RequestId, botId: BotId, name: SkillName, file: z.string().min(1).max(512).optional() }),
  /** A bot suggests a skill. It waits for the owner; nothing is installed. Answered by `skills.proposed`. */
  z.object({ type: z.literal('skills.propose'), requestId: RequestId, botId: BotId, name: SkillName, body: z.string().min(1).max(SKILL_BODY_MAX_CHARS) }),
  /**
   * Asks whether the owner trusted this folder with exactly these files. An
   * 'untrusted' answer also puts the question to the owner; the host can ask
   * and can never answer. Answered by `trust.checked`.
   */
  z.object({
    type: z.literal('trust.check'),
    requestId: RequestId,
    botId: BotId,
    folder: z.string().min(1).max(4096),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    files: z.array(z.string().min(1).max(512)).max(64),
  }),
  /** The containment rules for a service the host runs (an add-on server). Answered by `policy.service`. */
  z.object({ type: z.literal('policy.service'), requestId: RequestId, kind: z.literal('mcp'), id: McpServerId }),
  /** The places on this computer nothing is ever opened in for a bot, whatever a setting says. Answered by `policy.protected`. */
  z.object({ type: z.literal('policy.protected'), requestId: RequestId }),
  /** What this computer has, for choosing a runner and a model size. Answered by `system.hardware`. */
  z.object({ type: z.literal('system.hardware'), requestId: RequestId }),
  /**
   * The certificate authorities in this computer's own store (Windows), asked for only when the host's own
   * reading of the store came back with nothing. Answered by `system.trustRoots`.
   */
  z.object({ type: z.literal('system.trustRoots'), requestId: RequestId }),
  /**
   * No reply. The managed runner is up (or gone): main adds, updates or
   * removes the one provider entry it owns. The address is always loopback
   * and is built by main from the port; the host cannot name a host.
   */
  z.object({
    type: z.literal('runtime.provider'),
    port: z.number().int().min(1).max(65535),
    model: z.string().min(1).max(256),
    perSlotContext: z.number().int().min(1024).max(2_000_000),
  }),
  z.object({ type: z.literal('runtime.provider'), remove: z.literal(true) }),
  /**
   * No reply. What the command runner can do has just become another answer (the protective container's check
   * ended, or disagrees with the result remembered from an earlier start). Main forgets what it believed at
   * once, so that nothing is allowed on the old answer, and asks `exec.status` again.
   */
  z.object({ type: z.literal('exec.changed') }),
  /** One step for the desktop driver, which only main owns. Main decides whether it may happen. Answered by `desktop.result`. */
  z.object({ type: z.literal('desktop.command'), requestId: RequestId, botId: BotId, command: DesktopCommand }),
  /** Asks main to check that a bot's browser window can be made and is isolated. Answered by `browser.checked`. */
  z.object({ type: z.literal('browser.selfCheck'), requestId: RequestId }),
  /**
   * Somebody pressed a button under one of the bot's approval messages on Discord (shared/discordApprovals.ts).
   * The host only reports it; main checks who, where and with which code, and decides. Answered by
   * `discord.approvalPressed`, which says what to tell the presser and nothing about the request.
   */
  z.object({ type: z.literal('discord.approvalPress'), requestId: RequestId, press: DiscordApprovalPress }),
  /** The same for a button in the owner's private chat on Telegram (shared/telegramDm.ts). Answered by `telegram.approvalPressed`. */
  z.object({ type: z.literal('telegram.approvalPress'), requestId: RequestId, press: TelegramApprovalPress }),
]);
export type HostControlRequest = z.infer<typeof HostControlRequest>;
export type BrokerFetchRequest = z.infer<typeof BrokerFetchRequest>;

/** Why a scoped secret was not released. Never carries anything about the secret itself. */
export type SecretRefusal = 'needs-sign-in' | 'not-granted' | 'unknown' | 'vault' | 'not-answering';

export type PreparedImage =
  | { ok: true; mediaType: 'image/png' | 'image/jpeg' | 'image/webp'; dataBase64: string; width: number; height: number }
  | { ok: false; reason: string };

export type HostControlResponse =
  | { type: 'secret.resolved'; requestId: string; value: string | null; reason?: SecretRefusal }
  | { type: 'parser.done'; requestId: string; reply: ParserReply }
  | { type: 'image.prepared'; requestId: string; result: PreparedImage }
  | { type: 'settings.snapshot'; requestId: string; settings: Settings }
  | { type: 'approval.decided'; requestId: string; decision: ApprovalDecision }
  | { type: 'approval.redeemed'; requestId: string; ok: boolean }
  | { type: 'audit.appended'; requestId: string; seq: number }
  | { type: 'policy.sandbox'; requestId: string; policy: SandboxPolicy | null }
  | { type: 'browser.result'; requestId: string; result: BrowserResult }
  | { type: 'skills.listed'; requestId: string; skills: SkillIndexEntry[] }
  | { type: 'skills.content'; requestId: string; content: SkillContent | null }
  | { type: 'skills.proposed'; requestId: string; result: SkillInstallResult }
  | { type: 'trust.checked'; requestId: string; answer: TrustAnswer }
  | { type: 'policy.service'; requestId: string; policy: SandboxPolicy | null }
  /** Null when they could not be worked out: then nothing that depends on them is opened. */
  | { type: 'policy.protected'; requestId: string; paths: string[] | null }
  | { type: 'system.hardware'; requestId: string; hardware: HardwareInfo | null }
  /** Certificates as base64 of their DER form. Empty when the store could not be read or this is not Windows. */
  | { type: 'system.trustRoots'; requestId: string; roots: string[] }
  | { type: 'desktop.result'; requestId: string; result: DesktopResult }
  | { type: 'browser.checked'; requestId: string; ok: boolean; reason?: string }
  | { type: 'discord.approvalPressed'; requestId: string; verdict: DiscordApprovalVerdict }
  | { type: 'telegram.approvalPressed'; requestId: string; verdict: DiscordApprovalVerdict };

/** The start of an answer to `broker.fetch`. Response headers that could carry a credential back are removed by main. */
export type BrokerHead =
  | { ok: true; status: number; statusText: string; headers: Record<string, string> }
  | { ok: false; error: BrokerErrorKind; message: string };

/** main -> host: the answer to one `broker.fetch`, in order. Routed by `requestId`; it is not a single reply. */
export type BrokerStreamMessage =
  | ({ type: 'broker.head'; requestId: string } & BrokerHead)
  | { type: 'broker.chunk'; requestId: string; bytes: Uint8Array }
  | { type: 'broker.end'; requestId: string; error?: string };

/** What main may ask the host to do. Parsed with zod on the host side. */
export const HostRpcCall = z.discriminatedUnion('method', [
  z.object({ method: z.literal('providers.detect') }),
  z.object({ method: z.literal('providers.listModels'), providerId: SecretKey }),
  z.object({ method: z.literal('providers.scanNetwork') }),
  z.object({ method: z.literal('providers.revalidate') }),
  z.object({ method: z.literal('providers.forgetScan') }),
  z.object({ method: z.literal('providers.healthCheck'), model: ModelRef }),
  z.object({ method: z.literal('providers.cancelHealthCheck'), model: ModelRef }),
  z.object({ method: z.literal('discord.checkToken'), token: DiscordToken }),
  z.object({ method: z.literal('discord.start') }),
  z.object({ method: z.literal('discord.stop') }),
  z.object({ method: z.literal('discord.status') }),
  z.object({ method: z.literal('discord.approvePairing'), code: DiscordPairingCode }),
  z.object({ method: z.literal('discord.denyPairing'), code: DiscordPairingCode }),
  /**
   * Post one message into the direct-message conversation with the owner's account, or take the buttons off
   * one the bot posted there (shared/discordApprovals.ts). Text and buttons are written by main; the host
   * carries them to Discord and keeps nothing of them. Answered `{ ok: false }` while the bot is not online.
   */
  z.object({ method: z.literal('discord.approvalPost'), message: DiscordApprovalPost }),
  z.object({ method: z.literal('discord.approvalEdit'), edit: DiscordApprovalEdit }),
  /**
   * Post one message of a scheduled task's result into the owner's direct messages (shared/discordResults.ts).
   * Main decided that it may go and wrote the text. Answered with `DiscordResultPosted`.
   */
  z.object({ method: z.literal('discord.resultPost'), message: DiscordResultPost }),
  /**
   * The owner has just taken back what the message on its way was sent for. The host does not post it if it has
   * not begun to; what became of it is still the answer to `discord.resultPost`.
   */
  z.object({ method: z.literal('discord.resultWithdraw') }),
  /**
   * The same for the owner's private chat with their bot on Telegram (shared/telegramDm.ts). There is no call to take
   * a result back: Telegram needs one request, and the host has begun it when this arrives.
   */
  z.object({ method: z.literal('telegram.approvalPost'), message: TelegramApprovalPost }),
  z.object({ method: z.literal('telegram.approvalEdit'), edit: TelegramApprovalEdit }),
  z.object({ method: z.literal('telegram.resultPost'), message: TelegramResultPost }),
  z.object({ method: z.literal('providers.selfCheck') }),
  z.object({ method: z.literal('providers.identify'), input: IdentifyReq.shape.input }),
  z.object({ method: z.literal('sessions.list') }),
  z.object({ method: z.literal('sessions.read'), id: SessionId }),
  z.object({ method: z.literal('sessions.remove'), id: SessionId }),
  z.object({ method: z.literal('memory.list'), scope: MemoryScopeId }),
  z.object({ method: z.literal('memory.read'), scope: MemoryScopeId, path: MemoryPath }),
  z.object({
    method: z.literal('memory.write'),
    scope: MemoryScopeId,
    path: MemoryPath,
    content: z.string().max(MEMORY_WRITE_MAX_CHARS),
    expectedHash: z.string().max(128).optional(),
  }),
  z.object({ method: z.literal('memory.reset'), scope: MemoryScopeId }),
  /** `folder` was chosen by the user in main's own dialog; the page cannot name it. */
  z.object({ method: z.literal('memory.exportTo'), scope: MemoryScopeId, folder: z.string().min(1).max(4096) }),
  z.object({ method: z.literal('memory.search'), scope: MemoryScopeId, query: z.string().min(1).max(500) }),
  z.object({ method: z.literal('memory.proposals') }),
  z.object({ method: z.literal('memory.applyProposal'), id: OpaqueId, facts: MemoryApplyReq.shape.facts }),
  z.object({ method: z.literal('memory.rejectProposal'), id: OpaqueId }),
  z.object({ method: z.literal('memory.meaning') }),
  z.object({ method: z.literal('memory.meaningModels') }),
  z.object({ method: z.literal('routines.list') }),
  z.object({ method: z.literal('routines.save'), routine: Routine }),
  z.object({ method: z.literal('routines.remove'), id: OpaqueId }),
  z.object({ method: z.literal('routines.history'), id: OpaqueId, limit: z.number().int().min(1).max(200) }),
  z.object({ method: z.literal('routines.runNow'), id: OpaqueId }),
  z.object({ method: z.literal('routines.status') }),
  /** The computer woke from sleep: the scheduler looks at once for times that passed meanwhile. */
  z.object({ method: z.literal('routines.wake') }),
  z.object({ method: z.literal('usage.summary') }),
  z.object({ method: z.literal('runs.list') }),
  z.object({ method: z.literal('runs.stop'), runId: OpaqueId }),
  z.object({ method: z.literal('files.recentlyDeleted'), botId: BotId }),
  z.object({ method: z.literal('files.restoreDeleted'), botId: BotId, id: OpaqueId }),
  z.object({ method: z.literal('files.taskChanges'), taskId: OpaqueId }),
  z.object({ method: z.literal('files.undoTask'), taskId: OpaqueId }),
  z.object({ method: z.literal('exec.status') }),
  z.object({ method: z.literal('providers.contextFixOffer'), model: ModelRef }),
  z.object({ method: z.literal('providers.applyContextFix'), model: ModelRef }),
  z.object({ method: z.literal('providers.modelDownload') }),
  z.object({ method: z.literal('providers.startModelDownload'), req: StartModelDownloadReq }),
  z.object({ method: z.literal('providers.cancelModelDownload') }),
  z.object({ method: z.literal('mail.status') }),
  /**
   * Checks an account that is not saved yet. The password travels in this one
   * call only, exactly as a Discord token does in `discord.checkToken`, and
   * the host keeps nothing of it.
   */
  z.object({ method: z.literal('mail.verifyImap'), mailbox: MailboxConfig, secret: z.string().min(1).max(1024) }),
  z.object({ method: z.literal('mail.syncNow'), mailboxId: MailboxId }),
  z.object({ method: z.literal('mail.purge'), mailboxId: MailboxId }),
  /** Stops syncing a mailbox that is being disconnected; with `purge` its local copy is deleted too. */
  z.object({ method: z.literal('mail.forget'), mailboxId: MailboxId, purge: z.boolean() }),
  z.object({ method: z.literal('mail.listMessages'), query: MailQuery }),
  z.object({ method: z.literal('mail.readMessage'), mailboxId: MailboxId, messageId: MailMessageId }),
  z.object({ method: z.literal('mail.releaseHeld'), mailboxId: MailboxId, messageId: MailMessageId }),
  z.object({ method: z.literal('mail.listDrafts') }),
  z.object({ method: z.literal('mail.saveDraft'), edit: MailDraftEdit }),
  z.object({ method: z.literal('mail.discardDraft'), id: MailDraftId }),
  z.object({ method: z.literal('mail.requestSend'), draftId: MailDraftId }),
  z.object({ method: z.literal('mail.previewAttachment'), mailboxId: MailboxId, messageId: MailMessageId, attachmentId: MailAttachmentId }),
  z.object({
    method: z.literal('mail.releaseAttachment'),
    mailboxId: MailboxId,
    messageId: MailMessageId,
    attachmentId: MailAttachmentId,
    botId: BotId,
  }),
  z.object({ method: z.literal('attachments.previewWorkspaceFile'), botId: BotId, path: z.string().min(1).max(4096), sessionId: SessionId.optional() }),
  z.object({ method: z.literal('connectors.importOpenApi'), text: z.string().min(1).max(MAX_PICKED_TEXT_BYTES) }),
  z.object({ method: z.literal('connectors.testCall'), req: ConnectorTestCallReq }),
  z.object({ method: z.literal('connectors.verify'), connectorId: ConnectorId, botId: BotId }),
  z.object({ method: z.literal('connectors.dbSchema'), connectorId: ConnectorId, botId: BotId }),
  z.object({ method: z.literal('connectors.probeHostKey'), host: ProbeHostKeyReq.shape.host, port: ProbeHostKeyReq.shape.port }),
  // ----- Phase 2 -----------------------------------------------------------
  z.object({ method: z.literal('runtime.status') }),
  z.object({ method: z.literal('runtime.hardware') }),
  z.object({ method: z.literal('runtime.catalogue') }),
  z.object({ method: z.literal('runtime.install'), req: RuntimeInstallReq }),
  z.object({ method: z.literal('runtime.cancelInstall') }),
  z.object({ method: z.literal('runtime.start') }),
  z.object({ method: z.literal('runtime.stop') }),
  z.object({ method: z.literal('runtime.remove') }),
  z.object({ method: z.literal('insights.repairCounts') }),
  z.object({ method: z.literal('insights.readiness') }),
  z.object({ method: z.literal('traces.list'), limit: TraceListReq.shape.limit }),
  z.object({ method: z.literal('traces.read'), traceId: TraceReadReq.shape.traceId }),
  z.object({ method: z.literal('fleet.board') }),
  z.object({ method: z.literal('fleet.startTask'), req: FleetTaskRequest }),
  z.object({ method: z.literal('fleet.stopTask'), id: OpaqueId }),
  z.object({ method: z.literal('fleet.dismissInbox'), id: OpaqueId }),
  /**
   * Checks tokens that are not saved yet. They travel in this one call only,
   * exactly as a Discord token does in `discord.checkToken`, and the host
   * keeps nothing of them.
   */
  z.object({ method: z.literal('gateway.checkToken'), platform: GatewayPlatform, tokens: GatewayTokens }),
  z.object({ method: z.literal('gateway.start'), platform: GatewayPlatform }),
  z.object({ method: z.literal('gateway.stop'), platform: GatewayPlatform }),
  /** Without a platform: one status per platform. */
  z.object({ method: z.literal('gateway.status'), platform: GatewayPlatform.optional() }),
  z.object({ method: z.literal('gateway.approvePairing'), platform: GatewayPlatform, code: GatewayPairingCode }),
  z.object({ method: z.literal('gateway.denyPairing'), platform: GatewayPlatform, code: GatewayPairingCode }),
  z.object({ method: z.literal('search.test'), providerId: SearchProviderIdReq.shape.providerId }),
  z.object({ method: z.literal('mcp.status') }),
  z.object({ method: z.literal('mcp.reconnect'), id: McpServerId }),
  /** Answered once no program of this add-on server is running any more, so that its files can be deleted. */
  z.object({ method: z.literal('mcp.release'), id: McpServerId }),
  /** Something happened in the main process (a signed webhook arrived) that starts a routine. The event is untrusted input. */
  z.object({ method: z.literal('routines.fireEvent'), routineId: OpaqueId, event: RoutineEvent }),
  /** The set of reviewed skills changed in main; the host drops what it had read. */
  z.object({ method: z.literal('skills.changed') }),
  // ----- Phase 3 -----------------------------------------------------------
  z.object({ method: z.literal('review.status'), botId: BotId.optional() }),
  z.object({ method: z.literal('review.list') }),
  z.object({ method: z.literal('review.read'), id: WorktreeId }),
  z.object({ method: z.literal('review.decide'), id: WorktreeId, decisions: z.array(ReviewDecision).min(1).max(MAX_REVIEW_DECISIONS) }),
  z.object({ method: z.literal('review.discard'), id: WorktreeId }),
  z.object({ method: z.literal('engines.status') }),
  z.object({ method: z.literal('engines.detect') }),
  z.object({ method: z.literal('flows.runs') }),
  z.object({ method: z.literal('flows.read'), runId: OpaqueId }),
  z.object({ method: z.literal('flows.estimate'), flowId: FlowId, input: z.string().max(20_000).optional() }),
  z.object({ method: z.literal('flows.start'), flowId: FlowId, input: z.string().max(20_000).optional() }),
  z.object({ method: z.literal('flows.stop'), runId: OpaqueId }),
  z.object({ method: z.literal('flows.resume'), runId: OpaqueId }),
  z.object({ method: z.literal('goals.list') }),
  z.object({ method: z.literal('goals.start'), req: GoalStartRequest }),
  z.object({ method: z.literal('goals.stop'), id: OpaqueId }),
  z.object({ method: z.literal('goals.stopTask'), id: OpaqueId, taskId: OpaqueId }),
  z.object({ method: z.literal('goals.resume'), id: OpaqueId }),
  z.object({ method: z.literal('goals.dismiss'), id: OpaqueId }),
  z.object({ method: z.literal('voice.status') }),
  /** The recording travels in this one call and is kept nowhere. */
  z.object({ method: z.literal('voice.transcribe'), mime: VoiceTranscribeReq.shape.mime, bytes: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength > 0 && bytes.byteLength <= MAX_VOICE_AUDIO_BYTES) }),
  z.object({ method: z.literal('voice.speak'), text: z.string().min(1).max(MAX_TTS_CHARS), part: VoiceSpeakReq.shape.part }),
  z.object({ method: z.literal('voice.test'), kind: VoiceKind }),
  z.object({ method: z.literal('mail.listFolders'), mailboxId: MailboxId }),
  /** `handles` stand for the password: each is good only at its own address, and only through the broker. */
  z.object({
    method: z.literal('mail.checkDav'),
    username: z.string().min(1).max(320),
    calendar: z.object({ url: DavAddress, handle: z.string().min(1).max(200) }).optional(),
    contacts: z.object({ url: DavAddress, handle: z.string().min(1).max(200) }).optional(),
  }),
  z.object({ method: z.literal('files.readText'), botId: BotId, path: FileTextReq.shape.path, sessionId: SessionId.optional() }),
  z.object({ method: z.literal('files.revisions'), botId: BotId, path: FileTextReq.shape.path }),
  z.object({ method: z.literal('files.revisionText'), botId: BotId, revId: OpaqueId }),
  z.object({ method: z.literal('files.restoreRevision'), botId: BotId, revId: OpaqueId }),
  z.object({ method: z.literal('files.saveText'), botId: BotId, path: FileTextReq.shape.path, content: FileSaveTextReq.shape.content, expectedHash: FileSaveTextReq.shape.expectedHash }),
  z.object({ method: z.literal('files.saveReply'), botId: BotId, name: FileSaveReplyReq.shape.name, content: FileSaveReplyReq.shape.content }),
  z.object({ method: z.literal('friction.report'), days: FrictionReq.shape.days }),
]);
export type HostRpcCall = z.infer<typeof HostRpcCall>;
export type HostRpcMethod = HostRpcCall['method'];

export type HostRpcRequest = HostRpcCall & { type: 'rpc'; requestId: string };

export type HostRpcResult =
  | { type: 'rpc.result'; requestId: string; ok: true; value: unknown }
  | { type: 'rpc.result'; requestId: string; ok: false; error: string };

/**
 * Unprompted host -> main notifications, forwarded to every window. Parsed
 * with zod in the supervisor; the two oldest carry shapes owned elsewhere and
 * are only checked to be objects.
 */
export const HostEvent = z.discriminatedUnion('event', [
  z.object({ type: z.literal('event'), event: z.literal('providers.scanProgress'), progress: z.record(z.string(), z.unknown()) }),
  z.object({
    type: z.literal('event'),
    event: z.literal('providers.healthProgress'),
    model: ModelRef,
    progress: z.object({ phase: z.enum(['waiting', 'loading', 'answering', 'tools']), maxWaitMs: z.number().int().min(0).max(3_600_000) }).strict(),
  }),
  z.object({ type: z.literal('event'), event: z.literal('providers.modelDownload'), status: ModelDownloadStatus }),
  z.object({ type: z.literal('event'), event: z.literal('discord.status'), status: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal('event'), event: z.literal('runs.status'), runs: z.array(RunSummary).max(500) }),
  z.object({ type: z.literal('event'), event: z.literal('routines.changed') }),
  z.object({
    type: z.literal('event'),
    event: z.literal('routines.runFinished'),
    run: RoutineRun,
    routineName: z.string().max(120),
  }),
  z.object({ type: z.literal('event'), event: z.literal('memory.changed') }),
  z.object({ type: z.literal('event'), event: z.literal('memory.meaning'), status: MeaningStatus }),
  z.object({ type: z.literal('event'), event: z.literal('meter.update'), snapshot: MeterSnapshot }),
  z.object({ type: z.literal('event'), event: z.literal('sessions.changed') }),
  z.object({ type: z.literal('event'), event: z.literal('files.changed'), botId: BotId }),
  z.object({ type: z.literal('event'), event: z.literal('mail.status'), statuses: z.array(MailboxStatus).max(16) }),
  z.object({ type: z.literal('event'), event: z.literal('mail.changed'), mailboxId: MailboxId }),
  // The statuses below are shown to the owner and decide nothing; their state is checked and the rest only bounded.
  z.object({
    type: z.literal('event'),
    event: z.literal('runtime.status'),
    status: z.looseObject({ state: z.enum(['not-set-up', 'downloading', 'installed', 'starting', 'ready', 'failed', 'stopped']), restarts: z.number().int().min(0) }),
  }),
  z.object({ type: z.literal('event'), event: z.literal('fleet.changed') }),
  z.object({
    type: z.literal('event'),
    event: z.literal('gateway.status'),
    status: z.looseObject({ platform: GatewayPlatform, state: z.enum(['off', 'connecting', 'online', 'error']), channels: z.array(z.unknown()).max(500), pendingPairings: z.array(z.unknown()).max(100) }),
  }),
  z.object({
    type: z.literal('event'),
    event: z.literal('mcp.status'),
    statuses: z.array(z.looseObject({ id: McpServerId, state: z.enum(['off', 'connecting', 'ready', 'error']), tools: z.array(z.unknown()).max(500) })).max(32),
  }),
  z.object({
    type: z.literal('event'),
    event: z.literal('readiness.update'),
    rows: z.array(z.looseObject({ role: z.enum(['main', 'planner', 'fast', 'vision']), state: z.enum(['ready', 'unreachable', 'not-set', 'checking']) })).max(8),
  }),
  z.object({ type: z.literal('event'), event: z.literal('review.changed') }),
  z.object({ type: z.literal('event'), event: z.literal('flows.changed') }),
  z.object({ type: z.literal('event'), event: z.literal('goals.changed') }),
]);
/** The typed form the host constructs. The schema above is what main accepts. */
export type HostEvent =
  | { type: 'event'; event: 'providers.scanProgress'; progress: ScanProgress }
  | { type: 'event'; event: 'providers.healthProgress'; model: ModelRef; progress: HealthProgress }
  | { type: 'event'; event: 'providers.modelDownload'; status: ModelDownloadStatus }
  | { type: 'event'; event: 'discord.status'; status: DiscordStatus }
  | { type: 'event'; event: 'runs.status'; runs: RunSummary[] }
  | { type: 'event'; event: 'routines.changed' }
  | { type: 'event'; event: 'routines.runFinished'; run: RoutineRun; routineName: string }
  | { type: 'event'; event: 'memory.changed' }
  | { type: 'event'; event: 'memory.meaning'; status: MeaningStatus }
  | { type: 'event'; event: 'meter.update'; snapshot: MeterSnapshot }
  | { type: 'event'; event: 'sessions.changed' }
  | { type: 'event'; event: 'files.changed'; botId: string }
  | { type: 'event'; event: 'mail.status'; statuses: MailboxStatus[] }
  | { type: 'event'; event: 'mail.changed'; mailboxId: string }
  | { type: 'event'; event: 'runtime.status'; status: ManagedRuntimeStatus }
  | { type: 'event'; event: 'fleet.changed' }
  | { type: 'event'; event: 'gateway.status'; status: GatewayStatus }
  | { type: 'event'; event: 'mcp.status'; statuses: McpServerStatus[] }
  | { type: 'event'; event: 'readiness.update'; rows: RoleReadiness[] }
  | { type: 'event'; event: 'review.changed' }
  | { type: 'event'; event: 'flows.changed' }
  | { type: 'event'; event: 'goals.changed' };

export const HostRpcResultSchema = z.union([
  z.object({ type: z.literal('rpc.result'), requestId: RequestId, ok: z.literal(true), value: z.unknown() }),
  z.object({ type: z.literal('rpc.result'), requestId: RequestId, ok: z.literal(false), error: z.string() }),
]);

/** Everything main accepts from the agent host. Anything else is dropped and logged without its content. */
export const HostToMainSchema = z.union([
  z.object({ type: z.literal('ready') }),
  HostRpcResultSchema,
  HostEvent,
  HostControlRequest,
]);

/**
 * main -> host: the owner answered a request that had been queued while
 * nobody was watching, for one of the kinds the host carries out later
 * (DEFERRED_KINDS). For 'approved' main has already saved a single-use
 * permission for exactly this payload; the host asks again through the
 * ordinary approval path with the same payload and is let through once.
 * This notice grants nothing by itself.
 */
export const ApprovalResolved = z.object({
  type: z.literal('approval.resolved'),
  approvalId: z.string().min(1).max(96),
  botId: BotId,
  kind: ApprovalKind,
  payload: z.unknown(),
  payloadHash: z.string().regex(/^[0-9a-f]{64}$/),
  outcome: z.enum(['approved', 'denied']),
});
export type ApprovalResolved = z.infer<typeof ApprovalResolved>;

export type MainToHostMessage =
  | HostControlResponse
  | BrokerStreamMessage
  | ApprovalResolved
  /**
   * The request the host made as `approval.request` with this `requestId` was answered by no rule and no
   * standing permission: it is in the inbox under `approvalId`, waiting for a person. Sent at most once per
   * request, and never for one that is answered at once (allowed, refused, or queued for later). It says
   * nothing about the answer and grants nothing; the answer still comes as `approval.decided`.
   */
  | { type: 'approval.waiting'; requestId: string; approvalId: string }
  | HostRpcRequest
  /**
   * `windowsHelperPath`: where the command container's helper program is on Windows (main knows the install
   * layout; the host checks the file). `appVersion`: this app's version, which a remembered check of that
   * container is tied to. `ollamaModelsDir`: the folder Ollama was told to keep its models in (its own variable
   * OLLAMA_MODELS, as it is written there), which main reads because the host does not look at the environment.
   */
  | { type: 'init'; userDataDir: string; settings: Settings; testOverrides?: HostTestOverrides; windowsHelperPath?: string; appVersion?: string; ollamaModelsDir?: string }
  | { type: 'settings.changed'; settings: Settings }
  /** A renderer's MessagePort arrives in event.ports[0]. */
  | { type: 'client.port' }
  /** The app is closing: stop routines and runs, save state, then exit. Main ends the process if this takes too long. */
  | { type: 'shutdown' };

export type HostToMainMessage = HostControlRequest | HostRpcResult | HostEvent | { type: 'ready' };
