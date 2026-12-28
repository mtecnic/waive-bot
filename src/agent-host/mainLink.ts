import { ApprovalDecision } from '../shared/approvals';
import type { ApprovalRequestInput, ApprovalToken } from '../shared/approvals';
import { PARSER_LIMITS } from '../shared/attachments';
import type { ParserJob, ParserReply } from '../shared/attachments';
import { ConnectorCredential } from '../shared/connectors';
import { MailboxCredential } from '../shared/mail';
import type { MailUse } from '../shared/mail';
import type { AuditInput } from '../shared/audit';
import { SandboxPolicy } from '../shared/sandbox';
import { Settings } from '../shared/settings';
import type { LearnedCompat, ModelRef } from '../shared/settings';
import { BROKER_ERROR_KINDS } from '../shared/broker';
import type { BrowserCommand, BrowserResult } from '../shared/browser';
import { DESKTOP_MAX_ELEMENTS } from '../shared/desktop';
import type { DesktopCommand, DesktopElement, DesktopRefusal, DesktopResult } from '../shared/desktop';
import type { HardwareInfo } from '../shared/runtime';
import type { SkillContent, SkillIndexEntry, SkillInstallResult } from '../shared/skills';
import type { TrustAnswer } from '../shared/trust';
import { DiscordApprovalVerdict } from '../shared/discordApprovals';
import type { DiscordApprovalPress } from '../shared/discordApprovals';
import type { TelegramApprovalPress } from '../shared/telegramDm';
import { ApprovalResolved, HostRpcCall, HostTestOverrides } from '../shared/ipc';
import type {
  BrokerFetchRequest,
  BrokerHead,
  HostControlRequest,
  HostControlResponse,
  HostEvent,
  HostRpcRequest,
  HostRpcResult,
  HostToMainMessage,
  IntegrationId,
  PreparedImage,
  SecretRefusal,
  ServiceSecretKind,
} from '../shared/ipc';

/** A credential main released for one use, or the reason it released nothing. */
export type ScopedSecretReply<T> = { ok: true; value: T } | { ok: false; reason: SecretRefusal };

/** The parser has its own wall clock in main; this only bounds a main process that never answers. */
const PARSER_REPLY_TIMEOUT_MS = PARSER_LIMITS.wallMs + 15_000;
const IMAGE_REPLY_TIMEOUT_MS = 30_000;
const SECRET_REFUSALS: readonly SecretRefusal[] = ['needs-sign-in', 'not-granted', 'unknown', 'vault', 'not-answering'];
/** A page load has its own time limit in main; this only bounds a main process that never answers. */
const BROWSER_REPLY_TIMEOUT_MS = 75_000;
const BROWSER_REFUSALS: readonly string[] = ['not-allowed', 'needs-approval', 'blocked-address', 'load-failed', 'http-error', 'unavailable', 'no-page'];
const TRUST_ANSWERS: readonly TrustAnswer[] = ['trusted', 'untrusted', 'changed'];
/** An action waits for nothing in main (it was approved before it was sent); this only bounds a main process that never answers. */
const DESKTOP_REPLY_TIMEOUT_MS = 45_000;
const DESKTOP_REFUSALS: readonly DesktopRefusal[] = ['unavailable', 'off', 'not-allowed', 'needs-approval', 'no-such-app', 'no-such-element', 'never-control', 'own-window', 'password-field', 'stale', 'failed'];
/** Main's own check opens a window with a ten-second limit. */
const BROWSER_CHECK_TIMEOUT_MS = 20_000;
/** How long main has to answer the start of a brokered request when the caller set no limit of its own. */
const BROKER_HEAD_TIMEOUT_MS = 120_000;

/** What a brokered request is made of. The host names where and what; main attaches the credential. */
export type BrokerFetchInit = Omit<BrokerFetchRequest, 'type' | 'requestId'>;

/** The answer to a brokered request: its start, then the body as it arrives. */
export interface BrokerFetchReply {
  head: BrokerHead;
  /** Ends when the body does; throws when the transfer broke or was aborted. Empty for a refused request. */
  body: AsyncIterable<Uint8Array>;
  /** Tells main to stop and ends `body`. Safe to call at any time, more than once. */
  abort(): void;
}

