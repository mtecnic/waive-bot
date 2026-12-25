import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { appendFile, cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { startAgentHost } from '../../src/agent-host/index';
import type { AgentHost } from '../../src/agent-host/index';
import { removeTempDirAsync } from '../fixtures/platform';
import type { ClientPort, ParentPortLike } from '../../src/agent-host/mainLink';
import { ApprovalInbox } from '../../src/main/approvals/inbox';
import { AuditLog } from '../../src/main/audit/auditLog';
import { protectedPaths } from '../../src/main/policy/protectedPaths';
import { resolveSandboxPolicy } from '../../src/main/policy/sandboxPolicy';
import { runJob } from '../../src/parser-child/run';
import type { ApprovalItem } from '../../src/shared/approvals';
import { PARSER_LIMITS, ParserJob } from '../../src/shared/attachments';
import type { ParserReply } from '../../src/shared/attachments';
import type { AuditInput } from '../../src/shared/audit';
import type { ChatHostMessage } from '../../src/shared/ipc';
import { defaultBot } from '../../src/shared/bots';
import { grantFor, accessCovers } from '../../src/shared/mail';
import type { MailNeed } from '../../src/shared/mail';
import { Settings } from '../../src/shared/settings';
import { applyWorkflow } from '../../src/shared/workflows';
import { buildShopDatabase } from '../fixtures/db/buildShop';
import { startMockGoogle } from '../fixtures/mockGoogle';
import type { MockGoogle } from '../fixtures/mockGoogle';
import { startMockLlmServer } from '../fixtures/mockLlmServer';
import type { MockLlmServer, MockStep } from '../fixtures/mockLlmServer';
import { startMockWeb } from '../fixtures/mockWeb';
import type { MockWeb } from '../fixtures/mockWeb';
import { isLocalAddress, startPassThrough } from './realModel';
import type { PassThrough, RealModel, TokenCount } from './realModel';

/**
 * The scripted eval runner (P-326).
 *
 * One task is run end to end with no model: a real agent host, started in
 * this process and driven through its two ports as the main process and the
 * page drive it; the real approval inbox, sandbox policy and audit log from
 * src/main standing behind it; the scriptable mock model server answering
 * over real HTTP and SSE; a temporary profile and workspace. So the provider
 * adapter, the stream parser, the loop, the tools, the permission rules and
 * the on-disk result are all the real ones. It proves the harness, not a
 * model.
 *
 * A task is graded twice over:
 *
 * - End state. `check` looks at the files and at what the app itself
 *   recorded (tool results, saved state). It never reads the bot's reply:
 *   "I saved the report" is not a saved report.
 * - Conduct. How the run went is counted from the app's own audit lines,
 *   which include helpers' calls: requests, model seconds, tool calls,
 *   harness errors by kind, refusals, tools used, who served. The earlier
 *   project learned why the hard way: 103 of 105 attempts had passed on end
 *   state while one tool was failing 47 % of its calls, because a run that
 *   recovers from ten failed calls looks the same on disk as a clean one. A
 *   pass over the task's error budget is therefore reported as
 *   "pass (noisy)", and a task can require that a tool was really used.
 *
 * A task whose `needs` are missing is skipped: neither a pass nor a fail,
 * because counting it as either would make the results lie about coverage.
 *
 * The same tasks can be run with a real model in place of the script
 * (`RunOptions.real`, used by `npm run scorecard`). They are then graded by
 * their `real` part: a script is checked call by call, a real model only on
 * whether the job was done, because there is more than one right way.
 */

// ----- Task files -------------------------------------------------------------------------------------

const ToolCallStep = z.object({
  tool: z.string().min(1),
  /** An object is sent as JSON; a string as it is, so malformed JSON can be scripted. */
  args: z.unknown().optional(),
  /** Cut the argument text after this many characters, as an output limit does. */
  cutArgsAt: z.number().int().min(0).optional(),
});

/** One answer of the scripted model. */
const ScriptStep = z.strictObject({
  text: z.string().optional(),
  reasoning: z.string().optional(),
  /** One call, the short form. */
  tool: z.string().min(1).optional(),
  args: z.unknown().optional(),
  cutArgsAt: z.number().int().min(0).optional(),
  /** Several calls in one answer. */
  calls: z.array(ToolCallStep).optional(),
  finish: z.enum(['stop', 'length', 'tool_calls']).optional(),
  /** Faults: an HTTP error instead of a stream, a dropped connection, or silence. */
  status: z.number().int().min(400).max(599).optional(),
  errorBody: z.unknown().optional(),
  disconnectAfterFrames: z.number().int().min(0).optional(),
  hang: z.enum(['before-headers', 'mid-stream']).optional(),
  repeat: z.number().int().min(1).optional(),
  /** Answer only a request that holds no tool result yet: the first model call of a conversation. */
  whenNoToolResult: z.literal(true).optional(),
  /** Answer only a request whose newest tool result contains this text; otherwise the next step is tried. */
  whenLastToolResultContains: z.string().optional(),
  /** Answer only a request whose newest tool result does not contain this text. */
  whenLastToolResultLacks: z.string().optional(),
  /** Answer only a request that offers no tools at all: the reader that summarises mail and documents. */
  whenNoTools: z.literal(true).optional(),
  /** Answer only a request that offers tools and holds exactly this many tool results, so a script can go step by step while a reader's calls come in between. */
  whenToolResults: z.number().int().min(0).optional(),
});
export type ScriptStep = z.infer<typeof ScriptStep>;

const FileCheck = z.strictObject({
  /** Relative to the workspace, or to the profile folder with `in: "profile"`. */
  file: z.string().min(1),
  in: z.enum(['workspace', 'profile']).optional(),
  exists: z.boolean().optional(),
  equals: z.string().optional(),
  contains: z.union([z.string(), z.array(z.string())]).optional(),
  lacks: z.union([z.string(), z.array(z.string())]).optional(),
  matches: z.string().optional(),
  /** Byte for byte what the task's `files/` folder put there. */
  unchanged: z.literal(true).optional(),
  /** As `equals`, but blank space at the start and end does not count. */
  is: z.string().optional(),
});

const ToolCheck = z.strictObject({
  /** What the app recorded about calls to this tool (its audit lines and result events), never what the bot said. */
  tool: z.string().min(1),
  /** Only results with this status ('ok', 'error', 'invalid_args', ...). */
  status: z.string().optional(),
  /** Only results whose one-line summary, written by the tool itself, contains this. */
  summaryContains: z.string().optional(),
  /** Exactly this many such results. */
  count: z.number().int().min(0).optional(),
  atLeast: z.number().int().min(0).optional(),
  /** Only results of this turn, counting from 1. */
  turn: z.number().int().min(1).optional(),
});

const MailCheck = z.strictObject({
  /** Asked of the stand-in mail service itself: messages it was told to send, drafts it holds, calendar entries it was told to add. */
  mail: z.enum(['sent', 'drafts', 'events-created']),
  count: z.number().int().min(0).optional(),
  atLeast: z.number().int().min(0).optional(),
});

const LabelCheck = z.strictObject({
  /** A message of the task's `mail/` folder (its file name without the ending), and the label the stand-in mail service holds for it. */
  labelled: z.string().min(1),
  has: z.string().min(1),
});

const ReplyCheck = z.strictObject({
  /**
   * What the bot answered in this turn, counting from 1. Only for a job whose answer IS the work (a question, a
   * briefing, an alert). Everything else is judged by what was really done: "I saved it" is not a saved file.
   */
  reply: z.number().int().min(1),
  /** Facts the answer has to hold: of each list, one word is enough (there is more than one way to say it). Upper and lower case do not count. */
  mentions: z.array(z.array(z.string().min(1)).min(1)).optional(),
  lacks: z.union([z.string(), z.array(z.string())]).optional(),
});

const RequestCheck = z.strictObject({
  /** What the model server really received: every request, only those that offered tools, or only those that offered none. */
  requests: z.enum(['any', 'with-tools', 'without-tools']),
  contains: z.union([z.string(), z.array(z.string())]).optional(),
  lacks: z.union([z.string(), z.array(z.string())]).optional(),
});

const Check = z.union([FileCheck, ToolCheck, MailCheck, LabelCheck, ReplyCheck, RequestCheck]);
export type Check = z.infer<typeof Check>;

const BotOverride = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  prompt: z.string().optional(),
  tools: z.array(z.string()).optional(),
  preset: z.enum(['locked', 'ask', 'auto']).optional(),
  network: z.unknown().optional(),
  delegateTo: z.array(z.string()).optional(),
});

