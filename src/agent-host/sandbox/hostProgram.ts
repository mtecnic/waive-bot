import { mkdir, readdir } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import type { CommandResult } from '../../shared/sandbox';
import { isSecretName } from './env';
import { outsideBotFolders, withoutBotFolders } from './hostProbe';
import { createProbe } from './interpreters';
import { DEFAULT_MAX_STDERR_BYTES, DEFAULT_MAX_STDOUT_BYTES, spawnBounded } from './proc';

/**
 * Programs the app itself starts on the owner's computer: git for review
 * worktrees, docker for the container backend, one of the owner's coding
 * programs. None of them is a bot's command and none is handed to a shell as
 * a command string: the program file and every argument are named one by
 * one, the environment is exactly what the caller built, and time, output
 * and the process tree are bounded like any other child of the host.
 *
 * One exception in form, not in substance, on Windows: a program that is a
 * `.cmd` or `.bat` file (what npm installs) can only be run by cmd.exe. The
 * process starter puts cmd.exe in front of it and writes the same file and
 * the same arguments into one line that cmd cannot read as anything else
 * (winCommand.ts). Callers here still name a file and its arguments.
 *
 * What such a program prints is untrusted: it is text from a repository, a
 * container or another vendor's agent.
 */
export interface HostProgramSpec {
  /** Absolute path of the program. A bare name is refused: PATH is looked at once, by `findProgram`, never by the spawn. */
  file: string;
  args: readonly string[];
  /** Absolute path of an existing folder. */
  cwd: string;
  /**
   * The complete environment. Nothing is inherited beyond it. The folders of the bots are taken off its PATH: what
   * the program looks up there itself (the `node` of a script npm installed) must not be a file of theirs.
   */
  env: Record<string, string>;
  /** Written to the program's standard input, which is then closed. */
  stdin?: string;
  timeoutMs: number;
  /** Default 2 MB. */
  maxStdoutBytes?: number;
  /** Default 512 KB. */
  maxStderrBytes?: number;
  /** Stops the program and everything it started. */
  signal?: AbortSignal;
  /** Receives standard output as it arrives (what was kept under the cap), for progress. */
  onStdout?(text: string): void;
}

/** `exitCode` is null when the program did not start, was stopped or ran out of time; `stderr` then says which. */
export type HostProgramResult = CommandResult;

const refused = (stderr: string): HostProgramResult => ({ exitCode: null, stdout: '', stderr, truncated: false, timedOut: false, cancelled: false, durationMs: 0 });

/** Runs one program to its end. Never rejects. */
export async function runHostProgram(spec: HostProgramSpec): Promise<HostProgramResult> {
  if (!isAbsolute(spec.file)) return refused('The program was not started: it was not named by its full path.');
  if (!isAbsolute(spec.cwd)) return refused('The program was not started: its folder was not named by its full path.');
  if (spec.file.includes('\0') || spec.cwd.includes('\0') || spec.args.some((arg) => arg.includes('\0'))) return refused('The program was not started: one of its arguments cannot be passed on.');
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(spec.env)) if (!value.includes('\0') && !name.includes('=') && name !== '') env[name] = value;
  const onStdout = spec.onStdout;
  return spawnBounded(
    {
      file: spec.file,
      args: [...spec.args],
      cwd: spec.cwd,
      env: await withoutBotFolders(env),
      ...(spec.stdin !== undefined ? { stdin: spec.stdin } : {}),
      timeoutMs: spec.timeoutMs,
      maxStdoutBytes: spec.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES,
      maxStderrBytes: spec.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES,
    },
    spec.signal ?? new AbortController().signal,
    onStdout === undefined
      ? undefined
      : (chunk) => {
          if (chunk.stream === 'stdout') onStdout(chunk.text);
        },
  );
}

/**
 * The absolute path of a program on the host's own PATH, or null. Looked up
 * here, once, so that what is started is a file somebody can be shown, not
 * whatever a name resolves to at the moment of the spawn. A file in a bot's folder is passed over for the next on
 * PATH. Every call looks afresh; `createHostProbe` is the look that remembers.
 */
