import { describe, expect, it } from 'vitest';
import { createEmptyReplyCounter, createRunawayPolicy, endsMidJson, selectRunnableCalls, startWallClock } from '../../src/agent-host/loop/cutoff';
import type { PendingCall } from '../../src/agent-host/contracts';
import { STANDARD_PROFILE } from '../../src/agent-host/profile';
import { manualTimers } from '../fixtures/loopHarness';

const EFFECTS: Record<string, 'read' | 'write'> = { read_file: 'read', list_files: 'read', write_file: 'write', run_command: 'write' };
const effectOf = (name: string): 'read' | 'write' | undefined => EFFECTS[name];

function call(name: string, args: unknown, extra: Partial<PendingCall> = {}): PendingCall {
  return { id: `${name}-${Math.random()}`, name, args, argsText: JSON.stringify(args), index: 0, ...extra };
}
/** A call whose argument text stops part-way, as the adapter reports it. */
function cutCall(name: string, argsText: string, flagged: boolean): PendingCall {
  return { id: `${name}-cut`, name, argsText, argsError: 'Unterminated string in JSON', index: 0, ...(flagged ? { truncated: true } : {}) };
}
const names = (calls: { name: string }[]): string[] => calls.map((c) => c.name);

describe('P-081 / X-41 / X-42 which calls of a cut-off reply may run', () => {
  it('runs everything from a reply that was not cut, including a call with bad arguments (the executor answers it)', () => {
    const bad: PendingCall = { id: 'x', name: 'read_file', argsText: 'not json at all', argsError: 'Unexpected token', index: 1 };
    const out = selectRunnableCalls([call('write_file', { path: 'a', content: 'b' }), bad], { finish: 'tool-calls', effectOf });
    expect(names(out.run)).toEqual(['write_file', 'read_file']);
    expect(out.dropped).toEqual([]);
  });

  it('never runs a write_file cut mid-content: with finish "length"', () => {
    const cut = cutCall('write_file', '{"path": "report.md", "content": "# Report\\nThe first half of', true);
    const out = selectRunnableCalls([cut], { finish: 'length', effectOf });
    expect(out.run).toEqual([]);
    expect(names(out.dropped.map((d) => d.call))).toEqual(['write_file']);
    expect(out.dropped[0]?.why).toMatch(/incomplete|cut off/i);
  });

  it('never runs a write_file cut mid-content: with finish "stop" and no flag from the adapter', () => {
    const cut = cutCall('write_file', '{"path": "report.md", "content": "# Report\\nThe first half of', false);
    const out = selectRunnableCalls([cut], { finish: 'stop', effectOf });
    expect(out.run).toEqual([]);
    expect(out.dropped).toHaveLength(1);
  });

  it('after a cut-off runs no write at all, even a complete one, and reads only when their arguments arrived whole', () => {
    const completeWrite = call('write_file', { path: 'a.md', content: 'short' });
    const completeRead = call('read_file', { path: 'b.md' });
    const unknown = call('mystery_tool', {});
    const halfRead = cutCall('read_file', '{"path": "c', true);
    const out = selectRunnableCalls([completeRead, completeWrite, unknown, halfRead], { finish: 'length', effectOf });
    expect(names(out.run)).toEqual(['read_file']);
    expect(out.run[0]).toBe(completeRead);
    expect(names(out.dropped.map((d) => d.call))).toEqual(['write_file', 'mystery_tool', 'read_file']);
  });

  it('treats one structurally cut call as a cut-off of the whole reply, whatever the finish reason says', () => {
    const out = selectRunnableCalls([call('run_command', { command: 'rm -rf build' }), cutCall('write_file', '{"path": "a", "content": "x', true)], {
      finish: 'tool-calls',
      effectOf,
    });
    expect(out.run).toEqual([]);
  });

  it('does not accept a read whose parsed arguments do not match complete argument text', () => {
    // Arguments "repaired" somewhere upstream: the text as received is not a whole object.
    const repaired: PendingCall = { id: 'r', name: 'read_file', args: { path: 'a' }, argsText: '{"path": "a', index: 0 };
    expect(selectRunnableCalls([repaired], { finish: 'length', effectOf }).run).toEqual([]);
    const array: PendingCall = { id: 'r2', name: 'read_file', args: ['a'], argsText: '["a"]', index: 0 };
    expect(selectRunnableCalls([array], { finish: 'length', effectOf }).run).toEqual([]);
  });

  it('recognises argument text that stops mid-JSON', () => {
    expect(endsMidJson('{"a": "unfinished')).toBe(true);
    expect(endsMidJson('{"a": [1, 2')).toBe(true);
    expect(endsMidJson('{"a": "has a } and a \\" inside"}')).toBe(false);
    expect(endsMidJson('{"a": 1}')).toBe(false);
  });
});

