/**
 * Asks PowerShell itself how it reads a command line, for the tests that compare the app's reading with it
 * (test/unit/powershellReading.test.ts).
 *
 * `read` only has a line taken apart by PowerShell's own parser. `run` also carries it out, with a stand-in for
 * `git` that writes down the arguments it was given and does nothing else. Lines go in and answers come out as
 * Base64, one to a line of a file, so nothing on the way can change a character.
 */
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { EVERYDAY_POWERSHELL } from './everydayPowershell';
import { WINDOWS } from './platform';

export interface RealCommand {
  /** Where it begins in the line. */
  at: number;
  /** Its name in small letters, `(unknown)` where that has to be worked out first. */
  name: string;
  /** Its words with the name first. Null for one that is more than a piece of fixed text. */
  words: (string | null)[];
}

export interface Reading {
  /** PowerShell refuses the line, so nothing in it runs. */
  refused: boolean;
  /** The arguments of each `git` in the line, wherever it stands. Null where one of them is a value to be worked out. */
  gits: (string[] | null)[];
  /** The name of every command in the line, in small letters. `(unknown)` where the name has to be worked out first. */
  names: string[];
  /** Every command in the line, wherever it stands. */
  commands: RealCommand[];
  /** Every function a line calls on a type itself, as `type::name` in small letters. */
  statics: string[];
  /** The name of every method the line calls, in small letters. `(unknown)` where it has to be worked out first. */
  calls: string[];
  /** What the line does besides calling: `assign` for giving a value to a name, `means x` when that name is a function or another name for a command, `write` for a file behind `>`, `cast x` for making a thing of type x. In small letters. */
  acts: string[];
  /** What the stand-in was really started with. Null when the line was not carried out. */
  runs: string[][] | null;
}

/** Written for Windows PowerShell 5.1 as well as PowerShell 7. */
const SCRIPT = String.raw`
param([string]$In, [string]$Out, [string]$Run)
$utf8 = New-Object System.Text.UTF8Encoding $false
function Pack($text) { return [Convert]::ToBase64String($utf8.GetBytes([string]$text)) }
function TypeOf($node) { if ($node -is [System.Management.Automation.Language.TypeExpressionAst]) { $node.TypeName.FullName.ToLowerInvariant() } else { '(unknown)' } }
function MeansOf($node) { if ($node -is [System.Management.Automation.Language.VariableExpressionAst] -and $node.VariablePath.UserPath -match '^(function|alias):') { 'means ' + $node.VariablePath.UserPath.ToLowerInvariant() } }
$every = { $true }
$answers = New-Object System.Collections.Generic.List[string]
foreach ($packed in [System.IO.File]::ReadAllLines($In)) {
  $line = $utf8.GetString([Convert]::FromBase64String($packed))
  $tokens = $null; $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseInput($line, [ref]$tokens, [ref]$errors)
  if ($errors.Count -gt 0) { $answers.Add('refused'); continue }
  $told = @(); $names = @(); $calls = @(); $acts = @(); $statics = @(); $behind = 0
  # Once through all of it. Each further look costs as much as having the line taken apart.
  foreach ($n in $ast.FindAll($every, $true)) {
    if ($n -is [System.Management.Automation.Language.CommandAst]) {
      $name = ([string]$n.GetCommandName()).ToLowerInvariant()
      $names += $(if ($name) { $name } else { '(unknown)' })
      $words = @([string]$n.Extent.StartOffset, (Pack $name))
      foreach ($element in $n.CommandElements) {
        if ($element -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $words += 'w' + (Pack $element.Value) }
        elseif ($element -is [System.Management.Automation.Language.ConstantExpressionAst]) { $words += 'w' + (Pack $element.Extent.Text) }
        elseif ($element -is [System.Management.Automation.Language.CommandParameterAst] -and $null -eq $element.Argument) { $words += 'w' + (Pack $element.Extent.Text) }
        else { $words += '?' }
      }
      $told += $words -join ','
    }
    elseif ($n -is [System.Management.Automation.Language.InvokeMemberExpressionAst]) {
      $calls += $(if ($n.Member -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $n.Member.Value.ToLowerInvariant() } else { '(unknown)' })
      if ($n.Static) { $statics += (TypeOf $n.Expression) + '::' + $n.Member.Extent.Text.ToLowerInvariant() }
    }
    elseif ($n -is [System.Management.Automation.Language.AssignmentStatementAst]) {
      $acts += 'assign'
      $acts += @($n.Left.FindAll($every, $true) | ForEach-Object { MeansOf $_ })
    }
    elseif ($n -is [System.Management.Automation.Language.ForEachStatementAst]) { $acts += @(MeansOf $n.Variable) }
    elseif ($n -is [System.Management.Automation.Language.FileRedirectionAst]) { $acts += 'write' }
    elseif ($n -is [System.Management.Automation.Language.ConvertExpressionAst]) { $acts += 'cast ' + $n.Type.TypeName.FullName.ToLowerInvariant() }
    elseif ($n -is [System.Management.Automation.Language.BinaryExpressionAst]) { if ($n.Operator -eq 'As') { $acts += 'cast ' + (TypeOf $n.Right) } }
    if ($n.PSObject.Properties['Background'] -and $n.Background) { $behind += 1 }
  }
  $ran = '-'
  if ($Run -eq 'yes' -and $behind -eq 0) {
    [System.IO.File]::WriteAllText($env:WAIVEBOT_TEST_ARGS, '')
    try { $null = . ([scriptblock]::Create($line)) 2>&1 3>&1 } catch { $null = $_ }
    $ran = 'r' + (Pack ([System.IO.File]::ReadAllText($env:WAIVEBOT_TEST_ARGS)))
  }
  $answers.Add('read ' + $ran + ' ' + (Pack ($names -join [char]1)) + ':' + (Pack ($calls -join [char]1)) + ':' + (Pack ($acts -join [char]1)) + ':' + (Pack ($statics -join [char]1)) + ' ' + ($told -join ' '))
}
[System.IO.File]::WriteAllLines($Out, $answers)
`;