/** One brokered request in flight: its own queue, outside the one-reply `pending` map. */
interface BrokerStream {
  head: ((head: BrokerHead) => void) | null;
  chunks: Uint8Array[];
  ended: boolean;
  error: string | undefined;
  wake: (() => void) | null;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Structural view of Electron's MessagePortMain. Declared here so the host's
 * logic can be exercised with plain fakes and does not import Electron.
 */
export interface ClientPort {
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  postMessage(message: unknown): void;
  start(): void;
  close(): void;
}

/** Structural view of `process.parentPort` in a utilityProcess. */
export interface ParentPortLike {
  on(event: 'message', listener: (event: { data: unknown; ports: ClientPort[] }) => void): unknown;
  postMessage(message: unknown): void;
}

export interface MainLinkHandlers {
  onInit(init: { userDataDir: string; settings: Settings; testOverrides: HostTestOverrides; windowsHelperPath?: string; appVersion?: string; ollamaModelsDir?: string }): void;
  onSettingsChanged(settings: Settings): void;
  onClientPort(port: ClientPort): void;
  /** Resolves with a structured-cloneable value; a rejection is reported to main as ok:false. */
  onRpc(request: HostRpcRequest): Promise<unknown>;
  /** The app is closing. Resolves once running work has been stopped and saved. */
  onShutdown?(): Promise<void>;
  /** The owner answered a queued request whose action the host carries out later. Grants nothing by itself. */
  onApprovalResolved?(event: ApprovalResolved): void;
}

export interface MainLinkOptions {
  /** How long to wait for main to answer a control request. */
  controlTimeoutMs?: number;
  log?: (message: string, err?: unknown) => void;
  /** Ends the process once a shutdown has been carried out. Absent under test, where there is no process to end. */
  exit?: () => void;
}

export const DEFAULT_CONTROL_TIMEOUT_MS = 10_000;

interface Pending {
  expect: HostControlResponse['type'];
  resolve(response: HostControlResponse): void;
  reject(err: Error): void;
  /** Absent for requests that wait on a person and so have no time limit. */
  timer?: ReturnType<typeof setTimeout>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readableError(err: unknown): string {
  if (err instanceof Error && err.message !== '') return err.message;
  return typeof err === 'string' && err !== '' ? err : 'The agent host could not complete the request.';
}

/**
 * What main said about a desktop command, rebuilt field by field. Every
 * string in it came from an app on the owner's screen: it is kept as data,
 * bounded, and nothing in it is ever read as a decision.
 */
function readDesktopResult(raw: unknown): DesktopResult {
  const unreadable: DesktopResult = { ok: false, reason: 'unavailable', message: 'The answer about the app on your screen could not be read.' };
  if (!isRecord(raw)) return unreadable;
  const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.slice(0, max) : '');
  if (raw.ok === false) {
    const reason = DESKTOP_REFUSALS.find((entry) => entry === raw.reason);
    return reason === undefined || typeof raw.message !== 'string' ? unreadable : { ok: false, reason, message: raw.message.slice(0, 500) };
  }
  if (raw.ok !== true) return unreadable;
  if (Array.isArray(raw.windows)) {
    const windows = raw.windows.slice(0, 64).flatMap((entry: unknown) => (isRecord(entry) && typeof entry.appId === 'string' ? [{ appId: entry.appId.slice(0, 48), name: text(entry.name, 80), title: text(entry.title, 300) }] : []));
    return { ok: true, windows };
  }
  const snap = raw.snapshot;
  if (!isRecord(snap) || typeof snap.appId !== 'string' || !Array.isArray(snap.elements)) return unreadable;
  const elements = snap.elements.slice(0, DESKTOP_MAX_ELEMENTS).flatMap((entry: unknown): DesktopElement[] =>
    isRecord(entry) && typeof entry.n === 'number' && Number.isInteger(entry.n) && entry.n >= 1 && entry.n <= DESKTOP_MAX_ELEMENTS
      ? [{ n: entry.n, role: text(entry.role, 40), name: text(entry.name, 200), ...(typeof entry.value === 'string' ? { value: entry.value.slice(0, 2000) } : {}) }]
      : [],
  );
  const sha = typeof snap.screenshotSha256 === 'string' && /^[0-9a-f]{64}$/.test(snap.screenshotSha256) ? snap.screenshotSha256 : undefined;
  return { ok: true, snapshot: { appId: snap.appId.slice(0, 48), title: text(snap.title, 300), elements, truncated: snap.truncated === true, ...(sha !== undefined ? { screenshotSha256: sha } : {}) } };
}

/** Typed wrapper over the parent port implementing the host side of shared/ipc.ts. */
export class MainLink {
  private readonly pending = new Map<string, Pending>();
  private readonly timeoutMs: number;
  private readonly log: (message: string, err?: unknown) => void;
  private readonly exit: (() => void) | undefined;
  private nextId = 1;
  private started = false;
  /** Brokered requests in flight, by request id. Each receives many messages, so they are not in `pending`. */
  private readonly brokerStreams = new Map<string, BrokerStream>();
  /** Approval requests in flight whose asker wants to hear when one starts waiting for a person, by request id. */
  private readonly approvalWaiting = new Map<string, (approvalId: string) => void>();

  constructor(
    private readonly port: ParentPortLike,
    private readonly handlers: MainLinkHandlers,
    options: MainLinkOptions = {},
  ) {
    this.timeoutMs = options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.log = options.log ?? (() => undefined);
    this.exit = options.exit;
  }

  /** Attaches the listener, then announces readiness; main queues its traffic until then. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.port.on('message', (event) => {
      try {
        this.onMessage(event.data, event.ports);
      } catch (err) {
        // One malformed message must not take the control channel down.
        this.log('failed to handle a message from main', err);
      }
    });
    this.post({ type: 'ready' });
  }

  /**
   * Asks main's vault for a provider's secret. Null means nothing usable is
   * stored. `keyId` picks one of the provider's credentials (its own id or
   * one of its extra keys); main refuses any other.
   */
  async resolveSecret(key: string, keyId?: string, options?: { via?: 'broker' }): Promise<string | null> {
    const response = await this.request(
      (requestId) => ({ type: 'secret.resolve', requestId, key, ...(keyId !== undefined ? { keyId } : {}), ...(options?.via !== undefined ? { via: options.via } : {}) }),
      'secret.resolved',
    );
    return response.type === 'secret.resolved' ? response.value : null;
  }

  /**
   * Asks main for one of a bot's secrets, for one https origin. Main releases
   * it only when the bot's definition lists that name for that origin and the
   * value was saved for it. The caller uses it for one request and drops it.
   */
  async resolveBotSecret(botId: string, name: string, origin: string, options?: { via?: 'broker' }): Promise<string | null> {
    const response = await this.request(
      (requestId) => ({ type: 'secret.resolve', requestId, scope: 'bot', botId, name, origin, ...(options?.via !== undefined ? { via: options.via } : {}) }),
      'secret.resolved',
    );
    return response.type === 'secret.resolved' ? response.value : null;
  }