describe('P-084 empty replies are counted in a row', () => {
  it('trips on the second empty reply in a row', () => {
    const counter = createEmptyReplyCounter(STANDARD_PROFILE.emptyReplyCap);
    expect(counter.note({ text: '', calls: 0 })).toBe(false);
    expect(counter.note({ text: '  \n', calls: 0 })).toBe(true);
  });

  it('empty, good, empty, good does not trip', () => {
    const counter = createEmptyReplyCounter(STANDARD_PROFILE.emptyReplyCap);
    expect(counter.note({ text: '', calls: 0 })).toBe(false);
    expect(counter.note({ text: 'working', calls: 0 })).toBe(false);
    expect(counter.note({ text: '', calls: 0 })).toBe(false);
    expect(counter.note({ text: '', calls: 2 })).toBe(false);
    expect(counter.note({ text: '', calls: 0 })).toBe(false);
  });
});

describe('P-085 / P-086 runaway policy', () => {
  it('sets the limit as three quarters of the reply limit sent, at three characters a token, between 12,000 and 48,000 characters', () => {
    const policy = createRunawayPolicy();
    const limits = STANDARD_PROFILE.runaway;
    expect(limits).toEqual({ fraction: 0.75, charsPerToken: 3, minChars: 12_000, maxChars: 48_000 });
    // In between, it is the share itself.
    expect(policy.limitChars(8192, limits)).toBe(Math.round(8192 * 3 * 0.75));
    expect(policy.limitChars(16_384, limits)).toBe(36_864);
    // A small reply limit does not trip on an ordinary amount of reasoning (about 9,400 characters was measured for one local model).
    expect(policy.limitChars(2048, limits)).toBe(12_000);
    expect(policy.limitChars(2048, limits)).toBeGreaterThan(9425);
    // A large one is still stopped by 48,000 characters.
    expect(policy.limitChars(64_000, limits)).toBe(48_000);
    expect(policy.limitChars(200_000, limits)).toBe(48_000);
    // No usable limit: the default the earlier project assumed.
    expect(policy.limitChars(0, limits)).toBe(36_864);
  });

  it('retries once with thinking off, then gives up', () => {
    const policy = createRunawayPolicy();
    expect(policy.next()).toBe('retry-thinking-off');
    expect(policy.next()).toBe('give-up');
    expect(policy.next()).toBe('give-up');
  });
});

describe('P-003 wall-clock cap with sleep credited back', () => {
  it('expires after the cap of awake time', () => {
    const timers = manualTimers();
    let expired = 0;
    startWallClock(timers, 900_000, () => (expired += 1));
    timers.advance(899_000);
    expect(expired).toBe(0);
    timers.advance(2_000);
    expect(expired).toBe(1);
    expect(timers.pending()).toBe(0);
  });

  it('does not count time the machine was asleep', () => {
    const timers = manualTimers();
    let expired = 0;
    startWallClock(timers, 900_000, () => (expired += 1));
    timers.advance(300_000);
    // The lid closes for two hours: the clock jumps, and the pending check fires late when the machine wakes.
    timers.jump(7_200_000);
    timers.runDue();
    expect(expired).toBe(0);
    // Most of the cap is still there after waking.
    timers.advance(500_000);
    expect(expired).toBe(0);
    timers.advance(120_000);
    expect(expired).toBe(1);
  });

  it('stops counting when the call ends', () => {
    const timers = manualTimers();
    let expired = 0;
    const clock = startWallClock(timers, 1000, () => (expired += 1));
    clock.stop();
    timers.advance(10_000);
    expect(expired).toBe(0);
    expect(timers.pending()).toBe(0);
  });
});
