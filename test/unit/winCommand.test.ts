import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { spawnBounded } from '../../src/agent-host/sandbox/proc';
import { CMD_SWITCHES, cmdCommandLine, cmdExePath, CmdLineError, findWindowsProgram, MAX_CMD_LINE_CHARS, quoteCmdArg, resolveSpawn } from '../../src/agent-host/sandbox/winCommand';
import type { SpawnLookup } from '../../src/agent-host/sandbox/winCommand';
import { planTreeKill } from '../../src/agent-host/sandbox/winTree';
import { makeTempDir, removeTempDirAsync, WINDOWS } from '../fixtures/platform';

/** A made-up Windows disk: the files that exist, compared without case as Windows does. */
function disk(files: string[], over: Partial<SpawnLookup> = {}): SpawnLookup {
  const have = new Set(files.map((f) => f.toLowerCase()));
  return {
    path: 'C:\\Windows\\System32;C:\\Program Files\\nodejs;relative\\bin;;C:\\Users\\Test User\\AppData\\Roaming\\npm',
    pathExt: '.COM;.EXE;.BAT;.CMD',
    comSpec: 'C:\\Windows\\System32\\cmd.exe',
    systemRoot: 'C:\\Windows',
    isFile: (p) => have.has(p.toLowerCase()),
    ...over,
  };
}

const NPM = 'C:\\Users\\Test User\\AppData\\Roaming\\npm';
const NODEJS = 'C:\\Program Files\\nodejs';

/**
 * What cmd.exe makes of a command line, as far as it matters here: which characters it would read as its own
 * (outside quotes) and which `%NAME%` it would replace. A model of the documented rules, not cmd itself; the
 * real thing is asked on Windows in the last group of this file.
 */
function cmdReads(line: string): { special: string[]; variables: string[]; text: string } {
  // Phase 1: percent expansion over the whole line, quotes or not. `%%` is not special on a command line.
  const variables: string[] = [];
  let expanded = '';
  for (let i = 0; i < line.length; ) {
    if (line[i] !== '%') {
      expanded += line[i];
      i += 1;
      continue;
    }
    const end = line.indexOf('%', i + 1);
    const name = end === -1 ? '' : line.slice(i + 1, end);
    if (end === -1 || name === '') {
      // No name: the percent sign stays and the reading goes on after it.
      expanded += '%';
      i += 1;
    } else if (name === 'cd:~,') {
      i = end + 1; // The current folder, cut to nothing.
    } else {
      variables.push(name);
      expanded += `<${name}>`;
      i = end + 1;
    }
  }
  // Phase 2: outside quotes these are cmd's own.
  const special: string[] = [];
  let quoted = false;
  for (const ch of expanded) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && /[&|<>^()\n\r]/.test(ch)) special.push(ch);
  }
  if (quoted) special.push('unbalanced quote');
  return { special, variables, text: expanded };
}

/** How the program at the end (Microsoft's C runtime, which Node uses) splits a command line into arguments. */
function crtArgs(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === ' ' || line[i] === '\t') i += 1;
    if (i >= line.length) break;
    let arg = '';
    let quoted = false;
    for (; i < line.length; i += 1) {
      const ch = line[i] as string;
      if (ch === '\\') {
        let n = 0;
        while (line[i + n] === '\\') n += 1;
        if (line[i + n] === '"') {
          arg += '\\'.repeat(Math.floor(n / 2));
          i += n - 1;
          if (n % 2 === 1) {
            arg += '"';
            i += 1;
          }
        } else {
          arg += '\\'.repeat(n);
          i += n - 1;
        }
      } else if (ch === '"') {
        if (quoted && line[i + 1] === '"') {
          arg += '"';
          i += 1;
        } else quoted = !quoted;
      } else if ((ch === ' ' || ch === '\t') && !quoted) break;
      else arg += ch;
    }
    out.push(arg);
  }
  return out;
}