  /**
   * Asks the main process whether an action may go ahead. There is no time
   * limit on this side: the request waits in the inbox for a person. Aborting
   * `signal` withdraws it and resolves `cancelled`. An answer main could not
   * give, or one that does not parse, is a policy denial, never an approval.
   *
   * `onWaiting` is called, at most once, when main says the request is now
   * waiting for a person, with the id it waits under. It is for what the
   * conversation shows meanwhile; it is never an answer.
   *
   * `recall` withdraws the request as well, but waits for what main says: `cancelled`
   * when it was still open, and the answer itself when one had been given by then.
   */
  requestApproval(input: ApprovalRequestInput, signal: AbortSignal, onWaiting?: (approvalId: string) => void, recall?: AbortSignal): Promise<ApprovalDecision> {
    if (signal.aborted) return Promise.resolve({ outcome: 'cancelled' });
    let approvalRequestId = '';
    const answered = this.request(
      (requestId) => {
        approvalRequestId = requestId;
        // Registered before the request leaves, so the notice cannot arrive first.
        if (onWaiting !== undefined) this.approvalWaiting.set(requestId, onWaiting);
        return { type: 'approval.request', requestId, input };
      },
      'approval.decided',
      null,
    )
      .then(
        (response): ApprovalDecision =>
          response.type === 'approval.decided'
            ? response.decision
            : { outcome: 'denied', by: 'policy', reasonCode: 'no-answer' },
        (): ApprovalDecision => ({ outcome: 'denied', by: 'policy', reasonCode: 'no-answer' }),
      )
      .finally(() => this.approvalWaiting.delete(approvalRequestId));
    const withdraw = (): void => {
      try {
        this.post({ type: 'approval.cancel', approvalRequestId });
      } catch (err) {
        this.log('failed to withdraw an approval request', err);
      }
    };
    return new Promise<ApprovalDecision>((resolve) => {
      const onAbort = (): void => {
        const entry = this.pending.get(approvalRequestId);
        this.pending.delete(approvalRequestId);
        this.approvalWaiting.delete(approvalRequestId);
        // Settles the waiting request so nothing is left hanging on it.
        entry?.reject(new Error('cancelled'));
        withdraw();
        resolve({ outcome: 'cancelled' });
      };
      signal.addEventListener('abort', onAbort, { once: true });
      // The request stays open on this side: main answers every request, and its answer may be on its way.
      recall?.addEventListener('abort', withdraw, { once: true });
      void answered.then((decision) => {
        signal.removeEventListener('abort', onAbort);
        recall?.removeEventListener('abort', withdraw);
        resolve(decision);
      });
    });
  }

  /**
   * Presents an approval back to the process that issued it, with the exact
   * payload about to be acted on. True only when main says so: no answer, a
   * late answer or a fault is a refusal. Main accepts each approval once.
   */
  async redeemApproval(token: ApprovalToken, payload: unknown): Promise<boolean> {
    try {
      const response = await this.request((requestId) => ({ type: 'approval.redeem', requestId, token, payload }), 'approval.redeemed');
      return response.type === 'approval.redeemed' && response.ok === true;
    } catch {
      return false;
    }
  }

  /** Withdraws everything a run still has waiting in the inbox. Never throws. */
  cancelApprovalsForRun(runId: string): void {
    try {
      this.post({ type: 'approval.cancelRun', runId });
    } catch (err) {
      this.log('failed to withdraw approval requests', err);
    }
  }

  /** Adds a line to main's audit log; resolves with its sequence number. */
  async appendAudit(entry: AuditInput): Promise<number> {
    const response = await this.request((requestId) => ({ type: 'audit.append', requestId, entry }), 'audit.appended');
    if (response.type !== 'audit.appended') throw new Error('Unexpected reply to audit request');
    return response.seq;
  }

  /** The containment rules for a bot, as main resolved them. Null when the bot does not exist. */
  async sandboxPolicy(botId: string, opts?: { worktreeId?: string; look?: true }): Promise<SandboxPolicy | null> {
    // With a worktree id main answers with the rules moved onto that review copy, or with nothing when there is no
    // such copy under the bot's own folder. The host names an id only; it cannot name a path.
    const response = await this.request((requestId) => ({ type: 'policy.sandbox', requestId, botId, ...(opts?.worktreeId !== undefined ? { worktreeId: opts.worktreeId } : {}), ...(opts?.look === true ? { look: true as const } : {}) }), 'policy.sandbox');
    return response.type === 'policy.sandbox' ? response.policy : null;
  }

  /**
   * One step for the desktop driver, which only main owns. Never rejects: no
   * answer, or one that does not read as a result, is 'unavailable'.
   */
  async desktopCommand(botId: string, command: DesktopCommand): Promise<DesktopResult> {
    try {
      const response = await this.request((requestId) => ({ type: 'desktop.command', requestId, botId, command }), 'desktop.result', DESKTOP_REPLY_TIMEOUT_MS);
      if (response.type === 'desktop.result') return response.result;
    } catch {
      /* answered below */
    }
    return { ok: false, reason: 'unavailable', message: 'The app on your screen could not be reached. Try again in a moment.' };
  }

  /** Asks main to check that a bot's browser window can be made and read. Never rejects: no answer is a failed check. */
  async browserSelfCheck(): Promise<{ ok: boolean; reason?: string }> {
    try {
      const response = await this.request((requestId) => ({ type: 'browser.selfCheck', requestId }), 'browser.checked', BROWSER_CHECK_TIMEOUT_MS);
      if (response.type === 'browser.checked') return { ok: response.ok, ...(response.reason !== undefined ? { reason: response.reason } : {}) };
    } catch {
      /* answered below */
    }
    return { ok: false, reason: 'The check of the browser was not answered.' };
  }

  /**
   * Reports a pressed button under one of the bot's approval messages on Discord. Main decides what it means;
   * the answer says only what to tell the presser. Never rejects: no answer, or one that does not read as a
   * verdict, is "say nothing", and the press has changed nothing.
   */
  async discordApprovalPress(press: DiscordApprovalPress): Promise<DiscordApprovalVerdict> {
    try {
      const response = await this.request((requestId) => ({ type: 'discord.approvalPress', requestId, press }), 'discord.approvalPressed');
      if (response.type === 'discord.approvalPressed') return response.verdict;
    } catch {
      /* answered below */
    }
    return 'ignored';
  }

  /** The same for a button in the owner's private chat with the bot on Telegram. */
  async telegramApprovalPress(press: TelegramApprovalPress): Promise<DiscordApprovalVerdict> {
    try {
      const response = await this.request((requestId) => ({ type: 'telegram.approvalPress', requestId, press }), 'telegram.approvalPressed');
      if (response.type === 'telegram.approvalPressed') return response.verdict;
    } catch {
      /* answered below */
    }
    return 'ignored';
  }

