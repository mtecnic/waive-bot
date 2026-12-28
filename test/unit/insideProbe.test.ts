import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import type { CommandRunner } from '../../src/agent-host/contracts';
import { runHostProgram } from '../../src/agent-host/sandbox/hostProgram';
import { createHostProbe, createHostWindowsContainer, windowsSandboxRunner } from '../../src/agent-host/sandbox/runner';
import type { WindowsContainer } from '../../src/agent-host/sandbox/winContainer';
import type { SandboxPolicy } from '../../src/shared/sandbox';
import { makeTempDir, removeTempDir, WINDOWS } from '../fixtures/platform';

/** Throwaway: what works inside the container on the hosted Windows machine. Not for main. */
const HELPER = resolve(__dirname, '..', '..', 'build', 'win', 'waivebot-run.exe');
const SYS = { SystemRoot: process.env['SystemRoot'] ?? 'C:\\Windows' };
const LIMITS = { defaultTimeoutMs: 60_000, shellTimeoutMs: 120_000, maxTimeoutMs: 600_000, maxStdoutBytes: 1024 * 1024, maxStderrBytes: 1024 * 1024 };

describe.skipIf(!WINDOWS)('probe', { timeout: 900_000 }, () => {
  let base = '';
  const out: string[] = [];
  const say = (text: string): void => { out.push(text); };
  const make = async (names: string[], label: string): Promise<{ runner: CommandRunner; container: WindowsContainer; dataDir: string }> => {
    const dataDir = join(base, `data-${label}`);
    mkdirSync(dataDir, { recursive: true });
    const container = createHostWindowsContainer({ helperPath: HELPER, dataDir, homeDir: homedir(), log: (m) => say(`[log ${label}] ${m.slice(0, 700)}`) }, names);
    const runner = windowsSandboxRunner(() => undefined, container);
    await container.checked();
    const caps = await runner.capabilities();
    say(`== ${label}: available=${String(caps.available)} nulClosed=${String(caps.nulDeviceClosed)}`);
    return { runner, container, dataDir };
  };
  const policy = (root: string, dataDir: string, id: string, over: Partial<SandboxPolicy> = {}): SandboxPolicy => ({
    botId: id, workspaceRoot: root, readablePaths: [], writablePaths: [], deniedPaths: [dataDir], readOnlyPaths: [],
    scratchDir: join(dataDir, 'scratch', id), stateDir: join(dataDir, 'state', id), network: { mode: 'off' }, envAllowlist: [], limits: LIMITS, preset: 'ask', ...over,
  });
  const host = async (file: string, args: string[]): Promise<string> => {
    const r = await runHostProgram({ file, args, cwd: base, env: { ...SYS, PATH: process.env['PATH'] ?? '' }, timeoutMs: 300_000 });
    return `exit ${String(r.exitCode)} ${r.stdout}${r.stderr}`.trim();
  };

  beforeAll(() => { base = makeTempDir('wb-probe-'); });
  afterAll(() => { console.log(`PROBE-START\n${out.join('\n')}\nPROBE-END`); removeTempDir(base); });

  it.each(['pwsh', 'powershell'])('files with %s', async (shell) => {
    const { runner, container, dataDir } = await make([shell], shell);
    const root = join(homedir(), 'Documents', `probe-${shell}`, 'botfolder');
    mkdirSync(join(root, 'sub'), { recursive: true });
    const p = policy(root, dataDir, `bot-${shell}`);
    const steps: [string, string][] = [
      ['write then remove, relative', "Set-Content t.txt x -ea Stop; Remove-Item t.txt -ea Stop"],
      ['write then remove, whole', "Set-Content $R\\t.txt x -ea Stop; Remove-Item $R\\t.txt -ea Stop"],
      ['remove from outside, relative', 'Remove-Item F -ea Stop'],
      ['remove from outside, whole', 'Remove-Item $R\\F -ea Stop'],
      ['remove from outside, whole literal force', 'Remove-Item -LiteralPath $R\\F -Force -ea Stop'],
      ['remove .\\', 'Remove-Item .\\F -ea Stop'],
      ['folder, relative', 'New-Item -ItemType Directory d1\\d2 -ea Stop | Out-Null; Set-Content d1\\d2\\x 1; Remove-Item d1 -Recurse -Force -ea Stop'],
      ['folder, whole', 'New-Item -ItemType Directory $R\\d3\\d4 -ea Stop | Out-Null; Set-Content $R\\d3\\d4\\x 1; Remove-Item $R\\d3 -Recurse -Force -ea Stop'],
      ['gci | remove, relative', 'Get-ChildItem F -ea Stop | Remove-Item -ea Stop'],
      ['gci | remove, whole', 'Get-ChildItem $R\\F -ea Stop | Remove-Item -ea Stop'],
      ['gci fullname | remove', '(Get-ChildItem F -ea Stop).FullName | Remove-Item -ea Stop'],
      ['.NET delete whole', '[System.IO.File]::Delete("$R\\F")'],
      ['cmd del relative', 'cmd /c del F'],
      ['cmd del whole', 'cmd /c del "$R\\F"'],
      ['move relative', 'Move-Item F sub\\m1.txt -Force -ea Stop'],
      ['move whole', 'Move-Item $R\\F $R\\sub\\m2.txt -Force -ea Stop'],
      ['copy relative', 'Copy-Item F sub\\c1.txt -Force -ea Stop'],
      ['copy whole', 'Copy-Item $R\\F $R\\sub\\c2.txt -Force -ea Stop'],
      ['rename relative', 'Rename-Item F ren1.txt -ea Stop'],
      ['rename whole', 'Rename-Item $R\\F ren2.txt -ea Stop'],
      ['list whole', '(Get-ChildItem $R -ea Stop).Count'],
      ['get-item whole', '(Get-Item $R\\F -ea Stop).FullName'],
      ['resolve whole', '(Resolve-Path $R\\F -ea Stop).Path'],
      ['convert-path relative', '(Convert-Path F -ea Stop)'],
      ['new-item file whole', 'New-Item -ItemType File $R\\n1.txt -ea Stop | Out-Null'],
      ['clear whole', 'Clear-Content $R\\F -ea Stop'],
      ['set-location whole', 'Push-Location $R\\sub -ea Stop; (Get-Location).Path; Pop-Location'],
      ['set-location relative', 'Push-Location sub -ea Stop; (Get-Location).Path; Pop-Location'],
    ];
    const script = [
      `$R = '${root}'; "at $((Get-Location).Path) / $((Get-Location).ProviderPath) how=$wbHow why=$wbWhy"`,
      ...steps.map(([name, code], i) => {
        const file = `f${String(i)}.txt`;
        writeFileSync(join(root, file), 'from outside');
        const line = code.replace(/\bF\b/g, file);
        return `try { $o = (& { ${line} } 2>&1 | Out-String).Trim(); "ok   ${name}: $o" } catch { "FAIL ${name}: " + $_.Exception.GetType().Name + ' | ' + $_.Exception.Message + ' | ' + $_.FullyQualifiedErrorId + ' | ' + ([string]$_.Exception.StackTrace -replace '\\s+', ' ').Substring(0, [Math]::Min(700, ([string]$_.Exception.StackTrace -replace '\\s+', ' ').Length)) }`;
      }),
    ].join('\n');
    const r = await runner.run({ shell: 'powershell', command: script, timeoutMs: 170_000 }, p, new AbortController().signal);
    say(`-- [${shell}] exit ${String(r.exitCode)} ${String(r.durationMs)}ms\n${r.stdout.trim()}\nerr: ${r.stderr.trim().slice(0, 3000)}\nthere now: ${readdirSync(root).join(' ')}`);
    await container.reconcile(() => Promise.resolve({ owners: new Set<string>(), bots: new Map() }));
  });

  it('python', async () => {
    const probe = createHostProbe('win32');
    for (const name of ['python', 'python3', 'py']) say(`host finds ${name}: ${String(await probe(name))}`);
    const python = await probe('python');
    if (python === null) return;
    const ask = 'import sys,os;print(sys.version);print(sys.executable);print(sys.prefix);print(sys.base_prefix);n=0\nfor r,d,f in os.walk(sys.base_prefix): n+=len(f)+len(d)\nprint("entries",n)';
    say(await host(python, ['-I', '-S', '-c', ask]));
    say(`py -0p: ${await host('C:\\Windows\\py.exe', ['-0p']).catch((e: unknown) => String(e))}`);
    const home = (await host(python, ['-I', '-S', '-c', 'import sys;print(sys.base_prefix)'])).replace(/^exit 0 /, '').trim();
    say(`icacls: ${await host('C:\\Windows\\System32\\icacls.exe', [home])}`);
    const { runner, dataDir, container } = await make(['pwsh', 'powershell'], 'python');
    const root = join(homedir(), 'Documents', 'probe-python', 'botfolder');
    mkdirSync(join(root, 'proj', 'lib'), { recursive: true });
    writeFileSync(join(root, 'proj', 'helper.py'), 'def answer():\n    return 42\n');
    writeFileSync(join(root, 'proj', 'lib', '__init__.py'), 'X = "lib"\n');
    writeFileSync(join(root, 'proj', 'main.py'), [
      'import sys, os, json, sqlite3, tempfile, subprocess, pathlib, traceback',
      'import helper, lib',
      'print("args", sys.argv[1:], helper.answer(), lib.X)',
      'print("exe", sys.executable, "path0", sys.path[0])',
      'def t(name, f):',
      '    try: print("ok  ", name, f())',
      '    except BaseException as e: print("FAIL", name, type(e).__name__, e)',
      'here = pathlib.Path(__file__)',
      't("resolve", lambda: here.resolve())',
      't("realpath", lambda: os.path.realpath(__file__))',
      't("listdir", lambda: os.listdir(here.parent))',
      't("write", lambda: (here.parent / "w.txt").write_text("x"))',
      't("unlink", lambda: (here.parent / "w.txt").unlink())',
      't("mkdir", lambda: (here.parent / "nd").mkdir())',
      't("rmdir", lambda: (here.parent / "nd").rmdir())',
      't("glob", lambda: [p.name for p in here.parent.glob("**/*.py")])',
      't("sqlite", lambda: sqlite3.connect(str(here.parent / "x.db")).execute("select 1").fetchall())',
      'def tmp():',
      '    with tempfile.TemporaryDirectory() as d:',
      '        open(os.path.join(d, "a"), "w").write("x"); return d',
      't("tempdir", tmp)',
      't("subprocess", lambda: subprocess.run([sys.executable, "-c", "print(1)"], capture_output=True, text=True).stdout.strip())',
      't("devnull", lambda: subprocess.run([sys.executable, "-c", "print(1)"], stdout=subprocess.DEVNULL).returncode)',
      't("home", lambda: pathlib.Path.home())',
      '',
    ].join('\n'));
    const p = policy(root, dataDir, 'bot-python');
    const run = async (what: string, command: string, pol = p): Promise<void> => {
      const began = Date.now();
      const r = await runner.run({ shell: 'powershell', command, timeoutMs: 300_000 }, pol, new AbortController().signal);
      say(`-- [python] ${what}: exit ${String(r.exitCode)} ${String(Date.now() - began)}ms\n   out: ${r.stdout.trim().slice(0, 3000)}\n   err: ${r.stderr.trim().slice(0, 1500)}`);
    };
    await run('before anything', 'python --version; $LASTEXITCODE; (Get-Command python -ErrorAction SilentlyContinue).Source; py --version; Test-Path $env:windir\\py.exe');
    // One bot is given the folder the way the app gives folders today: how long does that take?
    const given = policy(join(homedir(), 'Documents', 'probe-python', 'second'), dataDir, 'bot-given', { readablePaths: [home] });
    mkdirSync(given.workspaceRoot, { recursive: true });
    await run('given by the app, first', 'python -c "print(6*7)"; $LASTEXITCODE', given);
    await run('given by the app, second', 'python -c "print(6*7)"; $LASTEXITCODE', given);
    const began = Date.now();
    say(`icacls grant all app packages: ${(await host('C:\\Windows\\System32\\icacls.exe', [home, '/grant', '*S-1-15-2-1:(OI)(CI)RX', '/Q'])).slice(0, 400)} in ${String(Date.now() - began)}ms`);
    await run('open to every container', 'python -c "print(6*7)"; $LASTEXITCODE; (Get-Command python -ErrorAction SilentlyContinue).Source; py --version; $LASTEXITCODE; py -0p');
    await run('script, relative', 'python proj/main.py one two; $LASTEXITCODE');
    await run('script, whole path', `python '${join(root, 'proj', 'main.py')}' one two; $LASTEXITCODE`);
    await run('script, from its folder', 'Set-Location proj; python main.py x; $LASTEXITCODE');
    await run('py script', 'py proj/main.py x; $LASTEXITCODE');
    await run('module', 'Set-Location proj; python -m main x; $LASTEXITCODE');
    await run('pip', 'python -m pip --version; $LASTEXITCODE');
    await run('venv', 'python -m venv v1; $LASTEXITCODE; if (Test-Path v1/Scripts/python.exe) { v1/Scripts/python.exe -c "import sys; print(sys.prefix)" }; $LASTEXITCODE');
    say(`pycache made: ${readdirSync(join(root, 'proj')).join(' ')}; root is folder: ${String(statSync(root).isDirectory())}`);
    await container.reconcile(() => Promise.resolve({ owners: new Set<string>(), bots: new Map() }));
  });
});
