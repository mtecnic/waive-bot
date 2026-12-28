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
      ['remove, relative', 'Remove-Item F -ea Stop'],
      ['rm alias', 'rm F -ea Stop'],
      ['del alias force', 'del F -Force -ea Stop'],
      ['remove wildcard', 'Copy-Item F zz1.tmp; Copy-Item F zz2.tmp; Remove-Item zz*.tmp -ea Stop; if (Test-Path zz1.tmp) { throw "still there" }'],
      ['remove -Include', 'Copy-Item F zz3.tmp; Remove-Item * -Include *.tmp -ea Stop; if (Test-Path zz3.tmp) { throw "still there" }'],
      ['remove two', 'Copy-Item F y1; Copy-Item F y2; Remove-Item y1, y2 -ea Stop; if (Test-Path y2) { throw "still there" }'],
      ['remove name with brackets', 'Copy-Item F "b[1].txt"; Remove-Item -LiteralPath "b[1].txt" -ea Stop; if (Test-Path -LiteralPath "b[1].txt") { throw "still there" }'],
      ['remove piped names', '"F" | Remove-Item -ea Stop; if (Test-Path F) { throw "still there" }'],
      ['remove piped files', 'Get-ChildItem F | Remove-Item -ea Stop; if (Test-Path F) { throw "still there" }'],
      ['remove Work:', 'Remove-Item Work:\\F -ea Stop'],
      ['remove whole', 'Remove-Item $R\\F -ea Stop'],
      ['remove missing says so', 'try { Remove-Item nothere.txt -ea Stop; throw "no error" } catch { "$($_.FullyQualifiedErrorId)" }'],
      ['remove folder', 'New-Item -ItemType Directory d1\\d2 | Out-Null; Set-Content d1\\d2\\x 1; Remove-Item d1 -Recurse -Force -ea Stop; if (Test-Path d1) { throw "still there" }'],
      ['remove -WhatIf', 'Remove-Item F -WhatIf; if (-not (Test-Path F)) { throw "gone" }'],
      ['remove above', 'try { Remove-Item ..\\nothing.txt -ea Stop; "no error" } catch { "$($_.Exception.Message)" }'],
      ['move relative', 'Move-Item F sub\\m1.txt -Force -ea Stop; if (-not (Test-Path sub\\m1.txt)) { throw "not there" }'],
      ['move into folder', 'Move-Item F sub -Force -ea Stop; if (-not (Test-Path sub\\F)) { throw "not there" }'],
      ['move wildcard', 'Copy-Item F q1.tmp; Move-Item q*.tmp sub -Force -ea Stop; if (-not (Test-Path sub\\q1.tmp)) { throw "not there" }'],
      ['move piped', 'Get-Item F | Move-Item -Destination sub -Force -ea Stop; if (-not (Test-Path sub\\F)) { throw "not there" }'],
      ['rename relative', 'Rename-Item F ren1.txt -ea Stop; if (-not (Test-Path ren1.txt)) { throw "not there" }'],
      ['rename script block', 'Get-Item F | Rename-Item -NewName { "z-" + $_.Name } -ea Stop; if (-not (Test-Path z-F)) { throw "not there" }'],
      ['cd whole', 'Push-Location $R\\sub -ea Stop; (Get-Location).Path; Pop-Location'],
      ['cd whole and back', 'cd $R\\sub -ea Stop; (Get-Location).Path; cd .. -ea Stop; (Get-Location).Path; cd $R -ea Stop; (Get-Location).Path'],
      ['cd above', 'try { Set-Location (Split-Path $R) -ea Stop; "no error" } catch { "$($_.Exception.Message)" }'],
      ['resolve relative', 'Resolve-Path F -Relative -ea Stop'],
      ['gci -Name', '(Get-ChildItem -Name -ea Stop).Count'],
      ['gci -Recurse -Name', '(Get-ChildItem -Recurse -Name -ea Stop).Count'],
      ['copy folder', 'Copy-Item sub sub2 -Recurse -Force -ea Stop; Remove-Item sub2 -Recurse -Force -ea Stop'],
      ['zip and unzip', 'Compress-Archive F z.zip -Force -ea Stop; Expand-Archive z.zip unz -Force -ea Stop; if (-not (Test-Path unz\\F)) { throw "not there" }'],
      ['script by name', 'Set-Content s.ps1 "Remove-Item F -ea Stop; 7"; .\\s.ps1; if (Test-Path F) { throw "still there" }'],
      ['function of the bot', 'function clean($n) { Remove-Item $n -ea Stop }; clean F; if (Test-Path F) { throw "still there" }'],
      ['error variable, no stop', '$ErrorActionPreference = "Continue"; Remove-Item nope1.txt -ErrorVariable ev -ea SilentlyContinue; "$? $($ev.Count)"'],
      ['cmd del', 'cmd /c del F; "exit $LASTEXITCODE there=$(Test-Path F)"'],
      ['cmd del /q /f', 'cmd /c del /q /f F; "exit $LASTEXITCODE there=$(Test-Path F)"'],
      ['cmd del .\\', 'cmd /c del .\\F; "exit $LASTEXITCODE there=$(Test-Path F)"'],
      ['cmd del long form', 'cmd /c del "\\\\?\\$R\\F"; "exit $LASTEXITCODE there=$(Test-Path F)"'],
      ['cmd ren', 'cmd /c ren F cren.txt; "exit $LASTEXITCODE there=$(Test-Path F)"'],
      ['cmd move', 'cmd /c move F sub\\cm.txt; "exit $LASTEXITCODE there=$(Test-Path F)"'],
      ['cmd copy', 'cmd /c copy F sub\\cc.txt; "exit $LASTEXITCODE there=$(Test-Path sub\\cc.txt)"'],
      ['cmd rd', 'New-Item -ItemType Directory rd1 | Out-Null; cmd /c rd /s /q rd1; "exit $LASTEXITCODE there=$(Test-Path rd1)"'],
      ['cmd del /s', 'cmd /c del /s /q F; "exit $LASTEXITCODE there=$(Test-Path F)"'],
    ];
    // The repair that is tried: the commands that look a path up from the drive down are given the whole path,
    // and going to a whole path inside the folder goes there on the stand-in drive.
    const REPAIR = [
      "$wbSwR = [System.Diagnostics.Stopwatch]::StartNew(); $wbMsg = '';",
      `$global:wbRoot = '${root}';`,
      "function global:wbWhole($wbV, $wbGlob) { if ($wbV -isnot [string] -or $wbV -eq '' -or $wbV.Contains('::') -or $wbV.StartsWith('\\\\') -or ($wbV -match '^[^\\\\/:]+:' -and $wbV -notlike 'Work:*')) { return $wbV }; $wbW = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($wbV); if ($wbGlob -and $wbW.StartsWith($wbRoot, [StringComparison]::OrdinalIgnoreCase)) { $wbW = [System.Management.Automation.WildcardPattern]::Escape($wbRoot) + $wbW.Substring($wbRoot.Length) }; return $wbW };",
      "function global:wbWork($wbV) { if ($wbV -is [string]) { $wbW = $wbV.Replace('/', '\\'); if ($wbW.TrimEnd('\\') -eq $wbRoot -or $wbW.StartsWith($wbRoot + '\\', [StringComparison]::OrdinalIgnoreCase)) { return 'Work:\\' + $wbW.Substring($wbRoot.Length).TrimStart('\\') } }; return $wbV };",
      "foreach ($wbC in @('Remove-Item', 'Move-Item', 'Rename-Item', 'Set-Location', 'Push-Location')) { try {",
      "$wbCmd = $ExecutionContext.InvokeCommand.GetCommand('Microsoft.PowerShell.Management\\' + $wbC, [System.Management.Automation.CommandTypes]::Cmdlet);",
      "$wbText = [System.Management.Automation.ProxyCommand]::Create([System.Management.Automation.CommandMetadata]::new($wbCmd));",
      "$wbFix = \"foreach (`$wbN in @('Path', 'LiteralPath')) { if (`$PSBoundParameters.ContainsKey(`$wbN)) { `$wbHad = `$PSBoundParameters[`$wbN]; `$wbNew = @(foreach (`$wbOne in `$wbHad) { \" + $(if ($wbC -like '*-Location') { 'wbWork $wbOne' } else { 'wbWhole $wbOne ($wbN -eq ''Path'')' }) + \" }); if (`$wbHad -is [array]) { `$PSBoundParameters[`$wbN] = [string[]]`$wbNew } else { `$PSBoundParameters[`$wbN] = [string]`$wbNew[0] } } }; \";",
      "$wbAt1 = $wbText.IndexOf('$scriptCmd = {'); $wbAt2 = $wbText.IndexOf('$steppablePipeline.Process($_)');",
      "if ($wbAt1 -lt 0 -or $wbAt2 -lt $wbAt1) { throw ('not the text that was expected: ' + $wbText) };",
      "$wbText = $wbText.Remove($wbAt2, '$steppablePipeline.Process($_)'.Length).Insert($wbAt2, $(if ($wbC -like '*-Location') { '$steppablePipeline.Process((wbWork $_))' } else { '$steppablePipeline.Process((wbWhole $_ $true))' })).Insert($wbAt1, $wbFix);",
      "Set-Item -LiteralPath ('function:global:' + $wbC) -Value ([scriptblock]::Create($wbText)) } catch { $wbMsg += $wbC + ': ' + $_.Exception.Message + ' | ' } };",
      "\"repair took $($wbSwR.ElapsedMilliseconds) ms $wbMsg\"",
    ].join(' ');
    const lines = steps.map(([name, code], i) => {
      const file = `f${String(i)}.txt`;
      const line = code.replace(/\bF\b/g, file);
      return { file, text: `Set-Location Work:\\; try { $o = (& { ${line} } 2>&1 | Out-String).Trim() -replace '\\s+', ' '; "ok   ${name}: $o" } catch { "FAIL ${name}: " + $_.Exception.GetType().Name + ' | ' + $_.Exception.Message + ' | ' + $_.FullyQualifiedErrorId }` };
    });
    for (const [label, before] of [['as it is', "''"], ['with the repair', REPAIR]] as const) {
      for (const { file } of lines) writeFileSync(join(root, file), 'from outside');
      const command = [`$R = '${root}'; "at $((Get-Location).Path) how=$wbHow"`, before, ...lines.map(({ text }) => text)].join('\n');
      const r = await runner.run({ shell: 'powershell', command, timeoutMs: 100_000 }, p, new AbortController().signal);
      say(`-- [${shell}] ${label}: exit ${String(r.exitCode)} ${String(r.durationMs)}ms\n${r.stdout.trim()}\nerr: ${r.stderr.trim().slice(0, 1500)}`);
    }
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
