import type { SandboxPolicy } from '../../shared/sandbox';
import { startLongProcess } from './longProcess';
import { prepareServiceLaunch, SERVICE_TEXTS } from './runner';

export interface StdioServiceSpec {
  /** Program to start. Never a shell string. */
  command: string;
  args: string[];
}

export interface StdioServiceOptions {
  /** The most one line may hold; a longer one ends the service. */
  maxLineBytes: number;
  /** How much of the service's error output is kept for the log. */
  maxLogBytes: number;
  platform: NodeJS.Platform;
  /** The owner chose "Run without the container" for this program: it is started as an ordinary one. */
  uncontained?: boolean;
  log(message: string, err?: unknown): void;
}

export interface StdioService {
  /** Writes one line to the service's standard input. False when it is no longer running. */
  write(line: string): boolean;
  onLine(cb: (line: string) => void): void;
  onExit(cb: (info: { code: number | null; signal: NodeJS.Signals | null }) => void): void;
  /** Ends the service and everything it started. */
  stop(): Promise<void>;
  /** Whether the process is held inside the operating system's sandbox, as the runner really verified it. */
  contained: boolean;
  /** The last of what the service wrote to its error output, for the log. Never shown to a model. */
  errorLog(): string;
}

/** How long a contained start may take to report that its set-up finished. */
const READY_TIMEOUT_MS = 20_000;
/** How long a service gets to end by itself, once its input is closed, before it and everything it started is ended. */
const STOP_GRACE_MS = 2000;

/**
 * Starts a long-lived program that talks in lines over its standard streams
 * (an add-on server), under a sandbox policy (SEC1, SEC13, P-355).
 *
 * - Where it runs and what it can touch is `prepareServiceLaunch`'s answer:
 *   inside the command container where one works on this computer (Linux
 *   namespaces, or the Windows container), and as a plain program where
 *   none does or where the owner chose "Run without the container" for
 *   this one program (`uncontained`). `contained` says which. A contained
 *   start is only reported once the set-up inside the container said it
 *   finished; a set-up that failed is a refusal, and nothing is started in
 *   its place.
 * - Its environment is built from the policy's list. Nothing is inherited,
 *   so a key set for the app, or for the shell the app was started from,
 *   never reaches it.
 * - One line is one message. A line longer than `maxLineBytes` ends the
 *   service: a reader that dies of an over-long line while the connection
 *   goes on looking healthy leaves every later call to sit out its whole
 *   time limit.
 * - Its error output is read to the end (so it never blocks on a full
 *   pipe) and only the last `maxLogBytes` are kept.
 * - `stop` closes its input, waits a moment, then ends the whole process
 *   tree.
 */
