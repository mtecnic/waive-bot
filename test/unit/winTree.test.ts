import { describe, expect, it } from 'vitest';
import { killWindowsTree, parseProcessTable, planTreeKill, survivorsSentence } from '../../src/agent-host/sandbox/winTree';
import type { ProcessRow, WinTreeOps } from '../../src/agent-host/sandbox/winTree';

const T0 = 1_800_000_000_000;
const row = (pid: number, ppid: number, afterMs: number): ProcessRow => ({ pid, ppid, createdMs: afterMs === -1 ? 0 : T0 + afterMs });

/**
 * A made-up Windows machine. `taskkillTree` says what `taskkill /T` manages to end (the real one walks the tree
 * itself); `stubborn` cannot be ended by taskkill at all; `denied` cannot be ended by anything.
 */
function machine(rows: ProcessRow[], options: { treeKillReaches?: number[]; taskkillBroken?: boolean; stubborn?: number[]; denied?: number[]; noList?: boolean } = {}) {
  const alive = new Set(rows.map((r) => r.pid));
  const calls: string[] = [];
  const denied = new Set(options.denied ?? []);
  const stubborn = new Set(options.stubborn ?? []);
  const ops: WinTreeOps = {
    async listProcesses() {
      calls.push('list');
      return options.noList === true ? null : rows.filter((r) => alive.has(r.pid));
    },
    async taskkill(args) {
      calls.push(`taskkill ${args.join(' ')}`);
      if (options.taskkillBroken === true) return { ok: false, text: 'spawn taskkill ENOENT' };
      const pids = args.filter((_, i) => args[i - 1] === '/PID').map(Number);
      const reach = args.includes('/T') ? [...pids, ...(options.treeKillReaches ?? [])] : pids;
      let ok = true;
      for (const pid of reach) {
        if (denied.has(pid) || stubborn.has(pid)) ok = false;
        else alive.delete(pid);
      }
      return { ok, text: ok ? '' : 'ERROR: The process could not be terminated. Reason: Access is denied.' };
    },
    alive: (pid) => (alive.has(pid) ? 'alive' : 'gone'),
    kill(pid) {
      calls.push(`kill ${String(pid)}`);
      if (denied.has(pid)) throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      alive.delete(pid);
    },
    wait: async () => undefined,
  };
  return { ops, calls, alive };
}

describe('parseProcessTable', () => {
  it('reads pid, parent and creation time, and leaves out anything that is not three numbers', () => {
    // 133_500_000_000_000_000 file time is 2024-01-17; the last line has no creation time (a system process).
    const rows = parseProcessTable('  1234 600 133500000000000000\r\nWARNING: something\r\n\r\n4 0 0\r\n');
    expect(rows).toEqual([
      { pid: 1234, ppid: 600, createdMs: 133_500_000_000_000_000 / 10_000 - 11_644_473_600_000 },
      { pid: 4, ppid: 0, createdMs: 0 },
    ]);
    expect(new Date(rows[0]!.createdMs).getUTCFullYear()).toBe(2024);
  });
});

describe('planTreeKill', () => {
  it('finds children and grandchildren, a detached grandchild included, and nothing beside the tree', () => {
    const rows = [
      row(100, 50, 0), // the shell the app started
      row(110, 100, 10), // a build tool
      row(120, 110, 20), // what the tool started in a window of its own: still its child by parent id
      row(130, 100, 30),
      row(200, 50, 5), // a sibling of the root: not in the tree
      row(210, 200, 40),
    ];
    const plan = planTreeKill(rows, { pid: 100, startedAtMs: T0 + 3 });
    expect(plan.rootAlive).toBe(true);
    expect([...plan.descendants].sort()).toEqual([110, 120, 130]);
    // Nearest first.
    expect(plan.descendants.indexOf(110)).toBeLessThan(plan.descendants.indexOf(120));
  });

  it('a process number given out again: an older process that names the root as its parent is not the root’s child', () => {
    const rows = [
      row(100, 50, 1000),
      // Created before the root existed: the child of an earlier process that had the number 100.
      row(300, 100, 200),
      row(310, 100, 1500),
      // The same one level down: 320 is older than 310, so 310 cannot have started it.
      row(320, 310, 900),
    ];
    expect(planTreeKill(rows, { pid: 100, startedAtMs: T0 + 1001 }).descendants).toEqual([310]);
  });

  it('the root has gone and its number belongs to someone else now: the newcomer and its children are left alone', () => {
    const rows = [
      row(100, 7, 60_000), // a stranger, created a minute after the command was started
      row(400, 100, 500), // started by the real root before it went
      row(410, 400, 600),
      row(500, 100, 61_000), // the stranger's own child
    ];
    const plan = planTreeKill(rows, { pid: 100, startedAtMs: T0 });
    expect(plan.rootAlive).toBe(false);
    expect(plan.descendants).toEqual([400, 410]);
  });

  it('the root has gone and nobody has its number: what it left behind is still found by the time it was started', () => {
    const rows = [row(400, 100, 500), row(401, 100, -10_000), row(410, 400, 600)];
    const plan = planTreeKill(rows, { pid: 100, startedAtMs: T0 });
    expect(plan).toEqual({ rootAlive: false, descendants: [400, 410] });
    // Without a start time nothing can be tied to a root that is not there.
    expect(planTreeKill(rows, { pid: 100 })).toEqual({ rootAlive: false, descendants: [] });
  });

  it('never takes the spared processes, system processes, a process of unknown age, or loops on a cycle', () => {
    const rows = [row(100, 50, 0), row(110, 100, 10), row(111, 110, 20), row(120, 100, -1), row(4, 100, 10), row(130, 100, 10), row(100, 130, 20)];
    const plan = planTreeKill(rows, { pid: 100 }, new Set([110]));
    // 110 is spared and so is everything under it; 120 has no creation time; 4 is the system.
    expect(plan.descendants).toEqual([130]);
  });

  it('known limit: a grandchild whose parent has already gone is tied to nothing and is not found', () => {
    const rows = [row(100, 50, 0), row(120, 110, 20)];
    expect(planTreeKill(rows, { pid: 100, startedAtMs: T0 }).descendants).toEqual([]);
  });
});