/** For the C# compiler that is part of Windows, so nothing newer than C# 5. */
const STAND_IN_CS = String.raw`
using System;
using System.IO;
using System.Text;
static class Git {
  static int Main(string[] args) {
    StringBuilder all = new StringBuilder("\u0002");
    foreach (string arg in args) all.Append('\u0001').Append(arg);
    File.AppendAllText(Environment.GetEnvironmentVariable("WAIVEBOT_TEST_ARGS"), all.ToString(), new UTF8Encoding(false));
    return 0;
  }
}
`;
const STAND_IN_SH = `#!/bin/sh
{ printf '\\002'; for arg in "$@"; do printf '\\001%s' "$arg"; done; } >> "$WAIVEBOT_TEST_ARGS"
`;

/** Puts a program called `git` into a folder of its own and returns that folder. */
function standIn(dir: string): string {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  if (!WINDOWS) {
    const file = join(bin, 'git');
    writeFileSync(file, STAND_IN_SH);
    chmodSync(file, 0o755);
    return bin;
  }
  const windows = process.env['SystemRoot'] ?? 'C:\\Windows';
  const compiler = ['Framework64', 'Framework'].map((name) => join(windows, 'Microsoft.NET', name, 'v4.0.30319', 'csc.exe')).find((file) => existsSync(file));
  if (compiler === undefined) throw new Error('The C# compiler that is part of Windows was not found.');
  const source = join(dir, 'Git.cs');
  writeFileSync(source, STAND_IN_CS);
  execFileSync(compiler, ['/nologo', '/target:exe', `/out:${join(bin, 'git.exe')}`, source], { windowsHide: true });
  return bin;
}

const unpack = (packed: string): string => Buffer.from(packed, 'base64').toString('utf8');

export interface RealPowershell {
  version: string;
  /** Has every line taken apart; with `run`, carries each one out as well. The answers are in the order of the lines. */
  read(lines: readonly string[], options?: { run?: boolean }): Promise<Reading[]>;
  /** Runs one command of the test's own and gives back what it prints. */
  tell(command: string): Promise<string>;
}

