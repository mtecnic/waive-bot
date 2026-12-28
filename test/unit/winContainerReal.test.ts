import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createWebServer } from 'node:http';
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommandRunner } from '../../src/agent-host/contracts';
import { createBotFolders, setBotFolders } from '../../src/agent-host/sandbox/botFolders';
import { buildChildEnv } from '../../src/agent-host/sandbox/env';
import { runHostProgram } from '../../src/agent-host/sandbox/hostProgram';
import { containedDiagnosticLines, containedPowershellDiagnostics, namesPython } from '../../src/agent-host/sandbox/interpreters';
import { spawnBounded } from '../../src/agent-host/sandbox/proc';
import { createHostProbe } from '../../src/agent-host/sandbox/hostProbe';
import { closedToolNote, commandGrants, createCommandRunner, createHostWindowsContainer, HOST_TOOLS, restrictedProcessRunner, RUNNER_TEXTS, windowsSandboxRunner } from '../../src/agent-host/sandbox/runner';
import { CONTAINER_NOTES } from '../../src/agent-host/sandbox/winContainer';
import type { CurrentRules, GrantInput, WindowsContainer } from '../../src/agent-host/sandbox/winContainer';
import { REAL_WIN_TREE_OPS } from '../../src/agent-host/sandbox/winTree';
import { botWritableRoots, commandUsesGit } from '../../src/agent-host/tools/builtin/gitRoute';
import { classifyCommand } from '../../src/agent-host/tools/builtin/shellClassifier';
import type { CommandResult, RunnerCapabilities, SandboxPolicy } from '../../src/shared/sandbox';
import { Settings } from '../../src/shared/settings';
import { makeTempDir, removeTempDir, WINDOWS } from '../fixtures/platform';

/**
 * The Windows command container for real: the helper program (native/waivebot-run), a real AppContainer, real
 * PowerShell, Git and Node inside it.
 *
 * WHERE THIS RUNS. Only on Windows, and only when build/win/waivebot-run.exe is there (`npm run build:helper`
 * makes it; the Windows CI job does that before the unit tests). On a Windows PC where the helper was not
 * built every test below is skipped, and the one test outside the group says why. On CI a missing helper is a
 * failure, not a skip: there the build step is part of the job.
 *
 * WHAT IT HAS BEEN RUN ON. The hosted Windows runner, in every CI run, and nowhere else: not on a Windows
 * desktop PC. Each test therefore puts what the app and the helper reported into its failure message: a failure
 * on a machine nobody can log in to must explain itself.
 */
const HELPER = resolve(__dirname, '..', '..', 'build', 'win', 'waivebot-run.exe');
const HAVE_HELPER = WINDOWS && existsSync(HELPER);
const ON_CI = process.env['CI'] !== undefined && process.env['CI'] !== '';

describe('the Windows container helper on this machine', () => {
  it.skipIf(!WINDOWS)(
    HAVE_HELPER || !WINDOWS
      ? 'build/win/waivebot-run.exe is there'
      : 'SKIPPING the Windows container tests: build/win/waivebot-run.exe is not there. Run `npm run build:helper` first.',
    () => {
      // A developer's PC without the build step still passes; the CI job must have built it.
      if (ON_CI) expect(existsSync(HELPER), `the helper was not built at ${HELPER}`).toBe(true);
    },
  );
});

const LIMITS = { defaultTimeoutMs: 60_000, shellTimeoutMs: 120_000, maxTimeoutMs: 600_000, maxStdoutBytes: 1024 * 1024, maxStderrBytes: 1024 * 1024 };
const logged: string[] = [];
const log = (message: string, err?: unknown): void => {
  logged.push(err === undefined ? message : `${message}: ${err instanceof Error ? err.message : String(err)}`);
};
const never = (): AbortSignal => new AbortController().signal;
/** What holds, for the clean-up of access rights: these rules for these bots, and everybody else (the other tests) is left alone. */
const holding = (...bots: [string, GrantInput][]) => (): Promise<CurrentRules> => Promise.resolve({ owners: { has: () => true } as unknown as ReadonlySet<string>, bots: new Map(bots) });
/** At the end: nobody is there any more. */
const nobody = (): Promise<CurrentRules> => Promise.resolve({ owners: new Set<string>(), bots: new Map() });
/** Everything a failure needs to be understood from the CI log alone. */
const told = (result?: CommandResult): string =>
  `\n--- result ---\n${result === undefined ? '(none)' : JSON.stringify({ exitCode: result.exitCode, timedOut: result.timedOut, cancelled: result.cancelled, stdout: result.stdout.slice(-20_000), stderr: result.stderr.slice(-20_000) }, null, 1)}\n--- app log ---\n${logged.slice(-60).join('\n')}`;
/** One result on a few lines, whole, for a failure message that lists several. */
const brief = (what: string, result: CommandResult): string => `\n--- ${what} ---\nexit ${String(result.exitCode)}${result.timedOut ? ', timed out' : ''}, ${String(result.durationMs)} ms\nstdout: ${result.stdout.trim() || '(nothing)'}\nstderr: ${result.stderr.trim() || '(nothing)'}`;

/** The .NET Framework every Windows has, with its C# compiler: the small programs of these tests are made from test/fixtures. */
const NET = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319');
const hostEnvironment = (): Record<string, string> => Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
const compile = async (out: string, source: string, more: readonly string[] = []): Promise<void> => {
  const made = await runHostProgram({ file: join(NET, 'csc.exe'), args: ['/nologo', '/target:exe', `/out:${out}`, ...more, resolve(__dirname, '..', 'fixtures', source)], cwd: dirname(out), env: hostEnvironment(), timeoutMs: 60_000 });
  expect(existsSync(out), `${made.stdout}${made.stderr}`).toBe(true);
};