export async function startStdioService(spec: StdioServiceSpec, policy: SandboxPolicy, options: StdioServiceOptions): Promise<StdioService> {
  const prepared = await prepareServiceLaunch(spec, policy, { platform: options.platform, log: options.log, ...(options.uncontained === true ? { uncontained: true } : {}) });
  if (!prepared.ok) throw new Error(prepared.message);
  const { launch } = prepared;
  const notContained = launch.failureText ?? SERVICE_TEXTS.notContained;

  // The cap of the long process counts everything it ever hands on, which would silence a healthy service after
  // a while; lines and the error log are bounded here instead, each in the way that fits it.
  let child: ReturnType<typeof startLongProcess>;
  try {
    child = startLongProcess({ file: launch.file, args: launch.args, cwd: launch.cwd, env: launch.env, maxLogBytes: Number.MAX_SAFE_INTEGER }, options.platform);
  } catch (err) {
    await launch.dispose?.();
    throw err;
  }

  const lineListeners: ((line: string) => void)[] = [];
  const exitListeners: ((info: { code: number | null; signal: NodeJS.Signals | null }) => void)[] = [];
  /** Lines that arrived before anyone listened. */
  const early: string[] = [];
  let pending = '';
  let pendingBytes = 0;
  let stopped = false;
  let errorLog = '';
  let errorLine = '';
  let ready: (() => void) | undefined;
  let failed: ((err: Error) => void) | undefined;
  const maxLine = Math.max(1, options.maxLineBytes);
  const maxLog = Math.max(0, options.maxLogBytes);

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await child.stop(STOP_GRACE_MS);
  };

  const deliver = (line: string): void => {
    const text = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (text.trim() === '') return;
    if (lineListeners.length === 0) {
      if (early.length < 1000) early.push(text);
      return;
    }
    for (const cb of lineListeners) {
      try {
        cb(text);
      } catch (err) {
        options.log('add-on program: a line listener failed', err);
      }
    }
  };

  child.onStdout((text) => {
    if (stopped) return;
    let from = 0;
    for (;;) {
      const at = text.indexOf('\n', from);
      if (at === -1) break;
      const piece = text.slice(from, at);
      pendingBytes += Buffer.byteLength(piece, 'utf8');
      if (pendingBytes > maxLine) break;
      deliver(pending + piece);
      pending = '';
      pendingBytes = 0;
      from = at + 1;
    }
    if (pendingBytes <= maxLine) {
      const rest = text.slice(from);
      pending += rest;
      pendingBytes += Buffer.byteLength(rest, 'utf8');
    }
    if (pendingBytes > maxLine) {
      pending = '';
      options.log(`add-on program: a line longer than ${maxLine} bytes ended the connection`);
      void stop();
    }
  });

  const keepLog = (line: string): void => {
    if (maxLog === 0) return;
    errorLog = `${errorLog}${line}\n`;
    if (errorLog.length > maxLog) errorLog = errorLog.slice(errorLog.length - maxLog);
  };

  child.onStderr((text) => {
    const lines = (errorLine + text).split('\n');
    errorLine = lines.pop() ?? '';
    // A line with no end is cut rather than kept growing.
    if (errorLine.length > 8192) errorLine = errorLine.slice(-8192);
    for (const line of lines) {
      if (launch.markers !== undefined) {
        if (line === launch.markers.ready) {
          ready?.();
          continue;
        }
        if (line.startsWith(launch.markers.failed)) {
          const step = /^[a-z]+/.exec(line.slice(launch.markers.failed.length))?.[0] ?? 'unknown';
          options.log(`add-on program: container set-up failed at step "${step}"`);
          failed?.(new Error(notContained));
          continue;
        }
      }
      keepLog(line);
    }
  });

  let gone: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  void child.exited.then((info) => {
    stopped = true;
    gone = info;
    const helperFailed = launch.helperExit !== undefined && info.code !== null && info.code >= launch.helperExit.from && info.code <= launch.helperExit.to;
    failed?.(new Error(launch.contained && (helperFailed || /^unshare: /m.test(errorLog)) ? notContained : 'The add-on program could not be started, or stopped at once.'));
    for (const cb of exitListeners) {
      try {
        cb(info);
      } catch (err) {
        options.log('add-on program: an exit listener failed', err);
      }
    }
  });

  if (child.pid === undefined) {
    await child.exited;
    await launch.dispose?.();
    throw new Error('The add-on program could not be started. Check that the program is installed and its name is spelled as it is on this computer.');
  }

  if (launch.markers !== undefined) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        ready = resolve;
        failed = reject;
        timer = setTimeout(() => reject(new Error(notContained)), READY_TIMEOUT_MS);
      });
    } catch (err) {
      await stop();
      throw err;
    } finally {
      // The helper has read its request by the time it says anything, or it has gone.
      await launch.dispose?.();
      clearTimeout(timer);
      ready = undefined;
      failed = undefined;
    }
  }

  return {
    write(line) {
      if (stopped) return false;
      return child.write(line.endsWith('\n') ? line : `${line}\n`);
    },
    onLine(cb) {
      lineListeners.push(cb);
      for (const line of early.splice(0)) deliver(line);
    },
    onExit(cb) {
      // A service that had already gone when the listener arrived is still reported, once.
      if (gone !== undefined) {
        const info = gone;
        queueMicrotask(() => cb(info));
        return;
      }
      exitListeners.push(cb);
    },
    stop,
    contained: launch.contained,
    errorLog: () => errorLog,
  };
}
