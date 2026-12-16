import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { HARD_MAX_TIMEOUT_MS, killTree, spawnBounded } from '../../src/agent-host/sandbox/proc';
import type { SpawnSpec } from '../../src/agent-host/sandbox/proc';
import { WAIT } from '../fixtures/waits';

const never = new AbortController().signal;

function sh(command: string, over: Partial<SpawnSpec> = {}): SpawnSpec {
  return {
    file: '/bin/sh',
    args: ['-c', command],
    cwd: '/',
    env: { PATH: '/usr/local/bin:/usr/bin:/bin' },
    timeoutMs: 10_000,
    maxStdoutBytes: 2 * 1024 * 1024,
    maxStderrBytes: 512 * 1024,
    ...over,
  };
}

/** Running, as opposed to gone or dead and merely not collected yet by whatever adopted it. */
function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
}

const openHandles = (): number => readdirSync('/proc/self/fd').length;

describe.skipIf(process.platform !== 'linux')('spawnBounded (P-212, P-216, P-217)', () => {
  it('returns the exit code and both streams, and a non-zero exit is a result, not a rejection (P-146)', async () => {
    const result = await spawnBounded(sh('echo out; echo err >&2; exit 3'), never);
    expect(result).toMatchObject({ exitCode: 3, stdout: 'out\n', stderr: 'err\n', truncated: false, timedOut: false, cancelled: false });
  });

  it('gives the child exactly the environment it was handed and feeds it standard input', async () => {
    const result = await spawnBounded(sh('cat; echo "[$ONLY]"; env | wc -l', { env: { PATH: '/usr/bin:/bin', ONLY: 'this' }, stdin: 'from stdin\n' }), never);
    expect(result.stdout).toContain('from stdin\n[this]');
    // PATH, ONLY and what sh itself adds (PWD and the like): nothing of the host's.
    expect(Number(result.stdout.trim().split('\n').pop())).toBeLessThan(6);
  });

  it('a program that cannot start is a result with no exit code and a plain reason', async () => {
    const result = await spawnBounded(sh('', { file: '/nonexistent/program' }), never);
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toBe('The program was not found.');
    expect(result.timedOut).toBe(false);
  });

  it('caps each stream while it is still streaming and flags the result', async () => {
    const chunks: string[] = [];
    const result = await spawnBounded(
      sh('head -c 300000 /dev/zero | tr "\\0" "a"; head -c 5000 /dev/zero | tr "\\0" "b" >&2', { maxStdoutBytes: 1000, maxStderrBytes: 100 }),
      never,
      (chunk) => chunks.push(chunk.text),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toHaveLength(1000);
    expect(result.stderr).toHaveLength(100);
    expect(result.truncated).toBe(true);
    // Listeners are not sent what the capture dropped either.
    expect(chunks.join('').length).toBe(1100);
  });

  it('a timeout kills the whole tree and never the host', async () => {
    const started = Date.now();
    const result = await spawnBounded(sh('sleep 60 & echo "child=$!"; sleep 60', { timeoutMs: 300 }), never);
    expect(result.timedOut).toBe(true);
    expect(result.cancelled).toBe(false);
    expect(result.exitCode).toBeNull();
    expect(Date.now() - started).toBeLessThan(5000);
    const child = Number(/child=(\d+)/.exec(result.stdout)?.[1]);
    expect(child).toBeGreaterThan(1);
    // The signal has been sent; the kernel ends the process a moment later. Wait for that, not for a fifth of a second.
    await vi.waitFor(() => expect(alive(child)).toBe(false), WAIT);
    expect(alive(process.pid)).toBe(true);
  });

  it('a tree that ignores the polite signal is killed outright after the grace period', async () => {
    const result = await spawnBounded(sh('trap "" TERM; echo ready; while :; do sleep 1; done', { timeoutMs: 300 }), never);
    expect(result.timedOut).toBe(true);
    expect(result.durationMs).toBeLessThan(6000);
  }, 10_000);

  it('the stop signal kills the tree and is reported as cancelled, not as a timeout', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const result = await spawnBounded(sh('sleep 60'), controller.signal);
    expect(result).toMatchObject({ cancelled: true, timedOut: false, exitCode: null });
    const already = new AbortController();
    already.abort();
    expect(await spawnBounded(sh('echo never'), already.signal)).toMatchObject({ cancelled: true, stdout: '' });
  });

  it('a command is over when it returns: what it left in the background does not hold the result open or outlive it', async () => {
    const started = Date.now();
    const result = await spawnBounded(sh('sleep 30 & echo "bg=$!"'), never);
    expect(result.exitCode).toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
    const background = Number(/bg=(\d+)/.exec(result.stdout)?.[1]);
    expect(background).toBeGreaterThan(1);
    await vi.waitFor(() => expect(alive(background)).toBe(false), WAIT);
  });

  it('never runs longer than the hard maximum, whatever was asked for', () => {
    expect(HARD_MAX_TIMEOUT_MS).toBe(3_600_000);
  });

  it('1,000 short commands leave the number of open handles flat: pipes are closed, not only the process reaped (P-217)', async () => {
    // Warm up, so anything opened lazily on first use is not counted as a leak.
    for (let i = 0; i < 5; i += 1) await spawnBounded(sh('exit 0'), never);
    const before = openHandles();
    for (let batch = 0; batch < 50; batch += 1) {
      await Promise.all(Array.from({ length: 20 }, () => spawnBounded({ ...sh(''), file: '/bin/true', args: [] }, never)));
    }
    const after = openHandles();
    expect(after).toBeLessThanOrEqual(before + 2);
  }, 120_000);
});

describe.skipIf(process.platform !== 'linux')('killTree', () => {
  it('ends a process group and resolves once it is gone', async () => {
    let pid = 0;
    const running = spawnBounded(sh('echo "self=$$"; sleep 60'), never, (chunk) => {
      const match = /self=(\d+)/.exec(chunk.text);
      if (match?.[1] !== undefined) pid = Number(match[1]);
    });
    while (pid === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    await killTree(pid, process.platform);
    expect(alive(pid)).toBe(false);
    const result = await running;
    expect(result.exitCode).toBeNull();
  });

  it('refuses the pids that would hit the host or everything', async () => {
    for (const pid of [0, 1, -1, process.pid, process.ppid, Number.NaN]) await killTree(pid, process.platform);
    expect(alive(process.pid)).toBe(true);
  });
});