export function findProgram(name: string, options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {}): Promise<string | null> {
  // One file name, never a path: a caller that has a path does not need a lookup.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) return Promise.resolve(null);
  const platform = options.platform ?? process.platform;
  return createProbe({ platform, env: options.env ?? process.env, trusted: (file) => outsideBotFolders(file, platform), startEnv: (env) => withoutBotFolders(env, platform) })(name);
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

export interface GitRunOptions {
  /** The folder git works in: the owner's repository or one of its worktrees. */
  cwd: string;
  stdin?: string;
  /** Default 60 s. */
  timeoutMs?: number;
  maxStdoutBytes?: number;
  signal?: AbortSignal;
  /** Extra variables for this one call (for example GIT_INDEX_FILE). They cannot replace the hardening ones. */
  env?: Record<string, string>;
}

/**
 * git, started so that nothing in a repository or on the computer can make
 * it run other code. The folder a bot works in is untrusted: its
 * `.git/config` can name a hook folder, a file-system monitor, a pager or an
 * external diff program, and each of those is a program git would start.
 */
export interface GitRunner {
  readonly gitPath: string;
  /**
   * Runs `git <hardening options> <args>`. Never rejects.
   *
   * A command that shows differences (`diff`, `show`, `log -p`) must also pass `--no-ext-diff` and
   * `--no-textconv`: with the external diff program set to nothing, git stops with an error rather than
   * falling back, so a caller that forgets the flag gets a failure, never somebody else's program.
   */
  run(args: readonly string[], options: GitRunOptions): Promise<HostProgramResult>;
  /** "2.43.0", or null when the program does not answer like git. */
  version(): Promise<string | null>;
  /**
   * The settings in this repository's own configuration that would make git start a program which the
   * options above do not already switch off (a filter, a text converter, a merge driver, a credential
   * helper, an alias, an include of another file). Empty means none were found. A caller that is about to
   * add, check out or merge in a folder a bot can write to asks this first and does not go on when
   * anything is listed. Reading the configuration starts nothing. Null when it could not be read.
   */
  unsafeConfig(cwd: string): Promise<string[] | null>;
}

/**
 * Names of configuration keys (as git lists them: section and key in lower case, a subsection as written)
 * that name a program for git to run, or pull in configuration from somewhere else. The four that the
 * command-line options already override are left out.
 */
const PROGRAM_CONFIG_KEYS: readonly RegExp[] = [
  /^filter\..*\.(clean|smudge|process)$/,
  /^diff\..*\.(textconv|command)$/,
  /^merge\..*\.driver$/,
  /^mergetool\..*\.cmd$/,
  /^difftool\..*\.cmd$/,
  /^core\.(sshcommand|editor|gitproxy|askpass|alternaterefscommand)$/,
  /^sequence\.editor$/,
  /^credential\.(.*\.)?helper$/,
  /^gpg\.(.*\.)?program$/,
  /^alias\./,
  /^include\.path$/,
  /^includeif\..*\.path$/,
  /^uploadpack\.packobjectshook$/,
  /^submodule\..*\.update$/,
  /^protocol\.ext\.allow$/,
  /^remote\..*\.(receivepack|uploadpack|vcs)$/,
  /^browser\..*\.cmd$/,
  /^man\..*\.cmd$/,
  /^pager\./,
  /^interactive\.difffilter$/,
  /^sendemail\./,
  /^instaweb\./,
];

/** Which of the listed key names would start a program. Exported for the table test. */
export function unsafeGitConfigKeys(names: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of names) {
    const name = raw.trim();
    if (name === '') continue;
    // The section and the key are case-insensitive; a subsection (between the dots) is not, and is kept as written.
    const first = name.indexOf('.');
    const last = name.lastIndexOf('.');
    const folded = first === -1 ? name.toLowerCase() : `${name.slice(0, first).toLowerCase()}${name.slice(first, last)}${name.slice(last).toLowerCase()}`;
    if (PROGRAM_CONFIG_KEYS.some((pattern) => pattern.test(folded))) out.add(folded);
  }
  return [...out].sort();
}

export const GIT_DEFAULT_TIMEOUT_MS = 60_000;

