import { contextBridge, ipcRenderer } from 'electron';
import type { IPC as SharedIpc, WaivebotApi } from '../shared/ipc';
import { createChatLink } from '../shared/chatLink';
import type { ChatPort } from '../shared/chatLink';

// A sandboxed preload cannot require project modules at runtime (../shared/chatLink is
// bundled into this file, and pulls in nothing itself), so the channel names
// are repeated here. The annotation makes the compiler reject any drift
// from the shared table.
const IPC: typeof SharedIpc = {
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
  providersScanProgress: 'providers:scanProgress',
  providersHealthCheck: 'providers:healthCheck',
  providersCancelHealthCheck: 'providers:cancelHealthCheck',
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
  backgroundStatus: 'background:status',
  backgroundPendingPage: 'background:pendingPage',
  backgroundNavigate: 'background:navigate',
  updatesStatus: 'updates:status',
  updatesLook: 'updates:look',
  updatesOpen: 'updates:open',
  updatesChanged: 'updates:changed',
  appHostReady: 'app:hostReady',
  backupStatus: 'backup:status',
  backupSizes: 'backup:sizes',
  backupMake: 'backup:make',
  backupCancel: 'backup:cancel',
  backupChoose: 'backup:choose',
  backupOpen: 'backup:open',
  backupDiscard: 'backup:discard',
  backupApply: 'backup:apply',
  backupRestored: 'backup:restored',
  backupRestoredSeen: 'backup:restoredSeen',
  backupChanged: 'backup:changed',
  sessionsList: 'sessions:list',
  sessionsRead: 'sessions:read',
  sessionsRemove: 'sessions:remove',
  sessionsChanged: 'sessions:changed',
  approvalsList: 'approvals:list',
  approvalsDecide: 'approvals:decide',
  approvalsGrants: 'approvals:grants',
  approvalsRevokeGrant: 'approvals:revokeGrant',
  approvalsChanged: 'approvals:changed',
  approvalsLearned: 'approvals:learned',
  approvalsRevokeLearned: 'approvals:revokeLearned',
  approvalsLearnedChanged: 'approvals:learnedChanged',
  approvalsLearnedNotice: 'approvals:learnedNotice',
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
  memoryChanged: 'memory:changed',
  memoryMeaning: 'memory:meaning',
  memoryMeaningModels: 'memory:meaningModels',
  memoryMeaningChanged: 'memory:meaningChanged',
  routinesList: 'routines:list',
  routinesSave: 'routines:save',
  routinesRemove: 'routines:remove',
  routinesHistory: 'routines:history',
  routinesRunNow: 'routines:runNow',
  routinesStatus: 'routines:status',
  routinesChanged: 'routines:changed',
  routinesRunFinished: 'routines:runFinished',
  remindersDue: 'reminders:due',
  remindersDone: 'reminders:done',
  remindersLater: 'reminders:later',
  remindersToDiscord: 'reminders:toDiscord',
  remindersSetToDiscord: 'reminders:setToDiscord',
  remindersToTelegram: 'reminders:toTelegram',
  remindersSetToTelegram: 'reminders:setToTelegram',
  remindersChanged: 'reminders:changed',
  usageSummary: 'usage:summary',
  usageMeter: 'usage:meter',
  runsList: 'runs:list',
  runsStop: 'runs:stop',
  runsStatus: 'runs:status',
  filesRecentlyDeleted: 'files:recentlyDeleted',
  filesRestoreDeleted: 'files:restoreDeleted',
  filesTaskChanges: 'files:taskChanges',
  filesUndoTask: 'files:undoTask',
  filesChanged: 'files:changed',
  execStatus: 'exec:status',
  discordCheckToken: 'discord:checkToken',
  discordConnect: 'discord:connect',
  discordDisconnect: 'discord:disconnect',
  discordStatus: 'discord:status',
  discordStatusChanged: 'discord:statusChanged',
  discordHasToken: 'discord:hasToken',
  discordApprovePairing: 'discord:approvePairing',
  discordDenyPairing: 'discord:denyPairing',
  chatPort: 'chat:port',
  chatHostDown: 'chat:hostDown',
  providersContextFixOffer: 'providers:contextFixOffer',
  providersApplyContextFix: 'providers:applyContextFix',
  providersModelDownload: 'providers:modelDownload',
  providersStartModelDownload: 'providers:startModelDownload',
  providersCancelModelDownload: 'providers:cancelModelDownload',
  providersModelDownloadChanged: 'providers:modelDownloadChanged',
  mailStatus: 'mail:status',
  mailStatusChanged: 'mail:statusChanged',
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
  runtimeStatusChanged: 'runtime:statusChanged',
  insightsRepairCounts: 'insights:repairCounts',
  insightsReadiness: 'insights:readiness',
  insightsReadinessChanged: 'insights:readinessChanged',
  tracesList: 'traces:list',
  tracesRead: 'traces:read',
  fleetBoard: 'fleet:board',
  fleetChanged: 'fleet:changed',
  fleetStartTask: 'fleet:startTask',
  fleetStopTask: 'fleet:stopTask',
  fleetDismissInbox: 'fleet:dismissInbox',
  gatewayStatus: 'gateway:status',
  gatewayStatusChanged: 'gateway:statusChanged',
  gatewayCheckToken: 'gateway:checkToken',
  gatewayConnect: 'gateway:connect',
  gatewayReconnect: 'gateway:reconnect',
  gatewayDisconnect: 'gateway:disconnect',
  gatewayHasToken: 'gateway:hasToken',
  gatewayApprovePairing: 'gateway:approvePairing',
  gatewayDenyPairing: 'gateway:denyPairing',
  browserStatus: 'browser:status',
  browserStatusChanged: 'browser:statusChanged',
  browserShow: 'browser:show',
  browserHide: 'browser:hide',
  browserClose: 'browser:close',
  searchTest: 'search:test',
  serviceSecretsSet: 'serviceSecrets:set',
  serviceSecretsHas: 'serviceSecrets:has',
  serviceSecretsRemove: 'serviceSecrets:remove',
  mcpStatus: 'mcp:status',
  mcpStatusChanged: 'mcp:statusChanged',
  mcpReconnect: 'mcp:reconnect',
  pluginsList: 'plugins:list',
  pluginsPickAndPreview: 'plugins:pickAndPreview',
  pluginsInstall: 'plugins:install',
  pluginsSetEnabled: 'plugins:setEnabled',
  pluginsRemove: 'plugins:remove',
  pluginsChanged: 'plugins:changed',
  skillsList: 'skills:list',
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
  trustChanged: 'trust:changed',
  importerDetect: 'importer:detect',
  importerPreview: 'importer:preview',
  importerChooseFolder: 'importer:chooseFolder',
  importerApply: 'importer:apply',
  importerExportBot: 'importer:exportBot',
  webhooksStatus: 'webhooks:status',
  webhooksStatusChanged: 'webhooks:statusChanged',
  webhooksNewSecret: 'webhooks:newSecret',
  webhooksSetSecret: 'webhooks:setSecret',
  webhooksHasSecret: 'webhooks:hasSecret',
  // ----- Phase 3 -----
  reviewStatus: 'review:status',
  reviewList: 'review:list',
  reviewRead: 'review:read',
  reviewDecide: 'review:decide',
  reviewDiscard: 'review:discard',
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
  flowsChanged: 'flows:changed',
  goalsList: 'goals:list',
  goalsStart: 'goals:start',
  goalsStop: 'goals:stop',
  goalsStopTask: 'goals:stopTask',
  goalsResume: 'goals:resume',
  goalsDismiss: 'goals:dismiss',
  goalsChanged: 'goals:changed',
  desktopStatus: 'desktop:status',
  desktopStatusChanged: 'desktop:statusChanged',
  voiceStatus: 'voice:status',
  voiceTranscribe: 'voice:transcribe',
  voiceSpeak: 'voice:speak',
  voiceTest: 'voice:test',
  voiceQuickEntry: 'voice:quickEntry',
  relayStatus: 'relay:status',
  relayStartPairing: 'relay:startPairing',
  relayConfirmPairing: 'relay:confirmPairing',
  relayCancelPairing: 'relay:cancelPairing',
  relayUnpair: 'relay:unpair',
  relaySetLicence: 'relay:setLicence',
  relayPlanLines: 'relay:planLines',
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
};

