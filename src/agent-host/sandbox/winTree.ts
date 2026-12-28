import { execFile } from 'node:child_process';
import { win32 } from 'node:path';

/**
 * Ending a process and everything it started, on Windows.
 *
 * Windows has no process groups to signal. `taskkill /T` walks the tree by
 * parent id at the moment it runs, and its failures are easy to miss, so it
 * is not relied on alone: the list of processes is read FIRST, while the
 * root is still there to start the walk from, the descendants are worked
 * out here, `taskkill /T /F` is run on the root, and whatever of the list is
 * still alive afterwards is ended one by one and then checked.
 *
 * Known limit: the walk follows parent ids. A process whose parent has
 * already gone by the time of the stop (a program started by a helper that
 * exits at once, a scheduled task, a service) is tied to nothing and is not
 * found. Only a job object ends those too: the command container's helper
 * holds one (winContainer.ts), so this walk is the whole of the stop only
 * where that container is not in force, and a second line where it is.
 *
 * The deciding parts are pure (parseProcessTable, planTreeKill) and the rest
 * takes its system calls as `ops`, so the logic is exercised by the unit
 * tests on any system. NOT VERIFIED ON A DESKTOP: the real calls
 * (PowerShell, taskkill) run only on Windows, and have run there only on
 * the hosted Windows CI runner (the stop tests of
 * test/unit/winContainerReal.test.ts and test/e2e/commands.spec.ts).
 */

export interface ProcessRow {
  pid: number;
  ppid: number;
  /** When the process was created, in milliseconds since 1970; 0 when the system would not say. */
  createdMs: number;
}

export interface TreeRoot {
  pid: number;
  /** When the caller started it (its own clock, read just after the start). Without it a root that has gone cannot be told from a later holder of its number. */
  startedAtMs?: number;
}

export interface KillPlan {
  /** The root is in the list and is the process the caller started, not a later one given the same number. */
  rootAlive: boolean;
  /** Everything the root started, directly or not, nearest first. Never the root itself. */
  descendants: number[];
}

/** A clock read after the start, and the system's rounding of creation times, may differ by this much. */
const START_SLACK_MS = 2000;

/** 100-nanosecond steps between 1601 (Windows file time) and 1970, as milliseconds. */
const FILETIME_EPOCH_MS = 11_644_473_600_000;

/** One line per process: `pid ppid creationFileTimeUtc`. A process whose creation time cannot be read prints 0. */
export const PROCESS_TABLE_SCRIPT =
  "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { $c = 0; if ($_.CreationDate) { $c = $_.CreationDate.ToFileTimeUtc() }; '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $c }";

/** Reads the output of PROCESS_TABLE_SCRIPT. Lines that are not three numbers are left out. */
export function parseProcessTable(text: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (match === null) continue;
    const fileTime = Number(match[3]);
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), createdMs: fileTime > 0 ? Math.round(fileTime / 10_000) - FILETIME_EPOCH_MS : 0 });
  }
  return rows;
}

/**
 * Which processes belong to the tree under `root`, from one list of processes.
 *
 * A process counts as a child only when it was created after its parent:
 * process ids are handed out again, so "its parent id is N" alone could
 * name the child of an earlier N. For the same reason a root whose number
 * is now held by a process created after the caller started its own is
 * taken as gone; what the real root started before the newcomer appeared is
 * still found, and what the newcomer started is left alone. A process whose
 * creation time is unknown is never taken. `spared` are never taken either
 * (the host itself and its parent), nor anything below them.
 */
export function planTreeKill(rows: readonly ProcessRow[], root: TreeRoot, spared: ReadonlySet<number> = new Set()): KillPlan {
  const byParent = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    const list = byParent.get(row.ppid);
    if (list === undefined) byParent.set(row.ppid, [row]);
    else list.push(row);
  }
  const holder = rows.find((row) => row.pid === root.pid);
  const rootAlive = holder !== undefined && (root.startedAtMs === undefined || holder.createdMs === 0 || holder.createdMs <= root.startedAtMs + START_SLACK_MS);

  let from: number;
  let before = Number.POSITIVE_INFINITY;
  if (rootAlive && holder.createdMs > 0) {
    from = holder.createdMs;
  } else if (root.startedAtMs !== undefined) {
    from = root.startedAtMs - START_SLACK_MS;
    // The root has gone and its number was given out again: only what was there before the newcomer is the root's.
    if (!rootAlive && holder !== undefined && holder.createdMs > 0) before = holder.createdMs;
  } else {
    // Nothing says when the root lived: nothing can be tied to it.
    return { rootAlive, descendants: [] };
  }

  const seen = new Set<number>([root.pid]);
  const descendants: number[] = [];
  const usable = (row: ProcessRow): boolean => row.createdMs > 0 && row.pid > 4 && !spared.has(row.pid) && !seen.has(row.pid);
  const queue: ProcessRow[] = [];
  for (const row of byParent.get(root.pid) ?? []) {
    if (!usable(row) || row.createdMs < from || row.createdMs >= before) continue;
    seen.add(row.pid);
    queue.push(row);
  }
  for (let i = 0; i < queue.length; i += 1) {
    const parent = queue[i] as ProcessRow;
    descendants.push(parent.pid);
    for (const row of byParent.get(parent.pid) ?? []) {
      if (!usable(row) || row.createdMs < parent.createdMs) continue;
      seen.add(row.pid);
      queue.push(row);
    }
  }
  return { rootAlive, descendants };
}

export type Liveness = 'alive' | 'gone';