describe('killWindowsTree', () => {
  const tree = [row(100, 50, 0), row(110, 100, 10), row(120, 110, 20), row(900, 50, 0)];
  const root = { pid: 100, startedAtMs: T0 + 2 };

  it('lists first, then ends the tree, and reports nothing left', async () => {
    const m = machine(tree, { treeKillReaches: [110, 120] });
    const report = await killWindowsTree(root, m.ops);
    expect(m.calls).toEqual(['list', 'taskkill /PID 100 /T /F']);
    expect(report).toMatchObject({ snapshot: true, descendants: 2, survivors: [], denied: [] });
    expect([...m.alive]).toEqual([900]);
  });

  it('what the tree kill missed is ended one by one', async () => {
    // taskkill /T ends the root only: the two below it survive the first call.
    const m = machine(tree);
    const report = await killWindowsTree(root, m.ops);
    expect(m.calls).toEqual(['list', 'taskkill /PID 100 /T /F', 'taskkill /PID 110 /PID 120 /F']);
    expect(report.survivors).toEqual([]);
    expect([...m.alive]).toEqual([900]);
  });

  it('taskkill cannot be run at all: every process of the tree is ended by the system call instead', async () => {
    const m = machine(tree, { taskkillBroken: true });
    const report = await killWindowsTree(root, m.ops);
    expect(m.calls.filter((c) => c.startsWith('kill'))).toEqual(['kill 100', 'kill 110', 'kill 120']);
    expect(report.survivors).toEqual([]);
    expect(report.detail).toContain('ENOENT');
    expect([...m.alive]).toEqual([900]);
  });

  it('the root has already gone: taskkill /T is not pointed at a number that may be someone else’s, the leftovers still go', async () => {
    const m = machine([row(110, 100, 10), row(120, 110, 20), row(900, 50, 0)]);
    const report = await killWindowsTree(root, m.ops);
    expect(m.calls).toEqual(['list', 'taskkill /PID 110 /PID 120 /F']);
    expect(report).toMatchObject({ descendants: 2, survivors: [] });
  });

  it('access denied: the process is reported as still running, with the reason, and the rest still goes', async () => {
    const m = machine(tree, { denied: [120] });
    const report = await killWindowsTree(root, m.ops);
    expect(report.survivors).toEqual([120]);
    expect(report.denied).toEqual([120]);
    expect(report.detail).toContain('Access is denied');
    expect([...m.alive].sort()).toEqual([120, 900]);
    expect(survivorsSentence(report)).toBe('One program this command started could not be stopped and may still be running (process number 120). Windows did not allow this app to end them.');
    expect(survivorsSentence({ ...report, survivors: [] })).toBe('');
  });

  it('the list cannot be read: the tree kill is still tried on the root, and the root is checked', async () => {
    const m = machine(tree, { noList: true, treeKillReaches: [110, 120] });
    const report = await killWindowsTree(root, m.ops);
    expect(m.calls).toEqual(['list', 'taskkill /PID 100 /T /F']);
    expect(report).toMatchObject({ snapshot: false, survivors: [] });
  });

  it('a spared process named as the root: nothing is listed and nothing is ended', async () => {
    const m = machine(tree);
    const report = await killWindowsTree(root, m.ops, new Set([100]));
    expect(m.calls).toEqual([]);
    expect(m.alive.size).toBe(4);
    expect(report.survivors).toEqual([]);
  });
});