/** Set on every call, after anything the caller passed, so none of them can be replaced. */
export const GIT_HARDENING_ENV: Readonly<Record<string, string>> = {
  // No /etc/gitconfig and no ~/.gitconfig: aliases, helpers and include paths there are not this app's to run.
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '',
  // Nobody is at a terminal: a question about a password would wait until the timeout.
  GIT_TERMINAL_PROMPT: '0',
  // No system-wide attributes file either (it can name filters).
  GIT_ATTR_NOSYSTEM: '1',
  // Reading a repository must not write to it behind the owner's back.
  GIT_OPTIONAL_LOCKS: '0',
};

/**
 * The options that go before every sub-command. Given on the command line
 * they outrank the repository's own configuration, which is where a hostile
 * folder would set them.
 */
export function gitHardeningArgs(emptyDir: string): string[] {
  return [
    '-c',
    `core.hooksPath=${emptyDir}`,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.pager=cat',
    '-c',
    'diff.external=',
    // The two below are not about hostile folders but about Windows, and are harmless elsewhere. A review copy
    // lives several folders deep inside `.git`, and without long paths git on Windows stops at 260 characters
    // ("Filename too long"). And a copy must hold the owner's files byte for byte: with autocrlf on (the
    // default of Git for Windows) every line ending would be rewritten on the way in or out, and each file
    // would show as changed from top to bottom.
    '-c',
    'core.longpaths=true',
    '-c',
    'core.autocrlf=false',
  ];
}