/** The system calls the kill needs. Injected so the tests can play a Windows machine. */
export interface WinTreeOps {
  /** Every process on the machine, or null when the list could not be read. */
  listProcesses(): Promise<ProcessRow[] | null>;
  /** Runs taskkill with these arguments. `ok` is exit code 0; `text` is what it printed. */
  taskkill(args: string[]): Promise<{ ok: boolean; text: string }>;
  alive(pid: number): Liveness;
  /** Ends one process outright. Throws with `code` 'EPERM' when that is not allowed. */
  kill(pid: number): void;
  wait(ms: number): Promise<void>;
}

export interface TreeKillReport {
  /** The list of processes could be read, so descendants were looked for. */
  snapshot: boolean;
  /** How many processes below the root the list showed. */
  descendants: number;
  /** Processes of the tree that were still running when the checking stopped. */
  survivors: number[];
  /** Of the survivors, the ones the system refused to let this app end. */
  denied: number[];
  /** What taskkill said when it failed, for the log. */
  detail: string;
}

const VERIFY_MS = 2000;
const VERIFY_STEP_MS = 50;

/**
 * Ends `root` and everything under it. Resolves when all of it has gone or,
 * at the latest, a few seconds later with the processes that remain. Never
 * rejects. `spared` is never touched.
 */
export async function killWindowsTree(root: TreeRoot, ops: WinTreeOps, spared: ReadonlySet<number> = new Set()): Promise<TreeKillReport> {
  if (spared.has(root.pid)) return { snapshot: false, descendants: 0, survivors: [], denied: [], detail: '' };
  // First of all, and before anything is ended: once the root has gone there is nowhere to start the walk from.
  const rows = await ops.listProcesses().catch(() => null);
  const plan = rows === null ? { rootAlive: ops.alive(root.pid) === 'alive', descendants: [] } : planTreeKill(rows, root, spared);
  const targets = [...(plan.rootAlive ? [root.pid] : []), ...plan.descendants].filter((pid) => !spared.has(pid));
  const details: string[] = [];
  const remaining = (): number[] => targets.filter((pid) => ops.alive(pid) === 'alive');

  if (plan.rootAlive) {
    const whole = await ops.taskkill(['/PID', String(root.pid), '/T', '/F']).catch((err: unknown) => ({ ok: false, text: String(err) }));
    if (!whole.ok && whole.text !== '') details.push(whole.text);
  }

  let left = remaining();
  if (left.length > 0) {
    // What the tree kill did not reach: each one by its own number.
    const single = await ops.taskkill([...left.flatMap((pid) => ['/PID', String(pid)]), '/F']).catch((err: unknown) => ({ ok: false, text: String(err) }));
    if (!single.ok && single.text !== '') details.push(single.text);
    left = remaining();
  }
  const denied = new Set<number>();
  for (const pid of left) {
    // taskkill could not be run or did not manage: the system call itself.
    try {
      ops.kill(pid);
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === 'EPERM') denied.add(pid);
    }
  }

  // A process that was told to end is gone a moment later, not at once.
  left = remaining();
  for (let waited = 0; left.length > 0 && waited < VERIFY_MS; waited += VERIFY_STEP_MS) {
    await ops.wait(VERIFY_STEP_MS);
    left = remaining();
  }
  return {
    snapshot: rows !== null,
    descendants: plan.descendants.length,
    survivors: left,
    denied: left.filter((pid) => denied.has(pid)),
    detail: details.join(' ').replace(/\s+/g, ' ').trim().slice(0, 400),
  };
}

/** The owner-facing sentence for a tree that could not be ended completely, or '' when all of it went. */
export function survivorsSentence(report: TreeKillReport): string {
  if (report.survivors.length === 0) return '';
  const count = report.survivors.length;
  const which = `process ${count === 1 ? 'number' : 'numbers'} ${report.survivors.join(', ')}`;
  const why = report.denied.length > 0 ? ' Windows did not allow this app to end them.' : '';
  return `${count === 1 ? 'One program' : `${String(count)} programs`} this command started could not be stopped and may still be running (${which}).${why}`;
}

/** A program that ships with Windows, by its full path, so that an unusual PATH cannot hide it, nor a file of a bot stand in for it. */
export function systemProgram(...parts: string[]): string {
  const root = process.env['SystemRoot'] ?? process.env['windir'];
  return root === undefined || root === '' ? (parts[parts.length - 1] as string) : win32.join(root, 'System32', ...parts);
}

const execText = (file: string, args: string[], timeout: number): Promise<{ ok: boolean; text: string }> =>
  new Promise((resolve) => {
    try {
      execFile(file, args, { windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({ ok: err === null, text: `${String(stdout)}${String(stderr)}`.trim() || (err === null ? '' : err.message) });
      });
    } catch (err) {
      resolve({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  });

/** The real calls. Windows only. NOT VERIFIED ON A DESKTOP: they have run on the hosted Windows CI runner only. */
export const REAL_WIN_TREE_OPS: WinTreeOps = {
  async listProcesses() {
    const out = await execText(systemProgram('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', PROCESS_TABLE_SCRIPT], 10_000);
    if (!out.ok) return null;
    const rows = parseProcessTable(out.text);
    return rows.length > 0 ? rows : null;
  },
  taskkill: (args) => execText(systemProgram('taskkill.exe'), args, 10_000),
  alive(pid) {
    try {
      // Signal 0 asks only whether the process is there. "Not allowed" still means it is.
      process.kill(pid, 0);
      return 'alive';
    } catch (err) {
      return (err as { code?: unknown } | null)?.code === 'EPERM' ? 'alive' : 'gone';
    }
  },
  kill(pid) {
    process.kill(pid, 'SIGKILL');
  },
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
