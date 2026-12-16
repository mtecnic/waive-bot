import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { botWritableRoots, isGitPart } from '../../agent-host/tools/builtin/gitRoute';
import { classifyCommand } from '../../agent-host/tools/builtin/shellClassifier';
import type { CommandClassification, CommandPart } from '../../agent-host/tools/builtin/shellClassifier';
import type { ApprovalRequestInput } from '../../shared/approvals';
import { branchOfHead, classifyGitArgs, defaultRemoteName, GIT_KIND_FINDINGS, looksLikeRemoteName, normaliseRemoteUrl, parseGitConfig, remoteAddress, unsafeGitAttributes, unsafeGitConfig } from '../../shared/gitTrust';
import type { GitConfigEntry, GitVerdict } from '../../shared/gitTrust';
import type { LearnedAtom } from '../../shared/learnedTrust';
import type { SandboxPolicy } from '../../shared/sandbox';

/**
 * What a Git command that would run outside the protective container is, for learned trust, and whether the
 * repository it runs in is one such a command may run in without the owner being asked.
 *
 * Decided here, in the main process, from the exact command the approval is bound to: the command line is read
 * again with the command classifier, the repository is found on disk, and its configuration is read by the
 * app's own parser. Git itself is never started to find any of this out. Whatever cannot be established is a
 * reason to ask the owner; nothing here ever turns "unknown" into "fine".
 *
 * This runs at the moment the main process decides, immediately before it would answer without asking. The
 * time between this look and the command starting is the time it takes to hand the answer to the agent host.
 */

/** The file calls this needs. Swapped in tests. */
export interface GitCheckFs {
  realpath(path: string): Promise<string>;
  /** 'dir', 'file', 'link' or 'other'; null when nothing is there. */
  kind(path: string): Promise<'dir' | 'file' | 'link' | 'other' | null>;
  /** Null when the file is not there. Throws when it is there and cannot be read. */
  read(path: string): Promise<string | null>;
  /** The names in a folder; an empty list when the folder is not there. */
  list(path: string): Promise<string[]>;
}

const MAX_FILE_BYTES = 1_000_000;