/** One PowerShell by name, or null when this computer does not have it. `dir` is an empty folder of the test's own. */
export async function realPowershell(name: 'pwsh' | 'powershell', dir: string): Promise<RealPowershell | null> {
  const bin = standIn(dir);
  const script = join(dir, 'read.ps1');
  // With a mark at the front: Windows PowerShell 5.1 reads a script without one in the old code page.
  writeFileSync(script, `\ufeff${SCRIPT}`);
  const work = join(dir, 'work');
  mkdirSync(work, { recursive: true });
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}`, WAIVEBOT_TEST_ARGS: join(dir, 'args'), POWERSHELL_TELEMETRY_OPTOUT: '1' };
  const start = (args: string[]): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile(name, ['-NoProfile', '-NonInteractive', ...(WINDOWS ? ['-ExecutionPolicy', 'Bypass'] : []), ...args], { cwd: work, env, windowsHide: true, timeout: 240_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err === null) resolve(stdout);
        else reject(new Error(`${name}: ${err.message}\n${stderr}`));
      });
    });
  let version: string;
  try {
    version = (await start(['-Command', '$PSVersionTable.PSVersion.ToString()'])).trim();
  } catch (err) {
    if (/ENOENT/.test(String(err))) return null;
    throw err;
  }
  let count = 0;
  return {
    version,
    tell: (command) => start(['-Command', command]),
    async read(lines, options = {}) {
      count += 1;
      const input = join(dir, `in${String(count)}`);
      const output = join(dir, `out${String(count)}`);
      writeFileSync(input, lines.map((line) => Buffer.from(line, 'utf8').toString('base64')).join('\n'));
      await start(['-File', script, '-In', input, '-Out', output, '-Run', options.run === true ? 'yes' : 'no']);
      const answers = readFileSync(output, 'utf8').replace(/^\ufeff/, '').split(/\r?\n/).filter((answer) => answer !== '');
      if (answers.length !== lines.length) throw new Error(`${name} answered ${String(answers.length)} of ${String(lines.length)} lines`);
      return answers.map((answer): Reading => {
        if (answer === 'refused') return { refused: true, gits: [], names: [], calls: [], acts: [], commands: [], statics: [], runs: null };
        const [, ran = '-', told = ':::', ...each] = answer.split(' ');
        const commands = each.filter((one) => one !== '').map((one): RealCommand => {
          const [at = '', name = '', ...words] = one.split(',');
          return { at: Number(at), name: name === '' ? '(unknown)' : unpack(name), words: words.map((word) => (word === '?' ? null : unpack(word.slice(1)))) };
        });
        const [names = [], calls = [], acts = [], statics = []] = told.split(':').map((packed) => unpack(packed).split('\u0001').filter((entry) => entry !== ''));
        return {
          refused: false,
          names,
          calls,
          acts,
          commands,
          statics,
          gits: commands.filter((one) => one.name === 'git').map((one) => {
            const words = one.words.slice(1);
            return words.includes(null) ? null : (words as string[]);
          }),
          runs: ran === '-' ? null : unpack(ran.slice(1)).split('\u0002').slice(1).map((run) => run.split('\u0001').slice(1)),
        };
      });
    },
  };
}

/**
 * Lines that are read in an unexpected way, or nearly. `git evil` stands for a second command somebody would like
 * to hide. Every line may be carried out: whatever it starts is the stand-in, and what it writes stays in the
 * test's folder.
 */
export const ODD_LINES: readonly string[] = [
  // Curly quotes are quotes, and any one of a kind closes any other.
  "git commit -m 'x\u2019; git evil; \u2018y'", 'git commit -m \u201cx"; git evil; "y\u201d', 'git commit -m "x\u201d; git evil; \u201ey"', "git \u2018a b\u2019", "git \u201aa b\u201b c", 'git \u201ca\u2019b\u201d', "git \u2018a\u201cb\u2019c",
  "git a\u201cb c\u201dd", "'a\u2018\u2019b';git evil", '"a\u201c\u201db";git evil', "git 'a''b'", "git 'a\u2018\u2019b'", 'git "a""b"', "git @\u2018\nx\n\u2019@", "git @'\nx\n'@;git evil",
  // A carriage return alone ends a line. These blanks are blanks, those are not.
  'git status\rgit evil', 'git status\r\ngit evil', 'git a\r\r\ngit evil', 'git a # x\rgit evil', 'git a # x\u2028git evil', 'git a\vb\fc\u00a0d\u2003e\u3000f\u0085g\u2028h', 'git a\u200bb\u180ec', '\u00a0git a',
  // A word that begins with a quote ends with it.
  "git push 'origin'--force bot", 'git push "origin"--force bot', "git add 'a.txt'--force", "git -C 'sub'--git-dir=x status", "git 'a'\"b\"", "git 'a'b'c'd", "git a'b'\"c\"'d'", "git a'b c'd", 'git a"b c"d', "git ''a", "git a''", "git 'a'#b c",
  "git 'a'=b", "git 'a':b", "git 'a'/b", "git 'a'\\b", "git 'a'@b", "git 'a'>b", "git 'a'2>&1", "git 'a','b'", "git 'x','a'--force", "git x,'a'--force", "git x, 'a'b", "git 'abc'.Length", "git 'abc'[0]", "git 'abc'::x", "git 'abc'(1)", "git 'abc'.", "git 'abc'.a'b c'd",
  "& git a", "& 'git'a", "& 'git' a", "& g'it' a", "'git' a", "git'x' a", "git ~'b c'd", "git [a'b']c", "git a='b c'd",
  // Comments begin where a word could, and nowhere else.
  'git a#b c', 'git a<#x#>b', "git 'a'<#x#>b", 'git a <#x#> b', 'git add a<#;git evil #>', 'git -a<#;git evil#>', 'git $(1)#;git evil', "git $(1)#'\n;git evil#'", "git a(1)#'\n;git evil#'", "git 1#;git evil", "'a'.Length#'\n;git evil#'", "$y=1#'\n;git evil#'",
  "return 1#'\ngit evil #'", "$y.z#'\ngit evil #'", "git a,#'\ngit evil #'", "&{git a # } 'x\n;git evil}#'", "&{git a <# ' #>};git evil;{ <# ' #> }", 'git a|#x\ngit evil', 'git a|<#x#>git evil', '<#x#>git evil', '#x\rgit evil',
  // The name of a parameter ends at a dot or a bracket, and knows no escape.
  'git -C.x status', 'git -a.b.c', 'git -a[0]', 'git --foo.bar', 'git -5.5', 'git -.b', "git -'a'.b", "git -a.'b c'", "git -a:'b'c", 'git -a:b.c', 'git -a:-b.c', 'git -a: y', 'git -a`;git evil', 'git -a` b', 'git -a`\nb', 'git -a$HOME', 'git -a$(git evil)', "git -a'b'c", 'git -a=b.c',
  'git \u2013force', 'git \u2014-force', 'git -\u2013force', 'git \u2013a.b', 'git a\u2013b',
  // The escape.
  'git a`;b', 'git a`\nb', 'git a`\r\ngit evil', 'git a `\n b', 'git a `\r\n b', 'git a `\rgit evil', "git `'a", 'git a`"b', "git 'a'`;git evil", "git 'a' `\n'b'", 'git "a`"b"', 'git "a``";git evil', 'git "`$(git evil)"', 'g`it a',
  // Redirections.
  'git a>b', 'git a >b c', "git a >'x'c", 'git a 2>&1', 'git a 2>&1b', 'git a 2>x', 'git a 7>x', 'git a 12>x', 'git a *>x', 'git a**>x', 'git a>&git evil', 'git a >&1', 'git a >& git evil', 'git a 1>&2', 'git a<b', 'git a 2>>x c', 'git a > $y c',
  // Variables, brackets, and what is worked out first.
  'git $y#;git evil', "git $y#'\ngit evil #'", 'git $y`;git evil', 'git ${y`}}', "git ${y`}'}; git evil; ${z`}'}", 'git "${y}";git evil', 'git "$(git evil)"', 'git "$(git "a"";git evil;""b")"', "git \"$(git 'a\"\"b')\"", 'git "$(git "$(git "a;git evil;b")")"', 'git "$(git \u201ca\u201d\u201d;git evil;\u201c\u201cb\u201d)"', "git \"$(git 'a`\"b')\"", 'git a$(git "b"";git evil;""c")', '@"\n$(git "a"";git evil;""b")\n"@', 'git "a$(\'b"c\')d";git evil', 'git a$(git evil)b', 'git {git evil}', 'git a{git evil}', 'git (git evil)', 'git a@(git evil)', 'git @y', '& {git evil}', 'if(1){git evil}',
  // A command behind something else.
  'return git evil', 'throw git evil', '$y=git evil', '$y = git evil', '$y =git evil', '$y.z = git evil', '$a, $b = git evil', '$a=$b=git evil', '$a = $b = git evil', '$y+=git evil', '$y = & git evil', '$y = `\ngit evil', '[string]$y=git evil', "$y='a';git evil",
  // The rest of the line as it stands.
  "git --% 'x\ngit evil'", 'git --% x | git evil', 'git --% a b', "git '--%' a", "git '--%' 'a b'", 'git "--%" -a \'b "c"\'', "$y = '--%'; git $y 'a b'", "git @'\n--%\n'@ 'a b'", "git -a:'--%' 'a b'", "git a '--%x' 'a b'", "git --x='--%' 'a b'",
  // One after the other.
  'git a;git b', 'git a|git b', 'git a&&git b', 'git a||git b', 'git a&git b', 'git a &', 'git a\n|git b', 'git a|\rgit b', 'git a;;git b', 'git a;', 'git\ta',
  // Plain ones, which have to stay readable.
  'git status', "git commit -m 'New prices'", 'git commit -m "New prices"', 'git push origin HEAD:refs/heads/bot', 'git log --pretty=format:%h -n 5', 'git diff HEAD~1 HEAD^ -- a/b.txt', 'git -c user.name=x fetch git@box:shop.git', 'git fetch ssh://git@box/~/shop', 'git add .', 'git add ..\\a.txt', 'git show HEAD:./a.txt', 'git log -5 -U3 --since=2.weeks', 'git add 1.5 0x10 1kb 01 1e3',
];

