import { createHash } from 'node:crypto';
import { isAbsolute, posix, win32 } from 'node:path';
import { isSecretName } from '../../shared/sandbox';
import type { CommandRequest, CommandResult, RunnerCapabilities, SandboxPolicy } from '../../shared/sandbox';
import type { CommandRunner, Log } from '../contracts';
import { runHostProgram } from './hostProgram';
import type { HostProgramResult, HostProgramSpec } from './hostProgram';
import { HARD_MAX_TIMEOUT_MS } from './proc';

/**
 * Commands run inside a Docker container (requirement S12, ledger row
 * P-379): one container per workspace, every capability dropped, no new
 * privileges, memory, CPU and process limits, and no network unless the
 * bot's policy allows one. The flags are the earlier project's.
 *
 * ============================================================================
 * BUILT TO DOCKER'S DOCUMENTATION. NEVER RUN AGAINST A REAL DOCKER.
 * ============================================================================
 * The machine this was written on has no Docker. The argument list is a
 * table test and the runner is tested against a stand-in program that
 * records what it was started with. Whether a real Docker accepts these
 * arguments, on Linux or on Windows, has not been seen. The runner
 * therefore always reports `verifiedHere: false`, which keeps every command
 * asking first.
 *
 * What differs from the earlier project, on purpose:
 *
 * - The container lives for one command (`run --rm`) instead of sitting in
 *   the background between commands. Nothing is left running when the app
 *   closes, and a change to the bot's network rule holds from the next
 *   command on. Commands of one workspace wait for each other, so there is
 *   still never more than one container per workspace.
 * - The image is never fetched: `--pull never`. An owner who names an image
 *   gets it themselves; the app does not download gigabytes unasked.
 * - No home volume. The container sees the workspace and nothing else of
 *   the computer.
 * - The network is off unless the bot's rule is "unrestricted". Docker
 *   cannot hold a container to a list of addresses, so a list means off.
 */

export interface DockerBackendOptions {
  /** Absolute path of the docker program. */
  dockerPath: string;
  /** The image the owner named in settings. Never pulled silently. */
  image: string;
  platform: NodeJS.Platform;
  /** Injected so the backend can be tested without Docker. Defaults to `runHostProgram`. */
  runProgram?(spec: HostProgramSpec): Promise<HostProgramResult>;
  /** PATH and the like, for the docker client itself. */
  baseEnv: Record<string, string | undefined>;
  log: Log;
}

export interface DockerRunInput {
  image: string;
  /** Stable per workspace, so one workspace has one container. */
  containerName: string;
  policy: SandboxPolicy;
  /** The working folder inside the workspace, as the container sees it. */
  workdir: string;
  /** The environment of the command, already filtered. */
  env: Record<string, string>;
  /** The program and its arguments inside the container. */
  command: readonly string[];
  /** `uid:gid` to run as, so that files made in the folder belong to the owner. Linux hosts only. */
  user?: string;
  /** Keep standard input open: the command is handed something to read. */
  stdin?: boolean;
}

/** Where the workspace is inside the container. */
export const DOCKER_WORKSPACE = '/workspace';
/** The earlier project's limits. */
export const DOCKER_LIMITS = { memoryMb: 4096, cpus: 2, pids: 512 } as const;

/** The arguments of `docker run` for one command. Pure, so the flags are a table test. */
export function dockerRunArgs(input: DockerRunInput): string[] {
  const { policy } = input;
  const args = [
    'run',
    '--rm',
    // Whatever is not on this computer already is not fetched.
    '--pull',
    'never',
    '--name',
    input.containerName,
    '--hostname',
    'workspace',
    '--label',
    'waivebot.type=workspace',
    // The one folder of the computer the container sees.
    '-v',
    `${policy.workspaceRoot}:${DOCKER_WORKSPACE}`,
    '-w',
    input.workdir,
    '--memory',
    `${DOCKER_LIMITS.memoryMb}m`,
    '--cpus',
    String(DOCKER_LIMITS.cpus),
    '--pids-limit',
    String(DOCKER_LIMITS.pids),
    '--security-opt',
    'no-new-privileges',
    '--cap-drop',
    'ALL',
  ];
  // Off for "off" and for a list of addresses alike: only a rule that allows everything gets a network.
  if (policy.network.mode !== 'unrestricted') args.push('--network', 'none');
  if (input.user !== undefined) args.push('--user', input.user);
  if (input.stdin === true) args.push('-i');
  for (const [name, value] of Object.entries(input.env)) args.push('-e', `${name}=${value}`);
  args.push(input.image, ...input.command);
  return args;
}

