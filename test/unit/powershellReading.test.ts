import { afterAll, describe, expect, it } from 'vitest';
import { classifyCommand } from '../../src/agent-host/tools/builtin/shellClassifier';
import { makeTempDir, removeTempDir, WINDOWS } from '../fixtures/platform';
import { framedLines, numberLines, ODD_LINES, pieceLines, randomLines, realPowershell } from '../fixtures/realPowershell';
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

/** What the app got wrong about a line, or null. */
function difference(line: string, real: Reading): string | null {
  if (real.refused) return null;
  const read = classifyCommand(line, 'powershell', CONTEXT);
  if (read.opaque) return null;
  const unread = real.names.find((called) => called === '(unknown)' || /\.ps1$/.test(called)) ?? real.calls.find((called) => called === '(unknown)' || called === 'delete');
  if (unread !== undefined) return `the app says it can read it, but PowerShell runs ${unread}`;
  if (real.names.includes('remove-item') && !read.parts.some((part) => part.program === 'remove-item')) return 'PowerShell removes something, and the app did not see it';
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

const differences = (lines: readonly string[], real: Reading[]): string[] =>
  lines.flatMap((line, at) => {
    const what = difference(line, real[at] as Reading);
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
      expect(real[ODD_LINES.indexOf("git push 'origin'--force bot")]).toEqual({ refused: false, names: ['git'], calls: [], gits: [['push', 'origin', '--force', 'bot']], runs: [['push', 'origin', '--force', 'bot']] });
      expect(real[ODD_LINES.indexOf('git status\rgit evil')]?.runs).toEqual([['status'], ['evil']]);
      expect(real[ODD_LINES.indexOf("git commit -m 'x\u2019; git evil; \u2018y'")]?.runs).toEqual([['commit', '-m', 'x'], ['evil']]);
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