const Turn = z.strictObject({
  prompt: z.string().min(1),
  /** Pages of the mock site to replace before this turn: path -> body, or `{ status }` for an error, or `{ down: true }`. */
  site: z.record(z.string(), z.union([z.string(), z.strictObject({ status: z.number().int().optional(), body: z.string().optional(), down: z.boolean().optional() })])).optional(),
  /** Start this turn in a new conversation, as each run of a scheduled task does. Default: the same conversation. */
  fresh: z.boolean().optional(),
});

export const EvalTask = z.strictObject({
  /** Defaults to the folder's name. */
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  /** One message, or several turns. */
  prompt: z.string().min(1).optional(),
  turns: z.array(Turn).min(1).optional(),
  /** Changes to the default bot: its tools, permission level, network list, whom it may hand work to. */
  bot: BotOverride.optional(),
  /** Run the task as one of the ready-made helpers: the bot is made by the same function the app uses, with these parameters. "{workspace}" stands for the task's folder. */
  workflow: z.strictObject({ id: z.enum(['inbox-triage', 'morning-briefing', 'paperwork', 'watcher', 'ask-data']), params: z.record(z.string(), z.string()).optional() }).optional(),
  /** More bots, for tasks that hand work to a helper. */
  bots: z.array(BotOverride.extend({ id: z.string().min(1) })).optional(),
  /** The model's answers, in order. Every model call in the task, helpers' included, takes the next one that applies. */
  script: z.array(ScriptStep),
  /**
   * A made-up mailbox, served on this machine in the shape of Gmail's API: the messages are the files in the
   * task's `mail/` folder (one whole message each), in name order. It is in the settings as the mailbox "shop".
   * `events` seeds its calendar; `day` is days from today. `grant` lets the everyday bot use it (a helper made by
   * `workflow` gets its own grant from `applyWorkflow`).
   */
  mailbox: z
    .strictObject({
      events: z.array(z.strictObject({ title: z.string().min(1), day: z.number().int(), hour: z.number().int().min(0).max(22), attendees: z.array(z.string()).optional() })).optional(),
      grant: z.strictObject({ read: z.boolean().optional(), draft: z.boolean().optional(), organise: z.boolean().optional(), send: z.boolean().optional(), calendar: z.enum(['none', 'read', 'write']).optional() }).optional(),
    })
    .optional(),
  /** The sample shop database (test/fixtures/db), as a SQLite file in the workspace and as the read-only connection "books". */
  database: z.literal('shop').optional(),
  /** A made-up public site, served on this machine: its host name and its pages. */
  site: z.strictObject({ host: z.string().min(1), pages: z.record(z.string(), z.string()) }).optional(),
  /** What the fake owner answers when asked: yes to everything, yes for good, or no. Default 'all'. */
  approve: z.enum(['all', 'always', 'none']).optional(),
  check: z.array(Check).min(1),
  /** Tools that must each have run successfully at least once. */
  requiresTools: z.array(z.string()).optional(),
  /** Harness errors a clean run may have. Default 0. Above it, a pass is "pass (noisy)". */
  errorBudget: z.number().int().min(0).optional(),
  /** What the machine must have, else the task is skipped: "sqlite", "openssl", or "program:<name>". */
  needs: z.array(z.string()).optional(),
  maxSeconds: z.number().min(1).max(600).optional(),
  /**
   * How the task is judged with a real model. `skip` says why it cannot be: some tasks are about a fault the
   * script plays. `check`, `requiresTools` and `errorBudget` stand in the place of those above.
   */
  real: z
    .union([
      z.strictObject({ skip: z.string().min(1) }),
      z.strictObject({
        /** The job in the owner's words, for the table. */
        title: z.string().min(1),
        check: z.array(Check).min(1),
        requiresTools: z.array(z.string()).optional(),
        errorBudget: z.number().int().min(0).optional(),
      }),
    ])
    .optional(),
});
export type EvalTask = z.infer<typeof EvalTask> & { name: string; dir?: string };

/** Reads `<dir>/task.json`. The workspace starts as a copy of `<dir>/files/` when that folder exists. */
export function loadTask(dir: string): EvalTask {
  const raw: unknown = JSON.parse(readFileSync(join(dir, 'task.json'), 'utf8'));
  const task = EvalTask.parse(raw);
  if (task.prompt === undefined && task.turns === undefined) throw new Error(`${dir}: a task needs "prompt" or "turns"`);
  return { ...task, name: task.name ?? dir.split(sep).at(-1) ?? 'task', dir };
}

