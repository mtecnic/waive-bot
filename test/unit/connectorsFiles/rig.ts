import { createHash } from 'node:crypto';
import { createFilesHandler } from '../../../src/agent-host/connectors/files/index';
import { createConnectorService } from '../../../src/agent-host/connectors/service';
import type { ConnectorDeps } from '../../../src/agent-host/connectors/types';
import type { ExecutedCall, OfferCtx, SpillStore, ToolRegistry, ToolRunContext, TurnStateHandle } from '../../../src/agent-host/contracts';
import { STANDARD_PROFILE } from '../../../src/agent-host/profile';
import { memoryTurnStateHandle } from '../../../src/agent-host/runs/turnState';
import { createToolExecutor } from '../../../src/agent-host/tools/executor';
import { createConcurrencyGate, createRateLimiter } from '../../../src/agent-host/tools/guardrails';
import { NOTHING_CONFIGURED } from '../../../src/agent-host/tools/offer';
import { createToolRegistry } from '../../../src/agent-host/tools/registry';
import type { ApprovalDecision, ApprovalRequestInput, ApprovalToken } from '../../../src/shared/approvals';
import type { ExtractionResult } from '../../../src/shared/attachments';
import type { AuditInput } from '../../../src/shared/audit';
import { canonicalJson } from '../../../src/shared/canonical';
import { connectorsForBot } from '../../../src/shared/connectorTools';
import { Settings } from '../../../src/shared/settings';
import { noTunnel } from '../connectors/helpers';

/**
 * The files connector behind the real connector service, registry and
 * executor, so its tools run through exactly the path a built-in tool does:
 * offered by the bot's allowlist, asked about through the approvals
 * service, audited. Main (approvals, the audit log) and the document reader
 * are recorders.
 */

export const hashOf = (payload: unknown): string => createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
export type Decide = (input: ApprovalRequestInput) => ApprovalDecision;
export const approveOnce: Decide = (input) => ({ outcome: 'approved', via: 'user', token: { approvalId: 'ap-1', payloadHash: hashOf(input.payload), scope: 'allow-once', botId: input.botId, grantedAt: '2026-01-01T00:00:00.000Z' } });
export const denyByUser: Decide = () => ({ outcome: 'denied', by: 'user', reasonCode: 'user-denied' });

export interface FilesRig {
  settings: Settings;
  setSettings(next: Record<string, unknown>): void;
  registry: ToolRegistry;
  audit: AuditInput[];
  requests: ApprovalRequestInput[];
  redeemed: { token: ApprovalToken; payload: unknown }[];
  /** What was handed to the document reader: declared name and size. */
  parsed: { name: string; bytes: number }[];
  offeredNames(botId: string): string[];
  /** `turnState`: the saved state of the conversation, for a test that looks at it. */
  execute(botId: string, name: string, args?: unknown, turnState?: TurnStateHandle): Promise<ExecutedCall>;
  setDecide(decide: Decide): void;
}

export function createFilesRig(options: { settings: Record<string, unknown>; stateDir: string; deniedPaths?: string[]; decide?: Decide; extract?(name: string, bytes: Uint8Array): ExtractionResult }): FilesRig {
  let settings = Settings.parse(options.settings);
  let decide: Decide = options.decide ?? ((): ApprovalDecision => ({ outcome: 'denied', by: 'policy', reasonCode: 'locked' }));
  const registry = createToolRegistry();
  const audit: AuditInput[] = [];
  const requests: ApprovalRequestInput[] = [];
  const redeemed: { token: ApprovalToken; payload: unknown }[] = [];
  const parsed: { name: string; bytes: number }[] = [];
  const logs: string[] = [];
  const deps: ConnectorDeps = { credential: () => Promise.resolve({}), tunnel: noTunnel, protectedPlaces: () => Promise.resolve(['/nowhere/protected']), settings: () => settings, now: () => new Date('2026-06-01T00:00:00.000Z'), log: (message) => void logs.push(message) };
  const service = createConnectorService({ registry, handlers: [createFilesHandler()], deps });
  service.sync(settings);
  const spill: SpillStore = {
    spill: (_session, label, text) => Promise.resolve({ path: `/scratch/s1/${label}-1.txt`, lines: text.split('\n').length, bytes: Buffer.byteLength(text) }),
    preview: (text) => text.slice(0, 200),
    isSpillPath: (abs) => abs.startsWith('/scratch/'),
    prune: () => Promise.resolve(),
  };
  const executor = createToolExecutor({ registry, rateLimiter: createRateLimiter(() => 0), gate: createConcurrencyGate(10), spill, profile: STANDARD_PROFILE, log: (message) => void logs.push(message), settleGraceMs: 20 });
  const botOf = (botId: string) => {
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
      configured: { ...NOTHING_CONFIGURED, connectors: connectorsForBot(settings.connectors, bot.tools).map((connector) => connector.id) },
    };
  };
  const stored = new Map<string, Uint8Array>();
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
    audit,
    requests,
    redeemed,
    parsed,
    offeredNames: (botId) => registry.offered(offerCtx(botId)).map((spec) => spec.name),
    setDecide: (next) => {
      decide = next;
    },
    execute(botId, name, args = {}, turnState = memoryTurnStateHandle()) {
      const bot = botOf(botId);
      const services = {
        approvals: {
          request: (input: ApprovalRequestInput) => {
            requests.push(input);
            return Promise.resolve(decide(input));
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
        attachments: {
          available: () => options.extract !== undefined,
          put: (bytes: Uint8Array) => {
            const sha256 = createHash('sha256').update(bytes).digest('hex');
            stored.set(sha256, bytes);
            return Promise.resolve({ sha256, sizeBytes: bytes.length });
          },
          extract: (sha256: string, declared: { name: string }) => {
            const bytes = stored.get(sha256) ?? new Uint8Array();
            parsed.push({ name: declared.name, bytes: bytes.length });
            if (options.extract === undefined) throw new Error('no document reader in this test');
            return Promise.resolve(options.extract(declared.name, bytes));
          },
        },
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
        policy: { botId: bot.id, workspaceRoot: '/ws', network: { mode: 'off' }, deniedPaths: options.deniedPaths ?? [], stateDir: options.stateDir },
        services,
        turnState,
        noteSecret: () => undefined,
        emit: () => undefined,
      } as unknown as ToolRunContext;
      n += 1;
      return executor.execute({ id: `call-${n}`, name, args, argsText: JSON.stringify(args), index: 0 }, ctx);
    },
  };
}
