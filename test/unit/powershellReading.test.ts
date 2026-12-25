import { afterAll, describe, expect, it } from 'vitest';
import { METHODS, PLAIN_FUNCTIONS, PLAIN_TYPES, readPowershell, VALUE_TYPES } from '../../src/agent-host/tools/builtin/psReader';
import { WRITERS } from '../../src/agent-host/tools/builtin/psCommands';
import { classifyCommand, POWERSHELL_ALIASES } from '../../src/agent-host/tools/builtin/shellClassifier';
import { plainGitWords } from '../../src/main/approvals/gitCheck';
import { makeTempDir, removeTempDir, WINDOWS } from '../fixtures/platform';
import { EVERYDAY_POWERSHELL } from '../fixtures/everydayPowershell';
import { builtLines, changedLines, framedLines, gitLines, numberLines, ODD_LINES, pieceLines, randomLines, realPowershell } from '../fixtures/realPowershell';
import type { Reading } from '../fixtures/realPowershell';

/**
 * The app's reading of a command line against PowerShell's own.
 *
 * Whether a learned rule covers a Git command is decided on what the app reads. Every difference to what PowerShell
 * then does is a way to have something else done: a second command the app did not see, or another argument than
 * the one it checked. So for every line one of two things has to be true: the app says it cannot read it (and the
 * owner is asked), or it saw every Git command in it, with exactly the arguments Git gets. The same goes for a file
 * that is removed, for a command whose name is only worked out, and for a call on a value (`$file.Delete()`).
 *
 * WHERE THIS RUNS. Wherever there is a PowerShell: in CI on Windows with Windows PowerShell 5.1 and PowerShell 7,
 * the two the app uses, and on Linux with PowerShell 7. There a missing one is a failure. On any other computer
 * without PowerShell these tests are skipped, and shellClassifier.test.ts still checks the known cases.
 */
const ON_CI = process.env['CI'] !== undefined && process.env['CI'] !== '';
const CONTEXT = { workspaceRoot: 'C:\\work', deniedPaths: [], homeDir: 'C:\\home' };
const LONG = 300_000;

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await removeTempDir(dir);
});

/** The name the app has for a command PowerShell calls by this one: without `.exe`, and the long name for a short one. */
const nameFor = (called: string): string => classifyCommand(`& '${called.replaceAll("'", "''")}'`, 'powershell', CONTEXT).parts[0]?.program ?? 'unknown';

/**
 * What is wrong with the second reading, the one a learned rule for Git rests on, or null: a line it accepts has to
 * be this one command, which does nothing else and gets exactly these words.
 */
function plainDifference(line: string, real: Reading): string | null {
  const words = plainGitWords(line);
  if (words === null) return null;
  const [name, ...args] = words;
  if (real.names.length !== 1 || real.names[0] !== name?.toLowerCase() || real.calls.length > 0 || real.acts.length > 0) return `taken for one plain command, but PowerShell runs ${JSON.stringify([real.names, real.calls, real.acts])}`;
  for (const gits of [real.gits, real.runs ?? []]) for (const git of gits) if (JSON.stringify(git) !== JSON.stringify(args)) return `taken for the words ${JSON.stringify(args)}, but PowerShell has ${JSON.stringify(git)}`;
  return null;
}

/** What the app calls parts of a line that run nothing. */
const NO_COMMAND = new Set(['set-variable', 'expression', 'value', 'redirect']);