/** One name per workspace folder: the same folder always gets the same container, and two folders never share one. */
export function dockerContainerName(workspaceRoot: string): string {
  return `waivebot-ws-${createHash('sha256').update(workspaceRoot).digest('hex').slice(0, 16)}`;
}

/** What the command sees of the environment. Nothing of the host's own: its PATH and home mean nothing in there. */
export function dockerEnv(policy: SandboxPolicy, hostEnv: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  // Only names the owner put on the bot's list themselves, and never one that looks like a credential.
  for (const name of policy.envAllowlist) {
    const value = hostEnv[name];
    if (value === undefined || isSecretName(name) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || /[\0\r\n]/.test(value)) continue;
    env[name] = value;
  }
  // The container's own scratch space; it goes with the container.
  env['HOME'] = '/tmp';
  env['TMPDIR'] = '/tmp';
  env['TERM'] = 'dumb';
  env['PAGER'] = 'cat';
  env['GIT_PAGER'] = 'cat';
  env['GIT_TERMINAL_PROMPT'] = '0';
  env['PYTHONUNBUFFERED'] = '1';
  env['PIP_DISABLE_PIP_VERSION_CHECK'] = '1';
  return env;
}

export const DOCKER_TEXTS = {
  untested: 'Commands run in a Docker container that sees only the bot\'s folder, with no network unless the bot may use any. This was built to Docker\'s documentation and has never been run against a real Docker, so every command still asks first.',
  notAnswering: 'Docker was found but did not answer. Start Docker, then try again. Commands are not run until it does.',
  outsideFolder: 'The command was not run: in Docker a command can only start inside the bot\'s own folder.',
  badFolder: 'The command was not run: the bot\'s folder has a name Docker cannot be given safely.',
  windowsShell: 'The command was not run: the Docker container runs Linux commands, and this one is written for Windows.',
  // No page of the app has a field for this yet: both values live in the settings file only.
  noImage: 'The command was not run: commands are set to run in Docker, but no image is named ("agent.dockerImage" in the settings file; the app has no page for it yet).',
} as const;

const failure = (stderr: string): CommandResult => ({ exitCode: null, stdout: '', stderr, truncated: false, timedOut: false, cancelled: false, durationMs: 0 });

/** The folder the command starts in, as the container names it, or null when it is not inside the workspace. */
export function dockerWorkdir(workspaceRoot: string, cwd: string | undefined, platform: NodeJS.Platform): string | null {
  if (cwd === undefined) return DOCKER_WORKSPACE;
  const api = platform === 'win32' ? win32 : posix;
  const rel = api.relative(workspaceRoot, cwd);
  if (rel === '') return DOCKER_WORKSPACE;
  if (rel === '..' || rel.startsWith(`..${api.sep}`) || api.isAbsolute(rel)) return null;
  return posix.join(DOCKER_WORKSPACE, ...rel.split(api.sep));
}

/** Whether `-v <folder>:/workspace` says what it means: Docker splits that argument at colons. */
function mountable(workspaceRoot: string, platform: NodeJS.Platform): boolean {
  if (/[\0\r\n]/.test(workspaceRoot)) return false;
  if (platform === 'win32') return /^[A-Za-z]:[\\/]/.test(workspaceRoot) && !workspaceRoot.slice(2).includes(':');
  return workspaceRoot.startsWith('/') && !workspaceRoot.includes(':');
}

