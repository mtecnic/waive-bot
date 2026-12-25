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
      "'x'.a=../bin/calc", "git push 'origin'--force", "git log a'b c'd", 'git log a`;calc', 'git log a`tb', 'git log $x=', 'git log $x..', "git log .$x", 'git log a#b', "git log 'a'#b", "git log $(1)#'\n; calc #'", 'git log a>b', 'git log>b', 'git log 7>b', 'echo $x$y', '$x.y(1)#z',
      // Another character for a quote, a blank, a dash or the end of a line.
      "git log 'x\u2019; calc; \u2018y'", 'git log "x\u201d; calc; \u201ey"', 'git log \u201cx\u201d', 'git log\u00a0x', 'git status\rcalc', "git status # x\rcalc", 'git status # x\u2028calc', 'git status # x\u0085calc', 'git push \u2013force', "'a\rb'",
      // A block, and something behind it on the same line or in front of the next one.
      'if (1) {} calc', 'if (1) {} ../bin/calc', '&{ls} calc', 'do {} while (0) calc', '$x = if (1) {} calc', 'if (1)\n',
      // Numbers that are the names of programs, and signs in front of a program.
      '!0x1/calc', '!1/calc', '1e', '1kbb', '1\\calc', '-a/calc', '!calc', '1u',
      // Giving a new meaning to something.
      "$function:git = 'x'", "$alias:git = 'x'", "$x,$alias:git = 1,'x'", 'foreach ($alias:git in 1) {}', '++$alias:git', '$alias:git++', '$PSDefaultParameterValues = @{}', "$PSDefaultParameterValues.Add('a:b', 1)", "$PSDefaultParameterValues['a:b'] = 1", '$ExecutionContext.InvokeCommand', '$PSNativeCommandArgumentPassing = 1', '$HOME = 1', '$_ = 1', '$variable:x = 1', '${function:git} = 1', "${a`}b} = 1",
      // Forms of the language that are rare, and each of which runs something in its own way.
      'trap { calc }', 'class A { A() { calc } }', 'enum A { b }', 'data { calc }', 'filter f { calc }', 'begin { calc }', 'param($x)', 'using module x', ':a while (1) { }', 'workflow w { }', 'switch -File f { a { } }', 'function f { process { calc } }', '. ./x.ps1', ". { calc }", '& $x', '& (gcm git)', '&', 'git --% x', "git log --% 'x", 'calc <x', 'calc >&2', 'calc 1>&2', 'calc &', '| calc', 'return return calc', 'a && return calc', 'a || throw calc', 'break a', '1 | return',
      '[ValidateScript({ calc })]$x = 1', 'function f([ValidateScript({ calc })]$x) { }', '#requires -Module x\r', "@'\nx\n '@", '@"\nx"@', '"', "'", '(', '{', '$(', '@{', '[', '<#', '"$(', '$x[', 'a |', 'a &&', '$x =', '`',
    ])
      if (read(line) !== null) wrong.push(line);
    expect(wrong).toEqual([]);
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
    const times = (piece: string): string => piece.repeat(Math.ceil(100_000 / piece.length));
    const lines = [
      ...['[', '(', '{', '$(', '@{a=', "'", '"', '\u201c', '`\n', '<#', '<##>', '#', ' ', '\n', '1,', '1+', '-', '-not ', '!', 'a;', 'a|', '[int]', '$x=', '$x ', '1.', 'if(1){};', 'a ', 'a,', '-a:', '2>&1 '].map(times),
      `${times('[')}]::`, `if (1)${times(' ')}{}`, `'x'${times(' ')}y`, `$x${times('.a')}`, `$x${times('[0]')}`, `"${times('$x')}"`, `@'\n${times("\n'")}`, `echo ${times("('a'+'b') ")}`, `function f(${times('$a,')}$b){}`, `function f([Parameter(${times('a, ')})]$b){}`, `git ${times('a ')}`,
    ];
    for (const line of lines) {
      const from = performance.now();
      ps(line);
      expect(performance.now() - from, `${line.slice(0, 20)} … (${String(line.length)} characters)`).toBeLessThan(5000);
    }
    expect(commands(`git ${times('a ')}`)?.[0]).toHaveLength(50_001);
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
    for (const line of ['Set-Content $p x', 'Set-Content @h', 'Set-Content ($a + $b) x', 'Copy-Item -Destination $p a', 'Copy-Item -Dest:$p a', "Set-Content (Join-Path $a 'b') x", '$o | Set-Content', "'x' | si -Value 'y'", '$x > $p', "'x' > \"$p\"", 'gci *.a | Rename-Item -NewName { $_.Name }']) expect(labels(line), line).toEqual(['outside-workspace']);
    for (const line of ['$x | Remove-Item', 'gci $p | ri', "'a' | ri", 'gci C:\\elsewhere | ri', 'gci | % { $_ } | ri']) expect(labels(line), line).toEqual(expect.arrayContaining(['destructive', 'outside-workspace']));
    for (const line of ['gci build | Remove-Item', 'gci *.tmp | ? Length -gt 5 | sort Name | Remove-Item']) expect(labels(line), line).toEqual(['destructive']);
    // The other file is a place like any other, and the first one is not.
    expect(labels('Copy-Item -Destination a -Path b')).toEqual([]);
    expect(labels("git status > 'C:\\elsewhere\\f'")).toEqual(['outside-workspace']);
  });

  it('`.Replace(…)` on what may be a file puts another file in its place', () => {
    for (const line of ['(gi f).Replace($p, $q)', "$f.Replace('a', $q)", '$f.Replace("$p", \'b\')', "gi f | % { $_.Replace($p, 'b') }"]) expect(labels(line), line).toEqual(['outside-workspace']);
    for (const line of ["$t.Replace('a', 'b')", "'a b'.Replace($p, $q)", '"a $x".Replace($p, $q)', '$x.ToString().Replace($p, $q)', '($a -join $b).Replace($p, $q)', '([string]$x).Replace($p, $q)', "$x.Trim().Replace('a', 'b').Replace($p, $q)"]) expect(labels(line), line).toEqual([]);
  });

  it('names that steer PowerShell itself, and other names for commands, are not passed over', () => {
    for (const line of ["Set-Variable PSDefaultParameterValues @{}", 'sv $n 1', 'sv @x', 'Set-Variable -Value 1 x', 'nv -Name PSx 1', 'gv PSDef*', 'gv', '(gi variable:x).Value', 'gci variable:', 'cd variable:', 'Set-Alias git calc', 'nal git calc', 'ipal a.csv', 'ndr q alias x', 'New-Module { calc }', 'r 5', 'gi f | % Delete', "gi f | % ('Delete')", 'gi f | % $m', 'gi f | % @x', "si ('function:git') x", 'si -Path:function:git x', "Set-Item -LiteralPath:'alias:git' x"])
      expect(ps(line).opaque, line).toBe(true);
    for (const line of ['Set-Variable total 5', 'Set-Variable -Name total -Value $x', 'gv total -ValueOnly', 'gci env:', '$path = $x', '$shell = 1', 'gi f | % Name', 'gci function:']) expect(labels(line), line).toEqual([]);
    for (const line of ['$env:PATH = 1', '$x, $env:Y = 1, 2', 'si -Path:env:X 1', '${env:X} = 1', '$global:PSModulePath = 1']) expect(labels(line), line).toEqual(['environment-injection']);
  });
});