/** Every argument worth worrying about. The same list is sent through a real .cmd file on Windows below. */
const AWKWARD: readonly string[] = [
  'plain',
  '--flag',
  '-p',
  '',
  'two words',
  ' leading and trailing ',
  'tab\there',
  '--name=value',
  '--name=two words',
  'a,b;c',
  'C:\\Users\\Test User\\file.txt',
  'C:\\folder\\',
  'C:\\folder with space\\',
  'ends\\\\',
  'say "hi"',
  '"',
  '""',
  'a\\"b',
  'a\\\\"b',
  'ends with quote"',
  '"& whoami',
  '" & whoami & "',
  'a & b',
  'a&&b',
  'a | more',
  'a || b',
  '> out.txt',
  '< in.txt',
  '2>&1',
  '(brackets)',
  'caret ^ here',
  '^',
  '^"',
  'a^&b',
  '%PATH%',
  '%USERPROFILE%\\x',
  '100%',
  '%',
  '%%',
  '%1 %* %~dp0',
  '"%PATH%"',
  '%cd:~,%',
  '!PATH!',
  'wow!',
  '^!x^!',
  "it's",
  '`backtick`',
  '$HOME ${x} $(x)',
  '@file',
  '#tag',
  '*.txt',
  'what?',
  '{"json": "value", "n": 1}',
  '[1, 2]',
  'a~b',
  'grüße',
  'naïve café',
  '日本語 のテキスト',
  'emoji 😀 here',
  '/c calc.exe',
  '& calc.exe',
  '| calc.exe',
  '"&calc.exe&"',
  '\\"&calc.exe',
  '%COMSPEC% /c calc.exe',
];

