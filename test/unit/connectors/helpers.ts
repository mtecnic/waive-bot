import { createHash } from 'node:crypto';
import type { AnyToolSpec, ExecutedCall, OfferCtx, SpillStore, ToolRegistry, ToolRunContext, TurnStateHandle } from '../../../src/agent-host/contracts';
import { createHttpApiHandler } from '../../../src/agent-host/connectors/http/index';
import type { HttpHandlerOptions } from '../../../src/agent-host/connectors/http/index';
import { createConnectorService } from '../../../src/agent-host/connectors/service';
import type { ConnectorServiceWithProblems } from '../../../src/agent-host/connectors/service';
import type { ConnectorDeps, ConnectorKindHandler, TunnelOpener } from '../../../src/agent-host/connectors/types';
import { TunnelError } from '../../../src/agent-host/connectors/types';
import { STANDARD_PROFILE } from '../../../src/agent-host/profile';
import { memoryTurnStateHandle } from '../../../src/agent-host/runs/turnState';
import { createToolExecutor } from '../../../src/agent-host/tools/executor';
import { createConcurrencyGate, createRateLimiter } from '../../../src/agent-host/tools/guardrails';
import { NOTHING_CONFIGURED } from '../../../src/agent-host/tools/offer';
import { createToolRegistry } from '../../../src/agent-host/tools/registry';
import type { ApprovalDecision, ApprovalRequestInput, ApprovalToken } from '../../../src/shared/approvals';
import type { AuditInput } from '../../../src/shared/audit';
import type { BotDefinition } from '../../../src/shared/bots';
import { canonicalJson } from '../../../src/shared/canonical';
import type { ConnectorCredential } from '../../../src/shared/connectors';
import { connectorsForBot } from '../../../src/shared/connectorTools';
import type { StreamEvent } from '../../../src/shared/events';
import { Settings } from '../../../src/shared/settings';

/**
 * A connector service, the real registry and the real executor wired the way
 * the host wires them, with the main process (approvals, the vault, the
 * audit log) replaced by recorders. Connector tools run through exactly the
 * path a built-in tool does.
 */

export const hashOf = (payload: unknown): string => createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');

export type Decide = (input: ApprovalRequestInput) => ApprovalDecision;

export const approveOnce: Decide = (input) => ({
  outcome: 'approved',
  via: 'user',
  token: { approvalId: 'ap-1', payloadHash: hashOf(input.payload), scope: 'allow-once', botId: input.botId, grantedAt: '2026-01-01T00:00:00.000Z' },
});
export const denyByUser: Decide = () => ({ outcome: 'denied', by: 'user', reasonCode: 'user-denied' });

export const noTunnel: TunnelOpener = {
  open: () => Promise.reject(new TunnelError('unreachable', 'no tunnel in this test')),
  probeHostKey: () => Promise.reject(new TunnelError('unreachable', 'no tunnel in this test')),
};

export interface Rig {
  settings: Settings;
  setSettings(next: Record<string, unknown>): void;
  registry: ToolRegistry;
  service: ConnectorServiceWithProblems;
  deps: ConnectorDeps;
  /** Every (connector, bot) the vault was asked for. */
  credentialAsks: string[];
  audit: AuditInput[];
  handlerAudit: AuditInput[];
  requests: ApprovalRequestInput[];
  redeemed: { token: ApprovalToken; payload: unknown }[];
  noted: string[];
  logs: string[];
  events: StreamEvent[];
  offerCtx(botId: string): OfferCtx;
  offeredNames(botId: string): string[];
  /** `from`: another conversation than an ordinary chat, a run with nobody there, or a conversation whose saved state the test looks at. */
  execute(botId: string, name: string, args?: unknown, from?: { sessionId?: string; unattended?: boolean; turnState?: TurnStateHandle }): Promise<ExecutedCall>;
}

export interface RigOptions {
  settings: Record<string, unknown>;
  /** What the vault releases; null refuses. Default: an empty credential. */
  credential?(connectorId: string, botId: string): ConnectorCredential | null;
  decide?: Decide;
  tunnel?: TunnelOpener;
  http?: HttpHandlerOptions;
  extraHandlers?: ConnectorKindHandler<never>[];
  builtins?: AnyToolSpec[];
}

