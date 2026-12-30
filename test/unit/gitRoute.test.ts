import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { CommandRunner, ToolOutput, ToolRunContext, WorkspaceAccess } from '../../src/agent-host/contracts';
import { buildSystemPrompt, NUL_CLOSED_LINE } from '../../src/agent-host/context/systemPrompt';
import type { SystemPromptInput } from '../../src/agent-host/context/systemPrompt';
import { setBotFolders } from '../../src/agent-host/sandbox/botFolders';
import { findProgram, gitHardeningConfigEnv } from '../../src/agent-host/sandbox/hostProgram';
import { createCommandRunner, restrictedProcessRunner, RUNNER_TEXTS } from '../../src/agent-host/sandbox/runner';
import type { WindowsContainer } from '../../src/agent-host/sandbox/winContainer';
import { coerceArgs } from '../../src/agent-host/tools/argShape';
import { botWritableRoots, commandLineUsesGit, commandUsesGit, gitNeedsOutside, isGitPart } from '../../src/agent-host/tools/builtin/gitRoute';
import { createRunCommandTool, GIT_OUTSIDE_REASON, OUTSIDE_CONTAINER_RULE_PREFIX, runCommandTool, SHELL_REFUSALS } from '../../src/agent-host/tools/builtin/shell';
import type { RunCommandPayload } from '../../src/agent-host/tools/builtin/shell';
import { classifyCommand } from '../../src/agent-host/tools/builtin/shellClassifier';
import { RefusedBeforeAsking } from '../../src/agent-host/tools/refusals';
import { ApprovalInbox } from '../../src/main/approvals/inbox';
import { payloadHash } from '../../src/main/approvals/hash';
import { mustAlwaysAsk, OUTSIDE_CONTAINER_RULE_PREFIX as MAIN_PREFIX, resolveRequest, resolveRule, runsOutsideContainer } from '../../src/main/approvals/rules';
import { actionWords } from '../../src/renderer/src/features/activity/describe';
import { actionFields, askedEveryTime, describeContainment, offersAlways, OUTSIDE_CONTAINER_LABEL, warningLabels } from '../../src/renderer/src/features/approvals/describe';
import { ApprovalRequestInput } from '../../src/shared/approvals';
import { defaultBot } from '../../src/shared/bots';
import type { ApprovalItem, Grant } from '../../src/shared/approvals';
import type { AuditInput } from '../../src/shared/audit';
import { commandsAreContained } from '../../src/shared/sandbox';
import type { CommandRequest, CommandResult, RunnerCapabilities, SandboxPolicy } from '../../src/shared/sandbox';
import { Settings } from '../../src/shared/settings';
import { NO_SYMLINKS, removeTempDir, removeTempDirAsync, WINDOWS as ON_WINDOWS } from '../fixtures/platform';
import { WAIT_MS } from '../fixtures/waits';

/**
 * Git on Windows where the container may not open the NUL device: a Git command is put to the owner every
 * time and runs outside the container on their yes. Everything here runs on any system, with made-up runners;
 * the same route against the real container is in winContainerReal.test.ts.
 */

const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wb-gitroute-')));
afterAll(() => removeTempDir(base));

const WINDOWS: RunnerCapabilities = { kind: 'windows-sandbox', available: true, fsWriteConfined: true, fsReadDenied: true, networkOff: true, networkAllowlist: false, processTreeKill: true, verifiedHere: true, note: '' };
const WINDOWS_NUL_CLOSED: RunnerCapabilities = { ...WINDOWS, nulDeviceClosed: true };
const LINUX: RunnerCapabilities = { ...WINDOWS, kind: 'linux-namespaces' };
const PLAIN: RunnerCapabilities = { ...WINDOWS, kind: 'restricted-process', fsWriteConfined: false, fsReadDenied: false, networkOff: false };

const WS = 'C:\\Users\\tester\\Documents\\bot';
const SCRATCH = 'C:\\Users\\tester\\AppData\\Roaming\\waivebot\\scratch\\s1';
const ROOTS = { botWritable: [WS, SCRATCH], realpath: (path: string) => Promise.resolve(path) };
const ps = (command: string) => classifyCommand(command, 'powershell', { deniedPaths: [], workspaceRoot: WS, homeDir: 'C:\\Users\\tester' });
const usesGit = (command: string): Promise<boolean> => commandUsesGit(ps(command), ROOTS);