describe('one argument, written for cmd.exe', () => {
  it('writes the table exactly as expected', () => {
    const table: [string, string][] = [
      ['plain', 'plain'],
      ['--flag', '--flag'],
      ['C:\\tools\\file.txt', 'C:\\tools\\file.txt'],
      ['', '""'],
      ['two words', '"two words"'],
      ['--name=value', '"--name=value"'],
      ['C:\\folder\\', '"C:\\folder\\\\"'],
      ['ends\\\\', '"ends\\\\\\\\"'],
      ['say "hi"', '"say ""hi"""'],
      ['a\\"b', '"a\\\\""b"'],
      ['a\\\\"b', '"a\\\\\\\\""b"'],
      ['a & b', '"a & b"'],
      ['a|b', '"a|b"'],
      ['<>', '"<>"'],
      ['^', '"^"'],
      ['%PATH%', '"%%cd:~,%PATH%%cd:~,%"'],
      ['100%', '"100%%cd:~,%"'],
      ['!x!', '"!x!"'],
      ['grüße', '"grüße"'],
      ['"&calc', '"""&calc"'],
    ];
    for (const [arg, written] of table) expect(quoteCmdArg(arg), JSON.stringify(arg)).toBe(written);
  });

  it('never writes the backslash-quote form, which cmd does not understand', () => {
    // Between its opening and its closing quote, an argument only ever holds quotes in pairs: one alone would
    // put cmd outside the quoted stretch, where the rest of the argument is read as commands.
    for (const arg of AWKWARD) {
      const written = quoteCmdArg(arg);
      if (!written.startsWith('"')) {
        expect(written, JSON.stringify(arg)).toBe(arg);
        expect(written).toMatch(/^[A-Za-z0-9#$*+\-./:?@\\_]+$/);
        continue;
      }
      expect(written.endsWith('"'), written).toBe(true);
      for (const run of written.slice(1, -1).match(/"+/g) ?? []) expect(run.length % 2, `${JSON.stringify(arg)} -> ${written}`).toBe(0);
    }
  });

  it('refuses a line break and a NUL, in words', () => {
    for (const arg of ['a\nb', 'a\r\nb', 'a\rb', 'a\0b', '\n']) {
      expect(() => quoteCmdArg(arg), JSON.stringify(arg)).toThrow(CmdLineError);
      expect(() => quoteCmdArg(arg)).toThrow(/line break/);
    }
  });
});

describe('the whole command line, as cmd.exe and then the program would read it', () => {
  const SHIM = `${NPM}\\npx.cmd`;

  it('leaves nothing for cmd to read as its own and no variable to replace, for every awkward argument, alone and together', () => {
    const lists = [...AWKWARD.map((arg) => [arg]), [...AWKWARD], [...AWKWARD].reverse()];
    for (const args of lists) {
      const line = cmdCommandLine(SHIM, args);
      // /s takes the first and the last quote off; the rest is what cmd runs.
      expect(line.startsWith('"') && line.endsWith('"')).toBe(true);
      const inner = line.slice(1, -1);
      const read = cmdReads(inner);
      expect(read.special, `${JSON.stringify(args)} -> ${inner}`).toEqual([]);
      expect(read.variables, `${JSON.stringify(args)} -> ${inner}`).toEqual([]);
      // What the batch file hands on with %* is read by cmd a second time: still nothing.
      const second = cmdReads(read.text);
      expect(second.special, `second reading of ${read.text}`).toEqual([]);
    }
  });

  it('gives the program at the end exactly the arguments that were passed', () => {
    for (const args of [...AWKWARD.map((arg) => [arg]), [...AWKWARD]]) {
      const inner = cmdCommandLine(SHIM, args).slice(1, -1);
      const [program, ...received] = crtArgs(cmdReads(inner).text);
      expect(program).toBe(SHIM);
      expect(received, inner).toEqual(args);
    }
  });

  it('quotes the program path, percent signs and all, and refuses a path that cannot be a file', () => {
    expect(cmdCommandLine('C:\\a b\\x.cmd', [])).toBe('""C:\\a b\\x.cmd""');
    expect(cmdCommandLine('C:\\100%\\R&D (new)\\x.cmd', ['go'])).toBe('""C:\\100%%cd:~,%\\R&D (new)\\x.cmd" go"');
    expect(cmdReads(cmdCommandLine('C:\\%PATH%\\R&D\\x.cmd', []).slice(1, -1))).toMatchObject({ special: [], variables: [] });
    expect(() => cmdCommandLine('C:\\a"b\\x.cmd', [])).toThrow(CmdLineError);
    expect(() => cmdCommandLine('C:\\a\nb\\x.cmd', [])).toThrow(CmdLineError);
  });

  it('refuses a line longer than cmd reads', () => {
    expect(() => cmdCommandLine(SHIM, ['x'.repeat(MAX_CMD_LINE_CHARS)])).toThrow(/characters/);
    expect(cmdCommandLine(SHIM, ['x'.repeat(MAX_CMD_LINE_CHARS - 200)]).length).toBeLessThanOrEqual(MAX_CMD_LINE_CHARS);
  });
});

describe('finding a program on Windows by its name', () => {
  const files = [`${NPM}\\npx.cmd`, `${NPM}\\npx`, `${NPM}\\npx.ps1`, `${NODEJS}\\node.exe`, `${NPM}\\claude.CMD`, 'C:\\Windows\\System32\\cmd.exe', 'relative\\bin\\evil.exe', 'D:\\work\\evil.exe', 'D:\\work\\tools\\run.bat', 'D:\\tools\\odd.name', `${NPM}\\tool.v2.cmd`];

  it('tries each folder of PATH with each extension of PATHEXT, never the bare name and never a relative folder', () => {
    const lookup = disk(files, { cwd: 'D:\\work' });
    expect(findWindowsProgram('npx', lookup)).toBe(`${NPM}\\npx.cmd`);
    expect(findWindowsProgram('NPX', lookup)).toBe(`${NPM}\\NPX.cmd`);
    expect(findWindowsProgram('node', lookup)).toBe(`${NODEJS}\\node.exe`);
    expect(findWindowsProgram('node.exe', lookup)).toBe(`${NODEJS}\\node.exe`);
    expect(findWindowsProgram('claude', lookup)).toBe(`${NPM}\\claude.cmd`);
    expect(findWindowsProgram('tool.v2', lookup)).toBe(`${NPM}\\tool.v2.cmd`);
    // In a relative PATH folder, and in the folder the program is started in: not looked at.
    expect(findWindowsProgram('evil', lookup)).toBeNull();
    expect(findWindowsProgram('missing', lookup)).toBeNull();
    expect(findWindowsProgram('', lookup)).toBeNull();
    // .ps1 is not in PATHEXT.
    expect(findWindowsProgram('npx.ps1', lookup)).toBeNull();
  });

  it('takes a path as it is when the file exists, adds an extension when it does not, and reads a relative path from the start folder', () => {
    const lookup = disk(files, { cwd: 'D:\\work' });
    expect(findWindowsProgram(`${NPM}\\npx.cmd`, lookup)).toBe(`${NPM}\\npx.cmd`);
    expect(findWindowsProgram('D:\\tools\\odd.name', lookup)).toBe('D:\\tools\\odd.name');
    expect(findWindowsProgram(`${NPM}\\claude`, lookup)).toBe(`${NPM}\\claude.cmd`);
    // npm also installs a shell script called just `npx`; by its path without an extension the .cmd file is meant.
    expect(findWindowsProgram(`${NPM}\\npx`, lookup)).toBe(`${NPM}\\npx.cmd`);
    expect(findWindowsProgram('tools\\run', lookup)).toBe('D:\\work\\tools\\run.bat');
    expect(findWindowsProgram('.\\tools\\run.bat', lookup)).toBe('D:\\work\\tools\\run.bat');
    expect(findWindowsProgram('tools\\run', disk(files))).toBeNull();
    expect(findWindowsProgram('C:\\nowhere\\x', lookup)).toBeNull();
  });

  it('uses the usual extensions when PATHEXT is missing or empty', () => {
    expect(findWindowsProgram('npx', { ...disk(files), pathExt: undefined } as unknown as SpawnLookup)).toBe(`${NPM}\\npx.cmd`);
    expect(findWindowsProgram('npx', disk(files, { pathExt: ';;' }))).toBe(`${NPM}\\npx.cmd`);
  });
});

describe('resolveSpawn', () => {
  const files = [`${NPM}\\npx.cmd`, `${NPM}\\npx`, `${NODEJS}\\node.exe`, 'D:\\tools\\build.bat'];

  it('changes nothing anywhere but Windows', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      expect(resolveSpawn('npx', ['a b', '&'], platform, disk(files))).toEqual({ file: 'npx', args: ['a b', '&'] });
      expect(resolveSpawn('/usr/bin/x.cmd', ['%PATH%'], platform, disk(files))).toEqual({ file: '/usr/bin/x.cmd', args: ['%PATH%'] });
    }
  });

  it('starts an ordinary program by its file, with its arguments untouched', () => {
    expect(resolveSpawn('node', ['-e', 'a & b', '%PATH%'], 'win32', disk(files))).toEqual({ file: `${NODEJS}\\node.exe`, args: ['-e', 'a & b', '%PATH%'] });
    expect(resolveSpawn(`${NODEJS}\\node.exe`, ['x'], 'win32', disk(files))).toEqual({ file: `${NODEJS}\\node.exe`, args: ['x'] });
    // A line break is no trouble for a real program.
    expect(resolveSpawn('node', ['two\nlines'], 'win32', disk(files))).toMatchObject({ args: ['two\nlines'] });
  });

  it('returns a program that is not found as it was given, so the start fails in the ordinary way', () => {
    expect(resolveSpawn('missing', ['x'], 'win32', disk(files))).toEqual({ file: 'missing', args: ['x'] });
  });

  it('starts a .cmd or .bat file through cmd.exe by its full path, with one finished command line', () => {
    const viaName = resolveSpawn('npx', ['-y', '@scope/server', '--root', 'C:\\My Files'], 'win32', disk(files));
    expect(viaName).toEqual({
      file: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/e:ON', '/v:OFF', '/s', '/c', `""${NPM}\\npx.cmd" -y @scope/server --root "C:\\My Files""`],
      windowsVerbatimArguments: true,
    });
    expect(viaName.args.slice(0, -1)).toEqual([...CMD_SWITCHES]);
    const viaPath = resolveSpawn('D:\\tools\\build.bat', ['a&b'], 'win32', disk(files));
    expect(viaPath).toMatchObject({ file: 'C:\\Windows\\System32\\cmd.exe', windowsVerbatimArguments: true });
    expect(viaPath.args.at(-1)).toBe('""D:\\tools\\build.bat" "a&b""');
    // Upper case, as some installers write it.
    expect(resolveSpawn('D:\\TOOLS\\BUILD.BAT', [], 'win32', disk(files)).windowsVerbatimArguments).toBe(true);
  });

  it('refuses an argument with a line break for a batch file, and only for a batch file', () => {
    expect(() => resolveSpawn('npx', ['first line\nsecond line'], 'win32', disk(files))).toThrow(CmdLineError);
    expect(() => resolveSpawn('npx', ['a\0b'], 'win32', disk(files))).toThrow(CmdLineError);
  });

  it('does not start a batch file in a folder on a network share, where cmd would quietly work somewhere else', () => {
    const shared = disk(files, { cwd: '\\\\server\\share\\bot' });
    expect(() => resolveSpawn('npx', ['-y', 'x'], 'win32', shared)).toThrow(/network share/);
    expect(() => resolveSpawn('D:\\tools\\build.bat', [], 'win32', disk(files, { cwd: '//server/share/bot' }))).toThrow(CmdLineError);
    expect(() => resolveSpawn('npx', [], 'win32', disk(files, { cwd: '\\\\?\\UNC\\server\\share\\bot' }))).toThrow(CmdLineError);
    // An ordinary program is at home there, and so is a batch file in a folder on a drive, also in its long form.
    expect(resolveSpawn('node', ['x'], 'win32', shared)).toEqual({ file: `${NODEJS}\\node.exe`, args: ['x'] });
    expect(resolveSpawn('npx', [], 'win32', disk(files, { cwd: '\\\\?\\C:\\work' })).windowsVerbatimArguments).toBe(true);
    expect(resolveSpawn('npx', [], 'win32', disk(files, { cwd: 'C:\\work' })).windowsVerbatimArguments).toBe(true);
  });

  it('finds cmd.exe from ComSpec only when that names cmd.exe by a full path, else under SystemRoot, never by a bare name', () => {
    expect(cmdExePath({ comSpec: 'D:\\WinNT\\System32\\CMD.EXE' })).toBe('D:\\WinNT\\System32\\CMD.EXE');
    expect(cmdExePath({ comSpec: 'cmd.exe', systemRoot: 'D:\\WinNT' })).toBe('D:\\WinNT\\System32\\cmd.exe');
    expect(cmdExePath({ comSpec: 'C:\\evil\\other.exe', systemRoot: 'C:\\Windows' })).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(cmdExePath({ systemRoot: 'relative' })).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(cmdExePath({})).toBe('C:\\Windows\\System32\\cmd.exe');
  });
});

describe('stopping a program that was started through cmd.exe', () => {
  it('finds the real program and what it started below cmd, whose process id is the one the app holds', () => {
    const T0 = 1_800_000_000_000;
    const rows = [
      { pid: 4000, ppid: 900, createdMs: T0 }, // cmd.exe /d /s /c "npx.cmd ..."
      { pid: 4010, ppid: 4000, createdMs: T0 + 40 }, // node.exe, started by the batch file
      { pid: 4020, ppid: 4010, createdMs: T0 + 900 }, // what the program started
      { pid: 4030, ppid: 4020, createdMs: T0 + 950 },
      { pid: 5000, ppid: 900, createdMs: T0 + 10 }, // something else of the host's
    ];
    expect(planTreeKill(rows, { pid: 4000, startedAtMs: T0 + 5 }, new Set([900]))).toEqual({ rootAlive: true, descendants: [4010, 4020, 4030] });
    // cmd has gone already (the program outlived it): its children are still tied to the start that was recorded.
    expect(planTreeKill(rows.slice(1), { pid: 4000, startedAtMs: T0 + 5 }, new Set([900]))).toEqual({ rootAlive: false, descendants: [4010, 4020, 4030] });
  });
});

/**
 * The real thing, on Windows only: a .cmd file that hands its arguments to Node with %*, as the shims npm
 * writes do, started by the app's own process starter. What the program received is compared with what was
 * passed. This is the only place the quoting rules meet a real cmd.exe.
 */
describe.skipIf(!WINDOWS)('a real .cmd file on Windows', () => {
  const dir = WINDOWS ? makeTempDir('wb-cmd-') : '';
  const odd = WINDOWS ? join(dir, 'shim dir (x86) & co') : '';
  const env = (): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) if (value !== undefined && /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR)$/i.test(name)) out[name] = value;
    return out;
  };
  const spec = (file: string, args: string[]) => ({ file, args, cwd: dir, env: env(), timeoutMs: 30_000, maxStdoutBytes: 1024 * 1024, maxStderrBytes: 64 * 1024 });
  const never = new AbortController().signal;

  if (WINDOWS) {
    mkdirSync(odd, { recursive: true });
    writeFileSync(join(odd, 'echoArgs.mjs'), "import process from 'node:process';\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\nprocess.exitCode = process.argv.includes('--fail') ? 7 : 0;\n");
    // The program by its own full path, so the test does not depend on what PATH holds.
    writeFileSync(join(odd, 'echoargs.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0echoArgs.mjs" %*\r\n`);
    writeFileSync(join(odd, 'viapath.cmd'), '@echo off\r\nnode "%~dp0echoArgs.mjs" %*\r\n');
  }
  afterAll(() => removeTempDirAsync(dir));

  it('hands every awkward argument to the program unchanged, one at a time', async () => {
    for (const arg of AWKWARD) {
      const result = await spawnBounded(spec(join(odd, 'echoargs.cmd'), ['first', arg, 'last']), never);
      expect(result.exitCode, `${JSON.stringify(arg)}: ${result.stderr}`).toBe(0);
      expect(JSON.parse(result.stdout), JSON.stringify(arg)).toEqual(['first', arg, 'last']);
    }
  }, 300_000);

  it('hands all of them over together, and passes the exit code back', async () => {
    const result = await spawnBounded(spec(join(odd, 'echoargs.cmd'), [...AWKWARD, '--fail']), never);
    expect(JSON.parse(result.stdout)).toEqual([...AWKWARD, '--fail']);
    expect(result.exitCode).toBe(7);
  }, 60_000);

  it('finds a .cmd file by its bare name through PATH, without its extension, as `npx` is named', async () => {
    const withDir: Record<string, string> = { ...env(), PATH: `${odd};${process.env['PATH'] ?? ''}` };
    for (const name of Object.keys(withDir)) if (name !== 'PATH' && name.toUpperCase() === 'PATH') delete withDir[name];
    const result = await spawnBounded({ ...spec('viapath', ['a b', '%PATH%', '&']), env: withDir }, never);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(['a b', '%PATH%', '&']);
  }, 60_000);

  it('refuses a line break in words, and starts nothing', async () => {
    const result = await spawnBounded(spec(join(odd, 'echoargs.cmd'), ['two\nlines']), never);
    expect(result).toMatchObject({ exitCode: null, stdout: '' });
    expect(result.stderr).toContain('line break');
  });
});