  /**
   * Tells main, at once, that what the command runner can do has become another answer. Posted in the same
   * moment the host itself switches, so main hears of it before any request that follows. Never throws.
   */
  reportRunnerChanged(): void {
    try {
      this.post({ type: 'exec.changed' });
    } catch (err) {
      this.log('failed to report that the command runner changed', err);
    }
  }

  /** Tells main that the model chosen for finding memory by meaning no longer runs where the owner was told; main takes it out of the settings. Never throws. */
  meaningPassedOn(model: ModelRef): void {
    try {
      this.post({ type: 'meaning.passedOn', model });
    } catch (err) {
      this.log('failed to report that a model is passed on', err);
    }
  }

  /** Tells main what a server's refusal taught about a model; main stores it. Never throws. */
  reportLearned(providerId: string, modelId: string, learned: LearnedCompat): void {
    try {
      this.post({ type: 'compat.learned', providerId, modelId, learned });
    } catch (err) {
      this.log('failed to report a learned setting', err);
    }
  }

  /**
   * Asks main for an integration's secret (a messaging platform's token). A
   * separate scope from provider keys: neither request can return the
   * other's secret. With `via: 'broker'` the answer is a handle that only
   * means something on a request main makes to that platform.
   */
  async resolveIntegrationSecret(id: IntegrationId, options?: { via?: 'broker' }): Promise<string | null> {
    const response = await this.request(
      (requestId) => ({ type: 'secret.resolve', requestId, key: id, scope: 'integration', ...(options?.via !== undefined ? { via: options.via } : {}) }),
      'secret.resolved',
    );
    return response.type === 'secret.resolved' ? response.value : null;
  }

  /** Asks main for the key of a search provider or of an add-on server reached over the network. */
  async resolveServiceSecret(kind: ServiceSecretKind, id: string, options?: { via?: 'broker' }): Promise<string | null> {
    try {
      const response = await this.request(
        (requestId) => ({ type: 'secret.resolve', requestId, scope: 'service', kind, id, ...(options?.via !== undefined ? { via: options.via } : {}) }),
        'secret.resolved',
      );
      return response.type === 'secret.resolved' ? response.value : null;
    } catch {
      return null;
    }
  }

  /**
   * One step for a bot's browser window, which only main owns. Never
   * rejects: no answer, or one that does not read as a result, is
   * 'unavailable'.
   */
  async browserCommand(botId: string, command: BrowserCommand): Promise<BrowserResult> {
    try {
      const response = await this.request((requestId) => ({ type: 'browser.command', requestId, botId, command }), 'browser.result', BROWSER_REPLY_TIMEOUT_MS);
      if (response.type === 'browser.result') return response.result;
    } catch {
      /* answered below */
    }
    return { ok: false, reason: 'unavailable', message: 'The browser did not answer. Try again in a moment.' };
  }

  /** The skills main says are reviewed and switched on for a bot. Empty when it does not answer. */
  async skillsList(botId: string): Promise<SkillIndexEntry[]> {
    try {
      const response = await this.request((requestId) => ({ type: 'skills.list', requestId, botId }), 'skills.listed');
      return response.type === 'skills.listed' ? response.skills : [];
    } catch {
      return [];
    }
  }

  /** The text of one of a bot's skills, or of one other file in it. Null when main does not release it. */
  async skillsRead(botId: string, name: string, file?: string): Promise<SkillContent | null> {
    try {
      const response = await this.request((requestId) => ({ type: 'skills.read', requestId, botId, name, ...(file !== undefined ? { file } : {}) }), 'skills.content');
      return response.type === 'skills.content' ? response.content : null;
    } catch {
      return null;
    }
  }

  /** Hands a bot's suggestion for a skill to main, where it waits for the owner. Never rejects. */
  async skillsPropose(botId: string, name: string, body: string): Promise<SkillInstallResult> {
    try {
      const response = await this.request((requestId) => ({ type: 'skills.propose', requestId, botId, name, body }), 'skills.proposed');
      if (response.type === 'skills.proposed') return response.result;
    } catch {
      /* answered below */
    }
    return { ok: false, message: 'The suggestion could not be saved.', findings: [] };
  }

  /**
   * Asks main whether the owner trusted this folder with exactly these files.
   * Anything but a clear 'trusted' is not trust: no answer reads 'untrusted'.
   */
  async trustCheck(botId: string, folder: string, digest: string, files: string[]): Promise<TrustAnswer> {
    try {
      const response = await this.request((requestId) => ({ type: 'trust.check', requestId, botId, folder, digest, files }), 'trust.checked');
      if (response.type === 'trust.checked') return response.answer;
    } catch {
      /* answered below */
    }
    return 'untrusted';
  }

  /** The containment rules for an add-on server, as main resolved them. Null means it must not be started. */
  async servicePolicy(kind: 'mcp', id: string): Promise<SandboxPolicy | null> {
    try {
      const response = await this.request((requestId) => ({ type: 'policy.service', requestId, kind, id }), 'policy.service');
      return response.type === 'policy.service' ? response.policy : null;
    } catch {
      return null;
    }
  }

  /** The places nothing is opened in for a bot (src/main/policy/protectedPaths.ts). Null when main did not say: then nothing that depends on them is opened. */
  async protectedPlaces(): Promise<string[] | null> {
    try {
      const response = await this.request((requestId) => ({ type: 'policy.protected', requestId }), 'policy.protected');
      return response.type === 'policy.protected' ? response.paths : null;
    } catch {
      return null;
    }
  }

  /**
   * The certificate authorities of this computer's own store, as main read them (Windows only). Empty when main
   * cannot say. What comes back is checked by the caller: each entry has to parse as a certificate.
   */
  async trustRoots(): Promise<string[]> {
    try {
      const response = await this.request((requestId) => ({ type: 'system.trustRoots', requestId }), 'system.trustRoots', 30_000);
      return response.type === 'system.trustRoots' ? response.roots : [];
    } catch {
      return [];
    }
  }

  /** What this computer has, as main read it. Null when it cannot say. */
  async hardware(): Promise<HardwareInfo | null> {
    try {
      const response = await this.request((requestId) => ({ type: 'system.hardware', requestId }), 'system.hardware');
      return response.type === 'system.hardware' ? response.hardware : null;
    } catch {
      return null;
    }
  }

