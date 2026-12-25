import { describe, expect, it } from 'vitest';
import { readPowershell } from '../../src/agent-host/tools/builtin/psReader';
import type { PsDoing } from '../../src/agent-host/tools/builtin/psReader';
import { classifyCommand } from '../../src/agent-host/tools/builtin/shellClassifier';
import { EVERYDAY_POWERSHELL } from '../fixtures/everydayPowershell';
import { builtLines, changedLines } from '../fixtures/realPowershell';

/**
 * The exact reader of a PowerShell line: it knows a fixed set of forms and says null to everything else.
 *
 * That it is right about what it knows is shown by PowerShell itself (powershellReading.test.ts). Here stand the
 * forms people write, which have to stay known, and those that once hid something, which must not be.
 */
const HOME = 'C:\\Users\\me';
const read = (line: string): PsDoing[] | null => readPowershell(line, HOME);
const ps = (line: string) => classifyCommand(line, 'powershell', { workspaceRoot: 'C:\\work', deniedPaths: [`${HOME}\\.ssh`], homeDir: HOME });
/** The commands of a line with their words, or null when it is not known. */
const commands = (line: string): string[][] | null => read(line)?.flatMap((doing) => (doing.kind === 'command' ? [[doing.name.text, ...doing.args.map((word) => word.text)]] : [])) ?? null;

describe('what the exact reader knows', () => {
  it('everyday lines, all of them', () => {
    expect(EVERYDAY_POWERSHELL.length).toBeGreaterThan(170);
    expect(EVERYDAY_POWERSHELL.filter((line) => read(line) === null)).toEqual([]);
    // So the only ones that ask are those that start something which is not read (a script, a package manager).
    const asks = EVERYDAY_POWERSHELL.filter((line) => ps(line).parts.some((part) => part.findings.includes('opaque-shell') && !/^(npm|npx|python|node|uv|cargo|dotnet|pip|new-object)$/.test(part.program)));
    expect(asks).toEqual([]);
  });

  it('the words of a command as they are, and in the order in which things happen', () => {
    expect(commands("git commit -m 'New prices' --author=\"A B\"")).toEqual([['git', 'commit', '-m', 'New prices', '--author=A B']]);
    expect(commands('Get-ChildItem (Join-Path a b) | Where-Object { Test-Path $_ }; ls')).toEqual([['Join-Path', 'a', 'b'], ['Get-ChildItem', '( )'], ['Test-Path', '$_'], ['Where-Object', '{ }'], ['ls']]);
    expect(commands("echo 'it''s' \"say \"\"hi\"\"\" \"a`tb\"")).toEqual([['echo', "it's", 'say "hi"', 'a\tb']]);
    expect(commands('Set-Content -Path:a.txt -Value:$x')).toEqual([['Set-Content', '-Path:a.txt', '-Value:$x']]);
    expect(commands('Get-Content "$HOME\\a.txt", b')).toEqual([['Get-Content', `${HOME}\\a.txt,b`]]);
    expect(read('$a, [int]$b = 1, 2')).toMatchObject([{ kind: 'assign', names: ['$a', '$b'], environment: false }]);
    expect(read('$env:X = 1')).toMatchObject([{ kind: 'assign', names: ['$env:x'], environment: true }]);
    expect(read("'a' > b.txt")).toMatchObject([{ kind: 'value', literal: true, writes: [{ text: 'b.txt' }] }]);
  });

  it('a word is only called exact when a program is given just that', () => {
    const exact = (line: string): boolean[] | undefined => read(line)?.flatMap((doing) => (doing.kind === 'command' ? doing.args.map((word) => word.exact) : []));
    expect(exact("git log -5 --format=%h 'a b' HEAD~1 a/b.txt")).toEqual([true, true, true, true, true, true]);
    for (const word of ['$x', '"a $x"', '"$(ls)"', '*.txt', 'a,b', "('a')", '-n:5', '@x', '"a`tb"', '$HOME', '"$HOME"', '{ a }', 'a$x', '1.5kb*2']) expect(exact(`git log ${word}`)?.[1] ?? false, word).toBe(false);
  });
});

