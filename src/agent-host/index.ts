import { randomUUID } from 'node:crypto';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFERRED_KINDS } from '../shared/approvals';
import type { DeferredKind } from '../shared/approvals';
import { tooLargeMessage } from '../shared/attachmentLimits';
import type { PreviewResult } from '../shared/attachments';
import type { GatewayPlatform } from '../shared/gateway';
import type { RoleReadiness } from '../shared/insights';
import { ChatClientMessage } from '../shared/ipc';
import type { ApprovalResolved, ChatHostMessage, HostRpcRequest, HostTestOverrides, IntegrationId } from '../shared/ipc';
import type { ProviderError, StreamEvent } from '../shared/events';
import type { FileChange, UndoTaskResult } from '../shared/files';
import type { DetectedRuntime, HealthReport, LocalRuntimeKind } from '../shared/models';
import { isDavUse } from '../shared/mailAccess';
import type { ContextFixOffer, ContextFixResult, SelfCheckRow } from '../shared/providersExtra';
import type { SandboxPolicy } from '../shared/sandbox';
import { MANAGED_PROVIDER_ID } from '../shared/runtime';
import type { HardwareInfo } from '../shared/runtime';
import { discordModel, slackModel, telegramModel } from '../shared/settings';
import type { ModelRef, ProviderConfig, Settings } from '../shared/settings';
import { telegramOwner } from '../shared/telegramOwner';
import { sameEndpoint } from '../shared/url';
import { lookupModel, samplingFor } from '../providers/catalog';
import { ProviderFailure } from '../providers/errors';
import { createProviderHealth, streamCompletion } from '../providers/failover';
import type { CompletionDeps } from '../providers/failover';
import { getAdapter, findProvider } from '../providers/registry';
import { DEFAULT_RETRY } from '../providers/retry';
import { buildCompletionPlan, resolveModel } from '../providers/router';
import { createHealthChecker, HEALTH_COLD_LOAD_MS, runSelfCheck } from '../providers/health';
import { findPreset } from '../shared/presets';
import { identifyServer } from '../providers/local/identify';
import { applyContextFix, contextFixOffer } from '../providers/local/contextFix';
import type { ContextFixTarget } from '../providers/local/contextFix';
import { probeWindow } from '../providers/local/probeWindow';
import { createTokenCounter, estimateMessageTokens, estimateTextTokens, estimateToolsTokens, scaleUp } from '../providers/tokens';
import type { TokenCounter } from '../providers/tokens';
import { REAL_TIMERS } from '../providers/types';
import { contextFixFor, detectLocalRuntimes } from '../providers/local/detect';
import { rereadLmStudioContext } from '../providers/local/lmstudio';
import { allowedHost, scanNetwork, systemInterfaces } from '../providers/local/scan';
import type { ScanEndpoint } from '../providers/local/scan';
import { eligibleServers, parseScanCache, revalidate, serializeScanCache } from '../providers/local/scanCache';
import { createImagePreparer, resolveToolImages } from './attachments/imageRefs';
import { createAttachmentService } from './attachments/service';
import type { AttachmentService } from './attachments/types';
import { createVisionFallback } from './attachments/vision';
import { BACKGROUND_TEXTS } from '../shared/background';
import { createAuditClient } from './auditClient';
import { createBrokerFetch } from './broker/brokerFetch';
import { createBrowserClient } from './browser/client';
import { createBudgetMeter } from './budgets/meter';
import { createUsageStore } from './budgets/usageStore';
import { createCalendarService } from './calendar/service';
import { runChatTurn } from './chatSession';
import type { ChatSessionDeps } from './chatSession';
import { databaseHandler, browseSchema } from './connectors/db/index';
import { createFolderWatcher, filesHandler } from './connectors/files/index';
import { createQuickbooksHandler } from './connectors/quickbooks/index';
import { createSheetsHandler } from './connectors/sheets/index';
import type { FolderWatcher } from './connectors/files/index';
import { createHttpApiHandler } from './connectors/http/index';
import { importOpenApi } from './connectors/openapi/index';
import { createConnectorService } from './connectors/service';
import { createContactsTools } from './contacts/service';
import { checkDav } from './dav/discover';
import type { ConnectorDeps } from './connectors/types';
import { createTunnelOpener } from './connectors/tunnel/index';
import { createContextBudget } from './context/budget';
import type { WindowSource } from './context/budget';
import { compactIfNeeded } from './context/compaction';
import { renderRequest } from './context/requestRenderer';
import { createRetention } from './context/retention';
import { createSpillStore } from './context/spillStore';
import { buildSystemPrompt } from './context/systemPrompt';
import type { AgentLoopDeps, AnyToolSpec, CommandRunner, HostServices, MemoryStore, RunRegistry, SchedulerApi, StatusRecord, TaskInboxDelivery, ToolRegistry, TranscriptSink, TurnStateStore } from './contracts';
import { createCarryOn, noteOwnerWrote } from './fleet/carryOn';
import type { CarryOn } from './fleet/carryOn';
import { createGroupChatRunner } from './fleet/group';
import type { GroupChatRunner } from './fleet/group';
import { mentionTasks } from './fleet/mentions';
import { fleetPromptNote, resultsReach, sideChatNote, sideChatSeed, sideChatStatus, sideChatStatusKey } from './fleet/note';
import type { ResultsReach } from './fleet/note';
import { createFleetService } from './fleet/service';
import { leadBotOf } from '../shared/goals';
import { createGoalService } from './goals/service';
import { endedText, GOAL_HELD_BACK_TEXT, progressText, STARTED_TEXT } from './goals/words';
import { createGatewayCore } from './gateway/core/index';
import { createGatewayKnowledge } from './gateway/knowledge';
import type { GatewayKnowledgeProvider } from './gateway/knowledge';
import { createDiscordAdapter } from './gateway/discord/adapter';
import { createDiscordIntegration } from './gateway/discord/index';
import { createSlackAdapter } from './gateway/slack/index';
import { createTelegramAdapter } from './gateway/telegram/index';
import type { GatewayCore, GatewayGoals, GatewayTurnArgs } from './gateway/types';
import { messagingWordsOnly } from './gateway/wordsOnly';
import { createReadinessWatch } from './localProfile/readinessWatch';
import type { ReadinessWatch } from './localProfile/readinessWatch';
import { createRepairStore } from './localProfile/repairStore';
import type { RepairStore } from './localProfile/repairStore';
import { wantsLocalProfile } from './localProfile/select';
import { runAgentTurn } from './loop/agentLoop';
import { createCallGuard } from './loop/callGuard';
import { createLevelChanges } from './loop/currentLevel';
import { createNudger } from './loop/nudges';
import type { NoticeRecord } from './loop/notes';
import { createReadTracker } from './loop/readTracker';
import { createGmailConnector } from './mail/connectors/gmail';
import { createGraphConnector } from './mail/connectors/graph';
import { createImapSmtpConnector } from './mail/connectors/imapSmtp';
import { mimeCodec } from './mail/mime/index';
import { createMailOutbox } from './mail/outbox';
import type { HostMailOutbox } from './mail/outbox';
import { loadSystemRootsFromNode, setSystemRoots } from './net/trustRoots';
import { createMailService } from './mail/service';
import { createMailTools } from './mail/tools/index';
import { mcpPromptNote } from './mcp/note';
import { createMcpService } from './mcp/service';
import { MainLink } from './mainLink';
import type { ClientPort, ParentPortLike } from './mainLink';
import { createFactOffer } from './memory/offerFacts';
import { createMeaningSearch, MEANING_USER } from './memory/meaning';
import type { MeaningSearch } from './memory/meaning';
import { listMeaningModels } from './memory/meaningModels';
import { createMemoryStore } from './memory/store';
import { createOneShot } from './oneShot';
import { profileFor, STANDARD_PROFILE } from './profile';
import { createRoster, sessionStateBlock } from './roster/roster';
import { createSubagentRunner } from './roster/subagent';
import { createLedger } from './runs/ledger';
import { APP_CLOSING_REASON, createRunRegistry } from './runs/runRegistry';
import { createManagedRuntime } from './runtime/supervisor';
import { createModelDownloads, ollamaFreeBytes } from './modelDownload';
import type { ModelDownloads } from './modelDownload';
import type { ManagedRuntime } from './runtime/supervisor';
import { baseHostEnv } from './sandbox/env';
import { startLongProcess } from './sandbox/longProcess';
import { startStdioService } from './sandbox/stdioService';
import { SKILL_INDEX_BUDGET_CHARS } from './skills/format';
import { createSkillService } from './skills/service';
import { browserTools } from './tools/builtin/browser';
import { checkTasksTool } from './tools/builtin/checkTasks';
import { handOffTool } from './tools/builtin/handOff';
import { proposeSkillTool } from './tools/builtin/proposeSkill';
import { useSkillTool } from './tools/builtin/useSkill';
import { webSearchTool } from './tools/builtin/webSearch';
import { createTraceRecorder } from './traces/recorder';
import { createSearchService } from './web/search/index';
import { createTurnStateStore } from './runs/turnState';
import { detectTools } from './sandbox/interpreters';
import { botWritableRoots, commandLineUsesGit, GIT_CHECK_REFUSED, gitNeedsOutside } from './tools/builtin/gitRoute';
import { createBotFolders, setBotFolders } from './sandbox/botFolders';
import { createHostProbe } from './sandbox/hostProbe';
import { commandGrants, containProgram, createCommandRunner, createHostWindowsContainer, RUNNER_TEXTS } from './sandbox/runner';
import { containerOwners, setWindowsContainer, windowsContainer } from './sandbox/winContainer';
import type { CurrentRules, GrantInput } from './sandbox/winContainer';
import { createScheduler } from './scheduler/engine';
import { routineOutcome } from './scheduler/outcome';
import { openSchedulerStore } from './scheduler/store';
import type { SchedulerStore } from './scheduler/store';
import { createHostServices } from './services';
import { openSqlite, setSqliteDisabled, SqliteUnavailableError } from './storage/sqlite';
import { delegateTool } from './tools/builtin/delegate';
import { delegateTasksTool } from './tools/builtin/delegateTasks';
import { editFileTool } from './tools/builtin/editApply';
import { writeSpreadsheetTool } from './tools/builtin/writeSpreadsheet';
import { deleteFileTool, listFilesTool, readFileTool, searchFilesTool, writeFileTool } from './tools/builtin/files';
import { dailyNoteTool, memorySearchTool, rememberTool } from './tools/builtin/memory';
import { notesTool } from './tools/builtin/notes';
import { readDocumentTool } from './tools/builtin/readDocument';
import { remindTool } from './tools/builtin/remind';
import { scheduleTool } from './tools/builtin/schedule';
import { runCommandTool } from './tools/builtin/shell';
import { todoTool } from './tools/builtin/todo';
import { createTrash } from './tools/builtin/trash';
import { setWatchDir, watchPageTool } from './tools/builtin/watchPage';
import { setWebArchiveDir, webFetchTool } from './tools/builtin/webFetch';
import { createToolExecutor } from './tools/executor';
import { createFolderTurns } from './tools/folderTurns';
import { createConcurrencyGate, createRateLimiter } from './tools/guardrails';
import { createToolRegistry } from './tools/registry';
import { SESSION_PREFIX, sessionKindOf, TranscriptStore } from './transcriptStore';
import { setSsrfTestHosts } from './web/ssrf';
import { createWorkspaceAccess } from './workspace/paths';
import { createRevisionStore } from './workspace/revisions';
import { FRICTION_MAX_DAYS } from '../shared/friction';
import { createPresummariser } from './context/presummary';
import type { Presummariser } from './context/presummary';
import { createDesktopClient } from './desktop/client';
import type { HostDesktopClient } from './desktop/client';
import { createEngineService } from './engines/service';
import { createFlowRuntime } from './flows/runtime';
import type { FlowRuntime } from './flows/runtime';
import { createGitRunner, findProgram, runHostProgram } from './sandbox/hostProgram';
import type { GitRunner } from './sandbox/hostProgram';
import { commandTiming, setCommandTiming } from './tools/builtin/commandTiming';
import { desktopTools } from './tools/builtin/desktop';
import { researchTools } from './tools/builtin/research';
import { runEngineTool } from './tools/builtin/runEngine';
import { buildFrictionReport } from './traces/friction';
import { createVoiceService } from './voice/service';
import type { VoiceService } from './voice/service';
import { createCanvasFiles } from './workspace/canvasFiles';
import type { CanvasFiles } from './workspace/canvasFiles';
import { createWorktreeService } from './worktree/service';
import type { WorktreeService } from './worktree/service';
import { worktreeIdFor } from './worktree/patchFile';

const LIST_MODELS_TIMEOUT_MS = 15_000;
/** Below main's own limit for the call, so the user gets the host's plain answer rather than a transport timeout. */
const HEALTH_CHECK_TIMEOUT_MS = 75_000;
const HEALTH_CONTEXT_LOOKUP_TIMEOUT_MS = 5_000;
/** Below main's own limit for the call. */
const SELF_CHECK_TIMEOUT_MS = 110_000;
const SCHEDULER_TICK_MS = 30_000;
/** How long a workflow's check command waits for a Git command that has its folder to itself. */
const CHECK_WAIT_MS = 270_000;
/** How long "ready" and "stopped" wait for the model runner's provider entry to follow in the settings before they are said anyway. */
const RUNNER_ENTRY_WAIT_MS = 5_000;
/** Below main's own limits for these calls. */
const CONTEXT_FIX_TIMEOUT_MS = 110_000;
const DB_SCHEMA_TIMEOUT_MS = 40_000;
const DAV_CHECK_TIMEOUT_MS = 90_000;
const DEFERRED_KIND_SET: ReadonlySet<string> = new Set(DEFERRED_KINDS);
/** How long running work gets to wind down when the app closes. */
const SHUTDOWN_WAIT_MS = 8_000;
/** A model's context figure is asked of its server at most this often; a turn start should not cost a listing each time. */
/** How long closing waits for a draft that is being copied to its mailbox. */
const OUTBOX_IDLE_WAIT_MS = 1000;
const WINDOW_CACHE_MS = 30_000;
/** How long a window a local server stated is believed: the owner can reload the model with a larger one at any time. */
const STATED_WINDOW_LOCAL_MS = 10 * 60_000;

/**
 * Every tool the app ships, registered explicitly at start-up. A tool that
 * is not in this list does not exist for any bot; a bot sees the subset its
 * definition allows.
 */
const BUILTIN_TOOLS: AnyToolSpec[] = [
  readFileTool,
  listFilesTool,
  searchFilesTool,
  writeFileTool,
  writeSpreadsheetTool,
  editFileTool,
  deleteFileTool,
  runCommandTool,
  webFetchTool,
  todoTool,
  notesTool,
  memorySearchTool,
  rememberTool,
  dailyNoteTool,
  delegateTool,
  scheduleTool,
  remindTool,
  readDocumentTool,
  watchPageTool,
  // Phase 2. Each is a placeholder that is never offered until its builder replaces it.
  webSearchTool,
  ...browserTools,
  useSkillTool,
  proposeSkillTool,
  handOffTool,
  checkTasksTool,
  // Phase 3.
  runEngineTool,
  ...desktopTools,
  ...researchTools,
  // Goals: offered only to a turn that is work on a goal.
  delegateTasksTool,
];

/**
 * Which kinds of credential the host asks for as a broker handle instead of
 * the secret itself. A kind listed here makes its requests through the main
 * process (`createBrokerFetch`), which attaches the real value at the
 * network boundary. A kind is listed once its call sites have been
 * checked against the broker; the main process refuses to release a listed
 * kind raw (`enforce` in src/main/index.ts must name the same kinds). A
 * bot's saved login is always brokered, in `web_fetch` itself.
 */
const BROKERED: ReadonlySet<'provider' | 'connector' | 'gateway' | 'search' | 'mcp' | 'voice'> = new Set(['provider', 'connector', 'gateway', 'search', 'mcp', 'voice']);
/** How long a turn waits for add-on servers that are still connecting before it fixes its tool list. */
const MCP_SETTLE_MS = 3_000;
/** The longest the broker waits for a model server to start answering; the adapters' own limits end a call sooner. */
const PROVIDER_HEAD_WAIT_MS = 3_600_000;
const READINESS_REACH_TIMEOUT_MS = 8_000;
/** The vault entry of each platform's tokens. */
const GATEWAY_SECRETS: Record<GatewayPlatform, { bot: IntegrationId; app?: IntegrationId }> = {
  discord: { bot: 'discord' },
  telegram: { bot: 'telegram' },
  slack: { bot: 'slack-bot', app: 'slack-app' },
};