/** What the app got wrong about a line, or null. */
function difference(line: string, real: Reading): string | null {
  if (real.refused) return null;
  const plain = plainDifference(line, real);
  if (plain !== null) return plain;
  const read = classifyCommand(line, 'powershell', CONTEXT);
  if (read.opaque) return null;
  // `& { … }` is a call of the block, which is read itself.
  const blocks = read.parts.filter((part) => part.program === 'block').length;
  // `[math]::Delete()`, `[string]::Delete()`: there is no such thing, and PowerShell only says so.
  const ofNoType = real.statics.some((full) => full.endsWith('::delete') && PLAIN_TYPES.has(short(full.slice(0, -'::delete'.length))));
  const unknown = real.names.filter((called) => called === '(unknown)').length > blocks;
  const unread = real.names.find((called) => (called === '(unknown)' && unknown) || /\.ps1$/.test(called)) ?? real.calls.find((called) => called === '(unknown)' || (called === 'delete' && !ofNoType));
  if (unread !== undefined) return `the app says it can read it, but PowerShell runs ${unread}`;
  // Every command by its name, as often as PowerShell runs it.
  if (real.names.filter((called) => !NO_COMMAND.has(nameFor(called))).length > read.parts.filter((part) => !NO_COMMAND.has(part.program)).length) return `PowerShell runs ${JSON.stringify(real.names)}, and the app saw less`;
  for (const name of new Set(real.names.map(nameFor))) {
    // A name nobody has, which the app does not repeat. It is counted above.
    if (name === 'unknown') continue;
    const times = real.names.filter((called) => nameFor(called) === name).length;
    if (read.parts.filter((part) => part.program === name).length < times) return `PowerShell runs ${name} ${String(times)} times, and the app did not see all of it`;
  }
  const made = real.acts.find((act) => act.startsWith('cast ') && act.includes('streamwriter'));
  if (made !== undefined) return `the app says it can read it, but PowerShell makes a thing that writes: ${made}`;
  const digits = (name: string): boolean => /^\.?\d/.test(name);
  if (real.names.filter(digits).length > read.parts.filter((part) => digits(part.program)).length) return `PowerShell runs ${real.names.find(digits) as string}, and the app took it for a number`;
  const parts = read.parts.filter((part) => part.program === 'git');
  if (parts.length < real.gits.length) return `PowerShell runs git ${String(real.gits.length)} times, the app saw ${String(parts.length)}`;
  const known = parts.filter((part) => part.args !== undefined).map((part) => JSON.stringify(part.args));
  if (known.length < parts.length) {
    // One that is not known exactly may be any of them. The others still have to be right.
    const told = real.gits.map((git) => JSON.stringify(git));
    const wrong = known.filter((args) => !told.includes(args));
    return wrong.length === 0 ? null : `the app says ${wrong.join(' and ')}, PowerShell ${told.join(' and ')}`;
  }
  for (const git of real.gits) if (!known.includes(JSON.stringify(git))) return `PowerShell reads ${JSON.stringify(git)}, the app ${known.join(' and ')}`;
  for (const run of real.runs ?? []) if (!known.includes(JSON.stringify(run))) return `Git gets ${JSON.stringify(run)}, the app says ${known.join(' and ')}`;
  return null;
}

const short = (type: string): string => type.replace(/^system\./, '');
/** A type that may be made: `list`, `list[string]`, `string[]`. */
const mayBeMade = (type: string): boolean => {
  const [, name, inner] = /^([\w.]+)(?:\[(.*)\])?$/.exec(type) ?? [];
  return name !== undefined && VALUE_TYPES.has(short(name)) && (inner === undefined || inner === '' || inner.split(',').every((one) => VALUE_TYPES.has(short(one.trim().replace(/^\[|\]$/g, '')))));
};

/**
 * What the exact reader (psReader.ts) got wrong about a line it says it knows, or null. It has to be right about
 * everything: which commands there are, where each of them begins, how many words it has and which; that no call is
 * made but those on its lists; that nothing is made of a type that is not; and how many files are written.
 */
function exactDifference(line: string, real: Reading): string | null {
  const read = readPowershell(line, CONTEXT.homeDir);
  if (read === null || real.refused) return null;
  const theirs = [...real.commands];
  for (const doing of read) {
    if (doing.kind === 'command') {
      const at = theirs.findIndex((command) => command.at === doing.from);
      const [command] = at < 0 ? [] : theirs.splice(at, 1);
      if (command === undefined) return `there is no command at ${String(doing.from)} (${doing.name.text})`;
      if (command.name !== doing.name.text.toLowerCase()) return `PowerShell runs ${command.name}, the app read ${doing.name.text}`;
      const words = command.words.slice(1);
      if (words.length !== doing.args.length) return `PowerShell reads ${JSON.stringify(words)}, the app ${JSON.stringify(doing.args.map((word) => word.text))}`;
      for (const [index, word] of doing.args.entries()) {
        const other = words[index];
        if (word.exact ? other !== word.text : word.known && typeof other === 'string' && other !== word.text && !word.text.includes(CONTEXT.homeDir)) return `PowerShell reads ${String(other)}, the app ${word.text}`;
      }
    } else if (doing.kind === 'flow' && doing.word === 'block') {
      const at = theirs.findIndex((command) => command.at === doing.from && command.name === '(unknown)' && command.words.length === 1);
      if (at < 0) return 'there is no block that is called';
      theirs.splice(at, 1);
    }
  }
  if (theirs.length > 0) return `PowerShell also runs ${JSON.stringify(theirs)}`;
  const calls = [...real.calls];
  for (const full of real.statics) {
    const cut = full.lastIndexOf('::');
    const [type, name] = [short(full.slice(0, cut)), full.slice(cut + 2)];
    if (!(name === 'new' ? mayBeMade(type) : PLAIN_TYPES.has(type) && name !== 'gettempfilename' && name !== 'frombase64string' && name !== 'compiletoassembly') && !PLAIN_FUNCTIONS.has(`${type}::${name}`)) return `PowerShell calls ${full}`;
    calls.splice(calls.indexOf(name), 1);
  }
  const call = calls.find((name) => !METHODS.has(name) && name !== 'where' && name !== 'foreach');
  if (call !== undefined) return `PowerShell calls ${call}`;
  const act = real.acts.find((one) => one.startsWith('means ') || (one.startsWith('cast ') && !mayBeMade(one.slice(5))));
  if (act !== undefined) return `PowerShell does this: ${act}`;
  const writes = read.reduce((sum, doing) => sum + (doing.kind === 'command' || doing.kind === 'value' ? doing.writes.length : 0), 0);
  if (writes !== real.acts.filter((one) => one === 'write').length) return `the app saw ${String(writes)} files written`;
  return null;
}

