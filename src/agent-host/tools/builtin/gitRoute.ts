import { realpath as fsRealpath } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import type { CommandRequest, RunnerCapabilities, SandboxPolicy } from '../../../shared/sandbox';
import type { Settings } from '../../../shared/settings';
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
 * - or the same file named by a full path, when that file exists and does not lie in a folder the bot can
 *   write to. A `git.exe` in the bot's own folder is a file the bot may have put there: it is not Git, and it
 *   stays inside the container like any other program.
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
  return /^[a-z]:[\\/]/i.test(path) || /^[\\/]{2}[^\\/]/.test(path) || (path.startsWith('/') && !path.startsWith('//'));
}

function inside(parent: string, child: string): boolean {
  // Windows paths compare without case; a path that is not a Windows one is compared as written.
  const windows = /^[a-z]:[\\/]/i.test(parent) || /^[\\/]{2}/.test(parent);
  const paths = windows ? win32 : posix;
  const rel = windows ? paths.relative(parent.toLowerCase(), child.toLowerCase()) : paths.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !paths.isAbsolute(rel));
}

export interface GitRouteContext {
  /** Every folder the bot can write to: its workspace, its extra writable folders, its scratch folder. */
  botWritable: readonly string[];
  /** Swapped in tests. Resolves links and short names; rejects for a file that is not there. */
  realpath?: (path: string) => Promise<string>;
}

/** The folders of a policy a bot can put a file into. */
export function botWritableRoots(policy: Pick<SandboxPolicy, 'workspaceRoot' | 'writablePaths' | 'scratchDir'>): string[] {
  return [policy.workspaceRoot, ...policy.writablePaths, policy.scratchDir];
}

async function resolved(path: string, realpath: (path: string) => Promise<string>): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

/** Whether one part of a command line starts Git itself (see the rules at the top of this file). */
export async function isGitPart(part: Pick<CommandPart, 'program' | 'programPath'>, context: GitRouteContext): Promise<boolean> {
  if (part.program !== GIT) return false;
  if (part.programPath === undefined) return true;
  // `git.cmd` and `git.bat` have other program names already; this keeps anything but git and git.exe out by the file itself.
  const base = (part.programPath.split(/[\\/]/).pop() ?? '').toLowerCase();
  if (base !== 'git' && base !== 'git.exe') return false;
  if (!isFullPath(part.programPath)) return false;
  const realpath = context.realpath ?? fsRealpath;
  // The file as it really is on disk: a short name or a link must not make a file in the bot's folder look like one elsewhere.
  const file = await resolved(part.programPath, realpath);
  if (file === null) return false;
  for (const root of context.botWritable) {
    if (inside(root, file) || inside(root, part.programPath)) return false;
    const real = await resolved(root, realpath);
    if (real !== null && inside(real, file)) return false;
  }
  return true;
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
  'The check command was not run: it is a Git command, and on this PC Git cannot start inside the protective container. Outside it a Git command runs only after you approve it while you are there, so it is never run by a workflow. Use a check that does not need Git.';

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
