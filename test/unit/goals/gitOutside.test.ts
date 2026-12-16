import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { CommandRunner, ToolOutput, ToolRunContext, WorkspaceAccess } from '../../../src/agent-host/contracts';
import { coerceArgs } from '../../../src/agent-host/tools/argShape';
import { createRunCommandTool, GIT_OUTSIDE_REASON, OUTSIDE_CONTAINER_RULE_PREFIX, runCommandTool, SHELL_REFUSALS } from '../../../src/agent-host/tools/builtin/shell';
import type { RunCommandPayload } from '../../../src/agent-host/tools/builtin/shell';
import { RefusedBeforeAsking } from '../../../src/agent-host/tools/refusals';
import { ApprovalInbox } from '../../../src/main/approvals/inbox';
import { ApprovalRequestInput } from '../../../src/shared/approvals';
import type { ApprovalItem } from '../../../src/shared/approvals';
import type { AuditInput } from '../../../src/shared/audit';
import type { DelegatedLabel } from '../../../src/shared/goals';
import { mcpToolName } from '../../../src/shared/mcp';
import type { CommandRequest, CommandResult, RunnerCapabilities, SandboxPolicy } from '../../../src/shared/sandbox';
import { Settings } from '../../../src/shared/settings';
import { removeTempDir, removeTempDirAsync } from '../../fixtures/platform';
import { gate, goalRig, handOut } from './rig';
import type { Asked } from './rig';
import { WAIT_MS } from '../../fixtures/waits';

vi.mock('../../../src/agent-host/context/requestRenderer', async () => {
  const h = await import('../../fixtures/loopHarness');
  return { toStoredMessages: h.fakeStoredMessages };
});

/**
 * Where two rules meet: a task of a goal (a helper started by the lead bot)
 * and a Git command on a Windows PC whose container may not open the NUL
 * device, which runs OUTSIDE the container and only on the owner's yes for
 * that one command, given while they are there.
 *
 * What was decided, from the rules both features already had:
 *
 * - A goal is work the owner started and can be asked about: its lead and
 *   its tasks run with `unattended: false` (goals/service.ts), unlike a
 *   scheduled task, a background task or a workflow step. So a task of a goal
 *   may ask for a Git command. The request waits in the approvals list for
 *   the time any request waits, the task waits with it, and the command runs
 *   at the moment the owner says yes. Nothing is put aside for a later run.
 * - Everything else about the Git rule holds for it unchanged: it is asked
 *   every single time, no "always" and no "for this task" exists for it, and
 *   a yes remembers nothing.
 * - The rules for work on a goal hold for it as well: the request carries
 *   the goal, the task and the bots above the asker; a lead that may only
 *   read, or that is gone, means no.
 * - Should a goal's work ever be marked unattended, it is refused like any
 *   other unattended work, by the tool and again by the inbox.
 */

const WINDOWS_NUL_CLOSED: RunnerCapabilities = {
  kind: 'windows-sandbox',
  available: true,
  fsWriteConfined: true,
  fsReadDenied: true,
  networkOff: true,
  networkAllowlist: false,
  processTreeKill: true,
  verifiedHere: true,
  note: '',
  nulDeviceClosed: true,
};
const OK_RESULT: CommandResult = { exitCode: 0, stdout: 'On branch main\n', stderr: '', truncated: false, timedOut: false, cancelled: false, durationMs: 5 };

const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wb-goal-git-')));
const dirs: string[] = [];
const inboxes: ApprovalInbox[] = [];
afterAll(async () => {
  for (const inbox of inboxes) await inbox.settled();
  for (const dir of dirs) await removeTempDirAsync(dir);
  removeTempDir(base);
});

const LEAD = { id: 'assistant', name: 'Lead', lead: true, tools: ['read_file', 'write_file', 'run_command', 'delegate_tasks'], delegateTo: ['clerk'] };
const CLERK = { id: 'clerk', name: 'Clerk', tools: ['read_file', 'write_file', 'run_command'] };
const GOAL = 'Tidy the March repository and tell me what changed.';
const usage = { input: 200, output: 50 };
const isLead = (asked: Asked): boolean => asked.botId === 'assistant' && asked.first.includes('March repository');