export function dockerCommandRunner(options: DockerBackendOptions): CommandRunner {
  const { dockerPath, image, platform, log } = options;
  const runProgram = options.runProgram ?? runHostProgram;
  // The docker program itself gets the host's PATH and the like, and never anything that looks like a credential.
  const clientEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.baseEnv)) if (value !== undefined && !isSecretName(name)) clientEnv[name] = value;
  /** A folder that exists for the docker program to start in; what it is does not matter to it. */
  const clientCwd = isAbsolute(dockerPath) ? (platform === 'win32' ? win32 : posix).dirname(dockerPath) : dockerPath;
  const docker = (args: readonly string[], timeoutMs: number, extra: Partial<HostProgramSpec> = {}): Promise<HostProgramResult> => runProgram({ file: dockerPath, args, cwd: clientCwd, env: clientEnv, timeoutMs, ...extra });

  const off = (note: string): RunnerCapabilities => ({ kind: 'docker', available: false, fsWriteConfined: false, fsReadDenied: false, networkOff: false, networkAllowlist: false, processTreeKill: false, verifiedHere: false, note });
  let answered: { at: number; ok: boolean } | null = null;
  /** Whether the Docker service answers. Asked again after a while, because the owner may start it while the app runs. */
  const answers = async (): Promise<boolean> => {
    const now = Date.now();
    if (answered !== null && now - answered.at < (answered.ok ? 60_000 : 5_000)) return answered.ok;
    let ok = false;
    try {
      const result = await docker(['version', '--format', '{{.Server.Version}}'], 10_000);
      ok = result.exitCode === 0 && result.stdout.trim() !== '';
    } catch (err) {
      log('docker could not be asked for its version', err);
    }
    answered = { at: now, ok };
    return ok;
  };

  /** Commands of one workspace run one after the other: one container per workspace, never two. */
  const queues = new Map<string, Promise<unknown>>();
  const inTurn = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const run = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    queues.set(key, settled);
    void settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    return run;
  };

  const clamp = (request: CommandRequest, limits: SandboxPolicy['limits']): number => {
    const fallback = request.shell === 'none' ? limits.defaultTimeoutMs : limits.shellTimeoutMs;
    const wanted = request.timeoutMs !== undefined && Number.isFinite(request.timeoutMs) && request.timeoutMs > 0 ? request.timeoutMs : fallback;
    return Math.max(1, Math.min(Math.floor(wanted), limits.maxTimeoutMs, HARD_MAX_TIMEOUT_MS));
  };

  return {
    async capabilities() {
      if (image.trim() === '') return off(DOCKER_TEXTS.noImage);
      if (!(await answers())) return off(DOCKER_TEXTS.notAnswering);
      // What the flags ask Docker for. None of it was measured here, which is what `verifiedHere` says.
      return { kind: 'docker', available: true, fsWriteConfined: true, fsReadDenied: true, networkOff: true, networkAllowlist: false, processTreeKill: true, verifiedHere: false, note: DOCKER_TEXTS.untested };
    },

    async run(request, policy, signal, onOutput) {
      if (image.trim() === '') return failure(DOCKER_TEXTS.noImage);
      if (request.shell === 'powershell' || request.shell === 'cmd') return failure(DOCKER_TEXTS.windowsShell);
      if (typeof policy?.workspaceRoot !== 'string' || !mountable(policy.workspaceRoot, platform)) return failure(DOCKER_TEXTS.badFolder);
      const workdir = dockerWorkdir(policy.workspaceRoot, request.cwd, platform);
      if (workdir === null) return failure(DOCKER_TEXTS.outsideFolder);
      const containerName = dockerContainerName(policy.workspaceRoot);
      const command = request.shell === 'sh' ? ['sh', '-c', request.command] : [request.command, ...(request.args ?? [])];
      // On Linux the command runs as the person who runs the app, so the files it makes are theirs and not root's.
      const user = platform === 'linux' && typeof process.getuid === 'function' && typeof process.getgid === 'function' ? `${process.getuid()}:${process.getgid()}` : undefined;
      const args = dockerRunArgs({
        image,
        containerName,
        policy,
        workdir,
        env: dockerEnv(policy, options.baseEnv),
        command,
        ...(user !== undefined ? { user } : {}),
        ...(request.stdin !== undefined ? { stdin: true } : {}),
      });
      const spec: Partial<HostProgramSpec> = {
        ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
        maxStdoutBytes: policy.limits.maxStdoutBytes,
        maxStderrBytes: policy.limits.maxStderrBytes,
        signal,
        ...(onOutput !== undefined ? { onStdout: (text: string) => onOutput({ stream: 'stdout', text }) } : {}),
      };
      return inTurn(containerName, async () => {
        if (signal.aborted) return { ...failure(''), cancelled: true };
        try {
          if (!(await answers())) return failure(`The command was not run: ${DOCKER_TEXTS.notAnswering}`);
          let result = await docker(args, clamp(request, policy.limits), spec);
          // A container of that name left behind by an app that was stopped: cleared away, then once more.
          if (result.exitCode === 125 && /is already in use/i.test(result.stderr) && !signal.aborted) {
            await docker(['rm', '-f', containerName], 30_000);
            result = await docker(args, clamp(request, policy.limits), spec);
          }
          // Stopping the docker program does not stop the container it started. This does, and with it
          // everything the command started inside.
          if (result.timedOut || result.cancelled) await docker(['rm', '-f', containerName], 30_000).catch((err: unknown) => log('a container could not be stopped', err));
          return result;
        } catch (err) {
          log('the docker runner failed', err);
          return failure('The command was not run: Docker could not be started.');
        }
      });
    },
  };
}
