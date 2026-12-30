import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep, win32 } from 'node:path';
import type { CommandNote, CommandRequest, CommandResult, RunnerCapabilities, RunnerKind, SandboxPolicy } from '../../shared/sandbox';
import { holdsAnyProgram } from '../../shared/sandbox';
import type { CommandRunner, Log } from '../contracts';
import { dockerCommandRunner } from './dockerBackend';
import { baseHostEnv, buildChildEnv } from './env';
import { botFoldersNow, timesUnknown } from './botFolders';
import { createHostProbe, liesOutside, outsideBotFolders, withoutBotFolders } from './hostProbe';
import { gitHardeningConfigEnv } from './hostProgram';
import { containedCwdMarker, containedPowershellPrelude, createPythonFinder, detectTools, findShell, hostAsk, namesPython, POWERSHELL_NAMES, powershellAt, timesCutShort } from './interpreters';
import type { FoundShell, Probe } from './interpreters';
import { DEFAULT_MAX_STDERR_BYTES, DEFAULT_MAX_STDOUT_BYTES, HARD_MAX_TIMEOUT_MS, spawnBounded } from './proc';
import type { SpawnSpec } from './proc';
import { CmdLineError } from './winCommand';
import { CONTAINER_CHECKING, CONTAINER_LATE, CONTAINER_NOTES, CONTAINER_UNPROVEN, containedFailure, createWindowsContainer, HELPER_EXIT_BASE, HELPER_EXIT_LAST, isInsideWin, NOT_PREPARED, windowsContainer } from './winContainer';
import type { ContainedLaunch, GrantInput, WindowsContainer, WindowsContainerOptions } from './winContainer';

export interface CommandRunnerOptions {
  platform: NodeJS.Platform;
  /** Test builds only: use this runner whatever the platform offers. */
  force?: Extract<RunnerKind, 'restricted-process' | 'linux-namespaces'>;
  /**
   * Run commands in a container instead of on this computer directly (the owner's setting). There is no falling
   * back: when the container cannot be used, commands are refused, never run outside it.
   */
  backend?: { kind: 'docker'; dockerPath: string; image: string };
  /**
   * The Windows container to use, for a test that brings its own. Left out, it is the one the agent host set up
   * at its start (`setWindowsContainer`); null, there is none.
   */
  windowsContainer?: WindowsContainer | null;
  /**
   * A folder inside the app's own data that is and stays empty, where no bot can write: Git is told its hooks
   * live there when a Git command runs outside the Windows container on the owner's yes (`runOutside`). Left
   * out, there is no such route and `runOutside` refuses.
   */
  gitNoHooksDir?: string;
  log: Log;
}

/**
 * A command longer than this is fed to the shell on standard input instead
 * of the command line. Windows refuses a command line of about 32,767
 * characters, so there this is a matter of the command running at all.
 */
export const LONG_COMMAND_CHARS = 30_000;

/** What a command tool tells the model when the runner in force cannot run or contain a command. Fixed texts only. */
export const RUNNER_TEXTS = {
  noShell: 'The command was not run: this computer has no shell the app can use.',
  wrongShell: 'The command was not run: that kind of shell is not available on this computer.',
  cwdOutside: 'The command was not run: its working folder is not inside the workspace folder.',
  cwdMissing: 'The command was not run: its working folder does not exist.',
  tooLong: 'The command was not run: it is too long to pass together with input. Put the long part in a file and run that instead.',
  notContained: 'The command was not run: the protective container around it could not be set up, and commands are never run without it here.',
  notHeld: 'The command was not run: the protective container it was allowed for is no longer in force on this computer. Sent again, it may be asked about first.',
  notStarted: 'The command was not run: the app could not prepare a place to run it.',
  rulesChanged: 'The command was not run: the folders this bot may use were changed while it was at work on this answer. Its commands run again from its next answer on.',
  badPath: 'The command was not run: one of the folders in this bot’s settings has a name the container cannot handle.',
  cwdInside: 'The command was not run: PowerShell could not start in its working folder inside the protective container, and a command is never run in another folder than the one it was meant for.',
  outsideNotAllowed: 'The command was not run: it was meant to run outside the protective container, and that is not possible on this computer at the moment.',
  outsideNoHooksDir: 'The command was not run: the folder that keeps Git’s hooks switched off is not empty.',
} as const;

function failure(text: string): CommandResult {
  return { exitCode: null, stdout: '', stderr: text, truncated: false, timedOut: false, cancelled: false, durationMs: 0 };
}

function unavailable(kind: RunnerKind, note: string): CommandRunner {
  const capabilities: RunnerCapabilities = {
    kind,
    available: false,
    fsWriteConfined: false,
    fsReadDenied: false,
    networkOff: false,
    networkAllowlist: false,
    processTreeKill: false,
    verifiedHere: false,
    note,
  };
  return {
    capabilities: () => Promise.resolve(capabilities),
    run: () => Promise.resolve(failure(note)),
  };
}

/** Whether `child` is `parent` or inside it. Both absolute and already resolved. */
function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/** The time a command may take: what was asked for, or the policy's default for its kind, never past the hard maximum. */
export function clampTimeout(request: Pick<CommandRequest, 'shell' | 'timeoutMs'>, limits: SandboxPolicy['limits']): number {
  const fallback = request.shell === 'none' ? limits.defaultTimeoutMs : limits.shellTimeoutMs;
  const wanted = request.timeoutMs !== undefined && Number.isFinite(request.timeoutMs) && request.timeoutMs > 0 ? request.timeoutMs : fallback;
  return Math.max(1, Math.min(Math.floor(wanted), limits.maxTimeoutMs, HARD_MAX_TIMEOUT_MS));
}

type Prepared = { ok: true; spec: SpawnSpec; workspaceRoot: string; scratchDir: string } | { ok: false; result: CommandResult };

interface Host {
  platform: NodeJS.Platform;
  probe: Probe;
  /** Asked for every command: a shell can have come to lie in a bot's folder since the last one. */
  shell(): Promise<FoundShell | null>;
}

function createHost(platform: NodeJS.Platform): Host {
  const probe = createHostProbe(platform);
  return { platform, probe, shell: () => findShell(platform, probe) };
}

/**
 * Everything that holds for a command whatever contains it: the scrubbed
 * environment with its private home and temp folder, a working folder inside
 * the workspace, the clamped timeout, the capture caps, and the rule that a
 * long command travels on standard input.
 */
