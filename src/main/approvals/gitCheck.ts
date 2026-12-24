import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { botWritableRoots, isGitPart } from '../../agent-host/tools/builtin/gitRoute';
import { classifyCommand } from '../../agent-host/tools/builtin/shellClassifier';
import type { CommandClassification, CommandPart } from '../../agent-host/tools/builtin/shellClassifier';
import type { ApprovalRequestInput } from '../../shared/approvals';
import {
  branchFileIsCommit,
  classifyGitArgs,
  GIT_KIND_FINDINGS,
  gitAttributesProblems,
  gitConfigProblems,
  gitIndexGitlinks,
  looksLikeRemoteName,
  normaliseRemoteUrl,
  packedRefsHave,
  packedRefsName,
  parseGitConfig,
  pathForms,
  pushAddress,
  pushConfigProblem,
  remoteAddress,
  unnamedRemoteAddress,
} from '../../shared/gitTrust';
import type { GitConfigEntry, GitKind, GitVerdict } from '../../shared/gitTrust';
import type { LearnedAtom } from '../../shared/learnedTrust';
import type { SandboxPolicy } from '../../shared/sandbox';

/**
 * What a Git command that would run outside the protective container is, for learned trust, and whether the
 * repository it runs in is one such a command may run in without the owner being asked.
 *
 * Decided here, in the main process, from the exact command the approval is bound to: the command line is read
 * again with the command classifier, the repository is found on disk, and its settings and state are read by
 * the app's own readers. Git itself is never started to find any of this out.
 *
 * The rule is an allowlist, at every step: a subcommand, an option, a setting, an attribute or a piece of
 * repository state passes only when it is known to be harmless (shared/gitTrust.ts holds the lists). Whatever
 * is not known, and whatever cannot be established, is a reason to ask the owner; nothing here ever turns
 * "unknown" into "fine".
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
  /** The same for a file that is not text. */
  bytes(path: string): Promise<Uint8Array | null>;
  /** The names in a folder, with what each is; an empty list when the folder is not there. Links are named, never followed. */
  entries(path: string): Promise<{ name: string; kind: 'dir' | 'file' | 'link' | 'other' }[]>;
}

const MAX_FILE_BYTES = 1_000_000;
/** An index larger than this is not read: the repository asks. */
const MAX_INDEX_BYTES = 64 * 1024 * 1024;
/** How much of a working folder is looked through for repositories and attributes files inside it. Past this, the command asks. */
export const MAX_WALK_ENTRIES = 100_000;
const MAX_WALK_DEPTH = 40;
const MAX_ATTRIBUTES_FILES = 500;

const missing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR';

async function plainFile(path: string, limit: number): Promise<boolean> {
  let info;
  try {
    info = await lstat(path);
  } catch (err) {
    if (missing(err)) return false;
    throw err;
  }
  // A link could lead to a file outside the places that were checked; a very large file is not a settings file.
  if (!info.isFile() || info.size > limit) throw new Error('not a plain file');
  return true;
}

/**
 * The real file system. What is a link is asked with `lstat` and with the entry types `readdir` hands out,
 * never by following anything.
 *
 * On Windows, Node (through libuv) reports a junction the same way as a symbolic link: `lstat` says
 * `isSymbolicLink()` for both kinds of reparse point (a symbolic link and a mount point, which is what a
 * junction is), and `readdir` with entry types says so for every reparse point there is. So `kind` is 'link'
 * for a junction and `entries` lists it as one; `mklink /J`, or `fs.symlink(target, path, 'junction')`, needs no
 * special right, which is why this matters. (gitCheck.test.ts makes a junction on Windows and checks both.)
 */
export const REAL_GIT_FS: GitCheckFs = {
  realpath: (path) => realpath(path),
  async kind(path) {
    try {
      const info = await lstat(path);
      return info.isSymbolicLink() ? 'link' : info.isDirectory() ? 'dir' : info.isFile() ? 'file' : 'other';
    } catch (err) {
      if (missing(err)) return null;
      throw err;
    }
  },
  async read(path) {
    return (await plainFile(path, MAX_FILE_BYTES)) ? readFile(path, 'utf8') : null;
  },
  async bytes(path) {
    return (await plainFile(path, MAX_INDEX_BYTES)) ? readFile(path) : null;
  },
  async entries(path) {
    try {
      const list = await readdir(path, { withFileTypes: true });
      return list.map((entry) => ({ name: entry.name, kind: entry.isSymbolicLink() ? ('link' as const) : entry.isDirectory() ? ('dir' as const) : entry.isFile() ? ('file' as const) : ('other' as const) }));
    } catch (err) {
      if (missing(err)) return [];
      throw err;
    }
  },
};

