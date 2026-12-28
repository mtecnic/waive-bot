import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import type { CommandResult } from '../../shared/sandbox';
import { CmdLineError, hostSpawnLookup, resolveSpawn } from './winCommand';
import { killWindowsTree, REAL_WIN_TREE_OPS, survivorsSentence, systemProgram } from './winTree';
import type { TreeKillReport } from './winTree';

export interface SpawnSpec {
  /**
   * Program to start. Never a shell string: the caller has already chosen the shell and its arguments. On
   * Windows a bare name is found through PATH and PATHEXT first, and a `.cmd` or `.bat` file is started
   * through cmd.exe with these same arguments (winCommand.ts).
   */
  file: string;
  args: string[];
  cwd: string;
  /** The complete environment of the child; nothing is inherited beyond it. */
  env: Record<string, string>;
  stdin?: string;
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
}

/** The capture caps of the earlier project, used when a caller has no policy to take them from. */
export const DEFAULT_MAX_STDOUT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_STDERR_BYTES = 512 * 1024;
/** No command runs longer than this, whatever asked for it. */
export const HARD_MAX_TIMEOUT_MS = 3_600_000;

/** How long a tree is given to end after a polite request before it is killed outright. */
const TERM_GRACE_MS = 2000;
/**
 * How long after the process itself has gone its output pipes may stay open.
 * Something it started in the background can hold them; without this limit a
 * finished command would look as if it were still running.
 */
const PIPE_GRACE_MS = 1000;

const isWindows = (platform: NodeJS.Platform): boolean => platform === 'win32';

/** A pid this module may signal: a real child, never the host itself, never "every process" (0, -1) and never init. */
function killable(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid;
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    // A negative pid addresses the whole process group. Children are started
    // as leaders of their own group, so this reaches what they started and
    // can never reach the host, which is in another group.
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Windows: the tree is listed first, then ended, then checked (see winTree.ts). The host and its parent are never
 * touched. Runs only on Windows. The logic is tested with a made-up process list on any system; the real calls
 * have run on the hosted Windows CI runner only (see winTree.ts).
 */
function killTreeOnWindows(pid: number, startedAtMs: number | undefined): Promise<TreeKillReport> {
  return killWindowsTree({ pid, ...(startedAtMs !== undefined ? { startedAtMs } : {}) }, REAL_WIN_TREE_OPS, new Set([process.pid, process.ppid]));
}

const run = (file: string, args: string[]): Promise<string | null> =>
  new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 5000 }, (err, stdout) => resolve(err === null ? String(stdout).trim() : null));
  });

/**
 * Something that tells one process from a later one that was given the same
 * number: the moment it was started, as the system records it. Process ids
 * are handed out again once a process has gone, quickly so on Windows, so a
 * number written down earlier does not say who has it now.
 *
 * Null when it cannot be read; a caller must then treat the process as not
 * the one it knew.
 *
 * Linux reads the start time from /proc and is exercised by the tests.
 * NOT VERIFIED HERE: the macOS (`ps`) and Windows (PowerShell) branches.
 */
export async function processStartMark(pid: number, platform: NodeJS.Platform): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (platform === 'linux') {
    try {
      const stat = await readFile(`/proc/${String(pid)}/stat`, 'utf8');
      // The program's name sits in brackets and may itself hold spaces or brackets; the fields are counted after its last ")".
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      // Field 22 of the line (start time, in clock ticks since boot) is the 20th after the name.
      const started = rest[19];
      return started !== undefined && /^\d+$/.test(started) ? `linux:${started}` : null;
    } catch {
      return null;
    }
  }
  if (isWindows(platform)) {
    const out = await run(systemProgram('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${String(pid)}).StartTime.ToFileTimeUtc()`]);
    return out !== null && /^\d+$/.test(out) ? `win:${out}` : null;
  }
  const out = await run('/bin/ps', ['-o', 'lstart=', '-p', String(pid)]);
  return out !== null && out !== '' ? `ps:${out}` : null;
}

/**
 * Ends a process and everything it started. Resolves when the tree is gone or after a short grace period.
 * `startedAtMs` is when the caller started it, if it knows: on Windows that lets what the process started be
 * found even after the process itself has gone.
 */
export async function killTree(pid: number, platform: NodeJS.Platform, startedAtMs?: number): Promise<void> {
  if (!killable(pid)) return;
  if (isWindows(platform)) {
    await killTreeOnWindows(pid, startedAtMs);
    return;
  }
  if (!signalGroup(pid, 'SIGTERM')) return;
  const deadline = Date.now() + TERM_GRACE_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    if (!signalGroup(pid, 0)) return;
  }
  signalGroup(pid, 'SIGKILL');
}

/** Collects one stream up to a byte cap and keeps reading past it, so a noisy child is never blocked on a full pipe. */
class CappedCapture {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  truncated = false;

  constructor(private readonly cap: number) {}

