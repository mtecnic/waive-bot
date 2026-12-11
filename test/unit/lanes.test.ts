import { describe, expect, it } from 'vitest';
import { runInLanes } from '../../src/agent-host/loop/lanes';
import type { LaneCall } from '../../src/agent-host/loop/lanes';

const read = (id: string, ...keys: string[]): LaneCall => ({ id, mutating: false, keys });
const write = (id: string, ...keys: string[]): LaneCall => ({ id, mutating: true, keys });

/** Runs calls whose duration the test controls, and records what overlapped. */
function tracker(durations: Record<string, number> = {}) {
  const log: string[] = [];
  let active = 0;
  let peak = 0;
  const overlaps = new Set<string>();
  const running = new Set<string>();
  const runOne = async (call: LaneCall): Promise<string> => {
    for (const other of running) overlaps.add([other, call.id].sort().join('+'));
    running.add(call.id);
    active += 1;
    peak = Math.max(peak, active);
    log.push(`start ${call.id}`);
    await new Promise((resolve) => setTimeout(resolve, durations[call.id] ?? 5));
    log.push(`end ${call.id}`);
    active -= 1;
    running.delete(call.id);
    return call.id;
  };
  return { log, runOne, overlaps, peak: () => peak };
}

const values = (results: PromiseSettledResult<string>[]): string[] => results.map((r) => (r.status === 'fulfilled' ? r.value : `rejected:${String(r.reason)}`));

describe('P-092 lanes', () => {
  it('overlaps non-mutating calls, up to the limit', async () => {
    const t = tracker();
    const calls = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => read(id));
    const results = await runInLanes(calls, t.runOne, { maxParallel: 4 });
    expect(values(results)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(t.peak()).toBe(4);
  });

  it('runs a mutating call alone: everything before it has finished and nothing after it has started', async () => {
    const t = tracker({ r1: 20, r2: 20, w: 20 });
    await runInLanes([read('r1'), read('r2'), write('w'), read('r3'), read('r4')], t.runOne, { maxParallel: 4 });
    const at = (entry: string): number => t.log.indexOf(entry);
    expect(at('end r1')).toBeLessThan(at('start w'));
    expect(at('end r2')).toBeLessThan(at('start w'));
    expect(at('end w')).toBeLessThan(at('start r3'));
    expect(at('end w')).toBeLessThan(at('start r4'));
    expect([...t.overlaps].filter((pair) => pair.includes('w'))).toEqual([]);
    expect(t.overlaps.has('r1+r2')).toBe(true);
  });

  it('P-064 returns results in the order the calls were written, whatever order they finished in', async () => {
    const t = tracker({ slow: 40, fast: 1 });
    const results = await runInLanes([read('slow'), read('fast')], t.runOne, { maxParallel: 4 });
    expect(t.log.indexOf('end fast')).toBeLessThan(t.log.indexOf('end slow'));
    expect(values(results)).toEqual(['slow', 'fast']);
  });
});

describe('P-093 same and nested paths keep written order', () => {
  it('runs calls on one path one after another while other paths overlap', async () => {
    const t = tracker({ a1: 20 });
    await runInLanes([read('a1', '/w/a.md'), read('a2', '/w/a.md'), read('b', '/w/b.md')], t.runOne, { maxParallel: 4 });
    expect(t.log.indexOf('end a1')).toBeLessThan(t.log.indexOf('start a2'));
    expect(t.overlaps.has('a1+b')).toBe(true);
    expect(t.overlaps.has('a1+a2')).toBe(false);
  });

  it('treats a folder and a file inside it as the same lane, and a call with two keys joins both', async () => {
    const t = tracker({ dir: 20, both: 20 });
    await runInLanes([read('dir', '/w/docs'), read('file', '/w/docs/x.md'), read('other', '/w/docs2/y.md')], t.runOne, { maxParallel: 4 });
    expect(t.overlaps.has('dir+file')).toBe(false);
    expect(t.overlaps.has('dir+other')).toBe(true);

    const u = tracker({ both: 20 });
    await runInLanes([read('both', '/w/a', '/w/b'), read('a', '/w/a'), read('b', '/w/b')], u.runOne, { maxParallel: 4 });
    expect([...u.overlaps].filter((pair) => pair.includes('both'))).toEqual([]);
  });

  it('compares paths without case when told to, as on Windows', async () => {
    const insensitive = tracker({ one: 20 });
    await runInLanes([read('one', 'C:\\Work\\A.md'), read('two', 'c:\\work\\a.md')], insensitive.runOne, { maxParallel: 4, caseInsensitive: true });
    expect(insensitive.overlaps.size).toBe(0);
    const sensitive = tracker({ one: 20 });
    await runInLanes([read('one', '/w/A.md'), read('two', '/w/a.md')], sensitive.runOne, { maxParallel: 4, caseInsensitive: false });
    expect(sensitive.overlaps.has('one+two')).toBe(true);
  });

  it('P-135 a read issued with a write to the same file runs after the write', async () => {
    const t = tracker({ write: 30 });
    await runInLanes([write('write', '/w/a.md'), read('read', '/w/a.md')], t.runOne, { maxParallel: 4 });
    expect(t.log).toEqual(['start write', 'end write', 'start read', 'end read']);
  });
});

describe('P-336 sequential mode', () => {
  it('runs one call at a time in written order', async () => {
    const t = tracker({ a: 15, b: 1 });
    const results = await runInLanes([read('a'), read('b'), write('c'), read('d')], t.runOne, { maxParallel: 4, sequential: true });
    expect(t.log).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c', 'start d', 'end d']);
    expect(values(results)).toEqual(['a', 'b', 'c', 'd']);
    expect(t.peak()).toBe(1);
  });
});

describe('P-091 one failing call never stops its siblings', () => {
  it('settles every call, with the failure as that call’s own result', async () => {
    const ran: string[] = [];
    const results = await runInLanes(
      [read('a'), read('boom'), write('w'), read('sync-throw'), read('z')],
      (call) => {
        ran.push(call.id);
        if (call.id === 'sync-throw') throw new Error('thrown before a promise existed');
        return call.id === 'boom' ? Promise.reject(new Error('boom')) : Promise.resolve(call.id);
      },
      { maxParallel: 4 },
    );
    expect(ran.sort()).toEqual(['a', 'boom', 'sync-throw', 'w', 'z']);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'rejected', 'fulfilled']);
  });
});