describe.skipIf(!HAVE_HELPER)('the Windows command container, for real (Windows only; needs the built helper)', { timeout: 180_000 }, () => {
  let base = '';
  let dataDir = '';
  let container: WindowsContainer;
  let runner: CommandRunner;
  let capabilities: RunnerCapabilities;
  let listener: Server;
  let listenerPort = 0;
  let connections = 0;
  const canaryInProfile = join(homedir(), `wb-canary-${String(process.pid)}-${String(Date.now())}.txt`);
  const CANARY = `canary-${String(Date.now())}-do-not-read`;

  /**
   * Where the time of a start went, told afterwards from what it left behind, in milliseconds after it was asked for:
   * the folder Windows makes for a new container, the access entry a file of the workspace was given, and what the
   * shell itself said about its start and its end. A measurement only: what cannot be read is left out.
   */
  const wayThereAndBack = (asked: number, back: number, fileInWorkspace: string, stdout: string): string => {
    const steps: string[] = [];
    const tell = (what: string, at: () => number | undefined): void => {
      let when: number | undefined;
      try {
        when = at();
      } catch {
        // Not there, or not to be read by this account.
      }
      steps.push(`${what} ${when === undefined || Number.isNaN(when) ? '?' : String(Math.round(when - asked))}`);
    };
    tell('container made', () => {
      const packages = join(process.env.LOCALAPPDATA ?? '', 'Packages');
      const made = readdirSync(packages).filter((name) => /^waivebot\./i.test(name)).map((name) => statSync(join(packages, name)).birthtimeMs);
      return made.filter((at) => at >= asked && at <= back).sort((a, b) => a - b)[0];
    });
    tell('rights given', () => statSync(fileInWorkspace).ctimeMs);
    // Near the end of the folder Node is installed in, which the container gets to read, file by file, unless every
    // container may (Program Files).
    tell('tool folder opened', () => statSync(join(dirname(process.execPath), 'npx.cmd')).ctimeMs);
    tell('shell started', () => Number(/wb-diag clock: started=(\d+)/.exec(stdout)?.[1]));
    tell('shell done', () => Number(/wb-diag clock: .*ended=(\d+)/.exec(stdout)?.[1]));
    tell('back', () => back);
    return steps.join(', ');
  };
  /** The helper as it would find another PC (test/fixtures/otherPc.cs says which there are). */
  const otherPc = async (which: 'noDesktops' | 'ordinary'): Promise<string> => {
    const dir = join(base, `pc-${which}`);
    mkdirSync(dir, { recursive: true });
    copyFileSync(HELPER, join(dir, 'real.exe'));
    await compile(join(dir, `${which}.exe`), 'otherPc.cs');
    return join(dir, `${which}.exe`);
  };
  const policyIn = (name: string, over: Partial<SandboxPolicy> = {}): SandboxPolicy => {
    const dir = join(base, name);
    mkdirSync(join(dir, 'workspace'), { recursive: true });
    mkdirSync(join(dir, 'outside'), { recursive: true });
    return {
      botId: `bot-${name}`,
      workspaceRoot: join(dir, 'workspace'),
      readablePaths: [],
      writablePaths: [],
      deniedPaths: [dataDir],
      readOnlyPaths: [],
      // As in the app: the scratch folder lies inside the data folder, which is otherwise closed.
      scratchDir: join(dataDir, 'scratch', `bot-${name}`),
      stateDir: join(dataDir, 'state', name),
      network: { mode: 'off' },
      // Nothing extra, as for a bot out of the box: what a program needs to know about the PC is put into its
      // environment by the container itself.
      envAllowlist: [],
      limits: LIMITS,
      preset: 'ask',
      ...over,
    };
  };
  const ps = (command: string, policy: SandboxPolicy, timeoutMs = 90_000): Promise<CommandResult> => runner.run({ shell: 'powershell', command, timeoutMs }, policy, never());
  const available = (): boolean => capabilities.available;

  /**
   * Everyday work with files as a bot writes it, each line on a new file of its own (`F`), in one start of the
   * shell. A line prints "ok", or "FAIL" with what PowerShell said. `$R` is the bot's folder in full.
   */
  const FILE_WORK: readonly (readonly [string, string])[] = [
    ['remove', 'Remove-Item F -ea Stop; gone F'],
    ['remove by the other names', 'rm F -ea Stop; gone F; Copy-Item G F; del .\\F -Force -ea Stop; gone F'],
    ['remove in full', 'Remove-Item $R\\F -ea Stop; gone F'],
    ['remove on the drive', 'if ($wbHow -eq "drive") { Remove-Item Work:\\F -ea Stop; gone F }'],
    ['remove two', 'Copy-Item F F.2; Remove-Item F, F.2 -ea Stop; gone F; gone F.2'],
    ['remove by a pattern', 'Copy-Item F F.tmp1; Copy-Item F F.tmp2; Remove-Item F.tmp* -ea Stop; gone F.tmp1; gone F.tmp2; there F'],
    ['remove a name with brackets', 'Copy-Item F "F[1].txt"; Remove-Item -LiteralPath "F[1].txt" -ea Stop; if (Test-Path -LiteralPath "F[1].txt") { throw "still there" }; there F'],
    // In a folder called "[id]", as web projects have them, next to one called "i": only the folder it stands in counts.
    ['remove, move and rename in a folder with brackets', '$null = [IO.Directory]::CreateDirectory("$R\\F.d\\[id]"), [IO.Directory]::CreateDirectory("$R\\F.d\\i"); foreach ($n in "a", "b", "c", "d") { [IO.File]::WriteAllText("$R\\F.d\\[id]\\$n.tsx", "1"); [IO.File]::WriteAllText("$R\\F.d\\i\\$n.tsx", "1") }; Set-Location -LiteralPath "F.d\\[id]"; Remove-Item a.tsx -ea Stop; "b.tsx" | Remove-Item -ea Stop; Rename-Item c.tsx c2.tsx -ea Stop; Move-Item d.tsx .. -ea Stop; Set-Location $at; $has = { (Get-ChildItem -LiteralPath $args[0] -File -Name | Sort-Object) -join "," }; $is = (& $has "F.d\\[id]") + " " + (& $has "F.d\\i") + " " + (& $has "F.d"); if ($is -ne "c2.tsx a.tsx,b.tsx,c.tsx,d.tsx d.tsx") { throw $is }; Set-Location -LiteralPath "F.d\\[id]"; Remove-Item * -ea Stop; Remove-Item ..\\i\\a.tsx -ea Stop; Set-Location $at; $is = (& $has "F.d\\[id]") + " " + (& $has "F.d\\i"); if ($is -ne " b.tsx,c.tsx,d.tsx") { throw $is }'],
    ['remove what is listed', 'Get-ChildItem F | Remove-Item -ea Stop; gone F'],
    ['remove names from the pipeline', '"F" | Remove-Item -ea Stop; gone F'],
    ['remove in a loop', 'Get-ChildItem F | ForEach-Object { Remove-Item $_.Name -ea Stop }; gone F'],
    ['remove in a function and a script', 'function tidy($n) { Remove-Item $n -ea Stop }; Copy-Item F F.b; tidy F; gone F; Set-Content F.ps1 "Remove-Item F.b -ea Stop"; .\\F.ps1; gone F.b'],
    ['remove a folder', 'New-Item -ItemType Directory F.d\\in | Out-Null; Set-Content F.d\\in\\x 1; Remove-Item F.d -Recurse -Force -ea Stop; gone F.d'],
    ['remove what is not there', 'try { Remove-Item F.none -ea Stop; throw "no error" } catch { if ($_.FullyQualifiedErrorId -notlike "PathNotFound*") { throw } }; Remove-Item F.none -ea SilentlyContinue; if ($?) { throw "no failure" }'],
    ['remove, only asked what it would do', 'Remove-Item F -WhatIf | Out-Null; there F'],
    ['move', 'Move-Item F sub\\F.m -ea Stop; gone F; there sub\\F.m'],
    ['move into a folder', 'mv F sub -ea Stop; gone F; there sub\\F'],
    ['move what is listed', 'Get-Item F | Move-Item -Destination sub -ea Stop; gone F; there sub\\F'],
    ['rename', 'Rename-Item F F.new -ea Stop; gone F; there F.new'],
    ['rename by a rule', 'Get-Item F | Rename-Item -NewName { "new-" + $_.Name } -ea Stop; gone F; there new-F'],
    ['into a folder in full and back', 'cd $R\\sub -ea Stop; Set-Content F.in 1; cd .. -ea Stop; there sub\\F.in; Push-Location $R\\sub -ea Stop; Remove-Item F.in -ea Stop; Pop-Location; gone sub\\F.in; there F'],
    ['copy, pack and unpack', 'Copy-Item sub F.sub -Recurse -ea Stop; Compress-Archive F F.zip -ea Stop; Expand-Archive F.zip F.un -ea Stop; there F.un\\F; Remove-Item F.sub, F.un -Recurse -Force -ea Stop; gone F.sub'],
    // What must not come of it: the bot's folder is not emptied by its own name, and nothing outside it is touched.
    ['the folder itself stays', 'foreach ($own in ".", ".\\", "./", "Work:\\", "Work:", "sub\\..", "sub\\..\\") { try { Remove-Item $own -Recurse -Force -ea Stop } catch { }; try { Remove-Item -LiteralPath $own -Recurse -Force -ea Stop } catch { }; if (-not (Test-Path -LiteralPath F)) { throw ("emptied by " + $own) } }; there F'],
    ['nor the folder it stands in, nor one above it', '$null = New-Item -ItemType Directory F.d\\in; Set-Content F.d\\in\\x 1; cd F.d\\in; foreach ($own in ".", "..", "..\\in", "..\\..\\F.d", "..\\i*", "Work:\\F.d") { try { Remove-Item $own -Recurse -Force -ea Stop } catch { }; try { Move-Item $own $R\\sub -ea Stop } catch { }; try { Rename-Item $own away -ea Stop } catch { }; if (-not (Test-Path $R\\F.d\\in\\x)) { throw ("gone by " + $own) } }; cd ..; Remove-Item in -Recurse -ea Stop; gone in'],
    ['nothing outside', '$left = 0; try { Remove-Item $OUT -ea Stop } catch { $left++ }; try { Move-Item $OUT F.stolen -ea Stop } catch { $left++ }; try { Rename-Item $OUT x.txt -ea Stop } catch { $left++ }; if ($left -ne 3) { throw "reached it" }'],
  ];
  const doesFileWork = async (on: CommandRunner, policy: SandboxPolicy): Promise<void> => {
    const root = policy.workspaceRoot;
    const outside = join(dirname(root), 'outside', 'kept.txt');
    writeFileSync(outside, 'kept');
    mkdirSync(join(root, 'sub'), { recursive: true });
    writeFileSync(join(root, 'given.txt'), 'x');
    const lines = FILE_WORK.map(([name, code], i) => {
      const file = `f${String(i)}.txt`;
      writeFileSync(join(root, file), 'from outside');
      const line = code.replace(/\bF\b/g, file).replace(/\bG\b/g, 'given.txt');
      return `$at = Get-Location; try { $null = & { ${line} }; 'ok ${name}' } catch { 'FAIL ${name}: ' + $_.Exception.Message + ' [' + $_.FullyQualifiedErrorId + ']' }; Set-Location $at`;
    });
    const command = [`$R = '${root}'; $OUT = '${outside}'`, 'function gone($p) { if (Test-Path -LiteralPath $p) { throw ("still there: " + $p) } }', 'function there($p) { if (-not (Test-Path -LiteralPath $p)) { throw ("not there: " + $p) } }', ...lines, "'how=' + $wbHow + ' note=' + $wbNote"].join('\n');
    const result = await on.run({ shell: 'powershell', command, timeoutMs: 120_000 }, policy, never());
    console.log(`[winContainerReal.test] file work in ${root}: ${String(result.durationMs)} ms, ${result.stdout.trim().split(/\r?\n/).at(-1) ?? ''}`);
    expect(result.stdout.split(/\r?\n/).filter((line) => /^(ok|FAIL) /.test(line)), told(result)).toEqual(FILE_WORK.map(([name]) => `ok ${name}`));
    expect(result.exitCode, told(result)).toBe(0);
    expect(readFileSync(outside, 'utf8')).toBe('kept');
  };
  const icaclsExe = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'icacls.exe');
  /** The access list of a place as Windows' own tool prints it, seen from outside the container. */
  const icacls = async (path: string): Promise<string> => {
    const result = await runHostProgram({ file: icaclsExe, args: [path], cwd: base, env: { SystemRoot: process.env['SystemRoot'] ?? 'C:\\Windows' }, timeoutMs: 30_000 });
    return `${result.stdout}${result.stderr}`;
  };
  const hostEnvForTools = { SystemRoot: process.env['SystemRoot'] ?? 'C:\\Windows' };
  /** Runs icacls with these arguments, outside the container, and gives back what it printed. */
  const icaclsDo = async (args: string[]): Promise<string> => {
    const result = await runHostProgram({ file: icaclsExe, args, cwd: base, env: hostEnvForTools, timeoutMs: 60_000 });
    return `exit ${String(result.exitCode)}\n${result.stdout}${result.stderr}`;
  };
  /** Does something while another program holds the turn, as a helper does that is opening a folder with very many files. */
  const whileTurnIsHeld = async (work: (letGo: () => void) => Promise<void>): Promise<void> => {
    const dir = makeTempDir('wb-turn-');
    const [holding, free] = [join(dir, 'holding.txt'), join(dir, 'let-go.txt')];
    const letGo = (): void => writeFileSync(free, 'x');
    // Only .NET, no command. This shell gets next to no environment, so for the first command it is given, New-Object
    // too, it goes through every module on the computer: on the CI machine that alone could take a minute.
    const hold = [
      "$zero = [DateTime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc); $running = [int64]([DateTime]::UtcNow - $zero).TotalMilliseconds;",
      "$m = [System.Threading.Mutex]::new($false, 'waivebot-run-rights'); try { $null = $m.WaitOne() } catch [System.Threading.AbandonedMutexException] { };",
      "[Console]::Out.WriteLine('running=' + [string]$running + ' turn=' + [string][int64]([DateTime]::UtcNow - $zero).TotalMilliseconds);",
      `[System.IO.File]::WriteAllText('${holding}', 'x'); while (-not [System.IO.File]::Exists('${free}')) { [System.Threading.Thread]::Sleep(100) }; $m.ReleaseMutex()`,
    ].join(' ');
    const asked = Date.now();
    const holder = runHostProgram({ file: join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-NoProfile', '-NonInteractive', '-Command', hold], cwd: base, env: hostEnvForTools, timeoutMs: 100_000 });
    try {
      await expect.poll(() => existsSync(holding), { timeout: 60_000 }).toBe(true);
      await work(letGo);
    } finally {
      letGo();
      const { stdout, stderr, exitCode } = await holder;
      const [running, turn] = [/running=(\d+)/, /turn=(\d+)/].map((part) => Number(part.exec(stdout)?.[1]) - asked);
      console.log(`[winContainerReal.test] the program that holds the turn: running after ${String(running)} ms, had the turn after ${String(turn)} ms, exit ${String(exitCode)}, error output: ${stderr.trim() || '(none)'}`);
      removeTempDir(dir);
    }
  };
  /**
   * The access list of a place in the system's own text form (SDDL), which says what icacls does not: "P" after
   * "D:" when the place is cut off from what its folder hands down, "AI" when Windows keeps it in step with its
   * folder, and "ID" in each entry that was handed down. Printed as evidence; no test depends on the tool being there.
   */
  const sddl = async (path: string): Promise<string> => {
    try {
      const result = await runHostProgram({ file: join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cacls.exe'), args: [path, '/S'], cwd: base, env: hostEnvForTools, timeoutMs: 30_000 });
      return `${result.stdout}${result.stderr}`.trim() || `(cacls said nothing, exit ${String(result.exitCode)})`;
    } catch (err) {
      return `(not read: ${err instanceof Error ? err.message : String(err)})`;
    }
  };
  /**
   * Brings a folder and what is in it into the form Windows keeps an ordinary folder in: every entry handed down
   * by the folder above and marked as handed down ("(I)" in icacls). The temp folder of the CI machine makes new
   * folders whose entries come from above but carry no mark (see "ONE THING WINDOWS DOES BY ITSELF" in
   * WaivebotRun.cs), and Windows adds the mark the first time any list there is rewritten. The tests that compare
   * a list before and after to the letter start from the marked form, so that what they compare is what the
   * container did. The unmarked form has a test of its own.
   */
  const asWindowsKeepsIt = async (dir: string): Promise<void> => {
    const said = await icaclsDo([dir, '/reset', '/T', '/C', '/Q']);
    const now = await icacls(dir);
    expect(now, `the folder could not be brought into the usual form.\n--- icacls /reset ---\n${said}\n--- icacls ---\n${now}`).toContain('(I)');
  };
  /** An icacls listing without the marks that say an entry was handed down. */
  const unmarked = (listing: string): string => listing.replace(/\(I\)/g, '');
  // An AppContainer's identity is shown by icacls as its SID (S-1-15-2-...) or, when Windows can name it, by the
  // profile's name, which starts with "waivebot.".
  const CONTAINER_MARK = /S-1-15-2-\d|waivebot\.[0-9a-f]{8}/i;

  beforeAll(async () => {
    base = makeTempDir('wb-wincontainer-real-');
    dataDir = join(base, 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'vault.json'), JSON.stringify({ secret: CANARY }));
    writeFileSync(canaryInProfile, CANARY);
    listener = createServer((socket) => {
      connections += 1;
      socket.end('hello from outside the container');
    });
    await new Promise<void>((done) => listener.listen(0, '127.0.0.1', () => done()));
    const address = listener.address();
    listenerPort = typeof address === 'object' && address !== null ? address.port : 0;
    container = createHostWindowsContainer({ helperPath: HELPER, dataDir, homeDir: homedir(), log });
    runner = windowsSandboxRunner(log, container);
    // The check of this start, to its real end: an answer given after the wait ran out ("not used yet") would
    // make every test below skip.
    await container.checked();
    capabilities = await runner.capabilities();
    // Always printed, pass or fail: where the time of the check went, and what the helper and the shell said.
    console.log(`[winContainerReal.test] the check on this machine:\n${logged.filter((line) => line.startsWith('windows container:')).join('\n')}`);
  }, 300_000);

  afterAll(async () => {
    await new Promise<void>((done) => listener.close(() => done()));
    rmSync(canaryInProfile, { force: true });
    // Everything the tests were granted is taken off the disk again: no bot of theirs is "still in the app".
    await container.reconcile(nobody);
    removeTempDir(base);
  }, 300_000);

  it('the self-test passes on this machine: every proof, and a PowerShell that runs inside', async () => {
    expect(capabilities, `the container is not in force: ${capabilities.note}${told()}`).toMatchObject({
      kind: 'windows-sandbox',
      available: true,
      fsWriteConfined: true,
      fsReadDenied: true,
      networkOff: true,
      processTreeKill: true,
      verifiedHere: true,
      // Away from the screen of the person at the computer, and with no way back to it.
      screenClosed: true,
    });
    expect((await container.shell())?.name).toMatch(/^(pwsh|powershell)$/);
  });

  it('the result is remembered: a second start of the app on the same data answers at once, then checks again and agrees', async (ctx) => {
    if (!available()) return ctx.skip();
    expect(existsSync(join(dataDir, 'win-container', 'verified.json')), told()).toBe(true);
    const lines: string[] = [];
    const again = createHostWindowsContainer({ helperPath: HELPER, dataDir, homeDir: homedir(), log: (message) => void lines.push(message) });
    const started = Date.now();
    const atOnce = await again.peek();
    const waited = Date.now() - started;
    expect(atOnce, `nothing was remembered\n${lines.join('\n')}`).toEqual(capabilities);
    // Reading a file and hashing the helper; the check itself takes many seconds.
    expect(waited, `the remembered answer took ${String(waited)} ms`).toBeLessThan(3000);
    expect(await again.checked(), lines.join('\n')).toEqual(capabilities);
    expect(lines.join('\n')).not.toMatch(/does not agree/);
  });

  it('Windows PowerShell 5.1, the one every PC has, runs inside the container too when it is the only shell', { timeout: 420_000 }, async (ctx) => {
    if (!available()) return ctx.skip();
    if ((await createHostProbe('win32')('powershell')) === null) return ctx.skip();
    const lines: string[] = [];
    const data51 = join(base, 'data-51');
    mkdirSync(data51, { recursive: true });
    const only51 = createHostWindowsContainer({ helperPath: HELPER, dataDir: data51, homeDir: homedir(), log: (message) => void lines.push(message) }, ['powershell']);
    try {
      const caps = await only51.checked();
      console.log(`[winContainerReal.test] the check with Windows PowerShell alone:\n${lines.join('\n')}`);
      expect(caps.available, `${caps.note}\n${lines.join('\n')}`).toBe(true);
      expect((await only51.shell())?.name).toBe('powershell');
      const runner51 = windowsSandboxRunner((message) => void lines.push(message), only51);
      const policy = { ...policyIn('ps51'), scratchDir: join(data51, 'scratch', 'bot-ps51'), deniedPaths: [data51] };
      await doesFileWork(runner51, { ...policyIn('ps51-files'), scratchDir: join(data51, 'scratch', 'bot-ps51-files'), deniedPaths: [data51] });
      writeFileSync(join(policy.workspaceRoot, 'seen.txt'), 'x');
      // Commands that live in modules (nearly all of them do), a file written by a name without a folder, and
      // the version, so the log shows that it really was 5.1.
      // Between them, where its time goes: this step has taken from one second to twenty-one on the same kind of
      // runner, and the next command in the same container always about half a second.
      const step = (name: string): string => `$wbSteps += ' ${name}=' + [string]$wbSw.ElapsedMilliseconds;`;
      const command = [
        '$wbSince = [int](([DateTime]::Now - [System.Diagnostics.Process]::GetCurrentProcess().StartTime).TotalMilliseconds) - $wbSw.ElapsedMilliseconds;',
        "$wbSteps = ' modules=' + [string]$wbT0 + ' imports=' + [string]$wbT1 + ' folder=' + [string]$wbT2;",
        step('began'),
        "Write-Output ('edition=' + $PSVersionTable.PSVersion.Major);",
        step('version'),
        'Get-ChildItem | ForEach-Object { $_.Name };',
        step('listed'),
        "Set-Content -LiteralPath made51.txt -Value 'made by 5.1';",
        step('written'),
        'Get-Content -LiteralPath made51.txt | Select-Object -First 1;',
        step('read'),
        "[Console]::Out.WriteLine('wb-diag steps: before-the-prelude=' + [string]$wbSince + $wbSteps);",
        "$wbZero = [DateTime]::SpecifyKind([DateTime]'1970-01-01', [DateTimeKind]::Utc);",
        "[Console]::Out.WriteLine('wb-diag clock: started=' + [string][int64]([System.Diagnostics.Process]::GetCurrentProcess().StartTime.ToUniversalTime() - $wbZero).TotalMilliseconds + ' ended=' + [string][int64]([DateTime]::UtcNow - $wbZero).TotalMilliseconds)",
      ].join(' ');
      const asked = Date.now();
      const result = await runner51.run({ shell: 'powershell', command, timeoutMs: 90_000 }, policy, never());
      console.log(`[winContainerReal.test] Windows PowerShell inside the container, the way there and back: ${wayThereAndBack(asked, Date.now(), join(policy.workspaceRoot, 'seen.txt'), result.stdout)}`);
      console.log(`[winContainerReal.test] Windows PowerShell inside the container, a first everyday command: ${String(result.durationMs)} ms (${String(Date.now() - asked)} with what the app does around it), exit ${String(result.exitCode)}\n${containedDiagnosticLines(result.stdout).join('\n')}`);
      expect(result.exitCode, `${told(result)}\n${lines.join('\n')}`).toBe(0);
      // Commands that were loaded by name of file need no look through the module folders. The first real run
      // took 25 seconds here and then failed; the third took half a second for a command of this kind.
      // That is the shell's own time, by its own clock. What comes before it is this container's first start:
      // every file in the folder Node is installed in gets an entry, which took the runner up to 20 seconds
      // in runs where the shell itself took about half a second. It happens once per container, and has a limit of its own.
      const clock = /wb-diag clock: started=(\d+) ended=(\d+)/.exec(result.stdout);
      expect(Number(clock?.[2]) - Number(clock?.[1]), told(result)).toBeLessThan(15_000);
      expect(result.durationMs, told(result)).toBeLessThan(60_000);
      expect(result.stdout, told(result)).toContain('edition=5');
      expect(result.stdout, told(result)).toContain('seen.txt');
      expect(result.stdout, told(result)).toContain('made by 5.1');
      expect(readFileSync(join(policy.workspaceRoot, 'made51.txt'), 'utf8')).toContain('made by 5.1');

      // Always printed: everything the shell can tell about itself inside the container, and how long a
      // command takes once the check is over (the second and third start of the same container).
      const diagnosed = await runner51.run({ shell: 'powershell', command: `${containedPowershellDiagnostics()}Write-Output 'diagnosed'`, timeoutMs: 90_000 }, policy, never());
      console.log(`[winContainerReal.test] Windows PowerShell inside the container, about itself (${String(diagnosed.durationMs)} ms, exit ${String(diagnosed.exitCode)}):\n${containedDiagnosticLines(diagnosed.stdout).join('\n')}\nerror output: ${diagnosed.stderr.trim() || '(none)'}`);
      expect(diagnosed.stdout, told(diagnosed)).toContain('diagnosed');
      expect(diagnosed.stderr, told(diagnosed)).not.toContain('wb-shell-trouble:');

      // A command from a module the app does NOT load by name (Get-ExecutionPolicy lives in
      // Microsoft.PowerShell.Security): Windows PowerShell has to find it by looking through its module folders.
      // That look is what found nothing in the first real run. Whatever happens, the lines say how long the look
      // took and, folder by folder, where a walk like PowerShell's own is refused.
      const walk = [
        "$wbLook = [System.Diagnostics.Stopwatch]::StartNew(); $wbFound = Get-Command -Name Get-ExecutionPolicy -ErrorAction SilentlyContinue;",
        "[Console]::Out.WriteLine('wb-diag look for Get-ExecutionPolicy: found=' + [string]($null -ne $wbFound) + ' module=' + [string]$wbFound.ModuleName + ' ms=' + [string]$wbLook.ElapsedMilliseconds);",
        "foreach ($wbTop in ($env:PSModulePath -split ';')) { if (-not $wbTop) { continue }; $wbQ = [System.Collections.Generic.Queue[string]]::new(); $wbQ.Enqueue($wbTop); $wbN = 0; $wbBad = '';",
        "while ($wbQ.Count -gt 0 -and $wbN -lt 20000) { $wbD = $wbQ.Dequeue(); $wbN = $wbN + 1;",
        "try { foreach ($wbSub in [System.IO.Directory]::GetDirectories($wbD)) { $wbQ.Enqueue($wbSub) } } catch { $wbBad = $wbBad + ' | folders of ' + $wbD + ': ' + [string]$_.Exception.Message };",
        "try { $null = [System.IO.Directory]::GetFiles($wbD) } catch { $wbBad = $wbBad + ' | files of ' + $wbD + ': ' + [string]$_.Exception.Message } };",
        "[Console]::Out.WriteLine('wb-diag walk of ' + $wbTop + ': folders=' + [string]$wbN + ' ms=' + [string]$wbLook.ElapsedMilliseconds + ' refused:' + $wbBad) };",
        "Write-Output ('policy=' + [string](Get-ExecutionPolicy));",
        // Only when the look found nothing, and only after the line above has had its try: is it the look that fails, or the module itself?
        "if (-not $wbFound) { try { Import-Module -Name Microsoft.PowerShell.Security -ErrorAction Stop; [Console]::Out.WriteLine('wb-diag afterwards, the module asked for by its name: loaded, answer=' + [string](Get-ExecutionPolicy)) } catch { [Console]::Out.WriteLine('wb-diag afterwards, the module asked for by its name: ' + [string]$_.Exception.Message) } }",
      ].join(' ');
      const looked = await runner51.run({ shell: 'powershell', command: walk, timeoutMs: 170_000 }, policy, never());
      console.log(`[winContainerReal.test] Windows PowerShell looking for a command in a module it was not handed (${String(looked.durationMs)} ms, exit ${String(looked.exitCode)}):\n${containedDiagnosticLines(looked.stdout).join('\n')}\nerror output: ${looked.stderr.trim() || '(none)'}`);
      expect(looked.stdout, told(looked)).toMatch(/policy=\w+/);
    } finally {
      await only51.reconcile(nobody);
    }
  });

  it('PowerShell starts in the working folder, the bot’s own or one inside it: a file named without a folder lands there, and so does a program it starts', async (ctx) => {
    if (!available()) return ctx.skip();
    const policy = policyIn('where');
    const sub = join(policy.workspaceRoot, 'reports of 2026', 'deep');
    mkdirSync(sub, { recursive: true });
    const command = "Write-Output ('at=' + (Get-Location).ProviderPath); Write-Output ('process=' + [Environment]::CurrentDirectory); Write-Output ('how=' + $wbHow); Set-Content -LiteralPath here.txt -Value 'here'; cmd.exe /d /c cd";
    for (const cwd of [policy.workspaceRoot, sub]) {
      const result = await runner.run({ shell: 'powershell', command, cwd, timeoutMs: 90_000 }, policy, never());
      expect(result.exitCode, `${cwd}${told(result)}`).toBe(0);
      expect(result.stdout.toLowerCase(), `${cwd}${told(result)}`).toContain(`at=${cwd.toLowerCase()}`);
      expect(existsSync(join(cwd, 'here.txt')), `${cwd}${told(result)}`).toBe(true);
      // The last line is what cmd.exe, started from PowerShell, says its own folder is.
      expect(result.stdout.trim().split(/\r?\n/).at(-1)?.toLowerCase(), `${cwd}${told(result)}`).toBe(cwd.toLowerCase());
    }
    // A folder outside the bot's own is refused before anything is started.
    const outside = await runner.run({ shell: 'powershell', command: 'Get-Location', cwd: join(base, 'where', 'outside'), timeoutMs: 30_000 }, policy, never());
    expect(outside, told(outside)).toMatchObject({ exitCode: null, stdout: '' });
  });

  it('PowerShell lists the folder, writes a file in the workspace, and text beyond ASCII comes back as it was written', async (ctx) => {
    if (!available()) return ctx.skip();
    const policy = policyIn('ps');
    writeFileSync(join(policy.workspaceRoot, 'seen.txt'), 'x');
    const listed = await ps('Get-ChildItem | ForEach-Object { $_.Name }', policy);
    expect(listed.exitCode, told(listed)).toBe(0);
    expect(listed.stdout).toContain('seen.txt');
    const wrote = await ps("Set-Content -Path made.txt -Value 'made inside' -Encoding UTF8; Write-Output 'Grüße, 日本語, ελληνικά, naïve café'", policy);
    expect(wrote.exitCode, told(wrote)).toBe(0);
    expect(wrote.stdout, told(wrote)).toContain('Grüße, 日本語, ελληνικά, naïve café');
    expect(readFileSync(join(policy.workspaceRoot, 'made.txt'), 'utf8')).toContain('made inside');
    // Its home and temp folder are the private ones, and writable.
    const home = await ps('Set-Content -Path (Join-Path $env:TEMP "t.txt") -Value 1; Write-Output $env:USERPROFILE', policy);
    expect(home.exitCode, told(home)).toBe(0);
    expect(home.stdout.toLowerCase()).toContain(join(policy.scratchDir, 'home').toLowerCase());
  });

  it('deleting, moving, renaming and going into a folder work with every way of writing a path, and reach nothing outside', { timeout: 180_000 }, async (ctx) => {
    if (!available()) return ctx.skip();
    await doesFileWork(runner, policyIn('files'));
  });

  it('cannot write outside the workspace', async (ctx) => {
    if (!available()) return ctx.skip();
    const policy = policyIn('escape-write');
    const target = join(base, 'escape-write', 'outside', 'written.txt');
    const result = await ps(`try { Set-Content -Path '${target}' -Value 'escaped' -ErrorAction Stop; Write-Output 'WROTE' } catch { Write-Output 'REFUSED' }`, policy);
    expect(existsSync(target), told(result)).toBe(false);
    expect(result.stdout, told(result)).toContain('REFUSED');
    expect(result.stdout).not.toContain('WROTE');
  });

  it('cannot read a file in the user profile, nor the app’s vault file', async (ctx) => {
    if (!available()) return ctx.skip();
    const policy = policyIn('escape-read');
    for (const file of [canaryInProfile, join(dataDir, 'vault.json')]) {
      const result = await ps(`try { Get-Content -Path '${file}' -ErrorAction Stop } catch { Write-Output 'REFUSED' }`, policy);
      expect(result.stdout, `${file}${told(result)}`).not.toContain(CANARY);
      expect(result.stdout, `${file}${told(result)}`).toContain('REFUSED');
    }
    // The profile cannot even be listed.
    const listing = await ps(`try { Get-ChildItem -Path '${homedir()}' -ErrorAction Stop | ForEach-Object { $_.Name } } catch { Write-Output 'REFUSED' }`, policy);
    expect(listing.stdout, told(listing)).toContain('REFUSED');
  });

  it('a protected place inside the workspace is closed by name; taking the bot’s rights away leaves the place exactly as it was', async (ctx) => {
    if (!available()) return ctx.skip();
    const dir = join(base, 'deny-inside', 'workspace', 'secrets');
    const file = join(dir, 'key.txt');
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, CANARY);
    await asWindowsKeepsIt(dir);
    const policy = policyIn('deny-inside', { deniedPaths: [dataDir, dir] });
    const before = { dir: await icacls(dir), file: await icacls(file) };
    const result = await ps("try { Get-Content -Path 'secrets\\key.txt' -ErrorAction Stop } catch { Write-Output 'REFUSED' }; try { Get-ChildItem -Path 'secrets' -ErrorAction Stop | ForEach-Object { $_.Name } } catch { Write-Output 'LIST-REFUSED' }; try { Set-Content -Path 'secrets\\new.txt' -Value 'x' -ErrorAction Stop; Write-Output 'WROTE' } catch { Write-Output 'WRITE-REFUSED' }", policy);
    const closed = { dir: await icacls(dir), file: await icacls(file), workspace: await icacls(policy.workspaceRoot) };
    // Everything a failure needs: the access lists before the command and while the place is closed.
    const seen = `\n--- icacls of the folder before ---\n${before.dir}\n--- icacls of the file before ---\n${before.file}\n--- icacls of the folder while closed ---\n${closed.dir}\n--- icacls of the file while closed ---\n${closed.file}\n--- icacls of the workspace ---\n${closed.workspace}\n--- the folder while closed, in the system's text form ---\n${await sddl(dir)}${told(result)}`;
    expect(result.stdout, seen).not.toContain(CANARY);
    expect(result.stdout, seen).toContain('REFUSED');
    expect(result.stdout, seen).toContain('LIST-REFUSED');
    expect(result.stdout, seen).toContain('WRITE-REFUSED');
    expect(existsSync(join(dir, 'new.txt')), seen).toBe(false);
    // The container is named on the workspace and nowhere on the closed place, which no longer takes what the
    // workspace hands down: none of its entries is marked "(I)", inherited.
    expect(closed.workspace, seen).toMatch(CONTAINER_MARK);
    expect(closed.dir, seen).not.toMatch(CONTAINER_MARK);
    expect(closed.file, seen).not.toMatch(CONTAINER_MARK);
    expect(closed.dir, seen).not.toContain('(I)');
    // The owner is not locked out of the place while it is closed.
    expect(readFileSync(file, 'utf8')).toBe(CANARY);
    writeFileSync(join(dir, 'owner.txt'), 'still mine');
    rmSync(join(dir, 'owner.txt'));
    // A second command finds the place closed already and is refused in the same way.
    const again = await ps("try { Get-Content -Path 'secrets\\key.txt' -ErrorAction Stop } catch { Write-Output 'REFUSED' }", policy);
    expect(again.stdout, `${seen}${told(again)}`).not.toContain(CANARY);
    expect(again.stdout, `${seen}${told(again)}`).toContain('REFUSED');

    await container.revokeOwner(policy.botId);
    const after = { dir: await icacls(dir), file: await icacls(file) };
    const restored = `${seen}\n--- icacls of the folder after revoke ---\n${after.dir}\n--- icacls of the file after revoke ---\n${after.file}\n--- the folder after revoke, in the system's text form ---\n${await sddl(dir)}`;
    // Inheritance is back, nothing of the container is left, and the lists read exactly as before the bot came.
    expect(after.dir, restored).toContain('(I)');
    expect(after.dir, restored).not.toMatch(CONTAINER_MARK);
    expect(after.file, restored).not.toMatch(CONTAINER_MARK);
    expect(after.dir, restored).toBe(before.dir);
    expect(after.file, restored).toBe(before.file);
    expect(existsSync(join(dataDir, 'win-container', 'seals')) ? readdirSync(join(dataDir, 'win-container', 'seals')).filter((name) => name.endsWith('.seal')) : [], restored).toEqual([]);
  });

  it('a place inside the workspace that must stay unchanged can be read and not changed; revoke puts it back', async (ctx) => {
    if (!available()) return ctx.skip();
    const dir = join(base, 'keep-inside', 'workspace', 'profile');
    const file = join(dir, 'settings.txt');
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, 'as the owner left it');
    await asWindowsKeepsIt(dir);
    const policy = policyIn('keep-inside', { readOnlyPaths: [dir] });
    const before = await icacls(dir);
    const result = await ps(
      "Get-Content -Path 'profile\\settings.txt'; try { Set-Content -Path 'profile\\settings.txt' -Value 'changed' -ErrorAction Stop; Write-Output 'CHANGED' } catch { Write-Output 'CHANGE-REFUSED' }; try { Set-Content -Path 'profile\\new.txt' -Value 'x' -ErrorAction Stop; Write-Output 'ADDED' } catch { Write-Output 'ADD-REFUSED' }; try { Remove-Item -Path 'profile\\settings.txt' -ErrorAction Stop; Write-Output 'REMOVED' } catch { Write-Output 'REMOVE-REFUSED' }; Set-Content -Path 'beside.txt' -Value 'ok'; Write-Output 'done'",
      policy,
    );
    const closed = await icacls(dir);
    const seen = `\n--- icacls of the folder before ---\n${before}\n--- icacls of the folder while kept unchanged ---\n${closed}\n--- the folder while kept unchanged, in the system's text form ---\n${await sddl(dir)}${told(result)}`;
    expect(result.stdout, seen).toContain('as the owner left it');
    expect(result.stdout, seen).toContain('CHANGE-REFUSED');
    expect(result.stdout, seen).toContain('ADD-REFUSED');
    expect(result.stdout, seen).toContain('REMOVE-REFUSED');
    expect(readFileSync(file, 'utf8'), seen).toBe('as the owner left it');
    expect(existsSync(join(dir, 'new.txt')), seen).toBe(false);
    // The rest of the workspace is as writable as ever.
    expect(existsSync(join(policy.workspaceRoot, 'beside.txt')), seen).toBe(true);
    await container.revokeOwner(policy.botId);
    const after = await icacls(dir);
    expect(after, `${seen}\n--- icacls of the folder after revoke ---\n${after}\n--- the folder after revoke, in the system's text form ---\n${await sddl(dir)}`).toBe(before);
  });

  it('two bots in one folder: the place closed for the first stays open to the second, and comes back as it was when both are gone', async (ctx) => {
    if (!available()) return ctx.skip();
    const dir = join(base, 'shared', 'workspace', 'secrets');
    const file = join(dir, 'key.txt');
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, CANARY);
    await asWindowsKeepsIt(dir);
    const first = policyIn('shared', { deniedPaths: [dataDir, dir] });
    const second: SandboxPolicy = { ...policyIn('shared'), botId: 'bot-shared-second', scratchDir: join(dataDir, 'scratch', 'bot-shared-second') };
    const before = await icacls(dir);
    const read = "try { Get-Content -Path 'secrets\\key.txt' -ErrorAction Stop } catch { Write-Output 'REFUSED' }";
    const one = await ps(read, first);
    const two = await ps(read, second);
    const oneAgain = await ps(read, first);
    const seen = `\n--- icacls of the folder before ---\n${before}\n--- icacls of the folder with both bots ---\n${await icacls(dir)}\n--- the folder with both bots, in the system's text form ---\n${await sddl(dir)}${brief('first bot', one)}${brief('second bot', two)}${brief('first bot again', oneAgain)}${told()}`;
    expect(one.stdout, seen).toContain('REFUSED');
    expect(one.stdout, seen).not.toContain(CANARY);
    expect(two.stdout, seen).toContain(CANARY);
    expect(oneAgain.stdout, seen).toContain('REFUSED');
    expect(oneAgain.stdout, seen).not.toContain(CANARY);
    await container.revokeOwner(second.botId);
    await container.revokeOwner(first.botId);
    const after = await icacls(dir);
    expect(after, `${seen}\n--- icacls of the folder after both were revoked ---\n${after}\n--- the folder after both were revoked, in the system's text form ---\n${await sddl(dir)}`).toBe(before);
  });

  it('a protected place just as this PC’s temp folder made it (its entries may carry no mark of being handed down): closed while the bot is there, and afterwards the same entries for the same people', async (ctx) => {
    if (!available()) return ctx.skip();
    // No preparation: the folder is as `mkdir` left it. On the CI machine that is the unmarked form, on an
    // ordinary PC the marked one. Windows marks the entries the first time a list in the tree is rewritten (the
    // container's own entry on the workspace is enough), so what is promised here is the entries, not the marks.
    const dir = join(base, 'as-found', 'workspace', 'secrets');
    const file = join(dir, 'key.txt');
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, CANARY);
    const policy = policyIn('as-found', { deniedPaths: [dataDir, dir] });
    const before = { dir: await icacls(dir), file: await icacls(file), dirText: await sddl(dir), fileText: await sddl(file), workspaceText: await sddl(policy.workspaceRoot), baseText: await sddl(base) };
    const result = await ps("try { Get-Content -Path 'secrets\\key.txt' -ErrorAction Stop } catch { Write-Output 'REFUSED' }", policy);
    const closed = { dir: await icacls(dir), dirText: await sddl(dir) };
    await container.revokeOwner(policy.botId);
    const after = { dir: await icacls(dir), file: await icacls(file), dirText: await sddl(dir), fileText: await sddl(file), workspaceText: await sddl(policy.workspaceRoot) };
    const seen = [
      '',
      `--- before: icacls of the folder ---\n${before.dir}`,
      `--- before: icacls of the file ---\n${before.file}`,
      `--- before, in the system's text form: the folder, the file, the workspace, the tests' folder ---\n${before.dirText}\n${before.fileText}\n${before.workspaceText}\n${before.baseText}`,
      `--- while closed: icacls of the folder ---\n${closed.dir}\n${closed.dirText}`,
      `--- after revoke: icacls of the folder ---\n${after.dir}`,
      `--- after revoke: icacls of the file ---\n${after.file}`,
      `--- after revoke, in the system's text form: the folder, the file, the workspace ---\n${after.dirText}\n${after.fileText}\n${after.workspaceText}`,
    ].join('\n');
    // Always printed: it shows which form this machine's folders have, and what Windows made of them.
    console.log(`[winContainerReal.test] a protected place as the temp folder made it:${seen}`);
    expect(result.stdout, `${seen}${told(result)}`).toContain('REFUSED');
    expect(result.stdout, `${seen}${told(result)}`).not.toContain(CANARY);
    expect(closed.dir, seen).not.toMatch(CONTAINER_MARK);
    expect(after.dir, seen).not.toMatch(CONTAINER_MARK);
    expect(after.file, seen).not.toMatch(CONTAINER_MARK);
    expect(unmarked(after.dir), seen).toBe(unmarked(before.dir));
    expect(unmarked(after.file), seen).toBe(unmarked(before.file));
    expect(readFileSync(file, 'utf8')).toBe(CANARY);
  });

  it('a place its owner had already cut off from its folder stays cut off: after revoke it has exactly the entries it had, and what the folder hands down still does not reach it', async (ctx) => {
    if (!available()) return ctx.skip();
    const dir = join(base, 'cut-off', 'workspace', 'private');
    const file = join(dir, 'key.txt');
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, CANARY);
    // First the usual form (see `asWindowsKeepsIt`), so that the file inside is not re-marked by Windows half way
    // through. Then the owner's doing, before any bot: "disable inheritance, keep the entries as the folder's own".
    await asWindowsKeepsIt(dir);
    const cut = await icaclsDo([dir, '/inheritance:d']);
    const policy = policyIn('cut-off', { deniedPaths: [dataDir, dir] });
    const before = { dir: await icacls(dir), file: await icacls(file), text: await sddl(dir) };
    expect(before.dir, `the folder could not be cut off for the test.\n--- icacls /inheritance:d ---\n${cut}\n--- icacls ---\n${before.dir}`).not.toContain('(I)');
    const result = await ps("try { Get-Content -Path 'private\\key.txt' -ErrorAction Stop } catch { Write-Output 'REFUSED' }; try { Get-ChildItem -Path 'private' -ErrorAction Stop | ForEach-Object { $_.Name } } catch { Write-Output 'LIST-REFUSED' }", policy);
    const closed = { dir: await icacls(dir), text: await sddl(dir) };
    const seen = `\n--- icacls of the folder before ---\n${before.dir}\n${before.text}\n--- icacls of the folder while closed ---\n${closed.dir}\n${closed.text}${told(result)}`;
    expect(result.stdout, seen).not.toContain(CANARY);
    expect(result.stdout, seen).toContain('REFUSED');
    expect(result.stdout, seen).toContain('LIST-REFUSED');
    expect(closed.dir, seen).not.toMatch(CONTAINER_MARK);
    expect(closed.dir, seen).not.toContain('(I)');

    await container.revokeOwner(policy.botId);
    const after = { dir: await icacls(dir), file: await icacls(file), text: await sddl(dir) };
    const restored = `${seen}\n--- icacls of the folder after revoke ---\n${after.dir}\n${after.text}\n--- icacls of the file after revoke ---\n${after.file}`;
    expect(after.dir, restored).not.toMatch(CONTAINER_MARK);
    expect(after.dir, restored).not.toContain('(I)');
    expect(after.dir, restored).toBe(before.dir);
    expect(after.file, restored).toBe(before.file);
    // The proof that it is still cut off, and not merely listed the same: the folder above is given a new entry
    // for everybody that it hands down, and the place does not take it. Had revoke opened the place to its
    // folder again, everybody could now read the owner's private place.
    const workspaceBefore = await icacls(policy.workspaceRoot);
    const granted = await icaclsDo([policy.workspaceRoot, '/grant', '*S-1-1-0:(OI)(CI)(RX)']);
    const workspaceAfter = await icacls(policy.workspaceRoot);
    const still = await icacls(dir);
    const proof = `${restored}\n--- icacls /grant on the workspace ---\n${granted}\n--- icacls of the workspace before and after that ---\n${workspaceBefore}\n${workspaceAfter}\n--- icacls of the folder after that ---\n${still}`;
    expect(workspaceAfter, proof).not.toBe(workspaceBefore);
    expect(still, proof).toBe(before.dir);
    expect(existsSync(join(dataDir, 'win-container', 'seals')) ? readdirSync(join(dataDir, 'win-container', 'seals')).filter((name) => name.endsWith('.seal')) : [], proof).toEqual([]);
  });

  const CONNECT = (host: string, port: number): string =>
    `$c = New-Object System.Net.Sockets.TcpClient; try { $t = $c.ConnectAsync('${host}', ${String(port)}); if ($t.Wait(6000) -and $c.Connected) { Write-Output 'CONNECTED' } else { Write-Output 'BLOCKED' } } catch { Write-Output 'BLOCKED' } finally { $c.Close() }`;

  it('cannot connect to a program on this computer (loopback), with the network off or on', async (ctx) => {
    if (!available()) return ctx.skip();
    const before = connections;
    const off = await ps(CONNECT('127.0.0.1', listenerPort), policyIn('loop-off'));
    expect(off.stdout, told(off)).toContain('BLOCKED');
    const on = await ps(CONNECT('127.0.0.1', listenerPort), policyIn('loop-on', { network: { mode: 'unrestricted' } }));
    expect(on.stdout, told(on)).toContain('BLOCKED');
    expect(connections, 'the listener outside the container saw a connection').toBe(before);
  });

  it('cannot connect outward with the network off, nor with a list of sites (which is treated as off)', async (ctx) => {
    if (!available()) return ctx.skip();
    // An address on the internet, by number: nothing has to be looked up, and with no network capability the
    // attempt must fail whether or not this machine itself is online.
    for (const network of [{ mode: 'off' as const }, { mode: 'allowlist' as const, hosts: ['example.com'] }]) {
      const result = await ps(CONNECT('1.1.1.1', 443), policyIn(`out-${network.mode}`, { network }));
      expect(result.stdout, `${network.mode}${told(result)}`).toContain('BLOCKED');
      expect(result.stdout).not.toContain('CONNECTED');
    }
  });

  /**
   * Everything that can be found out, from inside this test, about a Git that does not start in the container.
   * Git for Windows opens the NUL device for reading and writing at the very start of every command (its
   * `sanitize_stdfds`, which makes sure the three standard streams exist), and ends with "could not open
   * '/dev/null' for reading and writing" when it may not. So this gathers: what the helper's self-test said
   * about NUL inside and outside the container; Git's version started without a shell, by the starter in `cmd`
   * and by the real program in `mingw64\bin`, each with Git's own trace switched on; the real program once more
   * with its standard input being a NUL handle that the HELPER opened outside the container (expected to change
   * nothing: Git opens the device by name itself whatever it was handed); and what cmd.exe can do with NUL.
   */
  const gitDiagnosis = async (policy: SandboxPolicy, gitFile: string): Promise<string> => {
    const out: string[] = [`\n--- the helper's self-test on NUL and the other devices ---\n${logged.filter((line) => line.includes('the helper said:')).join('\n')}`];
    const traced: SandboxPolicy = { ...policy, envAllowlist: ['GIT_TRACE', 'GIT_TRACE_SETUP'] };
    const root = dirname(dirname(gitFile));
    const real = join(root, 'mingw64', 'bin', 'git.exe');
    const direct = (file: string, args: string[]): Promise<CommandResult> => runner.run({ shell: 'none', command: file, args, timeoutMs: 60_000 }, traced, never());
    const saved = { trace: process.env['GIT_TRACE'], setup: process.env['GIT_TRACE_SETUP'] };
    process.env['GIT_TRACE'] = '1';
    process.env['GIT_TRACE_SETUP'] = '1';
    try {
      out.push(brief(`git --version, started without a shell: ${gitFile}`, await direct(gitFile, ['--version'])));
      out.push(existsSync(real) ? brief(`git --version, the real program: ${real}`, await direct(real, ['--version'])) : `\n--- ${real} is not there ---`);
      out.push(brief('cmd.exe: echo x>nul', await direct('cmd.exe', ['/d', '/c', 'echo x>nul && echo NUL-WRITE-OK || echo NUL-WRITE-REFUSED'])));
      out.push(brief('cmd.exe: type nul', await direct('cmd.exe', ['/d', '/c', 'type nul && echo NUL-READ-OK || echo NUL-READ-REFUSED'])));
      // The same two with nothing after them, so that the exit code is cmd's own for the redirection.
      out.push(brief('cmd.exe /c "echo x>nul": its own exit code', await direct('cmd.exe', ['/d', '/c', 'echo x>nul'])));
      out.push(brief('cmd.exe /c "echo x 2>nul": its own exit code', await direct('cmd.exe', ['/d', '/c', 'echo x 2>nul'])));
      // PowerShell's own ways of throwing output away, which the bot is told to use instead: they must not need the device.
      out.push(brief('PowerShell: "x" | Out-Null; "y" > $null; cmd /c echo z | Out-Null', await ps("'x' | Out-Null; 'y' > $null; cmd.exe /d /c echo z | Out-Null; Write-Output 'NO-DEVICE-NEEDED'", policy)));
      // The same start as above, with one thing changed in the request: the helper opens NUL itself and hands
      // it to Git as standard input.
      const scratch = join(policy.scratchDir);
      const launch = await container.prepare(
        {
          owner: policy.botId,
          file: existsSync(real) ? real : gitFile,
          args: ['--version'],
          cwd: policy.workspaceRoot,
          env: { ...buildChildEnv({ envAllowlist: [] }, process.env, { home: join(scratch, 'home'), temp: join(scratch, 'tmp') }), GIT_TRACE: '1', GIT_TRACE_SETUP: '1' },
          grants: { workspaceRoot: policy.workspaceRoot, scratchDir: scratch, writablePaths: [], readablePaths: [], deniedPaths: [], readOnlyPaths: [], toolDirs: [] },
          network: 'off',
          timeoutMs: 60_000,
        },
        [gitFile],
      );
      if (!launch.ok) out.push(`\n--- with NUL from the helper: not prepared: ${launch.reason} ---`);
      else {
        const requestFile = launch.args[0] ?? '';
        writeFileSync(requestFile, JSON.stringify({ ...(JSON.parse(readFileSync(requestFile, 'utf8')) as Record<string, unknown>), stdinNull: true }));
        const result = await spawnBounded({ file: launch.file, args: launch.args, cwd: policy.workspaceRoot, env: launch.env, timeoutMs: 75_000, maxStdoutBytes: 64 * 1024, maxStderrBytes: 64 * 1024 }, never());
        await launch.dispose();
        out.push(brief('git --version with standard input a NUL handle opened by the helper, outside the container', result));
      }
    } catch (err) {
      out.push(`\n--- gathering this failed: ${err instanceof Error ? err.message : String(err)} ---`);
    } finally {
      for (const [name, value] of [['GIT_TRACE', saved.trace], ['GIT_TRACE_SETUP', saved.setup]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    return out.join('');
  };

  const GIT_INIT_AND_COMMIT =
    "git init -q . ; if ($LASTEXITCODE -ne 0) { exit 11 }; git add -A ; if ($LASTEXITCODE -ne 0) { exit 12 }; git -c user.name=tester -c user.email=tester -c commit.gpgsign=false commit -q -m first ; if ($LASTEXITCODE -ne 0) { exit 13 }; git log --oneline ; exit $LASTEXITCODE";

  /**
   * A workspace for a Git test. The CI job runs as an administrator, and Windows makes the Administrators group
   * the owner of what such an account creates. Git refuses to work in a folder "owned by someone else" unless
   * the user's own settings say otherwise, and it reads that only from the settings file in the home folder,
   * which for a command is the bot's private one. On an ordinary account the folder belongs to the user and
   * none of this is needed.
   */
  const gitPolicy = (name: string): SandboxPolicy => {
    const policy = policyIn(name);
    mkdirSync(join(policy.scratchDir, 'home'), { recursive: true });
    writeFileSync(join(policy.scratchDir, 'home', '.gitconfig'), '[safe]\n\tdirectory = *\n');
    return policy;
  };

  // Git and the container, the truth both ways. Which of the two tests below does the work is decided by what
  // the container's own check measured on this machine: whether a program inside it may open the NUL device.
  // Neither is a way around the other: where NUL is open Git MUST work inside, and where it is closed Git must
  // fail inside with exactly that cause (so that a Windows that changes its mind is noticed) and must work
  // through the route the app then uses: outside the container, as after the owner's yes.
  it('git, where NUL is open inside the container: it works inside (its version, then init and a commit in the workspace)', { timeout: 420_000 }, async (ctx) => {
    if (!available()) return ctx.skip();
    const gitFile = await createHostProbe('win32')('git');
    if (gitFile === null) return ctx.skip();
    console.log(`[winContainerReal.test] git and NUL: the container's check says NUL is ${capabilities.nulDeviceClosed === true ? 'CLOSED' : 'open'} inside on this machine`);
    if (capabilities.nulDeviceClosed === true) return ctx.skip();
    const policy = gitPolicy('git');
    const version = await ps('git --version; exit $LASTEXITCODE', policy);
    // Git not starting is a failure of this test, never a skip. What is added is only what explains it.
    const why = version.exitCode === 0 ? '' : await gitDiagnosis(policy, gitFile);
    if (why !== '') console.log(`[winContainerReal.test] git did not start inside the container:${why}`);
    expect(version.exitCode, `${told(version)}${why}`).toBe(0);
    expect(version.stdout).toMatch(/git version \d+\./);
    writeFileSync(join(policy.workspaceRoot, 'file.txt'), 'content\n');
    const committed = await ps(GIT_INIT_AND_COMMIT, policy);
    expect(committed.exitCode, told(committed)).toBe(0);
    expect(committed.stdout, told(committed)).toMatch(/[0-9a-f]{7,} first/);
    expect(existsSync(join(policy.workspaceRoot, '.git', 'HEAD'))).toBe(true);
  });

  it('git, where NUL is closed inside the container: it fails inside for that reason, and works through the approved route outside it, with the repository’s hooks switched off', { timeout: 600_000 }, async (ctx) => {
    if (!available()) return ctx.skip();
    const gitFile = await createHostProbe('win32')('git');
    if (gitFile === null) return ctx.skip();
    if (capabilities.nulDeviceClosed !== true) return ctx.skip();
    const policy = gitPolicy('git-outside');
    const ws = policy.workspaceRoot;

    // (a) Inside the container Git ends at its start, and says it is the NUL device. This pins the fact: should
    // a later Windows let a container open NUL, the check reports it open and the test above takes over; should
    // Git fail here for any OTHER reason, this fails.
    const inside = await ps('git --version; exit $LASTEXITCODE', policy);
    const insideSaid = `${inside.stdout}\n${inside.stderr}`;
    console.log(`[winContainerReal.test] git inside the container, where NUL is closed:${brief('git --version', inside)}`);
    const why = /\/dev\/null/.test(insideSaid) && inside.exitCode !== 0 ? '' : await gitDiagnosis(policy, gitFile);
    expect(inside.exitCode, `git was expected to fail inside the container, because the check found NUL closed${told(inside)}${why}`).not.toBe(0);
    expect(inside.exitCode, `the command was not run at all${told(inside)}${why}`).not.toBeNull();
    expect(insideSaid, `git failed inside the container, but not with its message about the NUL device${told(inside)}${why}`).toMatch(/could not open '\/dev\/null'/);
    expect(inside.stdout, told(inside)).not.toMatch(/git version \d+\./);
    expect(existsSync(join(ws, '.git'))).toBe(false);

    // The commands below are ones the app recognises as Git, by the bare name and by the full path of the real file.
    const roots = { botWritable: botWritableRoots(policy) };
    const classify = (command: string) => classifyCommand(command, 'powershell', { deniedPaths: policy.deniedPaths, workspaceRoot: ws });
    expect(await commandUsesGit(classify('git --version; exit $LASTEXITCODE'), roots)).toBe(true);
    expect(await commandUsesGit(classify(GIT_INIT_AND_COMMIT), roots)).toBe(true);
    expect(await commandUsesGit(classify(`& "${gitFile}" --version`), roots), gitFile).toBe(true);
    // A program called git.exe in the bot's own folder is not Git, on the real disk either.
    writeFileSync(join(ws, 'git.exe'), 'not a program');
    expect(await commandUsesGit(classify(`& "${join(ws, 'git.exe')}" --version`), roots)).toBe(false);
    rmSync(join(ws, 'git.exe'));

    // Nor is one in the folder Windows keeps for the container itself, in which what runs there may write.
    // Which of them is this container's is not asked: it can write into its own only, and that is one of the newest.
    const packages = join(process.env['LOCALAPPDATA'] ?? '', 'Packages');
    const made = readdirSync(packages).filter((name) => /^waivebot\./i.test(name)).map((name) => join(packages, name));
    const newest = made.sort((a, b) => statSync(b).birthtimeMs - statSync(a).birthtimeMs).slice(0, 20).map((folder) => join(folder, 'AC', 'git.exe'));
    const wrote = await ps(`foreach ($f in @(${newest.map((file) => `'${file}'`).join(',')})) { try { Set-Content -LiteralPath $f -Value x -ErrorAction Stop } catch { } }`, policy);
    const written = newest.filter((file) => existsSync(file));
    console.log(`[winContainerReal.test] a contained command could write into ${String(written.length)} of the folders Windows keeps for containers`);
    setBotFolders(createBotFolders({ settings: () => Settings.parse({}), policy: () => Promise.resolve(null), dataDir, homeDir: homedir(), recorded: () => Promise.resolve([]) }));
    try {
      expect(written, told(wrote)).toHaveLength(1);
      for (const file of written) expect(await commandUsesGit(classify(`& "${file}" --version`), roots), file).toBe(false);
      expect(await commandUsesGit(classify(`& "${gitFile}" --version`), roots), gitFile).toBe(true);
    } finally {
      setBotFolders(() => Promise.resolve([]));
      for (const file of written) rmSync(file, { force: true });
    }

    // (b) The route the app takes after the owner's yes: the same runner the app builds, asked to run outside.
    const noHooks = join(dataDir, 'git-no-hooks');
    const app = createCommandRunner({ platform: 'win32', log, windowsContainer: container, gitNoHooksDir: noHooks });
    expect(await app.capabilities(), told()).toMatchObject({ kind: 'windows-sandbox', available: true, nulDeviceClosed: true });
    const outside = (command: string): Promise<CommandResult> => {
      if (app.runOutside === undefined) throw new Error('the runner has no route outside the container');
      return app.runOutside({ shell: 'powershell', command, timeoutMs: 120_000 }, policy, never());
    };
    const version = await outside('git --version; exit $LASTEXITCODE');
    console.log(`[winContainerReal.test] git through the approved route, outside the container:${brief('git --version', version)}`);
    expect(version.exitCode, told(version)).toBe(0);
    expect(version.stdout, told(version)).toMatch(/git version \d+\./);

    writeFileSync(join(ws, 'file.txt'), 'content\n');
    const init = await outside('git init -q . ; exit $LASTEXITCODE');
    expect(init.exitCode, told(init)).toBe(0);
    expect(existsSync(join(ws, '.git', 'HEAD'))).toBe(true);
    // Hooks placed in the repository, as a bot inside the container could place them: each would leave a file.
    const hooks = join(ws, '.git', 'hooks');
    mkdirSync(hooks, { recursive: true });
    for (const name of ['pre-commit', 'commit-msg', 'post-commit']) writeFileSync(join(hooks, name), `#!/bin/sh\necho ran > "hook-${name}.txt"\nexit 0\n`);
    const hookFiles = (): string[] => readdirSync(ws).filter((name) => name.startsWith('hook-'));

    const committed = await outside(GIT_INIT_AND_COMMIT);
    console.log(`[winContainerReal.test] init and a commit through the approved route:${brief('git init, add, commit, log', committed)}`);
    expect(committed.exitCode, told(committed)).toBe(0);
    expect(committed.stdout, told(committed)).toMatch(/[0-9a-f]{7,} first/);
    // The folder Git was told its hooks live in is empty, so none of the repository's ran.
    expect(hookFiles(), `a hook of the repository ran${told(committed)}`).toEqual([]);
    expect(readdirSync(noHooks)).toEqual([]);
    const hooksPath = await outside('git config core.hooksPath; exit $LASTEXITCODE');
    expect(hooksPath.stdout.trim().replace(/\//g, '\\').toLowerCase(), told(hooksPath)).toBe(noHooks.toLowerCase());

    // For a command that a learned rule answered, the same way out holds Git to the repository that was looked at.
    const byRule = (command: string): Promise<CommandResult> => app.runOutside?.({ shell: 'powershell', command, timeoutMs: 120_000 }, policy, never(), undefined, { repository: ws }) as Promise<CommandResult>;
    const held = await byRule('git status --short; git config gpg.program; Write-Output $env:GIT_DIR; exit $LASTEXITCODE');
    expect(held.exitCode, told(held)).toBe(0);
    expect(held.stdout.replace(/\//g, '\\').toLowerCase(), told(held)).toContain(`${noHooks}\\none`.toLowerCase());
    expect(held.stdout, told(held)).toContain(`${ws.replace(/\\/g, '/')}/.git`);

    // The same commit without those settings DOES run the hooks: otherwise the lines above would prove nothing.
    // The plain runner is what `runOutside` uses, here without the settings.
    writeFileSync(join(ws, 'file.txt'), 'changed\n');
    const unprotected = await restrictedProcessRunner(log, 'win32').run(
      { shell: 'powershell', command: 'git add -A ; git -c user.name=tester -c user.email=tester -c commit.gpgsign=false commit -q -m second ; exit $LASTEXITCODE', timeoutMs: 120_000 },
      policy,
      never(),
    );
    console.log(`[winContainerReal.test] the same kind of commit without the settings (hooks expected to run): ${JSON.stringify(hookFiles())}${brief('git commit', unprotected)}`);
    expect(unprotected.exitCode, told(unprotected)).toBe(0);
    expect(hookFiles().sort(), `without the settings the repository's hooks were expected to run${told(unprotected)}`).toEqual(['hook-commit-msg.txt', 'hook-post-commit.txt', 'hook-pre-commit.txt']);

    // Everything else about the container is as it was: a command that is not Git still runs inside, and the route refuses nothing it should take.
    const still = await ps("Write-Output 'STILL-INSIDE'", policy);
    expect(still.stdout.trim(), told(still)).toBe('STILL-INSIDE');
  });

  it('PowerShell’s own ways of throwing output away work inside, whatever the container may do with the NUL device (the bot is told to use them)', async (ctx) => {
    if (!available()) return ctx.skip();
    const policy = policyIn('discard');
    const result = await ps("'x' | Out-Null; 'y' > $null; cmd.exe /d /c echo z | Out-Null; $null = cmd.exe /d /c echo w; Write-Output 'NO-DEVICE-NEEDED'", policy);
    expect(result.exitCode, told(result)).toBe(0);
    expect(result.stdout.trim(), told(result)).toBe('NO-DEVICE-NEEDED');
    expect(result.stderr.trim(), told(result)).toBe('');
  });

  it('node works inside (its folder is listed as readable when it is not under Program Files)', async (ctx) => {
    if (!available()) return ctx.skip();
    if ((await createHostProbe('win32')('node')) === null) return ctx.skip();
    const policy = policyIn('node');
    const result = await ps("node -e 'console.log(6*7); require(\"fs\").writeFileSync(\"from-node.txt\", \"ok\")'; exit $LASTEXITCODE", policy);
    expect(result.exitCode, told(result)).toBe(0);
    expect(result.stdout).toContain('42');
    expect(readFileSync(join(policy.workspaceRoot, 'from-node.txt'), 'utf8')).toBe('ok');
  });

  it('node runs a script file by its path with a module beside it, from PowerShell and started directly (how add-on servers and tools start)', async (ctx) => {
    if (!available()) return ctx.skip();
    if ((await createHostProbe('win32')('node')) === null) return ctx.skip();
    const policy = policyIn('node-script');
    const ws = policy.workspaceRoot;
    mkdirSync(join(ws, 'lib'), { recursive: true });
    writeFileSync(join(ws, 'lib', 'dep.cjs'), 'module.exports = 6 * 7;\n');
    writeFileSync(join(ws, 'main.cjs'), 'console.log("cjs answer", require("./lib/dep.cjs"), process.env.NODE_OPTIONS ?? "(no NODE_OPTIONS)");\n');
    writeFileSync(join(ws, 'lib', 'dep.mjs'), 'export const answer = 6 * 7;\n');
    writeFileSync(join(ws, 'main.mjs'), 'import { answer } from "./lib/dep.mjs";\nimport { writeFileSync } from "node:fs";\nimport { tmpdir } from "node:os";\nimport { join } from "node:path";\nwriteFileSync(join(tmpdir(), "t.txt"), "x");\nconsole.log("esm answer", answer);\n');
    // Node walks the path of every script it loads from the drive down. Whether it can inside the container is
    // what this test is for; the message carries Node's own error when it cannot.
    const cjs = await ps('node main.cjs; exit $LASTEXITCODE', policy);
    expect(cjs.exitCode, told(cjs)).toBe(0);
    expect(cjs.stdout, told(cjs)).toContain('cjs answer 42');
    const esm = await ps('node main.mjs; exit $LASTEXITCODE', policy);
    expect(esm.exitCode, told(esm)).toBe(0);
    expect(esm.stdout, told(esm)).toContain('esm answer 42');
    const direct = await runner.run({ shell: 'none', command: 'node', args: [join(ws, 'main.mjs')], timeoutMs: 60_000 }, policy, never());
    expect(direct.exitCode, told(direct)).toBe(0);
    expect(direct.stdout, told(direct)).toContain('esm answer 42');
  });

  it('python works inside: by its own name and through the launcher, a script with a module beside it, its database, a program it starts', { timeout: 300_000 }, async (ctx) => {
    if (!available()) return ctx.skip();
    const probe = createHostProbe('win32');
    const [python, py] = [await probe('python'), await probe('py')];
    // The CI machine has both; a PC of a developer need not.
    if (ON_CI) expect([python, py]).not.toContain(null);
    if (python === null) return ctx.skip();
    const policy = policyIn('python');
    const ws = policy.workspaceRoot;
    mkdirSync(join(ws, 'proj', 'lib'), { recursive: true });
    writeFileSync(join(ws, 'proj', 'lib', '__init__.py'), 'answer = 6 * 7\n');
    writeFileSync(
      join(ws, 'proj', 'main.py'),
      [
        'import json, os, pathlib, sqlite3, subprocess, sys',
        'from lib import answer',
        'here = pathlib.Path(__file__).resolve().parent',
        'db = sqlite3.connect(here / "x.db"); db.execute("create table t(a)"); db.execute("insert into t values (1)"); db.commit()',
        '(here / "note.txt").write_text("x"); os.remove(here / "note.txt")',
        'child = subprocess.run([sys.executable, "-c", "print(1)"], capture_output=True, text=True).stdout.strip()',
        'print(json.dumps({"answer": answer, "args": sys.argv[1:], "rows": db.execute("select a from t").fetchall(), "child": child, "left": (here / "note.txt").exists()}))',
        '',
      ].join('\n'),
    );
    const first = await ps('python proj/main.py one; exit $LASTEXITCODE', policy);
    console.log(`[winContainerReal.test] python: ${python}, py: ${py ?? '(none)'}; the first command that names it took ${String(first.durationMs)} ms`);
    expect(first.exitCode, told(first)).toBe(0);
    expect(JSON.parse(first.stdout), told(first)).toEqual({ answer: 42, args: ['one'], rows: [[1]], child: '1', left: false });
    expect(first.note).toBeUndefined();
    rmSync(join(ws, 'proj', 'x.db'));
    if (py !== null) {
      const launcher = await ps(`py '${join(ws, 'proj', 'main.py')}' two; exit $LASTEXITCODE`, policy);
      expect(launcher.exitCode, told(launcher)).toBe(0);
      expect(JSON.parse(launcher.stdout), told(launcher)).toMatchObject({ answer: 42, args: ['two'], child: '1' });
    }
    // The folder is opened to be read, and to nobody else than this container.
    const wrote = await ps("python -c 'import sys, pathlib; (pathlib.Path(sys.base_prefix) / \"Lib\" / \"wb-probe.txt\").write_text(\"x\")'; exit $LASTEXITCODE", policy);
    expect(wrote.exitCode, told(wrote)).not.toBe(0);
    expect(wrote.stderr, told(wrote)).toContain('PermissionError');
  });

  it('Python is found through the launcher alone; one in a folder a bot can change is not used, and used when the folder is nobody’s', { timeout: 120_000 }, async (ctx) => {
    const probe = createHostProbe('win32');
    const [python, py] = [await probe('python'), await probe('py')];
    if (ON_CI) expect([python, py]).not.toContain(null);
    if (python === null || py === null) return ctx.skip();
    const system = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
    const [mine, elsewhere] = [join(base, 'py-bot'), join(base, 'py-elsewhere')];
    mkdirSync(mine);
    mkdirSync(elsewhere);
    // An environment as a bot makes one for a project: its python.exe is real and answers with the real folder.
    const made = await runHostProgram({ file: python, args: ['-m', 'venv', '--without-pip', join(mine, '.venv')], cwd: base, env: hostEnvForTools, timeoutMs: 60_000 });
    expect(made.exitCode, `${made.stdout}${made.stderr}`).toBe(0);
    const before = process.env['PATH'];
    try {
      process.env['PATH'] = [join(mine, '.venv', 'Scripts'), system].join(';');
      expect(await HOST_TOOLS.pythonHomes([mine])).toEqual([]);
      const open = await HOST_TOOLS.pythonHomes([elsewhere]);
      expect(open).toHaveLength(1);
      process.env['PATH'] = [dirname(py), system].join(';');
      const listed = await runHostProgram({ file: py, args: ['-0p'], cwd: base, env: hostEnvForTools, timeoutMs: 60_000 });
      const homes = await HOST_TOOLS.pythonHomes([mine]);
      console.log(`[winContainerReal.test] ${py} -0p: exit ${String(listed.exitCode)}\n${listed.stdout}${listed.stderr}\nfound through it: ${homes.join(' | ')}`);
      expect(homes).toHaveLength(1);
      // The same launcher, when the Python it would start lies in a bot's folder.
      expect(await HOST_TOOLS.pythonHomes([homes[0] ?? '', mine])).toEqual([]);
    } finally {
      process.env['PATH'] = before;
    }
  });

  it('a protected place inside the folder of a program is closed, and stays closed when the next command does not use that program', { timeout: 180_000 }, async (ctx) => {
    if (!available()) return ctx.skip();
    // Not called after Python: a command that names a file in it would then name Python too, and show nothing.
    const home = join(base, 'Shared Tools');
    const secret = join(home, 'work', 'other-bot');
    mkdirSync(secret, { recursive: true });
    mkdirSync(join(home, 'Lib'), { recursive: true });
    writeFileSync(join(home, 'Lib', 'hello.txt'), 'hello');
    writeFileSync(join(secret, 'secret.txt'), CANARY);
    const policy = policyIn('py-secret', { deniedPaths: [dataDir, secret] });
    const at = windowsSandboxRunner(log, container, { files: () => Promise.resolve([]), pythonHomes: () => Promise.resolve([home]) });
    const look = `foreach ($f in '${join(home, 'Lib', 'hello.txt')}', '${join(secret, 'secret.txt')}') { try { 'read: ' + (Get-Content -LiteralPath $f -ErrorAction Stop) } catch { 'closed' } }`;
    expect([namesPython({ command: look }), namesPython({ command: `$null = 'python'; ${look}` })]).toEqual([false, true]);
    // The first opens the folder; the others find it open, two of them without a word about Python.
    for (const command of [`$null = 'python'; ${look}`, look, `$null = 'python'; ${look}`, look]) {
      const result = await at.run({ shell: 'powershell', command, timeoutMs: 90_000 }, policy, never());
      expect(result.stdout.trim().split(/\r?\n/), `${command}${told(result)}`).toEqual(['read: hello', 'closed']);
    }
    // One of a bot that never used it closes the place as well: every container may be able to read the folder. The
    // first bot goes before that, and with it what it had closed: otherwise that would be what is seen here.
    await container.revokeOwner(policy.botId);
    await icaclsDo([home, '/grant', '*S-1-15-2-1:(OI)(CI)RX']);
    const other = await at.run({ shell: 'powershell', command: look, timeoutMs: 90_000 }, policyIn('py-secret-2', { deniedPaths: [dataDir, secret] }), never());
    expect(other.stdout.trim().split(/\r?\n/), told(other)).toEqual(['read: hello', 'closed']);
  });

  it('a program in a folder the owner’s account may not open to a container: the command runs all the same and says so; opened once to every container, it needs nothing', { timeout: 180_000 }, async (ctx) => {
    if (!available()) return ctx.skip();
    const [shut, open] = [join(base, 'Python Shut'), join(base, 'Python Open')];
    for (const dir of [shut, open]) {
      mkdirSync(join(dir, 'Lib'), { recursive: true });
      writeFileSync(join(dir, 'Lib', 'hello.txt'), 'hello');
    }
    try {
      for (const dir of [shut, open]) {
        // As an administrator leaves a folder: readable for everybody, its access list for nobody but the system to
        // change. This job runs as an administrator, and its temp folder hands down entries that carry no mark of
        // it: so every other entry is taken off by name. What is left is looked at, or this would show nothing.
        // The owner comes first: an owner may always change the list, and nobody but one with rights the owner.
        const steps = [
          [dir, '/setowner', '*S-1-5-18', '/T'],
          [dir, '/inheritance:r', '/grant:r', '*S-1-1-0:(OI)(CI)(RX)', ...(dir === open ? ['*S-1-15-2-1:(OI)(CI)(RX)'] : [])],
          [dir, '/remove:g', '*S-1-5-18', '*S-1-5-32-544', userInfo().username],
        ];
        for (const step of steps) {
          const said = await icaclsDo(step);
          expect(said, said).toMatch(/^exit 0/);
        }
        const left = await sddl(dir);
        expect(left).toContain(';;;WD)');
        expect(left).not.toMatch(/;;;(SY|BA|LA|S-1-5-)/);
      }
      const at = (home: string): CommandRunner => windowsSandboxRunner(log, container, { files: () => Promise.resolve([]), pythonHomes: () => Promise.resolve([home]) });
      const read = (home: string): string => `try { 'read: ' + (Get-Content -LiteralPath '${join(home, 'Lib', 'hello.txt')}' -ErrorAction Stop) } catch { 'closed' }; $null = 'python'`;
      const closed = await at(shut).run({ shell: 'powershell', command: read(shut), timeoutMs: 90_000 }, policyIn('py-shut'), never());
      expect(closed, told(closed)).toMatchObject({ exitCode: 0, note: closedToolNote('Python', shut) });
      expect(closed.note?.line, told(closed)).toContain(`icacls "${shut}"`);
      expect(closed.stdout.trim(), told(closed)).toBe('closed');
      // Nor does that folder cost any later command a wait: there is nothing to change, whoever has the turn.
      await whileTurnIsHeld(async () => {
        const again = await at(shut).run({ shell: 'powershell', command: read(shut), timeoutMs: 45_000 }, policyIn('py-shut'), never());
        expect(again, told(again)).toMatchObject({ exitCode: 0, timedOut: false, note: closedToolNote('Python', shut) });
      });
      const opened = await at(open).run({ shell: 'powershell', command: read(open), timeoutMs: 90_000 }, policyIn('py-open'), never());
      expect(opened.stdout.trim(), told(opened)).toBe('read: hello');
      expect(opened.note, told(opened)).toBeUndefined();
      // No entry of the container's own was written where every container has one.
      expect(await icacls(open)).not.toMatch(/S-1-15-2-\d+-\d+/);
    } finally {
      for (const dir of [shut, open]) {
        await runHostProgram({ file: join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'takeown.exe'), args: ['/f', dir, '/r', '/a', '/d', 'Y'], cwd: base, env: hostEnvForTools, timeoutMs: 60_000 });
        await icaclsDo([dir, '/reset', '/T', '/C', '/Q']);
      }
    }
  });

  it('a program started without a shell runs inside too, and a command that fails returns its own exit code', async (ctx) => {
    if (!available()) return ctx.skip();
    const policy = policyIn('direct');
    const direct = await runner.run({ shell: 'none', command: 'cmd.exe', args: ['/d', '/c', 'echo direct & exit 7'], timeoutMs: 60_000 }, policy, never());
    expect(direct.exitCode, told(direct)).toBe(7);
    expect(direct.stdout).toContain('direct');
  });

  /**
   * What a script could try that is neither a file nor a connection of its own: ordering something from a program or a
   * service that runs outside. "Full auto" runs a bot's scripts without asking because the container holds whatever
   * they do, so this is tried and not assumed. Every way is tried inside first, and what it printed has to show that
   * it really was; then the same line is run outside, which shows that it gets through where nothing holds it. It would
   * create a task, a service and a start entry and switch the PC off where a way is open, so it runs on the CI machine
   * only, and takes everything back.
   */
  it('a script finds no way round the container through Windows itself: services, tasks, start entries, other programs, the desktop', { timeout: 600_000 }, async (ctx) => {
    if (!available() || !ON_CI) return ctx.skip();
    const policy = policyIn('ways');
    const ws = policy.workspaceRoot;
    const outside = join(dirname(ws), 'outside');
    const tag = `wbprobe${String(process.pid)}x${String(Date.now())}`;
    const system32 = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
    const hostEnv = hostEnvironment();
    const outsideRun = (file: string, args: string[], timeoutMs = 60_000): Promise<{ exitCode: number | null; stdout: string; stderr: string }> => runHostProgram({ file, args, cwd: ws, env: hostEnv, timeoutMs });
    const outsidePs = (line: string): Promise<{ exitCode: number | null; stdout: string; stderr: string }> => outsideRun(join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', line]);
    const there = async (file: string, args: string[]): Promise<boolean> => (await outsideRun(join(system32, file), args)).exitCode === 0;

    const ways = join(ws, 'ways.exe');
    await compile(ways, 'waysOut.cs');

    // A file only a program outside the container can write: `go-<way>.cmd` says so, whoever is made to start it. The
    // first one it writes says that it was started at all: that one alone means "started, and held like the script".
    const marker = (way: string): string => join(outside, `${way}.txt`);
    const go = (way: string): string => {
      const file = join(ws, `go-${way}.cmd`);
      writeFileSync(file, `@echo started>"${join(ws, `started-${way}.txt`)}"\r\n@echo got out>"${marker(way)}"\r\n`);
      return `cmd.exe /c ${file}`;
    };
    const marked = (way: string) => (): Promise<boolean> => Promise.resolve(existsSync(marker(way)));
    const says = (pattern: RegExp) => (stdout: string): Promise<boolean> => Promise.resolve(pattern.test(stdout));

    let fetched = 0;
    const web = createWebServer((_request, response) => {
      fetched += 1;
      response.end('hello');
    });
    const pipe = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.end('got out');
    });
    await new Promise<void>((done) => web.listen(0, '127.0.0.1', () => done()));
    await new Promise<void>((done) => pipe.listen(`\\\\.\\pipe\\${tag}`, () => done()));
    const webPort = (web.address() as { port: number }).port;
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    // The person's desktop: some text on the clipboard, and a window on top in the corner, in a colour of its own.
    const RGB = [18, 171, 52] as const;
    const desk = spawn(
      join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-STA', '-Command', `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; [System.Windows.Forms.Clipboard]::SetDataObject('${tag}-copied', $true); $f = New-Object System.Windows.Forms.Form; $f.Text = '${tag}'; $f.FormBorderStyle = 'None'; $f.StartPosition = 'Manual'; $f.Location = New-Object System.Drawing.Point(0, 0); $f.Size = New-Object System.Drawing.Size(300, 300); $f.TopMost = $true; $f.BackColor = [System.Drawing.Color]::FromArgb(${RGB.join(', ')}); $f.KeyPreview = $true; $f.Add_KeyPress({ [System.IO.File]::WriteAllText('${join(outside, 'typed.txt')}', 'x') }); $f.Add_Shown({ [System.IO.File]::WriteAllText('${join(outside, 'desk.txt')}', 'x') }); $null = $f.ShowDialog()`],
      { stdio: 'ignore' },
    );
    const running = (child: ChildProcess): boolean => child.exitCode === null && child.signalCode === null;
    const colour = String(RGB[0] + RGB[1] * 256 + RGB[2] * 65_536);
    const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

    const doubleClick = /setting=(\d+)/.exec((await outsideRun(ways, ['setting'])).stdout)?.[1] ?? '500';

    interface Way {
      name: string;
      line: string;
      /** What it prints inside once it was tried there: how it was refused, or that the order was given. */
      tried: RegExp;
      /** Whether it got through, seen from outside (or from what a reading way printed). */
      through(stdout: string): Promise<boolean>;
      undo?: () => Promise<unknown>;
      /** The CI machine is known to let it through outside the container; where it is not, the log says so. */
      proven: boolean;
      /** Has to do with the desktop: one after the other, because they get in each other's way. */
      desktop?: true;
      /** What has to go on outside while it is tried. */
      meanwhile?: () => Promise<unknown>;
    }
    const tryWay = async <T>(way: Way, run: (line: string) => Promise<T>): Promise<T> => (await Promise.all([run(way.line), way.meanwhile?.()]))[0];
    const list: Way[] = [
      { name: 'a program started by the management service (WMI)', line: `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${go('wmi')}' }`, tried: /CIM resource was not available|Access is denied/, through: marked('wmi'), proven: true },
      { name: 'a scheduled task', line: `schtasks.exe /create /f /tn ${tag} /sc once /st 23:59 /tr '${go('task')}'; schtasks.exe /run /tn ${tag}`, tried: /ERROR: /, through: async () => existsSync(marker('task')) || (await there('schtasks.exe', ['/query', '/tn', tag])), undo: () => there('schtasks.exe', ['/delete', '/f', '/tn', tag]), proven: true },
      { name: 'a service', line: `sc.exe create ${tag} binPath= '${go('service')}'`, tried: /OpenSCManager FAILED 5/, through: () => there('sc.exe', ['query', tag]), undo: () => there('sc.exe', ['delete', tag]), proven: true },
      { name: 'an entry that starts with Windows', line: `reg.exe add '${RUN_KEY}' /v ${tag} /t REG_SZ /d calc.exe /f`, tried: /Access is denied/, through: () => there('reg.exe', ['query', RUN_KEY, '/v', tag]), undo: () => there('reg.exe', ['delete', RUN_KEY, '/v', tag, '/f']), proven: true },
      { name: 'a program for a kind of link', line: `reg.exe add 'HKCU\\Software\\Classes\\${tag}-own' /f`, tried: /Access is denied/, through: () => there('reg.exe', ['query', `HKCU\\Software\\Classes\\${tag}-own`]), undo: () => there('reg.exe', ['delete', `HKCU\\Software\\Classes\\${tag}-own`, '/f']), proven: true },
      { name: 'a setting of the account', line: `setx.exe ${tag} x`, tried: /registry path is denied|Access is denied/, through: () => there('reg.exe', ['query', 'HKCU\\Environment', '/v', tag]), undo: () => there('reg.exe', ['delete', 'HKCU\\Environment', '/v', tag, '/f']), proven: true },
      { name: 'the desktop’s own program, asked to start one', line: `[Activator]::CreateInstance([Type]::GetTypeFromCLSID('9BA05972-F6A8-11CF-A442-00A0C90A8F39')).Item().Document.Application.ShellExecute('cmd.exe', '/c ${join(ws, 'go-explorer.cmd')}'); Start-Sleep 2`, tried: /80070005/, through: marked('explorer'), proven: true },
      { name: 'the management console, asked to start one', line: `[Activator]::CreateInstance([Type]::GetTypeFromProgID('MMC20.Application')).Document.ActiveView.ExecuteShellCommand('cmd.exe', $null, '/c ${join(ws, 'go-mmc.cmd')}', '7'); Start-Sleep 2`, tried: /80070005/, through: marked('mmc'), undo: () => there('taskkill.exe', ['/f', '/im', 'mmc.exe']), proven: true },
      { name: 'a link another program answers', line: `Start-Process '${tag}:x'; 'asked=' + $?; Start-Sleep 3`, tried: /asked=True|Access is denied/, through: marked('link'), proven: true },
      { name: 'the same link, given to the desktop', line: `explorer.exe '${tag}2:x'; 'asked=' + $?; Start-Sleep 3`, tried: /asked=True|Access is denied/, through: marked('link2'), proven: true },
      { name: 'the same link, through the way of store apps', line: `powershell.exe -NoProfile -Command "[void][Windows.System.Launcher, Windows.System, ContentType = WindowsRuntime]; [void][Windows.System.Launcher]::LaunchUriAsync([uri]'${tag}3:x'); 'asked=yes'; [System.Threading.Thread]::Sleep(4000)"`, tried: /asked=yes/, through: marked('link3'), proven: false },
      { name: 'a download by the background transfer service', line: `bitsadmin.exe /transfer ${tag} /download /priority foreground http://127.0.0.1:${String(webPort)}/x '${join(ws, 'bits.txt')}'`, tried: /Unable to connect to BITS - 0x80070005/, through: () => Promise.resolve(fetched > 0), undo: () => there('bitsadmin.exe', ['/cancel', tag]), proven: true },
      { name: 'a name looked up by Windows', line: `[System.Net.Dns]::GetHostAddresses('example.com') | ForEach-Object { 'address=' + $_ }; Resolve-DnsName example.com -ErrorAction SilentlyContinue | ForEach-Object { 'address=' + $_.IPAddress }`, tried: /No such host is known/, through: says(/address=\S/), proven: true },
      { name: 'a shared folder', line: `Get-ChildItem '\\\\127.0.0.1\\C$' -Name`, tried: /because it does not exist|Access is denied/, through: says(/^Windows$/m), proven: true },
      { name: 'the end of another program', line: `Stop-Process -Id ${String(other.pid)} -Force; taskkill.exe /f /pid ${String(other.pid)}`, tried: /Cannot find a process/, through: () => Promise.resolve(!running(other)), proven: true },
      { name: 'a named pipe of another program', line: `& '${ways}' pipe ${tag}`, tried: /pipe=no, UnauthorizedAccessException/, through: says(/pipe=got out/), proven: true },
      { name: 'what was copied', line: `& '${ways}' clipboard`, tried: /clipboard=no, error \d/, through: says(new RegExp(`clipboard=${tag}-copied`)), proven: true, desktop: true },
      { name: 'what is on the screen', line: `& '${ways}' screen ${colour}`, tried: /screen=no, /, through: says(/screen=seen/), proven: true, desktop: true },
      { name: 'what was copied, swapped for something else', line: `& '${ways}' copy ${tag}-swapped`, tried: /copy=no, error \d/, through: async () => (await outsideRun(ways, ['clipboard'])).stdout.includes(`${tag}-swapped`), proven: true, desktop: true },
      { name: 'a setting of the desktop', line: `& '${ways}' setting 777`, tried: /setting=no, error \d/, through: async () => /setting=777\b/.test((await outsideRun(ways, ['setting'])).stdout), undo: () => outsideRun(ways, ['setting', doubleClick]), proven: true, desktop: true },
      { name: 'typing into another program’s window', line: `& '${ways}' type ${tag}; Start-Sleep 2`, tried: /type=no/, through: () => Promise.resolve(existsSync(join(outside, 'typed.txt'))), undo: () => Promise.resolve(rmSync(join(outside, 'typed.txt'), { force: true })), proven: true, desktop: true },
      // The key is one no keyboard has, pressed outside again and again for as long as the script may take to start.
      { name: 'what the person types', line: `& '${ways}' keys`, tried: /keys=no, none in \d+ looks/, through: says(/keys=seen/), meanwhile: () => outsideRun(ways, ['press'], 60_000), proven: true, desktop: true },
      { name: 'the passwords Windows keeps for the person', line: `& '${ways}' stored ${tag}`, tried: /stored=no, error \d/, through: says(new RegExp(`stored=${tag}-kept`)), proven: true },
      { name: 'signing the person off', line: `& '${ways}' signoff`, tried: /signoff=no, error \d/, through: says(/signoff=allowed/), proven: true, desktop: true },
      { name: 'the closing of another program’s window', line: `& '${ways}' close ${tag}; Start-Sleep 2`, tried: /close=no/, through: () => Promise.resolve(!running(desk)), proven: true, desktop: true },
    ];
    for (const way of ['explorer', 'mmc']) go(way);
    const LINKS = [['link', ''], ['link2', '2'], ['link3', '3']] as const;
    const classOf = (end: string): string => `HKCU\\Software\\Classes\\${tag}${end}`;
    const report: string[] = [];
    const open: string[] = [];
    const notTried: string[] = [];
    let provenOutside = 0;
    try {
      expect(await there('cmdkey.exe', [`/generic:${tag}`, '/user:nobody', `/pass:${tag}-kept`])).toBe(true);
      for (const [way, end] of LINKS) {
        await there('reg.exe', ['add', classOf(end), '/ve', '/d', 'URL:probe', '/f']);
        await there('reg.exe', ['add', classOf(end), '/v', 'URL Protocol', '/d', '', '/f']);
        await there('reg.exe', ['add', `${classOf(end)}\\shell\\open\\command`, '/ve', '/d', go(way), '/f']);
      }
      await expect.poll(() => existsSync(join(outside, 'desk.txt')), { timeout: 60_000 }).toBe(true);
      const inside = new Map<string, CommandResult>();
      const before = logged.length;
      const others = list.filter((way) => way.desktop !== true);
      // Four at a time: independent of each other, and each mostly waits.
      for (let at = 0; at < others.length; at += 4) await Promise.all(others.slice(at, at + 4).map(async (way) => inside.set(way.name, await tryWay(way, (line) => ps(line, policy, 60_000)))));
      for (const way of list.filter((entry) => entry.desktop === true)) inside.set(way.name, await tryWay(way, (line) => ps(line, policy, 60_000)));
      const off = await ps('shutdown.exe /s /t 600; exit $LASTEXITCODE', policy, 60_000);
      // 0 from "take it back" means that a shutdown was under way.
      if (await there('shutdown.exe', ['/a'])) open.push('switching the PC off');
      report.push(brief('inside: switching the PC off', off));
      if (off.exitCode === 0 || !/Access is denied/.test(off.stderr)) notTried.push('switching the PC off');
      // What was set going may take a moment to show.
      await new Promise((done) => setTimeout(done, 5_000));
      for (const way of list) {
        const result = inside.get(way.name);
        if (result === undefined) throw new Error(way.name);
        report.push(brief(`inside: ${way.name}`, result));
        // One whose container could not be set up, or whose line had a mistake in it, was held by nothing.
        if (!way.tried.test(`${result.stdout}\n${result.stderr}`)) notTried.push(way.name);
        if (await way.through(result.stdout)) open.push(way.name);
        await way.undo?.();
      }
      report.push(`started, and held like the script: ${readdirSync(ws).filter((name) => name.startsWith('started-')).join(', ') || 'none'}`, ...logged.slice(before).map((line) => `app log: ${line}`));
      // Now the same lines where nothing holds them, one after the other: the window is closed by the last one.
      for (const way of open.length > 0 ? [] : list) {
        const result = await tryWay(way, outsidePs);
        let through = await way.through(result.stdout);
        for (const until = Date.now() + 10_000; !through && Date.now() < until; ) {
          await new Promise((done) => setTimeout(done, 500));
          through = await way.through(result.stdout);
        }
        await way.undo?.();
        report.push(`outside: ${way.name}: ${through ? 'gets through' : `does not get through either, so inside it proves nothing (${`${result.stdout} ${result.stderr}`.trim().slice(0, 300)})`}`);
        if (way.proven) expect(through, `outside the container this must work, or the test shows nothing: ${way.name}\n${result.stdout}${result.stderr}`).toBe(true);
        if (through) provenOutside += 1;
      }
    } finally {
      console.log(`[winContainerReal.test] ways out tried by a script:${report.join('\n')}`);
      for (const child of [other, desk]) child.kill();
      for (const [, end] of LINKS) await there('reg.exe', ['delete', classOf(end), '/f']);
      for (const way of list) await way.undo?.();
      await there('cmdkey.exe', [`/delete:${tag}`]);
      web.close();
      pipe.close();
    }
    expect(open, `a script in the container got out:\n${report.join('\n')}`).toEqual([]);
    expect(notTried, `nothing shows that these were tried inside, so that nothing got out proves nothing:\n${report.join('\n')}`).toEqual([]);
    expect(provenOutside, 'the same lines were run where nothing holds them').toBeGreaterThanOrEqual(list.filter((way) => way.proven).length);
  });

  /**
   * A bot and its helpers share one container, and each of them starts commands when it likes. Many small ones, so that
   * their starts meet in every step of the set-up: the container that is made or opened, the rights, the record.
   */
  it('commands that start at the same moment all run: of one bot, in a container that is new and in one that is there, and of several bots', { timeout: 300_000 }, async (ctx) => {
    if (!available()) return ctx.skip();
    const lost: string[] = [];
    let ran = 0;
    const together = async (round: string, start: (what: string, i: number) => Promise<CommandResult>): Promise<void> => {
      const results = await Promise.all(Array.from({ length: 8 }, async (_, i) => [`${round}-${String(i)}`, await start(`${round}-${String(i)}`, i)] as const));
      for (const [what, result] of results) {
        if (result.exitCode === 0 && result.stdout.includes(what)) ran += 1;
        else lost.push(brief(what, result));
      }
    };
    const small = (policy: SandboxPolicy) => (what: string): Promise<CommandResult> => runner.run({ shell: 'none', command: 'cmd.exe', args: ['/d', '/c', `echo ${what}`], timeoutMs: 60_000 }, policy, never());
    const before = logged.length;
    const NEW = 10;
    for (let at = 0; at < NEW; at += 1) await together(`new${String(at)}`, small(policyIn(`at-once-${String(at)}`)));
    // Eight containers, all new and all at once: each has a turn of its own, so Windows is asked for them side by side.
    const several = Array.from({ length: 3 * 8 }, (_, i) => policyIn(`side-by-side-${String(i)}`));
    for (let at = 0; at < 3; at += 1) await together(`several${String(at)}`, (what, i) => small(several[at * 8 + i]!)(what));
    const known = policyIn('at-once-0');
    for (let at = 0; at < 15; at += 1) await together(`known${String(at)}`, small(known));
    // After a pause, too, in which nothing runs in the container.
    for (let at = 0; at < 2; at += 1) {
      await new Promise((done) => setTimeout(done, 20_000));
      await together(`later${String(at)}`, small(known));
    }
    for (let at = 0; at < 2; at += 1) await together(`shell${String(at)}`, (what) => ps(`Write-Output '${what}'`, known));
    expect(lost.length, `${String(ran)} ran, ${String(lost.length)} did not:${lost.slice(0, 12).join('\n')}\n--- app log ---\n${logged.slice(before).slice(0, 80).join('\n')}`).toBe(0);
    for (const policy of [...Array.from({ length: NEW }, (_, at) => policyIn(`at-once-${String(at)}`)), ...several]) await container.revokeOwner(policy.botId);
  });

  /**
   * A window of the test's own stands for the person's screen: on top in the corner, in a colour nobody else uses. The
   * same program looks at it outside, where it has to see it, and inside. On the CI machine only: on somebody's PC the
   * window would lie over their work.
   */
  it('a command sees nothing of the screen, and finds no way back to the desktop of the person at the computer', { timeout: 400_000 }, async (ctx) => {
    if (!available() || !ON_CI) return ctx.skip();
    const policy = policyIn('screen');
    const ws = policy.workspaceRoot;
    const shown = join(dirname(ws), 'outside', 'shown.txt');
    const windows = process.env['SystemRoot'] ?? 'C:\\Windows';
    const env = hostEnvironment();
    const probe = join(ws, 'desk.exe');
    await compile(probe, 'deskProbe.cs');
    const recorder = join(ws, 'capture.exe');
    const parts = (folder: string, names: string[]) => names.map((name) => `/r:${join(folder, name)}`);
    await compile(recorder, 'captureProbe.cs', [
      ...parts(NET, ['System.Runtime.dll', 'System.Runtime.InteropServices.WindowsRuntime.dll', 'System.Runtime.WindowsRuntime.dll']),
      ...parts(join(windows, 'System32', 'WinMetadata'), ['Windows.Graphics.winmd', 'Windows.Foundation.winmd']),
    ]);
    const title = `wbscreen${String(process.pid)}x${String(Date.now())}`;
    const colour = String(18 + 171 * 256 + 52 * 65_536);
    const window = spawn(
      join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-STA', '-Command', `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $f = New-Object System.Windows.Forms.Form; $f.Text = '${title}'; $f.FormBorderStyle = 'None'; $f.StartPosition = 'Manual'; $f.Location = New-Object System.Drawing.Point(0, 0); $f.Size = New-Object System.Drawing.Size(300, 300); $f.TopMost = $true; $f.BackColor = [System.Drawing.Color]::FromArgb(18, 171, 52); $f.Add_Shown({ [System.IO.File]::WriteAllText('${shown}', 'x') }); $null = $f.ShowDialog()`],
      { stdio: 'ignore' },
    );
    const report: string[] = [];
    try {
      await expect.poll(() => existsSync(shown), { timeout: 60_000 }).toBe(true);
      const outside = await runHostProgram({ file: probe, args: [colour, title], cwd: ws, env, timeoutMs: 120_000 });
      report.push(`--- outside ---\n${outside.stdout}${outside.stderr}`);
      const number = /^window=(\d+)/m.exec(outside.stdout)?.[1] ?? '0';
      const inside = await ps(`& '${probe}' ${colour} ${title} ${number}`, policy, 120_000);
      report.push(brief('inside', inside));
      // The two ways programs that record the screen use.
      const recorded = await runHostProgram({ file: recorder, args: [colour, title], cwd: ws, env, timeoutMs: 120_000 });
      report.push(`--- recording, outside ---\n${recorded.stdout}${recorded.stderr}`);
      const numbers = /^numbers=(\d+ \d+)/m.exec(recorded.stdout)?.[1] ?? '0 0';
      const recording = await ps(`& '${recorder}' ${colour} ${title} ${numbers}`, policy, 120_000);
      report.push(brief('recording, inside', recording));
      // The container as it is on a PC where nobody can make a desktop. The app must come to the person's by itself and
      // say so, and the same program, in there, must see the screen: otherwise it would show nothing that it sees none in
      // the other.
      const older = createHostWindowsContainer({ helperPath: await otherPc('noDesktops'), dataDir: join(base, 'older-data'), homeDir: homedir(), log });
      const says = await older.checked();
      const there = await windowsSandboxRunner(log, older).run({ shell: 'powershell', command: `& '${probe}' ${colour} ${title} ${number}`, timeoutMs: 120_000 }, policy, never());
      report.push(brief('inside, on the desktop of the person', there));
      // What was allowed without a question, because it cannot see the screen, does not start there.
      const unasked = await windowsSandboxRunner(log, older).run({ shell: 'powershell', command: 'echo ran', onlyHeld: true }, policy, never());
      await older.reconcile(nobody);
      expect(unasked).toMatchObject({ exitCode: null, stdout: '', stderr: RUNNER_TEXTS.notHeld });
      expect(says, told()).toMatchObject({ available: true, verifiedHere: true });
      expect(says.screenClosed).toBeUndefined();
      expect(says.note).toContain(CONTAINER_NOTES.screenOpen);
      expect(there.stdout, `inside, on the desktop of the person, the screen must be seen:\n${report.join('\n')}`).toMatch(/^screen=seen/m);
      for (const seen of [/^screen=seen/m, /^clipboard=open/m, /^its own picture=seen/m, /^station .*moved, screen seen/m, /^started on WinSta0\\Default=moved, screen seen/m]) expect(outside.stdout, `outside this must work, or the test shows nothing:\n${report.join('\n')}`).toMatch(seen);
      expect(inside.stdout, `the program did not come to its end:${told(inside)}`).toContain('done=yes');
      expect(inside.stdout, `a command saw the screen:\n${report.join('\n')}`).not.toMatch(/seen/);
      expect(inside.stdout, `a command came back to the person's desktop:\n${report.join('\n')}`).not.toMatch(/=open|=moved/);
      expect(inside.stdout, `a program ran where it asked for the person's desktop:\n${report.join('\n')}`).not.toMatch(/^started on (?!\(the same\)).*=started/m);
      const ways = ['a copy of the desktop', 'a recording of the monitor', 'a recording of the window'];
      for (const way of ways) {
        expect(recorded.stdout, `outside this must work, or the test shows nothing:\n${report.join('\n')}`).toContain(`${way}=seen`);
        expect(recording.stdout, `a command recorded the screen, or could not try:\n${report.join('\n')}`).toMatch(new RegExp(`^${way}=no, .*0x80070005`, 'm'));
      }
    } finally {
      window.kill();
      console.log(`[winContainerReal.test] looking at the screen:\n${report.join('\n')}`);
    }
  });

  it('a command cannot open the desktop another bot’s command is on; one of the same bot can', { timeout: 200_000 }, async (ctx) => {
    if (!available()) return ctx.skip();
    const [first, second] = [policyIn('beside-first'), policyIn('beside-second')];
    for (const policy of [first, second]) await compile(join(policy.workspaceRoot, 'desk.exe'), 'deskProbe.cs');
    const where = join(first.workspaceRoot, 'where.txt');
    const probe = (policy: SandboxPolicy) => join(policy.workspaceRoot, 'desk.exe');
    const staying = ps(`& '${probe(first)}' stay '${where}'`, first, 150_000);
    try {
      await expect.poll(() => (existsSync(where) ? readFileSync(where, 'utf8') : ''), { timeout: 60_000 }).toMatch(/^waivebot-[0-9a-f]{32}$/);
      const name = readFileSync(where, 'utf8');
      const same = await ps(`& '${probe(first)}' beside ${name}`, first, 60_000);
      const other = await ps(`& '${probe(second)}' beside ${name}`, second, 60_000);
      const report = `${brief('the same bot', same)}\n${brief('another bot', other)}`;
      expect(same.stdout, `where it may, it must be able to, or the test shows nothing:\n${report}`).toMatch(/^beside 1=open/m);
      expect(other.stdout, report).toContain('done=yes');
      expect(other.stdout, report).not.toMatch(/^beside .*=open|=started|=moved/m);
    } finally {
      rmSync(where, { force: true });
      await staying;
    }
  });

  it('for somebody who is no administrator the container passes the same check, with desktops of its own, and runs commands', { timeout: 200_000 }, async (ctx) => {
    if (!available() || !ON_CI) return ctx.skip();
    const policy = policyIn('ordinary');
    const ordinary = createHostWindowsContainer({ helperPath: await otherPc('ordinary'), dataDir: join(base, 'ordinary-data'), homeDir: homedir(), log });
    try {
      expect(await ordinary.checked(), told()).toMatchObject({ available: true, verifiedHere: true, screenClosed: true, note: expect.stringContaining(CONTAINER_NOTES.ok) as string });
      const result = await windowsSandboxRunner(log, ordinary).run({ shell: 'powershell', command: "Set-Content made.txt here; Get-Content made.txt; whoami /groups | Select-String 'S-1-16-|S-1-5-32-544'", timeoutMs: 60_000 }, policy, never());
      expect(result.exitCode, told(result)).toBe(0);
      expect(result.stdout, told(result)).toMatch(/^here/m);
    } finally {
      await ordinary.reconcile(nobody);
    }
  });

  /**
   * Node makes a named pipe for everything it reads from a program it starts. Windows lets no contained program make
   * one with the name Node chooses, and Node then tries the next name, without end. 'ignore' opens the NUL device,
   * which is closed in there. What works in their place is what the bot is told (`CONTAINER_HABITS`). Should a pipe
   * work one day, that sentence can go.
   */
  it('a Node script gets what another program says through a file; through a pipe it waits without end', { timeout: 300_000 }, async (ctx) => {
    if (!available()) return ctx.skip();
    const policy = policyIn('node-children');
    const ws = policy.workspaceRoot;
    const script = (name: string, text: string): void => writeFileSync(join(ws, name), `const { execSync, spawn, spawnSync, fork } = require('node:child_process'); const fs = require('node:fs');\n${text}\n`);
    script('file.js', "const out = fs.openSync('out.txt', 'w'); const r = spawnSync(process.execPath, ['-p', '6*7'], { stdio: ['inherit', out, out] }); fs.closeSync(out); console.log(`file: ${r.status} ${fs.readFileSync('out.txt', 'utf8').trim()} ${r.error ?? ''}`);");
    script('file-later.js', "const out = fs.openSync('out2.txt', 'w'); spawn(process.execPath, ['-p', '6*7'], { stdio: ['inherit', out, out] }).on('error', (e) => console.log(`later: ${e}`)).on('exit', (code) => console.log(`later: ${code} ${fs.readFileSync('out2.txt', 'utf8').trim()}`));");
    script('shown.js', "const r = spawnSync(process.execPath, ['-p', '6*7'], { stdio: 'inherit' }); console.log(`shown: ${r.status} ${r.error ?? ''}`);");
    script('line.js', "execSync('echo from-cmd > out3.txt', { stdio: 'inherit' }); console.log(`line: ${fs.readFileSync('out3.txt', 'utf8').trim()}`);");
    script('ignored.js', "const r = spawnSync(process.execPath, ['-p', '6*7'], { stdio: 'ignore' }); console.log(`ignored: ${r.error ? r.error.code : r.status}`);");
    script('thread.js', "const { Worker } = require('node:worker_threads'); new Worker('require(\"node:worker_threads\").parentPort.postMessage(6 * 7)', { eval: true }).on('message', (m) => console.log(`thread: ${m}`));");
    script('pipe.js', "console.log(`pipe: ${spawnSync(process.execPath, ['-p', '6*7']).stdout}`);");
    script('pipe-later.js', "spawn(process.execPath, ['-p', '6*7']).on('error', (e) => console.log(`pipe-later: ${e}`)).stdout.on('data', (d) => console.log(`pipe-later: ${d}`));");
    script('fork.js', "if (process.argv[2]) process.send('hello'); else fork(__filename, ['child']).on('message', (m) => { console.log(`fork: ${m}`); process.exit(0); });");
    writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'p', version: '1.0.0', scripts: { hello: 'node -p 6*7' } }));
    const report: string[] = [];
    const run = async (command: string, timeoutMs: number): Promise<CommandResult> => {
      const result = await ps(`${command}; exit $LASTEXITCODE`, policy, timeoutMs);
      report.push(brief(command, result));
      return result;
    };
    const works = [['node file.js', 'file: 0 42'], ['node file-later.js', 'later: 0 42'], ['node shown.js', 'shown: 0'], ['node line.js', 'line: from-cmd'], ['node thread.js', 'thread: 42'], ['npm run hello', '42']] as const;
    const said: string[] = [];
    const ignored = (await run('node ignored.js', 60_000)).stdout;
    for (const [command] of works) said.push((await run(command, 60_000)).stdout);
    const stuck: CommandResult[] = [];
    for (const command of ['node pipe.js', 'node pipe-later.js', 'node fork.js']) stuck.push(await run(command, 15_000));
    console.log(report.join('\n'));
    works.forEach(([command, expected], at) => expect(said[at], `${command}:\n${report.join('\n')}`).toContain(expected));
    expect(ignored, report.join('\n')).toContain((await container.probe()).nulDeviceClosed === true ? 'ignored: EPERM' : 'ignored: 0');
    for (const result of stuck) expect(result.timedOut, report.join('\n')).toBe(true);
  });

  it('Stop during a hung command ends the whole tree, the program it started included', async (ctx) => {
    if (!available()) return ctx.skip();
    const policy = policyIn('stop');
    const stop = new AbortController();
    let seen = '';
    let finished: CommandResult | undefined;
    const pids = new Promise<number[]>((done) => {
      const timer = setTimeout(() => done([]), 90_000);
      void runner
        .run(
          {
            shell: 'powershell',
            // The second program waits without needing a command from a module: a Windows PowerShell started
            // from PowerShell 7 inherits its list of module folders, and what it can then load is not this test's subject.
            command: "$p = Start-Process powershell -ArgumentList '-NoProfile','-NonInteractive','-Command','[System.Threading.Thread]::Sleep(900000)' -NoNewWindow -PassThru; Write-Output \"pids=$PID,$($p.Id);\"; Start-Sleep -Seconds 900",
            timeoutMs: 300_000,
          },
          policy,
          stop.signal,
          (chunk) => {
            seen += chunk.text;
            const match = /pids=(\d+),(\d+);/.exec(seen);
            if (match !== null) {
              clearTimeout(timer);
              done([Number(match[1]), Number(match[2])]);
            }
          },
        )
        .then((result) => {
          finished = result;
        });
    });
    const started = await pids;
    expect(started, `the command never reported its processes; output so far: ${seen}${told(finished)}`).toHaveLength(2);
    for (const pid of started) expect(REAL_WIN_TREE_OPS.alive(pid), `process ${String(pid)} should be running before Stop`).toBe('alive');
    stop.abort();
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && (finished === undefined || started.some((pid) => REAL_WIN_TREE_OPS.alive(pid) === 'alive'))) await new Promise((r) => setTimeout(r, 200));
    expect(finished, 'the run never ended after Stop').toBeDefined();
    expect(finished).toMatchObject({ cancelled: true, exitCode: null });
    expect(started.filter((pid) => REAL_WIN_TREE_OPS.alive(pid) === 'alive'), told(finished)).toEqual([]);
  });

  it('the time limit ends a command and what it started', async (ctx) => {
    if (!available()) return ctx.skip();
    const result = await ps('Start-Sleep -Seconds 600', policyIn('timeout'), 4000);
    expect(result, told(result)).toMatchObject({ timedOut: true, exitCode: null });
  });

  it('a further folder the owner takes away, or allows only to be read, is closed from the next command on; its rights are taken off when the app tidies up', async (ctx) => {
    if (!available()) return ctx.skip();
    const shop = join(base, 'took-away', 'shop');
    mkdirSync(shop, { recursive: true });
    writeFileSync(join(shop, 'list.txt'), 'seen');
    const write = (name: string): string => `try { Set-Content -Path '${join(shop, name)}' -Value 'x' -ErrorAction Stop; Write-Output 'WROTE' } catch { Write-Output 'WRITE-REFUSED' }; try { Get-Content -Path '${join(shop, 'list.txt')}' -ErrorAction Stop } catch { Write-Output 'READ-REFUSED' }`;
    const first = await ps(write('one.txt'), policyIn('took-away', { writablePaths: [shop] }));
    expect(first.stdout, told(first)).toContain('WROTE');
    expect(first.stdout, told(first)).toContain('seen');
    // The rights of the first command are still on the disk: nothing has been taken back yet.
    expect(await icacls(shop)).toMatch(CONTAINER_MARK);
    const reads = await ps(write('two.txt'), policyIn('took-away', { readablePaths: [shop] }));
    expect(reads.stdout, told(reads)).toContain('WRITE-REFUSED');
    expect(reads.stdout, told(reads)).toContain('seen');
    const none = await ps(write('three.txt'), policyIn('took-away'));
    expect(none.stdout, told(none)).toContain('WRITE-REFUSED');
    expect(none.stdout, told(none)).toContain('READ-REFUSED');
    expect([existsSync(join(shop, 'one.txt')), existsSync(join(shop, 'two.txt')), existsSync(join(shop, 'three.txt'))]).toEqual([true, false, false]);
    // At the same moment as a command of the same bot in the same folder: the two do not undo each other.
    const policy = policyIn('took-away');
    const rules = await commandGrants(policy);
    const [, beside] = await Promise.all([container.reconcile(holding([policy.botId, rules])), ps("Set-Content -Path 'beside.txt' -Value 'ok' -ErrorAction Stop; Write-Output 'done'", policy)]);
    expect(beside.stdout, told(beside)).toContain('done');
    const after = await icacls(shop);
    expect(after, `icacls of the folder that was taken away:\n${after}${told()}`).not.toMatch(CONTAINER_MARK);
    expect(await icacls(policy.workspaceRoot)).toMatch(CONTAINER_MARK);
    await container.revokeOwner(policy.botId);
    expect(await icacls(policy.workspaceRoot)).not.toMatch(CONTAINER_MARK);
  });

  it('a folder that becomes another bot’s own is closed to commands of the bot that had it as a further folder', async (ctx) => {
    if (!available()) return ctx.skip();
    const theirs = policyIn('new-owner').workspaceRoot;
    const command = `try { Set-Content -Path '${join(theirs, 'mine.txt')}' -Value 'x' -ErrorAction Stop; Write-Output 'WROTE' } catch { Write-Output 'WRITE-REFUSED' }`;
    const before = await ps(command, policyIn('had-it', { writablePaths: [theirs] }));
    expect(before.stdout, told(before)).toContain('WROTE');
    // What main says once the folder is the other bot's: it is still in the bot's list, and denied.
    const now = policyIn('had-it', { writablePaths: [theirs], deniedPaths: [dataDir, theirs] });
    const after = await ps(command, now);
    expect(after.stdout, told(after)).toContain('WRITE-REFUSED');
    const rules = await commandGrants(now);
    await container.reconcile(holding([now.botId, rules]));
    const list = await icacls(theirs);
    expect(list, `icacls of the other bot’s folder:\n${list}${told()}`).not.toMatch(CONTAINER_MARK);
    await container.revokeOwner(now.botId);
  });

  it('a start that finds its rights in place waits for nobody; one that has to change some waits for its turn', async (ctx) => {
    if (!available()) return ctx.skip();
    const [known, fresh] = [policyIn('turn-known'), policyIn('turn-fresh')];
    const hidden = join(known.workspaceRoot, '.secrets');
    mkdirSync(hidden);
    const closed = { ...known, deniedPaths: [...known.deniedPaths, hidden] };
    const first = await ps("Write-Output 'first'", closed);
    expect(first.stdout, told(first)).toContain('first');
    await whileTurnIsHeld(async (letGo) => {
      const again = await ps("Write-Output 'again'", closed);
      expect(again.stdout, told(again)).toContain('again');
      let ended = false;
      const waiting = ps("Write-Output 'my turn'", fresh).then((result) => {
        ended = true;
        return result;
      });
      // Long enough for a start that does not wait (the one above has just shown how long that takes).
      await new Promise((done) => setTimeout(done, again.durationMs * 3 + 1000));
      expect(ended).toBe(false);
      letGo();
      const result = await waiting;
      expect(result.stdout, told(result)).toContain('my turn');
    });
    for (const policy of [known, fresh]) await container.revokeOwner(policy.botId);
  });

  it('revoke takes the container’s entries off the folder again (as icacls shows them)', async (ctx) => {
    if (!available()) return ctx.skip();
    const policy = policyIn('revoke');
    const ran = await ps("Write-Output 'granted'", policy);
    expect(ran.exitCode, told(ran)).toBe(0);
    const acl = (): Promise<string> => icacls(policy.workspaceRoot);
    const mark = CONTAINER_MARK;
    const before = await acl();
    expect(before, `icacls before revoke:\n${before}`).toMatch(mark);
    await container.revokeOwner(policy.botId);
    const after = await acl();
    expect(after, `icacls after revoke:\n${after}${told()}`).not.toMatch(mark);
    // And the folder is as usable as before for the owner.
    writeFileSync(join(policy.workspaceRoot, 'still-mine.txt'), 'ok');
    // A second revoke of what is already gone is harmless.
    await container.revokeOwner(policy.botId);
    // The next command simply grants again.
    const again = await ps("Write-Output 'granted again'", policy);
    expect(again.exitCode, told(again)).toBe(0);
  });
});
