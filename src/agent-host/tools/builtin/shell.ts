import { z } from 'zod';
import { classifyGitArgs } from '../../../shared/gitTrust';
import type { ApprovalRequestInput } from '../../../shared/approvals';
import { holdsAnyProgram } from '../../../shared/sandbox';
import type { CommandRequest, NetworkPolicy, RunnerCapabilities, SandboxPolicy } from '../../../shared/sandbox';
import type { ShellFinding } from '../../../shared/tools';
import type { ApprovalDescriptor, ToolOutput, ToolRunContext, ToolSpec } from '../../contracts';
import { HARD_MAX_TIMEOUT_MS } from '../../sandbox/proc';
import { RUNNER_TEXTS } from '../../sandbox/runner';
import { statusLine } from '../guardrails';
import { LIST_IT_NOTE, NO_OTHER_WAY_NOTE, PERMANENT_NOTE, REFUSAL_PREFIX, RETRY_NOTE, RefusedBeforeAsking, refusalText } from '../refusals';
import { commandKind, commandTiming, deriveTimeout, timingWorkspaceId } from './commandTiming';
import { botWritableRoots, commandUsesGit, gitMayRunAlone, gitNeedsOutside } from './gitRoute';
import { classifyCommand, FINDING_DESCRIPTIONS } from './shellClassifier';
import type { CommandClassification, CommandPart } from './shellClassifier';

const MAX_COMMAND_CHARS = 200_000;
const MAX_STDIN_CHARS = 1_000_000;
/** The longest a Git command may take that goes by a learned rule. */
export const RULE_GIT_TIMEOUT_MS = 240_000;

const Args = z.object({
  command: z
    .string()
    .min(1)
    .max(MAX_COMMAND_CHARS)
    .describe('The command line, exactly as it should be typed into the shell. One task per call; keep it plain, since nested or encoded commands are harder for the user to approve.'),
  cwd: z.string().max(2048).optional().describe('Folder to run in, relative to the workspace folder. Left out, the command runs in the workspace folder itself.'),
  timeout_seconds: z
    .number()
    .positive()
    .optional()
    .describe('How long the command may run before it is stopped. Left out, two minutes. Never more than one hour.'),
  stdin: z.string().max(MAX_STDIN_CHARS).optional().describe('Text to feed the command on its standard input.'),
});
type Args = z.infer<typeof Args>;

/**
 * Exactly what the user approves and exactly what runs. The approval is
 * bound to a hash of this object, and the command handed to the runner is
 * built from this object and nothing else, so the two cannot differ.
 */
export interface RunCommandPayload {
  tool: 'run_command';
  shell: Exclude<CommandRequest['shell'], 'none' | 'cmd'>;
  command: string;
  cwd: string;
  stdin: string | null;
  timeoutMs: number;
  network: NetworkPolicy;
  /**
   * Present, and true, only for a command that runs OUTSIDE the protective container on the owner's yes (a Git
   * command on Windows; gitRoute.ts). Part of what is approved: a yes to the command inside the container is
   * not a yes to the same command outside it.
   */
  outsideContainer?: true;
}

/** What the rule key of a command that runs outside the container starts with. Main holds the same text (approvals/rules.ts). */
export const OUTSIDE_CONTAINER_RULE_PREFIX = 'shell:outside-container:';

/** The sentences the approval card shows for such a command. Fixed text: nothing of the command is in them. */
export const GIT_OUTSIDE_REASON =
  'This is a Git command, and it will run OUTSIDE the protective container. On Windows, Git cannot start inside the container, because a program in there is not allowed to open the “NUL” device that Git needs. So this command runs as an ordinary program under your account: it can read and change whatever your account can, and it can use the internet. That goes for every part of the command line, not only for Git. The app still starts it in the bot’s folder, stops it at its time limit, and switches off Git’s hooks. You are asked about such a command every time, unless you chose to stop being asked for this kind of Git command in this folder after allowing it several times in a row (a command that can throw work away is asked about every time, and so is a push, unless you switched on in Settings that a push can stop asking too). There is no “Always allow” for it, and it never runs in scheduled or unattended work, unless you switched on in Settings that Git goes on while you are away.';

/**
 * Refusals that only this tool gives. Fixed texts in the same form as every
 * other refusal: what was not done, whether that can change, what to do
 * instead.
 */