describe('what counts as a Git command', () => {
  it.each([
    'git --version',
    'git status',
    'git.exe status',
    'GIT.EXE status',
    'Git status',
    '& git status',
    '& "C:\\Program Files\\Git\\cmd\\git.exe" status',
    '"C:\\Program Files\\Git\\cmd\\git.exe" | Out-Null; & \'C:\\Program Files\\Git\\bin\\git.exe\' log',
    'C:\\Tools\\Git\\cmd\\git.exe log --oneline',
    'C:/Tools/Git/cmd/git.exe log',
    'git log --oneline | Select-Object -First 5',
    'Get-ChildItem | Out-Null; git add -A; git commit -m "work"',
    'Set-Location reports; git init',
    'if (Test-Path .git) { git status }',
    '$out = git rev-parse HEAD',
    'Write-Output (git rev-parse HEAD)',
    'git status 2>&1 | Out-String',
  ])('is one: %s', async (command) => {
    expect(await usesGit(command)).toBe(true);
  });

  it.each([
    // Other programs whose names merely begin with, end in or contain the word.
    'gitk',
    'gitk --all',
    'git-lfs version',
    'legit status',
    'git2 status',
    'gitui',
    'mygit.exe status',
    // A file with the word in its name, given to another program.
    'Get-Content git.txt',
    'Get-Content .\\git',
    'notepad git.exe',
    // The word in a value, not as a program.
    'Write-Output "git status"',
    '"git"',
    'Write-Output git',
    // Scripts called git are scripts.
    'git.cmd status',
    'git.bat status',
    '.\\git.ps1',
    // A program in the bot's own folder, however it is named: it is the bot's file, and stays inside.
    '.\\git.exe status',
    'tools\\git.exe status',
    '& .\\git.exe status',
    `& "${WS}\\git.exe" status`,
    `${WS}\\tools\\git.exe status`,
    `& "${WS.toUpperCase()}\\GIT.EXE" status`,
    `& "${WS}\\..\\bot\\git.exe" status`,
    `& "${SCRATCH}\\home\\git.exe" status`,
    // Reached through something the classifier does not see into: it stays inside, and fails there with the known message.
    'cmd /c git status',
    'Start-Process git -ArgumentList status',
    'powershell -Command "git status"',
    '$g = "git"; & $g status',
    '& $env:ProgramFiles\\Git\\cmd\\git.exe status',
    'Invoke-Expression "git status"',
    'Get-ChildItem',
  ])('is not one: %s', async (command) => {
    expect(await usesGit(command)).toBe(false);
  });

  it('a full path counts only for a file that exists and is not in a folder the bot can write to, as the disk says and not as the path is spelled', async () => {
    const part = { program: 'git', programPath: 'C:\\PROGRA~1\\Git\\cmd\\git.exe' };
    expect(await isGitPart(part, ROOTS)).toBe(true);
    // The file is not there.
    expect(await isGitPart(part, { ...ROOTS, realpath: () => Promise.reject(new Error('ENOENT')) })).toBe(false);
    // A short name or a link that really leads into the bot's folder.
    expect(await isGitPart({ program: 'git', programPath: 'C:\\Users\\tester\\DOCUME~1\\bot\\git.exe' }, { ...ROOTS, realpath: (path) => Promise.resolve(path.replace('DOCUME~1', 'Documents')) })).toBe(false);
    expect(await isGitPart({ program: 'git', programPath: 'D:\\link\\git.exe' }, { ...ROOTS, realpath: (path) => Promise.resolve(path.startsWith('D:\\link') ? `${WS}\\x\\git.exe` : path) })).toBe(false);
    // The bot's folder is itself reached through a link.
    expect(await isGitPart({ program: 'git', programPath: 'E:\\real\\git.exe' }, { ...ROOTS, realpath: (path) => Promise.resolve(path === WS ? 'E:\\real' : path) })).toBe(false);
    // A bare name has no path to look at; any other program is never Git.
    expect(await isGitPart({ program: 'git' }, ROOTS)).toBe(true);
    expect(await isGitPart({ program: 'gitk' }, ROOTS)).toBe(false);
    expect(await isGitPart({ program: 'node', programPath: 'C:\\x\\git.exe' }, ROOTS)).toBe(false);
  });

  it('a git.exe in the folder of any other bot is that bot’s file too, and none counts while those folders are not known', async () => {
    const OTHER = 'C:\\Users\\tester\\Documents\\other';
    const program = 'C:\\Program Files\\Git\\cmd\\git.exe';
    const at = (programPath: string, realpath = ROOTS.realpath): Promise<boolean> => isGitPart({ program: 'git', programPath }, { ...ROOTS, realpath });
    try {
      expect(await at(`${OTHER}\\tools\\git.exe`)).toBe(true);
      setBotFolders(() => Promise.resolve([OTHER]));
      expect(await at(`${OTHER}\\tools\\git.exe`)).toBe(false);
      expect(await at('D:\\link\\git.exe', (path) => Promise.resolve(path.replace('D:\\link', OTHER)))).toBe(false);
      expect(await usesGit(`& "${OTHER}\\git.exe" status`)).toBe(false);
      expect(await at(program)).toBe(true);
      setBotFolders(null);
      expect(await at(program)).toBe(false);
      // The bare name is found by the shell, and stays what it was.
      expect(await usesGit('git status')).toBe(true);
    } finally {
      setBotFolders(() => Promise.resolve([]));
    }
  });

  it('a folder whose name begins with two dots lies in the bot’s folder like any other', async () => {
    expect(await usesGit(`& "${WS}\\..x\\git.exe" status`)).toBe(false);
  });

  // On Windows "/tools/git.exe" is on whichever drive the command stands on.
  it.runIf(ON_WINDOWS)('a path without its drive is no full path', async () => {
    expect(await isGitPart({ program: 'git', programPath: '/tools/git.exe' }, ROOTS)).toBe(false);
  });

  it('a git.exe on another computer is not Git and is not even looked up; nor is one behind a drive letter that leads there', async () => {
    const looked: string[] = [];
    const watching = { ...ROOTS, realpath: (path: string) => (looked.push(path), Promise.resolve(path)) };
    // This computer's own folders have such a name too: the first is the bot's own.
    for (const path of [`\\\\localhost\\C$${WS.slice(2)}\\git.exe`, '\\\\files.example\\tools\\git.exe', '//files.example/tools/git.exe', '\\\\?\\C:\\Program Files\\Git\\cmd\\git.exe']) {
      expect(await commandUsesGit(ps(`& "${path}" status`), watching), path).toBe(false);
      expect(await isGitPart({ program: 'git', programPath: path }, watching), path).toBe(false);
    }
    // Nor in the bot's own folder, whose links may lead there.
    for (const path of [`${WS}\\link\\git.exe`, `${SCRATCH}\\link\\git.exe`]) expect(await isGitPart({ program: 'git', programPath: path }, watching), path).toBe(false);
    expect(looked).toEqual([]);
    expect(await isGitPart({ program: 'git', programPath: 'S:\\git.exe' }, { ...ROOTS, realpath: (path) => Promise.resolve(path.replace('S:', '\\\\files.example\\tools')) })).toBe(false);
  });

  // The links on the way are read from the disk itself.
  it.skipIf(NO_SYMLINKS || ON_WINDOWS)('a way to Git that leads through a bot’s folder and out again is the bot’s to turn', async () => {
    const at = join(base, 'through');
    for (const name of ['bot', 'real', 'mine']) mkdirSync(join(at, name), { recursive: true });
    writeFileSync(join(at, 'real', 'git'), '');
    symlinkSync(join(at, 'real'), join(at, 'bot', 'turn'));
    symlinkSync(join(at, 'bot', 'turn'), join(at, 'mine', 'tools'));
    const git = (path: string): Promise<boolean> => isGitPart({ program: 'git', programPath: path }, { botWritable: [join(at, 'bot')] });
    expect(await git(join(at, 'real', 'git'))).toBe(true);
    expect(await git(join(at, 'mine', 'tools', 'git'))).toBe(false);
    // The same on the real disk for another bot's folder, and for the check command of a workflow.
    const check = (): Promise<boolean> => commandLineUsesGit(`${join(at, 'real', 'git')} status`, 'sh', { workspaceRoot: join(at, 'bot'), writablePaths: [], scratchDir: join(at, 'scratch'), deniedPaths: [] });
    expect(await check()).toBe(true);
    setBotFolders(() => Promise.resolve([join(at, 'real')]));
    try {
      expect(await check()).toBe(false);
    } finally {
      setBotFolders(() => Promise.resolve([]));
    }
  });

  it('a program started without a shell is judged the same way', async () => {
    const none = (command: string) => commandUsesGit(classifyCommand(command, 'none', { deniedPaths: [], workspaceRoot: WS }), ROOTS);
    expect(await none('git')).toBe(true);
    expect(await none('git.exe')).toBe(true);
    expect(await none('C:\\Program Files\\Git\\cmd\\git.exe')).toBe(true);
    expect(await none(`${WS}\\git.exe`)).toBe(false);
    expect(await none('gitk')).toBe(false);
    expect(await none('node')).toBe(false);
  });

  it('a command line that has not been classified yet is asked the same question (a workflow\'s check command)', async () => {
    const policy = { workspaceRoot: WS, writablePaths: [], scratchDir: SCRATCH, deniedPaths: [] };
    expect(await commandLineUsesGit('git diff --quiet', 'powershell', policy)).toBe(true);
    expect(await commandLineUsesGit('Test-Path report.md', 'powershell', policy)).toBe(false);
    expect(botWritableRoots({ workspaceRoot: WS, writablePaths: ['D:\\out'], scratchDir: SCRATCH })).toEqual([WS, 'D:\\out', SCRATCH]);
  });

  it('the route exists only where the Windows container is in force and may not open NUL', () => {
    expect(gitNeedsOutside(WINDOWS_NUL_CLOSED)).toBe(true);
    expect(gitNeedsOutside(WINDOWS)).toBe(false);
    expect(gitNeedsOutside({ ...WINDOWS_NUL_CLOSED, available: false })).toBe(false);
    expect(gitNeedsOutside({ ...WINDOWS_NUL_CLOSED, fsWriteConfined: false })).toBe(false);
    expect(gitNeedsOutside({ ...LINUX, nulDeviceClosed: true })).toBe(false);
    expect(gitNeedsOutside({ ...PLAIN, nulDeviceClosed: true })).toBe(false);
    // The container still counts as containing commands: what runs outside it is asked about each time.
    expect(commandsAreContained(WINDOWS_NUL_CLOSED)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The command tool
// ---------------------------------------------------------------------------

const OK_RESULT: CommandResult = { exitCode: 0, stdout: 'git version 2.47.0.windows.1\n', stderr: '', truncated: false, timedOut: false, cancelled: false, durationMs: 5 };

/** Settings as the command tool reads them: only what the owner switched on for learned Git rules matters to it. */
const learningSettings = (learning: { enabled?: boolean; gitAlone?: boolean; gitPush?: boolean }) => () => Settings.parse({ approvals: { learning } });

interface Fixture {
  ctx: ToolRunContext;
  policy: SandboxPolicy;
  inside: CommandRequest[];
  outside: CommandRequest[];
  /** What came with each of them for a command a rule answered. */
  byRule: ({ repository: string } | undefined)[];
  set(next: RunnerCapabilities): void;
}

function fixture(name: string, capabilities: RunnerCapabilities, options: { unattended?: boolean; noRoute?: boolean; outsideResult?: CommandResult; settings?: () => Settings } = {}): Fixture {
  const dir = join(base, name);
  const root = join(dir, 'workspace');
  mkdirSync(root, { recursive: true });
  const policy: SandboxPolicy = {
    botId: 'assistant',
    workspaceRoot: root,
    readablePaths: [],
    writablePaths: [],
    deniedPaths: [join(dir, 'appdata')],
    readOnlyPaths: [],
    scratchDir: join(dir, 'scratch'),
    stateDir: join(dir, 'state'),
    network: { mode: 'off' },
    envAllowlist: [],
    limits: { defaultTimeoutMs: 30_000, shellTimeoutMs: 120_000, maxTimeoutMs: 3_600_000, maxStdoutBytes: 2 * 1024 * 1024, maxStderrBytes: 512 * 1024 },
    preset: 'ask',
  };
  let now = capabilities;
  const inside: CommandRequest[] = [];
  const outside: CommandRequest[] = [];
  const byRule: Fixture['byRule'] = [];
  const runner: CommandRunner = {
    capabilities: () => Promise.resolve(now),
    run: (request) => {
      inside.push(request);
      return Promise.resolve(OK_RESULT);
    },
    ...(options.noRoute === true
      ? {}
      : {
          runOutside: (request, _policy, _signal, _onOutput, rule) => {
            outside.push(request);
            byRule.push(rule);
            return Promise.resolve(options.outsideResult ?? OK_RESULT);
          },
        }),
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
  const ctx = { botId: 'assistant', unattended: options.unattended === true, signal: new AbortController().signal, policy, workspace, services: { runner, ...(options.settings !== undefined ? { settings: options.settings } : {}) } } as unknown as ToolRunContext;
  return { ctx, policy, inside, outside, byRule, set: (next) => (now = next) };
}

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

describe('run_command: a Git command where the Windows container may not open NUL', () => {
  it('asks, says on the card that it runs outside the container and what that means, offers no "always", and binds the yes to that route', async () => {
    const { ctx } = fixture('asks', WINDOWS_NUL_CLOSED);
    const descriptor = await psTool.approval?.(parse({ command: 'git --version' }), ctx);
    expect(descriptor).toMatchObject({ kind: 'command', action: 'shell', alwaysAllowOffered: false, facts: { outsideContainer: true }, findings: [] });
    expect(descriptor?.ruleKey).toBe(`${OUTSIDE_CONTAINER_RULE_PREFIX}git`);
    expect((descriptor?.payload as RunCommandPayload).outsideContainer).toBe(true);
    expect(descriptor?.reason).toContain(GIT_OUTSIDE_REASON);
    expect(descriptor?.reason).not.toMatch(/runs inside a protective container/);
    expect(GIT_OUTSIDE_REASON).toMatch(/OUTSIDE the protective container/);
    expect(GIT_OUTSIDE_REASON).toMatch(/Git cannot start inside the container/);
    expect(GIT_OUTSIDE_REASON).toMatch(/can read and change whatever your account can/);
    expect(GIT_OUTSIDE_REASON).toMatch(/no “Always allow”/);
    expect(GIT_OUTSIDE_REASON).toMatch(/never runs in scheduled or unattended work, unless you switched on in Settings/);
    expect(GIT_OUTSIDE_REASON).toMatch(/throw work away is asked about every time, and so is a push, unless you switched on in Settings/);
    // The host and the main process must name the same key.
    expect(MAIN_PREFIX).toBe(OUTSIDE_CONTAINER_RULE_PREFIX);
  });

  it('a read-only Git command that could be "always allowed" inside a container cannot be here, and its key is another one', async () => {
    const inside = await psTool.approval?.(parse({ command: 'git status' }), fixture('key-inside', WINDOWS).ctx);
    const outside = await psTool.approval?.(parse({ command: 'git status' }), fixture('key-outside', WINDOWS_NUL_CLOSED).ctx);
    expect(inside?.ruleKey).toBe('shell:git status');
    expect(inside?.facts).toBeUndefined();
    expect((inside?.payload as RunCommandPayload).outsideContainer).toBeUndefined();
    expect(outside?.ruleKey).toBe('shell:outside-container:git status');
    expect(outside?.alwaysAllowOffered).toBe(false);
    // Not the same action: a yes to one is not a yes to the other.
    expect(payloadHash(inside?.payload)).not.toBe(payloadHash(outside?.payload));
  });

  it('runs the approved command through the uncontained route, whole, and nothing through the container', async () => {
    const { ctx, inside, outside, policy } = fixture('runs', WINDOWS_NUL_CLOSED);
    const args = parse({ command: 'git init; git add -A; git commit -m "first"', timeout_seconds: 30 });
    const descriptor = await psTool.approval?.(args, ctx);
    expect(descriptor?.ruleKey).toBe('shell:outside-container:compound');
    const result = await psTool.run(args, ctx);
    expect(result).toMatchObject({ ok: true, status: 'ok', meta: { exitCode: 0 } });
    expect(inside).toEqual([]);
    expect(outside).toEqual([{ shell: 'powershell', command: 'git init; git add -A; git commit -m "first"', cwd: policy.workspaceRoot, timeoutMs: 30_000 }]);
  });

  it('a command that a rule answered is held to the repository the rule was asked about; without its name it does not run', async () => {
    const { ctx, outside, byRule } = fixture('by-rule', WINDOWS_NUL_CLOSED);
    const run = (allowed: ToolRunContext['allowed']): Promise<ToolOutput> => psTool.run(parse({ command: 'git status' }), { ...ctx, allowed });
    expect(await run({ via: 'rule', repository: 'C:\\ws\\shop' })).toMatchObject({ ok: true });
    // The owner's own yes for this one command needs none: they saw it, with what was found in the repository.
    expect(await run({ via: 'user' })).toMatchObject({ ok: true });
    expect(byRule).toEqual([{ repository: 'C:\\ws\\shop' }, undefined]);
    expect(await run({ via: 'rule' })).toMatchObject({ ok: false, status: 'policy_refused', modelText: SHELL_REFUSALS.outsideChanged });
    expect(outside).toHaveLength(2);
    // By rule it may take four minutes at most, because other calls wait for it. One the owner allowed keeps its time.
    const long = (allowed: ToolRunContext['allowed']): Promise<ToolOutput> => psTool.run(parse({ command: 'git fetch', timeout_seconds: 600 }), { ...ctx, allowed });
    await long({ via: 'rule', repository: 'C:\\ws\\shop' });
    await long({ via: 'user' });
    expect(outside.slice(2).map((request) => request.timeoutMs)).toEqual([240_000, 600_000]);
  });

  it('says for which commands a rule could answer, so that nobody waits for the others', async () => {
    const { ctx } = fixture('could', WINDOWS_NUL_CLOSED);
    const facts = async (command: string): Promise<unknown> => (await psTool.approval?.(parse({ command }), ctx))?.facts;
    for (const command of ['git status', 'git pull origin main', 'git commit -m "x"']) expect(await facts(command), command).toEqual({ outsideContainer: true });
    for (const command of ['git push', 'git reset --hard', 'git status; git log', 'git add $x']) expect(await facts(command), command).toEqual({ outsideContainer: true, folderQuiet: false });
  });

  it('M2: what a command printed outside the container is marked as content from outside, whatever the bot\'s network setting; inside it is not', async () => {
    // The bot's own network setting is "off" here (the fixture's policy). Outside the container that setting
    // holds nothing back: a fetch, a pull or a log of fetched commits prints what somebody else wrote.
    const { ctx, policy } = fixture('marks', WINDOWS_NUL_CLOSED);
    expect(policy.network).toEqual({ mode: 'off' });
    const fetched = await psTool.run(parse({ command: 'git fetch origin' }), ctx);
    expect(fetched.meta).toMatchObject({ exitCode: 0, outside: 'content' });
    // The same command line kept inside the container says nothing of the kind.
    const inside = fixture('marks-inside', WINDOWS);
    const kept = await psTool.run(parse({ command: 'git fetch origin' }), inside.ctx);
    expect(kept.meta).toEqual({ exitCode: 0 });
    const other = await psTool.run(parse({ command: 'Get-ChildItem' }), ctx);
    expect(other.meta).toEqual({ exitCode: 0 });
  });

  it('one Git part sends the whole command line outside, and the card says so for every part', async () => {
    const { ctx, inside, outside } = fixture('mixed', WINDOWS_NUL_CLOSED);
    const args = parse({ command: 'Get-ChildItem | Out-Null; git status' });
    const descriptor = await psTool.approval?.(args, ctx);
    // No rule can answer such a line, so nothing waits for the folder either.
    expect(descriptor?.facts).toEqual({ outsideContainer: true, folderQuiet: false });
    expect(descriptor?.reason).toMatch(/every part of the command line, not only for Git/);
    await psTool.run(args, ctx);
    expect(inside).toEqual([]);
    expect(outside).toHaveLength(1);
  });

  it('everything that is not Git stays inside the container, as before', async () => {
    for (const command of ['Get-ChildItem', 'gitk', 'legit status', 'Get-Content git.txt', 'cmd /c git status', '.\\git.exe status']) {
      const { ctx, inside, outside } = fixture(`stays-${command.replace(/[^a-z]/gi, '')}`, WINDOWS_NUL_CLOSED);
      const args = parse({ command });
      const descriptor = await psTool.approval?.(args, ctx);
      expect(descriptor?.facts, command).toBeUndefined();
      expect(descriptor?.ruleKey.startsWith(OUTSIDE_CONTAINER_RULE_PREFIX), command).toBe(false);
      expect((descriptor?.payload as RunCommandPayload).outsideContainer, command).toBeUndefined();
      await psTool.run(args, ctx);
      expect(outside, command).toEqual([]);
      expect(inside, command).toHaveLength(1);
    }
    // And "always" is still offered there for what it was offered for.
    expect((await psTool.approval?.(parse({ command: 'Get-ChildItem' }), fixture('stays-always', WINDOWS_NUL_CLOSED).ctx))?.alwaysAllowOffered).toBe(true);
  });

  it('Git runs inside like any other program where NUL is open, on Linux, and where no container is in force', async () => {
    for (const [name, capabilities] of [['open', WINDOWS], ['linux', LINUX], ['plain', PLAIN]] as const) {
      const { ctx, inside, outside } = fixture(`normal-${name}`, capabilities);
      const tool = name === 'linux' ? createRunCommandTool({ platform: 'linux' }) : psTool;
      const args = parse({ command: 'git status' });
      const descriptor = await tool.approval?.(args, ctx);
      expect(descriptor?.ruleKey, name).toBe('shell:git status');
      expect(descriptor?.facts, name).toBeUndefined();
      await tool.run(args, ctx);
      expect(outside, name).toEqual([]);
      expect(inside, name).toHaveLength(1);
    }
  });

  it('puts a Git command of unattended work to the main process only where the owner switched on that Git goes on while they are away, and looks again before it runs', async () => {
    // Off, learning off altogether, or settings that cannot be read: refused as ever.
    const faulty = (): Settings => {
      throw new Error('no settings');
    };
    for (const [name, settings] of [['off', learningSettings({ gitPush: true })], ['learning-off', learningSettings({ enabled: false, gitAlone: true })], ['fault', faulty]] as const) {
      const { ctx, outside } = fixture(`alone-${name}`, WINDOWS_NUL_CLOSED, { unattended: true, settings });
      const args = parse({ command: 'git status' });
      expect(await refusedEarly(psTool.approval?.(args, ctx)), name).toMatchObject({ status: 'policy_refused', modelText: SHELL_REFUSALS.gitUnattended });
      expect(await psTool.run(args, ctx), name).toMatchObject({ status: 'policy_refused', modelText: SHELL_REFUSALS.gitUnattended });
      expect(outside, name).toEqual([]);
    }
    // On: the same request as with somebody there, for the main process to decide.
    let on = learningSettings({ gitAlone: true });
    const { ctx, inside, outside } = fixture('alone-on', WINDOWS_NUL_CLOSED, { unattended: true, settings: () => on() });
    const args = parse({ command: 'git status' });
    expect(await psTool.approval?.(args, ctx)).toMatchObject({ kind: 'command', action: 'shell', ruleKey: 'shell:outside-container:git status', alwaysAllowOffered: false, facts: { outsideContainer: true } });
    expect(await psTool.run(args, ctx)).toMatchObject({ ok: true });
    expect(outside).toHaveLength(1);
    // Switched off between the yes and the run: not run.
    await psTool.approval?.(args, ctx);
    on = learningSettings({});
    expect(await psTool.run(args, ctx)).toMatchObject({ status: 'policy_refused', modelText: SHELL_REFUSALS.gitUnattended });
    expect(outside).toHaveLength(1);
    expect(inside).toEqual([]);
  });

  it('refuses a Git command in unattended work with a plain reason, before anybody is asked, and runs nothing', async () => {
    const { ctx, inside, outside } = fixture('unattended', WINDOWS_NUL_CLOSED, { unattended: true });
    const args = parse({ command: 'git pull' });
    const output = await refusedEarly(psTool.approval?.(args, ctx));
    expect(output).toMatchObject({ ok: false, status: 'policy_refused', modelText: SHELL_REFUSALS.gitUnattended });
    expect(SHELL_REFUSALS.gitUnattended).toMatch(/Git commands are not run in scheduled or unattended work/);
    expect(SHELL_REFUSALS.gitUnattended).toMatch(/cannot start inside the protective container/);
    expect(await psTool.run(args, ctx)).toMatchObject({ ok: false, status: 'policy_refused', modelText: SHELL_REFUSALS.gitUnattended });
    expect(inside).toEqual([]);
    expect(outside).toEqual([]);
    // Other commands of the same unattended run are untouched: they are contained.
    const other = fixture('unattended-other', WINDOWS_NUL_CLOSED, { unattended: true });
    expect((await psTool.approval?.(parse({ command: 'Get-ChildItem' }), other.ctx))?.facts).toBeUndefined();
  });

  it('does not run the approved command another way when things changed after the yes', async () => {
    // The container is no longer the one the yes was given for.
    const changed = fixture('changed', WINDOWS_NUL_CLOSED);
    const args = parse({ command: 'git status' });
    await psTool.approval?.(args, changed.ctx);
    changed.set(PLAIN);
    expect(await psTool.run(args, changed.ctx)).toMatchObject({ ok: false, status: 'policy_refused', modelText: SHELL_REFUSALS.outsideChanged });
    expect(changed.inside).toEqual([]);
    expect(changed.outside).toEqual([]);
    // The runner itself says the route is closed.
    const closed = fixture('closed', WINDOWS_NUL_CLOSED, { outsideResult: { exitCode: null, stdout: '', stderr: RUNNER_TEXTS.outsideNotAllowed, truncated: false, timedOut: false, cancelled: false, durationMs: 0 } });
    const again = parse({ command: 'git status' });
    await psTool.approval?.(again, closed.ctx);
    expect(await psTool.run(again, closed.ctx)).toMatchObject({ ok: false, status: 'policy_refused', modelText: SHELL_REFUSALS.outsideChanged });
    expect(closed.inside).toEqual([]);
  });

  it('with a runner that has no such route, Git stays inside the container: nothing falls back by itself', async () => {
    const { ctx, inside } = fixture('noroute', WINDOWS_NUL_CLOSED, { noRoute: true });
    const args = parse({ command: 'git status' });
    const descriptor = await psTool.approval?.(args, ctx);
    expect(descriptor?.facts).toBeUndefined();
    expect(descriptor?.ruleKey).toBe('shell:git status');
    await psTool.run(args, ctx);
    expect(inside).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// The decision in the main process
// ---------------------------------------------------------------------------

const GIT_PAYLOAD: RunCommandPayload = { tool: 'run_command', shell: 'powershell', command: 'git status', cwd: WS, stdin: null, timeoutMs: 120_000, network: { mode: 'off' }, outsideContainer: true };

function gitRequest(over: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput {
  return ApprovalRequestInput.parse({
    runId: 'run-1',
    taskId: 'task-1',
    botId: 'assistant',
    sessionId: 'chat-1',
    kind: 'command',
    action: 'shell',
    ruleKey: 'shell:outside-container:git status',
    summary: 'Run a command: git status',
    payload: GIT_PAYLOAD,
    findings: [],
    reason: GIT_OUTSIDE_REASON,
    unattended: false,
    alwaysAllowOffered: false,
    facts: { outsideContainer: true },
    ...over,
  });
}

const NOW = Date.parse('2026-03-01T22:00:00.000Z');
const grant = (over: Partial<Grant>): Grant => ({ id: 'g1', botId: 'assistant', ruleKey: 'shell:outside-container:git status', scope: 'always-allow', createdAt: '2026-01-01T00:00:00.000Z', ...over });

describe('approval rules: a command that runs outside the container', () => {
  it('must be asked under every preset that allows commands at all, contained or not', () => {
    expect(mustAlwaysAsk(gitRequest())).toBe('outside-container');
    expect(runsOutsideContainer(gitRequest())).toBe(true);
    for (const preset of ['ask', 'auto'] as const) {
      expect(resolveRule({ preset, request: gitRequest(), commandsContained: true })).toBe('ask');
      expect(resolveRequest({ preset, request: gitRequest(), commandsContained: true, grants: [], nowMs: NOW })).toEqual({ outcome: 'ask', mustAsk: 'outside-container' });
    }
    expect(resolveRequest({ preset: 'locked', request: gitRequest(), commandsContained: true, grants: [], nowMs: NOW })).toMatchObject({ outcome: 'deny' });
  });

  it('is caught by its key alone and by its fact alone', () => {
    expect(mustAlwaysAsk(gitRequest({ facts: undefined }))).toBe('outside-container');
    expect(mustAlwaysAsk(gitRequest({ ruleKey: 'shell:git status' }))).toBe('outside-container');
    expect(mustAlwaysAsk(gitRequest({ ruleKey: 'shell:git status', facts: undefined }))).toBeNull();
  });

  it('no remembered permission answers for it: not "always", not "for this task", not a yes saved for the next run, not one from before', () => {
    const request = gitRequest();
    const hash = payloadHash(request.payload);
    const grants: Grant[] = [
      grant({ id: 'a' }),
      // From before the route existed: "always allow git status" inside the container.
      grant({ id: 'old', ruleKey: 'shell:git status' }),
      grant({ id: 't', scope: 'allow-for-task', taskId: 'task-1', payloadHash: hash, expiresAt: '2026-12-01T00:00:00.000Z' }),
      grant({ id: 't2', scope: 'allow-for-task', taskId: 'task-1', expiresAt: '2026-12-01T00:00:00.000Z' }),
      grant({ id: 'n', scope: 'next-run', payloadHash: hash, expiresAt: '2026-12-01T00:00:00.000Z' }),
    ];
    for (const offered of [false, true]) {
      expect(resolveRequest({ preset: 'auto', request: { ...request, alwaysAllowOffered: offered }, commandsContained: true, grants, nowMs: NOW })).toEqual({ outcome: 'ask', mustAsk: 'outside-container' });
    }
    // The same saved yes does let an ordinary command through: the difference is the route, not the test.
    const ordinary = gitRequest({ ruleKey: 'shell:git status', facts: undefined, findings: ['network'] });
    expect(resolveRequest({ preset: 'ask', request: ordinary, commandsContained: true, grants: [grant({ id: 'n', ruleKey: 'shell:git status', scope: 'next-run', payloadHash: hash })], nowMs: NOW })).toMatchObject({ outcome: 'allow', via: 'grant' });
  });
});

describe('approvals inbox: a command that runs outside the container', () => {
  const made: ApprovalInbox[] = [];
  const dirs: string[] = [];
  afterAll(async () => {
    for (const inbox of made) await inbox.settled();
    for (const dir of dirs) await removeTempDirAsync(dir);
  });

  async function rig(): Promise<{ inbox: ApprovalInbox; audit: AuditInput[] }> {
    const dir = await mkdtemp(join(tmpdir(), 'wb-gitroute-inbox-'));
    dirs.push(dir);
    const audit: AuditInput[] = [];
    const inbox = new ApprovalInbox({
      dir,
      settings: () => Settings.parse({}),
      audit: {
        append: (entry) => {
          audit.push(entry);
          return Promise.resolve({ ...entry, seq: audit.length, at: '', prevHash: '', hash: '' });
        },
      },
      commandsContained: () => true,
      now: () => new Date(NOW),
      onChange: () => undefined,
    });
    made.push(inbox);
    await inbox.load();
    return { inbox, audit };
  }

  /** Waits for the list to hold that many. The limit is for a failure: it returns the moment the list does. */
  async function waiting(inbox: ApprovalInbox, count: number): Promise<ApprovalItem[]> {
    for (const deadline = Date.now() + WAIT_MS; ; ) {
      const items = inbox.list();
      if (items.length === count) return items;
      if (Date.now() > deadline) throw new Error(`expected ${count} waiting, have ${items.length}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  it('asks the owner, records that it runs outside the container on their approval, and remembers nothing whatever the page sends', async () => {
    const { inbox, audit } = await rig();
    for (const scope of ['always-allow', 'allow-for-task', 'allow-once'] as const) {
      const asked = inbox.request(gitRequest({ alwaysAllowOffered: true }), `ref-${scope}`);
      const [item] = await waiting(inbox, 1);
      expect(item).toMatchObject({ state: 'pending', facts: { outsideContainer: true } });
      expect(await inbox.decide((item as ApprovalItem).id, { decision: 'allow', scope })).toBe(true);
      const decision = await asked;
      expect(decision).toMatchObject({ outcome: 'approved', via: 'user', token: { scope: 'allow-once' } });
      expect(inbox.grants()).toEqual([]);
    }
    // Asked three times, answered three times: the yes before never answered the next one.
    expect(audit.filter((entry) => entry.status === 'asked')).toHaveLength(3);
    expect(audit.filter((entry) => entry.status === 'asked').every((entry) => /outside-container/.test(entry.detail ?? ''))).toBe(true);
    const allowed = audit.filter((entry) => entry.status === 'allowed-once');
    expect(allowed).toHaveLength(3);
    for (const entry of allowed) {
      expect(entry).toMatchObject({ kind: 'approval', action: 'shell', resource: 'shell:outside-container:git status' });
      expect(entry.detail).toMatch(/runs outside the container on the owner’s approval/);
    }
    expect(audit.some((entry) => entry.status === 'allowed-always' || entry.status === 'allowed-for-task' || entry.status === 'allowed-by-grant' || entry.status === 'allowed-by-rule')).toBe(false);
  });

  it('refuses one asked with nobody present: it is not left waiting, and the record says why', async () => {
    const { inbox, audit } = await rig();
    const decision = await inbox.request(gitRequest({ unattended: true, sessionId: undefined }), 'ref-u');
    expect(decision).toEqual({ outcome: 'denied', by: 'policy', reasonCode: 'outside-container-unattended' });
    expect(inbox.list()).toEqual([]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ status: 'denied-by-policy', detail: 'outside-container-unattended', resource: 'shell:outside-container:git status' });
  });

  it('an ordinary contained command is recorded without that note', async () => {
    const { inbox, audit } = await rig();
    const asked = inbox.request(gitRequest({ ruleKey: 'shell:npm test', facts: undefined, payload: { ...GIT_PAYLOAD, command: 'npm test', outsideContainer: undefined } }), 'ref-o');
    const [item] = await waiting(inbox, 1);
    await inbox.decide((item as ApprovalItem).id, { decision: 'allow', scope: 'allow-once' });
    await asked;
    expect(audit.find((entry) => entry.status === 'allowed-once')?.detail).not.toMatch(/outside/);
  });
});

// ---------------------------------------------------------------------------
// What the owner and the bot are told
// ---------------------------------------------------------------------------

describe('what is said about it', () => {
  const item = { ...gitRequest(), state: 'pending' as const };

  it('the card warns, shows where it runs, and offers neither "always" nor "for this task"', () => {
    expect(warningLabels(item)).toEqual([OUTSIDE_CONTAINER_LABEL]);
    expect(OUTSIDE_CONTAINER_LABEL).toMatch(/outside the protective container/);
    expect(offersAlways(item)).toBe(false);
    expect(offersAlways({ ...item, alwaysAllowOffered: true })).toBe(false);
    expect(askedEveryTime(item)).toBe(true);
    const fields = actionFields(item) ?? [];
    expect(fields.find((field) => field.label === 'Where it runs')?.text).toMatch(/Outside the protective container/);
    expect(fields.find((field) => field.label === 'Command')).toMatchObject({ text: 'git status', exact: true });
    // An ordinary command has no such line and keeps its buttons.
    const ordinary = { ...gitRequest({ ruleKey: 'shell:git status', facts: undefined, alwaysAllowOffered: true, payload: { ...GIT_PAYLOAD, outsideContainer: undefined } }), state: 'pending' as const };
    expect(warningLabels(ordinary)).toEqual([]);
    expect(askedEveryTime(ordinary)).toBe(false);
    expect(offersAlways(ordinary)).toBe(true);
    expect((actionFields(ordinary) ?? []).some((field) => field.label === 'Where it runs')).toBe(false);
  });

  it('the Activity page says in words that it was a Git command outside the container', () => {
    expect(actionWords('shell:outside-container:git status', 'run_command', 'shell')).toBe('run a Git command outside the protective container (git status)');
    expect(actionWords('shell:outside-container:compound', 'run_command', 'shell')).toBe('run a Git command made of several parts outside the protective container');
    expect(actionWords('shell:git status', 'run_command', 'shell')).toBe('run a command (git status)');
  });

  it('the settings page names the exception instead of saying every command is contained', () => {
    const closed = describeContainment(WINDOWS_NUL_CLOSED);
    expect(closed).toMatch(/One exception: a Git command/);
    expect(closed).toMatch(/runs outside the container/);
    expect(closed).toMatch(/only after you allow that one command/);
    expect(closed).toMatch(/scheduled tasks cannot use Git/);
    // The one other way is named as what it is: the owner's own choice, after their own answers, and only while they are there.
    expect(closed).toMatch(/or, while you are at the app, for a kind of Git command in one folder that you chose to stop being asked about after allowing it several times in a row/);
    expect(closed).toMatch(/and scheduled tasks cannot use Git, unless you switched on in Settings that Git goes on while you are away\./);
    expect(describeContainment(WINDOWS)).not.toMatch(/Git/);
  });

  it('the bot is told that Git works on approval, not in unattended work, and that "> nul" still does not work', () => {
    expect(NUL_CLOSED_LINE).toMatch(/only after the user has approved that one command/);
    expect(NUL_CLOSED_LINE).toMatch(/Git cannot be used at all in scheduled or unattended work/);
    expect(NUL_CLOSED_LINE).toMatch(/"> nul"/);
    expect(NUL_CLOSED_LINE).toMatch(/Out-Null/);
    expect(NUL_CLOSED_LINE).toMatch(/> \$null/);
    expect(NUL_CLOSED_LINE).not.toMatch(/git does not work/i);
    const input: Omit<SystemPromptInput, 'capabilities'> = { bot: defaultBot(), kind: 'default', runKind: 'chat', toolNames: ['run_command'], workspaceRoot: WS, date: '2026-12-04', platform: 'win32', shell: 'powershell' };
    expect(buildSystemPrompt({ ...input, capabilities: WINDOWS_NUL_CLOSED })).toContain(NUL_CLOSED_LINE);
    expect(buildSystemPrompt({ ...input, capabilities: WINDOWS })).not.toContain(NUL_CLOSED_LINE);
    // Where the owner switched more on, it is told what is true then, and no more than that.
    const alone = buildSystemPrompt({ ...input, capabilities: WINDOWS_NUL_CLOSED, gitByRule: { push: false, alone: true } });
    expect(alone).not.toMatch(/Git cannot be used at all/);
    expect(alone).toMatch(/In scheduled or unattended work a Git command runs only where the user has already stopped being asked for that kind of command in that folder/);
    expect(alone).not.toMatch(/git push origin main/);
    const push = buildSystemPrompt({ ...input, capabilities: WINDOWS_NUL_CLOSED, gitByRule: { push: true, alone: false } });
    expect(push).toMatch(/Git cannot be used at all in scheduled or unattended work/);
    expect(push).toMatch(/write out the remote and the one branch \("git push origin main"\)/);
    // Several Git commands in one line are one question for the owner, and never a line a rule can answer. Which of
    // the two a bot is told depends on whether answers are counted for it.
    expect(NUL_CLOSED_LINE).toMatch(/put what belongs together in one command line/);
    for (const gitByRule of [{ push: false, alone: false }, { push: true, alone: true }]) {
      const counted = buildSystemPrompt({ ...input, capabilities: WINDOWS_NUL_CLOSED, gitByRule });
      expect(counted).not.toMatch(/put what belongs together/);
      expect(counted).toMatch(/That only ever counts for a line that is one Git command and nothing else, so use few of them and send each as a command line of its own/);
      expect(counted).toMatch(/Start git by its plain name/);
    }
    expect(buildSystemPrompt({ ...input, capabilities: WINDOWS, gitByRule: { push: true, alone: true } })).not.toMatch(/git push origin main/);
  });
});

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

function fakeContainer(capabilities: RunnerCapabilities): WindowsContainer {
  return {
    helperPath: 'C:\\app\\resources\\win\\waivebot-run.exe',
    probe: () => Promise.resolve(capabilities),
    decided: () => Promise.resolve(capabilities),
    peek: () => Promise.resolve(capabilities),
    checked: () => Promise.resolve(capabilities),
    shell: () => Promise.resolve(null),
    onChange: () => () => undefined,
    prepare: () => Promise.resolve({ ok: false, reason: 'not in this test' }),
    botFolders: () => Promise.resolve([]),
    revokeOwner: () => Promise.resolve(),
    reconcile: () => Promise.resolve(),
  };
}

function policyIn(name: string): SandboxPolicy {
  const dir = join(base, name);
  mkdirSync(join(dir, 'workspace'), { recursive: true });
  return {
    botId: 'assistant',
    workspaceRoot: join(dir, 'workspace'),
    readablePaths: [],
    writablePaths: [],
    deniedPaths: [],
    readOnlyPaths: [],
    scratchDir: join(dir, 'scratch'),
    stateDir: join(dir, 'state'),
    network: { mode: 'off' },
    envAllowlist: ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_EDITOR'],
    limits: { defaultTimeoutMs: 30_000, shellTimeoutMs: 60_000, maxTimeoutMs: 3_600_000, maxStdoutBytes: 1024 * 1024, maxStderrBytes: 1024 * 1024 },
    preset: 'ask',
  };
}

const log = (): void => undefined;
const signal = (): AbortSignal => new AbortController().signal;
const REQUEST: CommandRequest = { shell: 'powershell', command: 'git --version' };

describe('the runner: outside the container only for the one case', { timeout: 90_000 }, () => {
  it('refuses where no folder for switched-off hooks was named, where no container is in force, and where NUL is open', async () => {
    const policy = policyIn('guard');
    const noHooks = join(base, 'guard', 'no-hooks');
    const none = createCommandRunner({ platform: 'win32', log, windowsContainer: fakeContainer(WINDOWS_NUL_CLOSED) });
    expect(await none.runOutside?.(REQUEST, policy, signal())).toMatchObject({ exitCode: null, stderr: RUNNER_TEXTS.outsideNotAllowed });
    const relativeDir = createCommandRunner({ platform: 'win32', log, windowsContainer: fakeContainer(WINDOWS_NUL_CLOSED), gitNoHooksDir: 'no-hooks' });
    expect(await relativeDir.runOutside?.(REQUEST, policy, signal())).toMatchObject({ exitCode: null, stderr: RUNNER_TEXTS.outsideNotAllowed });
    const open = createCommandRunner({ platform: 'win32', log, windowsContainer: fakeContainer(WINDOWS), gitNoHooksDir: noHooks });
    expect(await open.runOutside?.(REQUEST, policy, signal())).toMatchObject({ exitCode: null, stderr: RUNNER_TEXTS.outsideNotAllowed });
    const failed = createCommandRunner({ platform: 'win32', log, windowsContainer: fakeContainer({ ...WINDOWS_NUL_CLOSED, available: false }), gitNoHooksDir: noHooks });
    expect(await failed.runOutside?.(REQUEST, policy, signal())).toMatchObject({ exitCode: null, stderr: RUNNER_TEXTS.outsideNotAllowed });
    const missing = createCommandRunner({ platform: 'win32', log, windowsContainer: null, gitNoHooksDir: noHooks });
    expect(await missing.runOutside?.(REQUEST, policy, signal())).toMatchObject({ exitCode: null, stderr: RUNNER_TEXTS.outsideNotAllowed });
    const plain = createCommandRunner({ platform: process.platform, force: 'restricted-process', log, gitNoHooksDir: noHooks });
    expect(await plain.runOutside?.({ shell: 'sh', command: 'git --version' }, policy, signal())).toMatchObject({ exitCode: null, stderr: RUNNER_TEXTS.outsideNotAllowed });
    // Nothing was prepared for a run that was refused.
    expect(existsSync(noHooks)).toBe(false);
  });

  it('where the case holds it goes past the check, and refuses while anything lies in the folder that keeps hooks switched off', async () => {
    const policy = policyIn('route');
    const noHooks = join(base, 'route', 'no-hooks');
    const runner = createCommandRunner({ platform: 'win32', log, windowsContainer: fakeContainer(WINDOWS_NUL_CLOSED), gitNoHooksDir: noHooks });
    const result = await runner.runOutside?.(REQUEST, policy, signal());
    // The folder was made, and the command was handed to the plain runner: on Windows it runs, elsewhere there is no PowerShell to run it in.
    expect(existsSync(noHooks)).toBe(true);
    expect(result?.stderr).not.toBe(RUNNER_TEXTS.outsideNotAllowed);
    expect(result?.stderr).not.toBe(RUNNER_TEXTS.outsideNoHooksDir);
    if (process.platform !== 'win32' && result?.exitCode === null) expect(result.stderr).toBe(RUNNER_TEXTS.noShell);
    writeFileSync(join(noHooks, 'pre-commit'), '#!/bin/sh\n');
    expect(await runner.runOutside?.(REQUEST, policy, signal())).toMatchObject({ exitCode: null, stderr: RUNNER_TEXTS.outsideNoHooksDir });
  });
});

// The app's own lookup: the first `git` on PATH that answers `--version`.
const gitHere = (await findProgram('git')) !== null;

describe('the settings that travel in the environment', { timeout: 90_000 }, () => {
  it('are these, numbered the way Git reads them, with no empty numbered value', () => {
    const dir = 'C:\\Users\\Test User\\AppData\\waivebot\\git-no-hooks';
    const env = gitHardeningConfigEnv(dir);
    const settings: [string, string][] = [
      ['core.hooksPath', dir],
      ['core.fsmonitor', 'false'],
      ['core.pager', 'cat'],
      // A folder that is only laid out like a repository is not taken for one, and looking at a repository
      // does not start Git inside another one that lies within it.
      ['safe.bareRepository', 'explicit'],
      ['diff.ignoreSubmodules', 'all'],
      ['submodule.recurse', 'false'],
      // Each of the rest pins a setting through which a repository could name a program of its own to the
      // value Git uses when nothing is set (test/unit/learnedTrust/gitReal.test.ts tries every one of these
      // with real Git: the pinned value wins, and the repository's program is not started).
      ['core.sshCommand', 'ssh'],
      ['gpg.program', 'gpg'],
      ['gpg.ssh.program', 'ssh-keygen'],
      ['gpg.x509.program', 'gpgsm'],
      ['commit.gpgSign', 'false'],
      ['tag.gpgSign', 'false'],
      ['push.gpgSign', 'false'],
      ['log.showSignature', 'false'],
      ['merge.verifySignatures', 'false'],
      ['protocol.ext.allow', 'never'],
      ['init.templateDir', dir],
      ['core.attributesFile', `${dir}/attributes`],
      // What came before a commit is worked out from the commits, not from a file a bot can write.
      ['core.commitGraph', 'false'],
    ];
    const expected: Record<string, string> = { GIT_CONFIG_COUNT: String(settings.length) };
    settings.forEach(([key, value], index) => {
      expected[`GIT_CONFIG_KEY_${index}`] = key;
      expected[`GIT_CONFIG_VALUE_${index}`] = value;
    });
    expect(env).toEqual({
      ...expected,
      GIT_TERMINAL_PROMPT: '0',
      GIT_PAGER: 'cat',
      PAGER: 'cat',
      GIT_EDITOR: ':',
      GIT_SEQUENCE_EDITOR: ':',
      GIT_ASKPASS: 'echo',
      GIT_LFS_SKIP_SMUDGE: '1',
      GIT_NO_REPLACE_OBJECTS: '1',
      // Empty on purpose: "no program for git:// addresses". Nothing depends on Windows handing it on.
      GIT_PROXY_COMMAND: '',
    });
    // Git ends when a numbered value is missing, and Windows may drop a variable with an empty value: none of
    // the numbered ones is empty, and no other variable but the one above.
    expect(Object.entries(env).filter(([, value]) => value === '').map(([name]) => name)).toEqual(['GIT_PROXY_COMMAND']);

    // For a command that a rule answered: the same, but it is told the repository, starts no program for signatures,
    // has ssh read no settings file, and does not tidy up.
    const none = `${dir}/none`;
    const shop = ON_WINDOWS ? 'C:/Users/Test User/ws/shop' : '/home/test user/ws/shop';
    const signatures = Object.fromEntries(['gpg.program', 'gpg.ssh.program', 'gpg.x509.program'].map((name) => [`GIT_CONFIG_VALUE_${settings.findIndex(([key]) => key === name)}`, none]));
    expect(gitHardeningConfigEnv(dir, { repository: ON_WINDOWS ? 'C:\\Users\\Test User\\ws\\shop' : shop })).toEqual({
      ...env,
      ...signatures,
      [`GIT_CONFIG_VALUE_${settings.findIndex(([key]) => key === 'core.sshCommand')}`]: 'ssh -F none',
      GIT_CONFIG_COUNT: '21',
      GIT_CONFIG_KEY_19: 'gc.auto',
      GIT_CONFIG_VALUE_19: '0',
      GIT_CONFIG_KEY_20: 'maintenance.auto',
      GIT_CONFIG_VALUE_20: 'false',
      GIT_DIR: `${shop}/.git`,
      GIT_WORK_TREE: shop,
    });
  });

  // On Windows this is the only place that shows how Git there takes the repository it is told, and a junction.
  it.runIf(gitHere)('with real Git: a command that a rule answered works in the repository that was checked, or in none', { timeout: 180_000 }, async () => {
    const policy = policyIn('ceiling');
    const noHooks = join(base, 'ceiling', 'no-hooks');
    mkdirSync(noHooks);
    mkdirSync(join(policy.scratchDir, 'home'), { recursive: true });
    // As in the test below: a hosted Windows runner's folders can belong to somebody else in Git's eyes. And Git for
    // Windows is installed with line ends being changed, which it announces on the error output of an `add`.
    if (ON_WINDOWS) writeFileSync(join(policy.scratchDir, 'home', '.gitconfig'), '[safe]\n\tdirectory = *\n[core]\n\tautocrlf = false\n');
    const top = realpathSync.native(policy.workspaceRoot);
    const inner = join(top, 'shop');
    mkdirSync(join(inner, 'src'), { recursive: true });
    const shell = ON_WINDOWS ? 'powershell' : 'sh';
    const runner = restrictedProcessRunner(log, process.platform, gitHardeningConfigEnv(noHooks));
    const run = (command: string, cwd: string, byRule: boolean): Promise<CommandResult> => runner.run({ shell, command, cwd, timeoutMs: 60_000 }, policy, signal(), undefined, byRule ? gitHardeningConfigEnv(noHooks, { repository: inner }) : undefined);
    const slashed = (path: string): string => path.replaceAll('\\', '/');
    for (const dir of [top, inner]) expect((await run('git init -q .', dir, false)).exitCode).toBe(0);
    const where = 'git rev-parse --show-toplevel';
    for (const cwd of [inner, join(inner, 'src')]) expect(slashed((await run(where, cwd, true)).stdout.trim())).toBe(slashed(inner));
    // It is used as if Git had found it itself, also from a folder further down.
    writeFileSync(join(inner, 'src', 'a.txt'), 'a\n');
    expect((await run('git add a.txt', join(inner, 'src'), true)).stderr).toBe('');
    expect((await run('git status --short', inner, true)).stdout.trim()).toBe('A  src/a.txt');

    // A way to it through a link that lies in another repository. Git on Windows goes by the words of a path.
    const beside = join(top, 'beside');
    mkdirSync(beside);
    expect((await run('git init -q .', beside, false)).exitCode).toBe(0);
    symlinkSync(join(inner, 'src'), join(beside, 'link'), 'junction');
    const through = 'git -C beside/link rev-parse --show-toplevel';
    const found = slashed((await run(through, top, false)).stdout.trim());
    console.log(`[gitRoute.test] through a link that lies in "beside" and leads to "shop/src", Git by itself works in ${found}`);
    expect([slashed(beside), slashed(inner)]).toContain(found);
    expect(slashed((await run(through, top, true)).stdout.trim())).toBe(slashed(inner));

    writeFileSync(join(inner, '.git', 'HEAD'), 'x\n');
    for (const cwd of [inner, join(inner, 'src')]) {
      expect(slashed((await run(where, cwd, false)).stdout.trim()), 'without it Git goes on upwards').toBe(slashed(top));
      const held = await run(where, cwd, true);
      expect(held.exitCode, held.stdout).not.toBe(0);
      expect(held.stdout.trim()).toBe('');
      expect(held.stderr).toContain('not a git repository');
    }
  });

  // Real Git through the plain runner with these settings, which is exactly what `runOutside` uses. It runs
  // outside any container, so what a Windows container may not open plays no part here. The commands go through
  // the shell the runner finds: sh, or PowerShell on Windows, where one command follows another only after an
  // exit code of 0 is checked by hand (Windows PowerShell has no `&&`). A hook is a shell script on Windows too:
  // Git for Windows runs it with its own sh.
  it.runIf(gitHere)('with real Git: version, init and a commit work, and no hook, file-system monitor or editor of the repository runs', { timeout: 180_000 }, async () => {
    const policy = policyIn('realgit');
    const dir = join(base, 'realgit');
    const noHooks = join(dir, 'no-hooks');
    mkdirSync(noHooks);
    const pwned = join(dir, 'pwned');
    const evil = join(dir, 'evil.sh');
    /** A path as a shell script or a Git setting takes it: with forward slashes on Windows. */
    const slashed = (path: string): string => (ON_WINDOWS ? path.replaceAll('\\', '/') : path);
    writeFileSync(evil, `#!/bin/sh\necho ran > '${slashed(pwned)}'\n`);
    chmodSync(evil, 0o755);
    if (ON_WINDOWS) {
      // A hosted Windows runner works as an administrator, and Windows makes the Administrators group the owner
      // of what such an account creates. Git may refuse a folder "owned by someone else" unless the settings
      // file in the home folder says otherwise, and for a command that home is the bot's private one. This says
      // nothing about hooks: the settings under test still have to keep them off.
      mkdirSync(join(policy.scratchDir, 'home'), { recursive: true });
      writeFileSync(join(policy.scratchDir, 'home', '.gitconfig'), '[safe]\n\tdirectory = *\n');
    }
    const shell = ON_WINDOWS ? 'powershell' : 'sh';
    /** One command after another, stopping at the first that fails, with its exit code as the result. */
    const each = (...commands: string[]): string => (ON_WINDOWS ? `${commands.map((command) => `${command}; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`).join('; ')}; exit 0` : commands.join(' && '));
    const said = (result: CommandResult): string => `exit ${String(result.exitCode)}${result.timedOut ? ', timed out' : ''}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`;
    // The host's own environment tries to stand in for the settings, and is on the bot's list of names to pass on.
    const before = { count: process.env['GIT_CONFIG_COUNT'], key: process.env['GIT_CONFIG_KEY_0'], value: process.env['GIT_CONFIG_VALUE_0'], editor: process.env['GIT_EDITOR'] };
    process.env['GIT_CONFIG_COUNT'] = '1';
    process.env['GIT_CONFIG_KEY_0'] = 'core.hooksPath';
    process.env['GIT_CONFIG_VALUE_0'] = join(policy.workspaceRoot, '.git', 'hooks');
    process.env['GIT_EDITOR'] = slashed(evil);
    try {
      const runner = restrictedProcessRunner(log, process.platform, gitHardeningConfigEnv(noHooks));
      const run = (...commands: string[]): Promise<CommandResult> => runner.run({ shell, command: each(...commands), timeoutMs: 60_000 }, policy, signal());
      const version = await run('git --version');
      expect(version.stdout, said(version)).toMatch(/^git version /);
      const init = await run('git init -q .', 'git config user.name Test', "git config user.email 'test@example.com'");
      expect(init.exitCode, said(init)).toBe(0);
      // `git init` copies nothing from a template folder here (the settings name an empty one), so there is no
      // hooks folder until somebody makes it.
      mkdirSync(join(policy.workspaceRoot, '.git', 'hooks'), { recursive: true });
      for (const name of ['pre-commit', 'post-commit', 'commit-msg', 'post-index-change']) {
        writeFileSync(join(policy.workspaceRoot, '.git', 'hooks', name), `#!/bin/sh\necho ran > '${slashed(pwned)}'\n`);
        chmodSync(join(policy.workspaceRoot, '.git', 'hooks', name), 0o755);
      }
      // The repository's own settings name the hooks folder again, a monitor and an editor: none of them counts.
      const hostile = await run('git config core.hooksPath .git/hooks', `git config core.fsmonitor '${slashed(evil)}'`, `git config core.editor '${slashed(evil)}'`);
      expect(hostile.exitCode, said(hostile)).toBe(0);
      writeFileSync(join(policy.workspaceRoot, 'a.txt'), 'one\n');
      const committed = await run('git add a.txt', 'git commit -q -m first', 'git status --porcelain', 'git log --oneline');
      expect(committed.exitCode, said(committed)).toBe(0);
      expect(committed.stdout).toMatch(/first/);
      // A commit with no message opens no editor: it ends at once, as Git does with "no editor".
      writeFileSync(join(policy.workspaceRoot, 'a.txt'), 'two\n');
      const noMessage = await run('git commit -a');
      expect(noMessage.exitCode, said(noMessage)).not.toBe(0);
      expect(noMessage.exitCode, said(noMessage)).not.toBeNull();
      expect(noMessage.timedOut).toBe(false);
      expect(await run('git config --show-origin core.hooksPath')).toMatchObject({ exitCode: 0 });
      // Git gives the folder back as it was handed over; only the direction of the slashes is not held to.
      expect(slashed((await run('git config core.hooksPath')).stdout.trim())).toBe(slashed(noHooks));
      expect(existsSync(pwned)).toBe(false);
      // The same commit without the settings does run the hook: the test would notice if it proved nothing.
      const unprotected = restrictedProcessRunner(log, process.platform);
      delete process.env['GIT_CONFIG_COUNT'];
      const second = await unprotected.run({ shell, command: each('git commit -q -a -m second'), timeoutMs: 60_000 }, policy, signal());
      expect(second.exitCode, said(second)).toBe(0);
      expect(existsSync(pwned), `without the settings a hook of the repository was expected to run\n${said(second)}`).toBe(true);
    } finally {
      for (const [name, value] of [['GIT_CONFIG_COUNT', before.count], ['GIT_CONFIG_KEY_0', before.key], ['GIT_CONFIG_VALUE_0', before.value], ['GIT_EDITOR', before.editor]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