const psTool = createRunCommandTool({ platform: 'win32', realpath: (path) => Promise.resolve(path) });

function parse(raw: unknown): Parameters<typeof runCommandTool.run>[0] {
  const parsed = coerceArgs(runCommandTool.schema, raw);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.args;
}

const refusedEarly = async (step: Promise<unknown> | undefined): Promise<ToolOutput> => {
  try {
    await step;
  } catch (err) {
    if (err instanceof RefusedBeforeAsking) return err.output;
    throw err;
  }
  throw new Error('expected the approval step to refuse');
};


interface OnWindows {
  ctx: ToolRunContext;
  inside: CommandRequest[];
  outside: CommandRequest[];
}

/**
 * The context a tool call of the goal really ran in (who, for which goal, attended or not), on a computer
 * whose command runner is the Windows container that cannot open NUL. Only the folder and the runner are
 * swapped: the rig's own are made-up paths with nothing behind them.
 */
function onWindows(name: string, seen: ToolRunContext, over: { unattended?: boolean } = {}): OnWindows {
  const dir = join(base, name);
  const root = join(dir, 'workspace');
  mkdirSync(root, { recursive: true });
  const policy: SandboxPolicy = { ...seen.policy, workspaceRoot: root, deniedPaths: [join(dir, 'appdata')], scratchDir: join(dir, 'scratch'), stateDir: join(dir, 'state') };
  const inside: CommandRequest[] = [];
  const outside: CommandRequest[] = [];
  const runner: CommandRunner = {
    capabilities: () => Promise.resolve(WINDOWS_NUL_CLOSED),
    run: (request) => {
      inside.push(request);
      return Promise.resolve(OK_RESULT);
    },
    runOutside: (request) => {
      outside.push(request);
      return Promise.resolve(OK_RESULT);
    },
  };
  const workspace: WorkspaceAccess = {
    root,
    resolve: (input) => {
      const abs = resolve(root, input);
      const rel = relative(root, abs);
      return Promise.resolve({ ok: true, abs, rel, insideWorkspace: rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)) });
    },
    relative: (abs) => relative(root, abs),
  };
  const ctx = { ...seen, ...(over.unattended !== undefined ? { unattended: over.unattended } : {}), signal: new AbortController().signal, policy, workspace, services: { runner } } as unknown as ToolRunContext;
  return { ctx, inside, outside };
}

interface Seen {
  lead: ToolRunContext;
  task: ToolRunContext;
  label: DelegatedLabel;
}

/** Runs a goal in which the lead and one helper each call the command tool, and hands back the contexts those calls ran in. */
async function goalWithCommands(): Promise<Seen> {
  const hold = gate();
  const rig = goalRig({
    bots: [LEAD, CLERK],
    // One folder for both bots, so the helper keeps its folder and with it the command tool (goals/rights.ts).
    policies: { assistant: { workspaceRoot: '/work/shared' }, clerk: { workspaceRoot: '/work/shared' } },
    route: (asked) => {
      if (isLead(asked)) {
        if (asked.results.length === 0) return { calls: [{ name: 'run_command', args: { command: 'git status' } }], usage };
        if (asked.results.length === 1) return handOut([{ title: 'Look at the history', task: 'TASK history: run git log and say what changed in March.', bot: 'clerk' }]);
        return { text: 'Final answer: two files changed in March.', usage };
      }
      if (asked.results.length === 0) return { calls: [{ name: 'run_command', args: { command: 'git log --oneline' } }], usage };
      return { text: 'Two commits in March.', afterText: () => hold.wait, usage };
    },
  });
  const result = rig.goals.start({ prompt: GOAL });
  if (!result.ok) throw new Error(result.message);
  await rig.until(() => rig.calls.filter((call) => call.name === 'run_command').length === 2);
  const lead = rig.calls.find((call) => call.name === 'run_command' && call.ctx.goal?.role === 'lead')?.ctx;
  const task = rig.calls.find((call) => call.name === 'run_command' && call.ctx.goal?.role === 'task')?.ctx;
  if (lead === undefined || task === undefined) throw new Error('the goal did not call the command tool from both places');
  // The label is read while the task is still going: it is gone once the goal has ended.
  const label = rig.goals.labelFor(task.sessionId);
  if (label === undefined) throw new Error('the task has no label');
  hold.open();
  expect((await rig.ended(result.goal.id)).state).toBe('done');
  return { lead, task, label };
}