/**
 * The same protection for a Git the app does not start itself: a bot's own command line, run outside the
 * Windows container on the owner's yes (tools/builtin/gitRoute.ts). The app must not rewrite that command, so
 * the settings travel in the environment, where Git reads them as if they had been given with `-c`
 * (GIT_CONFIG_COUNT and its numbered pairs). They outrank the configuration of the repository and of the
 * private home folder, which are files the bot can write.
 *
 * - `core.hooksPath` names a folder that is and stays empty: no hook of the repository runs.
 * - `core.fsmonitor=false`: Git does not start the "file system monitor" program a repository may name.
 * - `core.pager=cat`, with GIT_PAGER and PAGER: no pager program is started.
 * - GIT_TERMINAL_PROMPT=0: no waiting for a password nobody can type.
 * - GIT_EDITOR and GIT_SEQUENCE_EDITOR are ":" (Git's own word for "no editor"), and GIT_ASKPASS is `echo`:
 *   the editor and the password program a repository's settings may name are not started.
 * - `safe.bareRepository=explicit`: a folder that is merely laid out like a repository (a `HEAD`, `objects`
 *   and `refs` of its own, without being called `.git`) is not taken for one. Without this, a command started
 *   in such a folder runs under that folder's settings, not under those of the repository around it.
 * - `diff.ignoreSubmodules=all` and `submodule.recurse=false`: `status` and `diff` do not start Git inside a
 *   repository that lies within this one, where it would run under that repository's own settings. (Measured
 *   with Git 2.43: this holds for `status` and `diff` as they are, not for `add`, `describe --dirty` or an
 *   explicit `--ignore-submodules=none`, which is why learned trust also asks whenever such a repository is
 *   there at all; approvals/gitCheck.ts.)
 * - GIT_LFS_SKIP_SMUDGE=1: where Git LFS is installed, a checkout does not make it download anything. What a
 *   fetch brought in can mark files for LFS and name the address LFS fetches them from, so a `pull` or a
 *   `merge` would otherwise talk to an address nobody was shown. The files stay as their short pointers;
 *   `git lfs pull` fetches them, and is asked about like any other command.
 *
 * - Settings that would make Git start a program named in the repository's own settings, each pinned to the
 *   value Git uses when nothing is set, so that a setting a bot wrote into the repository is outranked (each
 *   tried with Git 2.43 in learnedTrust/gitReal.test.ts: without the pin the repository's program runs, with
 *   it it does not):
 *   `core.sshCommand=ssh` (the program for ssh addresses; a `GIT_SSH` the owner set does not reach a bot's
 *   command in the first place, so this is what ran before);
 *   `gpg.program=gpg`, `gpg.ssh.program=ssh-keygen`, `gpg.x509.program=gpgsm`, and with them
 *   `commit.gpgSign=false`, `tag.gpgSign=false`, `push.gpgSign=false`, `log.showSignature=false` and
 *   `merge.verifySignatures=false`: nothing is signed or checked against a signature unless the command line
 *   itself asks for it, and then by Git's usual programs;
 *   `protocol.ext.allow=never`: an address of the form `ext::<command>` runs that command, and a repository
 *   could otherwise switch that on for itself;
 *   `init.templateDir`, the empty folder again: `git init` and `git clone` copy hooks and a `config` file out
 *   of a template folder, and the private home folder's settings could name one a bot filled;
 *   `core.attributesFile`, a file in the empty folder that is never there: the per-user attributes file in
 *   the private home folder, through which a bot could hand every file of every repository to a filter, is
 *   not read.
 * - GIT_PROXY_COMMAND, empty: the program for `git://` addresses a repository may name (`core.gitProxy`) is
 *   not started. This one is an environment variable and not a pinned setting because for this setting Git
 *   takes the first value it reads, which is the repository's (tried: a pinned `core.gitProxy=none` loses).
 *   An empty value does it on Linux and macOS; whether Windows hands an empty variable on is not known, and
 *   where it does not, nothing is lost and nothing gained.
 *
 * - GIT_NO_REPLACE_OBJECTS=1 and `core.commitGraph=false`: Git takes no other commit in the place of the one that
 *   is asked for (`refs/replace`), and works out what came before a commit from the commits themselves, not from
 *   the summary file `objects/info/commit-graph`. Both are files a bot can write, and with either a plain push
 *   that Git should refuse overwrote the other side's commits (tried, with and without). A loose object file
 *   rewritten in place does the same and cannot be ruled out from here: Git does not compare it with its name.
 *
 * What this does NOT cover, and cannot from outside the command: a command line that sets these itself
 * (`git -c core.hooksPath=…`, which the owner sees on the card), and the settings through which a repository
 * can make Git start a program that have no harmless value to pin them to: an alias, a filter, a diff or merge
 * driver of the repository's own, a credential helper (pinning it would take the owner's own helper away), and
 * `diff.external` (tried: with an empty value Git tries to start a program with an empty name, and every
 * `git diff` fails). For those, learned trust reads the repository's settings itself and asks (gitCheck.ts),
 * and the card of an ordinary request says what was found.
 *
 * `byRule` is for a command that a learned rule answered, so nobody saw it. Then more holds, whatever is written
 * between the check and the start:
 * - GIT_DIR and GIT_WORK_TREE name the repository that was looked at, so Git looks for none itself. Should it no
 *   longer take that one for a repository, it stops, where otherwise it would use the next one above, under that
 *   one's settings. (A limit on how far up it looks is not enough: a second repository can lie below the limit.)
 * - `gc.auto=0` and `maintenance.auto=false`: tidying up at the end of a commit or a fetch is a second Git, which
 *   reads the repository's settings anew, long after they were looked at.
 * - `core.sshCommand=ssh -F none`: ssh reads no settings file. One in the private home folder can name a program.
 * - The three programs for signatures are named as a file that is never there. A signed tag that is merged, or a
 *   log that is asked for signatures, starts none of them, and so none of what their settings in the private home
 *   folder (`.gnupg/gpg.conf`) could start. Git then says of a signature that it could not be checked.
 *
 * No numbered value here is empty: Git ends when a numbered value is missing, and Windows may drop a variable
 * with an empty value.
 */
