import { MessageChannelMain, utilityProcess } from 'electron';
import { HEALTH_COLD_LOAD_MS } from '../providers/health';
import { windowsRootsOnce } from './trust/systemRoots';
import type { UtilityProcess, WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { z } from 'zod';
import type { ApprovalDecision, ApprovalItem } from '../shared/approvals';
import type { ParserReply } from '../shared/attachments';
import { discordOff } from '../shared/discord';
import type { DiscordStatus } from '../shared/discord';
import { HostToMainSchema, IntegrationId, IPC, SecretKey } from '../shared/ipc';
import type {
  HostControlRequest,
  HostEvent,
  HostRpcCall,
  HostRpcMethod,
  HostRpcRequest,
  HostRpcResult,
  HostTestOverrides,
  MainToHostMessage,
  PreparedImage,
  SecretRefusal,
  SecretResolveRequest,
} from '../shared/ipc';
import type { BrowserResult } from '../shared/browser';
import type { DesktopCommand, DesktopResult } from '../shared/desktop';
import type { SignInRouteId } from '../shared/signin';
import { gatewayOff } from '../shared/gateway';
import type { RoutineRun } from '../shared/routines';
import type { RunSummary } from '../shared/runs';
import type { ModelDownloadStatus } from '../shared/modelOffers';
import { MANAGED_PROVIDER_ID } from '../shared/runtime';
import type { HardwareInfo } from '../shared/runtime';
import type { SandboxPolicy } from '../shared/sandbox';
import { ProviderConfig } from '../shared/settings';
import type { ModelRef, Settings } from '../shared/settings';
import type { SkillContent, SkillIndexEntry, SkillInstallResult } from '../shared/skills';
import type { TrustAnswer } from '../shared/trust';
import { mergeLearned } from '../providers/compatLearning';
import type { AuditInput } from '../shared/audit';
import type { DiscordApprovalVerdict } from '../shared/discordApprovals';
import type { ApprovalInbox } from './approvals/inbox';
import type { AuditLog } from './audit/auditLog';
import type { BotSecrets } from './botSecrets';
import type { CredentialBroker } from './broker/credentialBroker';
import type { BrowserService } from './browser/browserService';
import type { ConnectorSecrets } from './connectorSecrets';
import type { ImageService } from './images/imageService';
import type { MailboxSecrets } from './mailboxSecrets';
import type { ParserSupervisor } from './parser/parserSupervisor';
import { protectedPaths } from './policy/protectedPaths';
import type { PolicyEnv } from './policy/protectedPaths';
import { forWorktree, resolveSandboxPolicy, resolveServicePolicy } from './policy/sandboxPolicy';
import { isProviderKey, mcpSignsIn, providerSignInRoute, secretBinding, serviceBinding } from './secretBinding';
import type { SettingsStore } from './settingsStore';
import type { SkillStore } from './skills/skillStore';
import type { FolderTrust } from './trust/folderTrust';
import type { Vault } from './vault';

/** How many models' learned quirks are kept per provider; the oldest are dropped beyond it. */
const MAX_LEARNED_MODELS = 200;

const RPC_TIMEOUT_MS = 15_000;
/** Calls that do real waiting of their own: a scan sweeps a subnet, a health check runs a prompt. */
const SLOW_RPC_TIMEOUT_MS: Partial<Record<HostRpcMethod, number>> = {
  'providers.scanNetwork': 120_000,
  // A model that is still loading is waited for (HEALTH_COLD_LOAD_MS in the host), then checked.
  'providers.healthCheck': HEALTH_COLD_LOAD_MS + 90_000,
  'discord.checkToken': 30_000,
  'discord.start': 30_000,
  // Two requests to Discord, each with a time limit of its own. Giving up early would leave open whether it was posted.
  'discord.approvalPost': 60_000,
  'discord.resultPost': 60_000,
  'telegram.approvalPost': 60_000,
  // Telegram may ask for a wait, up to three times 20 seconds: a message that is there already is brought up to date all the same.
  'telegram.approvalEdit': 130_000,
  'telegram.resultPost': 60_000,
  'providers.selfCheck': 120_000,
  'providers.identify': 30_000,
  'memory.exportTo': 60_000,
  // Each connected service is asked for its models.
  'memory.meaningModels': 30_000,
  // It first ends what still works in the conversation, which can be a program that has to be stopped.
  'sessions.remove': 60_000,
  // It only starts the run; the outcome arrives as an event.
  'routines.runNow': 15_000,
  // A mail server gets a TLS handshake, a login and a look at the inbox.
  'mail.verifyImap': 45_000,
  'connectors.testCall': 45_000,
  'connectors.dbSchema': 45_000,
  'connectors.verify': 45_000,
  'connectors.probeHostKey': 20_000,
  // Making a copy of a model with a larger context can mean loading it.
  'providers.applyContextFix': 120_000,
  'gateway.checkToken': 30_000,
  'gateway.start': 30_000,
  'search.test': 30_000,
  'mcp.reconnect': 45_000,
  'mcp.release': 20_000,
  // Starting the model runner means loading a model.
  'runtime.start': 180_000,
  'runtime.stop': 30_000,
  'runtime.remove': 60_000,
  // Fetching a model takes as long as it takes; the page follows the progress events and can cancel.
  'runtime.install': 6 * 3_600_000,
  // A preview runs the parser, which has its own wall clock (20 s) well inside this.
  'mail.previewAttachment': 40_000,
  'attachments.previewWorkspaceFile': 40_000,
  'mail.releaseAttachment': 40_000,
  // Applying accepted files runs git over the whole patch, then file by file.
  'review.decide': 120_000,
  'review.read': 30_000,
  'review.discard': 30_000,
  // Looking for the owner's programs asks each one for its version.
  'engines.detect': 45_000,
  'flows.start': 30_000,
  'flows.resume': 30_000,
  'goals.start': 30_000,
  'goals.resume': 30_000,
  // A speech service takes as long as the recording is.
  'voice.transcribe': 120_000,
  'voice.speak': 60_000,
  'voice.test': 60_000,
  'mail.listFolders': 45_000,
  // Finding calendars and address books takes a handful of requests, each with a time limit of its own.
  'mail.checkDav': 100_000,
  'friction.report': 30_000,
};
/** Notices for a host that is not there yet are kept, up to this many; the saved permission is what matters, the notice only saves a wait. */
const MAX_PENDING_NOTICES = 200;
const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 10_000;
const STABLE_RUN_MS = 60_000;

interface PendingRpc {
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
  /** Set once the request has been posted, so an exit only rejects calls the dead host owned. */
  sent: boolean;
  request: HostRpcRequest;
}

export interface AgentHostSupervisorOptions {
  store: SettingsStore;
  vault: Vault;
  userDataDir: string;
  /** Test-only values handed to the host at start; empty in a packaged build. */
  testOverrides?: HostTestOverrides;
  /** The host asks; these, in the main process, decide and record. */
  approvals: ApprovalInbox;
  audit: AuditLog;
  botSecrets: BotSecrets;
  mailboxSecrets: MailboxSecrets;
  connectorSecrets: ConnectorSecrets;
  /** The isolated parser and the image worker are started by main only; the host asks for both. */
  parser: ParserSupervisor;
  images: ImageService;
  policyEnv: PolicyEnv;
  /** Windows: where the command container's helper program is, whether or not the file is there. */
  windowsHelperPath?: string;
  /**
   * The credential broker. The host asks for a handle (`via: 'broker'`) and
   * has its requests made here; before any raw value is released the broker
   * is asked whether that kind may still leave main at all.
   */
  broker: CredentialBroker;
  /** The bots' browser windows, which only main owns. */
  browser: BrowserService;
  /** What the owner reviewed and trusted. The host asks; it cannot mark anything. */
  skills: SkillStore;
  trust: FolderTrust;
  /** What this computer has. Injected so this class stays free of the GPU query. */
  hardware(): Promise<HardwareInfo>;
  /** The certificate authorities of the Windows store, for a host whose own reading of it found nothing. Tests replace it. */
  trustRoots?(): Promise<string[]>;
  /** Called each time a host process has started and can answer calls, and each time one has gone. */
  onHostState?(state: 'ready' | 'gone'): void;
  /**
   * The host says that what its command runner can do has just changed. Called before anything the host sends
   * afterwards is looked at, so whoever keeps a copy of the old answer can drop it first.
   */
  onRunnerChanged?(): void;
  /** This app's version, handed to the host (a remembered check of the command container is tied to it). */
  appVersion?: string;
  /** Where Ollama was told to keep its models (OLLAMA_MODELS). The host only asks how much space is free there. */
  ollamaModelsDir?: string;
  /** The work in flight changed. Also called with an empty list when the host has gone: nothing of its is running then. */
  onRuns?(runs: RunSummary[]): void;
  /** A scheduled run ended, was missed or was held back. */
  onRoutineRunFinished?(run: RoutineRun): void;
  /** The set of scheduled tasks changed: one was saved or removed, by the page or by a bot, or its next time moved. */
  onRoutinesChanged?(): void;
  /**
   * Test builds only: sees every message on its way to the host, so a test
   * can prove that none of them carries a secret the broker should have
   * kept. Never set by the running app.
   */
  onPostToHost?(message: MainToHostMessage): void;
  /**
   * Asked before an add-on server gets the rules it is started under. False
   * means the server is not started (an installed package whose files no
   * longer match what was reviewed).
   */
  verifyService?(id: string): Promise<boolean>;
  /** The desktop driver, which only main owns. The host asks; the service decides on each command. */
  desktop: { command(botId: string, command: DesktopCommand): Promise<DesktopResult> };
  /**
   * The current token of a model sign-in, or of an add-on server the owner signed in to. Asked only to wrap the
   * answer in a broker handle: neither ever goes to the host as itself.
   */
  signIn: { accessToken(route: SignInRouteId): Promise<string | null> };
  mcpAuth: { accessToken(serverId: string): Promise<string | null> };
  /**
   * Where a button pressed under an approval message on Discord is checked and decided. The host's report goes
   * here and nowhere else. Absent means every such press is answered "nothing".
   */
  discordApprovals?: { press(press: unknown): Promise<DiscordApprovalVerdict> };
  /** The same for one pressed in the owner's private chat on Telegram. */
  telegramApprovals?: { press(press: unknown): Promise<DiscordApprovalVerdict> };
  /** The agent host reports the Discord bot as online. Called on every such report, also when it was online before. */
  onDiscordOnline?(): void;
  /** The same for the Telegram bot. */
  onTelegramOnline?(): void;
  /** A line the agent host had written to the activity log, after it was written. Read only; nothing is decided on it. */
  onHostRecord?(entry: AuditInput): void;
}

type HostEventIn = z.infer<typeof HostEvent>;

async function verdictOf(ask: () => Promise<DiscordApprovalVerdict> | undefined): Promise<DiscordApprovalVerdict> {
  try {
    return (await ask()) ?? 'ignored';
  } catch (err) {
    console.error('[approvals] a pressed button could not be checked', err instanceof Error ? err.name : typeof err);
    return 'ignored';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Owns the agent-host utility process: starts it, answers its requests for
 * secrets and settings, brokers MessagePorts between it and renderers, and
 * restarts it when it dies. All provider and model traffic happens in the
 * host; this class only moves messages.
 */
export class AgentHostSupervisor {
  private child: UtilityProcess | null = null;
  private ready = false;
  private stopped = false;
  private failures = 0;
  private startedAt = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private unsubscribeSettings: (() => void) | null = null;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly windows = new Set<WebContents>();
  /** Counts host processes, so a request id from a dead host can never be confused with a live one's. */
  private generation = 0;
  /** Approval requests the current host is waiting on, by its own request id. */
  private readonly openApprovals = new Set<string>();
  /** `approval.resolved` notices waiting for a host that can take them. */
  private readonly pendingNotices: MainToHostMessage[] = [];
  /** Brokered requests the current host has in flight, by its own request id, so each can be stopped. */
  private readonly brokerFetches = new Map<string, AbortController>();
  /** The model download the current host last told about: it ends with that process, and somebody has to say so. */
  private modelDownload: ModelDownloadStatus = { state: 'none' };

  constructor(private readonly options: AgentHostSupervisorOptions) {}

  /** Call after the app is ready; utilityProcess cannot fork earlier. */
  start(): void {
    this.stopped = false;
    if (this.unsubscribeSettings === null) {
      this.unsubscribeSettings = this.options.store.onChange((settings) => {
        // A host that is not ready yet gets current settings from `init`.
        if (this.ready) this.post({ type: 'settings.changed', settings });
      });
    }
    if (this.child === null) this.spawn();
  }

  stop(): void {
    this.stopped = true;
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.unsubscribeSettings?.();
    this.unsubscribeSettings = null;
    const child = this.child;
    this.child = null;
    this.ready = false;
    child?.kill();
    this.rejectAll(new Error('Agent host stopped'), false);
    this.withdrawApprovals();
    this.dropBrokerState();
  }

  /** A handle never outlives the process it was given to, and a request nobody waits for is stopped. */
  private dropBrokerState(): void {
    for (const controller of this.brokerFetches.values()) controller.abort();
    this.brokerFetches.clear();
    try {
      this.options.broker.revokeAll();
    } catch (err) {
      console.error('[broker] could not forget its handles', err instanceof Error ? err.name : typeof err);
    }
  }

  /**
   * Asks the host to stop its routines and runs and save its state, waits
   * for it to exit, and ends it regardless once `waitMs` has passed.
   */
  async shutdown(waitMs: number): Promise<void> {
    const child = this.child;
    if (child === null || !this.ready || this.stopped) {
      this.stop();
      return;
    }
    // No restart: this exit is wanted.
    this.stopped = true;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      const message: MainToHostMessage = { type: 'shutdown' };
      this.options.onPostToHost?.(message);
      child.postMessage(message);
    });
    this.stop();
  }

  /** Runs `call` in the agent host. Rejects when the host reports an error, dies or does not answer in time. */
  rpc(call: HostRpcCall): Promise<unknown> {
    const requestId = randomUUID();
    const request: HostRpcRequest = { ...call, type: 'rpc', requestId };
    const { method } = call;
    const timeoutMs = SLOW_RPC_TIMEOUT_MS[method] ?? RPC_TIMEOUT_MS;
    if (this.stopped) return Promise.reject(new Error('Agent host stopped'));

    return new Promise<unknown>((resolve, reject) => {
      // The timer starts now, not when the host becomes ready, so a caller
      // never waits longer than the timeout even across a restart.
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Agent host did not answer ${method} within ${timeoutMs / 1000} s`));
      }, timeoutMs);
      const entry: PendingRpc = { resolve, reject, timer, sent: false, request };
      this.pending.set(requestId, entry);
      if (this.ready) {
        entry.sent = true;
        this.post(request);
      }
    });
  }

  /**
   * The owner answered a queued request of a kind the host carries out later
   * (a message to send, an event to create). Tells the host, now or as soon
   * as one is ready. The notice carries no permission: for an approval the
   * inbox has already saved a single-use grant for exactly this payload, and
   * the host still has to ask and redeem like any other caller.
   */
  notifyApprovalResolved(item: ApprovalItem, outcome: 'approved' | 'denied'): void {
    const notice: MainToHostMessage = {
      type: 'approval.resolved',
      approvalId: item.id,
      botId: item.botId,
      kind: item.kind,
      payload: item.payload,
      payloadHash: item.payloadHash,
      outcome,
    };
    if (this.ready) {
      this.post(notice);
      return;
    }
    if (this.pendingNotices.length >= MAX_PENDING_NOTICES) this.pendingNotices.shift();
    this.pendingNotices.push(notice);
  }

  /**
   * Gives the renderer a private channel to the host. Safe to call again for
   * the same webContents (after a reload): the old page's port died with it.
   */
  attachWindow(webContents: WebContents): void {
    if (webContents.isDestroyed()) return;
    if (!this.windows.has(webContents)) {
      this.windows.add(webContents);
      webContents.once('destroyed', () => {
        this.windows.delete(webContents);
      });
    }
    if (this.ready) this.connect(webContents);
  }

  private connect(webContents: WebContents): void {
    const child = this.child;
    if (child === null || webContents.isDestroyed()) return;
    const { port1, port2 } = new MessageChannelMain();
    const message: MainToHostMessage = { type: 'client.port' };
    this.options.onPostToHost?.(message);
    child.postMessage(message, [port1]);
    webContents.postMessage(IPC.chatPort, null, [port2]);
  }

  private spawn(): void {
    const child = utilityProcess.fork(join(__dirname, 'agentHost.js'), [], {
      serviceName: 'waivebot-agent-host',
    });
    this.child = child;
    this.ready = false;
    this.startedAt = Date.now();
    this.generation += 1;
    // A new process starts with no handle from the one before it.
    this.dropBrokerState();

    child.once('spawn', () => {
      if (this.child !== child) return;
      const init: Extract<MainToHostMessage, { type: 'init' }> = {
        type: 'init',
        userDataDir: this.options.userDataDir,
        settings: this.options.store.get(),
      };
      const overrides = this.options.testOverrides;
      if (overrides !== undefined && Object.keys(overrides).length > 0) init.testOverrides = overrides;
      if (this.options.windowsHelperPath !== undefined) init.windowsHelperPath = this.options.windowsHelperPath;
      if (this.options.appVersion !== undefined) init.appVersion = this.options.appVersion;
      if (this.options.ollamaModelsDir !== undefined) init.ollamaModelsDir = this.options.ollamaModelsDir;
      this.post(init);
    });
    child.on('message', (message: unknown) => {
      if (this.child !== child) return;
      this.onMessage(message);
    });
    child.once('exit', (code) => {
      if (this.child !== child) return;
      this.child = null;
      this.ready = false;
      this.rejectAll(new Error(`Agent host exited unexpectedly (code ${code})`), true);
      // Whatever that host was waiting to be allowed has nobody left to do it.
      this.withdrawApprovals();
      this.dropBrokerState();
      this.options.onHostState?.('gone');
      this.options.onRuns?.([]);
      // The windows' chat ports now lead nowhere. Tell them, so turns in
      // flight end with an error and new messages wait for the next host.
      for (const webContents of this.windows) {
        if (!webContents.isDestroyed()) webContents.send(IPC.chatHostDown);
      }
      // The bot went down with the host. The next host starts it again when it is switched on.
      const discord: DiscordStatus = discordOff();
      if (!this.stopped && this.options.store.get().integrations.discord.enabled) discord.state = 'connecting';
      this.broadcast(IPC.discordStatusChanged, discord);
      // The same for the other platforms, the add-on servers and the model runner: all of them lived in that process.
      const integrations = this.options.store.get().integrations;
      for (const platform of ['telegram', 'slack'] as const) {
        const status = gatewayOff(platform);
        if (!this.stopped && integrations[platform].enabled) status.state = 'connecting';
        this.broadcast(IPC.gatewayStatusChanged, status);
      }
      this.broadcast(IPC.mcpStatusChanged, []);
      if (this.modelDownload.state === 'running') {
        const { run, offerId, doneBytes } = this.modelDownload;
        this.modelDownload = { state: 'failed', run, offerId, doneBytes, reason: 'cut-off' };
        this.broadcast(IPC.providersModelDownloadChanged, this.modelDownload);
      }
      this.broadcast(IPC.fleetChanged, null);
      this.broadcast(IPC.goalsChanged, null);
      if (!this.stopped) this.scheduleRestart(code);
    });
  }

  private scheduleRestart(code: number): void {
    if (Date.now() - this.startedAt >= STABLE_RUN_MS) this.failures = 0;
    const delay = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** this.failures);
    this.failures += 1;
    console.error(`[agent-host] exited with code ${code}; restarting in ${delay} ms`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.stopped && this.child === null) this.spawn();
    }, delay);
  }

  private approvalRef(requestId: string): string {
    return `${this.generation}:${requestId}`;
  }

  private withdrawApprovals(): void {
    for (const requestId of this.openApprovals) this.options.approvals.cancel(this.approvalRef(requestId));
    this.openApprovals.clear();
  }

  /**
   * Everything the host sends is checked against the schema before anything
   * acts on it. What does not fit is dropped; only its `type` is logged,
   * never its content, which could be a payload or a secret.
   */
  private onMessage(raw: unknown): void {
    const parsed = HostToMainSchema.safeParse(raw);
    if (!parsed.success) {
      const type = isRecord(raw) && typeof raw.type === 'string' ? raw.type.slice(0, 40) : 'unknown';
      console.error(`[agent-host] dropped a malformed message of type "${type}"`);
      return;
    }
    const message = parsed.data;
    switch (message.type) {
      case 'ready':
        this.onReady();
        return;
      case 'rpc.result':
        this.onRpcResult(message);
        return;
      case 'event':
        this.onEvent(message);
        return;
      case 'approval.cancel':
        if (this.openApprovals.delete(message.approvalRequestId)) {
          this.options.approvals.cancel(this.approvalRef(message.approvalRequestId));
        }
        return;
      case 'approval.cancelRun':
        this.options.approvals.cancelRun(message.runId);
        return;
      case 'compat.learned':
        void this.onLearned(message).catch((err: unknown) => {
          console.error('[agent-host] could not store a learned setting', err instanceof Error ? err.name : typeof err);
        });
        return;
      case 'meaning.passedOn':
        void this.onMeaningPassedOn(message.model).catch((err: unknown) => {
          console.error('[agent-host] could not switch finding by meaning off', err instanceof Error ? err.name : typeof err);
        });
        return;
      case 'runtime.provider':
        void this.onRuntimeProvider(message).catch((err: unknown) => {
          console.error('[agent-host] could not record the model runner', err instanceof Error ? err.name : typeof err);
        });
        return;
      case 'exec.changed':
        this.options.onRunnerChanged?.();
        return;
      case 'broker.fetch':
        this.onBrokerFetch(message);
        return;
      case 'broker.abort':
        this.brokerFetches.get(message.fetchId)?.abort();
        return;
      default:
        void this.onControlRequest(message).catch((err: unknown) => {
          console.error('[agent-host] control request failed', err instanceof Error ? err.name : typeof err);
        });
        return;
    }
  }

  private onReady(): void {
    if (this.ready) return;
    this.ready = true;
    // Settings may have changed between `init` and now.
    this.post({ type: 'settings.changed', settings: this.options.store.get() });
    for (const webContents of this.windows) this.connect(webContents);
    for (const entry of this.pending.values()) {
      if (!entry.sent) {
        entry.sent = true;
        this.post(entry.request);
      }
    }
    for (const notice of this.pendingNotices.splice(0)) this.post(notice);
    this.options.onHostState?.('ready');
  }

  private onRpcResult(message: HostRpcResult): void {
    const entry = this.pending.get(message.requestId);
    if (entry === undefined) return;
    this.pending.delete(message.requestId);
    clearTimeout(entry.timer);
    if (message.ok) entry.resolve(message.value);
    else entry.reject(new Error(typeof message.error === 'string' ? message.error : 'Agent host error'));
  }

  /** Whoever waits for a connection (requests and results that could not be sent to the owner's direct messages) is told when it is up. */
  private tellOnline(name: string, listener: (() => void) | undefined): void {
    try {
      listener?.();
    } catch (err) {
      console.error(`[agent-host] a listener for the ${name} connection failed`, err instanceof Error ? err.name : typeof err);
    }
  }

  /** Host notifications go to every attached window; they carry no secrets by contract. */
  private onEvent(message: HostEventIn): void {
    switch (message.event) {
      case 'providers.scanProgress':
        this.broadcast(IPC.providersScanProgress, message.progress);
        return;
      case 'providers.healthProgress':
        this.broadcast(IPC.providersHealthProgress, { model: message.model, progress: message.progress });
        return;
      case 'providers.modelDownload':
        this.modelDownload = message.status;
        this.broadcast(IPC.providersModelDownloadChanged, message.status);
        return;
      case 'discord.status':
        this.broadcast(IPC.discordStatusChanged, message.status);
        if (message.status['state'] === 'online') this.tellOnline('Discord', this.options.onDiscordOnline);
        return;
      case 'runs.status':
        this.broadcast(IPC.runsStatus, message.runs);
        this.options.onRuns?.(message.runs);
        return;
      case 'routines.changed':
        this.broadcast(IPC.routinesChanged, null);
        this.options.onRoutinesChanged?.();
        return;
      case 'routines.runFinished':
        this.broadcast(IPC.routinesRunFinished, { run: message.run, routineName: message.routineName });
        this.options.onRoutineRunFinished?.(message.run);
        return;
      case 'memory.changed':
        this.broadcast(IPC.memoryChanged, null);
        return;
      case 'memory.meaning':
        this.broadcast(IPC.memoryMeaningChanged, message.status);
        return;
      case 'meter.update':
        this.broadcast(IPC.usageMeter, message.snapshot);
        return;
      case 'sessions.changed':
        this.broadcast(IPC.sessionsChanged, null);
        return;
      case 'files.changed':
        this.broadcast(IPC.filesChanged, message.botId);
        return;
      case 'mail.status':
        this.broadcast(IPC.mailStatusChanged, message.statuses);
        return;
      case 'mail.changed':
        this.broadcast(IPC.mailChanged, message.mailboxId);
        return;
      case 'runtime.status':
        this.broadcast(IPC.runtimeStatusChanged, message.status);
        return;
      case 'fleet.changed':
        this.broadcast(IPC.fleetChanged, null);
        return;
      case 'gateway.status':
        this.broadcast(IPC.gatewayStatusChanged, message.status);
        if (message.status['platform'] === 'telegram' && message.status['state'] === 'online') this.tellOnline('Telegram', this.options.onTelegramOnline);
        return;
      case 'mcp.status':
        this.broadcast(IPC.mcpStatusChanged, message.statuses);
        return;
      case 'readiness.update':
        this.broadcast(IPC.insightsReadinessChanged, message.rows);
        return;
      case 'review.changed':
        this.broadcast(IPC.reviewChanged, null);
        return;
      case 'goals.changed':
        this.broadcast(IPC.goalsChanged, null);
        break;
      case 'flows.changed':
        this.broadcast(IPC.flowsChanged, null);
        return;
    }
  }

  private broadcast(channel: string, payload: unknown): void {
    for (const webContents of this.windows) {
      if (!webContents.isDestroyed()) webContents.send(channel, payload);
    }
  }

  private async onControlRequest(
    message: Exclude<HostControlRequest, { type: 'approval.cancel' | 'approval.cancelRun' | 'compat.learned' | 'meaning.passedOn' | 'runtime.provider' | 'exec.changed' | 'broker.fetch' | 'broker.abort' }>,
  ): Promise<void> {
    const child = this.child;
    /** Never answer a process other than the one that asked: the answer may be a secret or an approval. */
    const reply = (response: MainToHostMessage): void => {
      if (this.child === child) this.post(response);
    };
    switch (message.type) {
      case 'settings.snapshot':
        reply({ type: 'settings.snapshot', requestId: message.requestId, settings: this.options.store.get() });
        return;
      case 'secret.resolve': {
        const { value, reason } = await this.resolveSecret(message);
        reply({ type: 'secret.resolved', requestId: message.requestId, value, ...(reason !== undefined ? { reason } : {}) });
        return;
      }
      case 'parser.run': {
        let result: ParserReply;
        try {
          result = await this.options.parser.run(message.job);
        } catch (err) {
          // A fault around the parser is that one file's failure, never the host's.
          console.error('[parser] job failed', err instanceof Error ? err.name : typeof err);
          result = { ok: false, reason: 'crash', message: 'This file could not be read.' };
        }
        reply({ type: 'parser.done', requestId: message.requestId, reply: result });
        return;
      }
      case 'image.prepare': {
        let result: PreparedImage;
        try {
          result = await this.options.images.prepare({ sha256: message.sha256 }, { maxEdge: message.maxEdge, maxBytes: message.maxBytes });
        } catch (err) {
          console.error('[images] prepare failed', err instanceof Error ? err.name : typeof err);
          result = { ok: false, reason: 'failed' };
        }
        reply({ type: 'image.prepared', requestId: message.requestId, result });
        return;
      }
      case 'approval.request': {
        const { requestId } = message;
        this.openApprovals.add(requestId);
        let decision: ApprovalDecision;
        try {
          // The host is told when its request starts waiting for a person, so that a chat says "waiting for your OK"
          // for exactly those requests and never for one a rule answers a moment later.
          decision = await this.options.approvals.request(message.input, this.approvalRef(requestId), (approvalId) => reply({ type: 'approval.waiting', requestId, approvalId }));
        } catch (err) {
          // A fault in the inbox is a refusal, never an approval.
          console.error('[approvals] request failed', err instanceof Error ? err.name : typeof err);
          decision = { outcome: 'denied', by: 'policy', reasonCode: 'inbox-error' };
        }
        this.openApprovals.delete(requestId);
        reply({ type: 'approval.decided', requestId, decision });
        return;
      }
      case 'approval.redeem': {
        let ok = false;
        try {
          ok = await this.options.approvals.redeem(message.token, message.payload);
        } catch (err) {
          // A fault while checking is a refusal, never a yes.
          console.error('[approvals] redeem failed', err instanceof Error ? err.name : typeof err);
        }
        reply({ type: 'approval.redeemed', requestId: message.requestId, ok });
        return;
      }
      case 'audit.append': {
        const entry = await this.options.audit.append(message.entry);
        reply({ type: 'audit.appended', requestId: message.requestId, seq: entry.seq });
        // Whoever follows what the host did (was an allowed message sent?) reads it from the same record.
        try {
          this.options.onHostRecord?.(message.entry);
        } catch (err) {
          console.error('[agent-host] a listener for the host\'s records failed', err instanceof Error ? err.name : typeof err);
        }
        return;
      }
      case 'policy.sandbox': {
        let policy: SandboxPolicy | null = null;
        try {
          const resolved = resolveSandboxPolicy(this.options.store.get(), message.botId, this.options.policyEnv);
          // A default workspace does not exist until a bot first needs it.
          if (resolved !== null && message.look !== true) await mkdir(resolved.workspaceRoot, { recursive: true });
          // With a worktree named, the answer is the rules moved onto that review copy, or nothing at all: a copy
          // that does not exist under this bot's own folder never falls back to the folder itself.
          policy = resolved === null || message.worktreeId === undefined ? resolved : forWorktree(resolved, message.worktreeId, this.options.policyEnv);
        } catch (err) {
          // No policy means tools refuse; that is the safe way for this to fail.
          console.error('[policy] could not resolve a sandbox policy', err instanceof Error ? err.name : typeof err);
        }
        reply({ type: 'policy.sandbox', requestId: message.requestId, policy });
        return;
      }
      case 'policy.service': {
        let policy: SandboxPolicy | null = null;
        try {
          const verified = this.options.verifyService === undefined ? true : await this.options.verifyService(message.id);
          const resolved = verified ? resolveServicePolicy(this.options.store.get(), message.kind, message.id, this.options.policyEnv) : null;
          // The server's working folder is made here; the server's own process is the only thing that writes in it.
          if (resolved !== null) await mkdir(resolved.workspaceRoot, { recursive: true, mode: 0o700 });
          policy = resolved;
        } catch (err) {
          // No policy means the server is not started; that is the safe way for this to fail.
          console.error('[policy] could not resolve a service policy', err instanceof Error ? err.name : typeof err);
        }
        reply({ type: 'policy.service', requestId: message.requestId, policy });
        return;
      }
      case 'policy.protected': {
        let paths: string[] | null = null;
        try {
          paths = protectedPaths(this.options.policyEnv).deny;
        } catch (err) {
          // Without them no database file is opened; that is the safe way for this to fail.
          console.error('[policy] could not resolve the protected places', err instanceof Error ? err.name : typeof err);
        }
        reply({ type: 'policy.protected', requestId: message.requestId, paths });
        return;
      }
      case 'system.trustRoots': {
        let roots: string[] = [];
        try {
          roots = await (this.options.trustRoots ?? windowsRootsOnce)();
        } catch (err) {
          console.error('[agent-host] could not read the certificate store', err instanceof Error ? err.name : typeof err);
        }
        reply({ type: 'system.trustRoots', requestId: message.requestId, roots });
        return;
      }
      case 'system.hardware': {
        let hardware: HardwareInfo | null = null;
        try {
          hardware = await this.options.hardware();
        } catch (err) {
          console.error('[agent-host] could not read the hardware', err instanceof Error ? err.name : typeof err);
        }
        reply({ type: 'system.hardware', requestId: message.requestId, hardware });
        return;
      }
      case 'browser.command': {
        let result: BrowserResult;
        try {
          // Whether the address may be opened is decided inside the service, on this command; the host only asked.
          result = this.options.store.get().bots.some((bot) => bot.id === message.botId)
            ? await this.options.browser.command(message.botId, message.command)
            : { ok: false, reason: 'unavailable', message: 'This bot no longer exists.' };
        } catch (err) {
          console.error('[browser] command failed', err instanceof Error ? err.name : typeof err);
          result = { ok: false, reason: 'unavailable', message: 'The browser could not carry that out.' };
        }
        reply({ type: 'browser.result', requestId: message.requestId, result });
        return;
      }
      case 'desktop.command': {
        let result: DesktopResult;
        try {
          // Whether the app may be looked at or touched is decided inside the service, on this command; the host only asked.
          result = this.options.store.get().bots.some((bot) => bot.id === message.botId)
            ? await this.options.desktop.command(message.botId, message.command)
            : { ok: false, reason: 'unavailable', message: 'This bot no longer exists.' };
        } catch (err) {
          console.error('[desktop] command failed', err instanceof Error ? err.name : typeof err);
          result = { ok: false, reason: 'failed', message: 'That could not be carried out.' };
        }
        reply({ type: 'desktop.result', requestId: message.requestId, result });
        return;
      }
      case 'browser.selfCheck': {
        let checked: { ok: boolean; detail: string };
        try {
          checked = await this.options.browser.selfCheck();
        } catch (err) {
          console.error('[browser] self-check failed', err instanceof Error ? err.name : typeof err);
          checked = { ok: false, detail: 'The check of the browser could not be run.' };
        }
        reply({ type: 'browser.checked', requestId: message.requestId, ok: checked.ok, ...(checked.ok ? {} : { reason: checked.detail.slice(0, 300) }) });
        return;
      }
      // The host only reports the press. Whether it answers anything is decided by the main process's own
      // check (approvals/ownerApprovals.ts); with nothing there to ask, or a fault, it answers nothing.
      case 'discord.approvalPress': {
        const { discordApprovals } = this.options;
        const verdict = await verdictOf(() => (discordApprovals === undefined ? undefined : discordApprovals.press(message.press)));
        reply({ type: 'discord.approvalPressed', requestId: message.requestId, verdict });
        return;
      }
      case 'telegram.approvalPress': {
        const { telegramApprovals } = this.options;
        const verdict = await verdictOf(() => (telegramApprovals === undefined ? undefined : telegramApprovals.press(message.press)));
        reply({ type: 'telegram.approvalPressed', requestId: message.requestId, verdict });
        return;
      }
      case 'skills.list': {
        let skills: SkillIndexEntry[] = [];
        try {
          skills = await this.options.skills.forBot(message.botId);
        } catch (err) {
          // A fault means the bot is told it has no skills, never that it has all of them.
          console.error('[skills] list failed', err instanceof Error ? err.name : typeof err);
        }
        reply({ type: 'skills.listed', requestId: message.requestId, skills });
        return;
      }
      case 'skills.read': {
        let content: SkillContent | null = null;
        try {
          content = await this.options.skills.read(message.botId, message.name, message.file);
        } catch (err) {
          console.error('[skills] read failed', err instanceof Error ? err.name : typeof err);
        }
        reply({ type: 'skills.content', requestId: message.requestId, content });
        return;
      }
      case 'skills.propose': {
        let result: SkillInstallResult;
        try {
          result = await this.options.skills.propose(message.botId, message.name, message.body);
        } catch (err) {
          console.error('[skills] propose failed', err instanceof Error ? err.name : typeof err);
          result = { ok: false, message: 'The suggestion could not be saved.', findings: [] };
        }
        reply({ type: 'skills.proposed', requestId: message.requestId, result });
        return;
      }
      case 'trust.check': {
        let answer: TrustAnswer = 'untrusted';
        try {
          answer = await this.options.trust.check({ botId: message.botId, folder: message.folder, digest: message.digest, files: message.files });
        } catch (err) {
          // A fault is not trust.
          console.error('[trust] check failed', err instanceof Error ? err.name : typeof err);
        }
        reply({ type: 'trust.checked', requestId: message.requestId, answer });
        return;
      }
    }
  }

  /**
   * One outgoing request the host cannot be trusted to make with the secret
   * in hand. The broker decides whether it may go where it says and attaches
   * the credential; the answer streams back to the process that asked and to
   * no other.
   */
  private onBrokerFetch(message: Extract<HostControlRequest, { type: 'broker.fetch' }>): void {
    const child = this.child;
    const { requestId } = message;
    if (this.brokerFetches.has(requestId)) return;
    const controller = new AbortController();
    this.brokerFetches.set(requestId, controller);
    const send = (out: MainToHostMessage): void => {
      if (this.child === child && !controller.signal.aborted) this.post(out);
    };
    let ended = false;
    const end = (error?: string): void => {
      if (ended) return;
      ended = true;
      send({ type: 'broker.end', requestId, ...(error !== undefined ? { error } : {}) });
      if (this.brokerFetches.get(requestId) === controller) this.brokerFetches.delete(requestId);
    };
    let headSent = false;
    void this.options.broker
      .fetch(
        message,
        {
          head: (head) => {
            if (headSent || ended) return;
            headSent = true;
            send({ type: 'broker.head', requestId, ...head });
            // A refusal has no body: the stream is over.
            if (!head.ok) end();
          },
          chunk: (bytes) => {
            if (headSent && !ended) send({ type: 'broker.chunk', requestId, bytes });
          },
          end,
        },
        controller.signal,
      )
      .catch((err: unknown) => {
        // Only the name: a fault near a request could echo what it carried.
        console.error('[broker] request failed', err instanceof Error ? err.name : typeof err);
        if (!headSent) {
          headSent = true;
          send({ type: 'broker.head', requestId, ok: false, error: 'unavailable', message: 'The request could not be made.' });
        }
      })
      .finally(() => end(headSent ? undefined : 'failed'));
  }

  /**
   * The host never writes settings. When its model runner comes up main keeps
   * one provider entry for it, always on this computer: the address is built
   * here from the port, so the host cannot point the entry anywhere else.
   */
  private async onRuntimeProvider(message: Extract<HostControlRequest, { type: 'runtime.provider' }>): Promise<void> {
    // Decided on the settings as they are when this write's turn comes, so a save made at the same moment holds.
    const change = (settings: Settings): Settings | null => {
      const others = settings.providers.filter((p) => p.id !== MANAGED_PROVIDER_ID);
      if ('remove' in message) return others.length === settings.providers.length ? null : { ...settings, providers: others };
      const existing = settings.providers.find((p) => p.id === MANAGED_PROVIDER_ID);
      const entry = ProviderConfig.parse({
        id: MANAGED_PROVIDER_ID,
        label: 'Built-in model runner',
        adapter: 'openai-chat',
        baseUrl: `http://127.0.0.1:${message.port}/v1`,
        auth: 'none',
        local: true,
        preset: 'llamacpp',
        compat: { supportsUsageInStreaming: true, reasoningField: 'reasoning_content' },
        location: 'this-pc',
        managed: true,
        // What one conversation can really use: the loaded window divided over the slots.
        contextOverrides: { [message.model]: message.perSlotContext },
        ...(existing?.learned !== undefined ? { learned: existing.learned } : {}),
      });
      if (existing !== undefined && JSON.stringify(existing) === JSON.stringify(entry)) return null;
      return { ...settings, providers: [...others, entry] };
    };
    // Nothing to change as things stand: nothing is written, as before.
    if (change(this.options.store.get()) === null) return;
    await this.options.store.update((settings) => change(settings) ?? settings);
  }

  /**
   * Answers one request for a secret. The value is first resolved under the
   * usual rules for its scope. Then: a request made `via: 'broker'` gets a
   * handle for it, never the value; any other request gets the value only
   * while the broker still allows that kind to leave the main process raw.
   */
  private async resolveSecret(message: SecretResolveRequest): Promise<{ value: string | null; reason?: SecretRefusal }> {
    const settings = this.options.store.get();
    const resolved = await this.lookUpSecret(message, settings);
    if (resolved.value === null) return resolved;
    try {
      if (message.via === 'broker') return { value: this.options.broker.wrap(message, resolved.value, settings) };
      // The token of a sign-in is never released as itself, whatever is switched on or off elsewhere.
      if (this.isSignInToken(message, settings)) return { value: null, reason: 'not-granted' };
      if (!this.options.broker.rawReleaseAllowed(message, settings)) return { value: null, reason: 'not-granted' };
    } catch (err) {
      // A fault in the broker releases nothing.
      console.error('[broker] could not answer for a secret', err instanceof Error ? err.name : typeof err);
      return { value: null };
    }
    return resolved;
  }

  private async lookUpSecret(message: SecretResolveRequest, settings: ReturnType<SettingsStore['get']>): Promise<{ value: string | null; reason?: SecretRefusal }> {
    try {
      if (message.scope === 'mailbox') {
        // Released for one use, and for a bot only when the owner granted that bot that use of that mailbox.
        const { value, reason } = await this.options.mailboxSecrets.resolve(
          { mailboxId: message.mailboxId, use: message.use, ...(message.botId !== undefined ? { botId: message.botId } : {}), ...(message.fresh === true ? { fresh: true } : {}) },
          settings,
        );
        return { value: value === null ? null : JSON.stringify(value), ...(reason !== undefined ? { reason } : {}) };
      }
      if (message.scope === 'connector') {
        const { value, reason } = await this.options.connectorSecrets.resolve(message.connectorId, message.botId, settings);
        return { value: value === null ? null : JSON.stringify(value), ...(reason !== undefined ? { reason } : {}) };
      }
      if (message.scope === 'service') {
        // An add-on server the owner signed in to has no key: its current token comes from that sign-in.
        if (message.kind === 'mcp' && mcpSignsIn(settings, message.id)) return { value: await this.options.mcpAuth.accessToken(message.id) };
        // A search provider's, an add-on server's or a speech service's key, only for the origin it points at now.
        const binding = serviceBinding(settings, message.kind, message.id);
        return { value: binding === null ? null : await this.options.vault.getScopedSecret(message.kind, message.id, binding) };
      }
      if (message.scope === 'integration') {
        // A separate namespace with a fixed destination: nothing in settings,
        // which the page can write, decides whether or where this is released.
        const id = IntegrationId.safeParse(message.key);
        return { value: id.success ? await this.options.vault.getIntegrationSecret(id.data) : null };
      }
      if (message.scope === 'bot') {
        // Released only for this bot and this origin, and only while the bot's definition lists it.
        return { value: await this.options.botSecrets.resolve(message.botId, message.name, message.origin, settings) };
      }
      if (!SecretKey.safeParse(message.key).success) return { value: null };
      const provider = settings.providers.find((p) => p.id === message.key);
      if (provider === undefined) return { value: null };
      if (provider.signIn !== undefined) {
        // Used through a sign-in: no vault key is ever read for it. The token is released only while the entry
        // still points at the sign-in's own API address (settings are writable by the page).
        const route = providerSignInRoute(settings, provider);
        return { value: route === null ? null : await this.options.signIn.accessToken(route) };
      }
      const keyId = message.keyId ?? provider.id;
      // Only this provider's own credentials, and only for the endpoint they
      // were saved for: settings are writable by the page.
      if (!SecretKey.safeParse(keyId).success || !isProviderKey(provider, keyId)) return { value: null };
      const binding = secretBinding(provider);
      return { value: binding === null ? null : await this.options.vault.getSecret(keyId, binding) };
    } catch (err) {
      // Only the error name: the message could in principle echo key material.
      console.error('[agent-host] secret lookup failed', err instanceof Error ? err.name : typeof err);
      return { value: null, ...(message.scope === 'mailbox' || message.scope === 'connector' ? { reason: 'vault' as const } : {}) };
    }
  }

  /** Whether a request is for the token of a sign-in (a model provider's, an add-on server's, or the ones for Google Sheets and QuickBooks). */
  private isSignInToken(message: SecretResolveRequest, settings: ReturnType<SettingsStore['get']>): boolean {
    if (message.scope === 'service') return message.kind === 'mcp' && mcpSignsIn(settings, message.id);
    // Google's token opens every spreadsheet of the account. What holds it to the owner's list is the broker, so it never goes anywhere else.
    // Intuit's covers changing the books as well as reading them, and what holds it to reading is the broker too.
    if (message.scope === 'connector') return ['google-sheets', 'quickbooks'].includes(settings.connectors.find((entry) => entry.id === message.connectorId)?.kind ?? '');
    if (message.scope !== undefined && message.scope !== 'provider') return false;
    return settings.providers.find((p) => p.id === message.key)?.signIn !== undefined;
  }

  /** The host never writes settings, and can end this one choice of the owner's, never make it. The host itself has stopped already. */
  private async onMeaningPassedOn(model: ModelRef): Promise<void> {
    if (this.options.store.get().roles.memory !== model) return;
    await this.options.store.update((settings) => {
      if (settings.roles.memory !== model) return settings;
      const { memory: _ended, ...roles } = settings.roles;
      return { ...settings, roles };
    });
  }

  /** The host never writes settings. What it learned about a model's server is merged in here. */
  private async onLearned(message: Extract<HostControlRequest, { type: 'compat.learned' }>): Promise<void> {
    if (!this.options.store.get().providers.some((p) => p.id === message.providerId)) return;
    await this.options.store.update((settings) => {
      const provider = settings.providers.find((p) => p.id === message.providerId);
      if (provider === undefined) return settings;
      const learned = { ...(provider.learned ?? {}) };
      learned[message.modelId] = mergeLearned(learned[message.modelId], message.learned);
      const names = Object.keys(learned);
      for (const name of names.slice(0, Math.max(0, names.length - MAX_LEARNED_MODELS))) delete learned[name];
      return { ...settings, providers: settings.providers.map((p) => (p.id === provider.id ? { ...p, learned } : p)) };
    });
  }

  private post(message: MainToHostMessage): void {
    if (this.child === null) return;
    this.options.onPostToHost?.(message);
    this.child.postMessage(message);
  }

  private rejectAll(err: Error, sentOnly: boolean): void {
    for (const [id, entry] of this.pending) {
      // Calls still waiting for `ready` survive a crash: the restarted host
      // can serve them, and their own timeout bounds the wait.
      if (sentOnly && !entry.sent) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }
}