export type GitJudgement =
  /**
   * The command belongs to this pattern and nothing found stands in its way. `ownWords`: what it prints is
   * Git's own words and nothing anybody else wrote (`GitVerdict.ownWords`, in a repository that can start no
   * other program, which is what was just looked at).
   */
  | { ok: true; atom: Extract<LearnedAtom, { type: 'git' }>; ownWords?: true }
  /**
   * It is asked about. `why` is a short code for the record; it is never shown as a reason to allow anything.
   * `repository`: the reason is something about the repository or the private home folder (a setting, an
   * attribute, a hook, a state), which the card of an ordinary request may warn about. `concern`: the command
   * is Git but not one a rule could answer, and this is what a look at the repository it starts in found all
   * the same; for the card only. `kind`: the command itself is one a rule could answer (it is the place, the
   * repository or the address that stands in the way), and `start` is then the folder a `-C` leads to, as
   * text. `push`: something in the line sends, or cannot be told from something that does; said only where the
   * owner switched on that a push can be learned.
   */
  | { ok: false; why: string; repository?: true; concern?: string; kind?: GitKind; start?: string; push?: true };

type Asks = Extract<GitJudgement, { ok: false }>;
const no = (why: string): Asks => ({ ok: false, why });
const repo = (why: string): Asks => ({ ok: false, why, repository: true });

