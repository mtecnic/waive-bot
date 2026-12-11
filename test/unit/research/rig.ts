import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SearchService, ToolOutput, ToolRunContext, ToolSpec } from '../../../src/agent-host/contracts';
import { coerceArgs } from '../../../src/agent-host/tools/argShape';
import { RefusedBeforeAsking } from '../../../src/agent-host/tools/refusals';
import { createWorkspaceAccess } from '../../../src/agent-host/workspace/paths';
import type { ApprovalDecision, ApprovalRequestInput, ApprovalToken } from '../../../src/shared/approvals';
import { defaultBot } from '../../../src/shared/bots';
import type { NetworkPolicy, SandboxPolicy } from '../../../src/shared/sandbox';
import type { SearchResult } from '../../../src/shared/search';

export interface Rig {
  base: string;
  ws: string;
  policy: SandboxPolicy;
  /** Every question that reached the approvals service, in order. */
  asked: ApprovalRequestInput[];
  /** Every approval handed back to main with the payload it was used for. */
  redeemed: unknown[];
  /** Queries the search service was given. */
  searched: string[];
  /** What the next approvals say; the default is yes. */
  decide: (input: ApprovalRequestInput) => ApprovalDecision | 'yes';
  results: Record<string, SearchResult[]> | SearchResult[];
  searchFails: boolean;
  ctx(over?: { network?: NetworkPolicy; sessionId?: string; taskId?: string; attachments?: unknown }): ToolRunContext;
  close(): Promise<void>;
}

export async function makeRig(): Promise<Rig> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'wb-research-')));
  const ws = join(base, 'ws');
  await mkdir(ws, { recursive: true });
  const policyFor = (network: NetworkPolicy): SandboxPolicy => ({
    botId: 'assistant',
    workspaceRoot: ws,
    readablePaths: [],
    writablePaths: [],
    deniedPaths: [],
    readOnlyPaths: [],
    scratchDir: join(base, 'profile', 'scratch', 's1'),
    stateDir: join(base, 'profile', 'workspaces', 'w1'),
    network,
    envAllowlist: [],
    limits: { defaultTimeoutMs: 1000, shellTimeoutMs: 1000, maxTimeoutMs: 1000, maxStdoutBytes: 1000, maxStderrBytes: 1000 },
    preset: 'ask',
  });
  let seq = 0;
  const rig: Rig = {
    base,
    ws,
    policy: policyFor({ mode: 'unrestricted' }),
    asked: [],
    redeemed: [],
    searched: [],
    decide: () => 'yes',
    results: [],
    searchFails: false,
    ctx(over = {}) {
      const network = over.network ?? { mode: 'unrestricted' };
      const policy = policyFor(network);
      const search: SearchService = {
        configured: () => true,
        search: (query) => {
          rig.searched.push(query);
          if (rig.searchFails) return Promise.resolve({ ok: false, message: 'The search service did not answer.' });
          const results = Array.isArray(rig.results) ? rig.results : (rig.results[query] ?? []);
          return Promise.resolve({ ok: true, results, providers: ['mock'] });
        },
        test: () => Promise.resolve({ ok: true, message: '' }),
      };
      return {
        botId: 'assistant',
        bot: { ...defaultBot(), network },
        runId: 'run-1',
        taskId: over.taskId ?? 'task-1',
        sessionId: over.sessionId ?? 's1',
        turnId: 'turn-1',
        depth: 0,
        runKind: 'chat',
        unattended: false,
        signal: new AbortController().signal,
        policy,
        workspace: createWorkspaceAccess(policy),
        services: {
          search,
          ...(over.attachments !== undefined ? { attachments: over.attachments } : {}),
          approvals: {
            request: (input: ApprovalRequestInput): Promise<ApprovalDecision> => {
              rig.asked.push(input);
              const answer = rig.decide(input);
              if (answer !== 'yes') return Promise.resolve(answer);
              seq += 1;
              const token: ApprovalToken = { approvalId: `a${String(seq)}`, payloadHash: 'h', scope: 'allow-once', botId: 'assistant', grantedAt: '2026-12-05T10:00:00.000Z' };
              return Promise.resolve({ outcome: 'approved', token, via: 'user' });
            },
            redeem: (_token: ApprovalToken, payload: unknown) => {
              rig.redeemed.push(payload);
              return Promise.resolve(true);
            },
            cancelRun: () => undefined,
          },
          secrets: { resolveBotSecret: () => Promise.resolve(null) },
          now: () => new Date('2026-12-05T10:00:00.000Z'),
        },
        noteSecret: () => undefined,
        emit: () => undefined,
      } as unknown as ToolRunContext;
    },
    close: () => rm(base, { recursive: true, force: true }),
  };
  return rig;
}

/** What the executor does around a tool, as far as these tests need it: shape the arguments, describe, run. */
export async function call<A>(tool: ToolSpec<A>, raw: unknown, ctx: ToolRunContext): Promise<ToolOutput & { approval: Awaited<ReturnType<NonNullable<ToolSpec<A>['approval']>>> }> {
  const parsed = coerceArgs(tool.schema, raw);
  if (!parsed.ok) throw new Error(parsed.error);
  let approval: Awaited<ReturnType<NonNullable<ToolSpec<A>['approval']>>>;
  try {
    approval = (await tool.approval?.(parsed.args, ctx)) ?? null;
  } catch (err) {
    if (err instanceof RefusedBeforeAsking) return { ...err.output, approval: null };
    throw err;
  }
  return { ...(await tool.run(parsed.args, ctx)), approval };
}

/** The data frame's first line, and everything after it. */
export function splitFrame(modelText: string): { own: string; framed: string } {
  const at = modelText.indexOf('[Content from ');
  return at === -1 ? { own: modelText, framed: '' } : { own: modelText.slice(0, at), framed: modelText.slice(at) };
}