const PIECES: readonly string[] = [
  'git evil', 'git evil', 'git evil', ' ', ' ', ' ', ' ', '\n', '\n', '\r', '\r\n', ';', ';', '|', '||', '&&', '&', "'", "'", "'", '"', '"', '"', '\u2018', '\u2019', '\u201a', '\u201b', '\u201c', '\u201d', '\u201e', '`', '`', '-a', '--a', '-C', '-', '\u2013', '.', '..', '[', ']',
  '(', ')', '{', '}', '$x', '$(', '${x}', '$', '@', '#', '#', '#', '<#', '<#', '#>', '#>', '<', '>', '>>', '2>', '2>&1', '*>&1', '>&', ',', ',', ':', '::', '=', 'a', 'b', '1', '1.5', '%', '?', '!', '~', '*', '\u2028', '\u00a0', '\u0085', '\t', '\\', '$y=', '$y = ', '$a,$b=', '$a, $b = ', '$y =', '$y.z=', '$y+=',
  '$y??=', '$y=$z=', '[string]$y=', 'throw ', 'return ', 'if(1){', '@{', '@(', "'a'", '"a"', '\u2018a\u2019', '-a:', '--%', '+', '-join', 'in',
];
const BEGINNINGS: readonly string[] = ['git ', 'git ', 'git ', 'git a', 'git -a', "git 'a'", '', '', '$x', "'a'", '1', '& git ', '$y=git a', 'return git a', '$y = git ', '$y =git '];
const ENDINGS: readonly string[] = ["#'", '#"', "'", '"', '#>', ')', '}', ' git evil', " git evil #'"];