export const SHELL_REFUSALS = {
  unattendedUncontained: `${REFUSAL_PREFIX}Commands are not run in scheduled or unattended work on this computer, because nothing here keeps a command inside the bot’s folder and nobody is present to approve it. ${PERMANENT_NOTE} ${NO_OTHER_WAY_NOTE} Do the work with the file tools instead, or say in your reply which command the user would need to run. ${LIST_IT_NOTE}`,
  unclassifiable: `${REFUSAL_PREFIX}The app could not check this command, so it was not run. ${RETRY_NOTE} Send it again as one plain command without nesting, or use the file tools instead.`,
  protectedPath: `${REFUSAL_PREFIX}This command names a location that is protected and cannot be read or changed by a bot, so it was not run and nobody was asked. ${PERMANENT_NOTE} Work with files in the workspace folder instead, and leave that location out of the command. ${LIST_IT_NOTE}`,
  empty: `${REFUSAL_PREFIX}There was no command to run. ${RETRY_NOTE} Send the command line in the "command" field.`,
  gitUnattended: `${REFUSAL_PREFIX}This is a Git command, and Git commands are not run in scheduled or unattended work on this computer. On Windows, Git cannot start inside the protective container, so a Git command runs outside it, and only while the user is present. ${PERMANENT_NOTE} ${NO_OTHER_WAY_NOTE} Leave Git out of this task, or say in your reply which Git command the user would need to run or to ask for in a chat. ${LIST_IT_NOTE}`,
  outsideChanged: `${REFUSAL_PREFIX}This Git command was approved to run outside the protective container, and that is no longer how commands run on this computer, so it was not run. ${RETRY_NOTE} Send the command again; the user may be asked again before it runs.`,
  containerChanged: `${REFUSAL_PREFIX}The protective container this command was going to run in is no longer in force on this computer, so it was not run. ${RETRY_NOTE} Send the command again; the user may be asked before it runs.`,
} as const;

export interface RunCommandToolOptions {
  /** Swapped in tests to prove that a classifier that fails closes the call. */
  classify?: typeof classifyCommand;
  platform?: NodeJS.Platform;
  /** Swapped in tests: how a program named by a full path is looked up on disk (gitRoute.ts). */
  realpath?: (path: string) => Promise<string>;
}

type Prepared =
  | { kind: 'refused'; output: ToolOutput }
  | { kind: 'ready'; descriptor: ApprovalDescriptor; payload: RunCommandPayload; capabilities: RunnerCapabilities; timing: Timing; outside: boolean };

/** What the learned time limits need to know about one call. Kind and folder id only: never the command. */
interface Timing {
  kind: string | null;
  workspace: string;
  /** The limit that was asked for, when the one in force is longer because of earlier runs. */
  raisedFromMs?: number;
}

function refused(text: string, status: NonNullable<ToolOutput['status']>, summary: string): Prepared {
  return { kind: 'refused', output: { ok: false, status, modelText: text, summary } };
}

function describe(findings: readonly ShellFinding[]): string {
  return findings.length === 0 ? 'no warning signs' : findings.map((finding) => FINDING_DESCRIPTIONS[finding]).join('; ');
}

/** A part named by what the classifier recognised (program and subcommand), which is checked text, never by its raw words. */
function nameOf(part: CommandPart): string {
  return part.ruleKey.replace(/^shell:/, '');
}

/**
 * Why the user is being asked, part by part. For a command made of several
 * parts it names every part with its labels, and then says which parts
 * carried no warning sign: a refusal or a question that only says "this
 * command is risky" leaves the model (and the user) guessing which half to
 * drop, and the earlier project recorded exactly that guessing.
 */