const chat = createChatLink();

// The port stays in this isolated world. The page only ever sees plain
// functions, so it cannot transfer the port elsewhere or post arbitrary
// message shapes to the agent host.
ipcRenderer.on(IPC.chatPort, (event) => {
  const next: ChatPort | undefined = event.ports[0];
  if (next !== undefined) chat.attach(next);
});

// The current port is dead from this moment; messages queue until the
// restarted host's port arrives, and turns it was streaming are ended.
ipcRenderer.on(IPC.chatHostDown, () => {
  chat.hostDown();
});

/** Subscribes the page's callback to a main -> renderer channel without exposing the IPC event object. */
function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: unknown, payload: T): void => {
    cb(payload);
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

/** A platform's tokens, field by field, so nothing else on the page's object crosses the bridge. */
function gatewayTokens(tokens: { bot: string; app?: string }): { bot: string; app?: string } {
  return { bot: tokens.bot, ...(tokens.app !== undefined ? { app: tokens.app } : {}) };
}

const api: WaivebotApi = {
  settings: {
    get: () => ipcRenderer.invoke(IPC.settingsGet),
    set: (next, base) => ipcRenderer.invoke(IPC.settingsSet, base === undefined ? next : { next, base }),
    onChange: (cb) => subscribe(IPC.settingsChanged, cb),
  },
  vault: {
    available: () => ipcRenderer.invoke(IPC.vaultAvailable),
    setSecret: async (key, value) => {
      await ipcRenderer.invoke(IPC.vaultSetSecret, { key, value });
    },
    hasSecret: (key) => ipcRenderer.invoke(IPC.vaultHasSecret, { key }),
    deleteSecret: async (key) => {
      await ipcRenderer.invoke(IPC.vaultDeleteSecret, { key });
    },
    onChanged: (cb) => subscribe<string>(IPC.vaultChanged, cb),
  },
  providers: {
    detect: () => ipcRenderer.invoke(IPC.providersDetect),
    revalidate: () => ipcRenderer.invoke(IPC.providersRevalidate),
    forgetScan: async () => {
      await ipcRenderer.invoke(IPC.providersForgetScan);
    },
    listModels: (providerId) => ipcRenderer.invoke(IPC.providersListModels, { providerId }),
    scanNetwork: () => ipcRenderer.invoke(IPC.providersScanNetwork),
    onScanProgress: (cb) => subscribe(IPC.providersScanProgress, cb),
    healthCheck: (model) => ipcRenderer.invoke(IPC.providersHealthCheck, { model }),
    cancelHealthCheck: async (model) => {
      await ipcRenderer.invoke(IPC.providersCancelHealthCheck, { model });
    },
    onHealthProgress: (cb) => subscribe(IPC.providersHealthProgress, cb),
    selfCheck: () => ipcRenderer.invoke(IPC.providersSelfCheck),
    identify: (input) => ipcRenderer.invoke(IPC.providersIdentify, { input }),
    contextFixOffer: (model) => ipcRenderer.invoke(IPC.providersContextFixOffer, { model }),
    applyContextFix: (model) => ipcRenderer.invoke(IPC.providersApplyContextFix, { model }),
    modelDownload: () => ipcRenderer.invoke(IPC.providersModelDownload),
    startModelDownload: (req) => ipcRenderer.invoke(IPC.providersStartModelDownload, req),
    cancelModelDownload: async () => {
      await ipcRenderer.invoke(IPC.providersCancelModelDownload);
    },
    onModelDownload: (cb) => subscribe(IPC.providersModelDownloadChanged, cb),
  },
  app: {
    openExternal: (url) => ipcRenderer.invoke(IPC.appOpenExternal, { url }),
    systemInfo: () => ipcRenderer.invoke(IPC.appSystemInfo),
    pickFolder: (purpose) => ipcRenderer.invoke(IPC.appPickFolder, { purpose }),
    botFolder: (req) => ipcRenderer.invoke(IPC.appBotFolder, { botId: req.botId, ...(req.workspaceRoot !== undefined ? { workspaceRoot: req.workspaceRoot } : {}) }),
    startupNotices: () => ipcRenderer.invoke(IPC.appStartupNotices),
    onHostReady: (cb) => subscribe(IPC.appHostReady, () => cb()),
  },
  background: {
    status: () => ipcRenderer.invoke(IPC.backgroundStatus),
    pendingPage: () => ipcRenderer.invoke(IPC.backgroundPendingPage),
    onNavigate: (cb) => subscribe(IPC.backgroundNavigate, cb),
  },
  updates: {
    status: () => ipcRenderer.invoke(IPC.updatesStatus),
    look: () => ipcRenderer.invoke(IPC.updatesLook),
    open: () => ipcRenderer.invoke(IPC.updatesOpen),
    onChanged: (cb) => subscribe(IPC.updatesChanged, cb),
  },
  backup: {
    status: () => ipcRenderer.invoke(IPC.backupStatus),
    sizes: () => ipcRenderer.invoke(IPC.backupSizes),
    make: (req) => ipcRenderer.invoke(IPC.backupMake, { password: req.password, botFiles: req.botFiles }),
    cancel: async () => {
      await ipcRenderer.invoke(IPC.backupCancel);
    },
    choose: () => ipcRenderer.invoke(IPC.backupChoose),
    open: (req) => ipcRenderer.invoke(IPC.backupOpen, { password: req.password }),
    discard: async () => {
      await ipcRenderer.invoke(IPC.backupDiscard);
    },
    apply: (req) => ipcRenderer.invoke(IPC.backupApply, { id: req.id, accept: req.accept }),
    restored: () => ipcRenderer.invoke(IPC.backupRestored),
    restoredSeen: () => ipcRenderer.invoke(IPC.backupRestoredSeen),
    onChanged: (cb) => subscribe(IPC.backupChanged, cb),
  },
  sessions: {
    list: () => ipcRenderer.invoke(IPC.sessionsList),
    read: (id) => ipcRenderer.invoke(IPC.sessionsRead, { id }),
    remove: async (id) => {
      await ipcRenderer.invoke(IPC.sessionsRemove, { id });
    },
    onChanged: (cb) => subscribe<null>(IPC.sessionsChanged, () => cb()),
  },
  approvals: {
    list: () => ipcRenderer.invoke(IPC.approvalsList),
    // Only the decision, its scope and the one word for "and stop asking" cross the bridge; the page cannot
    // attach a payload to an approval, and it cannot say what a learned rule is to cover.
    decide: (id, choice) =>
      ipcRenderer.invoke(IPC.approvalsDecide, {
        id,
        choice: { decision: choice.decision, ...(choice.scope !== undefined ? { scope: choice.scope } : {}), ...(choice.learn !== undefined ? { learn: choice.learn } : {}) },
      }),
    grants: () => ipcRenderer.invoke(IPC.approvalsGrants),
    revokeGrant: async (id) => {
      await ipcRenderer.invoke(IPC.approvalsRevokeGrant, { id });
    },
    onChanged: (cb) => subscribe(IPC.approvalsChanged, cb),
    learned: () => ipcRenderer.invoke(IPC.approvalsLearned),
    revokeLearned: async (id) => {
      await ipcRenderer.invoke(IPC.approvalsRevokeLearned, { id });
    },
    onLearnedChanged: (cb) => subscribe<null>(IPC.approvalsLearnedChanged, () => cb()),
    onLearnedNotice: (cb) => subscribe(IPC.approvalsLearnedNotice, cb),
    onAnsweredElsewhere: (cb) => subscribe(IPC.approvalsAnsweredElsewhere, cb),
  },
  audit: {
    list: (query) =>
      ipcRenderer.invoke(IPC.auditList, {
        limit: query.limit,
        ...(query.beforeSeq !== undefined ? { beforeSeq: query.beforeSeq } : {}),
      }),
    verify: () => ipcRenderer.invoke(IPC.auditVerify),
  },
  botSecrets: {
    set: async (botId, name, origin, value) => {
      await ipcRenderer.invoke(IPC.botSecretsSet, { botId, name, origin, value });
    },
    has: (botId, name) => ipcRenderer.invoke(IPC.botSecretsHas, { botId, name }),
    remove: async (botId, name) => {
      await ipcRenderer.invoke(IPC.botSecretsRemove, { botId, name });
    },
  },
  memory: {
    list: (scope) => ipcRenderer.invoke(IPC.memoryList, { scope }),
    read: (scope, path) => ipcRenderer.invoke(IPC.memoryRead, { scope, path }),
    write: (scope, path, content, expectedHash) =>
      ipcRenderer.invoke(IPC.memoryWrite, { scope, path, content, ...(expectedHash !== undefined ? { expectedHash } : {}) }),
    reset: async (scope) => {
      await ipcRenderer.invoke(IPC.memoryReset, { scope });
    },
    exportTo: (scope) => ipcRenderer.invoke(IPC.memoryExportTo, { scope }),
    search: (scope, query) => ipcRenderer.invoke(IPC.memorySearch, { scope, query }),
    proposals: () => ipcRenderer.invoke(IPC.memoryProposals),
    applyProposal: (id, facts) => ipcRenderer.invoke(IPC.memoryApplyProposal, { id, ...(facts !== undefined ? { facts } : {}) }),
    rejectProposal: async (id) => {
      await ipcRenderer.invoke(IPC.memoryRejectProposal, { id });
    },
    onChanged: (cb) => subscribe<null>(IPC.memoryChanged, () => cb()),
    meaning: () => ipcRenderer.invoke(IPC.memoryMeaning),
    meaningModels: () => ipcRenderer.invoke(IPC.memoryMeaningModels),
    onMeaning: (cb) => subscribe(IPC.memoryMeaningChanged, cb),
  },
  routines: {
    list: () => ipcRenderer.invoke(IPC.routinesList),
    save: (routine) => ipcRenderer.invoke(IPC.routinesSave, { routine }),
    remove: async (id) => {
      await ipcRenderer.invoke(IPC.routinesRemove, { id });
    },
    history: (id, limit) => ipcRenderer.invoke(IPC.routinesHistory, { id, limit }),
    runNow: (id) => ipcRenderer.invoke(IPC.routinesRunNow, { id }),
    status: () => ipcRenderer.invoke(IPC.routinesStatus),
    onChanged: (cb) => subscribe<null>(IPC.routinesChanged, () => cb()),
    onRunFinished: (cb) => subscribe(IPC.routinesRunFinished, cb),
  },
  reminders: {
    due: () => ipcRenderer.invoke(IPC.remindersDue),
    done: async (id) => {
      await ipcRenderer.invoke(IPC.remindersDone, { id });
    },
    later: async (id, minutes) => {
      await ipcRenderer.invoke(IPC.remindersLater, { id, minutes });
    },
    toDiscord: () => ipcRenderer.invoke(IPC.remindersToDiscord),
    setToDiscord: (on) => ipcRenderer.invoke(IPC.remindersSetToDiscord, { on }),
    toTelegram: () => ipcRenderer.invoke(IPC.remindersToTelegram),
    setToTelegram: (on) => ipcRenderer.invoke(IPC.remindersSetToTelegram, { on }),
    onChanged: (cb) => subscribe(IPC.remindersChanged, cb),
  },
  usage: {
    summary: () => ipcRenderer.invoke(IPC.usageSummary),
    onMeter: (cb) => subscribe(IPC.usageMeter, cb),
  },
  runs: {
    list: () => ipcRenderer.invoke(IPC.runsList),
    stop: async (runId) => {
      await ipcRenderer.invoke(IPC.runsStop, { runId });
    },
    onStatus: (cb) => subscribe(IPC.runsStatus, cb),
  },
  files: {
    recentlyDeleted: (botId) => ipcRenderer.invoke(IPC.filesRecentlyDeleted, { botId }),
    restoreDeleted: (botId, id) => ipcRenderer.invoke(IPC.filesRestoreDeleted, { botId, id }),
    taskChanges: (taskId) => ipcRenderer.invoke(IPC.filesTaskChanges, { taskId }),
    undoTask: (taskId) => ipcRenderer.invoke(IPC.filesUndoTask, { taskId }),
    onChanged: (cb) => subscribe(IPC.filesChanged, cb),
    readText: (botId, path, sessionId) => ipcRenderer.invoke(IPC.filesReadText, { botId, path, ...(sessionId !== undefined ? { sessionId } : {}) }),
    revisions: (botId, path) => ipcRenderer.invoke(IPC.filesRevisions, { botId, path }),
    revisionText: (botId, revId) => ipcRenderer.invoke(IPC.filesRevisionText, { botId, revId }),
    restoreRevision: (botId, revId) => ipcRenderer.invoke(IPC.filesRestoreRevision, { botId, revId }),
    saveText: (botId, path, content, expectedHash) => ipcRenderer.invoke(IPC.filesSaveText, { botId, path, content, expectedHash }),
    saveReply: (botId, name, content) => ipcRenderer.invoke(IPC.filesSaveReply, { botId, name, content }),
  },
  exec: {
    status: () => ipcRenderer.invoke(IPC.execStatus),
  },
  discord: {
    checkToken: (token) => ipcRenderer.invoke(IPC.discordCheckToken, { token }),
    connect: (token) => ipcRenderer.invoke(IPC.discordConnect, { token }),
    disconnect: (forget) => ipcRenderer.invoke(IPC.discordDisconnect, { forget }),
    status: () => ipcRenderer.invoke(IPC.discordStatus),
    onStatus: (cb) => subscribe(IPC.discordStatusChanged, cb),
    hasToken: () => ipcRenderer.invoke(IPC.discordHasToken),
    approvePairing: (code) => ipcRenderer.invoke(IPC.discordApprovePairing, { code }),
    denyPairing: async (code) => {
      await ipcRenderer.invoke(IPC.discordDenyPairing, { code });
    },
  },
  // Fields are named one by one throughout, so extra properties on the page's object never cross the bridge.
  mail: {
    status: () => ipcRenderer.invoke(IPC.mailStatus),
    onStatus: (cb) => subscribe(IPC.mailStatusChanged, cb),
    onChanged: (cb) => subscribe(IPC.mailChanged, cb),
    connectOAuth: (req) =>
      ipcRenderer.invoke(IPC.mailConnectOAuth, {
        provider: req.provider,
        features: { organise: req.features.organise, send: req.features.send, calendar: req.features.calendar },
        ...(req.mailboxId !== undefined ? { mailboxId: req.mailboxId } : {}),
      }),
    cancelOAuth: async () => {
      await ipcRenderer.invoke(IPC.mailCancelOAuth);
    },
    setOAuthClient: async (provider, clientId, clientSecret) => {
      await ipcRenderer.invoke(IPC.mailSetOAuthClient, { provider, clientId, ...(clientSecret !== undefined ? { clientSecret } : {}) });
    },
    hasOAuthClientSecret: (provider) => ipcRenderer.invoke(IPC.mailHasOAuthClientSecret, { provider }),
    builtinOAuthClients: () => ipcRenderer.invoke(IPC.mailBuiltinOAuthClients),
    autodetect: (address) => ipcRenderer.invoke(IPC.mailAutodetect, { address }),
    connectImap: (req) =>
      ipcRenderer.invoke(IPC.mailConnectImap, {
        label: req.label,
        address: req.address,
        imap: req.imap,
        password: req.password,
        features: { organise: req.features.organise, send: req.features.send, calendar: req.features.calendar },
      }),
    disconnect: async (mailboxId, options) => {
      await ipcRenderer.invoke(IPC.mailDisconnect, { mailboxId, purge: options.purge });
    },
    syncNow: async (mailboxId) => {
      await ipcRenderer.invoke(IPC.mailSyncNow, { mailboxId });
    },
    purge: async (mailboxId) => {
      await ipcRenderer.invoke(IPC.mailPurge, { mailboxId });
    },
    listMessages: (req) =>
      ipcRenderer.invoke(IPC.mailListMessages, {
        mailboxId: req.mailboxId,
        limit: req.limit,
        ...(req.text !== undefined ? { text: req.text } : {}),
        ...(req.withheldOnly !== undefined ? { withheldOnly: req.withheldOnly } : {}),
      }),
    readMessage: (mailboxId, messageId) => ipcRenderer.invoke(IPC.mailReadMessage, { mailboxId, messageId }),
    releaseHeld: (mailboxId, messageId) => ipcRenderer.invoke(IPC.mailReleaseHeld, { mailboxId, messageId }),
    listDrafts: () => ipcRenderer.invoke(IPC.mailListDrafts),
    saveDraft: (edit) => ipcRenderer.invoke(IPC.mailSaveDraft, { edit }),
    discardDraft: async (id) => {
      await ipcRenderer.invoke(IPC.mailDiscardDraft, { id });
    },
    requestSend: (draftId) => ipcRenderer.invoke(IPC.mailRequestSend, { id: draftId }),
    previewAttachment: (mailboxId, messageId, attachmentId) => ipcRenderer.invoke(IPC.mailPreviewAttachment, { mailboxId, messageId, attachmentId }),
    releaseAttachment: (mailboxId, messageId, attachmentId, botId) =>
      ipcRenderer.invoke(IPC.mailReleaseAttachment, { mailboxId, messageId, attachmentId, botId }),
    listFolders: (mailboxId) => ipcRenderer.invoke(IPC.mailListFolders, { mailboxId }),
    checkDav: (req) => ipcRenderer.invoke(IPC.mailCheckDav, req),
    saveDav: (req) => ipcRenderer.invoke(IPC.mailSaveDav, req),
    removeDav: (mailboxId) => ipcRenderer.invoke(IPC.mailRemoveDav, { mailboxId }),
  },
  attachments: {
    extract: (name, bytes) => ipcRenderer.invoke(IPC.attachmentsExtract, { name, bytes }),
    preview: (name, bytes) => ipcRenderer.invoke(IPC.attachmentsPreview, { name, bytes }),
    previewWorkspaceFile: (botId, path, sessionId) => ipcRenderer.invoke(IPC.attachmentsPreviewWorkspaceFile, { botId, path, ...(sessionId !== undefined ? { sessionId } : {}) }),
    prepareImage: (name, bytes) => ipcRenderer.invoke(IPC.attachmentsPrepareImage, { name, bytes }),
  },
  connectors: {
    setSecret: async (connectorId, botId, input) => {
      await ipcRenderer.invoke(IPC.connectorsSetSecret, { connectorId, botId, input });
    },
    hasSecret: (connectorId, botId) => ipcRenderer.invoke(IPC.connectorsHasSecret, { connectorId, botId }),
    removeSecret: async (connectorId, botId) => {
      await ipcRenderer.invoke(IPC.connectorsRemoveSecret, { connectorId, botId });
    },
    connectOAuth: (connectorId, botId) => ipcRenderer.invoke(IPC.connectorsConnectOAuth, { connectorId, botId }),
    pickFile: (purpose) => ipcRenderer.invoke(IPC.connectorsPickFile, { purpose }),
    importOpenApi: (text) => ipcRenderer.invoke(IPC.connectorsImportOpenApi, { text }),
    testCall: (req) =>
      ipcRenderer.invoke(IPC.connectorsTestCall, {
        connectorId: req.connectorId,
        botId: req.botId,
        tool: req.tool,
        args: req.args,
        ...(req.confirmWrite !== undefined ? { confirmWrite: req.confirmWrite } : {}),
      }),
    verify: (connectorId, botId) => ipcRenderer.invoke(IPC.connectorsVerify, { connectorId, botId }),
    dbSchema: (connectorId, botId) => ipcRenderer.invoke(IPC.connectorsDbSchema, { connectorId, botId }),
    probeHostKey: (host, port) => ipcRenderer.invoke(IPC.connectorsProbeHostKey, { host, port }),
    setOAuthClientSecret: async (connectorId, value) => {
      await ipcRenderer.invoke(IPC.connectorsSetOAuthClientSecret, { connectorId, value });
    },
    hasOAuthClientSecret: (connectorId) => ipcRenderer.invoke(IPC.connectorsHasOAuthClientSecret, { connectorId }),
    sheetsSignIn: (connectorId) => ipcRenderer.invoke(IPC.connectorsSheetsSignIn, { connectorId }),
    sheetsSignOut: async (connectorId) => {
      await ipcRenderer.invoke(IPC.connectorsSheetsSignOut, { connectorId });
    },
    sheetsLookUp: (connectorId, link) => ipcRenderer.invoke(IPC.connectorsSheetsLookUp, { connectorId, link }),
    sheetsLetAddRows: (connectorId, spreadsheetId, on) => ipcRenderer.invoke(IPC.connectorsSheetsLetAddRows, { connectorId, spreadsheetId, on }),
    quickbooksSignIn: (connectorId) => ipcRenderer.invoke(IPC.connectorsQuickbooksSignIn, { connectorId }),
    quickbooksSignInEnds: (connectorId) => ipcRenderer.invoke(IPC.connectorsQuickbooksSignInEnds, { connectorId }),
    quickbooksPaste: (connectorId, address) => ipcRenderer.invoke(IPC.connectorsQuickbooksPaste, { connectorId, address }),
    quickbooksCancel: async (connectorId) => {
      await ipcRenderer.invoke(IPC.connectorsQuickbooksCancel, { connectorId });
    },
    quickbooksSignOut: (connectorId) => ipcRenderer.invoke(IPC.connectorsQuickbooksSignOut, { connectorId }),
    quickbooksStatus: (connectorId) => ipcRenderer.invoke(IPC.connectorsQuickbooksStatus, { connectorId }),
  },
  runtime: {
    status: () => ipcRenderer.invoke(IPC.runtimeStatus),
    hardware: () => ipcRenderer.invoke(IPC.runtimeHardware),
    catalogue: () => ipcRenderer.invoke(IPC.runtimeCatalogue),
    pickBinary: () => ipcRenderer.invoke(IPC.runtimePickBinary),
    pickModel: () => ipcRenderer.invoke(IPC.runtimePickModel),
    install: (req) => ipcRenderer.invoke(IPC.runtimeInstall, { modelId: req.modelId, quant: req.quant }),
    cancelInstall: async () => {
      await ipcRenderer.invoke(IPC.runtimeCancelInstall);
    },
    start: () => ipcRenderer.invoke(IPC.runtimeStart),
    stop: () => ipcRenderer.invoke(IPC.runtimeStop),
    remove: () => ipcRenderer.invoke(IPC.runtimeRemove),
    onStatus: (cb) => subscribe(IPC.runtimeStatusChanged, cb),
  },
  insights: {
    repairCounts: () => ipcRenderer.invoke(IPC.insightsRepairCounts),
    readiness: () => ipcRenderer.invoke(IPC.insightsReadiness),
    onReadiness: (cb) => subscribe(IPC.insightsReadinessChanged, cb),
    friction: (days) => ipcRenderer.invoke(IPC.insightsFriction, { days }),
  },
  traces: {
    list: (limit) => ipcRenderer.invoke(IPC.tracesList, { limit }),
    read: (traceId) => ipcRenderer.invoke(IPC.tracesRead, { traceId }),
  },
  fleet: {
    board: () => ipcRenderer.invoke(IPC.fleetBoard),
    onChanged: (cb) => subscribe<null>(IPC.fleetChanged, () => cb()),
    startTask: (req) =>
      ipcRenderer.invoke(IPC.fleetStartTask, {
        toBotId: req.toBotId,
        title: req.title,
        prompt: req.prompt,
        ...(req.originSessionId !== undefined ? { originSessionId: req.originSessionId } : {}),
      }),
    stopTask: (id) => ipcRenderer.invoke(IPC.fleetStopTask, { id }),
    dismissInbox: async (id) => {
      await ipcRenderer.invoke(IPC.fleetDismissInbox, { id });
    },
  },
  gateway: {
    status: () => ipcRenderer.invoke(IPC.gatewayStatus),
    onStatus: (cb) => subscribe(IPC.gatewayStatusChanged, cb),
    checkToken: (platform, tokens) => ipcRenderer.invoke(IPC.gatewayCheckToken, { platform, tokens: gatewayTokens(tokens) }),
    connect: (platform, tokens) => ipcRenderer.invoke(IPC.gatewayConnect, { platform, tokens: gatewayTokens(tokens) }),
    reconnect: (platform) => ipcRenderer.invoke(IPC.gatewayReconnect, { platform }),
    disconnect: (platform, forget) => ipcRenderer.invoke(IPC.gatewayDisconnect, { platform, forget }),
    hasToken: (platform) => ipcRenderer.invoke(IPC.gatewayHasToken, { platform }),
    approvePairing: (platform, code, tier) => ipcRenderer.invoke(IPC.gatewayApprovePairing, { platform, code, ...(tier !== undefined ? { tier } : {}) }),
    denyPairing: async (platform, code) => {
      await ipcRenderer.invoke(IPC.gatewayDenyPairing, { platform, code });
    },
  },
  browser: {
    status: () => ipcRenderer.invoke(IPC.browserStatus),
    onStatus: (cb) => subscribe(IPC.browserStatusChanged, cb),
    show: (botId) => ipcRenderer.invoke(IPC.browserShow, { botId }),
    hide: async (botId) => {
      await ipcRenderer.invoke(IPC.browserHide, { botId });
    },
    close: async (botId) => {
      await ipcRenderer.invoke(IPC.browserClose, { botId });
    },
  },
  search: {
    test: (providerId) => ipcRenderer.invoke(IPC.searchTest, { providerId }),
  },
  serviceSecrets: {
    set: async (kind, id, value) => {
      await ipcRenderer.invoke(IPC.serviceSecretsSet, { kind, id, value });
    },
    has: (kind, id) => ipcRenderer.invoke(IPC.serviceSecretsHas, { kind, id }),
    remove: async (kind, id) => {
      await ipcRenderer.invoke(IPC.serviceSecretsRemove, { kind, id });
    },
  },
  mcp: {
    status: () => ipcRenderer.invoke(IPC.mcpStatus),
    onStatus: (cb) => subscribe(IPC.mcpStatusChanged, cb),
    reconnect: (id) => ipcRenderer.invoke(IPC.mcpReconnect, { id }),
    signIn: (id) => ipcRenderer.invoke(IPC.mcpSignIn, { id }),
    signOut: async (id) => {
      await ipcRenderer.invoke(IPC.mcpSignOut, { id });
    },
    cancelSignIn: async () => {
      await ipcRenderer.invoke(IPC.mcpCancelSignIn);
    },
    authStatus: (id) => ipcRenderer.invoke(IPC.mcpAuthStatus, { id }),
  },
  plugins: {
    list: () => ipcRenderer.invoke(IPC.pluginsList),
    pickAndPreview: () => ipcRenderer.invoke(IPC.pluginsPickAndPreview),
    install: (previewId) => ipcRenderer.invoke(IPC.pluginsInstall, { previewId }),
    setEnabled: (name, on) => ipcRenderer.invoke(IPC.pluginsSetEnabled, { name, on }),
    remove: async (name) => {
      await ipcRenderer.invoke(IPC.pluginsRemove, { name });
    },
    onChanged: (cb) => subscribe<null>(IPC.pluginsChanged, () => cb()),
  },
  skills: {
    list: () => ipcRenderer.invoke(IPC.skillsList),
    onChanged: (cb) => subscribe<null>(IPC.skillsChanged, () => cb()),
    pickAndInstall: () => ipcRenderer.invoke(IPC.skillsPickAndInstall),
    review: (name) => ipcRenderer.invoke(IPC.skillsReview, { name }),
    approve: (name) => ipcRenderer.invoke(IPC.skillsApprove, { name }),
    block: async (name) => {
      await ipcRenderer.invoke(IPC.skillsBlock, { name });
    },
    remove: async (name) => {
      await ipcRenderer.invoke(IPC.skillsRemove, { name });
    },
    proposals: () => ipcRenderer.invoke(IPC.skillsProposals),
    applyProposal: (id) => ipcRenderer.invoke(IPC.skillsApplyProposal, { id }),
    rejectProposal: async (id) => {
      await ipcRenderer.invoke(IPC.skillsRejectProposal, { id });
    },
  },
  trust: {
    pending: () => ipcRenderer.invoke(IPC.trustPending),
    // Only the question's own two names and the answer cross the bridge.
    decide: (folder, digest, choice) => ipcRenderer.invoke(IPC.trustDecide, { folder, digest, choice }),
    list: () => ipcRenderer.invoke(IPC.trustList),
    revoke: async (folder) => {
      await ipcRenderer.invoke(IPC.trustRevoke, { folder });
    },
    onChanged: (cb) => subscribe<null>(IPC.trustChanged, () => cb()),
  },
  importer: {
    detect: () => ipcRenderer.invoke(IPC.importerDetect),
    preview: (kind, sourceId) => ipcRenderer.invoke(IPC.importerPreview, { kind, ...(sourceId !== undefined ? { sourceId } : {}) }),
    chooseFolder: (kind) => ipcRenderer.invoke(IPC.importerChooseFolder, { kind }),
    apply: (req) => ipcRenderer.invoke(IPC.importerApply, { previewId: req.previewId, itemIds: req.itemIds, importSecrets: req.importSecrets, botName: req.botName }),
    exportBot: (botId) => ipcRenderer.invoke(IPC.importerExportBot, { botId }),
  },
  webhooks: {
    status: () => ipcRenderer.invoke(IPC.webhooksStatus),
    onStatus: (cb) => subscribe(IPC.webhooksStatusChanged, cb),
    newSecret: (routineId) => ipcRenderer.invoke(IPC.webhooksNewSecret, { routineId }),
    setSecret: async (routineId, value) => {
      await ipcRenderer.invoke(IPC.webhooksSetSecret, { routineId, value });
    },
    hasSecret: (routineId) => ipcRenderer.invoke(IPC.webhooksHasSecret, { routineId }),
  },
  review: {
    status: (botId) => ipcRenderer.invoke(IPC.reviewStatus, botId !== undefined ? { botId } : {}),
    list: () => ipcRenderer.invoke(IPC.reviewList),
    read: (id) => ipcRenderer.invoke(IPC.reviewRead, { id }),
    // A path and a yes or no per file: nothing else of the page's objects crosses the bridge.
    decide: (id, decisions) => ipcRenderer.invoke(IPC.reviewDecide, { id, decisions: decisions.map((decision) => ({ path: decision.path, accept: decision.accept })) }),
    discard: async (id) => {
      await ipcRenderer.invoke(IPC.reviewDiscard, { id });
    },
    onChanged: (cb) => subscribe<null>(IPC.reviewChanged, () => cb()),
  },
  engines: {
    status: () => ipcRenderer.invoke(IPC.enginesStatus),
    detect: () => ipcRenderer.invoke(IPC.enginesDetect),
    pickBinary: (engine) => ipcRenderer.invoke(IPC.enginesPickBinary, { engine }),
  },
  flows: {
    runs: () => ipcRenderer.invoke(IPC.flowsRuns),
    read: (runId) => ipcRenderer.invoke(IPC.flowsRead, { runId }),
    estimate: (flowId, input) => ipcRenderer.invoke(IPC.flowsEstimate, { flowId, ...(input !== undefined ? { input } : {}) }),
    start: (flowId, input) => ipcRenderer.invoke(IPC.flowsStart, { flowId, ...(input !== undefined ? { input } : {}) }),
    stop: (runId) => ipcRenderer.invoke(IPC.flowsStop, { runId }),
    resume: (runId) => ipcRenderer.invoke(IPC.flowsResume, { runId }),
    onChanged: (cb) => subscribe<null>(IPC.flowsChanged, () => cb()),
  },
  goals: {
    list: () => ipcRenderer.invoke(IPC.goalsList),
    start: (req) => ipcRenderer.invoke(IPC.goalsStart, { prompt: req.prompt, ...(req.title !== undefined ? { title: req.title } : {}) }),
    stop: (id) => ipcRenderer.invoke(IPC.goalsStop, { id }),
    stopTask: (id, taskId) => ipcRenderer.invoke(IPC.goalsStopTask, { id, taskId }),
    resume: (id) => ipcRenderer.invoke(IPC.goalsResume, { id }),
    dismiss: (id) => ipcRenderer.invoke(IPC.goalsDismiss, { id }),
    onChanged: (cb) => subscribe<null>(IPC.goalsChanged, () => cb()),
  },
  desktop: {
    status: () => ipcRenderer.invoke(IPC.desktopStatus),
    onStatus: (cb) => subscribe(IPC.desktopStatusChanged, cb),
  },
  voice: {
    status: () => ipcRenderer.invoke(IPC.voiceStatus),
    transcribe: (req) => ipcRenderer.invoke(IPC.voiceTranscribe, { mime: req.mime, bytes: req.bytes }),
    speak: (req) => ipcRenderer.invoke(IPC.voiceSpeak, { text: req.text, ...(req.part !== undefined ? { part: req.part } : {}) }),
    test: (kind) => ipcRenderer.invoke(IPC.voiceTest, { kind }),
    onQuickEntry: (cb) => subscribe(IPC.voiceQuickEntry, cb),
  },
  relay: {
    status: () => ipcRenderer.invoke(IPC.relayStatus),
    startPairing: () => ipcRenderer.invoke(IPC.relayStartPairing),
    confirmPairing: (sas) => ipcRenderer.invoke(IPC.relayConfirmPairing, { sas }),
    cancelPairing: async () => {
      await ipcRenderer.invoke(IPC.relayCancelPairing);
    },
    unpair: async (peerId) => {
      await ipcRenderer.invoke(IPC.relayUnpair, { peerId });
    },
    setLicence: (text) => ipcRenderer.invoke(IPC.relaySetLicence, { text }),
    planLines: () => ipcRenderer.invoke(IPC.relayPlanLines),
    onStatus: (cb) => subscribe(IPC.relayStatusChanged, cb),
  },
  signIn: {
    status: (route) => ipcRenderer.invoke(IPC.signInStatus, { route }),
    start: (route) => ipcRenderer.invoke(IPC.signInStart, { route }),
    cancel: async () => {
      await ipcRenderer.invoke(IPC.signInCancel);
    },
    signOut: async (route) => {
      await ipcRenderer.invoke(IPC.signInSignOut, { route });
    },
  },
  chat: {
    send(req) {
      // Fields are copied one by one so extra properties on the page's object
      // never cross the bridge.
      // The page sends only what is new. History is the host's: nothing the
      // page holds can rewrite a conversation.
      chat.post({
        type: 'chat.start',
        turnId: req.turnId,
        sessionId: req.sessionId,
        model: req.model,
        text: req.text,
        ...(req.botId !== undefined ? { botId: req.botId } : {}),
        ...(req.images !== undefined
          ? { images: req.images.map((image) => ({ mediaType: image.mediaType, data: image.data })) }
          : {}),
        ...(req.pinModel !== undefined ? { pinModel: req.pinModel } : {}),
        ...(req.resume !== undefined ? { resume: req.resume } : {}),
        ...(req.planFirst !== undefined ? { planFirst: req.planFirst } : {}),
        ...(req.groupId !== undefined ? { groupId: req.groupId } : {}),
        ...(req.sideOf !== undefined
          ? { sideOf: { sessionId: req.sideOf.sessionId, ...(req.sideOf.taskId !== undefined ? { taskId: req.sideOf.taskId } : {}) } }
          : {}),
      });
    },
    abort(turnId) {
      chat.post({ type: 'chat.abort', turnId });
    },
    steer(turnId, text) {
      chat.post({ type: 'chat.steer', turnId, text });
    },
    setControls(sessionId, controls) {
      chat.post({
        type: 'chat.controls',
        sessionId,
        ...(controls.permissionMode !== undefined ? { permissionMode: controls.permissionMode } : {}),
        ...(controls.thinking !== undefined ? { thinking: controls.thinking } : {}),
      });
    },
    typing(sessionId) {
      chat.post({ type: 'chat.typing', sessionId });
    },
    onEvent: (cb) => chat.onEvent(cb),
  },
};

contextBridge.exposeInMainWorld('waivebot', api);