export function createRig(options: RigOptions): Rig {
  let settings = Settings.parse(options.settings);
  const registry = createToolRegistry();
  for (const spec of options.builtins ?? []) registry.register(spec);
  const credentialAsks: string[] = [];
  const audit: AuditInput[] = [];
  const handlerAudit: AuditInput[] = [];
  const requests: ApprovalRequestInput[] = [];
  const redeemed: { token: ApprovalToken; payload: unknown }[] = [];
  const noted: string[] = [];
  const logs: string[] = [];
  const events: StreamEvent[] = [];

  const deps: ConnectorDeps = {
    credential: (connectorId, botId) => {
      credentialAsks.push(`${connectorId}:${botId}`);
      return Promise.resolve(options.credential === undefined ? {} : options.credential(connectorId, botId));
    },
    tunnel: options.tunnel ?? noTunnel,
    protectedPlaces: () => Promise.resolve(['/nowhere/protected']),
    settings: () => settings,
    now: () => new Date('2026-06-01T00:00:00.000Z'),
    log: (message) => void logs.push(message),
  };
  const http = createHttpApiHandler({ audit: { append: (entry) => (handlerAudit.push(entry), Promise.resolve()) }, fetchOptions: { timeoutMs: 3000 }, ...options.http });
  const service = createConnectorService({ registry, handlers: [http, ...(options.extraHandlers ?? [])], deps });
  service.sync(settings);

  const spill: SpillStore = {
    spill: (_session, label, text) => Promise.resolve({ path: `/scratch/s1/${label}-1.txt`, lines: text.split('\n').length, bytes: Buffer.byteLength(text) }),
    preview: (text, ref) => `${text.slice(0, 200)}\n[... the rest is in ${ref.path} ...]`,
    isSpillPath: (abs) => abs.startsWith('/scratch/'),
    prune: () => Promise.resolve(),
  };
  const executor = createToolExecutor({
    registry,
    rateLimiter: createRateLimiter(() => 0),
    gate: createConcurrencyGate(10),
    spill,
    profile: STANDARD_PROFILE,
    log: (message) => void logs.push(message),
    settleGraceMs: 20,
  });

  const botOf = (botId: string): BotDefinition => {
    const bot = settings.bots.find((entry) => entry.id === botId);
    if (bot === undefined) throw new Error(`no bot ${botId} in this test`);
    return bot;
  };
  const offerCtx = (botId: string): OfferCtx => {
    const bot = botOf(botId);
    return {
      bot,
      runKind: 'chat',
      depth: 0,
      chatOnly: false,
      unattended: false,
      capabilities: { kind: 'restricted-process', available: true, fsWriteConfined: false, fsReadDenied: false, networkOff: false, networkAllowlist: false, processTreeKill: true, verifiedHere: true, note: '' },
      // The same rule the host uses: a connector counts for a bot when it is on and one of its tools is on the bot's list.
      configured: { ...NOTHING_CONFIGURED, connectors: connectorsForBot(settings.connectors, bot.tools).map((connector) => connector.id) },
    };
  };

  let n = 0;
  return {
    get settings() {
      return settings;
    },
    setSettings(next) {
      settings = Settings.parse(next);
      service.sync(settings);
    },
    registry,
    service,
    deps,
    credentialAsks,
    audit,
    handlerAudit,
    requests,
    redeemed,
    noted,
    logs,
    events,
    offerCtx,
    offeredNames: (botId) => registry.offered(offerCtx(botId)).map((spec) => spec.name),
    execute(botId, name, args = {}, from = {}) {
      const bot = botOf(botId);
      const services = {
        approvals: {
          request: (input: ApprovalRequestInput) => {
            requests.push(input);
            return Promise.resolve((options.decide ?? ((): ApprovalDecision => ({ outcome: 'denied', by: 'policy', reasonCode: 'locked' })))(input));
          },
          redeem: (token: ApprovalToken, payload: unknown) => {
            redeemed.push({ token, payload });
            return Promise.resolve(true);
          },
          cancelRun: () => undefined,
        },
        audit: { append: (entry: AuditInput) => (audit.push(entry), Promise.resolve()) },
        runner: { capabilities: () => Promise.resolve(offerCtx(botId).capabilities) },
        scheduler: { status: () => ({ available: false, onlyWhileOpen: true }) },
        settings: () => settings,
        attachments: { available: () => false },
        meter: { snapshot: () => ({ context: undefined }) },
        now: () => new Date('2026-06-01T00:00:00.000Z'),
      };
      const ctx = {
        botId: bot.id,
        bot,
        runId: 'run-1',
        taskId: 'task-1',
        sessionId: 's1',
        turnId: 'turn-1',
        depth: 0,
        runKind: 'chat',
        unattended: false,
        signal: new AbortController().signal,
        policy: { botId: bot.id, workspaceRoot: '/ws', network: { mode: 'off' } },
        services,
        turnState: memoryTurnStateHandle(),
        noteSecret: (value: string) => void noted.push(value),
        emit: (e: StreamEvent) => void events.push(e),
        ...from,
      } as unknown as ToolRunContext;
      n += 1;
      return executor.execute({ id: `call-${n}`, name, args, argsText: JSON.stringify(args), index: 0 }, ctx);
    },
  };
}