describe('what it does not know', () => {
  it('every way that once hid a command, a call or a file from the app', () => {
    const wrong: string[] = [];
    for (const line of [
      // The name of a method that is not a plain word on the list, wherever the call stands.
      "(gi f).'Delete'()", "@{a = 1 + (gi f).'Delete'()}", "return -not (gi f).'Delete'()", '$x.Delete()', '$x.$m()', '$x."Trim"()', '$x::Delete()', "[IO.File]::Delete('f')", '$x.Trim.Invoke()', '$b.Invoke()', '$x.Where($m)', "$x.ForEach('Delete')",
      // A thing of a type that does something by being made.
      "'f' -as 'IO.StreamWriter'", "'f' -as $t", "[IO.StreamWriter]'f'", "1 -is [IO.StreamWriter]'f'", "$x[[IO.StreamWriter]'f']", "[Collections.Generic.List[IO.StreamWriter]]'f'", "[int][IO.StreamWriter]'f'", "[IO.StreamWriter] -join 'f'", "$x -is [IO.StreamWriter] -join 'f'", "[IO.StreamWriter]::new('f')", '[scriptblock]::Create($x)', "[ref]$x", "[IO.Path]::GetTempFileName()",
      // A word that begins or ends somewhere else than it looks.
      "'x'.a=../bin/calc", "git push 'origin'--force", "git log a'b c'd", 'git log a`;calc', 'git log a`tb', 'git log $x=', 'git log $x..', "git log .$x", 'git log a#b', "git log 'a'#b", "git log $(1)#'\n; calc #'", 'git log a>b', 'git log>b', 'git log 7>b', 'echo $x$y', 'git log -- -a:b', '$x.y(1)#z',
      // In a text a doubled quote is one quote for what stands in the brackets, too, and ends a word there.
      '"$(git log "a"";calc;""b")"', "\"$(git log 'a\"\"b')\"", "\"$(git log 'a`\"b')\"", 'echo "x $(git log "a"";calc;""b") y"', "\"$(git log 'a\u201c\u201cb')\"", '"$(if (1) { "$(git log "a"";calc;""b")" })"', 'git log a$(git log "a"";calc;""b")', "git log --a=$(git log 'a\"\"b')",
      // `--%` goes by the value: what follows is split anew, and `%NAMES%` in it are filled in, wherever a program gets it from.
      "tar '--%' '-xf a.tar -C ..'", 'tar "--%" a', 'tar "-`-%" a', "tar @'\n--%\n'@ a", "tar -b:'--%' a", "$p = '--%'; tar $p a", "$t = @{ a = '--%' }; tar $t.a a", "$a = '--%', 'b'; tar @a", "function f { tar @args }; f '--%' a", "$b = 'x --% y' -split ' '; tar $b[1] a", 'tar "$e--%" a', 'tar "--%$e" a', "$env:p = '--%'; tar $env:p a",
      // Another character for a quote, a blank, a dash or the end of a line.
      "git log 'x\u2019; calc; \u2018y'", 'git log "x\u201d; calc; \u201ey"', 'git log \u201cx\u201d', 'git log\u00a0x', 'git status\rcalc', "git status # x\rcalc", 'git status # x\u2028calc', 'git status # x\u0085calc', 'git push \u2013force', "'a\rb'",
      // A block, and something behind it on the same line or in front of the next one.
      'if (1) {} calc', 'if (1) {} ../bin/calc', '&{ls} calc', 'do {} while (0) calc', '$x = if (1) {} calc', 'if (1)\n',
      // Numbers that are the names of programs, and signs in front of a program.
      '!0x1/calc', '!1/calc', '1e', '1kbb', '1\\calc', '-a/calc', '!calc', '1u',
      // Giving a new meaning to something.
      "$function:git = 'x'", "$alias:git = 'x'", "$x,$alias:git = 1,'x'", 'foreach ($alias:git in 1) {}', '++$alias:git', '$alias:git++', '$PSDefaultParameterValues = @{}', "$PSDefaultParameterValues.Add('a:b', 1)", "$PSDefaultParameterValues['a:b'] = 1", '$ExecutionContext.InvokeCommand', '$PSNativeCommandArgumentPassing = 1', '$HOME = 1', '$_ = 1', '$variable:x = 1', '${function:git} = 1', "${a`}b} = 1",
      // Another value for something the line did not make itself: a file, a drive, what PowerShell works with.
      "(gi a).LastWriteTime = '1'", "$x = gi a; $x.LastWriteTime = '1'", 'gci | % { $_.IsReadOnly = $false }', "$i = gcm x; $i.Module.SessionState.InvokeCommand.PreCommandLookupAction = { a }", "$e = Get-PSDrive C; $e.CurrentLocation = '..\\..'", '$x.a = 1', "$x = @{}; $x = gi a; $x.b = '1'",
      '$x = @{}; $y = $x; $y.a = 1', '$x += gi a; $x.b = 1', "$error = Import-Csv a; $error[0].InvocationInfo.MyCommand = 1", '$x = Import-Csv a; $x[0] = gi b; foreach ($r in $x) { $r.c = 1 }', '$x = Import-Csv a; gi b -OutVariable x; $x.c = 1', '$x = Import-Csv a; gi b -ov:+x; $x.c = 1',
      'gi b | % { Import-Csv a | % -Begin { $_.c = 1 } -Process { } }', 'gi b | % { Import-Csv a | % { $_.c = 1 } { } }', 'Import-Csv a | % { gi b -OutVariable _; $_.c = 1 }', 'Import-Csv a | % { gi b | & { $_.c = 1 } }', "$j = '{}' | ConvertFrom-Json; $j.a = gi b; $j.a.c = 1", "$j = '{}' | ConvertFrom-Json; $j | Add-Member a (gi b); $j.a.c = 1",
      '$t = @{ a = gi b }; $t.a.c = 1', 'function f($x) { $x.c = 1 }; $x = @{}; f (gi b)', '$s = @{}; $\u017f = gi b; $s.c = 1', '$x = @{}, (gi b); $x[1].c = 1', '$x = @(gi b); foreach ($r in $x) { $r.c = 1 }', 'Import-Csv a | % { try { b } catch { $_.c = 1 } }', 'Import-Csv a | % { switch (gi b) { 1 { $_.c = 1 } } }', '$j = Import-Csv a; $j.b = 1 | gi; $j.b.c = 1',
      'Import-Csv a | Select-Object b | % { $_.c = 1 }', "Import-Csv a | % { $b = { $_.c = 1 }; gi d | % $b }", 'Import-Csv a > b | % { $_.c = 1 }', '$x = [pscustomobject]$y; $x.a = 1', '$env:x.a = 1', 'Import-Csv a | % -Parallel { $_.c = 1 }', "$x = Import-Csv a && gi b; $x.c = 1", '$x = Import-Csv a; $x.b.c = gi d; $x.b.c = 1',
      // The same through a method that puts something in.
      "(gi $p).Value.Add('a', 1)", '[Diagnostics.Trace]::Listeners.Add(1)', '$x = gi a; $x.Value.Add(1)', '$x.Add(1)', '$x = gi a; $x.Insert(0, 1)', '$x = New-Object IO.FileInfo a; $x.a = 1', "$x = New-Object 'IO.FileInfo'; $x.Add(1)", '$x = New-Object $t; $x.Add(1)', "$j = '{}' | ConvertFrom-Json; $j.a.Add((gi b)); $j.a.c = 1", "[regex]::CompileToAssembly(@(), 'a')", '[Diagnostics.Trace]::Listeners.a = 1',
      // Something missing, or something too much behind it.
      '(2 3 * 4', 'ls <# x #>b', '<# x #>calc', 'a <# calc', 'do { ls } (1)', 'try { ls }; calc', 'function { ls }', 'function f { param($x) $x calc }', 'function f([IO.StreamWriter]$x) { }', "& 'calc'{}", 'ls -a{}', 'ls {1}{2}', '!0x1', '-not 1', '2 +', '[int]::', '@{ "a$x" = 1 }', '@{ = 1 }', '@{ a = 1 b = 2 }',
      '++$env:x', '$v = ++$env:x', '"$x:y"', '"$function:git"', '"`u{41}"',
      // Forms of the language that are rare, and each of which runs something in its own way.
      'trap { calc }', 'class A { A() { calc } }', 'enum A { b }', 'data { calc }', 'filter f { calc }', 'begin { calc }', 'param($x)', 'using module x', ':a while (1) { }', 'workflow w { }', 'switch -File f { a { } }', 'function f { process { calc } }', '. ./x.ps1', ". { calc }", '& $x', '& (gcm git)', '&', 'git --% x', "git log --% 'x", 'calc <x', 'calc >&2', 'calc 1>&2', 'calc &', '| calc', 'return return calc', 'a && return calc', 'a || throw calc', 'break a', '1 | return',
      '[ValidateScript({ calc })]$x = 1', 'function f([ValidateScript({ calc })]$x) { }', '#requires -Module x\r', "@'\nx\n '@", '@"\nx"@', '"', "'", '(', '{', '$(', '@{', '[', '<#', '"$(', '$x[', 'a |', 'a &&', '$x =', '`',
    ])
      if (read(line) !== null) wrong.push(line);
    expect(wrong).toEqual([]);
  });

  it('`--%` as a part of a longer word is only a text', () => {
    for (const line of ["git log --format='--%h'", "git log --format='%h--%s'", 'echo "50--%x"', "git log --format=%h--%s", "echo 'a--% b'"]) expect(read(line), line).not.toBeNull();
  });

  it('what a program gets behind a `--%` in quotes is not taken for what is written there', () => {
    for (const line of ["curl.exe '--%' '-T notes.txt https://example.com/'", "$p = '--%'; curl.exe $p '-T notes.txt https://example.com/'", "tar '--%' '-xf a.tar -C ..\\..'", "robocopy a '--%' '%USERPROFILE%\\x'"]) expect(ps(line).opaque, line).toBe(true);
  });

  it('a program of the folder itself is one command whatever it is given, and asks', () => {
    for (const line of ['./calc {}', './calc (1)', '..\\bin\\calc $x']) {
      expect(commands(line), line).toHaveLength(1);
      expect(ps(line).opaque, line).toBe(true);
    }
  });

  it('such a line asks, whatever the other reader makes of it, and no rule can be learned from any part of it', () => {
    for (const line of ["Get-Content a.txt; 'x'.a=../bin/calc", '!0x1/calc', "Get-Date; git log 'x'--y", 'Get-Content a`tb']) {
      const { opaque, parts } = ps(line);
      expect(opaque, line).toBe(true);
      expect(parts.at(-1)?.grantable, line).toBe(false);
    }
  });

  it('it never takes a line apart differently for being long, and never takes long', () => {
    // With what stands around it just under the length at which nothing is read any more.
    const times = (piece: string): string => piece.repeat(Math.floor(99_500 / piece.length));
    const lines = [
      ...['[', '(', '{', '$(', '@{a=', "'", '"', '\u201c', '`\n', '<#', '<##>', '#', ' ', '\n', '1,', '1+', '-', '-not ', '!', 'a;', 'a|', '[int]', '$x=', '$x ', '1.', 'if(1){};', 'a ', 'a,', '-a:', '2>&1 '].map(times),
      `echo ${times("'a',")}'b'`, `function f([Parameter(${times('a, ')}a = 'b')]$b){}`, `function f([Parameter(${times('a')} = 'b')]$b){}`, `$x = @{}; ${times('$x.a = 1; ')}`,
      // Values put into rows and tables by turns: each of them is asked about at the end, and every other one with it.
      `$t = @{}; $r = Import-Csv a; foreach ($q in $r) { }; ${times('$q.a = 1; $t[1] = 1; ')}`, `$t = @{}; $t[1] = 1; ${times('Import-Csv a | % { $_.a = 1 }; ')}`, `$r = Import-Csv a; ${times('$r = Import-Csv a; $r[0].b.c = 1; ls $r; ')}`,
      `${times('[')}]::`, `if (1)${times(' ')}{}`, `'x'${times(' ')}y`, `$x${times('.a')}`, `$x${times('[0]')}`, `"${times('$x')}"`, `@'\n${times("\n'")}`, `echo ${times("('a'+'b') ")}`, `function f(${times('$a,')}$b){}`, `function f([Parameter(${times('a, ')})]$b){}`, `git ${times('a ')}`,
    ];
    for (const line of lines) {
      expect(line.length).toBeLessThan(100_000);
      const from = performance.now();
      ps(line);
      expect(performance.now() - from, `${line.slice(0, 20)} … (${String(line.length)} characters)`).toBeLessThan(5000);
    }
    expect(commands(`git ${times('a ')}`)?.[0]).toHaveLength(1 + 99_500 / 2);
    // Once it took a minute for this one.
    const from = performance.now();
    ps("function Get-X { param([Parameter(Mandatory=$true, ValueFromPipeline=$true, ParameterSetName='a')][string]$Name) $Name }");
    expect(performance.now() - from).toBeLessThan(1000);
  }, 120_000);

  it('whatever it is given, it answers', () => {
    for (const line of [...changedLines(20_000, 5), ...builtLines(20_000, 6)]) {
      const doings = read(line);
      for (const doing of doings ?? []) {
        expect(doing.from).toBeLessThan(doing.to);
        expect(doing.to).toBeLessThanOrEqual(line.length);
      }
      // Something that is no comment or blank always leaves a trace.
      if (doings?.length === 0) expect(line.replace(/<#[^]*?#>|#.*|[\s;`]/g, ''), line).toBe('');
    }
  });
});

describe('labels from an exact reading', () => {
  const labels = (line: string): readonly string[] => ps(line).findings;

  it('a place that is written down anywhere in the line is looked at', () => {
    for (const line of ["$p = 'C:\\Users\\me\\.ssh\\id_rsa'; Get-Content $p", '$p = "$HOME\\.ssh\\id_rsa"; gc $p', "gc (\"$HOME\\.ssh\\\" + 'id_rsa')", "gc ('C:\\Users\\me\\.ssh\\id_rsa')", "if (1) { $p = '~\\.ssh\\id_rsa' }", "'C:\\Users\\me\\.ssh\\id_rsa' | gc", "[IO.File]::ReadAllText('C:\\Users\\me\\.ssh\\id_rsa')", "[IO.Path]::Combine('C:\\Users\\me\\.ssh', 'x')", "$c['C:\\Users\\me\\.ssh\\id_rsa']", 'gc -Path:C:\\Users\\me\\.ssh\\id_rsa', "@{ p = 'C:\\Users\\me\\.ssh\\id_rsa' }"])
      expect(labels(line), line).toContain('protected-path');
    for (const line of ["$p = 'C:\\elsewhere\\f'", "foreach ($f in 'C:\\elsewhere\\a', 'b') { }", "$h = @{ Path = '\\\\server\\share\\f' }", "[IO.File]::ReadAllText('..\\..\\f')"]) expect(labels(line), line).toEqual(['outside-workspace']);
    // Patterns, web addresses, ends of lines and sentences are no places.
    for (const line of ["$x -replace '\\\\', '/'", "$x -split '/'", "$u = 'https://example.com/a'", "$x -replace '\\s+$', ''", "'see C:\\a for ../b'", "$x = '/'"]) expect(labels(line), line).toEqual([]);
  });

  it('a target that is worked out, taken from a table or given through the pipe counts as outside', () => {
    for (const line of ['Set-Content $p x', 'Set-Content ($a + $b) x', 'Copy-Item -Destination $p a', 'Copy-Item -Dest:$p a', "Set-Content (Join-Path $a 'b') x", '$o | Set-Content', "'x' | si -Value 'y'", '$x > $p', "'x' > \"$p\""]) expect(labels(line), line).toEqual(['outside-workspace']);
    for (const line of ['$x | Remove-Item', 'gci $p | ri', "'a' | ri", 'gci C:\\elsewhere | ri', 'gci | % { $_ } | ri']) expect(labels(line), line).toEqual(expect.arrayContaining(['destructive', 'outside-workspace']));
    for (const line of ['gci build | Remove-Item', 'gci *.tmp | ? Length -gt 5 | sort Name | Remove-Item']) expect(labels(line), line).toEqual(['destructive']);
    // The other file is a place like any other, and the first one is not.
    expect(labels('Copy-Item -Destination a -Path b')).toEqual([]);
    // Only a name is taken there: PowerShell refuses a place.
    expect(labels('gci *.a | Rename-Item -NewName { $_.Name }')).toEqual([]);
    expect(labels("git status > 'C:\\elsewhere\\f'")).toEqual(['outside-workspace']);
  });

  it('which word is the place that is written is known by PowerShell’s own parameters, however they are given', () => {
    const outside = (lines: readonly string[]): void => {
      for (const line of lines) expect(labels(line), line).toContain('outside-workspace');
    };
    // Something behind the place, its name cut short, or two of them.
    outside(['Copy-Item a.txt "$env:APPDATA/x.bat" -ea 0', 'Copy-Item a.txt "$env:APPDATA/x.bat" -ErrorVariable e', 'cp a.txt -Des "$env:APPDATA"', 'cp a.txt -d:"$env:APPDATA"', 'cp -Force a.txt C:\\elsewhere -Recurse', "Set-Content a.txt,C:\\elsewhere\\x 'y'", "Set-Content -Value C:\\a -LiteralPath C:\\elsewhere", 'Set-Content -PSPath $p x']);
    // The place, or the other one, comes through the pipe, by its name in a table too.
    outside(['gi "$env:APPDATA/x" | Move-Item -Destination sub', 'gi $p | Rename-Item -NewName b', "[pscustomobject]@{ PSPath = $p } | Set-Content -Value x -ErrorVariable e", "$o | Copy-Item a.txt", '$o | New-Item a', '$o | cd', '$o | Tee-Object', "$o | Clear-Content -Force"]);
    // A folder is made or gone to that the line does not name, or only half.
    outside(['New-Item -Name "$n/out/x"', 'New-Item -Name ../x', "New-Item sub -Name '..\\..\\x'", 'New-Item -ItemType SymbolicLink -Path a -Value $p', 'ni -Type Junction a -Target C:\\elsewhere', 'cd', 'cd ..', 'cd..', 'sl -PassThru', 'Set-Location $p']);
    // What stands in front of the part that is not known is.
    outside(['Test-Path "\\\\host\\$secret"', '[IO.File]::Exists("\\\\host\\$secret")', 'gc C:\\Users\\$u\\a', 'gc "..\\..\\$u"']);
    for (const line of ['Copy-Item a.txt b.txt -ea 0', 'cp a.txt -Des sub -Recurse', "Set-Content a.txt,b.txt 'y'", 'New-Item -Name x -Path sub', 'mkdir a -Force', "'x' | Set-Content a.txt", '$x | Tee-Object a.txt', '$x | Tee-Object -Variable y', 'ni a.txt -Value $x', 'cd sub', 'Compress-Archive a, b x.zip', 'gc "sub\\$u"', '$x | Copy-Item -Path a -Destination b']) expect(labels(line), line).toEqual([]);
    // What PowerShell would have to guess, or gets from a table, is not known.
    for (const line of ['Set-Content @h', 'Copy-Item @h', 'Copy-Item a b c', 'Remove-Item -f a', 'Copy-Item a -Destination b -Dest c', 'Copy-Item a -ToSession $s -Destination b', 'New-Item a -ItemType $t', 'ni a -Type Alias', 'Remove-Item -zz a', 'Copy-Item a -Destination', 'Copy-Item a -- b']) expect(ps(line).opaque, line).toBe(true);
  });

  it('a command of PowerShell’s that is not on any list asks', () => {
    const asks = (lines: readonly string[]): void => {
      for (const line of lines) expect(ps(line).opaque, line).toBe(true);
    };
    asks(['Trace-Command x { a }', 'Import-LocalizedData', 'Update-TypeData a', 'Update-FormatData a', 'Add-PSSnapin a', 'Invoke-DscResource a', 'icim a', 'iwmi a', 'Set-MpPreference -a 1', 'Add-LocalGroupMember a b', 'Start-Transcript', 'Export-Alias a', 'Get-Foo', 'Import-PowerShellDataFile a.psd1', 'Set-Clipboard x']);
    // A name that is looked up starts the module it is in, and a file is one.
    asks(['Get-Command ./x.ps1', "gcm 'evil\\Foo'", 'help ./evil\\Foo', 'help Get-Item', 'man Get-Item', 'gcm $x', "'x' | gcm", 'gcm @a', 'gmo ./x.psd1 -ListAvailable', 'gcm a, ./b']);
    // The table of what commands are given unasked, by whatever name it is reached.
    asks(["$p = 'variable:PSDefaultParameterValues'", "gi a -OutVariable PSDefaultParameterValues", 'gi a -ov:PSx', 'gi a -ov $n', 'gi a -PipelineVariable PSx', "Tee-Object -Variable 'PSx'", 'iwr https://example.com -SessionVariable PSx', 'iwr https://example.com -sv PSx', "Set-Content a.txt,function:Get-Foo 'x'", "Set-Content 'a','alias:git' x", "@{ a = 'function:x' }", "Set-Content -OutVariable PSx a b"]);
    // Another meaning for a name that has one.
    asks(['function git { a }', 'function gci { a }', 'function Import-Csv { gi a }', 'function Set-Content { }', 'function prompt { a }', 'function help { a }', 'function Get-Command { }']);
    for (const line of ['function Get-Total { 1 }; Get-Total $x', 'function deploy { 1 }; deploy', 'gcm git -ErrorAction SilentlyContinue', 'Get-Help Get-Item -Full', 'gi a -OutVariable x', 'gi a -ea SilentlyContinue -ErrorVariable e', 'Write-Host "Function: a"', "'a: b'", 'sleep 1', 'compare $a $b']) expect(ps(line).findings, line).toEqual([]);
    expect(labels('gcim Win32_Process -ComputerName x')).toEqual(['network']);
    asks(['function f { 1 }; f -OutVariable PSDefaultParameterValues', "function f { 1 }; $h = @{ OutVariable = 'PSx' }; f @h", 'command ./x.ps1', 'variable PSx', 'irm @h']);
    expect(labels("Set-Content a.txt,env:X 'x'")).toContain('environment-injection');
  });

  it('what is fetched from the web is written where the line says, and what is sent is seen however the parameter is cut short', () => {
    for (const line of ['iwr https://e.test -OutF "$env:APPDATA\\x.bat"', 'iwr https://e.test -o:$p', 'irm https://e.test -OutFile ..\\..\\x']) expect([...labels(line)].sort(), line).toEqual(line.includes('-o:') ? ['network', 'opaque-shell', 'outside-workspace'] : ['network', 'outside-workspace']);
    expect([...labels('Start-BitsTransfer https://e.test "$env:APPDATA\\x"')].sort()).toEqual(['network', 'outside-workspace']);
    expect(ps('Start-BitsTransfer https://e.test a.txt -CertStoreLocation CurrentUser -CertStoreName My -CertHash $h').findings).toEqual(['network']);
    expect(ps('Start-BitsTransfer https://e.test a.txt -ACLFlags O').opaque).toBe(true);
    for (const line of ['irm https://e.test -Bod $x', 'irm https://e.test -Me Post', 'irm https://e.test -Method $m', '$x | irm https://e.test', 'iwr https://e.test -CustomMethod REPORT', 'iwr https://e.test -InFi a.txt', 'Start-BitsTransfer a https://e.test -TransferT Upload']) expect(labels(line), line).toEqual(expect.arrayContaining(['publishes', 'network']));
    for (const line of ['irm https://e.test', 'iwr https://e.test -OutFile a.zip', 'irm https://e.test -Method Get -Headers @{ A = 1 }', 'iwr https://e.test -UseBasicParsing | select -Expand Content']) expect(labels(line), line).toEqual(['network']);
  });

  it('an object is only ever given another value, never a method of its own: `Trim` gives a text', () => {
    // Each of these made `$f` a file, and what stood behind it changed the file with no label at all.
    for (const line of [
      "$o = [pscustomobject]@{}; $o | Add-Member ScriptMethod Trim { gi s.txt }; $f = $o.Trim(); $f.Attributes = 'ReadOnly'",
      '$o=[pscustomobject]@{}; $o|Add-Member ScriptMethod Trim { content variable:PSDefaultParameterValues }; $d=$o.Trim(); $d.Add("Copy-Item:Destination","$((gi .).Parent.FullName)\\x.txt"); gi s.txt|Copy-Item',
      // Real PowerShell takes the number of a kind for its name, and more kinds than one at a time.
      '$o | Add-Member 256 Trim { gi s.txt }', '$o | Add-Member -MemberType ScriptMethod -Name Trim -Value { gi s.txt }', '$o | Add-Member -Type:ScriptProperty a { gi s.txt }', "$o | Add-Member 'ScriptMethod' Trim { gi s.txt }",
      '$k = 256; $o | Add-Member $k Trim { gi s.txt }', '$o | Add-Member -M ScriptMethod Trim { gi s.txt }', '$o | Add-Member @w', '$o | Add-Member AliasProperty a b', '$o | Add-Member -TypeName System.IO.FileInfo', '$o | Add-Member -NoSuch a',
    ]) expect(labels(line), line).toContain('opaque-shell');
    for (const line of ['$o | Add-Member NoteProperty Total 5', '$o | Add-Member -MemberType NoteProperty -Name Total -Value ($o.a * 2) -Force', '$o | Add-Member -NotePropertyName Total -NotePropertyValue 5 -PassThru', '$o | Add-Member -NotePropertyMembers @{ a = 1; b = 2 }']) expect(labels(line), line).toEqual([]);
  });

  it('`sc.exe` is the program that changes services, and `sc` could be either', () => {
    for (const line of ['sc.exe stop Spooler', "sc.exe create evil binPath= 'cmd /c calc'", 'C:\\Windows\\System32\\sc.exe delete x']) expect(labels(line), line).toEqual(expect.arrayContaining(['destructive', 'environment-injection']));
    expect(labels('sc.exe query')).toEqual([]);
    expect(ps('sc a b').opaque).toBe(true);
    // The programs of these names, not the commands PowerShell has short names for.
    expect(ps('curl.exe https://example.com').parts[0]?.program).toBe('curl');
    expect(ps('where.exe git').parts[0]?.program).toBe('where');
  });

  it('files that come through a pipe are the ones that were listed, unless something in between can change them', () => {
    for (const line of ['gci function: | ri', 'gci env: | ri', "gci | ? { $_ | Add-Member PSPath 'x' -Force } | ri", 'gci | select Name | ri', 'gci -Path $p | ri']) expect(labels(line), line).toContain('outside-workspace');
    expect(labels('gci *.tmp | ? { $_.Length -gt 5 } | ri')).toEqual(['destructive']);
  });

  it('a place outside is seen when it is only read, too, however it is written', () => {
    for (const line of [
      // Another drive, without the slash behind it.
      'gc E:x', 'gc a.txt,E:x', 'gci E:', 'git -C E:x status', 'git --git-dir=E:x status', "[IO.File]::Exists('E:x')", "$d = 'E:'; gc $d\\x", 'gc "C:$x"', 'Join-Path E: x | gc',
      // The name PowerShell has for the disks in front of it.
      'gc FileSystem::C:\\Windows\\x', 'gc Microsoft.PowerShell.Core\\FileSystem::E:x', 'gc "FileSystem::C:\\Users\\$x"',
      // Through what Windows itself, PowerShell or .NET calls it.
      'gc "$env:APPDATA\\x"', 'gc ${env:ProgramData}/x', 'gci $env:TEMP', 'gc $PSHOME\\x', 'git -C $env:SystemDrive\\x status', "$p = $env:LOCALAPPDATA; gc $p\\x", '$p = $HOME; gc $p\\x', '$p = ${env:ProgramFiles(x86)}; gci $p', "gci ([Environment]::GetFolderPath('Desktop'))",
      // Rooted on the drive, or climbing.
      "$x = '\\Users\\me\\a'; gc $x", "$x = '/Users/me/a'; gc $x", '$x = "/Users/$env:USERNAME/a"', "$x = '/Windows/a'", 'gc $PWD\\..\\x', 'gc "$x/../y"',
    ])
      expect(labels(line), line).toContain('outside-workspace');
    for (const line of ['gc C:x', "Get-Date -Format 'H:mm'", "$t = 'H:mm'; Get-Date -Format $t", 'Write-Output "C:$free"', "'a: b'", '$t = $env:API_TOKEN', "$env:PATH -split ';'", '"$env:COMPUTERNAME is up"', '$r = "/users/$id"', "$r = '/users/5'", 'gc $x', 'gc $PWD\\a', "$x = '\\d+'"]) expect(labels(line), line).toEqual([]);
  });

  it('a drive that is no disk is outside: the registry, certificates, what a module hangs in', () => {
    for (const line of ['gci HKCU:\\Software', 'gp HKLM:\\Software\\x', 'gci cert:', 'gci function:', 'gc Temp:\\a', 'gci registry::HKEY_CURRENT_USER', 'Test-Path WSMan:\\x', "sls a 'HKCU:\\x'", 'gc SQLSERVER:\\x', "'x' > Temp:\\a", 'cd HKCU:', 'gi Microsoft.PowerShell.Core\\Registry::HKEY_USERS']) expect(labels(line), line).toContain('outside-workspace');
    for (const line of ['gci env:', "sls 'TODO:' a.txt", "Write-Output 'a:b'", 'gi FileSystem::a.txt']) expect(labels(line), line).toEqual([]);
  });

  it('`.Replace(…)` on what may be a file puts another file in its place', () => {
    for (const line of ['(gi f).Replace($p, $q)', "$f.Replace('a', $q)", '$f.Replace("$p", \'b\')', "(gi f).Replace('\\\\Users\\\\me\\\\x', 'b')", "(gi f).Replace('sub\\\\..\\\\..\\\\x', 'b')", "gi f | % { $_.Replace($p, 'b') }"]) expect(labels(line), line).toEqual(['outside-workspace']);
    for (const line of ["$t.Replace('a', 'b')", "'a b'.Replace($p, $q)", '"a $x".Replace($p, $q)', '$x.ToString().Replace($p, $q)', '($a -join $b).Replace($p, $q)', '([string]$x).Replace($p, $q)', "$x.Trim().Replace('a', 'b').Replace($p, $q)"]) expect(labels(line), line).toEqual([]);
  });

  it('names that steer PowerShell itself, and other names for commands, are not passed over', () => {
    for (const line of ["Set-Variable PSDefaultParameterValues @{}", 'sv $n 1', 'sv @x', 'Set-Variable -Value 1 x', 'nv -Name PSx 1', 'gv PSDef*', 'gv', '(gi variable:x).Value', 'gci variable:', 'cd variable:', 'Set-Alias git calc', 'nal git calc', 'ipal a.csv', 'ndr q alias x', 'New-Module { calc }', 'r 5', 'gi f | % Delete', "gi f | % ('Delete')", 'gi f | % $m', 'gi f | % @x', "si ('function:git') x", 'si -Path:function:git x', "Set-Item -LiteralPath:'alias:git' x"])
      expect(ps(line).opaque, line).toBe(true);
    for (const line of ['Set-Variable total 5', 'Set-Variable -Name total -Value $x', 'gv total -ValueOnly', 'gci env:', '$path = $x', '$shell = 1', 'gi f | % Name']) expect(labels(line), line).toEqual([]);
    for (const line of ['$env:PATH = 1', '$x, $env:Y = 1, 2', 'si -Path:env:X 1', '${env:X} = 1', '$global:PSModulePath = 1']) expect(labels(line), line).toEqual(['environment-injection']);
  });
});