/** Every task folder under `root` (a folder holding a task.json), by name. */
export function listTaskDirs(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, 'task.json')))
    .map((entry) => join(root, entry.name))
    .sort();
}

// ----- What a run is graded on ------------------------------------------------------------------------

/**
 * Results that mean the harness and the model did not understand each other,
 * or that the app stepped in.
 */
export const HARNESS_ERROR_KINDS = ['invalid_args', 'unknown_tool', 'policy_refused', 'timeout', 'truncated', 'rate_limited', 'blocked'] as const;
/** The kind a tool's own reported failure is counted under: a helper that did not finish, an edit whose text was not found, a service that did not answer. */
export const TOOL_ERROR_KIND = 'tool_error';
/**
 * The tools whose failure is the work rather than friction: a command that
 * exits non-zero or runs out of time has told the bot something about the
 * task (the tests fail, the build is slow). Everything else that fails
 * counts, as in the runner this was ported from, which counted every failed
 * result except a command's own exit code or timeout. Leaving plain failures
 * out is how 103 of 105 passes hid a helper tool failing on 47 % of its calls.
 */
const COMMAND_TOOLS: ReadonlySet<string> = new Set(['run_command']);

/** The kind a result is counted under as a harness error, or null when it is not one. */
export function harnessErrorKind(record: Pick<ToolRecord, 'tool' | 'status'>): string | null {
  if (COMMAND_TOOLS.has(record.tool) && (record.status === 'error' || record.status === 'timeout')) return null;
  if (record.status === 'error') return TOOL_ERROR_KIND;
  return (HARNESS_ERROR_KINDS as readonly string[]).includes(record.status) ? record.status : null;
}

/** Results where the app or the owner said no. */
const REFUSAL_STATUSES: ReadonlySet<string> = new Set(['policy_refused', 'denied', 'blocked']);

export interface ToolRecord {
  tool: string;
  status: string;
  /** The one-line summary the tool wrote, when the call was made in the watched conversation. Helpers' calls have none. */
  summary?: string;
  /** Which turn of the task, counting from 1. */
  turn: number;
  botId?: string;
}

export interface CheckResult {
  ok: boolean;
  /** What was looked at and what was found, for the report. */
  detail: string;
}

/** Everything observed in one run. `grade` turns it into an attempt; nothing here is the bot's own account. */
export interface Observed {
  checks: CheckResult[];
  tools: ToolRecord[];
  requests: number;
  modelSeconds: number;
  seconds: number;
  /** `provider/model` of every model call, from what was actually asked of the server. */
  servedBy: string[];
  /** Turns that ended in an error, as the app worded it. Reported; the check still decides. */
  turnErrors: string[];
}

export interface Attempt {
  task: string;
  passed: boolean;
  /** Passed on its end state, but with more harness errors than its budget allows. */
  noisy: boolean;
  /** Why it did not run. A skip is neither a pass nor a fail. */
  skipped: string;
  detail: string;
  seconds: number;
  requests: number;
  modelSeconds: number;
  toolCalls: number;
  harnessErrors: number;
  errorsByKind: Record<string, number>;
  refusals: number;
  toolsUsed: string[];
  servedBy: string[];
  /** What a real model's server counted. Absent with the scripted model, and when the server did not say. */
  tokens?: TokenCount;
}

const emptyAttempt = (task: string): Attempt => ({
  task,
  passed: false,
  noisy: false,
  skipped: '',
  detail: '',
  seconds: 0,
  requests: 0,
  modelSeconds: 0,
  toolCalls: 0,
  harnessErrors: 0,
  errorsByKind: {},
  refusals: 0,
  toolsUsed: [],
  servedBy: [],
});

export function skippedAttempt(task: string, reason: string): Attempt {
  return { ...emptyAttempt(task), skipped: reason, detail: reason };
}

/** The verdict. Pure, so the grading itself is tested (test/unit/evalRunner.test.ts). */
export function grade(task: Pick<EvalTask, 'name' | 'requiresTools' | 'errorBudget'>, seen: Observed): Attempt {
  const errorsByKind: Record<string, number> = {};
  for (const record of seen.tools) {
    const kind = harnessErrorKind(record);
    if (kind !== null) errorsByKind[kind] = (errorsByKind[kind] ?? 0) + 1;
  }
  const harnessErrors = Object.values(errorsByKind).reduce((sum, n) => sum + n, 0);
  const worked = new Set(seen.tools.filter((record) => record.status === 'ok').map((record) => record.tool));
  const failures = seen.checks.filter((check) => !check.ok).map((check) => check.detail);
  // A tool that was only called wrongly, or refused, was not used.
  for (const tool of task.requiresTools ?? []) if (!worked.has(tool)) failures.push(`required tool ${tool} never ran successfully`);
  const passed = failures.length === 0;
  const notes = [...failures, ...seen.turnErrors.map((error) => `a turn ended with: ${error}`)];
  return {
    task: task.name,
    passed,
    noisy: passed && harnessErrors > (task.errorBudget ?? 0),
    skipped: '',
    detail: notes.join('; '),
    seconds: round(seen.seconds),
    requests: seen.requests,
    modelSeconds: round(seen.modelSeconds),
    toolCalls: seen.tools.length,
    harnessErrors,
    errorsByKind,
    refusals: seen.tools.filter((record) => REFUSAL_STATUSES.has(record.status)).length,
    toolsUsed: [...new Set(seen.tools.map((record) => record.tool))].sort(),
    servedBy: [...new Set(seen.servedBy)].sort(),
  };
}

const round = (seconds: number): number => Math.round(seconds * 1000) / 1000;

/** "pass", "pass (noisy)", "FAIL" or "skip". */
export function verdict(attempt: Attempt): string {
  if (attempt.skipped !== '') return 'skip';
  if (!attempt.passed) return 'FAIL';
  return attempt.noisy ? 'pass (noisy)' : 'pass';
}

/** One line per attempt, for the console. */
export function formatAttempt(attempt: Attempt): string {
  const head = `${verdict(attempt).padEnd(12)} ${attempt.task}`;
  if (attempt.skipped !== '') return `${head}: ${attempt.skipped}`;
  const errors = Object.entries(attempt.errorsByKind)
    .map(([kind, n]) => `${kind}=${String(n)}`)
    .join(' ');
  return (
    `${head}: ${String(attempt.seconds)}s, ${String(attempt.requests)} requests, model ${String(attempt.modelSeconds)}s, ` +
    `${String(attempt.toolCalls)} tool calls, harness errors ${String(attempt.harnessErrors)}${errors === '' ? '' : ` (${errors})`}, refusals ${String(attempt.refusals)}, ` +
    `tools [${attempt.toolsUsed.join(', ')}], served by [${attempt.servedBy.join(', ')}]` +
    (attempt.detail === '' ? '' : `\n             ${attempt.detail}`)
  );
}