describe('a Git command asked for by work on a goal, where the Windows container may not open NUL', () => {
  it('the lead and its tasks are attended work: the tool asks, says it runs outside the container, offers no "always", and runs it there only when told to', async () => {
    const seen = await goalWithCommands();
    expect(seen.lead).toMatchObject({ botId: 'assistant', unattended: false, goal: { role: 'lead' } });
    expect(seen.task).toMatchObject({ botId: 'clerk', unattended: false, goal: { role: 'task' } });
    expect(seen.task.sessionId.startsWith('sub-')).toBe(true);

    for (const [name, from] of [['lead', seen.lead], ['task', seen.task]] as const) {
      const { ctx, inside, outside } = onWindows(`asks-${name}`, from);
      const args = parse({ command: 'git log --oneline' });
      const descriptor = await psTool.approval?.(args, ctx);
      expect(descriptor, name).toMatchObject({ kind: 'command', action: 'shell', alwaysAllowOffered: false, facts: { outsideContainer: true } });
      // Its own key, which no remembered permission carries.
      expect(descriptor?.ruleKey.startsWith(`${OUTSIDE_CONTAINER_RULE_PREFIX}git`), name).toBe(true);
      expect((descriptor?.payload as RunCommandPayload).outsideContainer, name).toBe(true);
      expect(descriptor?.reason, name).toContain(GIT_OUTSIDE_REASON);
      // Nothing ran while the owner was being asked; on the yes it runs outside, whole, and nothing inside.
      expect([inside.length, outside.length], name).toEqual([0, 0]);
      expect((await psTool.run(args, ctx)).ok, name).toBe(true);
      expect(outside.map((request) => request.command), name).toEqual(['git log --oneline']);
      expect(inside, name).toEqual([]);

      // Every other command of the same task stays inside the container, as for any bot.
      const other = onWindows(`contained-${name}`, from);
      const plain = parse({ command: 'Get-ChildItem' });
      expect((await psTool.approval?.(plain, other.ctx))?.facts, name).toBeUndefined();
      await psTool.run(plain, other.ctx);
      expect([other.inside.length, other.outside.length], name).toEqual([1, 0]);
    }
  });

  it('were the same task ever marked unattended, the tool refuses the Git command before anybody is asked and runs nothing', async () => {
    const seen = await goalWithCommands();
    const { ctx, inside, outside } = onWindows('unattended', seen.task, { unattended: true });
    const args = parse({ command: 'git pull' });
    expect(await refusedEarly(psTool.approval?.(args, ctx))).toMatchObject({ ok: false, status: 'policy_refused', modelText: SHELL_REFUSALS.gitUnattended });
    expect(await psTool.run(args, ctx)).toMatchObject({ ok: false, status: 'policy_refused', modelText: SHELL_REFUSALS.gitUnattended });
    expect(inside).toEqual([]);
    expect(outside).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The decision in the main process
// ---------------------------------------------------------------------------

const NOW = Date.parse('2026-03-02T09:00:00.000Z');
const LABEL: DelegatedLabel = { goalId: 'g1', goalTitle: 'Tidy the March repository', taskId: 't1', taskTitle: 'Look at the history', chain: ['assistant'] };
const GIT_PAYLOAD: RunCommandPayload = { tool: 'run_command', shell: 'powershell', command: 'git log --oneline', cwd: 'C:\\work\\shared', stdin: null, timeoutMs: 120_000, network: { mode: 'off' }, outsideContainer: true };

function gitRequest(over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput {
  return ApprovalRequestInput.parse({
    runId: 'run-1',
    taskId: 'task-1',
    botId: 'clerk',
    sessionId: 'sub-g1-t1',
    kind: 'command',
    action: 'shell',
    ruleKey: `${OUTSIDE_CONTAINER_RULE_PREFIX}git`,
    summary: 'Run a command: git log --oneline',
    payload: GIT_PAYLOAD,
    findings: [],
    reason: GIT_OUTSIDE_REASON,
    unattended: false,
    alwaysAllowOffered: false,
    facts: { outsideContainer: true },
    delegated: LABEL,
    ...over,
  });
}

async function inboxFor(bots: Record<string, unknown>[]): Promise<{ inbox: ApprovalInbox; audit: AuditInput[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'wb-goal-git-inbox-'));
  dirs.push(dir);
  const audit: AuditInput[] = [];
  const settings = Settings.parse({ bots });
  const inbox = new ApprovalInbox({
    dir,
    settings: () => settings,
    audit: {
      append: (entry) => {
        audit.push(entry);
        return Promise.resolve({ ...entry, seq: audit.length, at: '', prevHash: '', hash: '' });
      },
    },
    // The Windows container is in force: contained commands could be answered by a standing yes. This one cannot.
    commandsContained: () => true,
    now: () => new Date(NOW),
    onChange: () => undefined,
  });
  inboxes.push(inbox);
  await inbox.load();
  return { inbox, audit };
}

/** Waits for the list to hold that many. The limit is for a failure: it returns the moment the list does. */
async function waiting(inbox: ApprovalInbox, count: number): Promise<ApprovalItem[]> {
  for (const deadline = Date.now() + WAIT_MS; ; ) {
    const items = inbox.list();
    if (items.length === count) return items;
    if (Date.now() > deadline) throw new Error(`expected ${String(count)} waiting, have ${String(items.length)}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('approvals inbox: a Git command outside the container, asked for by a task of a goal', () => {
  it('the label the goal service really gives such a task names the lead above it', async () => {
    const seen = await goalWithCommands();
    expect(seen.label).toMatchObject({ taskTitle: 'Look at the history', chain: ['assistant'] });
    // And that label is accepted on a request of this kind as it is.
    expect(gitRequest({ delegated: seen.label }).delegated).toEqual(seen.label);
  });

  it('waits for the owner with the goal and the task on it, is asked every single time, and no answer is remembered for the helper or the lead', async () => {
    const { inbox, audit } = await inboxFor([LEAD, CLERK]);
    for (const scope of ['always-allow', 'allow-for-task', 'allow-once'] as const) {
      const asked = inbox.request(gitRequest({ alwaysAllowOffered: true }), `ref-${scope}`);
      const [item] = await waiting(inbox, 1);
      // Waiting, with the task waiting too: not put aside for a later run.
      expect(item).toMatchObject({ state: 'pending', botId: 'clerk', botName: 'Clerk', facts: { outsideContainer: true }, delegated: LABEL });
      expect(await inbox.decide((item as ApprovalItem).id, { decision: 'allow', scope })).toBe(true);
      expect(await asked).toMatchObject({ outcome: 'approved', via: 'user', token: { scope: 'allow-once' } });
      expect(inbox.grants()).toEqual([]);
    }
    // The lead asking for the same command itself, after three yeses to its helper, is asked as well.
    const own = inbox.request(gitRequest({ botId: 'assistant', sessionId: 'task-g1', delegated: { goalId: 'g1', goalTitle: LABEL.goalTitle, chain: [] } }), 'ref-lead');
    const [item] = await waiting(inbox, 1);
    expect(item).toMatchObject({ state: 'pending', botId: 'assistant' });
    expect(await inbox.decide((item as ApprovalItem).id, { decision: 'deny' })).toBe(true);
    expect((await own).outcome).toBe('denied');

    expect(audit.filter((entry) => entry.status === 'asked')).toHaveLength(4);
    const allowed = audit.filter((entry) => entry.status === 'allowed-once');
    expect(allowed).toHaveLength(3);
    for (const entry of allowed) expect(entry.detail).toMatch(/runs outside the container on the owner’s approval/);
    expect(audit.some((entry) => ['allowed-always', 'allowed-for-task', 'allowed-by-grant', 'allowed-by-rule'].includes(entry.status))).toBe(false);
  });

  it('is refused, not left waiting, when it is asked with nobody present, goal or no goal', async () => {
    const { inbox, audit } = await inboxFor([LEAD, CLERK]);
    expect(await inbox.request(gitRequest({ unattended: true }), 'ref-u')).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'outside-container-unattended' });
    expect(inbox.list()).toEqual([]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ status: 'denied-by-policy', detail: 'outside-container-unattended' });
  });

  it('a lead that may only read means no for its helper\'s Git command, and so does a lead that no longer exists; nobody is asked', async () => {
    const locked = await inboxFor([{ ...LEAD, preset: 'locked' }, CLERK]);
    expect(await locked.inbox.request(gitRequest(), 'ref-l')).toMatchObject({ outcome: 'denied', by: 'policy', reasonCode: 'preset-locked' });
    expect(locked.inbox.list()).toEqual([]);

    const gone = await inboxFor([LEAD, CLERK]);
    expect(await gone.inbox.request(gitRequest({ delegated: { ...LABEL, chain: ['removed-lead'] } }), 'ref-g')).toMatchObject({ outcome: 'denied', by: 'policy', reasonCode: 'unknown-bot' });
    expect(gone.inbox.list()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The rule on risky combinations, for every bot above the asker, with what this computer was measured to do
// ---------------------------------------------------------------------------

describe('approvals inbox: the rule on risky combinations for work on a goal follows what was measured on this computer', () => {
  const FIND = mcpToolName('crm', 'find');
  /** The lead reads its files and calls a local add-on program, network off, without asking: risky only where nothing keeps that program offline. */
  const riskyLead = { ...LEAD, tools: ['read_file', 'delegate_tasks', FIND], network: { mode: 'allowlist', hosts: ['shop.example'] } };
  const servers = { servers: [{ id: 'crm', label: 'CRM', transport: { kind: 'stdio', command: 'crm-server' }, toolAllowlist: ['find'], readOnlyTools: ['find'] }] };

  async function inboxWith(facts: { programsHeldOffline?: boolean } | undefined): Promise<ApprovalInbox> {
    const dir = await mkdtemp(join(tmpdir(), 'wb-goal-sec5-inbox-'));
    dirs.push(dir);
    const settings = Settings.parse({ bots: [riskyLead, CLERK], mcp: servers });
    const inbox = new ApprovalInbox({
      dir,
      settings: () => settings,
      audit: { append: (entry) => Promise.resolve({ ...entry, seq: 1, at: '', prevHash: '', hash: '' }) },
      commandsContained: () => true,
      ...(facts !== undefined ? { trifectaFacts: () => facts } : {}),
      now: () => new Date(NOW),
      onChange: () => undefined,
    });
    inboxes.push(inbox);
    await inbox.load();
    return inbox;
  }

  const reach = (): ApprovalRequestInput =>
    ApprovalRequestInput.parse({
      runId: 'run-1',
      taskId: 'task-1',
      botId: 'clerk',
      sessionId: 'sub-g1-t1',
      kind: 'tool-call',
      action: 'network',
      ruleKey: 'network:shop.example',
      summary: 'Open shop.example',
      payload: { url: 'https://shop.example/prices' },
      reason: 'Looking up a price',
      unattended: false,
      alwaysAllowOffered: true,
      delegated: LABEL,
    });

  async function offered(inbox: ApprovalInbox): Promise<boolean> {
    const asked = inbox.request(reach(), 'ref');
    const [item] = await waiting(inbox, 1);
    const always = (item as ApprovalItem).alwaysAllowOffered;
    await inbox.decide((item as ApprovalItem).id, { decision: 'deny' });
    await asked;
    return always;
  }

  it('where nothing was measured, or the program is not kept offline, the lead above holds its helper back: no "always" is offered', async () => {
    expect(await offered(await inboxWith(undefined))).toBe(false);
    expect(await offered(await inboxWith({ programsHeldOffline: false }))).toBe(false);
  });

  it('where the container keeps that program offline, the lead is not risky and its helper\'s request is an ordinary one', async () => {
    expect(await offered(await inboxWith({ programsHeldOffline: true }))).toBe(true);
  });
});
