import { describe, expect, it, vi } from 'vitest';
import { CONTAINED_CWD_EXIT, CONTAINED_SHELL_TROUBLE, MODULE_CHECK_BUDGET_MS, MODULE_CHECK_MAX_FOLDERS, containedCwdMarker, containedDiagnosticLines, containedPowershellDiagnostics, containedPowershellPrelude, createProbe, createPythonFinder, detectTools, findShell, isStorePlaceholder, isWslLauncher, NOT_REALLY_THERE_EXIT, POWERSHELL_UTF8_PRELUDE, psQuote, findPythonHomes, hostAsk, launcherStarts, LOOK_AGAIN_MS, namesPython, RUN_AGAIN_MS, timesCutShort, WORK_DRIVE_COMMANDS } from '../../src/agent-host/sandbox/interpreters';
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

  it('a run that did not come to its end says nothing about the program: it is tried again, but not at every look', async () => {
    const real = performance.now.bind(performance);
    let later = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => real() + later);
    try {
      const ends = [null, null, 0];
      let runs = 0;
      const probe = createProbe({
        platform: 'linux',
        env: { PATH: '/usr/bin' },
        isFile: () => Promise.resolve(true),
        run: () => Promise.resolve({ exitCode: ends[runs++] as number | null }),
      });
      for (const expected of [1, 2]) {
        const before = timesCutShort();
        expect(await probe('git')).toBeNull();
        expect(await probe('git')).toBeNull();
        expect(timesCutShort()).toBe(before + 2);
        expect(runs).toBe(expected);
        later += RUN_AGAIN_MS;
      }
      expect(await probe('git')).toBe('/usr/bin/git');
      later += RUN_AGAIN_MS;
      expect(await probe('git')).toBe('/usr/bin/git');
      expect(runs).toBe(3);
    } finally {
      clock.mockRestore();
    }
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

describe('Python on Windows', () => {
  it('knows a command that uses it from one that does not', () => {
    for (const command of ['python main.py', 'py -3 x', 'python3.12 -V', 'C:\\Python313\\python.exe a', '& "C:\\Program Files\\Python\\pythonw.exe"', 'cd sub; pip list', 'pip3 list', 'uv run x', '.\\.venv\\Scripts\\python -m pytest', 'cmd /c run.PY', './tool.pyw', 'echo 1|python -', "Start-Process 'py'"]) {
      expect(namesPython({ command }), command).toBe(true);
    }
    for (const command of ['Get-ChildItem', 'copy happy.txt', 'node pyramid.js', 'type notes-python-x.txt', 'git status', 'echo x.pyc.bak', 'npm run copy', '']) {
      expect(namesPython({ command }), command).toBe(false);
    }
    expect(namesPython({ command: 'cmd', args: ['/c', 'server.py'] })).toBe(true);
  });

  const PY = 'C:\\Windows\\py.exe';
  const HOME = ['-X', 'utf8', '-I', '-S', '-c', 'import sys; print(sys.base_prefix)'];
  /** A PC with these program files on PATH, in this order, and what each says when it is asked where its files are. */
  const rig = (programs: string[], says: Record<string, string>, files: string[], over: { changeable?: string[]; listed?: string } = {}) => {
    const asked: string[][] = [];
    const isFile = (path: string): Promise<boolean> => Promise.resolve([...programs, ...files].some((file) => file.toLowerCase() === path.toLowerCase()));
    const outside = (path: string, dirs: readonly string[]): Promise<boolean> => Promise.resolve(!dirs.some((dir) => path.toLowerCase().startsWith(dir.toLowerCase())));
    const search = {
      env: { PATH: programs.map((file) => file.slice(0, file.lastIndexOf('\\'))).join(';'), PATHEXT: '.exe;.bat' },
      isFile,
      ask: (file: string, args: readonly string[]) => {
        asked.push([file, ...args]);
        if (args[0] === '-0p') return Promise.resolve(over.listed === undefined ? { exitCode: 1, stdout: '' } : { exitCode: 0, stdout: over.listed });
        return Promise.resolve(file in says ? { exitCode: 0, stdout: says[file] ?? '' } : { exitCode: 1, stdout: 'C:\\Python313\r\n' });
      },
    };
    return { asked, search, outside, homes: () => findPythonHomes({ ...search, trusted: (path) => outside(path, over.changeable ?? []) }) };
  };
  const LISTED = ' -V:3.13 *        C:\\Python313\\python.exe\r\n -V:3.9          C:\\Work\\project\\py39\\python.exe\r\n';

  it('finds the folder behind the launcher, which lies in the Windows folder and says nothing of it', async () => {
    const [python, home] = ['C:\\Python313\\python.exe', 'C:\\Python313'];
    const r = rig([PY], { [python]: `${home}\r\n` }, [`${home}\\Lib\\os.py`], { listed: LISTED });
    expect(await r.homes()).toEqual([home]);
    // The launcher is asked for its list only, which starts no Python; then the one it means is asked, and no other.
    // Nothing of the owner's or the PC's own settings for Python takes part, and nothing of the site's.
    expect(r.asked).toEqual([
      [PY, '-0p'],
      [python, ...HOME],
    ]);
    // An older one marks none. It is asked itself, when every one it may mean lies in a good place.
    const old = rig([PY], { [PY]: home }, [`${home}\\Lib\\os.py`], { listed: LISTED.replace('*', '') });
    expect(await old.homes()).toEqual([home]);
    expect(old.asked.at(-1)).toEqual([PY, ...HOME]);
  });

  it('reads the launcher’s list: the one marked is meant, without a mark it may be any, and one that cannot be read is replaced by no other', () => {
    expect(launcherStarts(LISTED)).toEqual({ files: ['C:\\Python313\\python.exe'], sure: true });
    expect(launcherStarts(' -3.9-64 "C:\\Program Files\\Python39\\python.exe" *\r\n -3.8-32\tC:\\Py thon38\\python.exe\r\n')).toEqual({ files: ['C:\\Program Files\\Python39\\python.exe'], sure: true });
    expect(launcherStarts('Installed Pythons found by C:\\Windows\\py.exe\n -V:Org/X-1   D:\\x\\python.exe\n -V:3.8   C:\\Py thon38\\python.exe\n')).toEqual({ files: ['D:\\x\\python.exe', 'C:\\Py thon38\\python.exe'], sure: false });
    const nothing = { files: [], sure: false };
    expect(launcherStarts('No installed Pythons found!')).toEqual(nothing);
    const other = '\n -V:3.9          C:\\Python39\\python.exe\n';
    for (const meant of ['\\\\nas\\bots\\python.exe', 'C:/x/python.exe', 'C:\\x\\python', 'python.exe']) {
      expect(launcherStarts(` -V:3.14 *        ${meant}${other}`), meant).toEqual(nothing);
      expect(launcherStarts(` -V:3.14          ${meant}${other}`), meant).toEqual(nothing);
    }
    expect(launcherStarts(` -V:3.14 * C:\\a\\python.exe\n -V:3.13 * C:\\b\\python.exe${other}`)).toEqual(nothing);
  });

  it('names both when two names start two Pythons, and one once', async () => {
    const programs = ['C:\\A\\python3.exe', 'C:\\A\\python.exe', PY];
    const files = ['C:\\A\\Lib\\os.py', 'C:\\B\\Lib\\os.py'];
    const says = { 'C:\\A\\python3.exe': 'C:\\A', 'C:\\A\\python.exe': 'c:\\a\\', 'C:\\B\\python.exe': 'C:/B' };
    expect(await rig(programs, says, files, { listed: ' -V:3.13 * C:\\B\\python.exe' }).homes()).toEqual(['C:\\A', 'C:\\B']);
  });

  it('believes no answer that is not the folder of a Python: it would be opened to the container', async () => {
    const python = 'C:\\Users\\Sam\\Downloads\\python.exe';
    const files = ['C:\\Python313\\Lib\\os.py'];
    for (const says of ['C:\\Users\\Sam\\Downloads', 'relative\\folder', '\\\\server\\share', 'C:', '', 'C:\\Python313\r\nC:\\More']) expect(await rig([python], { [python]: says }, files).homes(), says).toEqual([]);
    // One that names a real folder and fails all the same, and a PC without any.
    expect(await rig([python], {}, files).homes()).toEqual([]);
    expect(await rig([], {}, files).homes()).toEqual([]);
    // The next one on PATH is asked then.
    const real = 'C:\\Python313\\python.exe';
    expect(await rig([python, real], { [python]: '', [real]: 'C:\\Python313' }, files).homes()).toEqual(['C:\\Python313']);
  });

  it('starts nothing that lies where a bot can change files, not even to see whether it starts, and takes the next one', async () => {
    const [work, real] = ['C:\\Work\\project', 'C:\\Python313\\python.exe'];
    const planted = [`${work}\\.venv\\Scripts\\python.exe`, `${work}\\.venv\\Scripts\\python3.bat`];
    const files = ['C:\\Python313\\Lib\\os.py', `${work}\\py39\\Lib\\os.py`];
    const says = Object.fromEntries([...planted, real, PY].map((file) => [file, 'C:\\Python313']));
    const r = rig([...planted, real], says, files, { changeable: [work] });
    expect(await r.homes()).toEqual(['C:\\Python313']);
    expect(r.asked).toEqual([[real, ...HOME]]);
    // The launcher itself lies in the Windows folder; the Python it would start does not, or it does not say which.
    for (const listed of [` -V:3.9 * ${work}\\py39\\python.exe`, ` -V:3.13 C:\\Python313\\python.exe\n -V:3.9 ${work}\\py39\\python.exe`, '', undefined]) {
      const launcher = rig([PY], says, files, { changeable: [work], ...(listed !== undefined ? { listed } : {}) });
      expect(await launcher.homes(), listed).toEqual([]);
      expect(launcher.asked, listed).toEqual([[PY, '-0p']]);
    }
    // One in a good place that names a folder a bot can change.
    expect(await rig([real], { [real]: `${work}\\py39` }, files, { changeable: [work] }).homes()).toEqual([]);
  });

  it('command after command: a good answer is asked for once, a failed one again after some minutes, and a place that became a bot’s counts at once', async () => {
    const real = 'C:\\Python313\\python.exe';
    const says: Record<string, string> = {};
    const r = rig([real], says, ['C:\\Python313\\Lib\\os.py']);
    let time = 0;
    const find = createPythonFinder({ ...r.search, outside: r.outside, now: () => time });
    // It does not answer: a slow first start, say. That is not asked again with every command.
    expect(await find(['D:\\Bots\\a'])).toEqual([]);
    says[real] = 'C:\\Python313';
    time += LOOK_AGAIN_MS - 1;
    expect(await find(['D:\\Bots\\a'])).toEqual([]);
    expect(await find(['D:\\Bots\\b'])).toEqual([]);
    expect(r.asked).toHaveLength(1);
    time += 1;
    expect(await find(['D:\\Bots\\a'])).toEqual(['C:\\Python313']);
    time += LOOK_AGAIN_MS * 3;
    expect(await find(['D:\\Bots\\b'])).toEqual(['C:\\Python313']);
    expect(r.asked).toHaveLength(2);
    expect(await find(['C:\\Python313'])).toEqual([]);
    // Nor does what was found along another PATH.
    r.search.env.PATH = 'C:\\Windows';
    expect(await find(['D:\\Bots\\b'])).toEqual([]);
    r.search.env.PATH = 'C:\\Python313';
    // The launcher's list is asked for anew each time: a Python that was installed again elsewhere is found, and one
    // that is meant now and lies in a bot's folder is not started for what another had answered.
    const over = { listed: ' -V:3.13 * C:\\Python313\\python.exe' };
    const [again, bots] = ['C:\\Program Files\\Python313', 'D:\\Bots\\a\\py'];
    const l = rig([PY], { [`${again}\\python.exe`]: again, [`${bots}\\python.exe`]: bots, [PY]: bots }, [`${again}\\Lib\\os.py`, `${bots}\\Lib\\os.py`], over);
    const through = createPythonFinder({ ...l.search, outside: l.outside, now: () => time });
    expect(await through(['D:\\Bots\\a'])).toEqual([]);
    over.listed = ` -V:3.13 * ${again}\\python.exe`;
    time += LOOK_AGAIN_MS;
    expect(await through(['D:\\Bots\\a'])).toEqual([again]);
    over.listed = ` -V:3.13 * ${bots}\\python.exe`;
    time += LOOK_AGAIN_MS;
    expect(await through(['D:\\Bots\\a'])).toEqual([]);
    expect(l.asked.filter(([file]) => file !== PY)).toEqual([
      [real, ...HOME],
      [`${again}\\python.exe`, ...HOME],
    ]);
    // An older launcher, which marks none: what it answered belongs to the list it had then.
    const older = rig([PY], { [PY]: again }, [`${again}\\Lib\\os.py`], over);
    const throughOlder = createPythonFinder({ ...older.search, outside: older.outside, now: () => time });
    over.listed = ` -V:3.13 ${again}\\python.exe`;
    for (const _ of [1, 2]) {
      expect(await throughOlder([])).toEqual([again]);
      time += LOOK_AGAIN_MS;
    }
    expect(older.asked.filter(([, first]) => first === '-X')).toHaveLength(1);
    over.listed = ` -V:3.12 ${again}\\python.exe`;
    expect(await throughOlder([])).toEqual([again]);
    expect(older.asked.filter(([, first]) => first === '-X')).toHaveLength(2);
    // The answer of a moment ago is not enough by itself.
    let open = true;
    const moving = createPythonFinder({ ...r.search, outside: () => Promise.resolve(open), now: () => time });
    expect(await moving([])).toEqual(['C:\\Python313']);
    open = false;
    expect(await moving([])).toEqual([]);
  });

  it('asks a program in its own folder, with nothing of the environment but where programs are', async () => {
    const ask = hostAsk({ PATH: process.env['PATH'], Path: process.env['Path'], SystemRoot: process.env['SystemRoot'], A_SECRET: 'x' });
    const said = await ask(process.execPath, ['-e', 'console.log(process.cwd() === require("path").dirname(process.execPath), process.env.A_SECRET, process.env.PYTHON_MANAGER_AUTOMATIC_INSTALL)']);
    // The last one: asking where Python is must not make its install manager install one.
    expect(said).toEqual({ exitCode: 0, stdout: 'true undefined false\n' });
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

  it('on the stand-in drive five commands get their path in the form they can use; everywhere else nothing is touched', () => {
    const prelude = containedPowershellPrelude('C:\\Work\\Sam\u2019s shop\\a', 'C:\\Work\\Sam\u2019s shop\\', '00');
    const at = prelude.indexOf("if ($wbHow -eq 'drive') { $global:wbRoot = ");
    // Last of all: PowerShell stands in its folder, or the command was not run.
    expect(at).toBeGreaterThan(prelude.indexOf(`exit ${String(CONTAINED_CWD_EXIT)}`));
    const repair = prelude.slice(at);
    expect(repair).toContain(`$global:wbRoot = ${psQuote('C:\\Work\\Sam\u2019s shop')};`);
    expect(WORK_DRIVE_COMMANDS).toEqual(['Remove-Item', 'Move-Item', 'Rename-Item', 'Set-Location', 'Push-Location']);
    for (const name of WORK_DRIVE_COMMANDS) expect(repair).toContain(`'${name}'`);
    // What a path means is tried in winContainerReal.test.ts, by a real PowerShell. Here only that the guards are there:
    // a piece of the folder it stands in is no wildcard, and where PowerShell reads a path in another way it is left alone.
    expect(repair).toContain('$wbT.Add([System.Management.Automation.WildcardPattern]::Escape($wbS))');
    expect(repair).toContain('if ($wbA.Count -eq 0 -or $wbW.TrimEnd($wbCut) -ne $wbAll) { return $wbV }');
    // A command that cannot be wrapped stays what it was.
    expect(repair).toContain("catch { $wbNote = $wbNote + ' | ' + $wbC + ': ' + [string]$_.Exception.Message }");
  });

  it('the bot’s own folder as the working folder is the root of the drive, whatever the case or a trailing separator', () => {
    expect(containedPowershellPrelude('C:\\Work\\Shop', 'C:\\Work\\Shop', '00')).toContain("Set-Location -LiteralPath 'Work:\\' -ErrorAction Stop");
    expect(containedPowershellPrelude('C:\\Work\\Shop\\a\\b', 'c:\\work\\shop\\', '00')).toContain("Set-Location -LiteralPath 'Work:\\a\\b' -ErrorAction Stop");
    expect(containedPowershellPrelude('C:\\Work\\Shop\\a', 'c:\\work\\shop\\', '00')).toContain("-Root 'c:\\work\\shop' ");
  });
});