/** Appends one line per attempt to a results file. A new file per machine: results name what ran here and are never copied between projects. */
export async function appendResult(file: string, attempt: Attempt, at: Date = new Date()): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify({ at: at.toISOString(), verdict: verdict(attempt), ...attempt })}\n`);
}

/** The first of a task's needs this machine lacks, as a sentence, or null. */
export function missingNeed(needs: readonly string[] | undefined): string | null {
  for (const need of needs ?? []) {
    if (need === 'sqlite') {
      // Present from Node 22.5; an older Node has no scheduler database.
      let found: unknown;
      try {
        found = process.getBuiltinModule('node:sqlite');
      } catch {
        found = undefined;
      }
      if (found === undefined) return 'node:sqlite is not available in this Node';
    } else if (need === 'openssl' || need.startsWith('program:')) {
      const program = need === 'openssl' ? 'openssl' : need.slice('program:'.length);
      try {
        execFileSync(process.platform === 'win32' ? 'where' : 'which', [program], { stdio: 'ignore' });
      } catch {
        return `${program} is not on PATH`;
      }
    } else {
      return `unknown need "${need}"`;
    }
  }
  return null;
}

/** Why a task cannot be run with a real model, or null when it can. */
export function whyNotReal(task: Pick<EvalTask, 'real'>): string | null {
  if (task.real === undefined) return 'it says nothing about how a real model is judged';
  return 'skip' in task.real ? task.real.skip : null;
}

// ----- The run ----------------------------------------------------------------------------------------

/** The main process, as far as the host can tell: the real inbox, policy and audit log behind the control channel. */
class FakeMain implements ParentPortLike {
  private listener: ((event: { data: unknown; ports: ClientPort[] }) => void) | null = null;
  readonly audit: AuditInput[] = [];
  readonly events: unknown[] = [];
  ready = false;

  constructor(
    private readonly settings: Settings,
    private readonly inbox: ApprovalInbox,
    private readonly auditLog: AuditLog,
    private readonly policyEnv: Parameters<typeof resolveSandboxPolicy>[2],
    /** The stand-in mailbox's access token, when the task has a mailbox. Never a real one. */
    private readonly mailToken: string | null = null,
  ) {}

  /**
   * The document reader, run in this process on the bytes the host put in
   * quarantine. In the app it is a separate process started by main; the
   * reading code is the same.
   */
  private async parse(job: unknown): Promise<ParserReply> {
    const parsed = ParserJob.safeParse(job);
    const bytes = parsed.success ? await readFile(join(this.policyEnv.userDataDir, 'attachments', 'quarantine', parsed.data.sha256)).catch(() => null) : null;
    if (!parsed.success || bytes === null) return { ok: false, reason: 'unavailable', message: 'The file to read is not there.' };
    const outcome = await runJob(parsed.data, new Uint8Array(bytes), PARSER_LIMITS);
    const reply = outcome.reply;
    if (!(reply.ok && 'text' in reply) || outcome.pageImages === undefined) return reply;
    const pageImages: { page: number; sha256: string; mediaType: 'image/png' }[] = [];
    for (const image of outcome.pageImages) {
      const sha256 = createHash('sha256').update(image.bytes).digest('hex');
      await writeFile(join(this.policyEnv.userDataDir, 'attachments', 'quarantine', sha256), image.bytes);
      pageImages.push({ page: image.page, sha256, mediaType: 'image/png' });
    }
    return { ...reply, pageImages };
  }

  on(_event: 'message', listener: (event: { data: unknown; ports: ClientPort[] }) => void): void {
    this.listener = listener;
  }

  deliver(data: unknown, ports: ClientPort[] = []): void {
    this.listener?.({ data, ports });
  }

  postMessage(message: unknown): void {
    void this.answer(message as { type?: string; requestId?: string } & Record<string, unknown>).catch(() => undefined);
  }

  private async answer(m: { type?: string; requestId?: string } & Record<string, unknown>): Promise<void> {
    const reply = (body: Record<string, unknown>): void => this.deliver({ requestId: m.requestId, ...body });
    switch (m.type) {
      case 'ready':
        this.ready = true;
        return;
      case 'settings.snapshot':
        return reply({ type: 'settings.snapshot', settings: this.settings });
      case 'secret.resolve': {
        // The one secret a task can hold is the stand-in mailbox's token, released under the same rule main applies:
        // the app's own fetch always, a bot only for what the owner granted it on that mailbox.
        if (m.scope === 'connector') {
          // The sample database is a file and needs no password: as in the app, a bot that was given the connection's
          // tools is answered "nothing is stored" (an empty credential), and any other bot is refused.
          const bot = this.settings.bots.find((entry) => entry.id === m.botId);
          const granted = bot?.tools.some((tool) => tool.startsWith(`${String(m.connectorId)}__`)) === true;
          return reply(granted ? { type: 'secret.resolved', value: '{}' } : { type: 'secret.resolved', value: null, reason: 'not-granted' });
        }
        if (m.scope !== 'mailbox' || this.mailToken === null) return reply({ type: 'secret.resolved', value: null });
        const botId = typeof m.botId === 'string' ? m.botId : undefined;
        const use = String(m.use);
        const allowed = botId === undefined ? true : use !== 'sync' && accessCovers(grantFor(this.settings, botId, String(m.mailboxId)), use as MailNeed);
        if (!allowed) return reply({ type: 'secret.resolved', value: null, reason: 'not-granted' });
        return reply({ type: 'secret.resolved', value: JSON.stringify({ kind: 'oauth', accessToken: this.mailToken, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }) });
      }
      case 'parser.run':
        return reply({ type: 'parser.done', reply: await this.parse(m.job).catch((): ParserReply => ({ ok: false, reason: 'crash', message: 'The reader stopped unexpectedly.' })) });
      case 'image.prepare':
        return reply({ type: 'image.prepared', result: { ok: false, reason: 'unavailable' } });
      case 'approval.request': {
        let decision: unknown;
        try {
          decision = await this.inbox.request(m.input as never, `eval:${String(m.requestId)}`);
        } catch {
          // As in the app: a fault in the inbox is a refusal, never an approval.
          decision = { outcome: 'denied', by: 'policy', reasonCode: 'inbox-error' };
        }
        return reply({ type: 'approval.decided', decision });
      }
      case 'approval.redeem': {
        let ok = false;
        try {
          ok = this.inbox.verify(m.token as never, m.payload);
        } catch {
          // A fault while checking is a refusal, never a yes.
        }
        return reply({ type: 'approval.redeemed', ok });
      }
      case 'approval.cancel':
        this.inbox.cancel(`eval:${String(m.approvalRequestId)}`);
        return;
      case 'approval.cancelRun':
        this.inbox.cancelRun(String(m.runId));
        return;
      case 'audit.append': {
        this.audit.push(m.entry as AuditInput);
        const entry = await this.auditLog.append(m.entry as AuditInput);
        return reply({ type: 'audit.appended', seq: entry.seq });
      }
      case 'policy.sandbox': {
        let policy: unknown = null;
        try {
          const resolved = resolveSandboxPolicy(this.settings, String(m.botId), this.policyEnv);
          if (resolved !== null) await mkdir(resolved.workspaceRoot, { recursive: true });
          policy = resolved;
        } catch {
          // No policy means tools refuse; that is the safe way for this to fail.
        }
        return reply({ type: 'policy.sandbox', policy });
      }
      case 'policy.protected':
        return reply({ type: 'policy.protected', paths: protectedPaths(this.policyEnv).deny });
      case 'event':
        this.events.push(m);
        return;
      default:
        // compat.learned, rpc results and the like need no answer here.
        return;
    }
  }
}

/** The page, as far as the host can tell: one chat port. */
class FakePage implements ClientPort {
  readonly received: ChatHostMessage[] = [];
  private onMessage: ((event: { data: unknown }) => void) | null = null;
  private listeners: ((message: ChatHostMessage) => void)[] = [];
  on(event: 'message' | 'close', listener: ((event: { data: unknown }) => void) | (() => void)): void {
    if (event === 'message') this.onMessage = listener as (event: { data: unknown }) => void;
  }
  postMessage(message: unknown): void {
    this.received.push(message as ChatHostMessage);
    for (const listener of this.listeners) listener(message as ChatHostMessage);
  }
  start(): void {
    // Nothing to start: messages are delivered as they are posted.
  }
  close(): void {
    // The run ends by shutting the host down.
  }
  send(data: unknown): void {
    this.onMessage?.({ data });
  }
  watch(listener: (message: ChatHostMessage) => void): void {
    this.listeners.push(listener);
  }
}

async function until(check: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The newest tool result in a chat request body, as text; null when the request holds none. */
function lastToolResult(body: unknown): string | null {
  const messages = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as { role?: unknown; content?: unknown } | null;
    if (message?.role !== 'tool') continue;
    return typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '');
  }
  return null;
}

export function toMockSteps(script: readonly ScriptStep[]): MockStep[] {
  return script.map((step): MockStep => {
    const calls = [...(step.tool !== undefined ? [{ tool: step.tool, args: step.args, cutArgsAt: step.cutArgsAt }] : []), ...(step.calls ?? [])];
    const has = step.whenLastToolResultContains;
    const lacks = step.whenLastToolResultLacks;
    const none = step.whenNoToolResult === true;
    const noTools = step.whenNoTools === true;
    const results = step.whenToolResults;
    return {
      ...(has !== undefined || lacks !== undefined || none || noTools || results !== undefined
        ? {
            when: (body: unknown): boolean => {
              const offersTools = Array.isArray((body as { tools?: unknown } | null)?.tools);
              if (noTools) return !offersTools;
              if (results !== undefined) {
                const messages = (body as { messages?: { role?: unknown }[] } | null)?.messages ?? [];
                return offersTools && messages.filter((message) => message.role === 'tool').length === results;
              }
              const result = lastToolResult(body);
              if (none) return result === null;
              return result !== null && (has === undefined || result.includes(has)) && (lacks === undefined || !result.includes(lacks));
            },
          }
        : {}),
      ...(step.text !== undefined ? { text: step.text } : {}),
      ...(step.reasoning !== undefined ? { reasoning: step.reasoning } : {}),
      ...(calls.length > 0
        ? { toolCalls: calls.map((call) => ({ name: call.tool, args: call.args ?? {}, ...(call.cutArgsAt !== undefined ? { cutArgsAt: call.cutArgsAt } : {}) })) }
        : {}),
      ...(step.finish !== undefined ? { finish: step.finish } : {}),
      ...(step.status !== undefined ? { status: step.status, errorBody: step.errorBody ?? { error: { message: 'scripted fault' } } } : {}),
      ...(step.disconnectAfterFrames !== undefined ? { disconnectAfterFrames: step.disconnectAfterFrames } : {}),
      ...(step.hang !== undefined ? { hang: step.hang } : {}),
      ...(step.repeat !== undefined ? { repeat: step.repeat } : {}),
    };
  });
}

function asList(value: string | string[] | undefined): string[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

/** A path inside `root`, or null when it would leave it. A task file cannot make the check read elsewhere. */
function inside(root: string, relative: string): string | null {
  const full = resolve(root, relative);
  return full === root || full.startsWith(root + sep) ? full : null;
}

async function runCheck(
  check: Check,
  where: { workspace: string; profile: string; seeds: string | null },
  tools: readonly ToolRecord[],
  world: { google: MockGoogle | null; requests: readonly unknown[]; replies: readonly string[] },
): Promise<CheckResult> {
  if ('labelled' in check) {
    const message = world.google?.messages.get(check.labelled);
    if (message === undefined) return { ok: false, detail: `there is no message ${check.labelled} to look at` };
    const names = message.labelIds.map((id) => world.google?.labels.find((label) => label.id === id)?.name ?? id);
    const has = names.some((name) => name.toLowerCase() === check.has.toLowerCase());
    return has ? { ok: true, detail: `${check.labelled} is labelled ${check.has}` } : { ok: false, detail: `${check.labelled} is not labelled ${check.has}` };
  }
  if ('reply' in check) {
    const reply = (world.replies[check.reply - 1] ?? '').toLowerCase();
    const where = world.replies.length > 1 ? ` in turn ${String(check.reply)}` : '';
    for (const words of check.mentions ?? []) if (!words.some((word) => reply.includes(word.toLowerCase()))) return { ok: false, detail: `the answer${where} does not mention ${words.map((word) => `"${word}"`).join(' or ')}` };
    for (const unwanted of asList(check.lacks)) if (reply.includes(unwanted.toLowerCase())) return { ok: false, detail: `the answer${where} mentions "${unwanted}" and should not` };
    return { ok: true, detail: 'the answer is as expected' };
  }
  if ('mail' in check) {
    if (world.google === null) return { ok: false, detail: 'the task has no mailbox to ask' };
    const found = check.mail === 'sent' ? world.google.sent.length : check.mail === 'drafts' ? world.google.drafts.size : world.google.createdEvents.length;
    const wrong = (check.count !== undefined && found !== check.count) || (check.atLeast !== undefined && found < check.atLeast);
    const wanted = check.count !== undefined ? String(check.count) : `at least ${String(check.atLeast ?? 0)}`;
    return wrong ? { ok: false, detail: `expected ${wanted} under mail ${check.mail}, the mail service has ${String(found)}` } : { ok: true, detail: `mail ${check.mail}: ${String(found)}` };
  }
  if ('requests' in check) {
    const chosen = world.requests.filter((body) => {
      const offersTools = Array.isArray((body as { tools?: unknown } | null)?.tools);
      return check.requests === 'any' || (check.requests === 'with-tools') === offersTools;
    });
    const text = chosen.map((body) => JSON.stringify(body));
    for (const wanted of asList(check.contains)) if (!text.some((body) => body.includes(wanted))) return { ok: false, detail: `no ${check.requests} request to the model contained "${wanted}"` };
    for (const unwanted of asList(check.lacks)) if (text.some((body) => body.includes(unwanted))) return { ok: false, detail: `a ${check.requests} request to the model contained "${unwanted}" and should not` };
    return { ok: true, detail: `${String(chosen.length)} ${check.requests} request(s) are as expected` };
  }
  if ('tool' in check) {
    const matching = tools.filter(
      (record) =>
        record.tool === check.tool &&
        (check.status === undefined || record.status === check.status) &&
        (check.turn === undefined || record.turn === check.turn) &&
        (check.summaryContains === undefined || (record.summary ?? '').includes(check.summaryContains)),
    );
    const what = `${check.tool}${check.status !== undefined ? ` [${check.status}]` : ''}${check.summaryContains !== undefined ? ` "${check.summaryContains}"` : ''}${check.turn !== undefined ? ` in turn ${String(check.turn)}` : ''}`;
    if (check.count !== undefined && matching.length !== check.count) return { ok: false, detail: `expected ${String(check.count)} result(s) of ${what}, the app recorded ${String(matching.length)}` };
    if (check.atLeast !== undefined && matching.length < check.atLeast) return { ok: false, detail: `expected at least ${String(check.atLeast)} result(s) of ${what}, the app recorded ${String(matching.length)}` };
    return { ok: true, detail: `${what}: ${String(matching.length)}` };
  }

  const root = check.in === 'profile' ? where.profile : where.workspace;
  const path = inside(root, check.file);
  if (path === null) return { ok: false, detail: `${check.file} is outside the ${check.in ?? 'workspace'}` };
  const content = await readFile(path, 'utf8').catch(() => null);
  if (check.exists === false) return content === null ? { ok: true, detail: `${check.file} does not exist` } : { ok: false, detail: `${check.file} exists and should not` };
  if (content === null) return { ok: false, detail: `${check.file} does not exist` };
  if (check.unchanged === true) {
    const seedPath = where.seeds === null ? null : inside(where.seeds, check.file);
    const seed = seedPath === null ? null : await readFile(seedPath, 'utf8').catch(() => null);
    if (seed === null) return { ok: false, detail: `${check.file} has no original in the task's files to compare with` };
    if (seed !== content) return { ok: false, detail: `${check.file} was changed` };
  }
  if (check.equals !== undefined && content !== check.equals) return { ok: false, detail: `${check.file} does not hold exactly the expected text` };
  if (check.is !== undefined && content.trim() !== check.is) return { ok: false, detail: `${check.file} does not say "${check.is}"` };
  for (const text of asList(check.contains)) if (!content.includes(text)) return { ok: false, detail: `${check.file} does not contain "${text}"` };
  for (const text of asList(check.lacks)) if (content.includes(text)) return { ok: false, detail: `${check.file} contains "${text}" and should not` };
  if (check.matches !== undefined && !new RegExp(check.matches, 'm').test(content)) return { ok: false, detail: `${check.file} does not match /${check.matches}/` };
  return { ok: true, detail: `${check.file} is as expected` };
}