export function gitHardeningConfigEnv(emptyDir: string, byRule?: { repository: string }): Record<string, string> {
  const signatures = (program: string): string => (byRule === undefined ? program : `${emptyDir}/none`);
  const settings: [string, string][] = [
    ['core.hooksPath', emptyDir],
    ['core.fsmonitor', 'false'],
    ['core.pager', 'cat'],
    ['safe.bareRepository', 'explicit'],
    ['diff.ignoreSubmodules', 'all'],
    ['submodule.recurse', 'false'],
    // For a rule without any settings file: the private home folder has one a bot can write.
    ['core.sshCommand', byRule === undefined ? 'ssh' : 'ssh -F none'],
    ['gpg.program', signatures('gpg')],
    ['gpg.ssh.program', signatures('ssh-keygen')],
    ['gpg.x509.program', signatures('gpgsm')],
    ['commit.gpgSign', 'false'],
    ['tag.gpgSign', 'false'],
    ['push.gpgSign', 'false'],
    ['log.showSignature', 'false'],
    ['merge.verifySignatures', 'false'],
    ['protocol.ext.allow', 'never'],
    ['init.templateDir', emptyDir],
    // A forward slash on every system: Git takes it on Windows too, and the value is the same wherever this runs.
    ['core.attributesFile', `${emptyDir}/attributes`],
    ['core.commitGraph', 'false'],
    // Tidying up after a commit or a fetch is a second Git, which would read the repository's settings anew.
    ...(byRule === undefined ? [] : ([['gc.auto', '0'], ['maintenance.auto', 'false']] as [string, string][])),
  ];
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(settings.length) };
  settings.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return { ...env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat', GIT_EDITOR: ':', GIT_SEQUENCE_EDITOR: ':', GIT_ASKPASS: 'echo', GIT_LFS_SKIP_SMUDGE: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_PROXY_COMMAND: '', ...(byRule !== undefined ? { GIT_DIR: slashes(join(byRule.repository, '.git')), GIT_WORK_TREE: slashes(byRule.repository) } : {}) };
}

/** A path the way Git takes it on every system. */
const slashes = (path: string): string => (sep === '\\' ? path.replaceAll('\\', '/') : path);

export interface GitRunnerOptions {
  /** Absolute path of git, from `findProgram('git')` or a test's stand-in. */
  gitPath: string;
  /** PATH and the like (`baseHostEnv()`); anything in it that looks like a credential is dropped. */
  baseEnv: Record<string, string | undefined>;
  /**
   * A folder that is, and stays, empty: git is told its hooks live there. It
   * belongs inside the app's own data, where no bot can write. Created when
   * missing; a call is refused while anything is in it.
   */
  emptyDir: string;
}

export function createGitRunner(options: GitRunnerOptions): GitRunner {
  const { gitPath, emptyDir } = options;
  const base: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.baseEnv)) {
    // A variable that steers git (GIT_DIR, GIT_SSH_COMMAND, GIT_EXTERNAL_DIFF…) is the caller's to set per call, never the host's to leak in.
    if (value === undefined || isSecretName(name) || /^GIT_/i.test(name)) continue;
    base[name] = value;
  }

  const hooksDirEmpty = async (): Promise<boolean> => {
    try {
      await mkdir(emptyDir, { recursive: true, mode: 0o700 });
      return (await readdir(emptyDir)).length === 0;
    } catch {
      return false;
    }
  };

  const run = async (args: readonly string[], opts: GitRunOptions): Promise<HostProgramResult> => {
    if (!isAbsolute(emptyDir) || !(await hooksDirEmpty())) return refused('git was not started: the folder that keeps its hooks switched off is not empty.');
    const extra: Record<string, string> = {};
    for (const [name, value] of Object.entries(opts.env ?? {})) if (!isSecretName(name)) extra[name] = value;
    return runHostProgram({
      file: gitPath,
      args: [...gitHardeningArgs(emptyDir), ...args],
      cwd: opts.cwd,
      env: { ...base, ...extra, ...GIT_HARDENING_ENV, GIT_PAGER: 'cat', PAGER: 'cat', TERM: 'dumb' },
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
      timeoutMs: opts.timeoutMs ?? GIT_DEFAULT_TIMEOUT_MS,
      ...(opts.maxStdoutBytes !== undefined ? { maxStdoutBytes: opts.maxStdoutBytes } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
  };

  return {
    gitPath,
    run,
    async version() {
      const result = await run(['--version'], { cwd: emptyDir, timeoutMs: 10_000 });
      if (result.exitCode !== 0) return null;
      return /^git version (\d+\.\d+(?:\.\d+)?)/.exec(result.stdout.trim())?.[1] ?? null;
    },
    async unsafeConfig(cwd) {
      // Only the repository's own file, with its includes followed so that what an include brings in is seen too.
      const listed = await run(['config', '--local', '--includes', '--list', '--name-only', '-z'], { cwd, timeoutMs: 15_000 });
      // A list that could not be read, or was cut short, vouches for nothing.
      if (listed.exitCode !== 0 || listed.truncated) return null;
      return unsafeGitConfigKeys(listed.stdout.split('\0'));
    },
  };
}