/** What `init` builds once the profile folder is known. */
interface HostParts {
  services: HostServices;
  registry: ToolRegistry;
  turnStates: TurnStateStore;
  loop: AgentLoopDeps;
  runs: RunRegistry;
  scheduler: SchedulerApi;
  outbox: HostMailOutbox;
  attachments: AttachmentService;
  connectorDeps: ConnectorDeps;
  gateway: GatewayCore;
  /** The Telegram adapter, for what the main process sends to the owner's own private chat (gateway/telegram/ownerDm.ts). */
  telegram: ReturnType<typeof createTelegramAdapter>;
  /** Goals as a messaging platform reaches them, when the bot that answers there is the lead. */
  gatewayGoals: GatewayGoals;
  /** What a reply on a messaging platform may be told from this computer. */
  knowledge: GatewayKnowledgeProvider;
  group: GroupChatRunner;
  /** Starts a turn by itself when a background job comes back to a conversation nobody is writing in. */
  carryOn: CarryOn;
  /** Finds memory by meaning as well as by words, when the owner picked a model for it. */
  meaning: MeaningSearch;
  runtime: ManagedRuntime;
  /** The one model Ollama may be downloading for the owner. */
  modelDownloads: ModelDownloads;
  folders: FolderWatcher;
  repairs: RepairStore;
  readiness: ReadinessWatch;
  mcp: ReturnType<typeof createMcpService>;
  worktrees: WorktreeService;
  flows: FlowRuntime;
  voice: VoiceService;
  canvas: CanvasFiles;
  presummary: Presummariser;
  desktop: HostDesktopClient;
  /** Lets go of the database files the host opened itself (the schedule, the memory index). Last thing at shutdown. */
  closeFiles(): void;
}
const MAX_TURN_ID_LENGTH = 64;
/** Servers found by the last network look, kept in the profile so the next launch can ask them directly. */
const SCAN_CACHE_FILE = 'scan-cache.json';
const SCAN_CACHE_MAX_BYTES = 64 * 1024;
const PRESET_KINDS: Record<string, LocalRuntimeKind> = { ollama: 'ollama', lmstudio: 'lmstudio', llamacpp: 'llamacpp' };

function log(message: string, err?: unknown): void {
  // Name and message only: a full dump of an arbitrary error object could carry request headers.
  if (err === undefined) console.error(`[agent-host] ${message}`);
  else console.error(`[agent-host] ${message}:`, err instanceof Error ? `${err.name}: ${err.message}` : typeof err);
}

function turnIdOf(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const id = (raw as { turnId?: unknown }).turnId;
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_TURN_ID_LENGTH ? id : undefined;
}

export interface AgentHost {
  link: MainLink;
  /** Turn ids currently streaming, across all client ports. */
  activeTurns(): string[];
  /** What the `shutdown` message does, for a caller in the same process to wait on: work is stopped and every file the host opened is closed. */
  shutdown(): Promise<void>;
}

/**
 * Wires the control channel, the chat ports and the provider layer together.
 * Exported (rather than run inline) so it can be driven with a fake port.
 */
