import { describe, expect, it } from 'vitest';
import { CONTAINED_CWD_EXIT, CONTAINED_SHELL_TROUBLE, MODULE_CHECK_BUDGET_MS, MODULE_CHECK_MAX_FOLDERS, containedCwdMarker, containedDiagnosticLines, containedPowershellDiagnostics, containedPowershellPrelude, createProbe, detectTools, findShell, isStorePlaceholder, isWslLauncher, NOT_REALLY_THERE_EXIT, POWERSHELL_UTF8_PRELUDE, psQuote } from '../../src/agent-host/sandbox/interpreters';
import type { Probe } from '../../src/agent-host/sandbox/interpreters';

const fakeProbe = (found: Record<string, string>): Probe => (name) => Promise.resolve(found[name] ?? null);

describe('findShell (P-215)', () => {
  it('is PowerShell on Windows, started with no profile, never interactive, the command as one argument', async () => {
    const shell = await findShell('win32', fakeProbe({ powershell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', bash: 'C:\\Program Files\\Git\\bin\\bash.exe' }));
    expect(shell?.shell).toBe('powershell');
    expect(shell?.file).toMatch(/powershell\.exe$/);
    expect(shell?.argsFor('Get-ChildItem | Select-Object Name')).toEqual(['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_UTF8_PRELUDE + 'Get-ChildItem | Select-Object Name']);
    // A long command is read from standard input instead.
    expect(shell?.stdinArgs).toEqual(['-NoProfile', '-NonInteractive', '-Command', '-']);
    // Output is asked for in UTF-8 either way, so accented and non-Latin text arrives readable.
    expect(POWERSHELL_UTF8_PRELUDE).toContain('UTF8Encoding');
    expect(shell?.stdinPrefix).toBe(POWERSHELL_UTF8_PRELUDE.trimEnd() + '\n');
  });

  it('prefers PowerShell 7 when it is installed and never picks Git Bash on Windows', async () => {
    const shell = await findShell('win32', fakeProbe({ pwsh: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', powershell: 'C:\\x\\powershell.exe', bash: 'C:\\Git\\bash.exe', sh: 'C:\\Git\\sh.exe' }));
    expect(shell?.file).toBe('C:\\Program Files\\PowerShell\\7\\pwsh.exe');
    expect(await findShell('win32', fakeProbe({ bash: 'C:\\Git\\bash.exe', sh: 'C:\\Git\\sh.exe' }))).toBeNull();
  });

  it('is sh -c elsewhere, and nothing when there is none', async () => {
    const shell = await findShell('linux', fakeProbe({ sh: '/bin/sh' }));
    expect(shell).toMatchObject({ shell: 'sh', file: '/bin/sh', stdinArgs: ['-s'] });
    expect(shell?.argsFor('ls | wc -l')).toEqual(['-c', 'ls | wc -l']);
    expect(await findShell('darwin', fakeProbe({}))).toBeNull();
  });
});

describe('createProbe (P-215, P-219)', () => {
  const windows = (run: (file: string, args: string[]) => Promise<{ exitCode: number | null }>, files: string[], ran: string[] = []): Probe =>
    createProbe({
      platform: 'win32',
      env: { PATH: 'C:\\Users\\o\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Windows\\System32;C:\\Python312;C:\\Program Files\\Git\\bin', PATHEXT: '.EXE;.CMD' },
      isFile: (file) => Promise.resolve(files.includes(file)),
      run: (file, args) => {
        ran.push(file);
        return run(file, args);
      },
    });

  it('rejects the Microsoft Store python placeholder: by its folder, and by its exit code 9009 wherever it sits', async () => {
    const ran: string[] = [];
    const probe = windows(
      (file) => Promise.resolve({ exitCode: file.startsWith('C:\\Windows\\System32') ? NOT_REALLY_THERE_EXIT : 0 }),
      ['C:\\Users\\o\\AppData\\Local\\Microsoft\\WindowsApps\\python.EXE', 'C:\\Windows\\System32\\python.EXE', 'C:\\Python312\\python.EXE'],
      ran,
    );
    expect(await probe('python')).toBe('C:\\Python312\\python.EXE');
    // The WindowsApps placeholder is not even started; the 9009 one is started, found wanting and skipped.
    expect(ran).toEqual(['C:\\Windows\\System32\\python.EXE', 'C:\\Python312\\python.EXE']);
    expect(NOT_REALLY_THERE_EXIT).toBe(9009);
  });

  it('reports no python at all when the placeholder is the only one', async () => {
    const probe = windows(() => Promise.resolve({ exitCode: 9009 }), ['C:\\Windows\\System32\\python.EXE']);
    expect(await probe('python')).toBeNull();
  });

  it('rejects System32\\bash.exe, the launcher into another machine, and takes the next one', async () => {
    const ran: string[] = [];
    const probe = windows(() => Promise.resolve({ exitCode: 0 }), ['C:\\Windows\\System32\\bash.EXE', 'C:\\Program Files\\Git\\bin\\bash.EXE'], ran);
    expect(await probe('bash')).toBe('C:\\Program Files\\Git\\bin\\bash.EXE');
    expect(ran).toEqual(['C:\\Program Files\\Git\\bin\\bash.EXE']);
    expect(isWslLauncher('C:\\WINDOWS\\system32\\bash.exe')).toBe(true);
    expect(isWslLauncher('C:\\Program Files\\Git\\bin\\bash.exe')).toBe(false);
    expect(isStorePlaceholder('C:\\Users\\o\\AppData\\Local\\Microsoft\\WindowsApps\\python3.exe')).toBe(true);
  });

  it('believes a program exists only after it ran and exited 0, and asks each name once', async () => {
    let runs = 0;
    const probe = createProbe({
      platform: 'linux',
      env: { PATH: '/opt/broken:/usr/bin' },
      isFile: (file) => Promise.resolve(file === '/opt/broken/git' || file === '/usr/bin/git'),
      run: (file) => {
        runs += 1;
        return Promise.resolve({ exitCode: file === '/usr/bin/git' ? 0 : 127 });
      },
    });
    expect(await probe('git')).toBe('/usr/bin/git');
    expect(await probe('git')).toBe('/usr/bin/git');
    expect(runs).toBe(2);
    // A name with a path in it is never looked up.
    expect(await probe('../bin/git')).toBeNull();
    expect(await probe('')).toBeNull();
  });

  it.skipIf(process.platform !== 'linux')('finds the real sh on this machine by running it', async () => {
    const probe = createProbe({ platform: 'linux', env: { PATH: '/usr/local/bin:/usr/bin:/bin' } });
    expect(await probe('sh')).toMatch(/\/sh$/);
    expect(await probe('waivebot-no-such-program')).toBeNull();
  });
});

describe('detectTools', () => {
  it('reports node, python and git only when they are there, trying python under its usual names', async () => {
    expect(await detectTools(fakeProbe({ node: '/usr/bin/node', python: '/usr/bin/python', git: '/usr/bin/git' }))).toEqual({
      node: '/usr/bin/node',
      python: '/usr/bin/python',
      git: '/usr/bin/git',
    });
    expect(await detectTools(fakeProbe({ python3: '/usr/bin/python3', python: '/usr/bin/python' }))).toEqual({ python: '/usr/bin/python3' });
    expect(await detectTools(fakeProbe({}))).toEqual({});
  });
});

describe('PowerShell inside the Windows container', () => {
  it('writes a text as a single-quoted PowerShell string, doubling every character PowerShell takes for a single quote', () => {
    expect(psQuote('C:\\Work\\shop')).toBe("'C:\\Work\\shop'");
    expect(psQuote("it's")).toBe("'it''s'");
    // The typographic quotes end a single-quoted string too.
    expect(psQuote('Sam\u2019s \u2018work\u2019')).toBe("'Sam\u2019\u2019s \u2018\u2018work\u2019\u2019'");
    // Nothing else means anything inside single quotes.
    expect(psQuote('$env:X; `n "q"')).toBe('\'$env:X; `n "q"\'');
  });

  it('puts PowerShell into the working folder by name before the command, on one line, and refuses to go on anywhere else', () => {
    const cwd = 'C:\\Users\\Sam\\Documents\\Sam\u2019s bot\\reports';
    const root = 'C:\\Users\\Sam\\Documents\\Sam\u2019s bot';
    const prelude = containedPowershellPrelude(cwd, root, 'ab12cd34');
    expect(prelude).not.toMatch(/[\r\n]/);
    expect(prelude.endsWith(' ')).toBe(true);
    // The module list is repaired first, with nothing that lives in a module: .NET and the language only.
    expect(prelude.startsWith("$wbSw = [System.Diagnostics.Stopwatch]::StartNew(); $wbNote = ''; $wbModNote = ''; $wbModWas = [string]$env:PSModulePath; $wbOwn = $PSHOME + '\\Modules'; $wbMod = @(); foreach ($wbE in ($wbModWas -split ';'))")).toBe(true);
    expect(prelude).toContain("if ($wbMod -notcontains $wbOwn) { $wbMod += $wbOwn }; $env:PSModulePath = $wbMod -join ';'; $wbT0 = $wbSw.ElapsedMilliseconds;");
    expect(prelude.indexOf('$env:PSModulePath =')).toBeLessThan(prelude.indexOf('Set-Location'));
    expect(prelude.indexOf('$env:PSModulePath =')).toBeLessThan(prelude.indexOf('Import-Module'));
    expect(prelude.slice(0, prelude.indexOf('$env:PSModulePath =')).match(/\b[A-Z][a-z]+-[A-Z][A-Za-z]+\b/g)).toBeNull();
    // The folder itself, then a drive rooted at the bot's folder with the rest of the path inside it.
    expect(prelude).toContain(`$wbDir = ${psQuote(cwd)};`);
    expect(prelude).toContain(`Set-Location -LiteralPath $wbDir -ErrorAction Stop`);
    expect(prelude).toContain(`New-PSDrive -Name Work -PSProvider FileSystem -Root ${psQuote(root)} -ErrorAction Stop`);
    expect(prelude).toContain(`Set-Location -LiteralPath ${psQuote('Work:\\reports')} -ErrorAction Stop`);
    // Not there after all: the marked line and the exit code, and the command that follows is never reached.
    expect(prelude).toContain(`[Console]::Error.WriteLine(${psQuote(containedCwdMarker('ab12cd34'))}`);
    expect(prelude).toContain(`exit ${String(CONTAINED_CWD_EXIT)} };`);
    expect(prelude.indexOf('exit ')).toBeGreaterThan(prelude.indexOf('ProviderPath'));
    // Every brace and bracket opened is closed: one left open would swallow the command behind it.
    expect((prelude.match(/\{/g) ?? []).length).toBe((prelude.match(/\}/g) ?? []).length);
    expect((prelude.match(/\(/g) ?? []).length).toBe((prelude.match(/\)/g) ?? []).length);
    // And every quote, once the doubled ones inside the two folder names are set aside.
    expect((containedPowershellPrelude('C:\\a\\b', 'C:\\a', '00').match(/'/g) ?? []).length % 2).toBe(0);
  });

  it('an entry of the module list is used only when it is a full path that is there; Windows PowerShell 5.1 also leaves out one with a folder inside it that cannot be listed, within a budget', () => {
    const prelude = containedPowershellPrelude('C:\\Work\\Shop\\a', 'C:\\Work\\Shop', 'ab12cd34');
    const upToList = prelude.slice(0, prelude.indexOf('$env:PSModulePath ='));
    // A name without a drive ("WindowsPowerShell\Modules", seen on the CI machine) would be looked up in the bot's own folder.
    expect(upToList).toContain('if ($wbE -and [System.IO.Path]::IsPathRooted($wbE) -and [System.IO.Directory]::Exists($wbE)) { $wbUse = $true;');
    // Only Windows PowerShell, and never its own module folder.
    expect(upToList).toContain("if ($PSVersionTable.PSVersion.Major -lt 6 -and $wbE.TrimEnd('\\') -ne $wbOwn) {");
    // Each folder directly inside is opened, nothing is read from it, and the first refusal leaves the entry out with the reason.
    expect(upToList).toContain('foreach ($wbC in [System.IO.Directory]::GetDirectories($wbE)) {');
    expect(upToList).toContain('foreach ($wbX in [System.IO.Directory]::EnumerateFileSystemEntries($wbC)) { break }');
    expect(upToList).toContain("catch { $wbBad = [string]$_.Exception.Message }; if ($wbBad -ne '') { $wbModNote = $wbModNote + ' | left out ' + $wbE + ': ' + $wbBad } elseif ($wbUse) { $wbMod += $wbE } };");
    // The budget: a count of folders and a time, both said in the note when they end the look.
    expect(upToList).toContain(`if ($wbSw.ElapsedMilliseconds -gt ${String(MODULE_CHECK_BUDGET_MS)}) { $wbBad = 'not looked through, the entries before it took too long' }`);
    expect(upToList).toContain(`if ($wbN -gt ${String(MODULE_CHECK_MAX_FOLDERS)} -or $wbSw.ElapsedMilliseconds -gt ${String(MODULE_CHECK_BUDGET_MS)}) { $wbBad = 'looking through it took too long, stopped at folder ' + [string]$wbN; break };`);
    expect(MODULE_CHECK_BUDGET_MS).toBeLessThanOrEqual(2000);
  });

  it('both PowerShells get the two everyday modules by the name of their files, before anything needs a command from them', () => {
    const prelude = containedPowershellPrelude('C:\\Work\\Shop\\a', 'C:\\Work\\Shop', 'ab12cd34');
    const load = "; foreach ($wbM in @('Microsoft.PowerShell.Management', 'Microsoft.PowerShell.Utility')) { if (-not (Get-Module -Name $wbM)) { try { Import-Module -Name ($PSHOME + '\\Modules\\' + $wbM + '\\' + $wbM + '.psd1') -ErrorAction Stop }";
    expect(prelude).toContain(load);
    // A failure is kept in full, inner exceptions included, on one line.
    expect(prelude).toContain("catch { $wbNote = $wbNote + ' | import ' + $wbM + ': ' + ($_.Exception.ToString() -replace '\\s+', ' ') }");
    // Up to and including the loading, only commands that are part of PowerShell itself: the look through the
    // module folders, which is what fails inside the container, is never set off.
    const upToLoaded = prelude.slice(0, prelude.indexOf('$wbT1 ='));
    expect([...new Set(upToLoaded.match(/\b[A-Z][a-z]+-[A-Z][A-Za-z]+\b/g))].sort()).toEqual(['Get-Module', 'Import-Module']);
    expect(prelude.indexOf('Import-Module')).toBeLessThan(prelude.indexOf('Set-Location'));
    // Windows PowerShell, still not there afterwards: said once, on standard error, with the reason; the command runs on.
    expect(prelude).toContain(`if ($PSVersionTable.PSVersion.Major -lt 6) { if (-not (Get-Command -Name Set-Content -CommandType Cmdlet -ErrorAction SilentlyContinue)) { [Console]::Error.WriteLine('${CONTAINED_SHELL_TROUBLE} the everyday commands of Windows PowerShell could not be loaded inside the container. ' + $wbNote)`);
    expect(prelude.indexOf(CONTAINED_SHELL_TROUBLE)).toBeLessThan(prelude.indexOf('exit '));
  });

  it('the diagnostics are one line of statements that print lines starting "wb-diag", using nothing from a module that may be missing', () => {
    const text = containedPowershellDiagnostics();
    expect(text).not.toMatch(/[\r\n]/);
    expect(text.endsWith(' ')).toBe(true);
    for (const open of ['{', '(', '[']) {
      const close = { '{': '}', '(': ')', '[': ']' }[open] ?? '';
      expect(text.split(open).length, open).toBe(text.split(close).length);
    }
    expect((text.match(/'/g) ?? []).length % 2).toBe(0);
    // Only what is part of PowerShell itself: Get-Module and ForEach-Object. The four other names are only asked about, as text.
    expect([...new Set(text.match(/\b[A-Z][A-Za-z]+-[A-Z][A-Za-z]+\b/g))].filter((name) => !['Set-Content', 'Write-Output', 'Set-Location', 'Get-ExecutionPolicy'].includes(name)).sort()).toEqual(['ForEach-Object', 'Get-Module']);
    for (const told of ['language=', 'autoload=', 'since-process-start=', 'modules-done=', 'imports-done=', 'modules-note=', 'why-not-direct=', 'temp-writable=', 'as-windows-answers localappdata=', 'known-without-looking:', 'modules-before=', 'note=']) expect(text, told).toContain(told);
    // Windows PowerShell only: the module files and the libraries behind them, and the library by its full name.
    expect(text).toContain("($PSHOME + '\\Modules\\Microsoft.PowerShell.Management\\Microsoft.PowerShell.Management.psd1')");
    expect(text).toContain("($wbGac + 'Microsoft.PowerShell.Commands.Management\\v4.0_3.0.0.0__31bf3856ad364e35\\Microsoft.PowerShell.Commands.Management.dll')");
    expect(text).toContain("[System.Reflection.Assembly]::Load('Microsoft.PowerShell.Commands.Management, Version=3.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')");
    // Read back whole, however long a line is.
    const long = `wb-diag note=${'x'.repeat(50_000)}`;
    expect(containedDiagnosticLines(`noise\r\nwb-diag ps=5.1\r\n${long}\nwb-shell-ok\n`)).toEqual(['wb-diag ps=5.1', long]);
  });

  it('the bot’s own folder as the working folder is the root of the drive, whatever the case or a trailing separator', () => {
    expect(containedPowershellPrelude('C:\\Work\\Shop', 'C:\\Work\\Shop', '00')).toContain("Set-Location -LiteralPath 'Work:\\' -ErrorAction Stop");
    expect(containedPowershellPrelude('C:\\Work\\Shop\\a\\b', 'c:\\work\\shop\\', '00')).toContain("Set-Location -LiteralPath 'Work:\\a\\b' -ErrorAction Stop");
    expect(containedPowershellPrelude('C:\\Work\\Shop\\a', 'c:\\work\\shop\\', '00')).toContain("-Root 'c:\\work\\shop' ");
  });
});