export function approvalReason(classification: CommandClassification, capabilities: RunnerCapabilities, network: NetworkPolicy, outside = false): string {
  const { parts } = classification;
  const lines: string[] = [];
  if (parts.length === 1) {
    lines.push(`This command (${nameOf(parts[0] as CommandPart)}): ${describe((parts[0] as CommandPart).findings)}.`);
  } else {
    lines.push(`This command has ${parts.length} parts:`);
    parts.forEach((part, index) => lines.push(`${index + 1}. ${nameOf(part)}: ${describe(part.findings)}.`));
    const flagged = parts.map((part, index) => ({ part, n: index + 1 })).filter(({ part }) => part.findings.length > 0);
    const clean = parts.map((part, index) => ({ part, n: index + 1 })).filter(({ part }) => part.findings.length === 0);
    const list = (items: { part: CommandPart; n: number }[]): string => items.map(({ part, n }) => `${n} (${nameOf(part)})`).join(', ');
    if (flagged.length > 0) lines.push(`Parts with warning signs: ${list(flagged)}.`);
    if (clean.length > 0) lines.push(`Parts with no warning signs, which on their own would not have stood out: ${list(clean)}.`);
  }
  if (outside) {
    lines.push(GIT_OUTSIDE_REASON);
  } else if (!capabilities.fsWriteConfined) {
    lines.push('Commands on this computer run without a protective container, so nothing keeps this one inside the bot’s folder. That is why every command asks.');
  } else if (network.mode === 'unrestricted') {
    lines.push('It runs inside a protective container that keeps changes in the bot’s folder. It can use the internet.');
  } else {
    lines.push('It runs inside a protective container that keeps changes in the bot’s folder and has no internet.');
  }
  return lines.join('\n');
}

/**
 * What the model is told when a command of several parts is refused (P-182): every part that carried a warning
 * sign, and the parts that carried none. Without it a model retries by deleting parts one at a time. Parts are
 * named by what the classifier recognised, never by their raw words. A single-part command needs no list.
 */
export function refusalParts(classification: CommandClassification): string | undefined {
  const { parts } = classification;
  if (parts.length < 2) return undefined;
  const numbered = parts.map((part, index) => ({ part, n: index + 1 }));
  const flagged = numbered.filter(({ part }) => part.findings.length > 0);
  const clean = numbered.filter(({ part }) => part.findings.length === 0);
  const lines = [`- the command had ${parts.length} parts, and the answer was for all of them together`];
  if (flagged.length > 0) lines.push(`- parts with warning signs: ${flagged.map(({ part, n }) => `${n} (${nameOf(part)}: ${describe(part.findings)})`).join(', ')}`);
  if (clean.length > 0) lines.push(`- parts with no warning signs: ${clean.map(({ part, n }) => `${n} (${nameOf(part)})`).join(', ')}`);
  if (flagged.length > 0 && clean.length > 0) lines.push('- next step: if the parts without warning signs are enough, send only those as a new command; do not try the parts one at a time');
  return lines.join('\n');
}

/** Whether this is one Git command of a kind a rule can be learned for. The main process decides; this only saves a wait where the answer is no in any case. */
function ruleCouldAnswer(classification: CommandClassification): boolean {
  const [only, more] = classification.parts;
  return only?.args !== undefined && more === undefined && classifyGitArgs(only.args).learnable;
}

/**
 * What `facts.folderWork` says of a command that runs inside the container (shared/approvals.ts). The main
 * process decides by it, at "Full auto" only, and only while it knows the container to be in force itself.
 *
 * What a script does cannot be seen here, so what it could reach decides. With the internet it could download,
 * install and send, which are to be asked about at every level; with another folder open to be changed, it
 * would not be only the bot's own folder it works in. A delete names its places, but a link in the bot's folder
 * may lead to that other folder, so the second goes for it as well.
 */
export function folderWorkFact(classification: CommandClassification, capabilities: RunnerCapabilities, policy: Pick<SandboxPolicy, 'network' | 'writablePaths'>): NonNullable<ApprovalRequestInput['facts']>['folderWork'] {
  if (!holdsAnyProgram(capabilities)) return undefined;
  const flagged = classification.parts.filter((part) => part.findings.length > 0);
  if (flagged.length === 0 || flagged.some((part) => part.folderWork === undefined)) return undefined;
  if (policy.writablePaths.length > 0) return 'folders';
  if (policy.network.mode === 'unrestricted' && flagged.some((part) => part.folderWork === 'script')) return 'internet';
  return 'held';
}

function firstLine(command: string, max: number): string {
  const line = command.trim().split(/\r?\n/, 1)[0] ?? '';
  const more = command.trim().includes('\n');
  return line.length > max ? `${line.slice(0, max)}…` : more ? `${line} …` : line;
}

function section(label: string, text: string): string[] {
  const body = text.replace(/\s+$/, '');
  return body === '' ? [] : [`[${label}]`, body];
}

