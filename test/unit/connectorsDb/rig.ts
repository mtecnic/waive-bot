/**
 * What the database tool tests share: the real registry and the real
 * executor around the connector's tools, with an owner who answers
 * approvals as the test says, and records of everything asked and logged.
 */
import { createHash } from 'node:crypto';
import type { AnyToolSpec, ExecutedCall, SpillStore, ToolRunContext } from '../../../src/agent-host/contracts';
import { createDatabaseHandler } from '../../../src/agent-host/connectors/db/index';
import type { DatabaseHandler, DatabaseHandlerOptions } from '../../../src/agent-host/connectors/db/index';
import type { ConnectorDeps, TunnelOpener } from '../../../src/agent-host/connectors/types';
import { TunnelError } from '../../../src/agent-host/connectors/types';
import { STANDARD_PROFILE } from '../../../src/agent-host/profile';
import { memoryTurnStateHandle } from '../../../src/agent-host/runs/turnState';
import { createToolExecutor } from '../../../src/agent-host/tools/executor';
import { createConcurrencyGate, createRateLimiter } from '../../../src/agent-host/tools/guardrails';
import { createToolRegistry } from '../../../src/agent-host/tools/registry';
import type { ApprovalDecision, ApprovalRequestInput, ApprovalToken } from '../../../src/shared/approvals';
import type { AuditInput } from '../../../src/shared/audit';
import { defaultBot } from '../../../src/shared/bots';
import { canonicalJson } from '../../../src/shared/canonical';
import { connectorToolNames, DatabaseConnector } from '../../../src/shared/connectors';
import type { ConnectorCredential } from '../../../src/shared/connectors';
import { Settings } from '../../../src/shared/settings';

export const hashOf = (payload: unknown): string => createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');

export const NO_TUNNEL: TunnelOpener = {
  open: () => Promise.reject(new TunnelError('unreachable', 'no tunnel in this test')),
  probeHostKey: () => Promise.reject(new TunnelError('unreachable', 'no tunnel in this test')),
};

export function connectorOf(input: Partial<DatabaseConnector> & Pick<DatabaseConnector, 'engine'>): DatabaseConnector {
  return DatabaseConnector.parse({ kind: 'database', id: 'shop', name: 'Shop', ...input });
}

type Decide = (input: ApprovalRequestInput) => ApprovalDecision;

export const approveAll: Decide = (input) => ({
  outcome: 'approved',
  via: 'user',
  token: { approvalId: 'ap-1', payloadHash: hashOf(input.payload), scope: 'allow-once', botId: input.botId, grantedAt: '2026-01-01T00:00:00.000Z' },
});
export const denyAll: Decide = () => ({ outcome: 'denied', by: 'user', reasonCode: 'no' });

export interface Rig {
  handler: DatabaseHandler;
  deps: ConnectorDeps;
  tools: AnyToolSpec[];
  call(tool: string, args?: unknown): Promise<ExecutedCall>;
  audit: AuditInput[];
  requests: ApprovalRequestInput[];
  redeemed: { token: ApprovalToken; payload: unknown }[];
  noted: string[];
  credentialAsks: string[];
  abort: AbortController;
  /** Replace the stored connector, as the owner changing a setting would. */
  setConnector(next: DatabaseConnector | null): void;
}

export function rig(
  connector: DatabaseConnector,
  options: { decide?: Decide; credential?: ConnectorCredential | null; tunnel?: TunnelOpener; protectedPlaces?: string[] | null; handler?: DatabaseHandlerOptions; botTools?: string[] } = {},
): Rig {
  let stored: DatabaseConnector | null = connector;
  const bot = { ...defaultBot(), tools: options.botTools ?? connectorToolNames({ ...connector, allowWrites: true }) };
  const settings = (): Settings => Settings.parse({ bots: [bot], connectors: stored === null ? [] : [stored] });
  const audit: AuditInput[] = [];
  const requests: ApprovalRequestInput[] = [];
  const redeemed: { token: ApprovalToken; payload: unknown }[] = [];
  const noted: string[] = [];
  const credentialAsks: string[] = [];
  const abort = new AbortController();
  const deps: ConnectorDeps = {
    credential: (connectorId, botId) => {
      credentialAsks.push(`${connectorId}|${botId}`);
      return Promise.resolve(options.credential === undefined ? {} : options.credential);
    },
    tunnel: options.tunnel ?? NO_TUNNEL,
    protectedPlaces: () => Promise.resolve(options.protectedPlaces === undefined ? ['/nowhere/protected'] : options.protectedPlaces),
    settings,
    now: () => new Date('2026-06-01T00:00:00.000Z'),
    log: () => undefined,
  };
  const handler = createDatabaseHandler(options.handler);
  const tools = handler.handler.tools(connector, deps);
  const registry = createToolRegistry();
  registry.replaceGroup(connector.id, tools);
  const spill: SpillStore = {
    spill: (_session, label, text) => Promise.resolve({ path: `/scratch/s1/${label}-1.txt`, lines: text.split('\n').length, bytes: Buffer.byteLength(text) }),
    preview: (text, ref) => `${text.slice(0, 200)}\n[... the rest is in ${ref.path} ...]`,
    isSpillPath: (abs) => abs.startsWith('/scratch/'),
    prune: () => Promise.resolve(),
  };
  const executor = createToolExecutor({ registry, rateLimiter: createRateLimiter(() => 0), gate: createConcurrencyGate(10), spill, profile: STANDARD_PROFILE, log: () => undefined, settleGraceMs: 20 });
  const services = {
    approvals: {
      request: (input: ApprovalRequestInput) => {
        requests.push(input);
        return Promise.resolve((options.decide ?? denyAll)(input));
      },
      redeem: (token: ApprovalToken, payload: unknown) => {
        redeemed.push({ token, payload });
        return Promise.resolve(true);
      },
      cancelRun: () => undefined,
    },
    audit: { append: (entry: AuditInput) => (audit.push(entry), Promise.resolve()) },
    runner: { capabilities: () => Promise.resolve({ kind: 'restricted-process', available: true, fsWriteConfined: false, fsReadDenied: false, networkOff: false, networkAllowlist: false, processTreeKill: true, verifiedHere: true, note: '' }) },
    scheduler: { status: () => ({ available: true, onlyWhileOpen: true }) },
    attachments: { available: () => false },
    settings,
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
    signal: abort.signal,
    policy: { botId: bot.id, workspaceRoot: '/ws', network: { mode: 'unrestricted' } },
    services,
    turnState: memoryTurnStateHandle(),
    noteSecret: (value: string) => noted.push(value),
    emit: () => undefined,
  } as unknown as ToolRunContext;
  let n = 0;
  return {
    handler,
    deps,
    tools,
    call: (tool, args = {}) => {
      n += 1;
      return executor.execute({ id: `call-${n}`, name: `${connector.id}__${tool}`, args, argsText: JSON.stringify(args), index: 0 }, ctx);
    },
    audit,
    requests,
    redeemed,
    noted,
    credentialAsks,
    abort,
    setConnector: (next) => {
      stored = next;
    },
  };
}