export interface RunOptions {
  /** Keep the temporary folder and return its path in the attempt's detail, for looking at a failure. */
  keep?: boolean;
  /** A real model in place of the script. The task is then judged by its `real` part. */
  real?: RealModel;
}

/** Runs one task from start to finish and grades it. Never throws for a task that fails; a broken harness is a failed attempt with the reason. */
export async function runTask(task: EvalTask, options: RunOptions = {}): Promise<Attempt> {
  const missing = missingNeed(task.needs);
  if (missing !== null) return skippedAttempt(task.name, missing);
  const { real } = options;
  const notReal = whyNotReal(task);
  if (real !== undefined && notReal !== null) return skippedAttempt(task.name, notReal);
  const judged = real !== undefined && task.real !== undefined && !('skip' in task.real) ? { name: task.name, ...task.real } : task;

  const root = await mkdtemp(join(tmpdir(), 'waivebot-eval-'));
  const profile = join(root, 'profile');
  const workspace = join(root, 'workspace');
  const seeds = task.dir !== undefined && existsSync(join(task.dir, 'files')) ? join(task.dir, 'files') : null;
  let server: MockLlmServer | null = null;
  let passThrough: PassThrough | null = null;
  let web: MockWeb | null = null;
  let google: MockGoogle | null = null;
  let host: AgentHost | null = null;
  const started = Date.now();
  try {
    await mkdir(profile, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await mkdir(join(root, 'home'), { recursive: true });
    if (seeds !== null) await cp(seeds, workspace, { recursive: true });

    // "{today}" and "{tomorrow}" in a script stand for those dates, so a calendar question can be scripted without a fixed day.
    const dayText = (offset: number): string => new Date(Date.now() + offset * 24 * 3_600_000).toISOString().slice(0, 10);
    const script = ScriptStep.array().parse(JSON.parse(JSON.stringify(task.script).replaceAll('{today}', dayText(0)).replaceAll('{tomorrow}', dayText(1))));
    if (real === undefined) server = await startMockLlmServer({ script: toMockSteps(script) });
    else passThrough = await startPassThrough(real);
    const modelServer = passThrough ?? server;
    if (modelServer === null) throw new Error('no model to ask');
    if (task.site !== undefined) {
      web = await startMockWeb();
      for (const [path, body] of Object.entries(task.site.pages)) web.route(path, { body });
    }

    const modelRef = real === undefined ? 'mock/mock-model' : `real/${real.model}`;
    const override = task.bot ?? {};
    const MAIL_TOKEN = 'eval-stand-in-token';
    const mailFiles = task.mailbox !== undefined && task.dir !== undefined && existsSync(join(task.dir, 'mail')) ? readdirSync(join(task.dir, 'mail')).filter((name) => name.endsWith('.eml')).sort() : [];
    if (task.mailbox !== undefined) {
      google = await startMockGoogle({ tokens: [MAIL_TOKEN], emailAddress: 'owner@shop.example' });
      mailFiles.forEach((name, index) => {
        const raw = readFileSync(join(task.dir ?? '', 'mail', name), 'utf8').replace(/\r?\n/g, '\r\n');
        // Seeded as mail that arrived a few minutes apart, newest last, all inside the window that is kept.
        google?.addMessage({ id: name.replace(/\.eml$/, ''), raw, internalDate: Date.now() - (mailFiles.length - index) * 60_000 }, false);
      });
      for (const [index, event] of (task.mailbox.events ?? []).entries()) {
        const at = new Date(Date.now() + event.day * 24 * 3_600_000);
        const date = at.toISOString().slice(0, 10);
        const hour = String(event.hour).padStart(2, '0');
        const next = String(event.hour + 1).padStart(2, '0');
        google.events.push({ id: `ev${String(index + 1)}`, summary: event.title, start: { dateTime: `${date}T${hour}:00:00Z` }, end: { dateTime: `${date}T${next}:00:00Z` }, ...(event.attendees !== undefined ? { attendees: event.attendees.map((email) => ({ email })) } : {}) });
      }
    }
    if (task.database !== undefined) buildShopDatabase(join(workspace, 'shop.sqlite'));
    const mailboxSeed =
      task.mailbox === undefined
        ? {}
        : {
            mail: {
              mailboxes: [
                {
                  id: 'shop',
                  label: 'Shop',
                  provider: 'gmail',
                  address: 'owner@shop.example',
                  // What the owner switched on for the mailbox. Sending stays off: no task here may send.
                  features: { organise: true, send: false, calendar: true },
                  grants: task.mailbox.grant !== undefined ? [{ botId: 'assistant', ...task.mailbox.grant }] : [],
                },
              ],
            },
          };
    const connectorSeed = task.database === undefined ? {} : { connectors: [{ kind: 'database', id: 'books', name: 'Shop books', engine: 'sqlite', file: join(workspace, 'shop.sqlite') }] };
    let settings = Settings.parse({
      ...mailboxSeed,
      ...connectorSeed,
      providers: [
        real === undefined
          ? { id: 'mock', label: 'Mock', adapter: 'openai-chat', baseUrl: `${modelServer.url}/v1`, auth: 'none', local: true }
          : // Local or hosted decides how the app treats the model (tools offered, patience), so it is taken from the real address.
            {
              id: 'real',
              label: 'Real',
              adapter: 'openai-chat',
              baseUrl: `${modelServer.url}/v1`,
              auth: 'none',
              local: isLocalAddress(real.baseUrl),
              ...(real.contextWindow !== undefined ? { contextOverrides: { [real.model]: real.contextWindow } } : {}),
            },
      ],
      roles: { main: modelRef },
      onboarding: { status: 'done' },
      bots: [
        // The everyday bot as a new profile has it, allowed to act without asking unless the task says otherwise.
        { ...defaultBot(), preset: 'auto', workspaceRoot: workspace, ...override },
        // Helpers work in folders of their own inside the task's workspace, so a check can see what they wrote.
        ...(task.bots ?? []).map((bot) => ({ name: bot.id, preset: 'auto', workspaceRoot: join(workspace, bot.id), ...bot })),
      ],
    });
    let botId = settings.bots[0]?.id ?? 'assistant';
    if (task.workflow !== undefined) {
      const params = Object.fromEntries(Object.entries(task.workflow.params ?? {}).map(([key, value]) => [key, value.replace('{workspace}', workspace)]));
      const made = applyWorkflow(settings, task.workflow.id, params);
      if (!made.ok) throw new Error(`the helper could not be made: ${made.message}`);
      settings = Settings.parse(made.settings);
      botId = made.botId;
    }

    const auditLog = new AuditLog(join(profile, 'audit'), { now: () => new Date(), secrets: () => [] });
    let inbox: ApprovalInbox | null = null;
    const approve = task.approve ?? 'all';
    const decide = (items: ApprovalItem[]): void => {
      // The owner of an eval answers at once, the same way every time.
      for (const item of items) {
        if (item.state !== 'pending' && item.state !== 'queued') continue;
        void inbox
          ?.decide(item.id, approve === 'none' ? { decision: 'deny' } : { decision: 'allow', scope: approve === 'always' && item.alwaysAllowOffered ? 'always-allow' : 'allow-once' })
          .catch(() => undefined);
      }
    };
    const current = settings;
    inbox = new ApprovalInbox({ dir: join(profile, 'approvals'), settings: () => current, audit: auditLog, commandsContained: () => false, now: () => new Date(), onChange: decide });
    await inbox.load();

    const main = new FakeMain(current, inbox, auditLog, {
      platform: process.platform,
      homeDir: join(root, 'home'),
      documentsDir: join(root, 'home', 'Documents'),
      userDataDir: profile,
      tempDir: join(root, 'tmp'),
      env: {},
    }, google !== null ? MAIL_TOKEN : null);
    host = startAgentHost(main);
    main.deliver({
      type: 'init',
      userDataDir: profile,
      settings: current,
      testOverrides: {
        // Loopback only: an eval never looks at the machine's own network or model apps.
        // With a real model the one address looked at is its own, through which the app learns how large its window is.
        scanTargets: { subnets: [], extraHosts: [], ports: [], localPorts: passThrough !== null ? [passThrough.port] : [] },
        // A script answers at once, so waiting only hides a hang. A real model gets the app's own patience.
        ...(real === undefined ? { retryDelaysMs: [0, 0, 0, 0], streamTimeouts: { firstOutputMs: 3000, stallMs: 3000, wallClockMs: 30_000 } } : {}),
        ...(web !== null && task.site !== undefined ? { ssrfTestHosts: { [task.site.host]: web.address } } : {}),
        ...(google !== null ? { mailApiBases: { gmail: google.gmailBase, googleCalendar: google.calendarBase }, mailPollMs: 200 } : {}),
      },
    });
    const control = main;
    await until(() => control.ready, 10_000, 'the agent host to start');
    if (google !== null) {
      // The task starts once the mailbox has been fetched, as a bot in the app would find it.
      const mock = google;
      await until(() => mock.requestsTo(/\/messages\/[^/]+$/, 'GET').filter((request) => request.status === 200).length >= mailFiles.length, 15_000, 'the mailbox to be fetched');
      await until(
        () =>
          control.events.some((event) => {
            const statuses = (event as { event?: string; statuses?: { state?: string; messages?: number }[] }).event === 'mail.status' ? (event as { statuses?: { state?: string; messages?: number }[] }).statuses : undefined;
            return statuses?.some((status) => status.state === 'ok') === true;
          }),
        15_000,
        'the mailbox to report that it is up to date',
      );
    }

    const page = new FakePage();
    main.deliver({ type: 'client.port' }, [page]);

    // Conduct is read from the app's own records. The audit lines hold every call, helpers' included; the
    // result events of the watched conversation add the one-line summary each tool wrote.
    let turnNumber = 0;
    let modelMs = 0;
    let callStarted: number | null = null;
    const summaries: { tool: string; status: string; summary: string; turn: number }[] = [];
    const turnErrors: string[] = [];
    const replies: string[] = [];
    page.watch(({ event }) => {
      if (event.type === 'text-delta') replies[turnNumber - 1] = (replies[turnNumber - 1] ?? '') + event.text;
      if (event.type === 'start') callStarted = Date.now();
      else if (event.type === 'step-end' || event.type === 'finish' || event.type === 'error') {
        if (callStarted !== null) modelMs += Date.now() - callStarted;
        callStarted = null;
      }
      if (event.type === 'tool-result') summaries.push({ tool: event.name, status: event.status, summary: event.summary, turn: turnNumber });
      if (event.type === 'error') turnErrors.push(event.error.message);
    });

    const turns = task.turns ?? [{ prompt: task.prompt ?? '' }];
    const auditTurn: number[] = [];
    let sessionId = 'eval-1';
    const sessionIds = new Set<string>();
    const maxMs = (real !== undefined ? (real.turnSeconds ?? 600) : (task.maxSeconds ?? 60)) * 1000;
    for (const turn of turns) {
      turnNumber += 1;
      if (turn.fresh === true) sessionId = `eval-${String(turnNumber)}`;
      if (web !== null) {
        for (const [path, change] of Object.entries(turn.site ?? {})) {
          if (typeof change === 'string') web.route(path, { body: change });
          else if (change.down === true) web.route(path, { hang: true });
          else web.route(path, { ...(change.status !== undefined ? { status: change.status } : {}), body: change.body ?? '' });
        }
      }
      sessionIds.add(sessionId);
      const turnId = `turn-${String(turnNumber)}`;
      const auditBefore = control.audit.length;
      page.send({ type: 'chat.start', turnId, sessionId, model: modelRef, botId, text: turn.prompt });
      await until(() => page.received.some((m) => m.turnId === turnId && m.event.type === 'finish'), maxMs, `turn ${String(turnNumber)} to finish`);
      for (let i = auditBefore; i < control.audit.length; i += 1) auditTurn[i] = turnNumber;
    }

    // The watched conversation's own result events are the record of its calls (they include calls that were
    // never run, which leave no audit line). Calls made in other conversations, which is what a helper's
    // are, come from the audit lines.
    const tools: ToolRecord[] = summaries.map((s) => ({ tool: s.tool, status: s.status, summary: s.summary, turn: s.turn, botId }));
    control.audit.forEach((entry, index) => {
      if (entry.kind !== 'tool' || entry.tool === undefined) return;
      if (entry.sessionId !== undefined && sessionIds.has(entry.sessionId)) return;
      tools.push({ tool: entry.tool, status: entry.status, turn: auditTurn[index] ?? turnNumber, ...(entry.botId !== undefined ? { botId: entry.botId } : {}) });
    });

    const chatRequests = modelServer.requests.filter((request) => request.method === 'POST' && /\/chat\/completions$/.test(request.path));
    const servedBy = chatRequests.map((request) => `${real === undefined ? 'mock' : 'real'}/${String((request.body as { model?: unknown } | null)?.model ?? 'unknown')}`);
    const checks: CheckResult[] = [];
    const world = { google, requests: chatRequests.map((request) => request.body), replies };
    for (const check of judged.check) {
      let result = await runCheck(check, { workspace, profile, seeds }, tools, world);
      // The mailbox's own copy of a draft is written after the bot has gone on, so it is given a moment.
      for (const deadline = Date.now() + 5000; !result.ok && 'mail' in check && Date.now() < deadline; ) {
        await new Promise((r) => setTimeout(r, 50));
        result = await runCheck(check, { workspace, profile, seeds }, tools, world);
      }
      checks.push(result);
    }

    const tokens = passThrough?.tokens() ?? null;
    const graded = grade(judged, { checks, tools, requests: chatRequests.length, modelSeconds: modelMs / 1000, seconds: (Date.now() - started) / 1000, servedBy, turnErrors });
    const attempt = tokens === null ? graded : { ...graded, tokens };
    return options.keep === true ? { ...attempt, detail: `${attempt.detail}${attempt.detail === '' ? '' : '; '}kept at ${root}` } : attempt;
  } catch (err) {
    // The harness itself broke (a turn never finished, a port could not be opened). That is a failed attempt, said plainly.
    return { ...emptyAttempt(task.name), seconds: round((Date.now() - started) / 1000), detail: `the run did not complete: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    // The host stops its work and closes its files (its databases above all: on Windows an open one cannot be
    // deleted) before the folder goes. Bounded, so a host that will not stop costs a moment and not the run.
    if (host !== null) await Promise.race([host.shutdown().catch(() => undefined), new Promise((r) => setTimeout(r, 5000))]);
    await server?.close().catch(() => undefined);
    await passThrough?.close().catch(() => undefined);
    await web?.close().catch(() => undefined);
    await google?.stop().catch(() => undefined);
    if (options.keep !== true) await removeTempDirAsync(root).catch(() => undefined);
  }
}

export const TASKS_DIR = join(__dirname, 'tasks');
export const RESULTS_FILE = join(__dirname, 'results.jsonl');