  /** Returns the part of the chunk that was kept. */
  add(chunk: Buffer): Buffer | null {
    const room = this.cap - this.bytes;
    if (room <= 0) {
      this.truncated = true;
      return null;
    }
    const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
    if (kept.length < chunk.length) this.truncated = true;
    this.chunks.push(kept);
    this.bytes += kept.length;
    return kept;
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

function emptyResult(partial: Partial<CommandResult>): CommandResult {
  return { exitCode: null, stdout: '', stderr: '', truncated: false, timedOut: false, cancelled: false, durationMs: 0, ...partial };
}

/**
 * Starts one process with every bound applied: a timeout, output caps, and a
 * kill of the whole process tree on timeout or abort. Never rejects: a
 * process that cannot start is a result with exitCode null and the reason in
 * stderr. The only place in the agent host that may start a process.
 */
export function spawnBounded(
  spec: SpawnSpec,
  signal: AbortSignal,
  onOutput?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void,
): Promise<CommandResult> {
  const started = Date.now();
  const platform = process.platform;
  if (signal.aborted) return Promise.resolve(emptyResult({ cancelled: true }));
  const timeoutMs = Math.max(1, Math.min(spec.timeoutMs, HARD_MAX_TIMEOUT_MS));

  return new Promise<CommandResult>((resolve) => {
    let child: ChildProcess;
    try {
      // Windows: a bare name is found through PATH and PATHEXT, and a .cmd or .bat file is started through
      // cmd.exe with one carefully written command line (winCommand.ts). Elsewhere this changes nothing. When
      // cmd.exe is in between, the process id below is cmd's and the program is its child: the tree kill
      // starts from cmd and finds the program by its parent id.
      const how = resolveSpawn(spec.file, spec.args, platform, hostSpawnLookup(spec.env, spec.cwd));
      child = spawn(how.file, how.args, {
        cwd: spec.cwd,
        env: spec.env,
        // Its own process group, so a timeout can end what it started as well.
        detached: !isWindows(platform),
        windowsHide: true,
        ...(how.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      const reason = err instanceof CmdLineError ? err.message : `The program could not be started: ${err instanceof Error ? err.message : String(err)}`;
      resolve(emptyResult({ stderr: reason, durationMs: Date.now() - started }));
      return;
    }

    // Read just after the start: on Windows it tells this process from a later one given the same number.
    const startedAtMs = Date.now();
    const out = new CappedCapture(spec.maxStdoutBytes);
    const errOut = new CappedCapture(spec.maxStderrBytes);
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let startError: string | undefined;
    let exitCode: number | null = null;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let pipeTimer: ReturnType<typeof setTimeout> | undefined;
    /** Windows: the ending of the tree, once asked for. The result waits for it, so "stopped" is said only after the check. */
    let treeKill: Promise<void> | undefined;
    let treeKillDone = false;
    let leftRunning = '';
    let exited = false;

    const forward = (stream: 'stdout' | 'stderr', capture: CappedCapture): ((chunk: Buffer) => void) => {
      const decoder = new StringDecoder('utf8');
      return (chunk) => {
        const kept = capture.add(chunk);
        if (kept === null || onOutput === undefined) return;
        const text = decoder.write(kept);
        if (text === '') return;
        try {
          onOutput({ stream, text });
        } catch {
          // A listener that fails must not take the command down with it.
        }
      };
    };
    child.stdout?.on('data', forward('stdout', out));
    child.stderr?.on('data', forward('stderr', errOut));
    // A program that never reads its input closes the pipe; that is not an error of ours.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(spec.stdin ?? '');

    const endTree = (): void => {
      const pid = child.pid;
      if (pid === undefined || !killable(pid)) return;
      if (isWindows(platform)) {
        treeKill ??= killTreeOnWindows(pid, startedAtMs)
          .then((report) => {
            leftRunning = survivorsSentence(report);
          })
          .catch(() => undefined)
          .then(() => {
            treeKillDone = true;
          });
        return;
      }
      signalGroup(pid, 'SIGTERM');
      if (killTimer === undefined) killTimer = setTimeout(() => signalGroup(pid, 'SIGKILL'), TERM_GRACE_MS);
    };

    const timer = setTimeout(() => {
      // A command that has ended by itself did not run out of time, even if what it left behind is still being ended.
      if (exited) return;
      timedOut = true;
      endTree();
    }, timeoutMs);
    const onAbort = (): void => {
      if (settled) return;
      cancelled = true;
      endTree();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const finish = (): void => {
      if (settled) return;
      if (treeKill !== undefined && !treeKillDone) {
        // The root has gone but the rest of its tree is still being ended and checked.
        void treeKill.then(finish);
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (pipeTimer !== undefined) clearTimeout(pipeTimer);
      signal.removeEventListener('abort', onAbort);
      // Reaping the process is not enough: each pipe is a handle of the host
      // until it is closed, and a host that runs thousands of commands would
      // otherwise run out of them.
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.removeAllListeners();
      const notes = [startError, leftRunning].filter((note): note is string => note !== undefined && note !== '').join('\n');
      const stderr = errOut.text();
      resolve({
        exitCode: timedOut || cancelled ? null : exitCode,
        stdout: out.text(),
        stderr: notes === '' ? stderr : stderr === '' ? notes : `${stderr}\n${notes}`,
        truncated: out.truncated || errOut.truncated,
        timedOut: timedOut && !cancelled,
        cancelled,
        durationMs: Date.now() - started,
      });
    };

    child.on('error', (err: NodeJS.ErrnoException) => {
      startError = err.code === 'ENOENT' ? 'The program was not found.' : `The program could not be started: ${err.message}`;
      finish();
    });
    child.on('exit', (code) => {
      exitCode = code;
      exited = true;
      const pid = child.pid;
      // Whatever the command left running in its group ends with it: a
      // command is over when it returns, and nothing it started may outlive it.
      if (pid !== undefined && killable(pid) && !isWindows(platform)) signalGroup(pid, 'SIGKILL');
      pipeTimer = setTimeout(() => {
        // Windows has no group to end at the exit. Pipes still open a second later mean something the command
        // started is holding them: that is looked for and ended now, and only then (the list costs a second or two).
        if (isWindows(platform)) endTree();
        finish();
      }, PIPE_GRACE_MS);
    });
    child.on('close', (code) => {
      if (exitCode === null) exitCode = code;
      finish();
    });
  });
}