function insideOf(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** A folder on another computer or a device (`\\host\share`, `//host/share`, `\\.\`, `\\?\`): never opened from here. */
const elsewhere = (path: string): boolean => /^[\\/]{2}/.test(path);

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
  /** Whether the owner switched on that a push can be learned. Left out: a push is a command no rule could answer. */
  push?: boolean;
  fs?: GitCheckFs;
  /** Swapped in tests. */
  classify?: typeof classifyCommand;
}

/**
 * Whether a command line no rule could answer sends something, or could for all this reader knows: a `push`
 * somewhere in it, in whatever form, or a Git command whose name is not known. Used for one thing only: what the
 * owner's no to it takes away. So it says yes in doubt, and asking too often after a no is all a mistake can cost.
 */
function maySend(classification: CommandClassification, request: GitCheckInput['request']): boolean {
  if (classification.opaque || (request.findings ?? []).includes('publishes')) return true;
  return classification.parts.some(
    (part) => part.findings.includes('publishes') || /push/i.test(part.text) || (/^git(?:\.exe)?$/i.test(part.program) && part.args === undefined && !/^[a-z][a-z-]*$/.test(part.subcommand ?? '')),
  );
}

/** The Git part of a command line that is one Git command and nothing else, with its words; or the reason there is none. */
async function onlyGitPart(input: GitCheckInput, command: { command: string; cwd: string; shell: 'sh' | 'powershell' }, fs: GitCheckFs): Promise<{ part: CommandPart; args: string[]; verdict: Extract<GitVerdict, { learnable: true }> } | { why: string; git?: true; push?: true }> {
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
    return { why: 'unreadable-command', ...(input.push === true ? { push: true as const } : {}) };
  }
  const read = await gitPartOf(input, classification, fs);
  return 'why' in read && input.push === true && maySend(classification, input.request) ? { ...read, push: true } : read;
}

async function gitPartOf(input: GitCheckInput, classification: CommandClassification, fs: GitCheckFs): Promise<{ part: CommandPart; args: string[]; verdict: Extract<GitVerdict, { learnable: true }> } | { why: string; git?: true; push?: true }> {
  const { policy } = input;
  // One command line, one program: a line that also starts anything else is not a pattern.
  if (classification.parts.length !== 1) return { why: 'more-than-git' };
  const part = classification.parts[0] as CommandPart;
  // Git named by a path on another computer is not looked up from here: looking would be a connection to it.
  if (part.programPath !== undefined && elsewhere(part.programPath)) return { why: 'not-git' };
  let git: boolean;
  try {
    git = await isGitPart(part, { botWritable: botWritableRoots(policy), realpath: (path) => fs.realpath(path) });
  } catch {
    git = false;
  }
  if (!git) return { why: 'not-git' };
  if (part.args === undefined) return { why: 'words-not-certain', git: true };
  const verdict = classifyGitArgs(part.args, { push: input.push === true });
  if (!verdict.learnable) return { why: `git-${verdict.why}`, git: true };
  // The labels as the main process reads them now, and as the agent host read them when it asked: both must be
  // ones this kind of command always carries. Any other label is something this one command does differently.
  const allowed = GIT_KIND_FINDINGS[verdict.kind];
  for (const finding of [...classification.findings, ...(input.request.findings ?? [])]) if (!allowed.includes(finding)) return { why: `finding-${finding}`, git: true };
  return { part, args: part.args, verdict };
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
 * What in a `.git` folder makes Git read another folder's settings or objects, or carry on with a step
 * somebody wrote down earlier. Any of these being there is a reason to ask, whatever it holds.
 */
const STATE_THAT_ASKS: readonly string[] = [
  // Settings, refs and objects are then read from the folder this names.
  'commondir',
  // Another repository's objects become readable through this one.
  'objects/info/alternates',
  'objects/info/http-alternates',
  'info/grafts',
  // Work that is half done: the rest of it is a list of steps in a file, and a step can be a command.
  'rebase-merge',
  'rebase-apply',
  'sequencer',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
  'BISECT_START',
  'BISECT_RUN',
  // Repositories inside this one, and other working folders of it: each runs under files nothing here has read.
  'modules',
  'worktrees',
  // Settings for one working folder. Git reads this file only where the repository's own settings switch it on,
  // and those that do ask anyway: here it says something that Git does not see, so nothing in it may be taken
  // for the address a command goes to.
  'config.worktree',
  // Where old versions of Git kept the addresses of other repositories. Git still looks there for a name, or for
  // the short form of an ssh address, that the settings do not have, and goes to the address in the file.
  'remotes',
  'branches',
];

/** Of these, the folders that Git makes itself and leaves behind empty. An empty one says nothing. */
const EMPTY_SAYS_NOTHING: ReadonlySet<string> = new Set(['modules', 'worktrees', 'remotes', 'branches']);

/** Whether a folder is laid out as a repository itself (what `.git` holds, without being called `.git`). */
async function looksLikeRepository(fs: GitCheckFs, dir: string): Promise<boolean> {
  return (await fs.kind(join(dir, 'HEAD'))) !== null && (await fs.kind(join(dir, 'objects'))) !== null && (await fs.kind(join(dir, 'refs'))) !== null;
}

/**
 * Looks through the working folder for what makes Git behave differently in part of it, or reach out of it:
 * another repository (any `.git` below the top), attributes files, and links. Bounded: a folder too large to
 * look through is a reason to ask, not a reason to stop looking and pass.
 */
async function walkWorkingFolder(fs: GitCheckFs, top: string): Promise<string | null> {
  let seen = 0;
  let attributes = 0;
  const queue: { dir: string; depth: number }[] = [{ dir: top, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.pop() as { dir: string; depth: number };
    const entries = await fs.entries(dir);
    seen += entries.length;
    if (seen > MAX_WALK_ENTRIES) return 'working-folder-too-large';
    for (const entry of entries) {
      // Names are compared without regard to case: on Windows and on a Mac `.GIT` is `.git` to Git.
      const name = entry.name.toLowerCase();
      if (name === '.git') {
        if (dir === top && entry.name === '.git') continue;
        return 'repository-inside';
      }
      if (name === '.gitattributes') {
        attributes += 1;
        if (attributes > MAX_ATTRIBUTES_FILES || entry.kind !== 'file') return 'attributes-unreadable';
        const text = await fs.read(join(dir, entry.name));
        const found = text === null ? [] : gitAttributesProblems(text);
        if (found.length > 0) return found[0] as string;
        continue;
      }
      // A link, to a folder or to a file: Git outside the container follows it wherever it leads, so `add`
      // would read files from there into the repository and `diff` would print them. Where a link leads is not
      // looked up: any link asks. (On Windows a junction is listed as a link too; see `REAL_GIT_FS`.)
      if (entry.kind === 'link') return 'link-in-working-folder';
      // Git reads a `.gitmodules` and a `.lfsconfig` at the top only; one further down is a file like any other.
      if (entry.kind === 'dir') {
        if (depth + 1 > MAX_WALK_DEPTH) return 'working-folder-too-large';
        queue.push({ dir: join(dir, entry.name), depth: depth + 1 });
      }
    }
  }
  return null;
}

/**
 * Looks through all of `.git` for links. Under `objects` (a pack folder, a folder of loose objects, a pack file
 * or one object that is really somewhere else) a link makes Git read another place's content just as
 * `alternates` does. Under `logs` and `refs` it makes Git write there: a commit adds a line to a file in `logs`,
 * and that line holds the name the settings give and the words of the commit. So no folder is left out. Bounded
 * like the look through the working folder: past the bound the answer is "ask", never "nothing found".
 */
async function walkGitFolder(fs: GitCheckFs, gitDir: string): Promise<string | null> {
  let seen = 0;
  const queue: { dir: string; depth: number }[] = [{ dir: gitDir, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.pop() as { dir: string; depth: number };
    const entries = await fs.entries(dir);
    seen += entries.length;
    if (seen > MAX_WALK_ENTRIES) return 'git-folder-too-large';
    for (const entry of entries) {
      if (entry.kind === 'link') return 'link-in-git-folder';
      if (entry.kind !== 'dir') continue;
      if (depth + 1 > MAX_WALK_DEPTH) return 'git-folder-too-large';
      queue.push({ dir: join(dir, entry.name), depth: depth + 1 });
    }
  }
  return null;
}

/**
 * Judges one request for a command outside the container. See the top of this file.
 *
 * What is looked at, in this order:
 * 1. the command line: exactly one part, that part is Git itself, every word known as written, a subcommand
 *    and options that are all on the lists of a kind that can be learned, and no label beyond what that kind
 *    always carries;
 * 2. every word as a path, as text and before anything is opened: a word that is rooted, on a drive, on
 *    another computer, in a home folder, or that climbs out of the bot's folder, asks. The folder the command
 *    starts in and every `-C` are held to the same, then resolved on disk and held to it again;
 * 3. the repository: the nearest folder upwards, within the bot's folder, that has a real `.git` folder; no
 *    folder on the way may itself be laid out as a repository;
 * 4. what takes long to look at: `.git` itself (no link anywhere in it), attributes in
 *    `.git/info`, hooks that are present, a `.gitmodules`, an `.lfsconfig`, a repository inside this one
 *    (recorded in the index), and the whole working folder (another `.git`, attributes files, any link);
 * 5. last, immediately before the answer, what a rule most depends on: the private home folder commands are
 *    given (its Git settings files may say who a commit is by and nothing else; no attributes file; nothing
 *    under `.ssh`), what in `.git` points Git at another folder or another address or holds a half-done step
 *    (a `config.worktree` and anything in `remotes` or `branches` among it), and `config`, which may hold only
 *    settings on the list;
 * 6. for a command that fetches: the one address it comes from, which must be https or ssh. Where the command
 *    names no remote, every remote it could go to must be that one address (`unnamedRemoteAddress`). For a push,
 *    where the owner switched on that one can be learned: the one address it goes to, that the branch it names is
 *    a branch here, spelled exactly so and the only thing of that name, and nothing that stands for another, and
 *    that no setting sends it to another branch or sends more along.
 */
export async function judgeGitRequest(input: GitCheckInput): Promise<GitJudgement> {
  const fs = input.fs ?? REAL_GIT_FS;
  const command = commandOf(input.request.payload);
  if (command === null) {
    // Also one that is given text to read: no rule answers it, and what sends still sends.
    const line = (input.request.payload as { command?: unknown } | null | undefined)?.command;
    return { ...no('not-a-git-command'), ...(input.push === true && typeof line === 'string' && /push/i.test(line) ? { push: true as const } : {}) };
  }
  const read = await onlyGitPart(input, command, fs);
  if ('why' in read) {
    const answer: Asks = { ok: false, why: read.why, ...(read.push === true ? { push: true as const } : {}) };
    if (read.git !== true) return answer;
    // Git, but not a command a rule could answer. The owner is asked; what the repository it starts in holds is
    // looked at all the same, so the card can say so. Nothing is opened unless the folder is, as text, the bot's.
    if (elsewhere(command.cwd) || !insideOf(resolve(input.policy.workspaceRoot), resolve(command.cwd))) return answer;
    const place = await inspectPlace(fs, input.policy, command.cwd, []);
    return 'found' in place && place.found.repository === true ? { ...answer, concern: place.found.why } : answer;
  }
  const { verdict, args } = read;
  // From here on the command itself is one a rule could answer; whatever stands in the way is the place.
  let start: string | undefined;
  const asks = (found: Asks): Asks => ({ ...found, kind: verdict.kind, ...(start !== undefined ? { start } : {}) });

  // As text first: nothing is opened until the words have been read. A path on another computer would be a
  // connection made by this process, with the account's own sign-in, before anybody was asked.
  const lexicalRoot = resolve(input.policy.workspaceRoot);
  let lexicalStart = resolve(command.cwd);
  if (elsewhere(command.cwd) || !insideOf(lexicalRoot, lexicalStart)) return asks(no('outside-the-bots-folder'));
  for (const dir of verdict.dirs) {
    if (pathForms(dir).rooted) return asks(no('outside-the-bots-folder'));
    lexicalStart = resolve(lexicalStart, dir);
    if (!insideOf(lexicalRoot, lexicalStart)) return asks(no('outside-the-bots-folder'));
  }
  if (verdict.dirs.length > 0) start = lexicalStart;
  for (const word of args) {
    const forms = pathForms(word);
    if (forms.rooted) return asks(no('path-not-inside-the-bots-folder'));
    for (const piece of forms.climbs) if (!insideOf(lexicalRoot, resolve(lexicalStart, piece))) return asks(no('path-not-inside-the-bots-folder'));
  }

  const place = await inspectPlace(fs, input.policy, command.cwd, verdict.dirs);
  if ('found' in place) return asks(place.found);
  const { top, gitDir, entries } = place;

  if (verdict.kind === 'read' || verdict.kind === 'local') return { ok: true, atom: { type: 'git', repo: top, kind: verdict.kind }, ...(verdict.ownWords === true ? { ownWords: true as const } : {}) };
  if (verdict.kind === 'push') {
    const branch = verdict.branch as string;
    const to = verdict.remote as string;
    const problem = pushConfigProblem(entries, branch);
    if (problem !== null) return asks(repo(problem));
    try {
      const problem = await branchProblem(fs, gitDir, branch);
      if (problem !== null) return asks(problem);
    } catch {
      return asks(repo('repository-unreadable'));
    }
    const target = looksLikeRemoteName(to) ? pushAddress(entries, to) : to;
    if (target === null) return asks(no('remote-not-one-address'));
    const remote = normaliseRemoteUrl(target);
    if (remote === null) return asks(no('address-not-https-or-ssh'));
    return { ok: true, atom: { type: 'git', repo: top, kind: 'push', remote, branch } };
  }

  // Where it fetches from: the address written on the command line, or the one the named (or default) remote
  // stands for. Only the repository's own settings are read for this: the private home may hold none that could
  // change it. They were read last (see `inspectPlace`), so this is the address as it stands now.
  let address: string | null;
  const named = verdict.remote ?? null;
  if (named !== null && !looksLikeRemoteName(named)) {
    address = named;
  } else {
    address = named !== null ? remoteAddress(entries, named) : unnamedRemoteAddress(entries);
    if (address === null) return asks(no('remote-not-one-address'));
  }
  const remote = normaliseRemoteUrl(address);
  if (remote === null) return asks(no('address-not-https-or-ssh'));
  return { ok: true, atom: { type: 'git', repo: top, kind: verdict.kind, remote } };
}

/**
 * Every file or link under `.git/refs` with this name, upper and lower case not told apart, as it is spelled on
 * disk. Read from the folder listings and never by opening the name: on Windows `refs/heads/main` opens a file
 * called `Main`, which to Git is another branch, or no branch of the name `main` at all. A link in place of a
 * folder on the way is listed as far as it goes.
 */
async function refsSpelled(fs: GitCheckFs, gitDir: string, name: string): Promise<{ name: string; kind: string }[]> {
  const found: { name: string; kind: string }[] = [];
  let folders = [''];
  const parts = name.split('/');
  for (const [index, part] of parts.entries()) {
    const next: string[] = [];
    for (const folder of folders) {
      for (const entry of await fs.entries(join(gitDir, 'refs', folder))) {
        if (entry.name.toLowerCase() !== part.toLowerCase()) continue;
        const path = folder === '' ? entry.name : `${folder}/${entry.name}`;
        if (entry.kind === 'dir') next.push(path);
        else if (entry.kind === 'link' || index === parts.length - 1) found.push({ name: path, kind: entry.kind });
      }
    }
    folders = next;
  }
  return found;
}

/**
 * What stands between the branch a push names and the branch Git would send to; null when nothing does. Git looks
 * the word up among everything it calls a ref: a branch, a tag, another computer's branch. It then sends to the
 * name of what it found, and where that is only a pointer, to the name it points at.
 */
async function branchProblem(fs: GitCheckFs, gitDir: string, branch: string): Promise<Asks | null> {
  const packed = (await fs.read(join(gitDir, 'packed-refs'))) ?? '';
  const spelled = await refsSpelled(fs, gitDir, `heads/${branch}`);
  if (spelled.some((ref) => ref.name !== `heads/${branch}` || ref.kind !== 'file')) return repo('push-name-not-one-branch');
  if (spelled.length > 0) {
    if (!branchFileIsCommit((await fs.read(join(gitDir, 'refs', 'heads', ...branch.split('/')))) ?? '')) return no('push-not-a-branch-here');
  } else if (!packedRefsHave(packed, branch)) return no('push-not-a-branch-here');
  for (const other of [branch, `tags/${branch}`, `remotes/${branch}`, `remotes/${branch}/HEAD`]) {
    if (packedRefsName(packed, other) || (await refsSpelled(fs, gitDir, other)).length > 0) return repo('push-name-not-one-branch');
  }
  return null;
}

/**
 * Steps 3 to 5 of `judgeGitRequest`: the repository a command would start in and the private home folder, as
 * they are on disk now. Either what was found that makes a rule not apply, or the repository and its settings.
 * The caller has already held `cwd` and `dirs` to the bot's folder as text.
 */
async function inspectPlace(
  fs: GitCheckFs,
  policy: GitCheckInput['policy'],
  cwd: string,
  dirs: readonly string[],
): Promise<{ found: Asks } | { top: string; gitDir: string; entries: GitConfigEntry[] }> {
  const found = await inspectPlaceInner(fs, policy, cwd, dirs);
  return 'ok' in found ? { found } : found;
}

async function inspectPlaceInner(
  fs: GitCheckFs,
  policy: GitCheckInput['policy'],
  cwd: string,
  dirs: readonly string[],
): Promise<Asks | { top: string; gitDir: string; entries: GitConfigEntry[] }> {
  let root: string;
  let start: string;
  try {
    root = await fs.realpath(policy.workspaceRoot);
    start = await fs.realpath(cwd);
    if (!insideOf(root, start)) return no('outside-the-bots-folder');
    for (const dir of dirs) {
      start = await fs.realpath(resolve(start, dir));
      if (!insideOf(root, start)) return no('outside-the-bots-folder');
    }
  } catch {
    return no('folder-not-found');
  }

  // The repository: the nearest folder upwards that has a real `.git` folder, never above the bot's own folder.
  // A folder on the way that is itself laid out as a repository would be the one Git uses, with its own settings.
  let top: string | null = null;
  try {
    for (let at = start; ; at = resolve(at, '..')) {
      if (await looksLikeRepository(fs, at)) return repo('folder-laid-out-as-a-repository');
      const kind = await fs.kind(join(at, '.git'));
      if (kind === 'dir') {
        top = at;
        break;
      }
      // A `.git` file or link names a repository kept somewhere else.
      if (kind !== null) return repo('git-folder-is-not-a-folder');
      if (at === root || resolve(at, '..') === at) break;
    }
  } catch {
    return no('folder-not-found');
  }
  if (top === null) return no('no-repository');
  const gitDir = join(top, '.git');

  // The order from here on is: what takes long first, what a rule most depends on last. Looking through a
  // large working folder takes time, and a bot that can write the repository can write it in that time. So the
  // settings, the state and the private home folder are read after it, immediately before the answer.

  // 1. The working folder, and what lies in `.git` besides settings and state.
  try {
    // With links followed, `.git` is still exactly there, and everything in it, however deep, is a real folder
    // or file of its own.
    if ((await fs.realpath(gitDir)) !== gitDir) return repo('git-folder-is-not-a-folder');
    if ((await fs.kind(join(gitDir, 'objects'))) !== 'dir' || (await fs.kind(join(gitDir, 'refs'))) !== 'dir' || (await fs.kind(join(gitDir, 'HEAD'))) !== 'file') return repo('git-folder-is-not-a-folder');
    const linked = await walkGitFolder(fs, gitDir);
    if (linked !== null) return repo(linked);
    const info = await fs.read(join(gitDir, 'info', 'attributes'));
    const infoProblems = info === null ? [] : gitAttributesProblems(info);
    if (infoProblems.length > 0) return repo(infoProblems[0] as string);
    // Hooks are switched off through the environment whenever a command runs outside the container. A hook
    // that is there all the same is something the owner should have seen before this stops asking.
    const hooks = (await fs.entries(join(gitDir, 'hooks'))).filter((entry) => !entry.name.toLowerCase().endsWith('.sample'));
    if (hooks.length > 0) return repo('hooks-present');
    // Submodules are repositories of their own, and Git LFS talks to an address of its own: both are set up by
    // a file at the top of the working folder, which whoever can write there can write.
    if ((await fs.kind(join(top, '.gitmodules'))) !== null) return repo('submodules');
    if ((await fs.kind(join(top, '.lfsconfig'))) !== null) return repo('lfs-settings');
    // A repository inside this one. Recorded in the index, Git starts itself inside it, under its settings,
    // for commands as plain as `status`; not recorded yet, the next `add` records it.
    const index = await fs.bytes(join(gitDir, 'index'));
    if (index !== null && gitIndexGitlinks(index) !== 'none') return repo('repository-inside');
    const walked = await walkWorkingFolder(fs, top);
    if (walked !== null) return repo(walked);
  } catch {
    return repo('repository-unreadable');
  }

  // 2. The private home commands run with. The bot can write there, and Git reads its per-user settings, its
  // attributes and (through ssh) its keys and hosts from there. The settings may say who a commit is by; a
  // remote, a branch, an address rewrite or anything else there would change where a command goes or what it
  // starts, behind a repository that looks clean.
  const home = join(policy.scratchDir, 'home');
  try {
    for (const path of [join(home, '.gitconfig'), join(home, '.config', 'git', 'config')]) {
      const entries = await configOf(fs, path);
      if (entries === null) return repo('home-config-unreadable');
      const problems = gitConfigProblems(entries, 'home');
      if (problems.length > 0) return repo(`home-config-${problems[0] as string}`);
    }
    if ((await fs.kind(join(home, '.config', 'git', 'attributes'))) !== null) return repo('home-attributes');
    if ((await fs.kind(join(home, '.gitattributes'))) !== null) return repo('home-attributes');
    const ssh = await fs.kind(join(home, '.ssh'));
    if (ssh !== null && (ssh !== 'dir' || (await fs.entries(join(home, '.ssh'))).length > 0)) return repo('home-ssh-settings');
  } catch {
    return repo('home-config-unreadable');
  }

  // 3. What in `.git` makes Git read another folder or carry on with a step somebody wrote down.
  try {
    for (const name of STATE_THAT_ASKS) {
      const kind = await fs.kind(join(gitDir, name));
      if (kind === null) continue;
      if (EMPTY_SAYS_NOTHING.has(name) && kind === 'dir' && (await fs.entries(join(gitDir, name))).length === 0) continue;
      return repo(`state-${name.replace(/[^A-Za-z]+/g, '-').toLowerCase()}`);
    }
  } catch {
    return no('folder-not-found');
  }

  // 4. The settings, last of all.
  const main = await fs.read(join(gitDir, 'config')).then(
    (text) => text,
    () => undefined,
  );
  // A repository always has a configuration file. One without, or with one that cannot be read, is not judged.
  if (main === undefined || main === null) return repo('config-unreadable');
  const parsedMain = parseGitConfig(main);
  if (!parsedMain.ok) return repo('config-unreadable');
  const { entries } = parsedMain;
  const problems = gitConfigProblems(entries, 'repository');
  if (problems.length > 0) return repo(`config-${problems[0] as string}`);
  return { top, gitDir, entries };
}