export function startAgentHost(parentPort: ParentPortLike, options: { exit?: () => void } = {}): AgentHost {
  let settings: Settings | null = null;
  let userDataDir: string | null = null;
  let store: TranscriptStore | null = null;
  let testOverrides: HostTestOverrides = {};
  let ollamaModelsDir: string | undefined;
  /** One scan at a time: a second request joins the one already sweeping the network. */
  let scanInFlight: Promise<unknown> | null = null;
  /** One entry per running turn; turn ids are unique across ports so events cannot be confused. */
  const active = new Map<string, AbortController>();
  /** Guidance queued for a running turn, by turn id. */
  const steering = new Map<string, string[]>();
  /**
   * The last turn of each session, settled only when its transcript is
   * written. The next turn of that session waits for it, so the history it
   * rebuilds from the transcript is complete.
   */
  /** A side chat's note about the work it is about, waiting to be put into that conversation at its next step. */
  const sideContext = new Map<string, TaskInboxDelivery>();
  /** What each side chat was last told about its work, so it is told again only when that changed. In memory: after a restart it is told once more. */
  const sideTold = new Map<string, string>();
  const sessionTail = new Map<string, Promise<void>>();
  /** The turns the owner started in each conversation, under way or waiting for the one before. */
  const ownersTurns = new Map<string, Set<AbortController>>();
  /**
   * Takes the conversation for something the app does there by itself. Whatever comes after, the owner's next
   * message first of all, waits until it is done. Takes hold before it returns.
   */
  const holdSession = (sessionId: string, work: () => Promise<void>): Promise<void> => {
    const settled: Promise<void> = (sessionTail.get(sessionId) ?? Promise.resolve())
      .then(work)
      .catch((err: unknown) => log('something the app did in a conversation by itself failed', err))
      .finally(() => {
        if (sessionTail.get(sessionId) === settled) sessionTail.delete(sessionId);
        link.notify({ type: 'event', event: 'sessions.changed' });
      });
    sessionTail.set(sessionId, settled);
    return settled;
  };
  /**
   * Deletes a conversation. Whatever still works in it has nobody left to work for: it is stopped, and the files
   * go only when it has written its last word, or that word would bring the conversation back.
   */
  const removeSession = async (sessionId: string): Promise<void> => {
    const reason = 'The conversation was deleted.';
    for (const controller of ownersTurns.get(sessionId) ?? []) controller.abort(new Error(reason));
    // A background task, a scheduled run, an answer on a messaging platform: stopped as by "Stop" on the Team page.
    const { services, turnStates, carryOn } = requireParts();
    const ending = services.runs.list().flatMap((summary) => {
      const run = summary.sessionId === sessionId ? services.runs.get(summary.id) : undefined;
      if (run === undefined) return [];
      if (services.runs.stop(run.id, reason)) services.approvals.cancelRun(run.id);
      return [run.done];
    });
    ending.push(carryOn.deleting(sessionId));
    // In the same queue as the turns, and before anything is waited for: after the turns that were there, and
    // before one the owner's next message starts, which would otherwise be deleted with the rest.
    let failed: { err: unknown } | undefined;
    await holdSession(sessionId, async () => {
      try {
        await Promise.all(ending);
        await turnStates.flush();
        await requireStore().remove(sessionId);
      } catch (err) {
        failed = { err };
      }
    });
    if (failed !== undefined) throw failed.err;
  };
  let parts: HostParts | null = null;
  /**
   * Who carries out what the owner allowed from the inbox while nobody was
   * watching, by kind. Filled as the services are built; a notice for a kind
   * nobody registered for is logged and dropped (the saved permission stays).
   */
  const deferredHandlers = new Map<DeferredKind, ((event: ApprovalResolved) => Promise<void>)[]>();

  const notReady = (): Error => new Error('The app is still starting. Try again in a moment.');

  // Resolved lazily so a turn that arrives before `init` fails with a clear message instead of crashing.
  const transcripts: TranscriptSink = {
    append: (sessionId, record) =>
      store === null ? Promise.reject(new Error('transcript store not initialised')) : store.append(sessionId, record),
    read: (sessionId) =>
      store === null ? Promise.reject(new Error('transcript store not initialised')) : store.read(sessionId),
  };

  const levelChanges = createLevelChanges(log);
  const requireParts = (): HostParts => {
    if (parts === null) throw notReady();
    return parts;
  };
  const requireStore = (): TranscriptStore => {
    if (store === null) throw notReady();
    return store;
  };

  const getSettings = (): Settings => {
    if (settings === null) throw new Error('The app is still starting. Try again in a moment.');
    return settings;
  };

  /** Test builds only: points a provider at the mock server that stands in for it. Main never sets this when packaged. */
  const withTestEndpoints = (next: Settings): Settings => {
    const map = testOverrides.providerBaseUrls;
    if (map === undefined) return next;
    return {
      ...next,
      providers: next.providers.map((p) => {
        const to = Object.entries(map).find(([from]) => sameEndpoint(from, p.baseUrl))?.[1];
        return to === undefined ? p : { ...p, baseUrl: to };
      }),
    };
  };

  async function readScanCache(): Promise<ReturnType<typeof parseScanCache>> {
    if (userDataDir === null) return [];
    try {
      const text = await readFile(join(userDataDir, SCAN_CACHE_FILE), 'utf8');
      return text.length > SCAN_CACHE_MAX_BYTES ? [] : parseScanCache(text);
    } catch {
      return [];
    }
  }

  /**
   * Addresses of the model servers the user has saved as providers, when they
   * are on this PC or the local network. These are asked directly: the user
   * chose them, and the app talks to them anyway to list models and chat.
   */
  function savedLocalEndpoints(): ScanEndpoint[] {
    if (settings === null) return [];
    const out: ScanEndpoint[] = [];
    for (const provider of settings.providers) {
      if (!provider.enabled || !provider.local) continue;
      try {
        const url = new URL(provider.baseUrl);
        const host = allowedHost(url.hostname);
        const port = url.port === '' ? 80 : Number(url.port);
        if (url.protocol === 'http:' && host !== undefined) out.push({ host, port });
      } catch {
        /* an unreadable address is simply not probed */
      }
    }
    return out;
  }

  /**
   * This PC's well-known ports, plus the servers already saved as providers.
   * Addresses that were merely seen by an earlier network look are not
   * contacted from here: this runs without a click (at launch, after chat
   * turns, inside health checks), and the PC may be on another network by now.
   */
  async function detectRuntimes(): Promise<DetectedRuntime[]> {
    const targets = testOverrides.scanTargets;
    const local = detectLocalRuntimes(
      targets === undefined
        ? undefined
        : { targets: (targets.localPorts ?? []).map((port) => ({ kind: 'openai-compatible' as const, port })) },
    );
    const saved = savedLocalEndpoints();
    const [here, known] = await Promise.all([local, saved.length === 0 ? [] : revalidate(saved).catch(() => [])]);
    const seen = new Set(here.map((rt) => rt.rootUrl));
    return [...here, ...known.filter((rt) => !seen.has(rt.rootUrl))];
  }

  /** Answered once per run of the host; later calls get the same answer without touching the network again. */
  let remembered: Promise<DetectedRuntime[]> | null = null;

  /**
   * Asks the servers the last network look found whether they are still
   * there, at most once per launch, and only those found on the network this
   * PC is on right now (see eligibleServers).
   */
  function revalidateRemembered(): Promise<DetectedRuntime[]> {
    remembered ??= readScanCache()
      .then((cached) => {
        const eligible = eligibleServers(cached, { interfaces: systemInterfaces(), now: Date.now() });
        return eligible.length === 0 ? [] : revalidate(eligible);
      })
      .catch(() => []);
    return remembered;
  }

  async function forgetScan(): Promise<null> {
    remembered = Promise.resolve([]);
    if (userDataDir !== null) await rm(join(userDataDir, SCAN_CACHE_FILE), { force: true });
    return null;
  }

  async function runScan(): Promise<DetectedRuntime[]> {
    const { localPorts: _localPorts, ...targets } = testOverrides.scanTargets ?? {};
    const found = await scanNetwork({
      ...targets,
      onProgress: (progress) => link.notify({ type: 'event', event: 'providers.scanProgress', progress }),
    });
    // The scan just asked every one of them, so there is nothing left to revalidate this run.
    remembered = Promise.resolve(found);
    if (userDataDir !== null) {
      // A cache that cannot be written only costs the next launch a fresh look.
      await writeFile(
        join(userDataDir, SCAN_CACHE_FILE),
        serializeScanCache(found, { interfaces: systemInterfaces(), now: Date.now() }),
        { mode: 0o600 },
      ).catch((err: unknown) => log('could not remember the servers that were found', err));
    }
    return found;
  }

  const link: MainLink = new MainLink(
    parentPort,
    {
      onInit(init) {
        testOverrides = init.testOverrides;
        ollamaModelsDir = init.ollamaModelsDir;
        // On Windows: also trust the certificate authorities this computer trusts. Node's own reading of the store
        // first; when it has none, main is asked once. Until an answer is there the shipped authorities are used.
        if (loadSystemRootsFromNode() === null) {
          void link.trustRoots().then((roots) => {
            if (roots.length > 0) setSystemRoots(roots, 'powershell');
          });
        }
        settings = withTestEndpoints(init.settings);
        userDataDir = init.userDataDir;
        // Before anything looks for a program: what lies in a bot's folder is not started outside a container, and
        // the first look (the shells of the container below) comes before main has said which folders those are.
        setBotFolders(
          createBotFolders({
            settings: () => settings,
            policy: (botId) => link.sandboxPolicy(botId, { look: true }),
            dataDir: init.userDataDir,
            homeDir: homedir(),
            recorded: async () => (await windowsContainer()?.botFolders()) ?? [],
          }),
        );
        // The command container on Windows (sandbox/winContainer.ts). It exists only where main named its helper
        // and the file is really there; whether it is then USED is decided by its own self-test, which the
        // command runner awaits before it answers anything. Set before the parts are built: the runner, the
        // add-on programs and the coding programs all ask for it.
        const helper = init.windowsHelperPath;
        // A check that passed is remembered between starts and used at once at the next one, while this start
        // checks again in the background (winContainer.ts says why that is safe). The tests may name another
        // file for it and have it believed without a second check.
        const remembered = testOverrides.containerCheck;
        const container =
          process.platform === 'win32' && helper !== undefined && existsSync(helper)
            ? createHostWindowsContainer({
                helperPath: helper,
                dataDir: init.userDataDir,
                homeDir: homedir(),
                // A result shared by the tests was not made by a running app and carries no version of one.
                ...(remembered !== undefined ? { rememberedFile: remembered.file, trustRemembered: remembered.trust === true } : init.appVersion !== undefined ? { appVersion: init.appVersion } : {}),
                log,
              })
            : null;
        setWindowsContainer(container);
        if (container !== null) {
          // The self-test is started now, not at the first question: on a first start every turn waits for its
          // answer, and the seconds it takes are better spent while the window is still opening. (A test that
          // forces another runner never asks for it, and does not pay for it.)
          if (testOverrides.forceRunner === undefined) void container.probe().catch(() => undefined);
          // Behind the check of the container, which commands are waiting for.
          const checked = testOverrides.forceRunner === undefined ? container.checked().catch(() => undefined) : Promise.resolve();
          void checked.then(() => container.reconcile(currentRules, { unused: true })).catch((err: unknown) => log('windows container: old access rights could not be tidied', err));
        }
        store = new TranscriptStore(init.userDataDir);
        parts = buildParts(init.userDataDir);
        // The scheduler reads the user's on/off switch on every tick; a switched-off schedule starts nothing.
        parts.scheduler.start();
        // Connector tools exist only for connectors that are in settings and switched on.
        parts.services.connectors.sync(settings);
        parts.services.mail.start();
        // Built here, not at module load: the API address may be a test override from `init`.
        discord = buildDiscord();
        if (init.settings.integrations.discord.enabled) {
          void discord.start().catch((err: unknown) => log('discord start failed', err));
        }
        // The other platforms run on the gateway core; each starts only when the owner switched it on.
        for (const platform of ['telegram', 'slack'] as const) {
          if (init.settings.integrations[platform].enabled) void parts.gateway.start(platform).catch((err: unknown) => log(`${platform} start failed`, err));
        }
        parts.mcp.start();
        parts.mcp.sync(settings);
        parts.folders.start();
        parts.readiness.start();
        parts.runtime.onSettingsChanged(settings);
        parts.desktop.refresh();
        // Jobs that came back just before the app was closed: a bot carries on with them now, once.
        parts.carryOn.appStarted();
        parts.meaning.start();
      },
      onSettingsChanged(next) {
        const before = settings;
        settings = withTestEndpoints(next);
        const container = windowsContainer();
        if (container !== null) {
          // A bot that was deleted, given another folder or lost one keeps no rights in the old one.
          void container.reconcile(currentRules).catch((err: unknown) => log('windows container: old access rights could not be tidied', err));
        }
        discord?.onSettingsChanged(settings);
        // A bot may have been given another level on its page.
        levelChanges.changed();
        if (parts !== null && next.background.paused && before?.background.paused !== true) {
          // "Pause all bots" was just switched on. Every model call is refused from now on by the budget meter;
          // a goal is more than one run (its lead waits inside the call that handed out its tasks, and tasks
          // wait their turn), so the goals that are going are put on hold here, to be continued by the owner.
          try {
            parts.services.goals.holdForPause();
          } catch (err) {
            log('goals could not be put on hold for the pause', err);
          }
        }
        if (parts !== null) {
          const { mail, calendar, connectors } = parts.services;
          const { gateway, mcp, folders, readiness, runtime, carryOn, meaning } = parts;
          const current = settings;
          // Each is told separately and a fault in one does not keep the news from the others.
          for (const tell of [
            () => mail.onSettingsChanged(next),
            () => calendar.onSettingsChanged(next),
            () => connectors.sync(next),
            () => gateway.onSettingsChanged(current),
            () => mcp.sync(current),
            () => folders.onSettingsChanged(current),
            () => readiness.onSettingsChanged(current),
            () => runtime.onSettingsChanged(current),
            () => parts?.desktop.refresh(),
            // "Resume all bots" was chosen, or the switch itself was changed: what came back meanwhile is looked at.
            () => carryOn.settingsChanged(),
            () => meaning.settingsChanged(),
          ]) {
            try {
              tell();
            } catch (err) {
              log('a service could not take the new settings', err);
            }
          }
        }
      },
      onApprovalResolved(event) {
        const handlers = (DEFERRED_KIND_SET.has(event.kind) ? deferredHandlers.get(event.kind as DeferredKind) : undefined) ?? [];
        if (handlers.length === 0) log(`nothing carries out an allowed "${event.kind}" request yet`);
        for (const handler of handlers) void handler(event).catch((err: unknown) => log('an allowed request could not be carried out', err));
      },
      onClientPort: (port) => attachClient(port),
      onRpc: (request) => handleRpc(request),
      onShutdown: () => shutdown(),
    },
    { log, ...(options.exit !== undefined ? { exit: options.exit } : {}) },
  );

  /** Requests the main process makes for the host, with the credential attached there. Used only for kinds in BROKERED. */
  const brokerFetch = createBrokerFetch(link);
  /**
   * The same, for model calls. A model may take minutes before its first byte, and the adapters keep their own
   * time limits (and the Stop button) through the request's signal, so the broker's own wait is set to its maximum.
   */
  const providerFetch: typeof fetch = (input, init) => brokerFetch(input, { ...init, timeoutMs: PROVIDER_HEAD_WAIT_MS } as RequestInit);

  /**
   * A provider's credential as the host may hold it, and the `fetch` it is
   * good on: the key itself, or (with the broker on for providers) a handle
   * together with the fetch that goes through the main process.
   */
  async function providerAccess(provider: ProviderConfig, keyId?: string): Promise<{ apiKey: string | null; fetch?: typeof fetch }> {
    // A provider used through a sign-in has no key at all: main hands out a stand-in for the sign-in's current
    // token, good only towards that provider's own address, and never the token itself.
    if (provider.signIn !== undefined) return { apiKey: await link.resolveSecret(provider.id, undefined, { via: 'broker' }), fetch: providerFetch };
    if (provider.auth === 'none') return { apiKey: null };
    if (BROKERED.has('provider')) return { apiKey: await link.resolveSecret(provider.id, keyId, { via: 'broker' }), fetch: providerFetch };
    return { apiKey: await link.resolveSecret(provider.id, keyId) };
  }

  const deps: ChatSessionDeps = {
    getSettings,
    resolveModel,
    getAdapter,
    resolveSecret: (key) => link.resolveSecret(key),
    transcripts,
    log,
  };

  /**
   * Builds every service of the host for one profile folder and wires them
   * together. Each module is created through its factory, so a module that is
   * still a placeholder is simply inert here.
   */
  function buildParts(dir: string): HostParts {
    setSqliteDisabled(testOverrides.disableSqlite === true);
    setSsrfTestHosts(testOverrides.ssrfTestHosts ?? {});
    const now = (): Date => new Date();
    const limits = (): Settings['limits'] => getSettings().limits;
    const profile = (): ReturnType<typeof profileFor> => profileFor(limits());

    const roster = createRoster(getSettings);
    const runs = createRunRegistry({
      limits,
      onStatus: (list) => link.notify({ type: 'event', event: 'runs.status', runs: list }),
      now,
    });
    const meter = createBudgetMeter({
      limits,
      botLimits: (botId) => roster.get(botId)?.limits,
      prices: () => getSettings().prices,
      providerIsLocal: (providerId) => findProvider(getSettings(), providerId)?.local === true,
      store: createUsageStore(join(dir, 'usage')),
      now,
      paused: () => getSettings().background.paused,
      onUpdate: (scope) => {
        // The line under a chat is about the bot the owner is talking to; what the app does for the memory is not.
        if (scope.botId !== MEANING_USER) link.notify({ type: 'event', event: 'meter.update', snapshot: meter.snapshot(scope) });
      },
      onLoadError: (err) => log('earlier usage could not be read: today\'s totals start from zero, so the day limits count only what is used from now on', err),
    });
    const words = createMemoryStore(join(dir, 'memory'), {
      openDb: openSqlite,
      now,
      onChange: (cleared) => {
        link.notify({ type: 'event', event: 'memory.changed' });
        meaning.memoryChanged(cleared);
      },
    });
    const meaningWaits = testOverrides.memoryMeaning;
    const meaning = createMeaningSearch({
      dir: join(dir, 'memory'),
      words,
      openDb: openSqlite,
      settings: getSettings,
      access: (provider) => providerAccess(provider),
      meter,
      yieldToChat: (signal) => runs.yieldToChat(signal),
      working: () => runs.activeWorkers() > 0,
      onStatus: (status) => link.notify({ type: 'event', event: 'memory.meaning', status }),
      switchOff: (model) => link.meaningPassedOn(model),
      now,
      log,
      waits: {
        ...(meaningWaits?.startMs !== undefined ? { startMs: meaningWaits.startMs } : {}),
        ...(meaningWaits?.changeMs !== undefined ? { changeMs: meaningWaits.changeMs } : {}),
        ...(meaningWaits?.retryMs !== undefined ? { retryMs: [meaningWaits.retryMs] } : {}),
      },
    });
    /** The memory as everybody else sees it: the files and their word search, with the search by meaning in front. */
    const memory: MemoryStore = { ...words, search: meaning.search };
    const localRunner = createCommandRunner({
      platform: process.platform,
      ...(testOverrides.forceRunner !== undefined ? { force: testOverrides.forceRunner } : {}),
      // The same empty folder the app's own Git calls name as the place of their hooks; no bot can write there.
      gitNoHooksDir: join(dir, 'git-no-hooks'),
      log,
    });
    // Programs the host starts itself are named by their full path. Asked before each use: the probe remembers
    // what it found, and looks again once that lies in a bot's folder.
    const programPath = (name: 'git' | 'docker'): Promise<string | null> => {
      const fixed = testOverrides.programPaths?.[name];
      return fixed !== undefined ? Promise.resolve(fixed) : createHostProbe(process.platform)(name).catch(() => null);
    };
    /** One container runner per image, made the first time the owner's setting asks for it. */
    const dockerRunners = new Map<string, CommandRunner>();
    const notUsable = (note: string): CommandRunner => ({
      capabilities: () => Promise.resolve({ kind: 'docker', available: false, fsWriteConfined: false, fsReadDenied: false, networkOff: false, networkAllowlist: false, processTreeKill: false, verifiedHere: false, note }),
      run: () => Promise.resolve({ exitCode: null, stdout: '', stderr: `The command was not run: ${note}`, truncated: false, timedOut: false, cancelled: false, durationMs: 0 }),
    });
    /**
     * The runner the owner's setting names, asked on every call. With "Docker" chosen there is no falling back:
     * a missing program or image name refuses the command, it never runs on this computer directly instead.
     */
    const activeRunner = async (): Promise<CommandRunner> => {
      const { executionBackend, dockerImage } = getSettings().agent;
      if (executionBackend !== 'docker') return localRunner;
      if (dockerImage === undefined) return notUsable('Commands are set to run in Docker, but no image is named ("agent.dockerImage" in the settings file; the app has no page for it yet).');
      const dockerPath = await programPath('docker');
      if (dockerPath === null) return notUsable('Commands are set to run in Docker, but Docker was not found on this computer.');
      const key = `${dockerPath}\n${dockerImage}`;
      let made = dockerRunners.get(key);
      if (made === undefined) {
        made = createCommandRunner({ platform: process.platform, backend: { kind: 'docker', dockerPath, image: dockerImage }, log });
        dockerRunners.set(key, made);
      }
      return made;
    };
    const runner: CommandRunner = {
      capabilities: async () => (await activeRunner()).capabilities(),
      async capabilitiesNow() {
        const active = await activeRunner();
        return active.capabilitiesNow !== undefined ? active.capabilitiesNow() : active.capabilities();
      },
      run: async (request, policy, signal, onOutput) => (await activeRunner()).run(request, policy, signal, onOutput),
      // Only the runner in force can say whether the route exists; one without it (Docker) refuses here.
      async runOutside(...args) {
        const active = await activeRunner();
        if (active.runOutside === undefined) return { exitCode: null, stdout: '', stderr: RUNNER_TEXTS.outsideNotAllowed, truncated: false, timedOut: false, cancelled: false, durationMs: 0 };
        return active.runOutside(...args);
      },
    };
    // Main keeps its own copy of what the runner can do and decides by it whether a command must ask. It is told
    // in the very moment that changes, before any request of the host that follows.
    localRunner.onChange?.(() => link.reportRunnerChanged());
    const git = async (): Promise<GitRunner | null> => {
      const gitPath = await programPath('git');
      return gitPath === null ? null : createGitRunner({ gitPath, baseEnv: baseHostEnv(), emptyDir: join(dir, 'git-no-hooks') });
    };
    setCommandTiming({ file: join(dir, 'timing', 'commands.json'), enabled: () => getSettings().agent.learnedTimeouts, now, log });
    const spill = createSpillStore(join(dir, 'scratch'), STANDARD_PROFILE.results);
    setWebArchiveDir(join(dir, 'web-archive'));

    // The schedule lives in SQLite. Without it the scheduler says so; it never pretends to run.
    let schedulerStore: SchedulerStore | null = null;
    let schedulerReason: string | undefined;
    try {
      schedulerStore = openSchedulerStore(openSqlite(join(dir, 'scheduler', 'scheduler.sqlite')));
    } catch (err) {
      schedulerReason =
        err instanceof SqliteUnavailableError
          ? 'Routines need a database that is not available on this computer.'
          : 'The schedule could not be opened.';
      log('scheduler store unavailable', err);
    }
    const scheduler = createScheduler({
      store: schedulerStore,
      ...(schedulerReason !== undefined ? { unavailableReason: schedulerReason } : {}),
      now,
      timers: REAL_TIMERS,
      tickMs: testOverrides.schedulerTickMs ?? SCHEDULER_TICK_MS,
      runRoutine: async (routine, run, signal, event) => {
        // A fresh conversation every time: the routine's own prompt is all the model is given.
        const safeId = routine.id.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 36);
        const sessionId = `routine-${safeId}-${Date.parse(run.scheduledFor).toString(36)}-${Date.now().toString(36)}`.slice(0, 64);
        const result = await runAgentTurn(
          loop,
          {
            turnId: `routine-${run.id}`.slice(0, MAX_TURN_ID_LENGTH),
            sessionId,
            runKind: 'scheduled',
            botId: routine.botId,
            // What started the run (a message that arrived) comes after the owner's own prompt, already framed as
            // untrusted data by whoever built the block.
            input: { text: event === undefined ? routine.prompt : `${routine.prompt}\n\n${event.promptBlock}` },
            // An event can only narrow what the bot may use in the run it starts.
            ...(event?.toolNames !== undefined ? { toolNames: event.toolNames } : {}),
            // What started it was written by somebody else, or its prompt may have been (a bot made the task after
            // reading such words), and the run's requests to send say so (learned trust).
            ...(event !== undefined || routine.othersWords === true ? { outsideInput: true } : {}),
            // Nobody is there to answer: anything that needs a yes is queued for the owner, never run.
            unattended: true,
            tokenBudget: routine.tokenBudget,
          },
          () => undefined,
          signal,
        );
        link.notify({ type: 'event', event: 'sessions.changed' });
        return { ...routineOutcome(result), sessionId };
      },
      notify: (notice) =>
        notice.type === 'changed'
          ? link.notify({ type: 'event', event: 'routines.changed' })
          : link.notify({ type: 'event', event: 'routines.runFinished', run: notice.run, routineName: notice.routineName }),
      // "Pause all bots" stops the timetable too. Times that pass meanwhile are missed, and made up by each
      // task's own rule once the owner resumes.
      enabled: () => getSettings().scheduler.enabled && !getSettings().background.paused,
      offReason: () => (getSettings().background.paused ? BACKGROUND_TEXTS.paused : undefined),
      audit: (entry) => void link.appendAudit(entry).catch((err: unknown) => log('an audit line could not be written', err)),
    });

    const runSubagent = createSubagentRunner({
      runTurn: (req, emit, signal) => runAgentTurn(loop, req, emit, signal),
      // A helper on a model on this PC shares one machine with its parent: it gets more time and runs one at a time.
      isLocalModel: (bot) => buildCompletionPlan(getSettings(), { role: 'main', bot })?.candidates[0]?.provider.local === true,
      runs,
      limits,
      spill,
      profile,
      ...(testOverrides.subagentTimeoutMs !== undefined ? { timeoutMs: testOverrides.subagentTimeoutMs } : {}),
    });

    // Declared before the services that need them; both only run once everything below exists.
    const oneShot = createOneShot({
      planFor: (input) => buildCompletionPlan(getSettings(), input),
      completion: (plan, req, signal, options) => loop.completion(plan, req, signal, options),
      meter,
      activeWorkers: () => runs.activeWorkers(),
      maxRetries: () => profile().maxRetries,
      now,
      log,
    });
    const deferred: HostServices['deferred'] = {
      on(kind, handler) {
        const list = deferredHandlers.get(kind) ?? [];
        list.push(handler);
        deferredHandlers.set(kind, list);
      },
    };
    const audit = createAuditClient(link, log);
    const resolveMailbox: HostServices['secrets']['resolveMailbox'] = (mailboxId, botId, use, fresh) => {
      // The calendar and contacts of a password mailbox are reached over https, so this process is given a stand-in for
      // the password, never the password; main releases it in no other form. Mail itself is not https and gets the value.
      const mailbox = getSettings().mail.mailboxes.find((entry) => entry.id === mailboxId);
      return link.resolveMailboxSecret(mailboxId, botId, use, fresh, mailbox?.provider === 'imap' && isDavUse(use) ? { via: 'broker' } : undefined);
    };

    // Files from outside: quarantine, the parser (reached through main) and pictures.
    const attachmentsDir = join(dir, 'attachments');
    const images = createImagePreparer({
      dir: attachmentsDir,
      link: { prepareImage: (sha256, opts) => link.prepareImage(sha256, opts) },
      put: (bytes) => attachments.put(bytes, { kind: 'transient' }),
      log,
    });
    const attachments: AttachmentService = createAttachmentService({
      dir: attachmentsDir,
      link: { runParser: (job) => link.runParser(job) },
      vision: createVisionFallback({ settings: getSettings, oneShot, images, dir: attachmentsDir, log }),
      estimateTokens: estimateTextTokens,
      settings: getSettings,
      log,
    });

    // The outbox is made after the mail service, which asks it which messages the app itself sent.
    const sentLog: { find?: (mailboxId: string, messageId: string) => { serverId?: string; folder?: string } | null } = {};
    const mail = createMailService({
      dir: join(dir, 'mail'),
      sentRecord: (mailboxId, messageId) => sentLog.find?.(mailboxId, messageId) ?? null,
      settings: getSettings,
      connectors: { gmail: createGmailConnector, microsoft: createGraphConnector, imap: createImapSmtpConnector },
      mime: mimeCodec,
      attachments,
      resolveCredential: resolveMailbox,
      oneShot,
      routines: { list: () => scheduler.list(), fireEvent: (routineId, event) => scheduler.fireEvent(routineId, event) },
      audit,
      estimateTokens: estimateTextTokens,
      notify: {
        status: (statuses) => link.notify({ type: 'event', event: 'mail.status', statuses }),
        changed: (mailboxId) => link.notify({ type: 'event', event: 'mail.changed', mailboxId }),
      },
      ...(testOverrides.mailApiBases !== undefined ? { apiBases: testOverrides.mailApiBases } : {}),
      ...(testOverrides.mailTestHosts !== undefined ? { testHosts: testOverrides.mailTestHosts } : {}),
      ...(testOverrides.mailTestCaFile !== undefined ? { testCaFile: testOverrides.mailTestCaFile } : {}),
      ...(testOverrides.mailPollMs !== undefined ? { pollMsOverride: testOverrides.mailPollMs } : {}),
      ...(testOverrides.imapIdleRefreshMs !== undefined ? { idleRefreshMs: testOverrides.imapIdleRefreshMs } : {}),
      now,
      log,
    });
    const calendar = createCalendarService({
      settings: getSettings,
      resolveCredential: resolveMailbox,
      deferred,
      audit,
      // Through the services built just below: an entry allowed from the inbox after a restart is created without waiting for a first calendar call.
      approvals: {
        request: (request, signal) => services.approvals.request(request, signal),
        redeem: (token, input) => services.approvals.redeem(token, input),
      },
      ...(testOverrides.mailApiBases !== undefined ? { apiBases: testOverrides.mailApiBases } : {}),
      brokerFetch,
      now,
      log,
    });

    const registry = createToolRegistry();
    const connectorDeps: ConnectorDeps = {
      credential: async (connectorId, botId) => {
        // A web service reached directly gets handles; a database or a tunnelled service needs the value itself
        // (their connections are made here, in protocols the broker does not speak).
        const connector = getSettings().connectors.find((entry) => entry.id === connectorId);
        // The token for Google Sheets and the one for QuickBooks are only ever given as a handle, whatever is brokered otherwise.
        const direct = connector?.kind === 'google-sheets' || connector?.kind === 'quickbooks' || (BROKERED.has('connector') && connector?.kind === 'http-api' && connector.tunnel === undefined);
        const released = await link.resolveConnectorSecret(connectorId, botId, direct ? { via: 'broker' } : undefined);
        if (released.ok) return released.value;
        return released.reason === 'not-answering' ? 'not-answering' : null;
      },
      tunnel: createTunnelOpener({ log }),
      protectedPlaces: () => link.protectedPlaces(),
      settings: getSettings,
      now,
      log,
    };
    const connectors = createConnectorService({ registry, handlers: [createHttpApiHandler({ audit, ...(BROKERED.has('connector') ? { brokerFetch } : {}) }), databaseHandler, filesHandler, createSheetsHandler({ brokerFetch, ...(testOverrides.googleSheetsApiBase !== undefined ? { apiBase: testOverrides.googleSheetsApiBase } : {}) }), createQuickbooksHandler({ brokerFetch, ...(testOverrides.quickbooksApiBase !== undefined ? { apiBase: testOverrides.quickbooksApiBase } : {}) })], deps: connectorDeps });

    // ----- Phase 2 services. Each comes from its own factory; one that is still a placeholder is simply inert. -----
    /** An audit line from a service that has no run of its own. Never throws: recording must not break the work. */
    const note = (kind: 'gateway' | 'mcp' | 'skill' | 'fleet' | 'runtime' | 'browser' | 'engine' | 'review' | 'flow' | 'voice', entry: { botId?: string; runId?: string; tool?: string; action: string; status: string; resource?: string; detail?: string }): void => {
      void audit.append({ kind, ...entry }).catch((err: unknown) => log('an audit line could not be written', err));
    };
    const plainFetch: typeof fetch = (input, init) => fetch(input, init);
    const via = (kind: 'provider' | 'gateway' | 'search' | 'mcp' | 'voice'): { via: 'broker' } | undefined => (BROKERED.has(kind) ? { via: 'broker' } : undefined);
    const traces = createTraceRecorder({ dir: join(dir, 'traces'), settings: () => getSettings().traces, fetch: plainFetch, now, log });
    const repairs = createRepairStore(join(dir, 'local-profile'), now);
    const browser = createBrowserClient(link);
    const search = createSearchService({
      settings: getSettings,
      resolveKey: (providerId, how) => link.resolveServiceSecret('search', providerId, how !== undefined ? { via: how } : via('search')),
      fetch: plainFetch,
      ...(BROKERED.has('search') ? { brokerFetch } : {}),
      ...(testOverrides.searchApiBases !== undefined ? { apiBases: testOverrides.searchApiBases } : {}),
      audit: (entry) => void audit.append({ kind: 'tool', tool: 'web_search', ...entry }).catch(() => undefined),
      timers: REAL_TIMERS,
      now,
      log,
    });
    // Who is at work in which folders, for the tools of every bot and for the checks of workflows alike.
    const folderTurns = createFolderTurns();
    const skills = createSkillService({
      list: (botId) => link.skillsList(botId),
      read: (botId, name, file) => link.skillsRead(botId, name, file),
      propose: (botId, name, body) => link.skillsPropose(botId, name, body),
      trustCheck: (botId, folder, digest, files) => link.trustCheck(botId, folder, digest, files),
      audit: (entry) => note('skill', entry),
      now,
      log,
    });
    const mcp = createMcpService({
      settings: getSettings,
      registry,
      servicePolicy: (serverId) => link.servicePolicy('mcp', serverId),
      startService: startStdioService,
      resolveToken: (serverId, how) => link.resolveServiceSecret('mcp', serverId, how !== undefined ? { via: how } : via('mcp')),
      fetch: plainFetch,
      ...(BROKERED.has('mcp') ? { brokerFetch } : {}),
      audit: (entry) => note('mcp', entry),
      onStatus: (statuses) => link.notify({ type: 'event', event: 'mcp.status', statuses }),
      ...(testOverrides.mcpConnectTimeoutMs !== undefined ? { connectTimeoutMs: testOverrides.mcpConnectTimeoutMs } : {}),
      timers: REAL_TIMERS,
      now,
      log,
    });
    // How many requests each conversation's unattended work has put aside for the owner. A background task reads
    // it when it ends, so a task that left something waiting says so instead of calling itself finished.
    const queuedBySession = new Map<string, number>();
    const fleet = createFleetService({
      dir: join(dir, 'fleet'),
      settings: getSettings,
      roster,
      runs,
      meter,
      runTurn: (request, signal) => runAgentTurn(loop, request, () => undefined, signal),
      queuedApprovals: (sessionId) => queuedBySession.get(sessionId) ?? 0,
      audit: (entry) => note('fleet', entry),
      onChanged: () => {
        link.notify({ type: 'event', event: 'fleet.changed' });
        link.notify({ type: 'event', event: 'sessions.changed' });
      },
      carryOn: () => getSettings().background.carryOn,
      onDue: (sessionId) => carryOn.arrived(sessionId),
      now,
      log,
    });
    // Goals: the lead is one ordinary turn of the loop, a task one ordinary helper. Nothing here runs a model another way.
    const goals = createGoalService({
      dir: join(dir, 'goals'),
      settings: getSettings,
      roster,
      runs,
      meter,
      runTurn: (request, emit, signal) => runAgentTurn(loop, request, emit, signal),
      runTask: (spec, parent) => runSubagent(spec, parent),
      // "Pause all bots": no goal is started or continued and no task of one starts while it is on.
      paused: () => getSettings().background.paused,
      policy: (botId) => link.sandboxPolicy(botId).catch(() => null),
      toolInfo: (name) => {
        const spec = registry.get(name);
        return spec === undefined ? undefined : { category: spec.category, effect: spec.effect, external: spec.contentKind === 'external' };
      },
      serverOf: (bot) => {
        const provider = buildCompletionPlan(getSettings(), { role: 'main', bot })?.candidates[0]?.provider;
        return provider === undefined ? undefined : { id: provider.id, local: provider.local };
      },
      audit: (entry) => note('fleet', entry),
      onChanged: (figuresOnly) => {
        link.notify({ type: 'event', event: 'goals.changed' });
        // A new task is a new conversation; a figure that moved is not.
        if (!figuresOnly) link.notify({ type: 'event', event: 'sessions.changed' });
      },
      now,
      log,
    });
    // Where to say that a goal started from a messaging platform has ended. Kept in memory only: after a restart
    // the goal is marked as interrupted and the owner continues it in the app.
    const goalReplies = new Map<string, (text: string) => void>();
    goals.onEnded((goal) => {
      const reply = goalReplies.get(goal.id);
      if (reply === undefined) return;
      goalReplies.delete(goal.id);
      reply(endedText(goal));
    });
    const gatewayGoals: GatewayGoals = {
      isLead: (botId) => leadBotOf(getSettings().bots)?.id === botId,
      start: async (platform, prompt, whenEnded) => {
        const current = getSettings();
        const lead = leadBotOf(current.bots);
        // SEC5: a bot held back for a risky combination answers people on messaging in words only, the owner
        // included. Judged exactly as for a reply on messaging (`messagingWordsOnly`), with what the command
        // runner measured on this computer; while that is not known, nothing counts as measured.
        if (lead !== undefined && messagingWordsOnly(current, lead.id, await runner.capabilities().catch(() => null))) return GOAL_HELD_BACK_TEXT;
        const started = goals.start({ prompt }, { platform });
        if (!started.ok) return started.message;
        goalReplies.set(started.goal.id, whenEnded);
        return STARTED_TEXT;
      },
      progress: (platform) => progressText(goals.list().find((goal) => goal.origin === platform)),
    };
    const group = createGroupChatRunner({ settings: getSettings, roster, runTurn: (request, emit, signal) => runAgentTurn(loop, request, emit, signal), transcripts, now, log });
    const hardware = async (): Promise<HardwareInfo | null> => {
      const read = await link.hardware();
      const memoryBytes = testOverrides.modelDownload?.memoryBytes;
      return read === null || memoryBytes === undefined ? read : { ...read, ramBytes: memoryBytes };
    };
    const modelDownloads = createModelDownloads({
      detect: detectRuntimes,
      memoryBytes: async () => (await hardware())?.ramBytes ?? 0,
      freeBytes: () => (testOverrides.modelDownload?.freeBytes !== undefined ? Promise.resolve(testOverrides.modelDownload.freeBytes) : ollamaFreeBytes(ollamaModelsDir)),
      onStatus: (status) => link.notify({ type: 'event', event: 'providers.modelDownload', status }),
      audit: (entry) => void audit.append({ kind: 'model', ...entry }).catch((err: unknown) => log('an audit line could not be written', err)),
      now: () => now().getTime(),
      ...(testOverrides.modelDownload?.stallMs !== undefined ? { stallMs: testOverrides.modelDownload.stallMs } : {}),
    });
    const runtime = createManagedRuntime({
      dir: join(dir, 'runtime'),
      settings: () => getSettings().runtime,
      hardware,
      startProcess: (spec) => startLongProcess(spec),
      fetch: plainFetch,
      reportProvider: (info) => {
        link.reportRuntimeProvider(info);
        return runnerEntryInForce('remove' in info ? null : info);
      },
      onStatus: (status) => link.notify({ type: 'event', event: 'runtime.status', status }),
      audit: (entry) => note('runtime', entry),
      ...(testOverrides.managedRuntime !== undefined ? { overrides: testOverrides.managedRuntime } : {}),
      execPath: process.execPath,
      hostEnv: baseHostEnv(),
      platform: process.platform,
      arch: process.arch,
      timers: REAL_TIMERS,
      now,
      log,
    });
    const folders = createFolderWatcher({
      dir: join(dir, 'watch-folders'),
      settings: getSettings,
      routines: { list: () => scheduler.list(), fireEvent: (routineId, event) => scheduler.fireEvent(routineId, event) },
      ...(testOverrides.folderPollMs !== undefined ? { pollMs: testOverrides.folderPollMs } : {}),
      timers: REAL_TIMERS,
      now,
      log,
    });
    const readiness = createReadinessWatch({
      settings: getSettings,
      reach: (ref, signal) => reachModel(ref, signal),
      onUpdate: (rows: RoleReadiness[]) => link.notify({ type: 'event', event: 'readiness.update', rows }),
      ...(testOverrides.readinessDelayMs !== undefined ? { delayMs: testOverrides.readinessDelayMs } : {}),
      timers: REAL_TIMERS,
      now,
      log,
    });
    // What a reply on a messaging platform may be told from this computer. Reading only: who gets what is decided
    // by the gateway from the owner's settings and from who is asking (shared/gateway.ts, gatewayKnowledge).
    const knowledge = createGatewayKnowledge({
      memory,
      bot: (id) => roster.get(id),
      listSessions: () => requireStore().list(),
      readSession: (sessionId) => requireStore().read(sessionId),
      estimateTokens: estimateTextTokens,
      log,
    });
    const gateway = createGatewayCore({
      settings: getSettings,
      resolveToken: (platform, name, how) => {
        const id = GATEWAY_SECRETS[platform][name];
        if (id === undefined) return Promise.resolve(null);
        const options = how !== undefined ? { via: how } : via('gateway');
        return link.resolveIntegrationSecret(id, options).catch(() => null);
      },
      runTurn: (args) => runGatewayTurn(args),
      knowledge: (request) => knowledge(request),
      // The lead bot reached from a platform: the gateway core has already made sure it is the owner, alone.
      goals: gatewayGoals,
      onStatus: (status) => link.notify({ type: 'event', event: 'gateway.status', status }),
      toolEffect: (name) => registry.get(name)?.effect,
      bot: (id) => roster.get(id),
      defaultBotId: () => roster.defaultBot().id,
      audit: (entry) => note('gateway', entry),
      fetch: plainFetch,
      ...(BROKERED.has('gateway') ? { brokerFetch } : {}),
      apiBases: {
        ...(testOverrides.discordApiBase !== undefined ? { discord: testOverrides.discordApiBase } : {}),
        ...(testOverrides.telegramApiBase !== undefined ? { telegram: testOverrides.telegramApiBase } : {}),
        ...(testOverrides.slackApiBase !== undefined ? { slack: testOverrides.slackApiBase } : {}),
      },
      ...(testOverrides.gatewayPollMs !== undefined ? { pollMs: testOverrides.gatewayPollMs } : {}),
      stateDir: join(dir, 'gateway'),
      now: () => Date.now(),
      timers: REAL_TIMERS,
      log,
    });
    // As for Discord: a pressed approval button goes straight to the main process, and a result or a request is posted
    // only to the owner as the settings have them at that moment.
    const mayPostResult = (ownerUserId: string): boolean => {
      const { background, integrations } = getSettings();
      return !background.paused && integrations.telegram.enabled && telegramOwner(integrations.telegram)?.userId === ownerUserId;
    };
    const telegram = createTelegramAdapter({
      onApprovalPress: (press) => link.telegramApprovalPress(press),
      mayPostResult,
      maySendRequest: (ownerUserId) => mayPostResult(ownerUserId) && getSettings().integrations.telegram.approvalsInDm,
    });
    for (const adapter of [createDiscordAdapter(), telegram, createSlackAdapter()]) gateway.register(adapter);

    // ----- Phase 3 services. Each comes from its own factory; one that is still a placeholder is simply inert. -----
    const engines = createEngineService({
      settings: getSettings,
      findProgram: (name) => findProgram(name).catch(() => null),
      runProgram: runHostProgram,
      // Inside this computer's container for programs when it has one in force; a coding program talks to its
      // maker's service, so it is given the network.
      contain: (start) => containProgram({ ...start, scratchDir: join(dir, 'engine-work', start.owner), network: true }, { log }),
      baseEnv: baseHostEnv(),
      homeDir: homedir(),
      ...(testOverrides.engineTimeoutMs !== undefined ? { timeoutMsOverride: testOverrides.engineTimeoutMs } : {}),
      audit: (entry) => note('engine', entry),
      now,
      log,
    });
    // Asked from the settings this process already holds: finding out whether the desktop can be reached costs main
    // one small question, not a second copy of the settings.
    const desktop = createDesktopClient({ desktopCommand: (botId, command) => link.desktopCommand(botId, command), requestSettings: () => Promise.resolve(getSettings()) });
    const worktrees = createWorktreeService({
      dir: join(dir, 'reviews'),
      git,
      settings: getSettings,
      policy: (botId, opts) => link.sandboxPolicy(botId, opts).catch(() => null),
      revisions: (stateDir, workspaceRoot) => createRevisionStore(stateDir, { workspaceRoot }),
      audit: (entry) => note('review', entry),
      onChanged: () => link.notify({ type: 'event', event: 'review.changed' }),
      ...(testOverrides.worktreeStaleMs !== undefined ? { staleMs: testOverrides.worktreeStaleMs } : {}),
      now,
      log,
    });
    const voice = createVoiceService({
      settings: getSettings,
      // Always a stand-in: the key of a speech service never reaches this process.
      resolveKey: (kind) => link.resolveServiceSecret('voice', kind, { via: 'broker' }),
      fetch: plainFetch,
      brokerFetch,
      audit: (entry) => note('voice', entry),
      now,
      log,
    });
    const canvas = createCanvasFiles({
      policy: (botId) => link.sandboxPolicy(botId).catch(() => null),
      reviewCopyPolicy: (botId, sessionId) => reviewCopyPolicy(botId, sessionId),
      onChanged: (botId) => link.notify({ type: 'event', event: 'files.changed', botId }),
      now,
      log,
    });
    const presummary = createPresummariser({
      enabled: () => getSettings().agent.presummary,
      now,
      log,
    });
    const flows = createFlowRuntime({
      dir: join(dir, 'flows'),
      settings: getSettings,
      roster,
      runs,
      meter,
      // The runtime reads a worker's events to see a request left in Approvals, so its item reads "waiting for your OK".
      runTurn: (request, signal, onEvent) => runAgentTurn(loop, { ...request, runKind: 'workflow', unattended: true }, onEvent ?? (() => undefined), signal),
      policy: (botId) => link.sandboxPolicy(botId).catch(() => null),
      // A check command is a command like any other: it is put to main under the bot's own rules, as a run
      // nobody is watching. A yes is bound to this exact command and folder; nothing a step wrote can stand in
      // for it. While the request waits in Approvals the run pauses, and Resume asks again with the same payload.
      runCommand: async (botId, request, signal) => {
        const policy = await link.sandboxPolicy(botId).catch(() => null);
        if (policy === null) return { ok: false, message: 'This bot no longer exists.' };
        // A workflow runs with nobody watching. Where Git only runs outside the Windows container, and only on
        // a yes given by somebody who is there, a check that is a Git command is refused with the reason: it is
        // neither run inside (where Git cannot start) nor left waiting for a yes that would run it unwatched.
        const runnerNow = await runner.capabilities().catch(() => null);
        if (runnerNow !== null && gitNeedsOutside(runnerNow) && (await commandLineUsesGit(request.command, request.shell, policy, request.cwd))) return { ok: false, message: GIT_CHECK_REFUSED };
        const payload = { tool: 'run_command', shell: request.shell, command: request.command, cwd: request.cwd, stdin: null, timeoutMs: request.timeoutMs, network: policy.network };
        const decision = await services.approvals
          .request(
            {
              runId: `flowcheck-${randomUUID()}`,
              taskId: 'flow-check',
              botId,
              kind: 'command',
              action: 'shell',
              ruleKey: 'shell:compound',
              summary: `Run a workflow check: ${request.command.split('\n')[0]?.slice(0, 160) ?? ''}`,
              payload,
              reason: 'A step of a workflow checks its result with this command.',
              unattended: true,
              alwaysAllowOffered: false,
            },
            signal,
          )
          .catch(() => null);
        if (decision === null) return { ok: false, message: 'The check command could not be asked about.' };
        if (decision.outcome === 'queued') return { ok: false, waiting: true, message: 'The check command is waiting for your OK in Approvals.' };
        if (decision.outcome !== 'approved') return { ok: false, message: 'The check command was not allowed.' };
        if (!(await services.approvals.redeem(decision.token, payload).catch(() => false))) return { ok: false, message: 'The approval for the check command could not be used.' };
        // Stopped while it waited: the command is then not started either, and says so itself.
        const leave = await folderTurns.writing({ botId, folders: botWritableRoots(policy) }, CHECK_WAIT_MS, signal).catch(() => undefined);
        if (leave === null) return { ok: false, message: 'The check command was not run: a Git command has had this folder for too long.' };
        try {
          return { ok: true, result: await runner.run(request, policy, signal) };
        } finally {
          leave?.();
        }
      },
      audit: (entry) => note('flow', entry),
      onChanged: () => {
        link.notify({ type: 'event', event: 'flows.changed' });
        link.notify({ type: 'event', event: 'sessions.changed' });
      },
      ...(testOverrides.flowRetryDelayMs !== undefined ? { retryDelayMs: testOverrides.flowRetryDelayMs } : {}),
      timers: REAL_TIMERS,
      now,
      log,
    });

    const services = createHostServices({
      link,
      models: { oneShot },
      deferred,
      mail,
      calendar,
      attachments,
      connectors,
      meter,
      memory,
      roster,
      runs,
      runner,
      spill,
      scheduler,
      runSubagent,
      brokerFetch,
      search,
      browser,
      skills,
      mcp,
      fleet,
      goals,
      traces,
      engines,
      desktop,
      worktrees,
      settings: getSettings,
      now,
      log,
    });
    {
      const askMain = services.approvals.request.bind(services.approvals);
      services.approvals.request = async (input, signal, onWaiting, recall) => {
        // A request from work on a goal says so, whichever tool or service asks: the inbox shows the goal and
        // the task, and holds standing answers to what every bot above the asker would be allowed too. Found
        // by the asking conversation, which the host names; nothing in the request itself can claim or drop it.
        const session = input.sessionId ?? runs.get(input.runId)?.sessionId;
        const { delegated: _claimed, ...asked } = input;
        const label = session === undefined ? undefined : goals.labelFor(session);
        const decision = await askMain(label !== undefined ? { ...asked, delegated: label } : asked, signal, onWaiting, recall);
        if (decision.outcome === 'queued' && session !== undefined) {
          // Bounded: the oldest conversation's count goes first. Only a task that has just ended reads its own.
          if (!queuedBySession.has(session) && queuedBySession.size >= 500) {
            const oldest = queuedBySession.keys().next();
            if (oldest.done !== true) queuedBySession.delete(oldest.value);
          }
          queuedBySession.set(session, (queuedBySession.get(session) ?? 0) + 1);
        }
        return decision;
      };
    }

    const outbox = createMailOutbox({
      dir: join(dir, 'mail'),
      settings: getSettings,
      mail,
      mime: mimeCodec,
      attachments,
      approvals: services.approvals,
      audit,
      policy: services.policy,
      deferred,
      notifyChanged: (mailboxId) => link.notify({ type: 'event', event: 'mail.changed', mailboxId }),
      now,
      log,
    });
    sentLog.find = (mailboxId, messageId) => outbox.sentRecord?.(mailboxId, messageId) ?? null;
    // A purge of a mailbox clears everything kept for it, wherever it is kept.
    mail.onPurge((mailboxId) => outbox.purgeMailbox(mailboxId));
    mail.onPurge((mailboxId) => attachments.releaseOwner({ kind: 'mail', mailboxId }));

    setWatchDir(join(dir, 'watch'));
    for (const spec of [...BUILTIN_TOOLS, ...createMailTools({ mail, outbox, attachments }), ...calendar.tools(), ...createContactsTools({ resolveCredential: resolveMailbox, brokerFetch, audit })]) registry.register(spec);
    const executor = createToolExecutor({
      registry,
      rateLimiter: createRateLimiter(() => Date.now()),
      gate: createConcurrencyGate(STANDARD_PROFILE.toolSlots),
      folders: folderTurns,
      spill,
      profile: STANDARD_PROFILE,
      log,
    });

    const overrides = testOverrides.streamTimeouts;
    const completionDeps: CompletionDeps = {
      getAdapter,
      // Asked of the vault for each attempt and never kept: a provider with no key sends none.
      resolveSecret: async (candidate) => (await providerAccess(candidate.provider, candidate.keyId)).apiKey,
      health: createProviderHealth(),
      timers: REAL_TIMERS,
      retry:
        testOverrides.retryDelaysMs !== undefined
          ? { ...DEFAULT_RETRY, fixedDelaysMs: testOverrides.retryDelaysMs }
          : DEFAULT_RETRY,
      ...(overrides !== undefined ? { timeoutOverride: overrides } : {}),
      // The host never writes settings: main merges what was learned.
      onLearned: (providerId, modelId, learned) => link.reportLearned(providerId, modelId, learned),
      // With the broker on for providers, the "key" above is a handle and this is the only fetch it means anything on.
      // A server that needs no key is asked directly: there is nothing to keep from the host.
      fetchFor: (candidate) => (BROKERED.has('provider') && candidate.provider.auth !== 'none' ? providerFetch : undefined),
      log,
    };
    /** One exact counter per local server, kept so "this server has no such route" is learned once. */
    const tokenCounters = new Map<string, TokenCounter>();

    const turnStates = createTurnStateStore(join(dir, 'sessions'));
    const windows = new Map<string, { at: number; value: Promise<{ window?: number; source: WindowSource; maxOutput?: number }> }>();
    /** Windows a server stated itself, by provider, address and model. They outlive the short listing cache. */
    const statedWindows = new Map<string, { window: number; at: number }>();
    const runtimeAt = new Map<string, { kind: LocalRuntimeKind | 'unknown'; rootUrl?: string }>();
    const windowKey = (candidate: { provider: ProviderConfig; modelId: string }): string => `${candidate.provider.id}\n${candidate.provider.baseUrl}\n${candidate.modelId}`;
    const loop: AgentLoopDeps = {
      settings: getSettings,
      profile: profileFor,
      roster,
      registry,
      executor,
      services,
      // The retry ceiling is the owner's setting ("Tries after a failed request"), as tightened for the bot
      // making the call. It used to be a constant here, so the setting changed nothing.
      completion: (plan, req, signal, options) =>
        streamCompletion(
          options?.maxRetries === undefined ? completionDeps : { ...completionDeps, retry: { ...(completionDeps.retry ?? DEFAULT_RETRY), maxRetries: options.maxRetries } },
          plan,
          req,
          signal,
        ),
      planFor: (input) => buildCompletionPlan(getSettings(), input),
      context: {
        async budgetFor(plan, input, signal) {
          const first = plan.candidates[0];
          if (first === undefined) return createContextBudget({ thinking: input.thinking, windowSource: 'unknown' }, profile().reply);
          const cacheKey = windowKey(first);
          let entry = windows.get(cacheKey);
          if (entry === undefined || Date.now() - entry.at > WINDOW_CACHE_MS) {
            const value = (async (): Promise<{ window?: number; source: WindowSource; maxOutput?: number }> => {
              const access = await providerAccess(first.provider, first.keyId).catch(() => ({ apiKey: null }));
              const known = await knownContextFor(first.provider, first.modelId, access);
              const listed = lookupModel(first.provider.preset, first.modelId);
              let window = known.context;
              // A local runtime reports what is really loaded; a hosted listing only states a figure.
              let source: WindowSource = window === undefined ? 'unknown' : first.provider.local ? 'measured' : 'stated';
              if (window === undefined && listed?.contextWindow !== undefined) {
                window = listed.contextWindow;
                source = 'catalog';
              }
              if (window === undefined) {
                window = await probeWindow({ config: first.provider, ...access }, first.modelId, signal).catch(() => undefined);
                if (window !== undefined) source = 'stated';
              }
              return {
                ...(window !== undefined ? { window } : {}),
                source,
                ...(listed?.maxOutput !== undefined ? { maxOutput: listed.maxOutput } : {}),
              };
            })();
            entry = { at: Date.now(), value };
            windows.set(cacheKey, entry);
            // An answer that failed (a stopped turn, a server that was down) is not kept.
            value.catch(() => windows.delete(cacheKey));
          }
          const looked = await entry.value;
          // What the server itself said, in a refusal or after loading the model, outranks what a listing claimed.
          const said = statedWindows.get(cacheKey);
          const fresh = said !== undefined && (!first.provider.local || Date.now() - said.at <= STATED_WINDOW_LOCAL_MS);
          const stated = fresh ? { ...looked, window: said.window, source: 'stated' as WindowSource } : looked;
          // A figure set for this model by hand, or by the app for its own runner (one slot's share of the loaded
          // window), outranks everything a listing or a server said.
          const fixed = first.provider.contextOverrides?.[first.modelId];
          const found = fixed === undefined ? stated : { ...stated, window: fixed, source: (first.provider.managed === true ? 'measured' : 'stated') as WindowSource };
          return createContextBudget(
            {
              ...(found.window !== undefined ? { window: found.window } : {}),
              ...(found.maxOutput !== undefined ? { maxOutput: found.maxOutput } : {}),
              thinking: input.thinking,
              windowSource: found.source,
            },
            profile().reply,
          );
        },
        renderRequest,
        createRetention,
        compaction: compactIfNeeded,
        systemPrompt: buildSystemPrompt,
        tokens: { estimateTextTokens, estimateMessageTokens, estimateToolsTokens, scaleUp },
      },
      transcripts,
      turnState: turnStates,
      createGuard: createCallGuard,
      createReadTracker,
      createNudger,
      createLedger,
      timers: REAL_TIMERS,
      now,
      log,
      extras: {
        levelChanges,
        marks: {
          read: (sessionId) => requireStore().readMarks(sessionId),
          write: (sessionId, json) => requireStore().writeMarks(sessionId, json),
        },
        meterContext: (taskId, context) => meter.setContext(taskId, context),
        resolveToolImages: resolveToolImages({ images, policy: services.policy, log }),
        noteStatedWindow(plan, window) {
          const first = plan.candidates[0];
          if (first === undefined || !Number.isFinite(window) || window < 1) return;
          statedWindows.set(windowKey(first), { window: Math.floor(window), at: Date.now() });
        },
        async afterFirstReply(plan, signal) {
          const first = plan.candidates[0];
          // Only LM Studio loads a model on first use with a window of its own choosing.
          if (first === undefined || !first.provider.local) return undefined;
          // What kind of server sits at an address is looked up once, not after every reply.
          let known = runtimeAt.get(first.provider.baseUrl);
          if (known === undefined) {
            const runtimes = await detectRuntimes().catch(() => []);
            const runtime = runtimes.find((rt) => sameEndpoint(rt.openaiBaseUrl, first.provider.baseUrl));
            known = runtime === undefined ? { kind: 'unknown' } : { kind: runtime.kind, rootUrl: runtime.rootUrl };
            runtimeAt.set(first.provider.baseUrl, known);
          }
          if (known.kind !== 'lmstudio' || known.rootUrl === undefined) return undefined;
          const loaded = await rereadLmStudioContext(known.rootUrl, first.modelId, { fetch: (input, init) => fetch(input, init), signal });
          if (loaded === undefined) return undefined;
          statedWindows.set(windowKey(first), { window: loaded, at: Date.now() });
          return loaded;
        },
        // The owner's setting, and for 'auto' what the plan and the budget say about the model. The rule is select.ts's.
        wantsLocalProfile: ({ plan, usableWindow }) => wantsLocalProfile({ setting: getSettings().agent.localProfile, providerLocal: plan.candidates[0]?.provider.local === true, usableWindow }),
        // The meter's totals for today are rebuilt from the usage files when the host starts. No turn makes its
        // first model call before that read has finished: a check made earlier would see nothing used today (M12).
        beforeTurn: async ({ signal }) => {
          await meter.ready();
          await mcp.whenSettled(MCP_SETTLE_MS, signal).catch(() => undefined);
        },
        // A bot whose changes are reviewed works in a separate copy of its folder; when none can be made the turn is read-only.
        workspaceMode: ({ bot, sessionId, taskId, runKind, policy, title }) => worktrees.modeFor({ bot, sessionId, taskId, runKind, workspaceRoot: policy.workspaceRoot, title }),
        turnEnded: async ({ sessionId, botId, taskId }) => {
          // What was prepared for this conversation is kept: the turn after this one is the one that needs it.
          await worktrees.turnEnded({ sessionId, botId, taskId });
          await commandTiming()?.flush().catch(() => undefined);
        },
        presummary,
        taskInbox: {
          drain: (owner) => {
            const context = sideContext.get(owner.sessionId);
            if (context !== undefined) sideContext.delete(owner.sessionId);
            return [...(context !== undefined ? [context] : []), ...fleet.drain(owner)];
          },
        },
        repairs: { record: (model, kind) => repairs.record(model, kind) },
        sampling(plan, thinking) {
          const first = plan.candidates[0];
          return first === undefined ? undefined : samplingFor(first.provider.preset, first.modelId, thinking);
        },
        tokenCounter(plan) {
          const first = plan.candidates[0];
          // Only a server on this PC or network that needs no key: the counter's route is the server's own.
          if (first === undefined || !first.provider.local || first.provider.auth !== 'none') return undefined;
          const key = `${first.provider.id}\n${first.provider.baseUrl}`;
          let counter = tokenCounters.get(key);
          if (counter === undefined) {
            counter = createTokenCounter({ config: first.provider, apiKey: null });
            tokenCounters.set(key, counter);
          }
          return counter;
        },
        async promptExtras({ bot, sessionId, runKind, depth, policy, plan, windowTokens, goalTools, level }) {
          const { learning } = getSettings().approvals;
          // Which common programs really run on this machine. Each is started once; the probe remembers it.
          const toolsFound = detectTools(createHostProbe(process.platform)).then(
            (found) => Object.keys(found).sort(),
            () => [],
          );
          const first = plan.candidates[0];
          const delegates = bot.delegateTo.flatMap((id) => {
            const other = roster.get(id);
            return other === undefined ? [] : [{ id: other.id, name: other.name, summary: other.prompt.slice(0, 200) }];
          });
          return {
            sessionState: sessionStateBlock(bot, {
              runKind,
              depth,
              delegates,
              ...(policy !== null ? { workspaceRoot: policy.workspaceRoot } : {}),
              ...(goalTools !== undefined ? { goalTools } : {}),
              ...(level === 'trusted' || level === 'full' ? { level } : {}),
            }),
            // The name the owner gave the provider and the model's own id; never an address.
            ...(first !== undefined ? { model: { name: `${first.provider.label} / ${first.modelId}` } } : {}),
            ...(policy !== null ? { network: policy.network } : {}),
            ...(learning.enabled && bot.learnsTrust !== false ? { gitByRule: { push: learning.gitPush, alone: learning.gitAlone } } : {}),
            shell: process.platform === 'win32' ? 'powershell' : 'sh',
            toolsFound: await toolsFound,
            ...(await skillPromptParts(bot, policy, windowTokens, resultsReach({ runKind, sessionId }, fleet))),
          };
        },
        offerFacts: ({ bot, sessionId, runId, signal, complete }) =>
          createFactOffer({
            memory,
            scope: bot.memoryScope === 'shared' ? 'shared' : bot.id,
            proposedBy: { botId: bot.id, sessionId, runId },
            signal,
            log,
            // One short call with no tools, through the same metered path as the summary itself.
            complete: async (request, stop) => {
              let text = '';
              for await (const event of complete(
                {
                  messages: [
                    { role: 'system', content: request.system },
                    { role: 'user', content: request.user },
                  ],
                  maxOutputTokens: request.maxOutputTokens,
                },
                stop ?? signal,
              )) {
                if (event.type === 'text-delta') text += event.text;
                else if (event.type === 'error') throw new Error('The model call for facts failed.');
              }
              return text;
            },
          }),
      },
    };
    /**
     * What skills, a trusted folder's own instructions, the team and add-on servers add to a prompt. Each part
     * is asked of its own module and left out when that module has nothing to say or cannot answer.
     */
    const skillPromptParts = async (bot: Parameters<typeof skills.index>[0], policy: SandboxPolicy | null, windowTokens: number | undefined, results: ResultsReach): Promise<Partial<Parameters<typeof buildSystemPrompt>[0]>> => {
      const [skillsIndex, projectInstructions] = await Promise.all([
        bot.skills.length === 0 ? Promise.resolve('') : skills.index(bot, SKILL_INDEX_BUDGET_CHARS).catch(() => ''),
        policy === null ? Promise.resolve(null) : skills.projectInstructions(bot, policy.workspaceRoot, windowTokens).catch(() => null),
      ]);
      const fleetNote = fleetPromptNote({ bot, roster, results });
      const mcpNote = mcpPromptNote({ bot, statuses: mcp.status() });
      return {
        ...(skillsIndex !== '' ? { skillsIndex } : {}),
        ...(projectInstructions !== null ? { projectInstructions } : {}),
        ...(fleetNote !== undefined ? { fleetNote } : {}),
        ...(mcpNote !== undefined ? { mcpNote } : {}),
      };
    };
    const carryOn = createCarryOn({
      switchedOn: () => getSettings().background.carryOn,
      paused: () => getSettings().background.paused,
      fleet,
      busy: (sessionId) => sessionTail.has(sessionId),
      open: async (sessionId) => ((await transcripts.read(sessionId)).length === 0 ? null : turnStates.handle(sessionId)),
      hasBot: (botId) => roster.get(botId)?.chatOnly === false,
      modelAnswers,
      saved: () => turnStates.flush(),
      meterReady: () => meter.ready(),
      budget: ({ botId, taskId }) => meter.check({ runId: `carry-on-${botId}`, taskId: taskId ?? `carry-on-${botId}`, botId, depth: 0, activeWorkers: runs.activeWorkers() + 1 }),
      takeTurn: async (signal) => {
        const release = await runs.acquireBackgroundSlot(signal);
        try {
          await runs.yieldToChat(signal);
        } catch (err) {
          release();
          throw err;
        }
        return release;
      },
      hold: holdSession,
      runTurn: (request, signal) => runAgentTurn(loop, request, () => undefined, signal),
      surfaceRules: async (sessionId) => {
        const parent = (await requireStore().readMeta(sessionId)).parent;
        return parent === undefined ? undefined : sideChatNote({ parentSessionId: parent.sessionId });
      },
      say: (sessionId, text, modelText) => {
        const line: StatusRecord = { id: randomUUID(), turnId: 'carry-on', at: now().toISOString(), kind: 'status', statusKind: 'notice', text };
        const record: StatusRecord | NoticeRecord = modelText === undefined ? line : { ...line, modelText };
        return transcripts.append(sessionId, record);
      },
      audit: (entry) => note('fleet', entry),
      onChanged: () => {
        link.notify({ type: 'event', event: 'fleet.changed' });
        link.notify({ type: 'event', event: 'sessions.changed' });
      },
      ...(testOverrides.carryOn !== undefined ? { waits: testOverrides.carryOn } : {}),
      timers: REAL_TIMERS,
      now,
      log,
    });
    deps.loop = loop;
    // An open database keeps its file (and its -wal and -shm files) from being moved or deleted on Windows.
    const closeFiles = (): void => {
      schedulerStore?.close();
      meaning.close();
      words.close();
    };
    return { services, registry, turnStates, loop, runs, scheduler, outbox, attachments, connectorDeps, gateway, telegram, gatewayGoals, knowledge, group, runtime, modelDownloads, folders, repairs, readiness, mcp, worktrees, flows, voice, canvas, presummary, desktop, carryOn, meaning, closeFiles };
  }

  /**
   * One reply for a conversation on a messaging platform. Whatever the gateway core worked out, the rules are
   * applied again here, by code, on the owner's settings: without the platform's own switch the turn is words
   * only; a 'read' turn loses every tool that changes something; and the conversation's id must be that
   * platform's, so a message from outside can never write into another conversation.
   */
  async function runGatewayTurn(args: GatewayTurnArgs): Promise<void> {
    const refuse = (message: string): void => {
      args.emit({ type: 'error', error: { kind: 'bad_request', message } });
      args.emit({ type: 'finish', reason: 'error' });
    };
    const current = getSettings();
    if (!args.sessionId.startsWith(SESSION_PREFIX[args.platform])) return refuse('This conversation does not belong to that messaging service.');
    const model = args.model ?? (args.platform === 'discord' ? discordModel(current) : args.platform === 'telegram' ? telegramModel(current) : slackModel(current));
    if (model === undefined) return refuse('No model has been chosen for this bot yet.');
    const built = requireParts();
    const allowTools = current.integrations[args.platform].allowTools;
    // SEC5: a bot that reads strangers' content, holds private data and has a way out, without the owner's
    // explicit yes for that combination, answers people on messaging in words only, whatever their tier.
    // What the runner measured on this computer counts (a local add-on program held offline is no way out);
    // while that is not known, nothing counts as measured.
    const runnerSays = await built.services.runner.capabilities().catch(() => null);
    const wordsOnly = messagingWordsOnly(current, args.botId, runnerSays);
    const tier = allowTools && !wordsOnly ? args.tier : 'chat';
    const toolNames = tier === 'chat' ? [] : args.toolNames.filter((name) => tier === 'act' || built.registry.get(name)?.effect === 'read');
    await runChatTurn(
      deps,
      {
        turnId: args.turnId,
        sessionId: args.sessionId,
        model,
        messages: args.messages,
        gateway: { platform: args.platform, botId: args.botId, tier, toolNames, ...(args.surfaceRules !== undefined ? { surfaceRules: args.surfaceRules } : {}), ...(args.ownerPresent === true ? { ownerPresent: true } : {}) },
      },
      (event) => args.emit(event),
      args.signal,
    );
  }

  /** A cheap check that a model's server answers: its model list, with a short time limit. Never rejects. */
  async function reachModel(ref: ModelRef, signal: AbortSignal): Promise<{ reachable: boolean; detail: string }> {
    const resolved = resolveModel(getSettings(), ref);
    if (resolved === undefined) return { reachable: false, detail: 'The provider of this model was removed or switched off.' };
    const { provider } = resolved;
    try {
      const access = await providerAccess(provider);
      if (provider.auth !== 'none' && (access.apiKey === null || access.apiKey === '')) return { reachable: false, detail: `No key is saved for ${provider.label}.` };
      await getAdapter(provider.adapter).listModels({ config: provider, ...access }, AbortSignal.any([signal, AbortSignal.timeout(READINESS_REACH_TIMEOUT_MS)]));
      return { reachable: true, detail: `${provider.label} answers.` };
    } catch {
      // No detail from the error: a server may echo the key back in its refusal.
      return { reachable: false, detail: `${provider.label} did not answer.` };
    }
  }

  /**
   * Whether a turn nobody asked for can count on this very model: the service it runs on is still set up, with
   * its key, and something answers at its address. It asks for the list of models and sends nothing of a
   * conversation. Never rejects.
   */
  async function modelAnswers(ref: ModelRef): Promise<boolean> {
    const resolved = resolveModel(getSettings(), ref);
    if (resolved === undefined) return false;
    const { provider } = resolved;
    try {
      const access = await providerAccess(provider);
      if (provider.auth !== 'none' && (access.apiKey === null || access.apiKey === '')) return false;
      await getAdapter(provider.adapter).listModels({ config: provider, ...access }, AbortSignal.timeout(READINESS_REACH_TIMEOUT_MS));
      return true;
    } catch (err) {
      // A server that has no list, or does not show it to this key, has answered all the same.
      const status = err instanceof ProviderFailure ? err.status : undefined;
      return status !== undefined && status < 500;
    }
  }

  /**
   * Who a container may be for and what each bot may use, as it holds now (Windows only). With this the container
   * takes off what an earlier command was given and the bot may not use any more: at each start, because the
   * settings may have changed while the app was closed or a folder could not be reached the last time, and whenever
   * the settings change. What a bot may use is what main says, as for its commands.
   */
  async function currentRules(): Promise<CurrentRules> {
    const bots = new Map<string, GrantInput>();
    for (const bot of settings?.bots ?? []) {
      // Only a look: a bot that has not run yet, or whose folder is gone, gets none made for this. Without an answer
      // the bot is left out, which says that its rules are not known.
      const policy = await link.sandboxPolicy(bot.id, { look: true }).catch(() => null);
      if (policy !== null) bots.set(bot.id, await commandGrants(policy));
    }
    // Last, so that a bot that was made in the meantime is among them.
    const now = settings as Settings | null;
    if (now === null) throw new Error('the settings are not there yet');
    return { owners: containerOwners(now), bots };
  }

  /** The bot's containment rules as main resolved them, or null when the bot is unknown. */
  async function policyFor(botId: string): Promise<SandboxPolicy | null> {
    return link.sandboxPolicy(botId).catch(() => null);
  }

  /**
   * The rules of the review copy a conversation's bot works in, for showing its files to the owner. Null when
   * the conversation has no copy, or the copy is another bot's. Main resolves the rules, as for a turn.
   */
  async function reviewCopyPolicy(botId: string, sessionId: string): Promise<SandboxPolicy | null> {
    const copy = await requireParts().worktrees.copyFor(sessionId).catch(() => null);
    if (copy === null || copy.botId !== botId) return null;
    const policy = await link.sandboxPolicy(botId, { worktreeId: worktreeIdFor(sessionId) }).catch(() => null);
    return policy !== null && policy.workspaceRoot === copy.path ? policy : null;
  }

  /** Every workspace's undo folder, one per bot that has a policy. */
  async function stateDirs(): Promise<string[]> {
    const dirs = new Set<string>();
    for (const bot of requireParts().services.roster.list()) {
      const policy = await policyFor(bot.id);
      if (policy !== null) dirs.add(policy.stateDir);
    }
    return [...dirs];
  }

  let discord: ReturnType<typeof createDiscordIntegration> | null = null;

  function buildDiscord(): ReturnType<typeof createDiscordIntegration> {
    return createDiscordIntegration({
      getSettings,
      // Its own vault namespace: this request can never return a provider key, nor the reverse.
      resolveToken: () => link.resolveIntegrationSecret('discord'),
      runTurn: (args) =>
        runChatTurn(
          deps,
          {
            turnId: args.turnId,
            sessionId: args.sessionId,
            model: args.model,
            messages: args.messages,
            // Words only, as ever; the field is here so the bot the owner chose for Discord is the one that answers.
            ...(args.botId !== undefined ? { gateway: { platform: 'discord' as const, botId: args.botId, tier: 'chat' as const, toolNames: [] } } : {}),
          },
          args.emit,
          args.signal,
        ),
      onStatus: (status) => link.notify({ type: 'event', event: 'discord.status', status }),
      // A pressed approval button goes straight to the main process, which decides. No model, tool or session
      // in this process sees it, and nothing here can answer a request.
      onApprovalPress: (press) => link.discordApprovalPress(press),
      // What a Discord turn above 'chat' needs. The owner's switch and the tier are checked again in runGatewayTurn.
      gateway: {
        runTurn: (args) => runGatewayTurn(args),
        toolEffect: (name) => requireParts().registry.get(name)?.effect,
        bot: (id) => requireParts().services.roster.get(id),
        defaultBotId: () => requireParts().services.roster.defaultBot().id,
        audit: (entry) => void requireParts().services.audit.append({ kind: 'gateway', ...entry }).catch(() => undefined),
      },
      knowledge: (request) => requireParts().knowledge(request),
      // The same goal service the other platforms reach, asked for at the moment a message arrives.
      goals: {
        isLead: (botId) => requireParts().gatewayGoals.isLead(botId),
        start: (platform, prompt, whenEnded) => requireParts().gatewayGoals.start(platform, prompt, whenEnded),
        progress: (platform) => requireParts().gatewayGoals.progress(platform),
      },
      ...(userDataDir !== null ? { historyFile: join(userDataDir, 'gateway', 'discord', 'conversations.json') } : {}),
      ...(testOverrides.discordApiBase !== undefined ? { apiBase: testOverrides.discordApiBase } : {}),
      log,
    });
  }

  function requireDiscord(): ReturnType<typeof createDiscordIntegration> {
    if (discord === null) throw new Error('The app is still starting. Try again in a moment.');
    return discord;
  }

  /**
   * The context window, if it can be learned cheaply, and how to enlarge it on
   * this kind of server; the health check reports both in plain words.
   */
  async function knownContextFor(
    provider: ProviderConfig,
    modelId: string,
    access: { apiKey: string | null; fetch?: typeof fetch },
  ): Promise<{ context?: number; fix?: string }> {
    const listing = getAdapter(provider.adapter)
      .listModels({ config: provider, ...access }, AbortSignal.timeout(HEALTH_CONTEXT_LOOKUP_TIMEOUT_MS))
      .then(
        (models) => models.find((m) => m.id === modelId)?.contextLength,
        // The health check itself reports an unreachable server.
        () => undefined,
      );
    if (!provider.local) {
      const context = await listing;
      return context === undefined ? {} : { context };
    }
    const [listed, runtimes] = await Promise.all([listing, detectRuntimes().catch(() => [])]);
    const runtime = runtimes.find((rt) => sameEndpoint(rt.openaiBaseUrl, provider.baseUrl));
    const kind = runtime?.kind ?? (provider.preset !== undefined ? PRESET_KINDS[provider.preset] : undefined);
    // Local runtimes report what is really loaded, which can be far below what the model supports.
    const context = runtime?.models.find((m) => m.id === modelId)?.contextLength ?? runtime?.loadedContext ?? listed;
    return {
      ...(context !== undefined ? { context } : {}),
      fix: contextFixFor(kind ?? 'openai-compatible'),
    };
  }

  /** What the one-click context fix needs to know about a model: its server, what kind it is and what it has loaded. */
  async function contextFixTarget(model: ModelRef): Promise<ContextFixTarget | null> {
    const resolved = resolveModel(getSettings(), model);
    // Only a server on this PC or the local network can be told to load a model differently.
    if (resolved === undefined || !resolved.provider.local) return null;
    const { provider, modelId } = resolved;
    // The fix speaks the server's own management routes, which live at the same address as its chat route, so a
    // handle for this provider is good for them too.
    const access = await providerAccess(provider).catch(() => ({ apiKey: null }) as { apiKey: string | null; fetch?: typeof fetch });
    const runtimes = await detectRuntimes().catch(() => []);
    const runtime = runtimes.find((rt) => sameEndpoint(rt.openaiBaseUrl, provider.baseUrl));
    const kind = runtime?.kind ?? (provider.preset !== undefined ? PRESET_KINDS[provider.preset] : undefined);
    const loadedContext = runtime?.models.find((m) => m.id === modelId)?.contextLength ?? runtime?.loadedContext;
    return {
      ref: model,
      provider,
      modelId,
      ...(kind !== undefined ? { kind } : {}),
      ...(loadedContext !== undefined ? { loadedContext } : {}),
      ...access,
    };
  }

  /**
   * A preview of a file in a bot's workspace. The path is resolved the way a
   * tool's would be (inside the workspace, by resolution); the bytes then go
   * through quarantine and the isolated parser like any other file.
   */
  async function previewWorkspaceFile(botId: string, path: string, sessionId?: string): Promise<PreviewResult> {
    const refuse = (reason: 'unavailable' | 'too-large' | 'malformed', message: string): PreviewResult => ({ ok: false, reason, message });
    const policy = (sessionId !== undefined ? await reviewCopyPolicy(botId, sessionId) : null) ?? (await policyFor(botId));
    if (policy === null) return refuse('unavailable', 'This bot no longer exists.');
    const resolved = await createWorkspaceAccess(policy).resolve(path, 'read');
    if (!resolved.ok) return refuse('malformed', 'This file is not inside the bot\'s folder, so it was not opened.');
    const { attachments } = requireParts();
    if (!attachments.available()) return refuse('unavailable', 'Previews are not available in this version yet.');
    try {
      const info = await stat(resolved.abs);
      if (!info.isFile()) return refuse('malformed', 'This is not a file.');
      const tooLarge = tooLargeMessage(getSettings(), info.size);
      if (tooLarge !== null) return refuse('too-large', tooLarge);
      const { sha256 } = await attachments.put(await readFile(resolved.abs), { kind: 'transient' });
      return await attachments.preview(sha256, { name: resolved.rel });
    } catch (err) {
      log('a workspace file could not be previewed', err);
      return refuse('unavailable', 'This file could not be opened for a preview.');
    }
  }

  /** Remembers each model's last speed word, so a figure inside measurement noise does not change it (P-045). */
  const checkModelHealth = createHealthChecker();
  /** Models that have answered since this process started: their server has them loaded, so a check need not wait for a load again. */
  const answeredSinceStart = new Set<string>();
  /** Checks under way, so the owner can stop one that is waiting. */
  const healthRuns = new Map<ModelRef, AbortController>();

  async function healthCheck(model: ModelRef): Promise<HealthReport> {
    const resolved = resolveModel(getSettings(), model);
    if (resolved === undefined) {
      return {
        ok: false,
        reachable: false,
        problems: [
          {
            code: 'model-unavailable',
            message: 'This model is no longer available.',
            fix: 'Pick another model from the list at the top of the chat.',
          },
        ],
      };
    }
    const { provider, modelId } = resolved;
    const access = await providerAccess(provider).catch(() => ({ apiKey: null }));
    const { apiKey } = access;
    if (provider.auth !== 'none') {
      if (apiKey === null || apiKey === '') {
        return {
          ok: false,
          reachable: false,
          problems: [
            {
              code: 'missing-key',
              message: `No key is saved for ${provider.label}.`,
              fix: 'Open Settings, paste the key for this provider, then check again.',
            },
          ],
        };
      }
    }
    const known = await knownContextFor(provider, modelId, access);
    // The first check of a model since the app started may find its server still loading it (a model server loads
    // on the first request, and a large model takes minutes). That one check waits for the first word for up to
    // HEALTH_COLD_LOAD_MS; every later one keeps the short limit. A hosted service has nothing to load here.
    const warmKey = `${provider.id}\n${provider.baseUrl}\n${modelId}`;
    const mayBeLoading = !answeredSinceStart.has(warmKey) && (provider.local || findPreset(provider.preset ?? '')?.kind !== 'online');
    const coldLoadMs = mayBeLoading ? (testOverrides.healthColdLoadMs ?? HEALTH_COLD_LOAD_MS) : undefined;
    healthRuns.get(model)?.abort();
    const stop = new AbortController();
    healthRuns.set(model, stop);
    try {
      const report = await checkModelHealth({
        adapter: getAdapter(provider.adapter),
        ctx: { config: provider, ...access },
        modelId,
        ...(known.context !== undefined ? { knownContext: known.context } : {}),
        ...(provider.local ? { rereadContext: () => knownContextFor(provider, modelId, access).then((now) => now.context) } : {}),
        ...(known.fix !== undefined ? { contextFix: known.fix } : {}),
        ...(coldLoadMs !== undefined ? { coldLoadMs } : {}),
        ...(testOverrides.healthLoadingHintMs !== undefined ? { loadingHintMs: testOverrides.healthLoadingHintMs } : {}),
        onProgress: (progress) => link.notify({ type: 'event', event: 'providers.healthProgress', model, progress }),
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS + (coldLoadMs ?? 0))]),
      });
      if (report.reachable) answeredSinceStart.add(warmKey);
      return report;
    } finally {
      if (healthRuns.get(model) === stop) healthRuns.delete(model);
    }
  }

  /** One live call per configured service. The command runner contributes its own row. */
  function selfCheck(): Promise<SelfCheckRow[]> {
    const signal = AbortSignal.timeout(SELF_CHECK_TIMEOUT_MS);
    return runSelfCheck({
      settings: getSettings(),
      checkModel: (ref) => healthCheck(ref),
      extra: [
        async (): Promise<SelfCheckRow> => {
          const runner = requireParts().services.runner;
          // Shown, not decided on: while the container is still being checked the row says so instead of waiting.
          const capabilities = await (runner.capabilitiesNow?.() ?? runner.capabilities());
          return {
            service: 'runner',
            label: 'Running commands',
            state: capabilities.available ? 'pass' : 'skip',
            detail: capabilities.note,
          };
        },
        // Whether a bot's browser window can really be made and read on this computer; main owns the window and checks.
        async (): Promise<SelfCheckRow> => {
          const checked = await link.browserSelfCheck();
          return {
            service: 'browser',
            label: 'The bots\' browser',
            state: checked.ok ? 'pass' : 'fail',
            detail: checked.ok ? 'A browser window can be opened and read.' : (checked.reason ?? 'A browser window could not be opened.'),
            ...(checked.ok ? {} : { fix: 'Restart the app. If this stays, bots cannot use their browser on this computer; opening single pages still works.' }),
          };
        },
      ],
      signal,
    });
  }

  function attachClient(port: ClientPort): void {
    /** Turns started through this port; only these may be aborted from it. */
    const own = new Map<string, AbortController>();
    let closed = false;

    const post = (turnId: string, event: StreamEvent, speaker?: { botId: string; name: string }): void => {
      if (closed) return;
      const message: ChatHostMessage = speaker === undefined ? { turnId, event } : { turnId, event, speaker };
      try {
        port.postMessage(message);
      } catch (err) {
        log('failed to post a chat event', err);
      }
    };
    const reject = (turnId: string, error: ProviderError, finish: boolean): void => {
      post(turnId, { type: 'error', error });
      if (finish) post(turnId, { type: 'finish', reason: 'error' });
    };

    port.on('message', (event) => {
      const parsed = ChatClientMessage.safeParse(event.data);
      if (!parsed.success) {
        log('ignored malformed chat message');
        // If the page is waiting on a turn, tell it; otherwise there is nobody to answer.
        const turnId = turnIdOf(event.data);
        if (turnId !== undefined && !active.has(turnId)) {
          reject(turnId, { kind: 'bad_request', message: 'The chat request was malformed and was not sent.' }, true);
        }
        return;
      }
      const message = parsed.data;
      if (message.type === 'chat.abort') {
        own.get(message.turnId)?.abort();
        return;
      }
      if (message.type === 'chat.steer') {
        // Only for a turn this page started and that is still running; otherwise there is nothing to steer.
        const queue = own.has(message.turnId) ? steering.get(message.turnId) : undefined;
        if (queue !== undefined && queue.length < STANDARD_PROFILE.steerQueue) queue.push(message.text);
        return;
      }
      if (message.type === 'chat.controls') {
        const { permissionMode, thinking } = message;
        // Stored with the conversation; a running turn reads it before its next model call.
        void Promise.resolve()
          .then(() => requireParts().turnStates.handle(message.sessionId))
          .then((handle) =>
            handle.update((state) => {
              if (permissionMode !== undefined) state.controls.permissionMode = permissionMode;
              if (thinking !== undefined) state.controls.thinking = thinking;
            }),
          )
          // A request that waits for the owner in this conversation is asked again at the level they just chose.
          .then(() => {
            if (permissionMode !== undefined) levelChanges.changed();
          })
          .catch((err: unknown) => log('could not save chat controls', err));
        return;
      }
      if (message.type === 'chat.typing') {
        parts?.carryOn.typing(message.sessionId);
        return;
      }

      const { turnId, sessionId } = message;
      if (active.has(turnId)) {
        // No `finish` here: it would end the turn that is legitimately running under this id.
        reject(turnId, { kind: 'bad_request', message: 'A turn with this id is already running.' }, false);
        return;
      }
      const controller = new AbortController();
      active.set(turnId, controller);
      own.set(turnId, controller);
      const here = ownersTurns.get(sessionId) ?? new Set();
      ownersTurns.set(sessionId, here.add(controller));
      const queue: string[] = [];
      steering.set(turnId, queue);
      // The owner goes first: a turn the app had started here by itself stops, and this one follows it.
      parts?.carryOn.ownerWrote(sessionId);

      let announced = false;
      const run = async (): Promise<void> => {
        // The turn before this one in the same conversation must be on disk first.
        await (sessionTail.get(sessionId) ?? Promise.resolve());
        if (message.botId !== undefined && parts !== null && parts.services.roster.get(message.botId) === undefined) {
          reject(turnId, { kind: 'bad_request', message: 'This bot no longer exists. Pick another one.' }, true);
          return;
        }
        if (message.resume === true && message.text.trim() === '' && (message.images?.length ?? 0) === 0) {
          // Only a task that was paused, stopped or failed has anything left to carry on with.
          const last = await requireParts()
            .turnStates.load(sessionId)
            .then((state) => state.last, () => undefined);
          if (last === undefined || last.outcome === 'done') {
            reject(turnId, { kind: 'bad_request', message: 'There is nothing to continue in this conversation.' }, true);
            return;
          }
        }
        const emit = (e: StreamEvent, speaker?: { botId: string; name: string }): void => {
          // A new conversation appears in the list as soon as it has started, not only once its first turn is over.
          if (!announced) {
            announced = true;
            link.notify({ type: 'event', event: 'sessions.changed' });
          }
          post(turnId, e, speaker);
        };
        const kind = sessionKindOf(sessionId);
        if (message.groupId !== undefined || kind === 'group') {
          // A group conversation: its id says so, it names a group that exists, and it stays in the group it began in.
          const groupChat = getSettings().groups.find((g) => g.id === message.groupId);
          if (groupChat === undefined || kind !== 'group') {
            reject(turnId, { kind: 'bad_request', message: 'This group no longer exists. Start a new conversation.' }, true);
            return;
          }
          await requireStore().writeMetaOnce(sessionId, { groupId: groupChat.id });
          if ((await requireStore().readMeta(sessionId)).groupId !== groupChat.id) {
            reject(turnId, { kind: 'bad_request', message: 'This conversation belongs to another group.' }, true);
            return;
          }
          await requireParts().group.run(
            {
              turnId,
              sessionId,
              group: groupChat,
              model: message.model,
              text: message.text,
              ...(message.images !== undefined ? { images: message.images } : {}),
              ...(message.pinModel !== undefined ? { pinModel: message.pinModel } : {}),
            },
            (e, speaker) => emit(e, speaker),
            controller.signal,
          );
          return;
        }
        if (kind !== 'chat') {
          // Conversations the app runs by itself (routines, helpers, background tasks, messaging) are read, not written to.
          reject(turnId, { kind: 'bad_request', message: 'This conversation cannot be continued from here.' }, true);
          return;
        }
        // From here a turn the app may start by itself later is measured, and on this model it would run.
        (await requireParts().turnStates.handle(sessionId)).update((state) =>
          noteOwnerWrote(state, { model: message.model }),
        );
        // A side chat remembers what it is about from its first message on; a later message cannot move it.
        if (message.sideOf !== undefined) await requireStore().writeMetaOnce(sessionId, { parent: { sessionId: message.sideOf.sessionId, ...(message.sideOf.taskId !== undefined ? { taskId: message.sideOf.taskId } : {}) } });
        const parent = (await requireStore().readMeta(sessionId)).parent;
        // A side chat's instructions are fixed words, the same at every message, so the conversation keeps the
        // prompt it started with. What changes (where the work stands, what it reported) goes into the
        // conversation as a note from the app: in full with the first message, and again only when it moved on.
        const surfaceRules = parent === undefined ? undefined : sideChatNote({ parentSessionId: parent.sessionId });
        if (parent !== undefined && message.resume !== true) {
          const fleetNow = requireParts().services.fleet;
          const task = fleetNow.tasks().find((candidate) => candidate.id === parent.taskId || candidate.sessionId === parent.sessionId);
          const key = sideChatStatusKey(task);
          const first = message.sideOf !== undefined;
          if (first || sideTold.get(sessionId) !== key) {
            const status = sideChatStatus(task, task === undefined ? undefined : requireParts().services.roster.get(task.toBotId)?.name);
            const seed = first ? await sideChatSeed(parent, { tasks: () => fleetNow.tasks(), transcripts }).catch(() => '') : '';
            sideContext.set(sessionId, { id: `side-${sessionId}-${Date.now()}`, kind: 'side-context', fromBotId: '', fromBotName: '', title: status.line, text: seed === '' ? status.text : `${status.text}\n${seed}`, ok: true });
            sideTold.set(sessionId, key);
          }
        }
        // Naming another bot in a message the owner typed here gives that bot a background task; its result comes back to
        // this conversation. Only this path does it: a model's words, a file or a platform message never reach it.
        if (message.resume !== true && message.text.includes('@')) {
          const built = requireParts();
          const current = message.botId ?? built.services.roster.defaultBot().id;
          for (const task of mentionTasks(message.text, current, built.services.roster, sessionId)) {
            void built.services.fleet.startTask(task).then(
              (started) => {
                if (!started.ok) log(`a named bot could not be given its task: ${started.message}`);
              },
              (err: unknown) => log('a named bot could not be given its task', err),
            );
          }
        }
        // The loop reads the conversation from its own transcript: nothing the page holds can rewrite history.
        await runChatTurn(
          deps,
          {
            turnId,
            sessionId,
            model: message.model,
            messages: [],
            start: {
              ...(surfaceRules !== undefined ? { surfaceRules } : {}),
              text: message.text,
              ...(message.botId !== undefined ? { botId: message.botId } : {}),
              ...(message.images !== undefined ? { images: message.images } : {}),
              ...(message.pinModel !== undefined ? { pinModel: message.pinModel } : {}),
              ...(message.resume !== undefined ? { resume: message.resume } : {}),
              ...(message.planFirst !== undefined ? { planFirst: message.planFirst } : {}),
            },
            steer: { drain: () => queue.splice(0) },
          },
          (e) => emit(e),
          controller.signal,
        );
      };

      const settled = run()
        .catch((err: unknown) => log('chat turn crashed', err))
        .finally(() => {
          if (active.get(turnId) === controller) active.delete(turnId);
          if (own.get(turnId) === controller) own.delete(turnId);
          here.delete(controller);
          if (here.size === 0 && ownersTurns.get(sessionId) === here) ownersTurns.delete(sessionId);
          steering.delete(turnId);
          if (sessionTail.get(sessionId) === settled) sessionTail.delete(sessionId);
          link.notify({ type: 'event', event: 'sessions.changed' });
          // What came back during the last step of this turn was not read by it.
          parts?.carryOn.turnEnded(sessionId);
        });
      sessionTail.set(sessionId, settled);
    });

    port.on('close', () => {
      // Nobody is listening any more: stop spending tokens. Partial text still reaches the transcript.
      closed = true;
      // The window is gone (closed, or the app is quitting). Said as such, so the conversation can later tell
      // "the app was closed" from the Stop button.
      for (const controller of own.values()) controller.abort(new Error(APP_CLOSING_REASON));
    });

    port.start();
  }

  /**
   * Waits until the settings this process holds agree with what was just reported to main about the model
   * runner: its provider entry for this port and model is there (only then does a message for the runner's model
   * have somewhere to go), or, for null, no entry for the runner is left. Bounded: when the change does not come
   * (main could not save it), the wait is given up and things are as they were before this wait existed.
   */
  async function runnerEntryInForce(runner: { port: number; model: string } | null): Promise<void> {
    const address = runner === null ? '' : `http://127.0.0.1:${String(runner.port)}/v1`;
    const inForce = (): boolean => {
      const entry = settings?.providers.find((provider) => provider.id === MANAGED_PROVIDER_ID);
      if (runner === null) return entry === undefined;
      return entry !== undefined && entry.baseUrl === address && entry.contextOverrides?.[runner.model] !== undefined;
    };
    const deadline = Date.now() + RUNNER_ENTRY_WAIT_MS;
    while (!inForce()) {
      if (Date.now() >= deadline) return log('the model runner changed, but its provider entry has not followed');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async function handleRpc(request: HostRpcRequest): Promise<unknown> {
    switch (request.method) {
      case 'providers.detect':
        return detectRuntimes();
      case 'providers.scanNetwork': {
        scanInFlight ??= runScan().finally(() => {
          scanInFlight = null;
        });
        return scanInFlight;
      }
      case 'providers.revalidate':
        return revalidateRemembered();
      case 'providers.forgetScan':
        return forgetScan();
      case 'providers.healthCheck':
        return healthCheck(request.model);
      case 'providers.cancelHealthCheck':
        healthRuns.get(request.model)?.abort();
        return null;
      case 'discord.checkToken':
        return requireDiscord().checkToken(request.token);
      case 'discord.start':
        await requireDiscord().start();
        return requireDiscord().status();
      case 'discord.stop':
        // The owner's own disconnect (closing the app does not come this way): the conversations kept for the bot go with it.
        await requireDiscord().stop();
        await requireDiscord().forgetConversations();
        return requireDiscord().status();
      case 'discord.status':
        return requireDiscord().status();
      case 'discord.approvePairing':
        return requireDiscord().approvePairing(request.code);
      case 'discord.denyPairing':
        requireDiscord().denyPairing(request.code);
        return null;
      // Both come from the main process only, with text it wrote itself: the host carries them to Discord.
      case 'discord.approvalPost':
        return requireDiscord().postApproval(request.message);
      case 'discord.approvalEdit':
        return { ok: await requireDiscord().editApproval(request.edit) };
      // The same for a scheduled task's result: main decided whether and to whom and wrote the text.
      case 'discord.resultPost':
        return requireDiscord().postResult(request.message);
      case 'discord.resultWithdraw':
        requireDiscord().withdrawResult();
        return null;
      // The owner's private chat on Telegram. From the main process only, as above.
      case 'telegram.approvalPost':
        return requireParts().telegram.postApproval(request.message);
      case 'telegram.approvalEdit':
        return { ok: await requireParts().telegram.editApproval(request.edit) };
      case 'telegram.resultPost':
        return requireParts().telegram.postResult(request.message);
      case 'providers.selfCheck':
        return selfCheck();
      case 'providers.identify':
        return identifyServer(request.input);
      case 'exec.status': {
        // Answered at once. While the protective container is being checked for the first time on this PC the
        // answer says exactly that (`checking`) and claims nothing; the host tells main when it has ended.
        const runner = requireParts().services.runner;
        return runner.capabilitiesNow?.() ?? runner.capabilities();
      }

      case 'sessions.list':
        return requireStore().list();
      case 'sessions.read': {
        const records = await requireStore().read(request.id);
        if (records.length === 0) return null;
        // Saved state that cannot be read must not hide the conversation itself.
        const state = await requireParts().turnStates.load(request.id).catch(() => undefined);
        return requireStore().toSessionView(request.id, records, state);
      }
      case 'sessions.remove':
        // A summary prepared ahead for a conversation goes with the conversation.
        parts?.presummary.drop(request.id);
        await removeSession(request.id);
        return null;

      case 'memory.list':
        return requireParts().services.memory.list(request.scope);
      case 'memory.read':
        return requireParts().services.memory.read(request.scope, request.path);
      case 'memory.write':
        return requireParts().services.memory.write(request.scope, request.path, request.content, request.expectedHash);
      case 'memory.reset':
        await requireParts().services.memory.reset(request.scope);
        return null;
      case 'memory.exportTo':
        await requireParts().services.memory.exportTo(request.scope, request.folder);
        return request.folder;
      case 'memory.search':
        return requireParts().services.memory.search(request.scope, request.query);
      case 'memory.proposals':
        return requireParts().services.memory.proposals();
      case 'memory.applyProposal':
        return requireParts().services.memory.apply(request.id, request.facts);
      case 'memory.rejectProposal':
        await requireParts().services.memory.reject(request.id);
        return null;
      case 'memory.meaning':
        return requireParts().meaning.look();
      case 'memory.meaningModels': {
        const list = await listMeaningModels({ settings: getSettings(), access: (provider) => providerAccess(provider) });
        requireParts().meaning.listed(list.models);
        return list;
      }

      case 'routines.list':
        return requireParts().services.scheduler.list();
      case 'routines.save':
        return requireParts().services.scheduler.save(request.routine);
      case 'routines.remove':
        await requireParts().services.scheduler.remove(request.id);
        return null;
      case 'routines.history':
        return requireParts().services.scheduler.history(request.id, request.limit);
      case 'routines.runNow':
        return requireParts().services.scheduler.runNow(request.id);
      case 'routines.status':
        return requireParts().services.scheduler.status();
      case 'routines.wake':
        await requireParts().services.scheduler.wake();
        return null;

      case 'usage.summary':
        return requireParts().services.meter.summary();
      case 'runs.list':
        return requireParts().services.runs.list();
      case 'runs.stop': {
        const { services } = requireParts();
        // Anything the run still has waiting in the inbox is withdrawn with it.
        if (services.runs.stop(request.runId, 'Stopped by the user.')) services.approvals.cancelRun(request.runId);
        return null;
      }

      case 'files.recentlyDeleted': {
        const policy = await policyFor(request.botId);
        return policy === null ? [] : createTrash(policy.stateDir).list();
      }
      case 'files.restoreDeleted': {
        const policy = await policyFor(request.botId);
        if (policy === null) return { ok: false, error: 'This bot no longer exists.' };
        // A link Windows will not let the app make again may come back as a copy of its file, but only of a file
        // this bot may read in its own folder: never one the link merely pointed at from outside.
        const access = createWorkspaceAccess(policy);
        const mayCopy = async (realTarget: string): Promise<boolean> => {
          const resolved = await access.resolve(realTarget, 'read');
          return resolved.ok && resolved.insideWorkspace;
        };
        const result = await createTrash(policy.stateDir, { mayCopy }).restore(request.id);
        if (result.ok) link.notify({ type: 'event', event: 'files.changed', botId: request.botId });
        return result;
      }
      case 'files.taskChanges': {
        const changes: FileChange[] = [];
        for (const dir of await stateDirs()) changes.push(...(await createRevisionStore(dir).list({ taskId: request.taskId })));
        return changes;
      }
      case 'files.undoTask': {
        const total: UndoTaskResult = { restored: [], removed: [], failed: [] };
        for (const dir of await stateDirs()) {
          const result = await createRevisionStore(dir).undoTask(request.taskId);
          total.restored.push(...result.restored);
          total.removed.push(...result.removed);
          total.failed.push(...result.failed);
          if (result.alreadyBack !== undefined) (total.alreadyBack ??= []).push(...result.alreadyBack);
          if (result.reasons !== undefined) total.reasons = { ...total.reasons, ...result.reasons };
        }
        // An undo inside a bot's review copy changes what there is to review: the list must not go on
        // offering changes the owner has just taken back.
        await requireParts().worktrees.recheck();
        for (const bot of requireParts().services.roster.list()) {
          link.notify({ type: 'event', event: 'files.changed', botId: bot.id });
        }
        return total;
      }
      case 'providers.contextFixOffer': {
        const target = await contextFixTarget(request.model);
        const offer: ContextFixOffer | null = target === null ? null : contextFixOffer(target);
        return offer;
      }
      case 'providers.applyContextFix': {
        const target = await contextFixTarget(request.model);
        const result: ContextFixResult =
          target === null
            ? { ok: false, message: 'Only a model app on this computer or your own network can be changed from here.' }
            : await applyContextFix(target, AbortSignal.timeout(CONTEXT_FIX_TIMEOUT_MS));
        return result;
      }

      // The owner's click, passed on by main: the only way to these three. The request was checked against the list there and on arrival here.
      case 'providers.modelDownload':
        return requireParts().modelDownloads.status();
      case 'providers.startModelDownload':
        return requireParts().modelDownloads.start(request.req);
      case 'providers.cancelModelDownload':
        requireParts().modelDownloads.cancel();
        return null;

      case 'mail.status':
        return requireParts().services.mail.status();
      case 'mail.verifyImap':
        // The password is used for this one check and kept nowhere on this side.
        return requireParts().services.mail.verifyImap(request.mailbox, request.secret);
      case 'mail.checkDav':
        // What arrives as the password is a stand-in main made for exactly these addresses.
        return checkDav(request, { fetch: brokerFetch }, AbortSignal.timeout(DAV_CHECK_TIMEOUT_MS));
      case 'mail.syncNow':
        await requireParts().services.mail.syncNow(request.mailboxId);
        return null;
      case 'mail.purge':
        await requireParts().services.mail.purge(request.mailboxId);
        return null;
      case 'mail.forget':
        await requireParts().services.mail.forget(request.mailboxId, request.purge);
        return null;
      case 'mail.listMessages':
        return requireParts().services.mail.ownerList(request.query);
      case 'mail.readMessage':
        return requireParts().services.mail.ownerRead(request.mailboxId, request.messageId);
      case 'mail.releaseHeld':
        return requireParts().services.mail.ownerRelease(request.mailboxId, request.messageId);
      case 'mail.listDrafts':
        return requireParts().outbox.list();
      case 'mail.saveDraft':
        return requireParts().outbox.save(request.edit, 'owner');
      case 'mail.discardDraft':
        await requireParts().outbox.discard(request.id);
        return null;
      case 'mail.requestSend':
        return requireParts().outbox.requestSendAsOwner(request.draftId);
      case 'mail.previewAttachment': {
        const { services, attachments } = requireParts();
        const found = await services.mail.ownerAttachment({ mailboxId: request.mailboxId, messageId: request.messageId, attachmentId: request.attachmentId });
        const preview: PreviewResult =
          found === null
            ? { ok: false, reason: 'unavailable', message: 'This attachment is no longer here.' }
            : await attachments.preview(found.sha256, { name: found.filename });
        return preview;
      }
      case 'mail.releaseAttachment':
        return requireParts().outbox.release({ mailboxId: request.mailboxId, messageId: request.messageId, attachmentId: request.attachmentId }, request.botId);
      case 'attachments.previewWorkspaceFile':
        return previewWorkspaceFile(request.botId, request.path, request.sessionId);

      case 'connectors.importOpenApi':
        return importOpenApi(request.text);
      case 'connectors.testCall':
        return requireParts().services.connectors.testCall(request.req);
      case 'connectors.verify':
        return requireParts().services.connectors.verify(request.connectorId, request.botId);
      case 'connectors.dbSchema': {
        const connector = getSettings().connectors.find((entry) => entry.id === request.connectorId);
        if (connector === undefined || connector.kind !== 'database') return { ok: false, message: 'This database connection no longer exists.' };
        return browseSchema(connector, request.botId, requireParts().connectorDeps, AbortSignal.timeout(DB_SCHEMA_TIMEOUT_MS));
      }
      case 'connectors.probeHostKey':
        return requireParts().services.connectors.probeHostKey(request.host, request.port);

      // ----- Phase 2 -----
      case 'runtime.status':
        return requireParts().runtime.status();
      case 'runtime.hardware':
        return requireParts().runtime.hardware();
      case 'runtime.catalogue':
        return requireParts().runtime.catalogue();
      case 'runtime.install':
        return requireParts().runtime.install(request.req);
      case 'runtime.cancelInstall':
        requireParts().runtime.cancelInstall();
        return null;
      case 'runtime.start':
        return requireParts().runtime.start();
      case 'runtime.stop':
        return requireParts().runtime.stop();
      case 'runtime.remove':
        return requireParts().runtime.remove();
      case 'insights.repairCounts':
        return requireParts().repairs.rows();
      case 'insights.readiness':
        return requireParts().readiness.rows();
      case 'traces.list':
        return requireParts().services.traces.list(request.limit);
      case 'traces.read':
        return requireParts().services.traces.read(request.traceId);
      case 'fleet.board':
        return requireParts().services.fleet.board();
      case 'fleet.startTask':
        // Started by the owner, from the app's own window: there is no bot that asked and no conversation to answer.
        return requireParts().services.fleet.startTask(request.req);
      case 'fleet.stopTask':
        return requireParts().services.fleet.stopTask(request.id);
      case 'fleet.dismissInbox':
        requireParts().services.fleet.dismissInbox(request.id);
        return null;
      case 'gateway.checkToken':
        return requireParts().gateway.checkToken(request.platform, request.tokens);
      case 'gateway.start':
        await requireParts().gateway.start(request.platform);
        return requireParts().gateway.status(request.platform)[0] ?? null;
      case 'gateway.stop':
        await requireParts().gateway.stop(request.platform);
        return requireParts().gateway.status(request.platform)[0] ?? null;
      case 'gateway.status':
        return requireParts().gateway.status(request.platform);
      case 'gateway.approvePairing':
        return requireParts().gateway.approvePairing(request.platform, request.code);
      case 'gateway.denyPairing':
        requireParts().gateway.denyPairing(request.platform, request.code);
        return null;
      case 'search.test':
        return requireParts().services.search.test(request.providerId);
      case 'mcp.status':
        return requireParts().mcp.status();
      case 'mcp.reconnect':
        return requireParts().mcp.reconnect(request.id);
      case 'mcp.release':
        await requireParts().mcp.release(request.id);
        return null;
      case 'routines.fireEvent':
        return requireParts().scheduler.fireEvent(request.routineId, request.event);
      case 'skills.changed':
        requireParts().services.skills.invalidate();
        return null;

      // ----- Phase 3 -----
      case 'review.status': {
        const { worktrees } = requireParts();
        const availability = await worktrees.available();
        if (request.botId === undefined || !availability.git) return availability;
        const policy = await policyFor(request.botId);
        // A bot that is not saved yet has no folder to ask about; the page then says what a review needs in general.
        if (policy === null) return availability;
        return { ...availability, folder: await worktrees.folderStatus(policy.workspaceRoot) };
      }
      case 'review.list':
        return requireParts().worktrees.list();
      case 'review.read':
        return requireParts().worktrees.read(request.id);
      case 'review.decide': {
        // Reached only from the app's own window, through main: nothing a model, a file or a message says gets here.
        const report = await requireParts().worktrees.decide(request.id, request.decisions);
        for (const bot of requireParts().services.roster.list()) link.notify({ type: 'event', event: 'files.changed', botId: bot.id });
        return report;
      }
      case 'review.discard':
        await requireParts().worktrees.discard(request.id);
        return null;
      case 'engines.status':
        return requireParts().services.engines.status();
      case 'engines.detect':
        return requireParts().services.engines.detect();
      case 'goals.list':
        return requireParts().services.goals.list();
      case 'goals.start':
        return requireParts().services.goals.start(request.req);
      case 'goals.stop':
        return requireParts().services.goals.stop(request.id);
      case 'goals.stopTask':
        return requireParts().services.goals.stopTask(request.id, request.taskId);
      case 'goals.resume':
        return requireParts().services.goals.resume(request.id);
      case 'goals.dismiss':
        return requireParts().services.goals.dismiss(request.id);
      case 'flows.runs':
        return requireParts().flows.runs();
      case 'flows.read':
        return requireParts().flows.read(request.runId);
      case 'flows.estimate':
        return requireParts().flows.estimate(request.flowId, request.input);
      case 'flows.start':
        return requireParts().flows.start(request.flowId, request.input);
      case 'flows.stop':
        return requireParts().flows.stop(request.runId);
      case 'flows.resume':
        return requireParts().flows.resume(request.runId);
      case 'voice.status':
        return requireParts().voice.status();
      case 'voice.transcribe':
        // The recording is used for this one call and kept nowhere on this side.
        return requireParts().voice.transcribe({ mime: request.mime, bytes: request.bytes });
      case 'voice.speak':
        return requireParts().voice.speak({ text: request.text, ...(request.part !== undefined ? { part: request.part } : {}) });
      case 'voice.test':
        return requireParts().voice.test(request.kind);
      case 'mail.listFolders':
        return requireParts().services.mail.listFolders(request.mailboxId).catch(() => []);
      case 'files.readText':
        return requireParts().canvas.readText(request.botId, request.path, request.sessionId);
      case 'files.revisions':
        return requireParts().canvas.revisions(request.botId, request.path);
      case 'files.revisionText':
        return requireParts().canvas.revisionText(request.botId, request.revId);
      case 'files.restoreRevision':
        return requireParts().canvas.restoreRevision(request.botId, request.revId);
      case 'files.saveText':
        return requireParts().canvas.saveText(request.botId, request.path, request.content, request.expectedHash);
      case 'files.saveReply':
        return requireParts().canvas.saveReply(request.botId, request.name, request.content);
      case 'friction.report': {
        const until = new Date();
        const since = new Date(until.getTime() - Math.min(request.days, FRICTION_MAX_DAYS) * 86_400_000);
        return buildFrictionReport(await requireParts().services.traces.spansSince(since.getTime()), { since, now: until });
      }

      case 'providers.listModels':
        break;
    }
    // Only the one call left above reaches this point.
    if (request.method !== 'providers.listModels') throw new Error('Unknown agent host request.');

    const provider = findProvider(getSettings(), request.providerId);
    if (provider === undefined) throw new Error('This provider no longer exists. Reopen Settings and try again.');
    const access = await providerAccess(provider);
    const { apiKey } = access;
    if (provider.auth !== 'none' && (apiKey === null || apiKey === '')) {
      throw new Error(`No API key is saved for ${provider.label}. Add the key in Settings to list its models.`);
    }
    try {
      return await getAdapter(provider.adapter).listModels(
        { config: provider, ...access },
        AbortSignal.timeout(LIST_MODELS_TIMEOUT_MS),
      );
    } catch (err) {
      const raw = err instanceof Error && err.message !== '' ? err.message : 'unknown error';
      // An endpoint may echo the key back in its error body.
      const detail = apiKey !== null ? raw.split(apiKey).join('[redacted]') : raw;
      // No `cause`: the original error may carry the key that was just scrubbed from the message.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(`Could not list models for ${provider.label}: ${detail}`);
    }
  }

  /**
   * The app is closing. Routines are recorded as interrupted, running work is
   * asked to stop and given a moment to write what it has, then the process
   * ends itself; main ends it anyway if this takes too long.
   */
  let shuttingDown: Promise<void> | null = null;
  function shutdown(): Promise<void> {
    shuttingDown ??= (async () => {
      const built = parts;
      if (built !== null) {
        built.carryOn.stop();
        // Closes the connection to Ollama, which is what makes it stop. First: nothing else depends on it.
        await built.modelDownloads.shutdown().catch((err: unknown) => log('the model download did not stop cleanly', err));
        await built.meaning.stop().catch((err: unknown) => log('finding memory by meaning did not stop cleanly', err));
        await built.scheduler.stop().catch((err: unknown) => log('scheduler did not stop cleanly', err));
        await built.services.mail.stop().catch((err: unknown) => log('mail did not stop cleanly', err));
        // A draft still being copied to its mailbox gets a moment; then the drafts file is closed so nothing is left half-written.
        await Promise.race([built.outbox.idle(), new Promise<void>((done) => setTimeout(done, OUTBOX_IDLE_WAIT_MS))]).catch((err: unknown) => log('drafts did not settle', err));
        try {
          built.outbox.close();
        } catch (err) {
          log('the drafts file did not close cleanly', err);
        }
        built.folders.stop();
        built.readiness.stop();
        await built.flows.shutdown().catch((err: unknown) => log('workflows did not stop cleanly', err));
        // Goals first: their tasks are runs the lead started, and what did not finish is written down as interrupted.
        await built.services.goals.shutdown().catch((err: unknown) => log('goals did not stop cleanly', err));
        await built.services.fleet.shutdown().catch((err: unknown) => log('background tasks did not stop cleanly', err));
        await built.runs.stopAll(SHUTDOWN_WAIT_MS).catch((err: unknown) => log('runs did not stop cleanly', err));
        await built.turnStates.flush().catch((err: unknown) => log('turn state could not be saved', err));
        // Programs the host started (add-on servers, the model runner) end with it, each with its whole process tree.
        await Promise.all([
          built.mcp.shutdown().catch((err: unknown) => log('add-on servers did not stop cleanly', err)),
          built.runtime.shutdown().catch((err: unknown) => log('the model runner did not stop cleanly', err)),
          built.gateway.stopAll().catch((err: unknown) => log('messaging did not stop cleanly', err)),
        ]);
        await built.worktrees.shutdown().catch((err: unknown) => log('reviews could not be saved', err));
        await Promise.all([built.repairs.flush(), built.services.traces.flush(), commandTiming()?.flush()]).catch((err: unknown) => log('counts could not be saved', err));
        try {
          built.closeFiles();
        } catch (err) {
          log('a database did not close cleanly', err);
        }
      }
      await discord?.stop().catch(() => undefined);
    })();
    return shuttingDown;
  }

  link.start();
  return { link, activeTurns: () => [...active.keys()], shutdown };
}

// Only present inside an Electron utilityProcess. The cast avoids depending on
// Electron's global type augmentation, which is not loaded in every build of this file.
const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
if (parentPort !== undefined) {
  // A stray rejection in one turn or probe must not take every window's chat down with it.
  process.on('unhandledRejection', (reason) => log('unhandled rejection', reason));
  startAgentHost(parentPort, { exit: () => process.exit(0) });
}