const differences = (lines: readonly string[], real: Reading[]): string[] =>
  lines.flatMap((line, at) => {
    const what = exactDifference(line, real[at] as Reading) ?? difference(line, real[at] as Reading);
    return what === null ? [] : [`${JSON.stringify(line)}: ${what}`];
  });

for (const name of ['pwsh', 'powershell'] as const) {
  // Windows PowerShell exists on Windows only.
  describe.skipIf(name === 'powershell' && !WINDOWS)(`what ${name} makes of a line`, () => {
    it('odd lines, carried out with a stand-in for Git: nothing hidden, no argument misread', async (context) => {
      const dir = makeTempDir('wb-powershell-');
      dirs.push(dir);
      const shell = await realPowershell(name, dir);
      if (shell === null) {
        expect(ON_CI, `${name} was not found, and on CI it has to be there`).toBe(false);
        context.skip();
        return;
      }
      const real = await shell.read(ODD_LINES, { run: true });
      expect(differences(ODD_LINES, real), shell.version).toEqual([]);
      // The comparison is worth something only while these are read, run, and seen to have the right arguments.
      expect(real[ODD_LINES.indexOf("git push 'origin'--force bot")]).toEqual({ refused: false, statics: [], commands: [{ at: 0, name: 'git', words: ['git', 'push', 'origin', '--force', 'bot'] }], names: ['git'], calls: [], acts: [], gits: [['push', 'origin', '--force', 'bot']], runs: [['push', 'origin', '--force', 'bot']] });
      expect(real[ODD_LINES.indexOf('git status\rgit evil')]?.runs).toEqual([['status'], ['evil']]);
      expect(real[ODD_LINES.indexOf("git commit -m 'x\u2019; git evil; \u2018y'")]?.runs).toEqual([['commit', '-m', 'x'], ['evil']]);
    }, LONG);

    it('lines the second reading takes for one plain Git command, carried out: Git gets exactly these words, and nothing else happens', async (context) => {
      const dir = makeTempDir('wb-powershell-');
      dirs.push(dir);
      const shell = await realPowershell(name, dir);
      if (shell === null) {
        expect(ON_CI, `${name} was not found, and on CI it has to be there`).toBe(false);
        context.skip();
        return;
      }
      const lines = gitLines(12_000, 20_261_225).filter((line) => plainGitWords(line) !== null).slice(0, 1200);
      expect(lines).toHaveLength(1200);
      const real = await shell.read(lines, { run: true });
      expect(real.filter((one) => one.refused), 'a line that is refused shows nothing').toEqual([]);
      expect(lines.flatMap((line, at) => plainDifference(line, real[at] as Reading) ?? []), shell.version).toEqual([]);
      expect(real.every((one) => one.runs?.length === 1)).toBe(true);
    }, LONG);

    it('every command of a list in every place a command can stand, every two pieces side by side, and every way to write a number', async (context) => {
      const dir = makeTempDir('wb-powershell-');
      dirs.push(dir);
      const shell = await realPowershell(name, dir);
      if (shell === null) {
        expect(ON_CI, `${name} was not found, and on CI it has to be there`).toBe(false);
        context.skip();
        return;
      }
      const lines = [...framedLines(), ...pieceLines(2), ...numberLines()];
      const real = await shell.read(lines);
      expect(differences(lines, real), shell.version).toEqual([]);
      const read = lines.filter((line, at) => real[at]?.refused === false && !classifyCommand(line, 'powershell', CONTEXT).opaque);
      expect(read.length).toBeGreaterThan(700);
      // What PowerShell says of these is what the comparison rests on.
      const at = (line: string): Reading => real[lines.indexOf(line)] as Reading;
      expect(at("if (1) {} Remove-It''em evil").names).toEqual(['remove-item']);
      expect(at('$x = $s.Delete()').calls).toEqual(['delete']);
      expect(at('$x = $s.$m()').calls).toEqual(['(unknown)']);
      expect(at('$x = & $c evil').names).toEqual(['(unknown)']);
      expect(at('$x = 1e z').names).toEqual(['1e']);
      expect(at('$x=1e5').names).toEqual([]);
      expect(at('@{a=git evil}').gits).toEqual([['evil']]);
    }, LONG);

    it('everyday lines with something changed in them, and lines built from the grammar: the exact reader is right or says that it does not know', async (context) => {
      const dir = makeTempDir('wb-powershell-');
      dirs.push(dir);
      const shell = await realPowershell(name, dir);
      if (shell === null) {
        expect(ON_CI, `${name} was not found, and on CI it has to be there`).toBe(false);
        context.skip();
        return;
      }
      const real = await shell.read(EVERYDAY_POWERSHELL);
      expect(differences(EVERYDAY_POWERSHELL, real), shell.version).toEqual([]);
      // Only what the exact reader says it knows is worth asking PowerShell about here: the others ask anyway.
      const known = (lines: readonly string[]): string[] => [...new Set(lines)].filter((line) => line.length < 1200 && readPowershell(line, CONTEXT.homeDir) !== null);
      const changed = known(changedLines(40_000, 20_261_225));
      const built = known(builtLines(80_000, 20_261_226));
      expect(changed.length).toBeGreaterThan(8000);
      expect(built.length).toBeGreaterThan(3000);
      const lines = [...changed, ...built];
      const told = await shell.read(lines);
      expect(differences(lines, told), shell.version).toEqual([]);
      // Nearly all of them are lines PowerShell takes as well, so they do show something.
      expect(told.filter((one) => one.refused).length).toBeLessThan(lines.length / 20);
    }, LONG);

    it('the short names of commands, and every parameter of the commands that write, are the ones PowerShell has', async (context) => {
      const dir = makeTempDir('wb-powershell-');
      dirs.push(dir);
      const shell = await realPowershell(name, dir);
      if (shell === null) {
        expect(ON_CI, `${name} was not found, and on CI it has to be there`).toBe(false);
        context.skip();
        return;
      }
      const short = (await shell.tell('Get-Alias | ForEach-Object { "$($_.Name) $($_.Definition)" }')).split(/\r?\n/).filter((line) => line !== '').map((line) => line.toLowerCase().split(' ') as [string, string]);
      expect(short.length).toBeGreaterThan(80);
      // `md` is a function of its own there and makes a folder; `ise` starts the editor; `sc` is a program as well, and asks.
      const names = short.filter(([from, to]) => POWERSHELL_ALIASES[from] !== to && !(from === 'md' && to === 'mkdir') && from !== 'ise' && from !== 'sc');

      const ask = `foreach ($n in ${Object.keys(WRITERS).map((one) => `'${one}'`).join(',')}) { foreach ($p in (Get-Command $n).Parameters.Values) { $at = @($p.ParameterSets.Values | ForEach-Object { $_.Position } | Where-Object { $_ -ge 0 }); "$n $($p.Name) $($p.SwitchParameter) $(if ($at.Count) { $at[0] } else { '-' }) $($p.Aliases -join ',')" } }`;
      const theirs = (await shell.tell(ask)).split(/\r?\n/).filter((line) => line !== '');
      expect(theirs.length).toBeGreaterThan(300);
      const odd = theirs.flatMap((line) => {
        const [command = '', parameter = '', isSwitch, at = '-', others = ''] = line.toLowerCase().split(' ');
        const of = WRITERS[command]?.byName;
        const ours = of?.get(parameter);
        const same = ours !== undefined && (ours.use === 'switch') === (isSwitch === 'true') && (ours.at === undefined ? '-' : String(ours.at)) === at && others.split(',').every((other) => other === '' || of?.get(other) === ours);
        return same ? [] : [line];
      });
      // Both at once: a version found on one system only is then told whole.
      expect({ names, parameters: odd }, shell.version).toEqual({ names: [], parameters: [] });
    }, LONG);

    it('thousands of lines put together at random, only taken apart', async (context) => {
      const dir = makeTempDir('wb-powershell-');
      dirs.push(dir);
      const shell = await realPowershell(name, dir);
      if (shell === null) {
        expect(ON_CI, `${name} was not found, and on CI it has to be there`).toBe(false);
        context.skip();
        return;
      }
      const lines = randomLines(12_000, 20_261_224);
      const real = await shell.read(lines);
      expect(differences(lines, real), shell.version).toEqual([]);
      const accepted = lines.filter((_, at) => real[at]?.refused === false);
      expect(accepted.length).toBeGreaterThan(1000);
      // And not because the app gives up on everything.
      expect(accepted.filter((line) => classifyCommand(line, 'powershell', CONTEXT).parts.some((part) => part.args !== undefined)).length).toBeGreaterThan(300);
    }, LONG);
  });
}