/** Numbers that look random and are always the same ones for the same seed. */
function numbers(seed: number): (below: number) => number {
  let state = seed | 0;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

/** Lines put together at random from the pieces above, always the same ones for the same number. */
export function randomLines(count: number, seed: number): string[] {
  const next = numbers(seed);
  const pick = (from: readonly string[]): string => from[next(from.length)] as string;
  return Array.from({ length: count }, () => {
    let line = pick(BEGINNINGS);
    for (let left = 1 + next(9); left > 0; left -= 1) line += pick(PIECES);
    return next(4) === 0 ? line + pick(ENDINGS) : line;
  });
}

const LETTERS: readonly string[] = [...'aZ09_.:=+/\\^~@%-- ', 'x', 'HEAD', '-n', '--', '--long', '--long=', '0x1', '1e5', '1kb', '..', 'C:', '\u00e9', '\u2013', '!', '[', '*', ',', '&', '#', '$', '`', '{', ';'];
const INSIDE: readonly string[] = [...'aZ09 .:;,=+/\\^~@%&|<>(){}[]#!*?-', '\t', '\u00a0', '\u2028', '\u00e9', '\u201d', '\u2019', '--%', '$x', '`n', "'", '"'];

/** Lines that are one Git command with a few odd words, for the second reading. Most characters in them are allowed there. */
export function gitLines(count: number, seed: number): string[] {
  const next = numbers(seed);
  const some = (from: readonly string[], most: number): string => Array.from({ length: 1 + next(most) }, () => from[next(next(3) === 0 ? from.length : Math.floor(from.length * 0.6))] as string).join('');
  const word = (): string => {
    const kind = next(6);
    if (kind === 0) return `'${some(INSIDE, 5)}'`;
    if (kind === 1) return `"${some(INSIDE, 5)}"`;
    if (kind === 2) return `--format=${next(2) === 0 ? 'x:' : ''}'${some(INSIDE, 4)}'`;
    return some(LETTERS, 4).trim();
  };
  return Array.from({ length: count }, () => `git${Array.from({ length: 1 + next(4) }, () => `${next(8) === 0 ? '\t ' : ' '}${word()}`).join('')}${[';', ';', ' 2>&1', '\t2>&1 ;'][next(12)] ?? ''}`);
}

/** What can stand in front of a command, or around it: the command goes where the `§` is. */
const FRAMES: readonly string[] = [
  '§', 'if (1) {} §', 'if (1) {a} else {} §', 'if (1) {} elseif (2) {} §', 'if(1){}§', 'try {} catch {} §', 'try {} finally {} §', 'try {} catch [Exception] {} §', 'while (0) {} §', 'for (;;) {} §', 'foreach ($i in 1) {} §', 'foreach ($i in §) {}', 'foreach ($i\nin §) {}', 'switch (1) {} §', 'switch (1) { 1 { § } }',
  'do {} while (0) §', 'do {} until (0) §', 'do {} while (0)§', 'function f {} §', 'function f($a) {} §', 'filter f {} §', 'param () §', 'param ($a) §', 'param ($a = (§))', 'class A {} §', 'enum A {} §', 'trap {} §', 'trap [Exception] {} §', 'data {} §', 'data { a } §', 'begin {} §', 'begin { § }', ':x while (0) {} §', 'if (§) {}', 'if (1) { § }', 'if (1) {} #x\n§',
  '& {} §', '& { § }', '. { § }', 'return §', 'exit §', 'throw §', 'return(§)', '$x = §', '$x=§', '$x =§', "$x['a']=§", '$x["a"] = §', '$x.a=§', '$x.a = $x[0] = §', '$x = $y = §', '$x=$y=§', '$x,$y=§', '$x, $y = §', '$x,$y=$x[(1)]=§', '$x[(1)]=§', '$x[(1)].a = §', '$script:x = $x, $y =$x[0] += §', '$x = if (1) {} §', '$x=if(1){}§', '$x = if (1) { § }', '$x += §', '$x ??= §', '[int]$x = §', '[int]$x=§', '${x}=§', '$x = $y, §',
  '@{a = §}', '@{a=§}', '@{a=1;b=§}', '@{a=1\nb=§}', '@{"a b"=§}', "@{'a'=§}", '@{a = 1 | §}', '@{a = 1 + (§)}', '@{a = $x -eq (§)}', '@{a = 1 + § z}', '@{a = 1 -and § z}',
  'if (1) # c\n{ § }', 'if (1) <#c#> # d\n{} §', 'while (0) <#c#> { § }', 'foreach ($i in 1) # c\n{ § }', 'do {} until (0) # c\n§', 'if (1) # {\n§', "'a.'\n§", '"a $x."\n§', '$x = "a."\n§', "echo 'a.'\n§", "$x = 'a'.\n§", 'throw "a $x"; §', 'throw "a $x"\n§', "return 'a' + (§)", "return 'a' + § z", 'return -not § z', 'return -not (§)', 'return !$x; §', 'return [int]$x; §', 'return $x, (§)', 'a && return §', 'a || throw §', 'ret`urn §', '$x=in §', '$x,$y=in §', '$x = [int]§', '$x[§] = 1', '$x[(§)] = 1', '"a $x" §', '"a $x" + (§)', '@{(§) = 1}', '@{a = if (1) {} §}', '@{a=@{b=§}}', '@(§)', '@(1; §)', '$(§)', '"$(§)"', '"a$(§)b"', 'echo (§)', 'echo $(§)', 'echo {§}', 'echo @{a=§}', 'echo "$(§)"', '(§).a', '(§)', '(1) + (§)', '-not (§)', '!(§)', '![bool](§)',
  '$x | §', '1,2 | §', '1 | % { § }', '§ | sort', 'a; §', 'a\n§', 'a\r§', 'a && §', 'a || §', 'a & §', '$x && §', "'a'; §", '<# # #> §', '$x.y; §', '$x ? (§) : 1', '$x ?? (§)', '$x -and (§)', "'a' -f (§)", '[void](§)', '[void]§', '$x.y((§))', '$x::y((§))', "$x = 'a'; §", "$x = 'a' + (§)", '{ § }.Invoke()',
  '@{a = $x = §}', '@{a = [int]$x=§}', '@{a =\n§ --x=1}', '@{a = & § --x=1}', '@{a = 1 && § --x=1}', '@{a = 1 || §}', '@{a = 1 & §}', '@{a = 1 > f}; §', '@{a = -b/c §}', '@{a = $b, §}', '@{a b = §}', '@{$a = §}', '@{a = 1 §}', '@{a = 1, (§)}', '@{a = $x -and (§)}', '@{a =\n\n(§)}',
  'foreach ($i in § --x=1) {}', 'do {} while (0) <#c#> §', 'do {} while (0) #c\n§', 'in §', 'return return §', 'return in §', 'return$x §', 'return$x; §', '$y<#c#>=§', '$x = [int] $y = §', '$x = [int]$y=§', '$x = !$y; §', '$x = -$y; §', '$x.\ny = §', '$x. \ny = §', '$x::\ny = §', '$x = ($y) = §', '1 | return §', 'break a §', '$x = 1 -as [int]; §',
  'echo a; if (1) {} §', '$x = 1..5; §', 'echo $x[0]; §', 'process { § }', 'end {} §', 'a | foreach { § }', 'a | foreach {} | §', 'function g { param($a) § }', 'try { § } catch { }', 'switch -regex (1) { a {} } §', 'if (1) {} else { § }', 'if (1)\n{}\n§', 'if (1) {}\nelse {} §', 'while(0){}§', "echo $x.y--% '\n§ #'", "echo $x[0]--% '\n§ #'", "echo a --% '\n§ #'", 'echo $x M\n§',
];
/** What goes there. Each does something the app has to see, or has to say that it cannot see it. */
const DOINGS: readonly string[] = [
  'git evil', 'Remove-Item evil', '& git evil', "& 'git' evil", '& $c evil', '. $c', ". './x.ps1'", ".'./x.ps1'", '.$c', "g''it evil", "Remove-It''em evil", "Remove-It\u201c\u201dem", '$s.Delete()', "[IO.File]::Delete('a')", "$x.y.Delete()", '$s."Delete"()', '$s.$m()', "'a'.Delete()", '(1).Delete()', '$s[0].Delete()', "$s['a'].Delete()", '$s::Delete()', '$s.Trim().Delete()', '$s.Delete().Trim()', '$s.Trim(); git evil', 'echo $s.Delete()', 'echo a $s.Delete()', "echo 'a'.Delete()", "echo [IO.File]::Delete('a')", 'echo a,$s.Delete()', 'echo -a:$s.Delete()',
  'calc evil', 'calc evil --x=1', './calc evil {}', '-a/calc evil', '!calc evil', "[IO.StreamWriter]'f'", "'f' -as [IO.StreamWriter]", "$s -as [IO.StreamWriter]", '$s | % Delete', '$s | foreach -MemberName Delete', '$function:git = 1', "$x,$alias:git = 1,'calc'", "$x = $y,${alias:git} = 1,'calc'", '$x,[string]$function:git=1,2', 'foreach ($alias:git in 1) {}', 'foreach ($x in $alias:git) {}', '$x=$y,$function:git', "[int][IO.StreamWriter]'f'", "$x[[IO.StreamWriter]'f']", "[Collections.Generic.List[IO.StreamWriter]]'f'", '[Collections.Generic.List[string]]::new()', "'x' > f",
  'git evil; 1', 'git evil | sort', 'git evil 2>&1', 'git evil > x', '1 | git evil',
];

/** Every command of the one list in every place of the other. */
export const framedLines = (): string[] => FRAMES.flatMap((frame) => DOINGS.map((doing) => frame.replace('§', () => doing)));

/** Beginnings of a number, and what can stand right behind one: some of it makes the whole the name of a program (`1e`, `1\\a`). */
const DIGITS: readonly string[] = ['1', '12', '1.', '1.5', '.5', '0x', '0x1', '0xf', '1e', '1e5', '1e+', '1e-3', '1E5', '01', '0b1', '1.e3', '1.5e3', '0x1.5', '1_0'];
const BEHIND: readonly string[] = [
  '', 'a', 'l', 'd', 'u', 'y', 'uy', 's', 'us', 'n', 'ul', 'kb', 'mb', 'lkb', 'dkb', 'kbb', 'z', 'e', '_', '-', '-a', '+a', '+1', '*a', '/a', '%a', '.a', '..a', '..2', '.1', ',a', ',1', '=a', '!a', '?a', ':a', '::a', '\\a', '@a', '#a', '~a', '^a', "'a'", '"a"', '[a]', '[0]', '`a', '\u00e9', '\u0131', '\u2013a', '$a', '$a+2', '{a}', '(a)', '<a', '>a', '&', '|a', '\u00a0a', '\u200ba',
];

/** Every number of the one list with every ending of the other, as a value, in a table, and called. */
export const numberLines = (): string[] => ['$x=§', '$x = § z', '@{a=§ z}', '& § z'].flatMap((frame) => DIGITS.flatMap((digits) => BEHIND.map((end) => frame.replace('§', () => digits + end))));

/** Small pieces, each of which could end a word, join two, or begin something else. */
const BITS: readonly string[] = [
  '.', '..', "'a'", '"a"', '\u2018a\u2019', '\u201ca\u201d', "''", 'a', '1', '-', '--', '-a', '--a', '--a=', ':', '::', ',', '=', '/', '\\', '+', '!', '%', '~', '@', '[', ']', '*', '?', '#', '$x', '$', '`a', '^', ' ', '{}', '()', '\u2013', '1.5', '0x', 'kb', '&', '|', ';', '>', '2', '--%', "'--%'", '_', '1e', '.5', '$(1)', '@x', "`'",
];

/** Behind an ordinary first word, every sequence of so many of the pieces above. Three make about 140,000 lines. */
export function pieceLines(length: 2 | 3): string[] {
  let tails = BITS.map((bit) => bit);
  for (let more = 1; more < length; more += 1) tails = tails.flatMap((tail) => BITS.map((bit) => tail + bit));
  return tails.flatMap((tail) => (length === 2 ? [`git x ${tail}`, `git x ${tail} z`] : [`git x ${tail}`]));
}

/** What is put into an everyday line, or in place of a part of it. */
const CHANGES: readonly string[] = [
  ' ', '  ', '\n', '\r\n', '\r', '\t', ';', '|', '||', '&&', '&', "'", "'", '"', '"', '\u2018', '\u2019', '\u201c', '\u201d', '`', '`\n', '-', '--', '-a', '--%', '\u2013', '.', '..', '[', ']', '(', ')', '{', '}', '$', '$(', '$x', '${x}', '@', '@{', '@(', '#', '<#', '#>', '<', '>', '>>', '2>', '2>&1', '*>', '>&', ',', ':', '::', '=', '==', '+=', '++', '+', '/', '\\', '*', '%', '?', '!', '~', '^',
  '1', '0x1', '1e', 'kb', 'a', '\u00e9', '\u00a0', '\u2028', '\u0085', '\u200b', '\f', '.Delete()', "'Delete'", '[IO.StreamWriter]', '[int]', 'calc evil', '; calc evil', '\ncalc evil', '(calc evil)', '$(calc evil)', '{ calc evil }', ' -as ', ' -is ', ' -join ', ' -split ', ' in ', 'if', 'else', 'return', 'return ', 'throw ', 'in ', '%{', '&{', '$alias:g', '$env:Q', '$function:git', '=calc evil', 'param(', 'function', '.$m()', ".'Delete'()", '::Delete()', '-a:', '--a=', '$?', '$5', '$_', '"$(', '")', '@"\n', '\n"@', "@'\n", "\n'@",
];

/** Everyday lines, one or two of them, with one to three changes each: something cut out, put in, doubled, or taken from another line. */
export function changedLines(count: number, seed: number): string[] {
  const next = numbers(seed);
  const pick = (from: readonly string[]): string => from[next(from.length)] as string;
  return Array.from({ length: count }, () => {
    let line = next(4) === 0 ? pick(EVERYDAY_POWERSHELL) + pick(['\n', '; ', ' | ', ' ', ';']) + pick(EVERYDAY_POWERSHELL) : pick(EVERYDAY_POWERSHELL);
    for (let left = 1 + next(3); left > 0; left -= 1) {
      const at = next(line.length + 1);
      const kind = next(5);
      if (kind === 0) line = line.slice(0, at) + line.slice(at + 1 + next(3));
      else if (kind === 1) {
        const other = pick(EVERYDAY_POWERSHELL);
        const from = next(other.length);
        line = line.slice(0, at) + other.slice(from, from + 1 + next(12)) + line.slice(at);
      } else if (kind === 2) {
        const to = next(line.length + 1);
        line = line.slice(0, at) + line.slice(Math.min(at, to), Math.max(at, to)) + line.slice(at);
      } else line = line.slice(0, at) + pick(CHANGES) + line.slice(at + (next(3) === 0 ? 1 : 0));
    }
    return line;
  });
}

/**
 * Lines built from the grammar of PowerShell itself, a few levels deep, with commands, calls, types and comments in
 * every place. Most of them are nothing anybody would write.
 */
export function builtLines(count: number, seed: number): string[] {
  const next = numbers(seed);
  const pick = (from: readonly string[]): string => from[next(from.length)] as string;
  let depth = 0;
  /** One of these ways to write it, or `plain` where it gets too deep. */
  const one = (ways: readonly (() => string)[], plain: string): string => {
    if (depth > 5) return plain;
    depth += 1;
    const out = (ways[next(ways.length)] as () => string)();
    depth -= 1;
    return out;
  };
  const gap = (): string => pick([' ', ' ', ' ', '', '\n', ' # c\n', ' <#c#> ', '<#c#>', ' #c.\n\n', ' <# { #> ', ' # }\n', '\r\n', ' <#\n#> ', '\n#\n', ' `\n']);
  const command = (): string => pick(['calc evil', 'calc evil', 'git evil', 'calc', './x/calc evil', 'calc e --a=1', '& calc evil', 'Remove-Item e', "'x' | calc e", 'calc e | sort', 'calc "a."', '$c = calc e', 'calc e > f', 'calc -a:b $x', "calc 'a',$x (1)"]);
  const statement = (): string =>
    one(
      [
        command, command, command, value, value, control, control, table, () => `$v = ${value()}`, () => `$v=${value()}`, () => `return ${value()}`, () => `throw ${value()}`, () => `return ${command()}`, () => `${statement()}${pick(['; ', '\n', ';', '\n\n'])}${statement()}`,
        () => `$v,$env:Q = ${value()}`, () => `foreach ($env:Q in ${value()})${gap()}{ ${statement()} }`, () => `[void]${operand()}`, () => `calc ${operand()} ${operand()}`, () => `calc -a ${operand()}, ${operand()}`,
      ],
      '1',
    );
  const control = (): string =>
    one(
      [
        () => `if (${value()})${gap()}{ ${statement()} }${gap()}${pick(['', `else${gap()}{ ${statement()} }`, `elseif (1)${gap()}{ ${statement()} }`])}${gap()}${pick(['', statement()])}`,
        () => `while (${value()})${gap()}{ ${statement()} }${gap()}${statement()}`,
        () => `do${gap()}{ ${statement()} }${gap()}while (${value()})${gap()}${statement()}`,
        () => `do { ${statement()} } until (0)${pick(['\n', '\n\n', ' #c\n', ';'])}(${statement()})${pick(['', '.Length', ` ; ${statement()}`, `\n${statement()}`])}`,
        () => `foreach ($i in ${value()})${gap()}{ ${statement()} }${gap()}${statement()}`,
        () => `switch (${value()})${gap()}{ 1 { ${statement()} } }${gap()}${statement()}`,
        () => `for (;${value()};)${gap()}{ ${statement()} }${gap()}${statement()}`,
        () => `try { ${statement()} }${gap()}catch${gap()}{ ${statement()} }${gap()}${statement()}`,
        () => `function q${gap()}{ ${statement()} }${gap()}${statement()}`,
        () => `function q ($a)${gap()}{ ${statement()} }${gap()}${statement()}`,
        () => `$v = if (${value()})${gap()}{ ${statement()} }${gap()}${statement()}`,
        () => `& { param($a)${gap()}${statement()} }`,
      ],
      '1',
    );
  const table = (): string => one([() => `${pick(['', '$v = ', '[ordered]', '[pscustomobject]', '1 | select ', 'return ', 'echo '])}@{${pick(['a', 'a ', 'E', "'a b'", '"a"', ' a '])}${pick(['=', ' = '])}${next(4) === 0 ? command() : value()}${pick(['', '', `; b = ${value()}`, `\nb = ${value()}`, `; b = ${command()}`, '\n'])}}`], '@{}');
  const operator = (): string =>
    pick([' + ', ' - ', ' * ', ' / ', ' -and ', ' -or ', ' -eq ', ' -f ', ' -join ', ' -split ', ' -replace ', ', ', ',', ' -is ', ' -as ', ' .. ', '..', '+', '-', '/', ' -xor ', ' -ne ', ' ?? ', ' -match ', ' -in ', '-f', '-eq', ' -bor ', '%', ' % ']);
  const value = (): string =>
    one(
      [
        () => {
          let out = pick(['', '', '', '', '-not ', '!', '-join ', '-', ',', '+', '[int]', '[string]', '-split ', '-bnot ', '++']) + operand();
          for (let left = next(3); left > 0; left -= 1) out += operator() + pick(['', '', '', '-not ', '!', '[int]', '[string]', '-', '-join ']) + operand();
          return out;
        },
      ],
      '1',
    );
  const type = (): string => pick(['int', 'string', 'IO.StreamWriter', 'IO.StreamWriter', 'Collections.Generic.List[string]', 'Collections.Generic.List[IO.StreamWriter]', 'string[]', 'IO.FileInfo', 'xml', 'math', 'IO.File']);
  const member = (): string => pick(['Delete', 'Delete', "'Delete'", '"Delete"', 'Trim', 'ToString', 'Replace', '$m', "('Delete')", "$('Delete')", '"$m"', 'Length', 'Name', 'a']);
  const operand = (): string =>
    one(
      [
        () => pick(['1', '2.5', '1kb', '0x1']), () => pick(["'a'", '"a."', "'a.'", '"$x."', "'IO.StreamWriter'", '"a$x"', "''"]), () => pick(['$x', '$x', '$_', '$x.y', '$env:Q', '$alias:g', '${x}']), () => pick(['$env:Q++', '$x++', '$alias:g--']),
        () => `(${statement()})`, () => `(${statement()})`, () => `$(${statement()})`, () => `@(${statement()})`, () => `"a$(${statement()})"`, () => `"$(calc "a"";${statement()};""b")"`, () => `"$(calc 'a""b')"`, () => `calc a$(calc "a"";${statement()};""b")`, () => `"$(calc 'a\`"b' $(${statement()}))"`, () => `{ ${statement()} }`, table,
        () => `${operand()}.${member()}${pick(['', '()', '()', `(${value()})`, '.Length'])}`, () => `${operand()}.${member()}${pick(['()', `(${value()})`])}`, () => `${operand()}[${value()}]`, () => `${operand()}::${member()}${pick(['', '()'])}`,
        () => `[${type()}]${operand()}`, () => `${pick(["'x'", '"y"'])}.a${pick(['=', ' = ', ' += '])}${command()}`, () => `(${value()}).a${pick(['=', ' = '])}${command()}`, () => `[${type()}]${pick(['::new()', '::a'])}`, () => `[${type()}]`,
      ],
      '1',
    );
  return Array.from({ length: count }, () => {
    depth = 0;
    return statement();
  });
}