export function createRunCommandTool(options: RunCommandToolOptions = {}): ToolSpec<Args> {
  const classify = options.classify ?? classifyCommand;
  const platform = options.platform ?? process.platform;
  const shell: RunCommandPayload['shell'] = platform === 'win32' ? 'powershell' : 'sh';

  /**
   * Everything that is decided before a command runs, in one place, so the
   * approval and the run cannot disagree: the approval step and the run step
   * both call this, and the run only goes ahead with what it returns.
   */
  const prepare = async (args: Args, ctx: ToolRunContext): Promise<Prepared> => {
    let capabilities: RunnerCapabilities;
    try {
      capabilities = await ctx.services.runner.capabilities();
    } catch {
      return refused(refusalText('runnerUnavailable'), 'policy_refused', 'Not run: commands cannot be run here');
    }
    if (!capabilities.available) return refused(refusalText('runnerUnavailable'), 'policy_refused', 'Not run: commands cannot be run here');
    // Nobody is there to say yes, and nothing contains the command: it does not run. It is not queued either,
    // because a queued command would run later in a different state of the workspace than it was written for.
    if (ctx.unattended && !capabilities.fsWriteConfined) return refused(SHELL_REFUSALS.unattendedUncontained, 'policy_refused', 'Not run: unattended work cannot run commands on this computer');

    if (args.command.trim() === '') return refused(SHELL_REFUSALS.empty, 'invalid_args', 'Not run: no command was given');

    // Both resolved the same way, so "inside the workspace" compares like with like when the folder is reached through a link.
    const root = await ctx.workspace.resolve('.', 'list');
    const resolved = args.cwd === undefined || args.cwd.trim() === '' ? root : await ctx.workspace.resolve(args.cwd, 'list');
    if (!root.ok) return refused(root.refusal, 'policy_refused', 'Not run: the workspace folder cannot be used');
    if (!resolved.ok) return refused(resolved.refusal, 'policy_refused', 'Not run: the folder cannot be used');
    if (!resolved.insideWorkspace) return refused(refusalText('outsideWorkspace'), 'policy_refused', 'Not run: the folder is outside the workspace');
    const cwd = resolved.abs;

    let classification: CommandClassification;
    try {
      classification = classify(args.command, shell, {
        deniedPaths: ctx.policy.deniedPaths,
        readOnlyPaths: ctx.policy.readOnlyPaths,
        workspaceRoot: root.abs,
        cwd,
        allowedRoots: [...ctx.policy.readablePaths, ...ctx.policy.writablePaths, ctx.policy.scratchDir],
      });
    } catch {
      // A check that broke is not a check that passed. In the earlier project the classifier crashed on 139 of
      // 8,373 recorded commands; each of those must be a refusal, never a command that ran unlabelled.
      return refused(SHELL_REFUSALS.unclassifiable, 'policy_refused', 'Not run: the command could not be checked');
    }
    if (classification.parts.length === 0) return refused(SHELL_REFUSALS.unclassifiable, 'policy_refused', 'Not run: the command could not be checked');
    // A protected place (keys, passwords, the app's own data; or a write into a place that is read-only for bots)
    // is refused here, before anybody is asked, like the file tools refuse it (P-225). It used to be only a label
    // on the approval: where no container hides those places, one "Allow" let the command read them. No mode,
    // rule or answer lifts this.
    if (classification.findings.includes('protected-path')) return refused(SHELL_REFUSALS.protectedPath, 'policy_refused', 'Not run: the command touches a protected location');

    // Git on Windows, where the container may not open the NUL device: the whole command line runs outside
    // the container, and only on the owner's yes for this one command (gitRoute.ts), or, while the owner is at
    // the app, by a rule the main process learned from the owner's own answers. With nobody present there is
    // nobody to give that yes and no rule answers either; the request is not left waiting: it is refused here.
    // Unless the owner switched on that such rules also answer then: the main process is asked, and answers at
    // once, by a rule or with a no.
    let outside = false;
    if (gitNeedsOutside(capabilities) && typeof ctx.services.runner.runOutside === 'function') {
      try {
        outside = await commandUsesGit(classification, { botWritable: botWritableRoots(ctx.policy), ...(options.realpath !== undefined ? { realpath: options.realpath } : {}) });
      } catch {
        return refused(SHELL_REFUSALS.unclassifiable, 'policy_refused', 'Not run: the command could not be checked');
      }
    }
    if (outside && ctx.unattended && !gitMayRunAlone(() => ctx.services.settings())) return refused(SHELL_REFUSALS.gitUnattended, 'policy_refused', 'Not run: Git commands are not run in unattended work on this computer');

    const limits = ctx.policy.limits;
    const wanted = args.timeout_seconds !== undefined ? args.timeout_seconds * 1000 : limits.shellTimeoutMs;
    const ceilingMs = Math.min(limits.maxTimeoutMs, HARD_MAX_TIMEOUT_MS);
    const askedMs = Math.max(1000, Math.min(Math.floor(wanted), ceilingMs));
    // Ledger row P-213: a kind of command that took long here before gets more time than was asked for. The
    // limit is only ever raised, and never past the policy's maximum; with the owner's switch off, or with too
    // little history, it is exactly what was asked for. A fault here must never cost the command.
    const timing: Timing = { kind: null, workspace: '' };
    let timeoutMs = askedMs;
    try {
      const store = commandTiming();
      if (store !== null) {
        timing.kind = commandKind(args.command, shell);
        timing.workspace = timingWorkspaceId(ctx.policy.workspaceRoot);
        if (timing.kind !== null) {
          const learned = deriveTimeout(store.history(timing.kind, timing.workspace), { floorMs: askedMs, ceilingMs }, store.kills(timing.kind, timing.workspace));
          if (learned !== null && learned > askedMs && learned <= ceilingMs) {
            timeoutMs = learned;
            timing.raisedFromMs = askedMs;
          }
        }
      }
    } catch {
      timeoutMs = askedMs;
    }

    const payload: RunCommandPayload = {
      tool: 'run_command',
      shell,
      command: args.command,
      cwd,
      stdin: args.stdin ?? null,
      timeoutMs,
      network: ctx.policy.network,
      ...(outside ? { outsideContainer: true as const } : {}),
    };
    const single = classification.parts.length === 1;
    const detail = refusalParts(classification);
    const folderWork = outside ? undefined : folderWorkFact(classification, capabilities, ctx.policy);
    const descriptor: ApprovalDescriptor = {
      kind: 'command',
      action: 'shell',
      // Outside the container the key is another one, so that no permission remembered for the contained
      // command (`shell:git status`) can ever answer for it, and so that the audit log shows where it ran.
      ruleKey: outside ? `${OUTSIDE_CONTAINER_RULE_PREFIX}${single ? nameOf(classification.parts[0] as CommandPart) : 'compound'}` : single ? (classification.parts[0] as CommandPart).ruleKey : 'shell:compound',
      summary: `Run a command: ${firstLine(args.command, 160)}`,
      payload,
      reason: approvalReason(classification, capabilities, ctx.policy.network, outside),
      ...(detail !== undefined ? { refusalDetail: detail } : {}),
      findings: classification.findings,
      // "Always allow" (and "for this task" by key) is a promise about every later command with this key, and the
      // key is only the program's name. So it is offered for nothing but a single read-only program from the
      // classifier's closed list, with arguments inside the bot's folders, and only while the container is what
      // keeps a command in. A yes to anything else (an unknown program, awk, git, a command with a warning
      // sign) is bound to this exact command: one benign `awk` must never become leave to run any awk script.
      alwaysAllowOffered: !outside && capabilities.fsWriteConfined && classification.findings.length === 0 && single && (classification.parts[0] as CommandPart).grantable,
      ...(outside ? { facts: { outsideContainer: true, ...(ruleCouldAnswer(classification) ? {} : { folderQuiet: false }) } } : folderWork !== undefined ? { facts: { folderWork } } : {}),
    };
    return { kind: 'ready', descriptor, payload, capabilities, timing, outside };
  };

  /** Per call (the arguments object is the call): the plan the approval step last described. */
  const described = new WeakMap<object, Extract<Prepared, { kind: 'ready' }>>();

  return {
    name: 'run_command',
    description:
      platform === 'win32'
        ? 'Runs one command in PowerShell, starting in the workspace folder, and returns its exit code and output. Write PowerShell syntax (pipelines, `;`, `$env:NAME`). The user may be asked before it runs. A non-zero exit code is a result to read, not a failure of this tool. Use the file tools for reading, writing, searching and deleting files (what a command deletes cannot be put back); use this for programs.'
        : 'Runs one command in sh, starting in the workspace folder, and returns its exit code and output. The user may be asked before it runs. A non-zero exit code is a result to read, not a failure of this tool. Use the file tools for reading, writing, searching and deleting files (what a command deletes cannot be put back); use this for programs.',
    category: 'shell',
    effect: 'write',
    schema: Args,
    // The command's own time limit is applied by the runner; this outer one only has to be longer.
    timeoutMs: HARD_MAX_TIMEOUT_MS + 30_000,
    maxInputBytes: 1_300_000,
    maxOutputBytes: 3 * 1024 * 1024,
    network: 'none',
    contentKind: 'command',
    // A command can touch anything in the workspace, so no other call runs beside it.
    sequenceKeys: () => ['shell'],
    available: (offer) => offer.capabilities.available && !offer.chatOnly && !(offer.unattended && !offer.capabilities.fsWriteConfined),

    async approval(args, ctx): Promise<ApprovalDescriptor | null> {
      const prepared = await prepare(args, ctx);
      // A refusal found here is the call's result. `run` is not given a second look at the folder or the
      // runner: if it were, a command refused now could run unasked a moment later when something changed.
      if (prepared.kind === 'refused') {
        described.delete(args);
        throw new RefusedBeforeAsking(prepared.output);
      }
      described.set(args, prepared);
      return prepared.descriptor;
    },

    async run(args, ctx): Promise<ToolOutput> {
      // What runs is the payload that was last described, which is the one whose hash the approval was checked
      // against. Preparing afresh here could yield a different folder than the one the user saw.
      const prepared = described.get(args) ?? (await prepare(args, ctx));
      described.delete(args);
      if (prepared.kind === 'refused') return prepared.output;
      // What was decided about asking was decided for a command held in a container. The container's answer can
      // change once after the app starts (a remembered check that this start's own check does not confirm). If
      // it changed between the decision and now, the command is not run on the weaker runner: it is refused and
      // can be sent again, when it will be judged, and asked about, as an uncontained command.
      if (prepared.outside) {
        // The yes was for a run outside a container that Git cannot start in. Unattended work gets here only
        // where the owner has switched that on (refused above otherwise), which is looked at again: they may
        // have switched it off in between.
        if (ctx.unattended && !gitMayRunAlone(() => ctx.services.settings())) return { ok: false, status: 'policy_refused', modelText: SHELL_REFUSALS.gitUnattended, summary: 'Not run: Git commands are not run in unattended work on this computer' };
        const now = await ctx.services.runner.capabilities().catch(() => null);
        // A rule's yes names the repository it was given for, and the command is held to that one. Without the name it cannot be.
        const unnamed = ctx.allowed?.via === 'rule' && ctx.allowed.repository === undefined;
        if (now === null || !gitNeedsOutside(now) || typeof ctx.services.runner.runOutside !== 'function' || unnamed) {
          return { ok: false, status: 'policy_refused', modelText: SHELL_REFUSALS.outsideChanged, summary: 'Not run: commands no longer run that way on this computer' };
        }
      } else if (prepared.capabilities.fsWriteConfined) {
        const now = await ctx.services.runner.capabilities().catch(() => null);
        if (now === null || !now.fsWriteConfined || (prepared.descriptor.facts?.folderWork !== undefined && !holdsAnyProgram(now))) return { ok: false, status: 'policy_refused', modelText: SHELL_REFUSALS.containerChanged, summary: 'Not run: the protective container is no longer in force' };
      }
      const { payload } = prepared;
      const request: CommandRequest = {
        shell: payload.shell,
        command: payload.command,
        cwd: payload.cwd,
        ...(payload.stdin !== null ? { stdin: payload.stdin } : {}),
        ...(prepared.descriptor.facts?.folderWork !== undefined ? { onlyHeld: true } : {}),
        // Everything else that writes in this folder waits for such a command, and an approval lasts five minutes.
        timeoutMs: ctx.allowed?.repository !== undefined ? Math.min(payload.timeoutMs, RULE_GIT_TIMEOUT_MS) : payload.timeoutMs,
      };
      const result =
        prepared.outside && ctx.services.runner.runOutside !== undefined
          ? await ctx.services.runner.runOutside(request, ctx.policy, ctx.signal, undefined, ctx.allowed?.repository !== undefined ? { repository: ctx.allowed.repository } : undefined)
          : await ctx.services.runner.run(request, ctx.policy, ctx.signal);
      // How long this kind of command took, for the next one. A stopped run is kept apart from the finished
      // ones; a cancelled one says nothing. Only the kind and the time are handed over.
      const { timing } = prepared;
      if (timing.kind !== null && !result.cancelled) {
        try {
          commandTiming()?.record(timing.kind, { durationMs: result.timedOut ? payload.timeoutMs : result.durationMs, timedOut: result.timedOut, exitCode: result.exitCode }, timing.workspace);
        } catch {
          // Timings are a convenience: losing one changes nothing about this result.
        }
      }
      const ui = { kind: 'command' as const, command: firstLine(payload.command, 2000), exitCode: result.exitCode, timedOut: result.timedOut, ...(result.note !== undefined ? { note: { text: result.note.owner, ...(result.note.line !== undefined ? { line: result.note.line } : {}) } } : {}) };
      // A command that ran outside the container had the network, whatever the bot's own setting says: what it
      // printed may be what it fetched, and counts as content from outside (learned trust; tools/executor.ts).
      const meta = (exitCode: number | null): NonNullable<ToolOutput['meta']> => ({ exitCode, ...(prepared.outside ? { outside: 'content' as const } : {}) });
      const output = [...section('stdout', result.stdout), ...section('stderr', result.stderr)];
      if (result.truncated) output.push('[The output was longer than can be kept and was cut.]');
      if (result.note !== undefined) output.push(`[${result.note.bot}]`);

      if (result.cancelled) {
        return { ok: false, status: 'cancelled', modelText: [refusalText('cancelled'), ...output].join('\n'), summary: 'Stopped', ui, meta: meta(null) };
      }
      if (result.timedOut) {
        const seconds = Math.round(payload.timeoutMs / 1000);
        const summary = `The command was stopped after ${seconds} second${seconds === 1 ? '' : 's'} (its time limit)`;
        // "Stopped after 240 seconds" against a request for 30 reads as the request being ignored unless it is explained.
        const raised =
          timing.raisedFromMs === undefined
            ? ''
            : ` The limit was ${Math.round(timing.raisedFromMs / 1000)} seconds as asked, raised by the app because this kind of command has taken longer here before.`;
        return {
          ok: false,
          status: 'timeout',
          modelText: [statusLine(false, `${summary}.${raised} Everything it had started was stopped too. What it did up to then may be incomplete.`), ...output].join('\n'),
          summary,
          ui,
          meta: meta(null),
        };
      }
      if (result.exitCode === null) {
        // It never started. The runner's reason is one of its own fixed texts.
        if (prepared.outside && result.stderr === RUNNER_TEXTS.outsideNotAllowed) {
          return { ok: false, status: 'policy_refused', modelText: SHELL_REFUSALS.outsideChanged, summary: 'Not run: commands no longer run that way on this computer', ui };
        }
        if (result.stderr === RUNNER_TEXTS.notContained) {
          return { ok: false, status: 'policy_refused', modelText: refusalText('runnerUnavailable'), summary: 'Not run: the command could not be contained', ui };
        }
        const why = result.stderr.trim() === '' ? 'The command could not be started.' : result.stderr.trim().split('\n').pop() ?? '';
        return { ok: false, status: 'error', modelText: statusLine(false, why), summary: 'The command could not be started', ui, meta: meta(null) };
      }
      // The program ran and answered. A non-zero exit code is its answer (a search that found nothing exits 1),
      // not a failure of the tool: counting it as one made the loop guard treat normal results as errors.
      const zero = result.exitCode === 0;
      const summary = zero ? 'The command finished (exit code 0)' : `The command finished with exit code ${result.exitCode}`;
      const head = zero
        ? statusLine(true, 'the command ran; exit code 0')
        : statusLine(true, `the command ran; exit code ${result.exitCode}. That is the command’s own answer (for a search it can simply mean "nothing found"); read the output to see what it means`);
      return {
        ok: true,
        status: 'ok',
        modelText: [head, ...(output.length === 0 ? ['(no output)'] : output)].join('\n'),
        summary,
        ui,
        meta: meta(result.exitCode),
      };
    },
  };
}

export const runCommandTool: ToolSpec<Args> = createRunCommandTool();