async function prepare(
  request: CommandRequest,
  policy: SandboxPolicy,
  host: Host,
  wrap?: (command: string, where: { cwd: string; workspaceRoot: string }) => string,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<Prepared> {
  let workspaceRoot: string;
  let cwd: string;
  try {
    workspaceRoot = await realpath(policy.workspaceRoot);
  } catch {
    return { ok: false, result: failure(RUNNER_TEXTS.cwdMissing) };
  }
  try {
    // Resolved, so a link inside the workspace that points out of it is seen for what it is.
    cwd = await realpath(request.cwd ?? workspaceRoot);
    if (!(await stat(cwd)).isDirectory()) return { ok: false, result: failure(RUNNER_TEXTS.cwdMissing) };
  } catch {
    return { ok: false, result: failure(RUNNER_TEXTS.cwdMissing) };
  }
  if (!isInside(workspaceRoot, cwd)) return { ok: false, result: failure(RUNNER_TEXTS.cwdOutside) };

  const home = join(policy.scratchDir, 'home');
  const temp = join(policy.scratchDir, 'tmp');
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(temp, { recursive: true, mode: 0o700 });
  // The two folders APPDATA and LOCALAPPDATA name: a Windows program expects them to be there.
  if (host.platform === 'win32') await makeWindowsHome(home);
  const scratchDir = await realpath(policy.scratchDir);
  // What the app adds on purpose comes last, so nothing passed through from the host can stand in its place.
  const env = { ...buildChildEnv(policy, process.env, { home: join(scratchDir, 'home'), temp: join(scratchDir, 'tmp') }), ...extraEnv };

  let file: string;
  let args: string[];
  let stdin = request.stdin;
  if (request.shell === 'none') {
    file = request.command;
    args = request.args ?? [];
  } else {
    let found: FoundShell | null;
    if (request.shell === 'cmd') {
      // NOT VERIFIED HERE: cmd.exe exists only on Windows.
      const cmd = host.platform === 'win32' ? await host.probe('cmd') : null;
      found = cmd === null ? null : { shell: 'cmd', file: cmd, argsFor: (command) => ['/d', '/s', '/c', command], stdinArgs: [] };
    } else {
      found = await host.shell();
    }
    if (found === null) return { ok: false, result: failure(RUNNER_TEXTS.noShell) };
    if (found.shell !== request.shell) return { ok: false, result: failure(RUNNER_TEXTS.wrongShell) };
    file = found.file;
    // What a container puts in front of the command (how PowerShell gets into its folder there) is part of it.
    const command = wrap !== undefined && found.shell === 'powershell' ? wrap(request.command, { cwd, workspaceRoot }) : request.command;
    if (command.length > LONG_COMMAND_CHARS) {
      // Standard input can carry the command or the command's input, not both.
      if (stdin !== undefined || found.stdinArgs.length === 0) return { ok: false, result: failure(RUNNER_TEXTS.tooLong) };
      args = found.stdinArgs;
      // PowerShell reading a script from standard input runs a multi-line block only once a blank line ends it.
      stdin = found.stdinPrefix === undefined ? command : `${found.stdinPrefix}${command}\n\n`;
    } else {
      args = found.argsFor(command);
    }
  }

  return {
    ok: true,
    workspaceRoot,
    scratchDir,
    spec: {
      file,
      args,
      cwd,
      env,
      ...(stdin !== undefined ? { stdin } : {}),
      timeoutMs: clampTimeout(request, policy.limits),
      maxStdoutBytes: policy.limits.maxStdoutBytes > 0 ? policy.limits.maxStdoutBytes : DEFAULT_MAX_STDOUT_BYTES,
      maxStderrBytes: policy.limits.maxStderrBytes > 0 ? policy.limits.maxStderrBytes : DEFAULT_MAX_STDERR_BYTES,
    },
  };
}

/** The folders a private Windows home is expected to hold (what APPDATA and LOCALAPPDATA point at; see env.ts). */
async function makeWindowsHome(home: string): Promise<void> {
  await mkdir(join(home, 'AppData', 'Roaming'), { recursive: true });
  await mkdir(join(home, 'AppData', 'Local'), { recursive: true });
}

type OutputListener = (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void;

interface RestrictedRunner extends CommandRunner {
  run(request: CommandRequest, policy: SandboxPolicy, signal: AbortSignal, onOutput?: OutputListener, thisEnv?: Readonly<Record<string, string>>): Promise<CommandResult>;
}

/**
 * A child process with a scrubbed environment, a timeout, output caps and a
 * working folder inside the workspace, and NO operating-system containment.
 * Because nothing stops such a process from reading or writing elsewhere,
 * every command run through it needs the user's yes.
 *
 * `extraEnv` is set on every command after everything else (the settings
 * that switch off Git's hooks, for the one runner that exists to run Git).
 * `run` takes another set in its place for one command.
 */
export function restrictedProcessRunner(log: Log, platform: NodeJS.Platform = process.platform, extraEnv?: Readonly<Record<string, string>>): RestrictedRunner {
  const host = createHost(platform);
  // One object for as long as the answer is the same one, so that saying it again is not a change.
  let said: RunnerCapabilities | undefined;

  const look = async (): Promise<RunnerCapabilities> => {
    // Having found a shell means it was run and exited 0 (see createProbe): availability is measured, not assumed.
    let available = false;
    try {
      available = (await host.shell()) !== null;
    } catch (err) {
      log('restricted runner probe failed', err);
    }
    if (said?.available === available) return said;
    said = {
      kind: 'restricted-process',
      available,
      fsWriteConfined: false,
      fsReadDenied: false,
      networkOff: false,
      networkAllowlist: false,
      // Tested on Linux. On Windows the tree is listed, ended with taskkill and checked (winTree.ts): that logic
      // is tested with a made-up process list, and the real calls only by the stop tests of the Windows CI job
      // (test/unit/winContainerReal.test.ts, test/e2e/commands.spec.ts), never on a desktop PC. `verifiedHere`
      // below is left saying so.
      processTreeKill: available,
      verifiedHere: available && platform === 'linux',
      note: available
        ? 'Commands run as ordinary programs on this computer. They start in the bot’s folder with a time limit and without your saved keys, but nothing stops a command from reading or changing other files or using the internet. So every command asks you first, and scheduled tasks cannot run commands.'
        : 'Commands cannot be run on this computer: no usable shell was found.',
    };
    return said;
  };

  // Each question looks at the disk again, and a later look can be done first. The answers come in the order of the
  // questions all the same: every tool call asks this before anything else, and the calls of one step reach the
  // owner, and a service that takes one request a second, in the order the model wrote them.
  let before: Promise<unknown> = Promise.resolve();
  const capabilities = (): Promise<RunnerCapabilities> => {
    const mine = look();
    const inTurn = before.then(() => mine);
    before = inTurn.catch(() => undefined);
    return inTurn;
  };

  return {
    capabilities,
    async run(request, policy, signal, onOutput, thisEnv): Promise<CommandResult> {
      if (!(await capabilities()).available) return failure(RUNNER_TEXTS.noShell);
      try {
        const prepared = await prepare(request, policy, host, undefined, thisEnv ?? extraEnv);
        if (!prepared.ok) return prepared.result;
        return await spawnBounded(prepared.spec, signal, onOutput);
      } catch (err) {
        // Never rejects: whatever went wrong before the program started is this command's result.
        log('restricted runner failed before the command started', err);
        return failure(RUNNER_TEXTS.notStarted);
      }
    },
  };
}

/**
 * The set-up that runs as the first process inside the new namespaces,
 * before the command. It is a fixed text: every path reaches it through the
 * environment, never by being written into the script.
 *
 *  1. Mount changes stay in this namespace (private).
 *  2. Each writable folder becomes its own mount, so step 5 can leave it out.
 *  3. Writable folders that sit inside a hidden one (the session's scratch
 *     folder inside the app's data folder) are parked, the hidden folders
 *     are covered with an empty file system (files with /dev/null), and the
 *     parked folders are put back into the empty cover.
 *  4. Folders that are read-only inside a writable one get their own mount.
 *  5. Every mount except the writable ones is made read-only, keeping the
 *     flags it had: clearing nosuid/nodev on a mount inherited from the host
 *     is refused by the kernel.
 *  6. All capabilities are dropped before the command starts. Without this
 *     the command would be "root" in its namespace and could simply remount
 *     everything writable again. A process without them that makes its own
 *     new namespaces only gets copies of these mounts that the kernel keeps
 *     locked.
 *
 * Until the last step everything runs with the owner's rights and nothing around it. So the programs the script
 * uses (mount, setpriv) are looked for on a PATH without the folders of the bots, and the command gets the whole
 * one back (WB_PATH, see `setupEnv`).
 *
 * Any step that fails ends the script with exit code 97 and a marker carrying
 * a one-time code, before the command is started: there is no path from a
 * failed set-up to an uncontained run.
 */
const NAMESPACE_SETUP = String.raw`
nl='
'
fail() { printf 'wb-setup-failed:%s:%s\n' "$WB_NONCE" "$1" >&2; exit 97; }
setpriv=$(command -v setpriv 2>/dev/null) || fail setpriv
mount --make-rprivate / 2>/dev/null || fail private
mount -t proc proc /proc 2>/dev/null || true

printf '%s\n' "$WB_RW" | while IFS= read -r p; do
  [ -n "$p" ] || continue
  mount --bind "$p" "$p" 2>/dev/null || fail bind
done || exit 97

if [ -n "$WB_KEEP" ]; then
  mount -t tmpfs -o mode=700 tmpfs "$WB_STAGE" 2>/dev/null || fail stage
  printf '%s\n' "$WB_KEEP" | { i=0; while IFS= read -r p; do
    [ -n "$p" ] || continue
    i=$((i+1))
    mkdir "$WB_STAGE/$i" 2>/dev/null || fail stage
    mount --move "$p" "$WB_STAGE/$i" 2>/dev/null || fail park
  done; } || exit 97
fi

printf '%s\n' "$WB_DENY" | while IFS= read -r p; do
  [ -n "$p" ] || continue
  if [ -d "$p" ]; then
    mount -t tmpfs -o mode=755 tmpfs "$p" 2>/dev/null || fail hide
  elif [ -e "$p" ]; then
    mount --bind /dev/null "$p" 2>/dev/null || fail hide
  fi
done || exit 97

if [ -n "$WB_KEEP" ]; then
  printf '%s\n' "$WB_KEEP" | { i=0; while IFS= read -r p; do
    [ -n "$p" ] || continue
    i=$((i+1))
    mkdir -p "$p" 2>/dev/null || fail unpark
    mount --move "$WB_STAGE/$i" "$p" 2>/dev/null || fail unpark
  done; } || exit 97
  umount "$WB_STAGE" 2>/dev/null || fail stage
fi

printf '%s\n' "$WB_RO" | while IFS= read -r p; do
  [ -n "$p" ] || continue
  [ -e "$p" ] || continue
  mount --bind "$p" "$p" 2>/dev/null || fail readonly
done || exit 97

info=$(cat /proc/self/mountinfo) || fail mountinfo
[ -n "$info" ] || fail mountinfo
printf '%s\n' "$info" | while IFS=' ' read -r _a _b _c _d mp opts _rest; do
  [ -n "$mp" ] || continue
  case "$mp" in
    *\\*)
      # A mount point with an escaped character in its name. If it cannot be
      # decoded to something that exists, it cannot be made read-only either.
      mp=$(printf '%b' "$mp")
      [ -e "$mp" ] || fail readonly
      ;;
  esac
  case "$nl$WB_RW$nl" in *"$nl$mp$nl"*) continue ;; esac
  # Not reachable by its path (another mount sits on top of its parent): nothing can write through that path.
  [ -e "$mp" ] || continue
  flags=ro
  for f in nosuid nodev noexec noatime nodiratime relatime; do
    case ",$opts," in *",$f,"*) flags="$flags,$f" ;; esac
  done
  mount -o "remount,bind,$flags" "$mp" 2>/dev/null || fail readonly
done || exit 97

cd "$WB_CWD" 2>/dev/null || fail cwd
unset WB_RW WB_RO WB_DENY WB_KEEP WB_STAGE WB_CWD WB_NONCE nl info
if [ -n "$WB_PATH" ]; then PATH=$WB_PATH; export PATH; fi
unset WB_PATH
exec "$setpriv" --bounding-set=-all --inh-caps=-all --no-new-privs -- "$@"
`;

/** The environment of a contained start as the set-up script needs it (see NAMESPACE_SETUP). */
async function setupEnv(env: Record<string, string>, layout: NamespaceLayout, cwd: string, nonce: string): Promise<Record<string, string>> {
  return {
    ...(await withoutBotFolders(env, 'linux')),
    WB_PATH: env['PATH'] ?? '',
    WB_RW: layout.rw.join('\n'),
    WB_RO: layout.ro.join('\n'),
    WB_DENY: layout.deny.join('\n'),
    WB_KEEP: layout.keep.join('\n'),
    WB_STAGE: layout.stage,
    WB_CWD: cwd,
    WB_NONCE: nonce,
  };
}

/** Existing folders one of which is borrowed, for a moment and only inside the namespace, to park mounts on. */
const STAGE_CANDIDATES = ['/mnt', '/media', '/srv', '/opt', '/var/tmp', '/home', '/tmp', '/usr/local/share'];

async function resolveExisting(paths: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const path of paths) {
    try {
      const real = await realpath(path);
      if (!out.includes(real)) out.push(real);
    } catch {
      // A folder that does not exist cannot be read or written; there is nothing to mount.
    }
  }
  return out;
}

interface NamespaceLayout {
  rw: string[];
  ro: string[];
  deny: string[];
  keep: string[];
  stage: string;
}

/** Which folders are writable, hidden and parked for one policy. Null when the policy cannot be laid out safely. */
async function layoutFor(policy: SandboxPolicy, workspaceRoot: string, scratchDir: string, cwd: string): Promise<NamespaceLayout | null> {
  const deny = await resolveExisting(policy.deniedPaths);
  const writable = await resolveExisting(policy.writablePaths);
  const rw: string[] = [];
  for (const path of [workspaceRoot, scratchDir, ...writable]) {
    // A hidden location wins over a writable one, whatever else the settings say.
    if (deny.includes(path) || rw.includes(path)) continue;
    try {
      if ((await stat(path)).isDirectory()) rw.push(path);
    } catch {
      // Gone between resolving and now.
    }
  }
  if (!rw.includes(workspaceRoot)) return null;
  const ro = (await resolveExisting(policy.readOnlyPaths)).filter((path) => rw.some((root) => root !== path && isInside(root, path)));
  const all = [...rw, ...ro, ...deny, cwd];
  // The set-up script reads one path per line.
  if (all.some((path) => /[\r\n]/.test(path) || !isAbsolute(path))) return null;
  // Parents before children, so a folder is parked before anything inside it is looked at.
  const keep = rw.filter((path) => deny.some((hidden) => isInside(hidden, path))).sort((a, b) => a.length - b.length);
  const topKeep = keep.filter((path) => !keep.some((other) => other !== path && isInside(other, path)));
  let stage = '';
  if (topKeep.length > 0) {
    const free = STAGE_CANDIDATES.find((candidate) => {
      try {
        if (!statSync(candidate).isDirectory()) return false;
      } catch {
        return false;
      }
      return !all.some((path) => isInside(candidate, path) || isInside(path, candidate));
    });
    if (free === undefined) return null;
    stage = free;
  }
  return { rw, ro, deny, keep: topKeep, stage };
}

/** What the Linux container says where it cannot be used. One object, so that saying it again is not a change. */
const NO_NAMESPACES: RunnerCapabilities = {
  kind: 'linux-namespaces',
  available: false,
  fsWriteConfined: false,
  fsReadDenied: false,
  networkOff: false,
  networkAllowlist: false,
  processTreeKill: false,
  verifiedHere: false,
  note: 'This computer does not allow the protective container for commands, so it is not used.',
};

/** The same while that is not known, because the folders of the bots were not known at some moment of the look. */
const NAMESPACES_NOT_YET: RunnerCapabilities = { ...NO_NAMESPACES };

/**
 * Linux only: the command runs in its own user, mount and network
 * namespaces, with writes confined to the workspace and scratch folder,
 * denied paths hidden and the network off.
 */
export function linuxNamespaceRunner(log: Log): CommandRunner {
  const host = createHost('linux');
  // For life, unlike the tools below: main decides by this answer whether a command must ask. Should a tool come to
  // lie in a bot's folder and there be no other, the command is refused; it never runs without the container.
  // A "no" is not kept when the tools could not be found, or the folders of the bots were not known meanwhile (then
  // none is found): it would leave everything uncontained for good that nobody is asked about (add-ons).
  let probed: Promise<RunnerCapabilities> | undefined;
  /** Whether main may have been left with a "no". From the start: it gives up waiting for the first answer before this does. */
  let tell = true;
  const listeners = new Set<() => void>();

  const findTools = async (): Promise<{ unshare: string; sh: string } | null> => {
    const unshare = await host.probe('unshare');
    const sh = (await host.shell())?.file ?? null;
    return unshare === null || sh === null ? null : { unshare, sh };
  };

  const runContained = async (request: CommandRequest, policy: SandboxPolicy, signal: AbortSignal, onOutput?: OutputListener): Promise<CommandResult> => {
    const found = await findTools();
    if (found === null) return failure(RUNNER_TEXTS.notContained);
    const prepared = await prepare(request, policy, host);
    if (!prepared.ok) return prepared.result;
    const { spec, workspaceRoot, scratchDir } = prepared;
    const layout = await layoutFor(policy, workspaceRoot, scratchDir, spec.cwd);
    if (layout === null) return failure(RUNNER_TEXTS.badPath);

    const nonce = randomBytes(12).toString('hex');
    const flags = ['--user', '--map-root-user', '--mount', '--pid', '--fork', '--kill-child'];
    // A new network namespace holds no way out, not even to this machine. A
    // list of allowed hosts cannot be enforced per host here, so it is
    // treated as "off" (and the capabilities say so) rather than as "on".
    if (policy.network.mode !== 'unrestricted') flags.push('--net');
    const result = await spawnBounded(
      {
        ...spec,
        file: found.unshare,
        args: [...flags, '--', found.sh, '-c', NAMESPACE_SETUP, 'waivebot-sandbox', spec.file, ...spec.args],
        cwd: workspaceRoot,
        env: await setupEnv(spec.env, layout, spec.cwd, nonce),
      },
      signal,
      onOutput,
    );
    const marker = `wb-setup-failed:${nonce}:`;
    if (result.stderr.includes(marker)) {
      const step = /^[a-z]+/.exec(result.stderr.slice(result.stderr.indexOf(marker) + marker.length))?.[0] ?? 'unknown';
      log(`namespace set-up failed at step "${step}"`);
      return { ...failure(RUNNER_TEXTS.notContained), durationMs: result.durationMs };
    }
    // unshare itself could not make the namespaces (they are switched off for ordinary users on some systems).
    if (result.exitCode !== null && result.exitCode !== 0 && /^unshare: /m.test(result.stderr) && result.stdout === '') {
      log('unshare failed before the command started');
      return { ...failure(RUNNER_TEXTS.notContained), durationMs: result.durationMs };
    }
    return result;
  };

  /**
   * Runs one harmless command inside the container and checks, from inside
   * and from outside, the things the capabilities claim. That the `unshare`
   * program is installed proves nothing: user namespaces are often installed
   * and switched off.
   */
  const probeOnce = async (): Promise<RunnerCapabilities> => {
    let dir: string | undefined;
    try {
      dir = await realpath(await mkdtemp(join(tmpdir(), 'waivebot-probe-')));
      const workspace = join(dir, 'workspace');
      const data = join(dir, 'data');
      const scratch = join(data, 'scratch');
      const outside = join(dir, 'outside');
      for (const path of [workspace, scratch, outside]) await mkdir(path, { recursive: true });
      await writeFile(join(data, 'private.txt'), 'x');
      const policy: SandboxPolicy = {
        botId: 'probe',
        workspaceRoot: workspace,
        readablePaths: [],
        writablePaths: [],
        deniedPaths: [data],
        readOnlyPaths: [],
        scratchDir: scratch,
        stateDir: join(data, 'state'),
        network: { mode: 'off' },
        envAllowlist: [],
        limits: { defaultTimeoutMs: 20_000, shellTimeoutMs: 20_000, maxTimeoutMs: 20_000, maxStdoutBytes: 8192, maxStderrBytes: 8192 },
        preset: 'ask',
      };
      // By its full path: this command has the whole PATH, and a bot's `mount` that only says yes would pass for a hole in the container.
      const mount = (await host.probe('mount')) ?? '/bin/mount';
      // mkdtemp names hold only letters, digits and dashes, so they can stand in single quotes.
      const command = [
        'echo ok > inside.txt || exit 11',
        `(echo no > '${outside}/written.txt') 2>/dev/null && exit 12`,
        `[ ! -e '${data}/private.txt' ] || exit 13`,
        'echo ok > "$HOME/scratch.txt" || exit 14',
        'n=0; while read -r line; do case "$line" in *lo:*) ;; *:*) n=1 ;; esac; done < /proc/self/net/dev; [ "$n" = 0 ] || exit 15',
        `('${mount.replaceAll("'", `'\\''`)}' -o remount,bind,rw / ) 2>/dev/null && exit 16`,
        'exit 0',
      ].join('\n');
      const result = await runContained({ shell: 'sh', command }, policy, new AbortController().signal);
      const wroteInside = (await readFile(join(workspace, 'inside.txt'), 'utf8').catch(() => '')).trim() === 'ok';
      const wroteOutside = existsSync(join(outside, 'written.txt'));
      if (result.exitCode !== 0 || !wroteInside || wroteOutside) {
        log(`namespace probe failed (exit ${String(result.exitCode)})`);
        return NO_NAMESPACES;
      }
      return {
        kind: 'linux-namespaces',
        available: true,
        fsWriteConfined: true,
        fsReadDenied: true,
        networkOff: true,
        networkAllowlist: false,
        processTreeKill: true,
        verifiedHere: true,
        note: 'Commands run inside a protective container: they can change files only in the bot’s folder, cannot see protected folders, and have no internet. A list of allowed websites cannot be enforced for commands, so a bot with such a list gets no internet in commands at all. Other files on this computer can still be read by a command.',
      };
    } catch (err) {
      log('namespace probe failed', err);
      return NO_NAMESPACES;
    } finally {
      if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  const capabilities = async (): Promise<RunnerCapabilities> => {
    const before = timesUnknown();
    if (probed === undefined && (await findTools()) === null) {
      tell = true;
      return timesUnknown() === before ? NO_NAMESPACES : NAMESPACES_NOT_YET;
    }
    probed ??= (async () => {
      const began = timesUnknown();
      const answer = await probeOnce();
      if (answer.available || timesUnknown() === began) return answer;
      probed = undefined;
      return NAMESPACES_NOT_YET;
    })();
    const answer = await probed;
    const change = tell && answer.available;
    tell = !answer.available;
    if (change) for (const listener of listeners) listener();
    return answer;
  };

  return {
    capabilities,
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    async run(request, policy, signal, onOutput): Promise<CommandResult> {
      // Never the plain process instead: a runner that was chosen for its container refuses without it.
      if (!(await capabilities()).available) return failure(RUNNER_TEXTS.notContained);
      try {
        return await runContained(request, policy, signal, onOutput);
      } catch (err) {
        log('namespace runner failed before the command started', err);
        return failure(RUNNER_TEXTS.notStarted);
      }
    },
  };
}

/** The flag the shell gets inside the Windows container, on top of the usual ones (see `powershellAt`). */
export const CONTAINED_POWERSHELL_FLAGS: readonly string[] = ['-ExecutionPolicy', 'Bypass'];

/**
 * The Windows container of this host, with the shells to try inside it: each PowerShell that is installed and
 * starts (the ordinary probe), newest first. Which of them also runs INSIDE the container is found out by the
 * container's own probe; a PowerShell that cannot start there is passed over for one that can. `names` is for a
 * test that wants one of them tried alone.
 *
 * The look waits for as long as nobody can say which folders are the bots'. "No PowerShell" would be the answer of
 * the whole check, for this run of the app and, written down, for the next. Nobody waits for the check without end
 * (`CHECK_WAIT_MS`), and it answers when it is done.
 */
export function createHostWindowsContainer(options: WindowsContainerOptions, names: readonly string[] = POWERSHELL_NAMES): WindowsContainer {
  const probe = createHostProbe('win32');
  return createWindowsContainer(
    options,
    names.map((name) => async () => {
      let file: string | null;
      for (;;) {
        const [before, cutBefore] = [timesUnknown(), timesCutShort()];
        file = await probe(name);
        if (file !== null) break;
        if (timesUnknown() === before) return timesCutShort() === cutBefore ? null : 'cut';
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      const shell = powershellAt(file, CONTAINED_POWERSHELL_FLAGS);
      return { name, file, argsFor: (command, where) => shell.argsFor(containedPowershellPrelude(where.cwd, where.workspaceRoot, where.nonce) + command) };
    }),
  );
}

let pythonFinder: ReturnType<typeof createPythonFinder> | undefined;

/** The tools whose folders every contained start may read, beside the shell and the program being started. */
const CONTAINER_TOOLS: readonly string[] = ['git', 'node'];

/**
 * The programs whose folders a contained start may read: Git and Node, as the app's ordinary look for tools
 * found them (`createHostProbe` remembers them, and leaves out what lies in a bot's folder). A tool in the Windows folder or Program Files needs no entry and gets none; one
 * under the owner's profile gets its folder listed as readable (winContainer.ts, `collectToolDirs`).
 *
 * Python is not among them: see `windowsPythonHomes`.
 */
function windowsToolFiles(): Promise<string[]> {
  return detectTools(createHostProbe('win32'))
    .then((found) => CONTAINER_TOOLS.flatMap((name) => (found[name] !== undefined ? [found[name]] : [])))
    .catch(() => []);
}

/**
 * The installation folders of Python on this PC, as long as they lie in none of `changeable`, the folders a bot can
 * change (see `findPythonHomes`).
 *
 * Opening a folder to a container means writing an access entry on every file in it, once per container, and a
 * Python with its packages is thousands of files (about two seconds for a plain one on the CI machine, longer
 * with many packages). So only a command that names Python has the folder opened. Every command is told of it,
 * though: a protected place inside is closed whether or not this one names Python (`ContainedStart.open`).
 */
async function windowsPythonHomes(changeable: readonly string[]): Promise<string[]> {
  const bots = await botFoldersNow();
  if (bots === null) return [];
  pythonFinder ??= createPythonFinder({
    env: process.env,
    ask: hostAsk(process.env, (env) => withoutBotFolders(env, 'win32')),
    isFile: (path) =>
      stat(path).then(
        (info) => info.isFile(),
        () => false,
      ),
    outside: (path, dirs) => liesOutside(path, dirs, 'win32'),
  });
  return pythonFinder([...changeable, ...bots]).catch(() => []);
}

/** What a contained start may read beside its own folders. Another one is given only by a test. */
export interface ContainerTools {
  files(): Promise<string[]>;
  /** `changeable`: the folders a bot can change. Nothing in them is started or believed. */
  pythonHomes(changeable: readonly string[]): Promise<string[]>;
}

/** What was found on this computer. */
export const HOST_TOOLS: ContainerTools = { files: windowsToolFiles, pythonHomes: windowsPythonHomes };

/** The folders a bot can change, or must not see, as one command knows them: its own, and those of the other bots. */
async function changeableFolders(grants: GrantInput, container: WindowsContainer): Promise<string[]> {
  return [grants.workspaceRoot, grants.scratchDir, ...grants.writablePaths, ...grants.deniedPaths, ...(await container.botFolders())];
}

/** Puts folders at the end of PATH, so that a program in them is found when no other folder has one of that name. */
export function withPathDirs(env: Record<string, string>, dirs: readonly string[]): Record<string, string> {
  if (dirs.length === 0) return env;
  const name = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  const now = (env[name] ?? '').split(';').filter((dir) => dir !== '');
  const has = new Set(now.map((dir) => dir.replace(/[\\/]+$/, '').toLowerCase()));
  return { ...env, [name]: [...now, ...dirs.filter((dir) => !has.has(dir.replace(/[\\/]+$/, '').toLowerCase()))].join(';') };
}

/**
 * What is said when the folder of a program that a command named stayed closed to the container. The line for an
 * administrator lets every Windows app container read that one folder, as each can read Program Files; it gives no
 * right to change anything. It goes to the owner on the card of the command and never through the bot: anything a
 * command prints could read just like it, with another folder in it. A folder with an unusual name gets no line,
 * because PowerShell gives a meaning to more characters in double quotes than one would think.
 */
export function closedToolNote(tool: string, folder: string): CommandNote {
  const plain = /^[A-Za-z]:\\[\p{L}\p{M}\p{N} ._+()\\-]+$/u.test(folder);
  return {
    bot: `${tool} does not start in commands on this computer: the app could not open its folder to them. Do not look for a way around it. The app shows the user what they can do about it, on the card of this command in the chat: tell them to look there, and do not give them a command for it yourself. (A command of a helper bot has no such card. The user sees one when a bot they chat with runs a command with ${tool}.)`,
    owner: `${tool} does not start in the commands of your bots. It is in ${folder}, and the app may not open that folder to them, usually because an administrator installed it. Installing ${tool} again for all users, into Program Files, settles it.${plain ? " So does running this line once, in a PowerShell window opened as administrator. It lets programs in Windows' app containers read that folder, as they can read Program Files already; nothing can be changed through it." : ''}`,
    ...(plain ? { line: `icacls "${folder}" /grant "*S-1-15-2-1:(OI)(CI)RX"` } : {}),
  };
}

/** The programs a command names whose folders may stay closed, as a person would call them. */
const NAMED_TOOLS: readonly { name: string; file: RegExp; named: (request: CommandRequest) => boolean }[] = [
  { name: 'Python', file: /\\python\.exe$/i, named: namesPython },
  { name: 'Git', file: /\\git\.exe$/i, named: (request) => /\bgit\b/i.test(request.command) },
  { name: 'Node', file: /\\node\.exe$/i, named: (request) => /\b(?:node|npm|npx)\b/i.test(request.command) },
];

/** The note for a command that names a program whose folder stayed closed, or undefined. */
async function closedNote(request: CommandRequest, tools: readonly string[], closed: readonly string[]): Promise<CommandNote | undefined> {
  if (closed.length === 0) return undefined;
  for (const { name, file, named } of NAMED_TOOLS) {
    if (!named(request)) continue;
    for (const tool of tools.filter((path) => file.test(path))) {
      const places = [tool, await realpath(tool).catch(() => tool)];
      // The smallest of them: C:\Tools may be closed as well, and holds more than this program.
      const [folder] = closed.filter((path) => places.some((place) => isInsideWin(place, path))).sort((a, b) => b.length - a.length);
      if (folder !== undefined) return closedToolNote(name, folder);
    }
  }
  return undefined;
}

/** The same for a bot's commands, whatever they start. Its folder need not be there yet: what it may use is known all the same. */
export async function commandGrants(policy: SandboxPolicy): Promise<GrantInput> {
  const real = (path: string): Promise<string> => realpath(path).catch(() => path);
  return grantsFor(policy, await real(policy.workspaceRoot), await real(policy.scratchDir));
}

/** What a policy lets a contained program reach, with every folder resolved and the missing ones left out. */
async function grantsFor(policy: SandboxPolicy, workspaceRoot: string, scratchDir: string, extraReadable: readonly string[] = []): Promise<GrantInput> {
  return {
    workspaceRoot,
    scratchDir,
    writablePaths: await resolveExisting(policy.writablePaths),
    readablePaths: [...(await resolveExisting(policy.readablePaths)), ...extraReadable],
    deniedPaths: await resolveExisting(policy.deniedPaths),
    readOnlyPaths: await resolveExisting(policy.readOnlyPaths),
    toolDirs: [],
  };
}

/**
 * Windows only: the command runs inside an AppContainer held in a job object, set up by the app's helper
 * program (winContainer.ts, native/waivebot-run). It can change files only in the workspace and scratch folder,
 * can read only those, the tool folders and what every such container may read (the Windows folder, Program
 * Files), has no network unless the bot may open any website, and everything it started ends with it.
 *
 * Each of those claims is tried on this PC when the host starts; the runner is available only when all of them
 * held and a PowerShell ran inside. NOT VERIFIED ON A DESKTOP: only on the hosted Windows CI runner.
 *
 * The runner is laid out so that a second way of containing (a low-integrity process, which confines writing
 * but not reading or the network) could be added beside this one: everything specific to the AppContainer is
 * behind `WindowsContainer`, and this function only asks it for a launch.
 */
export function windowsSandboxRunner(log: Log, container: WindowsContainer | null = windowsContainer(), found: ContainerTools = HOST_TOOLS): CommandRunner {
  if (container === null) return unavailable('windows-sandbox', CONTAINER_NOTES.noHelper);
  const outer = createHost('win32');
  // The shell commands run in is the one that was seen to run inside the container, not merely the newest
  // installed. Asked every time: it is the container's answer, and that can change (see `probe`). One that
  // has come to lie in a bot's folder is not used for another bot's commands either.
  const containedShell = async (): Promise<FoundShell | null> => {
    const found = await container.shell();
    return found === null || !(await outsideBotFolders(found.file, 'win32')) ? null : powershellAt(found.file, CONTAINED_POWERSHELL_FLAGS);
  };
  const host: Host = { platform: 'win32', probe: outer.probe, shell: containedShell };

  return {
    capabilities: () => container.probe(),
    capabilitiesNow: async () => (await container.peek()) ?? CONTAINER_CHECKING,
    onChange: (listener) => container.onChange(() => listener()),
    async run(request, policy, signal, onOutput): Promise<CommandResult> {
      const capabilities = await container.probe();
      // Never the plain process instead: a runner that was chosen for its container refuses without it.
      if (!capabilities.available) return failure(RUNNER_TEXTS.notContained);
      try {
        // PowerShell is moved into its working folder by the command itself (interpreters.ts says why); the
        // one-time code marks its line should that fail.
        const cwdNonce = randomBytes(8).toString('hex');
        const prepared = await prepare(request, policy, host, (command, where) => containedPowershellPrelude(where.cwd, where.workspaceRoot, cwdNonce) + command);
        if (!prepared.ok) return prepared.result;
        const { spec, workspaceRoot, scratchDir } = prepared;
        let launch: ContainedLaunch;
        let tools: string[] = [];
        try {
          // A program started without a shell may still call the shell itself.
          const shellFile = (await host.shell())?.file;
          const grants = await grantsFor(policy, workspaceRoot, scratchDir);
          const homes = await found.pythonHomes(await changeableFolders(grants, container));
          const python = namesPython(request) ? homes : [];
          tools = [...(await found.files()), ...python.map((home) => win32.join(home, 'python.exe'))];
          const env = withPathDirs(spec.env, python.flatMap((home) => [home, win32.join(home, 'Scripts')]));
          launch = await container.prepare(
            { owner: policy.botId, file: spec.file, args: spec.args, cwd: spec.cwd, env, grants, open: homes, network: policy.network.mode, timeoutMs: spec.timeoutMs, signal, ...(request.onlyHeld === true ? { onlyHeld: true } : {}) },
            [...tools, ...(shellFile !== undefined ? [shellFile] : [])],
          );
        } catch (err) {
          if (err instanceof CmdLineError) return failure(err.message);
          throw err;
        }
        if (!launch.ok) {
          log(`windows container: the command was not started: ${launch.reason}`);
          if (launch.reason === NOT_PREPARED.stopped) return { ...failure(''), cancelled: true };
          if (launch.reason === NOT_PREPARED.rulesChanged) return failure(RUNNER_TEXTS.rulesChanged);
          if (launch.reason === NOT_PREPARED.notHeld) return failure(RUNNER_TEXTS.notHeld);
          return failure(launch.reason === NOT_PREPARED.notFound ? launch.reason : RUNNER_TEXTS.notContained);
        }
        let result: CommandResult;
        let note: CommandNote | undefined;
        try {
          // The helper stands where the program stood: the same time limit, output caps and Stop apply to it,
          // and ending it ends the job it holds, with everything the command started.
          result = await spawnBounded({ ...spec, file: launch.file, args: launch.args, cwd: workspaceRoot, env: launch.env }, signal, onOutput);
          note = await closedNote(request, tools, (await launch.closedTools?.()) ?? []);
        } finally {
          await launch.dispose();
        }
        const cwdMarker = containedCwdMarker(cwdNonce);
        if (result.stderr.includes(cwdMarker)) {
          const said = result.stderr.slice(result.stderr.indexOf(cwdMarker) + cwdMarker.length).split(/\r?\n/)[0] ?? '';
          log(`windows container: the command was not run, its shell could not get into the working folder:${said.slice(0, 600)}`);
          return { ...failure(RUNNER_TEXTS.cwdInside), durationMs: result.durationMs };
        }
        const failed = containedFailure(result, launch.nonce);
        if (failed === null) return note === undefined ? result : { ...result, note };
        log(`windows container: the helper failed at step "${failed.step}": ${failed.message}`);
        if (failed.timedOut) return { ...result, exitCode: null, timedOut: true };
        return { ...failure(RUNNER_TEXTS.notContained), durationMs: result.durationMs };
      } catch (err) {
        log('windows container runner failed before the command started', err);
        return failure(RUNNER_TEXTS.notStarted);
      }
    },
  };
}

/**
 * Picks the strongest runner that really works on this machine and reports
 * honestly what it can do.
 *
 * The choice is made by trying, and holds for as long as the container says
 * the same of itself (see `selected` below for the one time it may not). A
 * runner chosen for its container never hands a command to a weaker one: if
 * its container stops working, its commands are refused.
 */
export function createCommandRunner(options: CommandRunnerOptions): CommandRunner {
  const { platform, log } = options;
  if (options.backend !== undefined) {
    const docker = dockerCommandRunner({ dockerPath: options.backend.dockerPath, image: options.backend.image, platform, baseEnv: baseHostEnv(), log });
    return {
      // Whatever the backend says of itself, this build's tests only ever ran it against a stand-in for Docker:
      // it never counts as verified here, so no command inside it runs without asking.
      capabilities: async () => ({ ...(await docker.capabilities()), kind: 'docker', verifiedHere: false }),
      run: (request, policy, signal, onOutput) => docker.run(request, policy, signal, onOutput),
    };
  }
  type Picked = { runner: CommandRunner; capabilities(): Promise<RunnerCapabilities> };
  const ownWords = (runner: CommandRunner): Picked => ({ runner, capabilities: () => runner.capabilities() });
  // The container this kind of computer has, when it has one. It is used only if its own probe says it really
  // works here; otherwise the plain runner is, with the reason carried along for the owner to read.
  const contained =
    options.force !== undefined ? null : platform === 'linux' ? linuxNamespaceRunner(log) : platform === 'win32' ? windowsSandboxRunner(log, options.windowsContainer !== undefined ? options.windowsContainer : windowsContainer()) : null;
  let plain: CommandRunner | undefined;
  const plainRunner = (): CommandRunner => (plain ??= restrictedProcessRunner(log, platform));
  /** The plain runner with Git's hooks switched off: only ever reached through `runOutside`. */
  let outside: RestrictedRunner | undefined;

  const choose = (measured: RunnerCapabilities | null): Picked => {
    if (options.force === 'restricted-process') return ownWords(plainRunner());
    if (options.force === 'linux-namespaces') return ownWords(linuxNamespaceRunner(log));
    if (contained === null || measured === null) return ownWords(plainRunner());
    if (measured.available) return { runner: contained, capabilities: () => Promise.resolve(measured) };
    const reason = platform === 'linux' ? 'This computer does not allow the protective container for commands.' : measured.note;
    log(`the command container is not usable here; commands will run uncontained and each will ask. ${reason}`);
    const runner = plainRunner();
    let last: { own: RunnerCapabilities; said: RunnerCapabilities } | undefined;
    return {
      runner,
      async capabilities() {
        const own = await runner.capabilities();
        if (last?.own !== own) last = { own, said: { ...own, note: `${reason} ${own.note}`, fallbackReason: reason } };
        return last.said;
      },
    };
  };

  /**
   * The choice follows what the container says of itself, and is made again only when that answer is another
   * one. On Linux that is when a "no" came only from a look that could not be made yet. On Windows it can be when
   * a result remembered from an earlier start is used at once and this start's own check disagrees with it, or
   * when that check was late (winContainer.ts). Either way a command is only ever
   * handed to the runner the choice names: the container's runner refuses when its container is not in force,
   * it does not pass the command on.
   */
  let chosen: { measured: RunnerCapabilities | null; picked: Picked } | undefined;
  const selected = async (): Promise<Picked> => {
    const measured = contained === null ? null : await contained.capabilities();
    if (chosen === undefined || chosen.measured !== measured) chosen = { measured, picked: choose(measured) };
    return chosen.picked;
  };
  return {
    capabilities: async () => (await selected()).capabilities(),
    async capabilitiesNow() {
      // While the container's first check runs there is nothing to choose by: say so instead of waiting.
      const now = await contained?.capabilitiesNow?.();
      if (now !== undefined && now.checking === true) return now;
      return (await selected()).capabilities();
    },
    onChange: (listener) => contained?.onChange?.(listener) ?? (() => undefined),
    async run(request, policy, signal, onOutput) {
      const picked = await selected();
      // Whoever sends it has looked as well. But the answer can change between that look and this moment.
      if (request.onlyHeld === true && !holdsAnyProgram(await picked.capabilities())) return failure(RUNNER_TEXTS.notHeld);
      return picked.runner.run(request, policy, signal, onOutput);
    },
    /**
     * The one way around the container, for a Git command on Windows that the owner allowed (see the contract).
     * Whoever calls this has the owner's yes for the exact command; what is checked here is that the case is
     * still the one that yes was given for: the Windows container is in force and may not open the NUL device.
     * Anything else is refused, never run. The process is the plain one, with what the plain runner always
     * gives (working folder inside the workspace, private home and temp folder, scrubbed environment, time
     * limit, output caps, the whole tree ended on Stop) and Git's hooks switched off through the environment.
     */
    async runOutside(request, policy, signal, onOutput, byRule): Promise<CommandResult> {
      const noHooks = options.gitNoHooksDir;
      if (noHooks === undefined || !isAbsolute(noHooks)) return failure(RUNNER_TEXTS.outsideNotAllowed);
      let now: RunnerCapabilities;
      try {
        now = await (await selected()).capabilities();
      } catch {
        return failure(RUNNER_TEXTS.outsideNotAllowed);
      }
      if (!(now.kind === 'windows-sandbox' && now.available && now.fsWriteConfined && now.nulDeviceClosed === true)) return failure(RUNNER_TEXTS.outsideNotAllowed);
      try {
        await mkdir(noHooks, { recursive: true, mode: 0o700 });
        if ((await readdir(noHooks)).length !== 0) return failure(RUNNER_TEXTS.outsideNoHooksDir);
      } catch {
        return failure(RUNNER_TEXTS.outsideNoHooksDir);
      }
      log(`a Git command runs outside the Windows container, ${byRule === undefined ? 'on the owner’s approval for that command' : 'by a rule learned from the owner’s answers'}`);
      outside ??= restrictedProcessRunner(log, platform);
      // The yes was for Git. A `git` in a folder of the bots that is on PATH is not Git, so it is not found here.
      const path = await withoutBotFolders(Object.fromEntries(Object.entries(baseHostEnv()).flatMap(([name, value]) => (name.toUpperCase() === 'PATH' && value !== undefined ? [[name, value]] : []))), platform);
      return outside.run(request, policy, signal, onOutput, { ...path, ...gitHardeningConfigEnv(noHooks, byRule) });
    },
  };
}

// ---------------------------------------------------------------------------
// Long-lived programs (add-on servers)
// ---------------------------------------------------------------------------

/**
 * The command set-up with one line more: just before the program starts, a
 * marker with the one-time code goes to standard error. A command's result
 * shows by its exit whether set-up worked; a program that keeps running has
 * no exit to look at, so whoever started it waits for this line and only
 * then calls the program contained.
 */
const SERVICE_READY_LINE = `printf 'wb-ready:%s\\n' "$WB_NONCE" >&2`;
const SERVICE_SETUP = NAMESPACE_SETUP.replace('\nunset WB_RW ', `\n${SERVICE_READY_LINE}\nunset WB_RW `);
// A set-up text without the marker would leave every contained start waiting for a line that never comes.
if (!SERVICE_SETUP.includes(SERVICE_READY_LINE)) throw new Error('the service set-up script could not be built');

export interface ServiceLaunch {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** True when the program is started inside the same namespaces a command runs in. */
  contained: boolean;
  /** Contained starts only: the lines on standard error that say set-up finished, or failed before the program ran. */
  markers?: { ready: string; failed: string };
  /** What to tell the owner when the container's set-up failed; the Linux wording when left out. */
  failureText?: string;
  /** An exit code in this range, before the program was ready, is the container's helper failing, not the program. */
  helperExit?: { from: number; to: number };
  /** Removes what the start left behind (a request file). Called once the program runs or has failed to. */
  dispose?(): Promise<void>;
}

export type ServiceLaunchResult = { ok: true; launch: ServiceLaunch } | { ok: false; message: string };

/** What starting an add-on program can answer instead of starting it. Fixed texts only. */
export const SERVICE_TEXTS = {
  noFolder: 'The add-on program was not started: its working folder could not be prepared.',
  badPath: 'The add-on program was not started: one of the protected folders has a name the container cannot handle.',
  notContained: 'The add-on program was not started: the protective container around it could not be set up, and it is never run without it on this computer.',
  notYet: 'The add-on program was not started: the app is still finding out how programs are kept contained on this computer. It tries again by itself in a moment.',
  containerFailed:
    'The add-on program was not started: it could not be started inside the protective container on this computer, and it was not started outside it. If you trust this program, you can switch on "Run without the container" for it in its settings.',
} as const;

let serviceRunner: CommandRunner | undefined;

/**
 * How a long-lived add-on program is started under a policy (SEC1, SEC13).
 * It follows the command runner exactly, including where that has nothing
 * to offer (X-01):
 *
 * - On Linux, when the namespace container really works here (the same
 *   probe commands use), the program starts inside it: it can write only
 *   to its own working folder, protected folders are hidden, and it has no
 *   network unless the policy says otherwise. Once that is the choice, a
 *   failed set-up is a refusal, never an uncontained start.
 * - On Windows, when the command container's own check passed on this
 *   computer, the program starts inside that container, through the same
 *   helper commands use: its rights to folders and its network follow the
 *   policy, and the folders of scripts named by their full path in its
 *   arguments are made readable to it. Here too a start that cannot be
 *   prepared is a refusal, never an uncontained start.
 * - The owner can switch the container off for one program ("Run without
 *   the container", `uncontained`), on any system. It is then started as
 *   in the next point.
 * - Everywhere else (macOS, a Linux without namespaces, a Windows without
 *   the helper or where its check failed) it is an ordinary program with a
 *   built-up environment, and `contained` is false so the page can say so.
 *   NOT VERIFIED on macOS: nothing here has run there. The Windows
 *   container has run on the hosted Windows CI runner only.
 *   The folders of the bots are taken off its PATH, where its command and
 *   the programs it starts are looked up by name. While those folders are
 *   not known, or the container is still being checked, nothing is
 *   started this way.
 *
 * The environment is the command one: built from the policy's list, never
 * inherited, and never a name that looks like a credential (P-355).
 */
export async function prepareServiceLaunch(
  spec: { command: string; args: readonly string[] },
  policy: SandboxPolicy,
  options: { platform: NodeJS.Platform; log: Log; uncontained?: boolean; windowsContainer?: WindowsContainer | null; found?: ContainerTools },
): Promise<ServiceLaunchResult> {
  let workspaceRoot: string;
  let scratchDir: string;
  try {
    await mkdir(policy.workspaceRoot, { recursive: true, mode: 0o700 });
    await mkdir(join(policy.scratchDir, 'home'), { recursive: true, mode: 0o700 });
    await mkdir(join(policy.scratchDir, 'tmp'), { recursive: true, mode: 0o700 });
    workspaceRoot = await realpath(policy.workspaceRoot);
    scratchDir = await realpath(policy.scratchDir);
  } catch (err) {
    options.log('add-on program: its working folder could not be prepared', err);
    return { ok: false, message: SERVICE_TEXTS.noFolder };
  }
  const env = buildChildEnv(policy, process.env, { home: join(scratchDir, 'home'), temp: join(scratchDir, 'tmp') });
  if (options.platform === 'win32') await makeWindowsHome(join(scratchDir, 'home')).catch(() => undefined);
  const plain = async (): Promise<ServiceLaunchResult> =>
    (await botFoldersNow()) === null ? { ok: false, message: SERVICE_TEXTS.notYet } : { ok: true, launch: { file: spec.command, args: [...spec.args], cwd: workspaceRoot, env: await withoutBotFolders(env, options.platform), contained: false } };
  // The owner's own choice for this one program ("Run without the container"), on any system.
  if (options.uncontained === true) return plain();
  if (options.platform === 'win32') {
    const container = options.windowsContainer !== undefined ? options.windowsContainer : windowsContainer();
    const now = await container?.decided();
    if (now === CONTAINER_LATE) return { ok: false, message: SERVICE_TEXTS.notYet };
    // This one names the owner's switch: it can stay so for as long as whatever holds the check back does.
    if (now === CONTAINER_UNPROVEN) return { ok: false, message: SERVICE_TEXTS.containerFailed };
    if (container === null || now?.available !== true) return plain();
    // The program's own files: a script named by its full path lies in a folder the container cannot read
    // unless it is listed. Only what the owner wrote into the server's settings is looked at.
    const named: string[] = [];
    for (const arg of spec.args) {
      if (!isAbsolute(arg)) continue;
      try {
        const info = await stat(arg);
        named.push(info.isDirectory() ? await realpath(arg) : dirname(await realpath(arg)));
      } catch {
        // Not a file or folder that exists: an ordinary argument.
      }
    }
    let launch: ContainedLaunch;
    try {
      const grants = await grantsFor(policy, workspaceRoot, scratchDir, named);
      const found = options.found ?? HOST_TOOLS;
      const homes = await found.pythonHomes(await changeableFolders(grants, container));
      launch = await container.prepare(
        { owner: policy.botId, file: spec.command, args: spec.args, cwd: workspaceRoot, env, grants, open: homes, network: policy.network.mode, timeoutMs: 0, announceReady: true },
        [...(await found.files()), ...(namesPython(spec) ? homes : []).map((home) => win32.join(home, 'python.exe'))],
      );
    } catch (err) {
      options.log('add-on program: it could not be prepared for the container', err);
      return { ok: false, message: err instanceof CmdLineError ? err.message : SERVICE_TEXTS.containerFailed };
    }
    if (!launch.ok) {
      options.log(`add-on program: it could not be prepared for the container: ${launch.reason}`);
      return { ok: false, message: launch.reason === NOT_PREPARED.notFound ? 'The add-on program could not be started. Check that the program is installed and its name is spelled as it is on this computer.' : SERVICE_TEXTS.containerFailed };
    }
    return {
      ok: true,
      launch: {
        file: launch.file,
        args: launch.args,
        cwd: workspaceRoot,
        // The helper's own environment; the program's is in the request the helper reads.
        env: launch.env,
        contained: true,
        markers: { ready: `waivebot-run:${launch.nonce}:ready`, failed: `waivebot-run:${launch.nonce}:` },
        failureText: SERVICE_TEXTS.containerFailed,
        helperExit: { from: HELPER_EXIT_BASE, to: HELPER_EXIT_LAST },
        dispose: launch.dispose,
      },
    };
  }
  if (options.platform !== 'linux') return plain();

  const now = await (serviceRunner ??= linuxNamespaceRunner(options.log)).capabilities();
  if (now === NAMESPACES_NOT_YET) return { ok: false, message: SERVICE_TEXTS.notYet };
  if (!now.available) return plain();
  const before = timesUnknown();
  const probe = createHostProbe('linux');
  const unshare = await probe('unshare');
  const sh = (await findShell('linux', probe))?.file ?? null;
  if (unshare === null || sh === null) return { ok: false, message: timesUnknown() === before ? SERVICE_TEXTS.notContained : SERVICE_TEXTS.notYet };
  const layout = await layoutFor(policy, workspaceRoot, scratchDir, workspaceRoot);
  if (layout === null) return { ok: false, message: SERVICE_TEXTS.badPath };
  const nonce = randomBytes(12).toString('hex');
  const flags = ['--user', '--map-root-user', '--mount', '--pid', '--fork', '--kill-child'];
  if (policy.network.mode !== 'unrestricted') flags.push('--net');
  return {
    ok: true,
    launch: {
      file: unshare,
      args: [...flags, '--', sh, '-c', SERVICE_SETUP, 'waivebot-service', spec.command, ...spec.args],
      cwd: workspaceRoot,
      env: await setupEnv(env, layout, workspaceRoot, nonce),
      contained: true,
      markers: { ready: `wb-ready:${nonce}`, failed: `wb-setup-failed:${nonce}:` },
    },
  };
}

// ---------------------------------------------------------------------------
// Other programs the app starts (the owner's coding programs)
// ---------------------------------------------------------------------------

export interface ContainedProgram {
  /** What to start in the program's place: the container's helper and its one argument. */
  file: string;
  args: string[];
  /** The environment to start the helper with. The program's own (the one given, with a temp folder it can write to) travels in the helper's request. */
  env: Record<string, string>;
  /** The helper's own failure in how a start ended and what it printed, or null when the program itself ran. */
  failure(result: { exitCode: number | null; stderr: string }): string | null;
  dispose(): Promise<void>;
}

/** `later`: nothing is wrong with the program or the container, it is only not known yet how it can be started. */
export type ContainedProgramResult = { ok: true; program: ContainedProgram } | { ok: false; reason: string; later?: true };

/**
 * Puts one program the app starts itself (not a bot's command, not an add-on) inside this computer's container
 * for programs: it may change `folder` and a scratch folder of its own, read the tool folders, and use the
 * network only when `network` says so.
 *
 * Null when this computer has no such container in force: the caller then starts the program as it always
 * did, and says so where it says anything. A refusal (`ok: false`) is never a reason to start it uncontained.
 *
 * Only the Windows container offers this today. The Linux namespace container is built around a bot's policy
 * and is not used for these programs; nothing here asks which system it is on, only whether a container answers.
 */
export async function containProgram(
  start: { owner: string; file: string; args: readonly string[]; folder: string; scratchDir: string; env: Record<string, string>; network: boolean; timeoutMs: number },
  options: { log: Log; windowsContainer?: WindowsContainer | null },
): Promise<ContainedProgramResult | null> {
  const container = options.windowsContainer !== undefined ? options.windowsContainer : windowsContainer();
  if (container === null) return null;
  const now = await container.decided();
  if (now === CONTAINER_LATE || (!now.available && (await botFoldersNow()) === null)) return { ok: false, reason: 'the container is still being checked, or the folders of the bots are not known yet', later: true };
  if (now === CONTAINER_UNPROVEN) return { ok: false, reason: 'the check of the container could not be run to its end, and the container has worked on this computer before' };
  if (!now.available) return null;
  try {
    const temp = join(start.scratchDir, 'tmp');
    await mkdir(temp, { recursive: true, mode: 0o700 });
    const folder = await realpath(start.folder);
    const scratchDir = await realpath(start.scratchDir);
    const env = { ...start.env, TEMP: join(scratchDir, 'tmp'), TMP: join(scratchDir, 'tmp') };
    const launch = await container.prepare(
      {
        owner: start.owner,
        file: start.file,
        args: start.args,
        cwd: folder,
        env,
        grants: { workspaceRoot: folder, scratchDir, writablePaths: [], readablePaths: [], deniedPaths: [], readOnlyPaths: [], toolDirs: [] },
        network: start.network ? 'unrestricted' : 'off',
        timeoutMs: start.timeoutMs,
      },
      await windowsToolFiles(),
    );
    if (!launch.ok) {
      options.log(`a program could not be prepared for the container: ${launch.reason}`);
      return { ok: false, reason: launch.reason };
    }
    const { nonce } = launch;
    return {
      ok: true,
      program: {
        file: launch.file,
        args: launch.args,
        env: launch.env,
        failure(result) {
          const failed = containedFailure(result, nonce);
          return failed === null ? null : `${failed.step}: ${failed.message}`;
        },
        dispose: launch.dispose,
      },
    };
  } catch (err) {
    options.log('a program could not be prepared for the container', err);
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
