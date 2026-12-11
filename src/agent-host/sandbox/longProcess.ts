import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { killTree } from './proc';
import { hostSpawnLookup, resolveSpawn } from './winCommand';

/**
 * A process that keeps running: the managed model runner, an add-on server
 * that talks over its standard streams. Unlike a command (proc.ts) it has no
 * time limit and its output is handed on as it arrives instead of collected.
 *
 * Started without a shell, as the leader of its own process group, with
 * exactly the environment given: nothing of the host's own environment is
 * inherited, so a key that happens to be set for the app never reaches it.
 * This module contains nothing: whoever calls it has already decided what
 * may run and under which policy.
 */
export interface LongProcessSpec {
  /** Program to start. Never a shell string. */
  file: string;
  args: string[];
  cwd: string;
  /** The complete environment of the child. */
  env: Record<string, string>;
  /** Output handed to listeners in total, per stream; beyond it output is still read (the child is never blocked) and dropped. */
  maxLogBytes: number;
}

export interface LongProcess {
  /** Undefined when the program could not be started; `exited` then resolves at once. */
  pid: number | undefined;
  /** Writes to the child's standard input. False when it is no longer open. */
  write(text: string): boolean;
  onStdout(cb: (text: string) => void): void;
  onStderr(cb: (text: string) => void): void;
  /** Resolves once, when the process has gone. `code` is null when a signal ended it or it never started. */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Closes standard input and waits `graceMs` for the process to end by itself, then ends it and everything it started. */
  stop(graceMs: number): Promise<void>;
}

/** How long after the process itself has gone its output pipes may stay open before it is reported as ended. */
const PIPE_GRACE_MS = 1000;

export function startLongProcess(spec: LongProcessSpec, platform: NodeJS.Platform = process.platform): LongProcess {
  // Windows: a bare name (`npx`) is found through PATH and PATHEXT, and a .cmd or .bat file is started through
  // cmd.exe with one carefully written command line (winCommand.ts); never through `shell: true`, which would
  // hand the arguments to cmd unquoted. Elsewhere this changes nothing. With cmd.exe in between, `pid` is
  // cmd's: closing the input ends the program and cmd after it, and a forced stop walks the tree from cmd.
  // An argument that cannot be written into such a line throws here, like any other start that cannot be made.
  const how = resolveSpawn(spec.file, spec.args, platform, hostSpawnLookup(spec.env, spec.cwd));
  const child = spawn(how.file, how.args, {
    cwd: spec.cwd,
    env: spec.env,
    shell: false,
    // Its own group, so stopping it reaches what it started and can never reach the host.
    detached: platform !== 'win32',
    windowsHide: true,
    ...(how.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const startedAtMs = Date.now();
  const listeners = { stdout: [] as ((text: string) => void)[], stderr: [] as ((text: string) => void)[] };
  const pipe = (stream: NodeJS.ReadableStream | null, which: 'stdout' | 'stderr'): void => {
    if (stream === null) return;
    const decoder = new StringDecoder('utf8');
    let handed = 0;
    stream.on('data', (chunk: Buffer) => {
      if (handed >= spec.maxLogBytes) return;
      const room = spec.maxLogBytes - handed;
      const part = chunk.byteLength > room ? chunk.subarray(0, room) : chunk;
      handed += part.byteLength;
      const text = decoder.write(part);
      if (text === '') return;
      for (const cb of listeners[which]) {
        try {
          cb(text);
        } catch {
          // A listener's fault must not stop the reading: the child would block on a full pipe.
        }
      }
    });
    stream.on('error', () => undefined);
  };
  pipe(child.stdout, 'stdout');
  pipe(child.stderr, 'stderr');
  child.stdin?.on('error', () => undefined);

  let gone = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    const done = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (gone) return;
      gone = true;
      resolve({ code, signal });
    };
    // 'close' means the output has been read to the end. Something the process started in the background can hold
    // the pipes open after it has gone, so the wait for that is bounded.
    child.once('close', (code, signal) => done(code, signal));
    child.once('exit', (code, signal) => {
      setTimeout(() => done(code, signal), PIPE_GRACE_MS).unref();
    });
    // A program that cannot be started at all reports an error and never exits.
    child.once('error', () => done(null, null));
  });

  return {
    pid: child.pid,
    write(text) {
      const stdin = child.stdin;
      if (gone || stdin === null || stdin.destroyed || !stdin.writable) return false;
      stdin.write(text);
      return true;
    },
    onStdout: (cb) => {
      listeners.stdout.push(cb);
    },
    onStderr: (cb) => {
      listeners.stderr.push(cb);
    },
    exited,
    async stop(graceMs) {
      if (gone) return;
      try {
        child.stdin?.end();
      } catch {
        /* already closed */
      }
      const waited = await Promise.race([exited.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), Math.max(0, graceMs)))]);
      if (waited) return;
      if (child.pid !== undefined) await killTree(child.pid, platform, startedAtMs);
      // A group that ignored the request was killed outright; its exit follows at once.
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))]);
    },
  };
}