  /** Tells main that the managed runner is up (or gone); main keeps the one provider entry for it. Never throws. */
  reportRuntimeProvider(info: { port: number; model: string; perSlotContext: number } | { remove: true }): void {
    try {
      this.post('remove' in info ? { type: 'runtime.provider', remove: true } : { type: 'runtime.provider', port: info.port, model: info.model, perSlotContext: info.perSlotContext });
    } catch (err) {
      this.log('failed to report the model runner', err);
    }
  }

  /**
   * Has main make one outgoing request. Any broker handle in it is swapped
   * for its secret by main, and only on a request to that secret's own
   * destination. Resolves when the answer starts (or was refused); the body
   * then arrives through `body`. Never rejects: a failure is a head with
   * `ok: false`. Several requests may be in flight at once; each has its own
   * stream. `signal` stops the request at any point, before or after the
   * answer has started.
   */
  brokerFetch(init: BrokerFetchInit, signal?: AbortSignal): Promise<BrokerFetchReply> {
    const requestId = `host-${this.nextId++}`;
    const stream: BrokerStream = { head: null, chunks: [], ended: false, error: undefined, wake: null, timer: undefined };
    const finish = (error?: string): void => {
      if (stream.ended) return;
      stream.ended = true;
      stream.error = error;
      this.brokerStreams.delete(requestId);
      stream.wake?.();
    };
    const abort = (): void => {
      if (stream.ended) return;
      finish('aborted');
      try {
        this.post({ type: 'broker.abort', fetchId: requestId });
      } catch (err) {
        this.log('failed to stop a brokered request', err);
      }
    };
    const body: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<Uint8Array>> => {
          for (;;) {
            const chunk = stream.chunks.shift();
            if (chunk !== undefined) return { done: false, value: chunk };
            if (stream.ended) {
              if (stream.error !== undefined) throw new Error(stream.error === 'aborted' ? 'The request was stopped.' : 'The connection was lost before the answer was complete.');
              return { done: true, value: undefined };
            }
            await new Promise<void>((resolve) => {
              stream.wake = resolve;
            });
            stream.wake = null;
          }
        },
        // A reader that stops early (a `break`) stops the transfer too.
        return: (): Promise<IteratorResult<Uint8Array>> => {
          abort();
          return Promise.resolve({ done: true, value: undefined });
        },
      }),
    };
    return new Promise<BrokerFetchReply>((resolve) => {
      const refuse = (head: BrokerHead): void => {
        if (stream.timer !== undefined) clearTimeout(stream.timer);
        stream.head = null;
        finish();
        resolve({ head, body, abort });
      };
      stream.head = (head) => {
        if (stream.timer !== undefined) clearTimeout(stream.timer);
        stream.head = null;
        if (!head.ok) finish();
        resolve({ head, body, abort });
      };
      stream.timer = setTimeout(() => {
        if (stream.head === null) return;
        try {
          this.post({ type: 'broker.abort', fetchId: requestId });
        } catch {
          /* nothing to stop */
        }
        refuse({ ok: false, error: 'timeout', message: 'The request was not answered in time.' });
      }, (init.timeoutMs ?? BROKER_HEAD_TIMEOUT_MS) + this.timeoutMs);
      if (signal?.aborted === true) {
        refuse({ ok: false, error: 'aborted', message: 'The request was stopped.' });
        return;
      }
      signal?.addEventListener(
        'abort',
        () => {
          if (stream.head === null) {
            abort();
            return;
          }
          try {
            this.post({ type: 'broker.abort', fetchId: requestId });
          } catch {
            /* nothing to stop */
          }
          refuse({ ok: false, error: 'aborted', message: 'The request was stopped.' });
        },
        { once: true },
      );
      this.brokerStreams.set(requestId, stream);
      try {
        this.post({ type: 'broker.fetch', requestId, ...init });
      } catch (err) {
        this.log('failed to send a brokered request', err);
        refuse({ ok: false, error: 'unavailable', message: 'The request could not be handed over.' });
      }
    });
  }

  /** Routes one message of a brokered answer to its stream. Anything out of order or for an unknown request is dropped. */
  private onBrokerMessage(raw: Record<string, unknown>): void {
    if (typeof raw.requestId !== 'string') return;
    const stream = this.brokerStreams.get(raw.requestId);
    if (stream === undefined || stream.ended) return;
    if (raw.type === 'broker.head') {
      if (stream.head === null) return;
      if (raw.ok === true && typeof raw.status === 'number' && Number.isInteger(raw.status) && isRecord(raw.headers)) {
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(raw.headers)) if (typeof value === 'string') headers[name.toLowerCase()] = value;
        stream.head({ ok: true, status: raw.status, statusText: typeof raw.statusText === 'string' ? raw.statusText.slice(0, 200) : '', headers });
        return;
      }
      const kind = BROKER_ERROR_KINDS.find((entry) => entry === raw.error) ?? 'unavailable';
      stream.head({ ok: false, error: kind, message: typeof raw.message === 'string' ? raw.message.slice(0, 500) : 'The request could not be made.' });
      return;
    }
    // A body before its head would be an answer to nothing.
    if (stream.head !== null) return;
    if (raw.type === 'broker.chunk') {
      if (!(raw.bytes instanceof Uint8Array)) return;
      stream.chunks.push(raw.bytes);
      stream.wake?.();
      return;
    }
    stream.ended = true;
    stream.error = typeof raw.error === 'string' && raw.error !== '' ? raw.error.slice(0, 200) : undefined;
    this.brokerStreams.delete(raw.requestId);
    stream.wake?.();
  }

  /**
   * Asks main for a mailbox's credential, for one use. Main checks the
   * mailbox and, where a bot is named, that bot's grant for exactly this use.
   * An answer that does not parse is no credential.
   */
  async resolveMailboxSecret(mailboxId: string, botId: string | undefined, use: MailUse, fresh?: boolean, options?: { via?: 'broker' }): Promise<ScopedSecretReply<MailboxCredential>> {
    return this.scopedSecret(
      (requestId) => ({ type: 'secret.resolve', requestId, scope: 'mailbox', mailboxId, use, ...(botId !== undefined ? { botId } : {}), ...(fresh === true ? { fresh: true } : {}), ...(options?.via !== undefined ? { via: options.via } : {}) }),
      (raw) => MailboxCredential.safeParse(raw),
    );
  }

  /** Asks main for one bot's credential for one connector. */
  async resolveConnectorSecret(connectorId: string, botId: string, options?: { via?: 'broker' }): Promise<ScopedSecretReply<ConnectorCredential>> {
    return this.scopedSecret(
      (requestId) => ({ type: 'secret.resolve', requestId, scope: 'connector', connectorId, botId, ...(options?.via !== undefined ? { via: options.via } : {}) }),
      (raw) => ConnectorCredential.safeParse(raw),
    );
  }

  private async scopedSecret<T>(
    build: (requestId: string) => HostControlRequest,
    parse: (raw: unknown) => { success: true; data: T } | { success: false },
  ): Promise<ScopedSecretReply<T>> {
    let response: HostControlResponse;
    try {
      response = await this.request(build, 'secret.resolved');
    } catch {
      return { ok: false, reason: 'unknown' };
    }
    if (response.type !== 'secret.resolved' || response.value === null) {
      return { ok: false, reason: response.type === 'secret.resolved' ? (response.reason ?? 'unknown') : 'unknown' };
    }
    try {
      const parsed = parse(JSON.parse(response.value));
      return parsed.success ? { ok: true, value: parsed.data } : { ok: false, reason: 'unknown' };
    } catch {
      return { ok: false, reason: 'unknown' };
    }
  }

  /**
   * Runs one job in the isolated parser, which only main can start. The
   * bytes are already in quarantine under `job.sha256`. Never rejects: no
   * answer is that file's failure.
   */
  async runParser(job: ParserJob): Promise<ParserReply> {
    try {
      const response = await this.request((requestId) => ({ type: 'parser.run', requestId, job }), 'parser.done', PARSER_REPLY_TIMEOUT_MS);
      if (response.type === 'parser.done') return response.reply;
    } catch {
      /* answered below */
    }
    return { ok: false, reason: 'unavailable', message: 'This file could not be read right now. Try again in a moment.' };
  }

  /** Asks main's image worker to check and shrink a quarantined picture. Never rejects. */
  async prepareImage(sha256: string, opts: { maxEdge: number; maxBytes: number }): Promise<PreparedImage> {
    try {
      const response = await this.request(
        (requestId) => ({ type: 'image.prepare', requestId, sha256, maxEdge: opts.maxEdge, maxBytes: opts.maxBytes }),
        'image.prepared',
        IMAGE_REPLY_TIMEOUT_MS,
      );
      if (response.type === 'image.prepared') return response.result;
    } catch {
      /* answered below */
    }
    return { ok: false, reason: 'unavailable' };
  }

  /** Sends an unprompted notification to main, which forwards it to the windows. Never throws. */
  notify(event: HostEvent): void {
    try {
      this.post(event);
    } catch (err) {
      this.log('failed to post an event', err);
    }
  }

  async requestSettings(): Promise<Settings> {
    const response = await this.request((requestId) => ({ type: 'settings.snapshot', requestId }), 'settings.snapshot');
    if (response.type !== 'settings.snapshot') throw new Error('Unexpected reply to settings request');
    return response.settings;
  }

  /** `timeoutMs` null means wait for as long as it takes (a person is deciding). */
  private request(
    build: (requestId: string) => HostControlRequest,
    expect: HostControlResponse['type'],
    timeoutMs: number | null = this.timeoutMs,
  ): Promise<HostControlResponse> {
    const requestId = `host-${this.nextId++}`;
    return new Promise<HostControlResponse>((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              this.pending.delete(requestId);
              reject(new Error('The main process did not answer in time.'));
            }, timeoutMs);
      const entry: Pending = { expect, resolve, reject };
      if (timer !== undefined) entry.timer = timer;
      this.pending.set(requestId, entry);
      try {
        this.post(build(requestId));
      } catch (err) {
        if (timer !== undefined) clearTimeout(timer);
        this.pending.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private post(message: HostToMainMessage): void {
    this.port.postMessage(message);
  }

  private settle(requestId: unknown, response: HostControlResponse): void {
    if (typeof requestId !== 'string') return;
    const entry = this.pending.get(requestId);
    // Late answers (after a timeout) and answers of the wrong type are dropped.
    if (entry === undefined || entry.expect !== response.type) return;
    this.pending.delete(requestId);
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    entry.resolve(response);
  }

  private onMessage(raw: unknown, ports: ClientPort[]): void {
    if (!isRecord(raw) || typeof raw.type !== 'string') return;
    switch (raw.type) {
      case 'init': {
        const settings = Settings.safeParse(raw.settings);
        if (typeof raw.userDataDir !== 'string' || raw.userDataDir === '' || !settings.success) {
          this.log('ignored malformed init from main');
          return;
        }
        // Malformed overrides are dropped rather than failing start-up: they only exist under test.
        const overrides = HostTestOverrides.safeParse(raw.testOverrides ?? {});
        this.handlers.onInit({
          userDataDir: raw.userDataDir,
          settings: settings.data,
          testOverrides: overrides.success ? overrides.data : {},
          ...(typeof raw.windowsHelperPath === 'string' && raw.windowsHelperPath !== '' ? { windowsHelperPath: raw.windowsHelperPath } : {}),
          ...(typeof raw.appVersion === 'string' && raw.appVersion !== '' ? { appVersion: raw.appVersion.slice(0, 64) } : {}),
          ...(typeof raw.ollamaModelsDir === 'string' && raw.ollamaModelsDir !== '' ? { ollamaModelsDir: raw.ollamaModelsDir } : {}),
        });
        return;
      }
      case 'settings.changed': {
        const settings = Settings.safeParse(raw.settings);
        if (!settings.success) {
          this.log('ignored malformed settings from main');
          return;
        }
        this.handlers.onSettingsChanged(settings.data);
        return;
      }
      case 'shutdown': {
        void Promise.resolve()
          .then(() => this.handlers.onShutdown?.())
          .catch((err: unknown) => this.log('shutdown did not complete cleanly', err))
          .finally(() => this.exit?.());
        return;
      }
      case 'client.port': {
        const port = ports[0];
        if (port !== undefined) this.handlers.onClientPort(port);
        return;
      }
      case 'secret.resolved': {
        if (typeof raw.requestId !== 'string') return;
        const value = typeof raw.value === 'string' ? raw.value : null;
        const reason = SECRET_REFUSALS.find((entry) => entry === raw.reason);
        this.settle(raw.requestId, { type: 'secret.resolved', requestId: raw.requestId, value, ...(reason !== undefined ? { reason } : {}) });
        return;
      }
      case 'parser.done': {
        if (typeof raw.requestId !== 'string') return;
        // Shape only: the reply is data about a file, and every reader of it treats its text as untrusted.
        const reply = isRecord(raw.reply) && typeof raw.reply.ok === 'boolean' ? (raw.reply as unknown as ParserReply) : null;
        if (reply === null) return; // The pending request then times out, which reads as "could not be read".
        this.settle(raw.requestId, { type: 'parser.done', requestId: raw.requestId, reply });
        return;
      }
      case 'image.prepared': {
        if (typeof raw.requestId !== 'string') return;
        const result = raw.result;
        const ok =
          isRecord(result) &&
          result.ok === true &&
          typeof result.dataBase64 === 'string' &&
          (result.mediaType === 'image/png' || result.mediaType === 'image/jpeg' || result.mediaType === 'image/webp') &&
          typeof result.width === 'number' &&
          typeof result.height === 'number';
        const prepared: PreparedImage = ok
          ? (result as unknown as PreparedImage)
          : { ok: false, reason: isRecord(result) && typeof result.reason === 'string' ? result.reason.slice(0, 100) : 'failed' };
        this.settle(raw.requestId, { type: 'image.prepared', requestId: raw.requestId, result: prepared });
        return;
      }
      case 'approval.resolved': {
        const parsed = ApprovalResolved.safeParse(raw);
        if (!parsed.success) {
          this.log('ignored a malformed approval notice from main');
          return;
        }
        this.handlers.onApprovalResolved?.(parsed.data);
        return;
      }
      case 'settings.snapshot': {
        if (typeof raw.requestId !== 'string') return;
        const settings = Settings.safeParse(raw.settings);
        if (!settings.success) return; // The pending request then times out.
        this.settle(raw.requestId, { type: 'settings.snapshot', requestId: raw.requestId, settings: settings.data });
        return;
      }
      case 'approval.waiting': {
        // Only for a request that is still open and whose asker wanted to know, and only once.
        if (typeof raw.requestId !== 'string' || typeof raw.approvalId !== 'string' || raw.approvalId === '' || raw.approvalId.length > 96) return;
        const listener = this.approvalWaiting.get(raw.requestId);
        if (listener === undefined || !this.pending.has(raw.requestId)) return;
        this.approvalWaiting.delete(raw.requestId);
        try {
          listener(raw.approvalId);
        } catch (err) {
          // What the conversation shows while it waits must not be able to break the request.
          this.log('failed to note a waiting approval', err);
        }
        return;
      }
      case 'approval.decided': {
        if (typeof raw.requestId !== 'string') return;
        const parsed = ApprovalDecision.safeParse(raw.decision);
        // Anything unreadable is a refusal: the only way to an approval is a well-formed one.
        const decision: ApprovalDecision = parsed.success
          ? parsed.data
          : { outcome: 'denied', by: 'policy', reasonCode: 'malformed-decision' };
        this.settle(raw.requestId, { type: 'approval.decided', requestId: raw.requestId, decision });
        return;
      }
      case 'approval.redeemed': {
        if (typeof raw.requestId !== 'string') return;
        // Only the literal `true` is a yes.
        this.settle(raw.requestId, { type: 'approval.redeemed', requestId: raw.requestId, ok: raw.ok === true });
        return;
      }
      case 'audit.appended': {
        if (typeof raw.requestId !== 'string' || typeof raw.seq !== 'number') return;
        this.settle(raw.requestId, { type: 'audit.appended', requestId: raw.requestId, seq: raw.seq });
        return;
      }
      case 'policy.sandbox': {
        if (typeof raw.requestId !== 'string') return;
        const parsed = SandboxPolicy.nullable().safeParse(raw.policy ?? null);
        // A policy that does not parse is no policy: tools then refuse rather than run uncontained.
        const policy = parsed.success ? parsed.data : null;
        this.settle(raw.requestId, { type: 'policy.sandbox', requestId: raw.requestId, policy });
        return;
      }
      case 'broker.head':
      case 'broker.chunk':
      case 'broker.end':
        this.onBrokerMessage(raw);
        return;
      case 'browser.result': {
        if (typeof raw.requestId !== 'string') return;
        const result = raw.result;
        // Shape only: a page's text is data, and every reader of it treats it as untrusted.
        const ok = isRecord(result) && result.ok === true && isRecord(result.page) && typeof result.page.url === 'string' && typeof result.page.text === 'string';
        const refused = isRecord(result) && result.ok === false && typeof result.reason === 'string' && BROWSER_REFUSALS.includes(result.reason) && typeof result.message === 'string';
        const browser: BrowserResult = ok || refused ? (result as unknown as BrowserResult) : { ok: false, reason: 'unavailable', message: 'The browser gave an answer that could not be read.' };
        this.settle(raw.requestId, { type: 'browser.result', requestId: raw.requestId, result: browser });
        return;
      }
      case 'desktop.result': {
        if (typeof raw.requestId !== 'string') return;
        this.settle(raw.requestId, { type: 'desktop.result', requestId: raw.requestId, result: readDesktopResult(raw.result) });
        return;
      }
      case 'discord.approvalPressed':
      case 'telegram.approvalPressed': {
        if (typeof raw.requestId !== 'string') return;
        const verdict = DiscordApprovalVerdict.safeParse(raw.verdict);
        this.settle(raw.requestId, { type: raw.type, requestId: raw.requestId, verdict: verdict.success ? verdict.data : 'ignored' });
        return;
      }
      case 'browser.checked': {
        if (typeof raw.requestId !== 'string') return;
        // Only the literal `true` is a pass.
        this.settle(raw.requestId, { type: 'browser.checked', requestId: raw.requestId, ok: raw.ok === true, ...(typeof raw.reason === 'string' ? { reason: raw.reason.slice(0, 300) } : {}) });
        return;
      }
      case 'skills.listed': {
        if (typeof raw.requestId !== 'string') return;
        const skills = Array.isArray(raw.skills)
          ? raw.skills.flatMap((entry: unknown): SkillIndexEntry[] =>
              isRecord(entry) && typeof entry.name === 'string' && typeof entry.description === 'string' && typeof entry.hash === 'string'
                ? [{ name: entry.name, description: entry.description, hash: entry.hash, hasScripts: entry.hasScripts === true }]
                : [],
            )
          : [];
        this.settle(raw.requestId, { type: 'skills.listed', requestId: raw.requestId, skills });
        return;
      }
      case 'skills.content': {
        if (typeof raw.requestId !== 'string') return;
        const c = raw.content;
        const content: SkillContent | null =
          isRecord(c) && typeof c.name === 'string' && typeof c.hash === 'string' && typeof c.text === 'string' && Array.isArray(c.files)
            ? {
                name: c.name,
                hash: c.hash,
                text: c.text,
                files: c.files.flatMap((f: unknown) => (isRecord(f) && typeof f.path === 'string' && typeof f.bytes === 'number' ? [{ path: f.path, bytes: f.bytes }] : [])),
                hasScripts: c.hasScripts === true,
              }
            : null;
        this.settle(raw.requestId, { type: 'skills.content', requestId: raw.requestId, content });
        return;
      }
      case 'skills.proposed': {
        if (typeof raw.requestId !== 'string') return;
        const r = raw.result;
        const result: SkillInstallResult =
          isRecord(r) && typeof r.ok === 'boolean'
            ? { ok: r.ok, ...(typeof r.name === 'string' ? { name: r.name } : {}), ...(typeof r.message === 'string' ? { message: r.message } : {}), findings: [] }
            : { ok: false, message: 'The suggestion could not be saved.', findings: [] };
        this.settle(raw.requestId, { type: 'skills.proposed', requestId: raw.requestId, result });
        return;
      }
      case 'trust.checked': {
        if (typeof raw.requestId !== 'string') return;
        // Only the literal word is trust.
        const answer = TRUST_ANSWERS.find((entry) => entry === raw.answer) ?? 'untrusted';
        this.settle(raw.requestId, { type: 'trust.checked', requestId: raw.requestId, answer });
        return;
      }
      case 'policy.service': {
        if (typeof raw.requestId !== 'string') return;
        const parsed = SandboxPolicy.nullable().safeParse(raw.policy ?? null);
        // A policy that does not parse is no policy: the server is then not started rather than run uncontained.
        this.settle(raw.requestId, { type: 'policy.service', requestId: raw.requestId, policy: parsed.success ? parsed.data : null });
        return;
      }
      case 'policy.protected': {
        if (typeof raw.requestId !== 'string') return;
        const paths = Array.isArray(raw.paths) && raw.paths.length > 0 && raw.paths.every((entry: unknown): entry is string => typeof entry === 'string' && entry !== '') ? raw.paths : null;
        this.settle(raw.requestId, { type: 'policy.protected', requestId: raw.requestId, paths });
        return;
      }
      case 'system.trustRoots': {
        if (typeof raw.requestId !== 'string') return;
        const roots = Array.isArray(raw.roots) ? raw.roots.filter((entry: unknown): entry is string => typeof entry === 'string' && entry.length <= 64 * 1024).slice(0, 2000) : [];
        this.settle(raw.requestId, { type: 'system.trustRoots', requestId: raw.requestId, roots });
        return;
      }
      case 'system.hardware': {
        if (typeof raw.requestId !== 'string') return;
        const h = raw.hardware;
        const hardware: HardwareInfo | null =
          isRecord(h) && typeof h.platform === 'string' && typeof h.arch === 'string' && typeof h.ramBytes === 'number' && typeof h.cpuCores === 'number' && Array.isArray(h.gpus)
            ? {
                platform: h.platform,
                arch: h.arch,
                ramBytes: h.ramBytes,
                cpuCores: h.cpuCores,
                gpus: h.gpus.flatMap((g: unknown) =>
                  isRecord(g) && typeof g.vendorId === 'number' && typeof g.deviceId === 'number' ? [{ vendorId: g.vendorId, deviceId: g.deviceId, ...(typeof g.name === 'string' ? { name: g.name.slice(0, 200) } : {}) }] : [],
                ),
              }
            : null;
        this.settle(raw.requestId, { type: 'system.hardware', requestId: raw.requestId, hardware });
        return;
      }
      case 'rpc':
        if (typeof raw.requestId === 'string') void this.onRpc(raw.requestId, raw);
        return;
      default:
        return;
    }
  }

  private async onRpc(requestId: string, raw: Record<string, unknown>): Promise<void> {
    let result: HostRpcResult;
    try {
      const call = HostRpcCall.safeParse(raw);
      // No detail from the parse error: for some calls the payload is a secret.
      if (!call.success) throw new Error('Unknown agent host request.');
      const request: HostRpcRequest = { ...call.data, type: 'rpc', requestId };
      result = { type: 'rpc.result', requestId, ok: true, value: await this.handlers.onRpc(request) };
    } catch (err) {
      result = { type: 'rpc.result', requestId, ok: false, error: readableError(err) };
    }
    try {
      this.post(result);
    } catch (err) {
      // Usually a value that cannot be cloned; main still needs an answer to stop waiting.
      this.log('failed to post rpc result', err);
      if (result.ok) {
        this.post({ type: 'rpc.result', requestId, ok: false, error: 'The agent host produced a result that could not be sent.' });
      }
    }
  }
}
