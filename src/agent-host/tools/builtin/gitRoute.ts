import { realpath as fsRealpath } from 'node:fs/promises';
import type { CommandRequest, RunnerCapabilities, SandboxPolicy } from '../../../shared/sandbox';
import type { Settings } from '../../../shared/settings';
import { botFoldersNow } from '../../sandbox/botFolders';
import { liesOutside, namedInside } from '../../sandbox/hostProbe';
import { classifyCommand } from './shellClassifier';
import type { CommandClassification, CommandPart } from './shellClassifier';

/**
 * Git on Windows, and the one way a bot's command leaves the protective container.
 *
 * Inside the Windows container a program cannot open the NUL device (measured on the PC: `nulDeviceClosed`),
 * and Git for Windows opens it at every start, so Git cannot run there at all. The owner decided what happens
 * instead: a command that starts Git is put to them every single time, and on their yes it runs OUTSIDE the
 * container, as every Windows command did before the container existed. A rule learned from the owner's own
 * answers can give that yes (main/approvals/learnedGate.ts), decided by the main process alone. Nothing of the
 * kind runs with nobody present unless the owner switched on that such a rule also answers then
 * (`gitMayRunAlone`), and nothing falls back to this route by itself.
 *
 * What counts as "starts Git" is decided here, narrowly, from what the command classifier read:
 *
 * - a part of the command line whose program is `git` or `git.exe` by its bare name (the shell finds it on the
 *   PATH), in any position: alone, in a pipeline, in a sequence, after `&`, or nested in brackets;
 * - or the same file named by a full path, when that file exists and does not lie in a folder a bot can write
 *   to, this one or any other. A `git.exe` in such a folder is a file a bot may have put there: it is not Git,
 *   and it stays inside the container like any other program. So does one while it is not known which folders
 *   those are, and one on another computer: a path that names one is not even looked up, because looking is a
 *   connection to that computer under the owner's account, before anybody was asked.
 *
 * NOT Git: a relative path (`.\git.exe`), `git.cmd`/`git.bat`, other programs that merely begin with the word
 * (`gitk`, `git-lfs`, `legit`), a file called `git.txt` given to another program, the word inside a quoted
 * string, and Git reached through something the classifier cannot see into (`cmd /c git …`, `Start-Process
 * git`, a variable). Those run inside the container; if they do start Git there it ends with its message about
 * "/dev/null", and the bot has been told why.
 *
 * One part being Git sends the WHOLE command line outside: a command line is never cut into a contained and an
 * uncontained half. The approval card shows the whole line, and says where it runs.
 */

/** The only program this route exists for. Not a list to grow: other programs that need NUL fail inside, and say so. */
const GIT = 'git';

/** Whether the container in force is one Git cannot start in, so that a Git command has to ask and run outside it. */
export function gitNeedsOutside(capabilities: RunnerCapabilities): boolean {
  return capabilities.kind === 'windows-sandbox' && capabilities.available && capabilities.fsWriteConfined && capabilities.nulDeviceClosed === true;
}

/**
 * Whether the owner switched on that a learned Git rule also answers with nobody present. Only then is a Git
 * command of unattended work put to the main process at all, which lets it run where such a rule covers it and
 * refuses it otherwise. Settings that cannot be read are "no".
 */
export function gitMayRunAlone(settings: () => Settings): boolean {
  try {
    const { enabled, gitAlone } = settings().approvals.learning;
    return enabled && gitAlone;
  } catch {
    return false;
  }
}

function isFullPath(path: string): boolean {
  // On Windows "/tools/git.exe" is on whichever drive the command happens to stand on, which is not known here.
  return /^[a-z]:[\\/]/i.test(path) || (process.platform !== 'win32' && path.startsWith('/') && !elsewhere(path));
}

/** A place on another computer or a device (`\\host\share`, `//host/share`, `\\?\`). This computer's own folders can be reached that way too, under a name nothing here compares. */
const elsewhere = (path: string): boolean => /^[\\/]{2}/.test(path);

export interface GitRouteContext {
  /** Every folder the asking bot can write to: its workspace, its extra writable folders, its scratch folder. Those of all other bots are asked for here. */
  botWritable: readonly string[];
  /** Swapped in tests. Resolves links and short names; rejects for a file that is not there. */
  realpath?: (path: string) => Promise<string>;
}

/** The folders of a policy a bot can put a file into. */
export function botWritableRoots(policy: Pick<SandboxPolicy, 'workspaceRoot' | 'writablePaths' | 'scratchDir'>): string[] {
  return [policy.workspaceRoot, ...policy.writablePaths, policy.scratchDir];
}

/** Whether one part of a command line starts Git itself (see the rules at the top of this file). */
export async function isGitPart(part: Pick<CommandPart, 'program' | 'programPath'>, context: GitRouteContext): Promise<boolean> {
  if (part.program !== GIT) return false;
  if (part.programPath === undefined) return true;
  // `git.cmd` and `git.bat` have other program names already; this keeps anything but git and git.exe out by the file itself.
  const base = (part.programPath.split(/[\\/]/).pop() ?? '').toLowerCase();
  if (base !== 'git' && base !== 'git.exe') return false;
  if (!isFullPath(part.programPath)) return false;
  const others = await botFoldersNow();
  if (others === null) return false;
  const dirs = [...context.botWritable, ...others];
  const platform = part.programPath.startsWith('/') ? 'linux' : 'win32';
  // By its name first: in a bot's own folder a link may lead to another computer, and looking it up would go there.
  if (namedInside(part.programPath, dirs, platform)) return false;
  // Then as the disk says and not as the path is spelled: a short name, a link or a drive letter must not make a file in a bot's folder look like one elsewhere.
  const real = await (context.realpath ?? fsRealpath)(part.programPath).catch(() => null);
  if (real === null || elsewhere(real)) return false;
  return liesOutside(part.programPath, dirs, platform, context.realpath);
}

/** Whether any part of the command line starts Git. One is enough: the whole line is then treated as a Git command. */
export async function commandUsesGit(classification: Pick<CommandClassification, 'parts'>, context: GitRouteContext): Promise<boolean> {
  for (const part of classification.parts) {
    if (await isGitPart(part, context)) return true;
  }
  return false;
}

/** What a workflow is told when its check command is a Git command on a PC where Git only runs outside the container. */
export const GIT_CHECK_REFUSED =
  'The check command was not run: it is a Git command, and on this PC Git cannot start inside the protective container. Outside it, only a Git command a bot asked for can run, never the check command of a workflow. Use a check that does not need Git.';

/**
 * The same question for a command line that has not been classified yet (a workflow's check command). A line
 * the classifier cannot read is not called Git: it runs inside the container like any other.
 */
export async function commandLineUsesGit(command: string, shell: CommandRequest['shell'], policy: Pick<SandboxPolicy, 'workspaceRoot' | 'writablePaths' | 'scratchDir' | 'deniedPaths'>, cwd?: string): Promise<boolean> {
  let classification: CommandClassification;
  try {
    classification = classifyCommand(command, shell, { deniedPaths: policy.deniedPaths, workspaceRoot: policy.workspaceRoot, ...(cwd !== undefined ? { cwd } : {}) });
  } catch {
    return false;
  }
  return commandUsesGit(classification, { botWritable: botWritableRoots(policy) });
}
