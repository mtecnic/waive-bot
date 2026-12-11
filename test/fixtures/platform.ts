import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * What the machine running the tests can do, asked once, so a test that
 * needs something this machine does not have is skipped with a reason
 * instead of failing for a cause that has nothing to do with the app.
 *
 * Every test skipped through this file on Windows is listed, with the
 * reason, in docs/ARCHITECTURE.md ("Tests that do not run on Windows, and
 * why"). Add to that list when adding a skip here.
 */
export const WINDOWS = process.platform === 'win32';

/**
 * True when this process may create symbolic links. On Windows that takes
 * administrator rights or Developer Mode; a hosted CI runner has them, an
 * ordinary desktop account often does not. Found out by making one.
 */
function probeSymlinks(): boolean {
  let dir = '';
  try {
    dir = mkdtempSync(join(tmpdir(), 'wb-symlink-probe-'));
    writeFileSync(join(dir, 'target'), '');
    symlinkSync(join(dir, 'target'), join(dir, 'link'));
    return true;
  } catch {
    return false;
  } finally {
    if (dir !== '') rmSync(dir, { recursive: true, force: true });
  }
}

/** Symbolic links cannot be made here: tests about links that lead out of a folder are skipped. */
export const NO_SYMLINKS = !probeSymlinks();

/** There is no `sh` to start by its path (/bin/sh). */
export const NO_POSIX_SHELL = WINDOWS;

/**
 * The temporary folder under the name the system itself gives it back.
 *
 * os.tmpdir() repeats the TEMP variable as it was set, and on a Windows
 * runner that is the short (8.3) form of the account's name
 * (C:\Users\LONGNA~1\...). A path the app has resolved comes back in the
 * long form (C:\Users\longname\...), and on macOS /var is a link to
 * /private/var. A test that makes a folder here and later compares it with a
 * path the app returned must start from this, not from os.tmpdir().
 */
export function realTmpDir(): string {
  return realpathSync.native(tmpdir());
}

/** A new, empty folder under realTmpDir(). */
export function makeTempDir(prefix: string): string {
  return mkdtempSync(join(realTmpDir(), prefix));
}

const REMOVE_TRIES = 20;
const REMOVE_WAIT_MS = 100;

/**
 * Removes a test's folder. Tried again for two seconds, because on Windows a
 * file that was only just closed (a database, a log, a program that has just
 * ended) cannot be deleted for a moment. Close what the test opened first: a
 * handle that stays open is not waited out, and the error says which file.
 *
 * The waiting is done here, once for the whole folder, and not with rm's own
 * `maxRetries`: the promise form of rm retries at every level of the tree, so
 * one locked file three folders down multiplies a short wait into minutes.
 */
export function removeTempDir(dir: string): void {
  if (dir === '') return;
  for (let attempt = 1; ; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= REMOVE_TRIES) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, REMOVE_WAIT_MS);
    }
  }
}

/** removeTempDir without holding the thread while it waits: for a folder a program that is still ending may hold. */
export async function removeTempDirAsync(dir: string): Promise<void> {
  if (dir === '') return;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= REMOVE_TRIES) throw err;
      await new Promise((resolve) => setTimeout(resolve, REMOVE_WAIT_MS));
    }
  }
}

/**
 * Database handles a test opened, closed together before its folder goes.
 * `open` stands in for openSqlite; a test may still close a handle itself.
 */
export function trackOpened<T extends { close(): void }>(open: (file: string) => T): { open(file: string): T; closeAll(): void } {
  const opened: T[] = [];
  return {
    open(file) {
      const db = open(file);
      opened.push(db);
      return db;
    },
    closeAll() {
      for (const db of opened.splice(0)) {
        try {
          db.close();
        } catch {
          // Closed by the test already.
        }
      }
    },
  };
}

/** The three file calls readUnlocked makes, so the Windows behaviour can be played back by a test on any system. */
export interface FileReads {
  size(path: string): number;
  open(path: string): number;
  read(fd: number, into: Uint8Array, offset: number, length: number, position: number): number;
  close(fd: number): void;
}

const REAL_READS: FileReads = {
  size: (path) => statSync(path).size,
  open: (path) => openSync(path, 'r'),
  read: (fd, into, offset, length, position) => readSync(fd, into, offset, length, position),
  close: closeSync,
};

/** How Node reports "another process has locked these bytes" (and "has this file open for itself alone") on Windows. */
const isLockError = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === 'EBUSY';

/**
 * A file's bytes as text (one character per byte), for a test that searches
 * a running app's files for something that must not be there.
 *
 * On Windows a running program can lock a range of bytes in a file it has
 * open (SQLite does in its `-shm` files, and Chromium's LevelDB locks its
 * `LOCK` files whole), and reading across such a range fails with EBUSY for
 * the whole read. Nobody but the holder can read those bytes, so they are
 * left out, and only they: the read is halved around the failure until the
 * locked bytes stand alone, and everything else in the file is returned. An
 * empty file is not opened at all (Chromium's `lockfile` is empty and cannot
 * be opened by a second program). A file with content that cannot even be
 * opened is an error that names it; so is any failure other than a lock.
 */