export const REAL_GIT_FS: GitCheckFs = {
  realpath: (path) => realpath(path),
  async kind(path) {
    try {
      const info = await lstat(path);
      return info.isSymbolicLink() ? 'link' : info.isDirectory() ? 'dir' : info.isFile() ? 'file' : 'other';
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
      throw err;
    }
  },
  async read(path) {
    let info;
    try {
      info = await lstat(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
      throw err;
    }
    // A link could lead to a file outside the places that were checked; a very large file is not a settings file.
    if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error('not a plain file');
    return readFile(path, 'utf8');
  },
  async list(path) {
    try {
      return await readdir(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return [];
      throw err;
    }
  },
};

export type GitJudgement =
  /** The command belongs to this pattern and nothing found stands in its way. */
  | { ok: true; atom: Extract<LearnedAtom, { type: 'git' }> }
  /** It is asked about. `why` is a short code for the record; it is never shown as a reason to allow anything. */
  | { ok: false; why: string };

const no = (why: string): GitJudgement => ({ ok: false, why });

function insideOf(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** The command of a request as the command tool describes it, or null when the payload is not one. */
function commandOf(payload: unknown): { command: string; cwd: string; shell: 'sh' | 'powershell' } | null {
  if (payload === null || typeof payload !== 'object') return null;
  const value = payload as Record<string, unknown>;
  if (value['tool'] !== 'run_command' || value['outsideContainer'] !== true) return null;
  const { command, cwd, shell, stdin } = value;
  if (typeof command !== 'string' || typeof cwd !== 'string' || (shell !== 'sh' && shell !== 'powershell')) return null;
  // Text fed to the command is something a rule has never seen; with it the command asks.
  if (stdin !== null && stdin !== undefined) return null;
  return { command, cwd, shell };
}

export interface GitCheckInput {
  request: Pick<ApprovalRequestInput, 'payload' | 'findings'>;
  /** The asking bot's folders, as the main process resolves them from settings. */
  policy: Pick<SandboxPolicy, 'workspaceRoot' | 'writablePaths' | 'scratchDir' | 'deniedPaths' | 'readOnlyPaths' | 'readablePaths'>;
  fs?: GitCheckFs;
  /** Swapped in tests. */
  classify?: typeof classifyCommand;
}

/** The Git part of a command line that is one Git command and nothing else, with its words; or the reason there is none. */
async function onlyGitPart(input: GitCheckInput, command: { command: string; cwd: string; shell: 'sh' | 'powershell' }, fs: GitCheckFs): Promise<{ part: CommandPart; verdict: Extract<GitVerdict, { learnable: true }> } | { why: string }> {
  const { policy } = input;
  let classification: CommandClassification;
  try {
    classification = (input.classify ?? classifyCommand)(command.command, command.shell, {
      deniedPaths: policy.deniedPaths,
      readOnlyPaths: policy.readOnlyPaths,
      workspaceRoot: policy.workspaceRoot,
      cwd: command.cwd,
      allowedRoots: [...policy.readablePaths, ...policy.writablePaths, policy.scratchDir],
    });
  } catch {
    return { why: 'unreadable-command' };
  }
  // One command line, one program: a line that also starts anything else is not a pattern.
  if (classification.parts.length !== 1) return { why: 'more-than-git' };
  const part = classification.parts[0] as CommandPart;
  let git: boolean;
  try {
    git = await isGitPart(part, { botWritable: botWritableRoots(policy), realpath: (path) => fs.realpath(path) });
  } catch {
    git = false;
  }
  if (!git) return { why: 'not-git' };
  if (part.args === undefined) return { why: 'words-not-certain' };
  const verdict = classifyGitArgs(part.args);
  if (!verdict.learnable) return { why: `git-${verdict.why}` };
  // The labels as the main process reads them now, and as the agent host read them when it asked: both must be
  // ones this kind of command always carries. Any other label is something this one command does differently.
  const allowed = GIT_KIND_FINDINGS[verdict.kind];
  for (const finding of [...classification.findings, ...(input.request.findings ?? [])]) if (!allowed.includes(finding)) return { why: `finding-${finding}` };
  return { part, verdict };
}

/** Reads one configuration file. A missing file is an empty one; a file that cannot be read or followed is a reason to ask. */
async function configOf(fs: GitCheckFs, path: string): Promise<GitConfigEntry[] | null> {
  let text: string | null;
  try {
    text = await fs.read(path);
  } catch {
    return null;
  }
  if (text === null) return [];
  const parsed = parseGitConfig(text);
  return parsed.ok ? parsed.entries : null;
}

/**
 * Judges one request for a command outside the container. See the top of this file.
 *
 * What is looked at, in this order:
 * 1. the command line: exactly one part, that part is Git itself, every word known as written, a kind that can
 *    be learned, and no label beyond what that kind always carries;
 * 2. the folder: where the command starts, then every `-C`, each resolved on disk and still inside the bot's own
 *    folder; the repository is the nearest folder from there upwards, within the bot's folder, that has a
 *    `.git` folder (a real folder: a `.git` file or link points somewhere else and asks);
 * 3. the configuration that would apply: the repository's `config` and `config.worktree`, and the two files
 *    Git reads in the private home folder commands are given. Any setting through which Git starts a program,
 *    reads further settings or goes to another address than the one shown is a reason to ask;
 * 4. attributes at the top of the repository and in `.git/info`, hooks that are present, and submodules;
 * 5. for a command that talks to another computer: the one address it goes to, which must be https or ssh.
 */
export async function judgeGitRequest(input: GitCheckInput): Promise<GitJudgement> {
  const fs = input.fs ?? REAL_GIT_FS;
  const command = commandOf(input.request.payload);
  if (command === null) return no('not-a-git-command');
  const read = await onlyGitPart(input, command, fs);
  if ('why' in read) return no(read.why);
  const { verdict } = read;

  let root: string;
  let start: string;
  try {
    root = await fs.realpath(input.policy.workspaceRoot);
    start = await fs.realpath(command.cwd);
    if (!insideOf(root, start)) return no('outside-the-bots-folder');
    for (const dir of verdict.dirs) {
      start = await fs.realpath(resolve(start, dir));
      if (!insideOf(root, start)) return no('outside-the-bots-folder');
    }
  } catch {
    return no('folder-not-found');
  }

  // The private home commands run with: Git reads its per-user settings from there.
  const home = join(input.policy.scratchDir, 'home');
  const homeConfigs: GitConfigEntry[] = [];
  for (const path of [join(home, '.gitconfig'), join(home, '.config', 'git', 'config')]) {
    const entries = await configOf(fs, path);
    if (entries === null) return no('home-config-unreadable');
    homeConfigs.push(...entries);
  }
  const homeUnsafe = unsafeGitConfig(homeConfigs);
  if (homeUnsafe.length > 0) return no(`home-config-${homeUnsafe[0] as string}`);
  try {
    if ((await fs.kind(join(home, '.config', 'git', 'attributes'))) !== null) return no('home-attributes');
  } catch {
    return no('home-config-unreadable');
  }

  if (verdict.sub === 'clone') {
    // No repository yet. The folder cloned into must be a new one inside the bot's folder, and the address is the pattern.
    const address = verdict.remote ?? '';
    const remote = looksLikeRemoteName(address) ? null : normaliseRemoteUrl(address);
    if (remote === null) return no('address-not-https-or-ssh');
    const into = verdict.cloneInto ?? null;
    if (into !== null) {
      const target = resolve(start, into);
      if (!insideOf(root, target) || target === root) return no('outside-the-bots-folder');
      // Every folder on the way that exists must really be where it says it is.
      try {
        const parent = await fs.realpath(resolve(target, '..'));
        if (!insideOf(root, parent)) return no('outside-the-bots-folder');
      } catch {
        return no('folder-not-found');
      }
    }
    return { ok: true, atom: { type: 'git', repo: start, kind: 'network', remote } };
  }

  // The repository: the nearest folder upwards that has a real `.git` folder, never above the bot's own folder.
  let repo: string | null = null;
  try {
    for (let at = start; ; at = resolve(at, '..')) {
      const kind = await fs.kind(join(at, '.git'));
      if (kind === 'dir') {
        repo = at;
        break;
      }
      // A `.git` file or link names a repository kept somewhere else.
      if (kind !== null) return no('git-folder-is-not-a-folder');
      if (at === root || resolve(at, '..') === at) break;
    }
  } catch {
    return no('folder-not-found');
  }
  if (repo === null) return no('no-repository');
  const gitDir = join(repo, '.git');
  try {
    // With links followed, `.git` is still exactly there.
    if ((await fs.realpath(gitDir)) !== gitDir) return no('git-folder-is-not-a-folder');
  } catch {
    return no('folder-not-found');
  }

  const entries: GitConfigEntry[] = [];
  const main = await fs.read(join(gitDir, 'config')).then(
    (text) => text,
    () => undefined,
  );
  // A repository always has a configuration file. One without, or with one that cannot be read, is not judged.
  if (main === undefined || main === null) return no('config-unreadable');
  const parsedMain = parseGitConfig(main);
  if (!parsedMain.ok) return no('config-unreadable');
  entries.push(...parsedMain.entries);
  const worktree = await configOf(fs, join(gitDir, 'config.worktree'));
  if (worktree === null) return no('config-unreadable');
  entries.push(...worktree);
  const unsafe = unsafeGitConfig(entries);
  if (unsafe.length > 0) return no(`config-${unsafe[0] as string}`);

  try {
    for (const path of [join(repo, '.gitattributes'), join(gitDir, 'info', 'attributes')]) {
      const text = await fs.read(path);
      if (text === null) continue;
      const found = unsafeGitAttributes(text);
      if (found.length > 0) return no(found[0] as string);
    }
    // Hooks are switched off through the environment whenever a command runs outside the container. A hook
    // that is there all the same is something the owner should have seen before this stops asking.
    const hooks = (await fs.list(join(gitDir, 'hooks'))).filter((name) => !name.toLowerCase().endsWith('.sample'));
    if (hooks.length > 0) return no('hooks-present');
    // Submodules are repositories of their own, with settings of their own that nothing here has read.
    if ((await fs.kind(join(repo, '.gitmodules'))) !== null) return no('submodules');
    if ((await fs.list(join(gitDir, 'modules'))).length > 0) return no('submodules');
    // Other working copies share this configuration but run with their own files.
    if ((await fs.list(join(gitDir, 'worktrees'))).length > 0 && verdict.kind !== 'read') return no('other-working-copies');
  } catch {
    return no('repository-unreadable');
  }

  if (verdict.kind !== 'network') return { ok: true, atom: { type: 'git', repo, kind: verdict.kind } };

  // Where it goes: the address written on the command line, or the one the named (or default) remote stands for.
  let address: string | null;
  const named = verdict.remote ?? null;
  if (named !== null && !looksLikeRemoteName(named)) {
    address = named;
  } else {
    let branch: string | null;
    try {
      const head = await fs.read(join(gitDir, 'HEAD'));
      branch = head === null ? null : branchOfHead(head);
    } catch {
      return no('repository-unreadable');
    }
    const name = named ?? defaultRemoteName(entries, branch, verdict.pushes === true);
    address = remoteAddress(entries, name, verdict.pushes === true);
    // A pull also sends nothing, but a fetch from one address and a push to another are two patterns.
    if (address === null) return no('remote-not-one-address');
  }
  const remote = normaliseRemoteUrl(address);
  if (remote === null) return no('address-not-https-or-ssh');
  return { ok: true, atom: { type: 'git', repo, kind: 'network', remote } };
}