export function readUnlocked(path: string, reads: FileReads = REAL_READS): string {
  const size = reads.size(path);
  if (size === 0) return '';
  let fd: number;
  try {
    fd = reads.open(path);
  } catch (err) {
    if (isLockError(err)) throw new Error(`${path} holds ${String(size)} bytes and another program keeps it to itself, so it could not be searched`, { cause: err });
    throw err;
  }
  const bytes = Buffer.alloc(size);
  const kept: [number, number][] = [];
  /** Reads [start, start + length) into `bytes`; records what it got. */
  const fill = (start: number, length: number): void => {
    let done = 0;
    try {
      while (done < length) {
        const got = reads.read(fd, bytes, start + done, length - done, start + done);
        if (got === 0) break; // The file became shorter since it was measured.
        done += got;
      }
    } catch (err) {
      if (!isLockError(err)) throw err;
      if (done > 0) kept.push([start, start + done]);
      const rest = length - done;
      if (rest <= 1) return; // One locked byte: left out.
      const half = Math.floor(rest / 2);
      fill(start + done, half);
      fill(start + done + half, rest - half);
      return;
    }
    if (done > 0) kept.push([start, start + done]);
  };
  try {
    fill(0, size);
  } finally {
    reads.close(fd);
  }
  // The stretches that were read, in order. Stretches that touch are one piece of text (a search must not miss
  // something that lies across two reads); a line break stands only where locked bytes were left out.
  const pieces: [number, number][] = [];
  for (const [from, to] of kept) {
    const last = pieces[pieces.length - 1];
    if (last !== undefined && last[1] === from) last[1] = to;
    else pieces.push([from, to]);
  }
  return pieces.map(([from, to]) => bytes.toString('latin1', from, to)).join('\n');
}

/**
 * The ids of the processes on this computer whose command line contains
 * `marker`, this process and the one that does the looking left out.
 *
 * `pgrep -f` where there is one. On Windows the list comes from PowerShell
 * (Get-CimInstance Win32_Process); the marker travels in an environment
 * variable, so that the PowerShell doing the looking does not find itself.
 * That takes a second or two each time: give a poll around it more time
 * there. A failure to look is an error, never "nothing found".
 */
export function pidsWithCommandLine(marker: string): number[] {
  let out: string;
  if (WINDOWS) {
    const script =
      'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.ProcessId -ne $PID -and $_.CommandLine.Contains($env:WAIVEBOT_TEST_FIND) } | ForEach-Object { $_.ProcessId }';
    out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      env: { ...process.env, WAIVEBOT_TEST_FIND: marker },
      windowsHide: true,
    });
  } else {
    try {
      out = execFileSync('pgrep', ['-f', marker], { encoding: 'utf8' });
    } catch (err) {
      // pgrep ends with 1 when nothing matches; anything else means it could not look.
      if ((err as { status?: unknown }).status === 1) return [];
      throw err;
    }
  }
  return out
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
}

/**
 * One line per process id: its id, its parent's id and its name, for the message of a failed test. A process
 * that has gone in the meantime is left out; a failure to look is said in the one line returned.
 */
export function describeProcesses(pids: readonly number[]): string[] {
  if (pids.length === 0) return ['(none found on a second look)'];
  try {
    if (WINDOWS) {
      const script =
        "$ids = $env:WAIVEBOT_TEST_PIDS -split ','; Get-CimInstance Win32_Process | Where-Object { $ids -contains [string]$_.ProcessId } | ForEach-Object { 'pid {0} parent {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.Name }";
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        env: { ...process.env, WAIVEBOT_TEST_PIDS: pids.join(',') },
        windowsHide: true,
      });
      return out.split(/\r?\n/).filter((line) => line.trim() !== '');
    }
    const out = execFileSync('ps', ['-o', 'pid=,ppid=,comm=', '-p', pids.join(',')], { encoding: 'utf8' });
    return out
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => {
        const [pid, ppid, ...name] = line.trim().split(/\s+/);
        return `pid ${pid ?? '?'} parent ${ppid ?? '?'} ${name.join(' ')}`;
      });
  } catch (err) {
    return [`(the processes ${pids.join(', ')} could not be described: ${err instanceof Error ? err.message.split('\n')[0] : String(err)})`];
  }
}

/** Where `npm run build:helper` puts the Windows command container's helper program. */
export const WINDOWS_HELPER = resolve(__dirname, '..', '..', 'build', 'win', 'waivebot-run.exe');

/**
 * Windows only: takes off the disk the access rights the app's command container was given during a test, as
 * the app itself would for a bot that was deleted. The app writes down every right it asks for in its profile
 * folder (`win-container/grants.json`); a test's profile is thrown away with that record in it, so without
 * this the entries would stay on the folders of Node and Git on the machine that ran the tests, a few more with
 * every run. Does nothing where there is no helper or no record. Never throws: a clean-up that fails must not
 * fail the test it follows.
 */
export function revokeContainerRights(profileDir: string): void {
  if (!WINDOWS) return;
  const record = join(profileDir, 'win-container', 'grants.json');
  if (!existsSync(WINDOWS_HELPER) || !existsSync(record)) return;
  try {
    const data = JSON.parse(readFileSync(record, 'utf8')) as { containers?: Record<string, { paths?: unknown }> };
    for (const [container, entry] of Object.entries(data.containers ?? {})) {
      if (!/^waivebot\.[a-z0-9.-]{1,54}$/.test(container)) continue;
      const paths = Array.isArray(entry.paths) ? entry.paths.filter((path): path is string => typeof path === 'string') : [];
      const file = join(profileDir, 'win-container', `test-revoke-${container}.json`);
      writeFileSync(file, JSON.stringify({ container, paths, deleteProfile: true }));
      try {
        execFileSync(WINDOWS_HELPER, ['--revoke', file], { timeout: 60_000, windowsHide: true, stdio: 'ignore' });
      } catch {
        // Said by the helper on its error output, which nobody reads here; the folder is removed all the same.
      }
    }
  } catch {
    // An unreadable record names nothing to take off.
  }
}
