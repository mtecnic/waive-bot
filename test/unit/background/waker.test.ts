import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { RunSummary } from '../../../src/shared/runs';
import { createWaker, WAKE_HOLD_MS, WAKE_LEAD_MS, WAKE_RETRY_MS } from '../../../src/main/background/waker';
import type { WakeAlarmEvents, Waker } from '../../../src/main/background/waker';
import { readWinWakePolicy, startWinAlarm, wakeHelperEnv } from '../../../src/main/background/winWake';
import { WAKE_COPY, wakeProblem } from '../../../src/renderer/src/features/routines/wakeCopy';
import { makeTempDir, removeTempDir, WINDOWS } from '../../fixtures/platform';
import { until } from '../../fixtures/waits';

const MIN = 60_000;
const START = 1_000_000_000_000;

interface Bench {
  waker: Waker;
  /** Moves the clock on and fires what is due on the way, in order. */
  pass(ms: number): void;
  alarms: { at: number; on: WakeAlarmEvents; stopped: boolean }[];
  /** The alarm that is set, if one is. */
  live(): { at: number; on: WakeAlarmEvents } | undefined;
  blocks(): number;
  woken(): number;
  logged: string[];
}

function bench(options: { startFails?: boolean } = {}): Bench {
  let now = START;
  let ids = 0;
  let woken = 0;
  const blocked = new Set<number>();
  const waiting: { id: number; at: number; fn: () => void }[] = [];
  const alarms: Bench['alarms'] = [];
  const logged: string[] = [];
  const waker = createWaker({
    start(at, on) {
      if (options.startFails === true) throw new Error('no helper');
      const alarm = { at, on, stopped: false };
      alarms.push(alarm);
      return { stop: () => void (alarm.stopped = true) };
    },
    blocker: { start: () => (blocked.add((ids += 1)), ids), stop: (id) => void blocked.delete(id) },
    now: () => now,
    timers: {
      setTimeout(fn, ms) {
        const id = (ids += 1);
        waiting.push({ id, at: now + ms, fn });
        return id;
      },
      clearTimeout(id) {
        const at = waiting.findIndex((entry) => entry.id === id);
        if (at >= 0) waiting.splice(at, 1);
      },
    },
    woken: () => void (woken += 1),
    log: (message) => void logged.push(message),
  });
  return {
    waker,
    pass(ms) {
      const end = now + ms;
      for (;;) {
        waiting.sort((a, b) => a.at - b.at);
        const next = waiting[0];
        if (next === undefined || next.at > end) break;
        waiting.shift();
        now = next.at;
        next.fn();
      }
      now = end;
    },
    alarms,
    live: () => alarms.find((alarm) => !alarm.stopped),
    blocks: () => blocked.size,
    woken: () => woken,
    logged,
  };
}
const run = (state: RunSummary['state']): Pick<RunSummary, 'state'>[] => [{ state }];

describe('waking the computer for a task', () => {
  it('sets one alarm, a minute before the task, and moves it when the next task is another', () => {
    const b = bench();
    b.waker.next(START + 60 * MIN);
    expect(b.live()?.at).toBe(START + 60 * MIN - WAKE_LEAD_MS);
    // Told the same again, it leaves the alarm alone.
    b.waker.next(START + 60 * MIN);
    expect(b.alarms).toHaveLength(1);
    b.waker.next(START + 30 * MIN);
    expect(b.alarms.map((alarm) => alarm.stopped)).toEqual([true, false]);
    expect(b.live()?.at).toBe(START + 30 * MIN - WAKE_LEAD_MS);
    b.waker.next(null);
    expect(b.live()).toBeUndefined();
    expect(b.blocks()).toBe(0);
  });

  it('when the moment comes the computer stays awake until the task has begun, and no longer when nothing runs', () => {
    const b = bench();
    b.waker.next(START + 10 * MIN);
    b.pass(9 * MIN);
    b.live()!.on.due();
    expect([b.blocks(), b.woken(), b.live()]).toEqual([1, 1, undefined]);
    b.pass(WAKE_LEAD_MS + WAKE_HOLD_MS - 1);
    expect(b.waker.holding()).toBe(true);
    b.pass(1);
    expect(b.waker.holding()).toBe(false);
    expect(b.blocks()).toBe(0);
  });

  it('stays awake while the task works, and lets go as soon as it waits for the owner or has ended', () => {
    for (const end of [run('waiting-approval'), []]) {
      const b = bench();
      b.waker.next(START + 10 * MIN);
      b.pass(9 * MIN);
      b.live()!.on.due();
      b.pass(MIN);
      b.waker.onRuns(run('running'));
      b.pass(40 * MIN);
      expect(b.waker.holding()).toBe(true);
      b.waker.onRuns(end);
      expect(b.waker.holding()).toBe(false);
      // Work that begins later is not what it was woken for: whether that keeps it awake is the owner's setting.
      b.waker.onRuns(run('running'));
      expect(b.waker.holding()).toBe(false);
    }
  });

  it('a task that ends quickly does not end the hold early, and two that follow each other are one hold', () => {
    const b = bench();
    b.waker.next(START + 10 * MIN);
    b.pass(9 * MIN);
    b.live()!.on.due();
    b.pass(MIN);
    b.waker.onRuns(run('running'));
    b.waker.onRuns([]);
    expect(b.waker.holding()).toBe(true);
    // The next is due a minute later: too near for an alarm, and the computer is not to fall asleep in between.
    b.waker.next(START + 11 * MIN);
    expect(b.live()).toBeUndefined();
    b.pass(WAKE_HOLD_MS);
    expect(b.waker.holding()).toBe(true);
    b.pass(MIN);
    expect(b.waker.holding()).toBe(false);
    expect(b.blocks()).toBe(0);
  });

  it('a time that is over sets nothing and holds nothing', () => {
    const b = bench();
    b.waker.next(START - 60 * MIN);
    expect([b.alarms.length, b.blocks(), b.waker.passed()]).toEqual([0, 0, true]);
    b.waker.next(START + 60 * MIN);
    expect(b.waker.passed()).toBe(false);
    b.waker.next(null);
    expect(b.waker.passed()).toBe(false);
  });

  it('an alarm that was lost is set again after a while; one that was replaced has nothing to say any more', () => {
    const b = bench();
    b.waker.next(START + 60 * MIN);
    b.alarms[0]!.on.lost();
    b.pass(WAKE_RETRY_MS - 1);
    expect(b.alarms).toHaveLength(1);
    b.pass(1);
    expect(b.alarms).toHaveLength(2);
    b.waker.next(START + 90 * MIN);
    b.alarms[1]!.on.due();
    b.alarms[1]!.on.lost();
    expect([b.woken(), b.blocks(), b.alarms.length]).toEqual([0, 0, 3]);
    b.pass(WAKE_RETRY_MS);
    expect(b.alarms).toHaveLength(3);
  });

  it('closing the app lets go of everything, and nothing is set after it', () => {
    const b = bench();
    b.waker.next(START + 10 * MIN);
    b.pass(9 * MIN);
    b.live()!.on.due();
    b.waker.next(START + 60 * MIN);
    b.waker.dispose();
    expect([b.live(), b.blocks()]).toEqual([undefined, 0]);
    b.waker.next(START + 90 * MIN);
    b.pass(100 * MIN);
    expect([b.live(), b.blocks()]).toEqual([undefined, 0]);
  });

  it('where no alarm can be set the app goes on', () => {
    const b = bench({ startFails: true });
    b.waker.next(START + 10 * MIN);
    expect(b.logged).toEqual(['no alarm could be set to wake the computer']);
  });
});

describe('what the owner is told about the power plan', () => {
  it('says so only where it is in the way', () => {
    expect(wakeProblem({ available: true })).toBeNull();
    expect(wakeProblem({ available: true, allowedPlugged: true, allowedBattery: true })).toBeNull();
    expect(wakeProblem({ available: true, allowedPlugged: true, allowedBattery: false })).toBe(WAKE_COPY.notOnBattery);
    expect(wakeProblem({ available: true, allowedPlugged: false, allowedBattery: false })).toBe(WAKE_COPY.notAllowed);
  });
});

describe('talking to the helper program', () => {
  const dir = makeTempDir('waker-');
  afterAll(() => removeTempDir(dir));
  let made = 0;
  /** A stand-in for the helper that does what the lines of a shell script say. */
  const helper = (script: string): string => {
    const file = join(dir, `helper-${String((made += 1))}.sh`);
    writeFileSync(file, `#!/bin/sh\n${script}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const listen = (): { on: WakeAlarmEvents; heard: string[] } => {
    const heard: string[] = [];
    return { heard, on: { due: () => void heard.push('due'), lost: () => void heard.push('lost') } };
  };

  it('is started with where Windows is, and with nothing of the app’s own surroundings', () => {
    expect(wakeHelperEnv({ SystemRoot: 'C:\\Windows', TEMP: 'C:\\t', PATH: 'C:\\x', SOME_TOKEN: 'x', APPDATA: 'C:\\a' })).toEqual({ SystemRoot: 'C:\\Windows', TEMP: 'C:\\t' });
  });

  it.skipIf(WINDOWS)('is given the moment and nothing else; "due" is heard once, and its end after that is no loss', async () => {
    const { on, heard } = listen();
    const lines: string[] = [];
    const out = join(dir, 'asked');
    startWinAlarm(helper(`printf '%s' "$*" > '${out}'; echo wake:armed; echo wake:due; echo wake:due`), 1234.4, on, (line) => void lines.push(line));
    await until(() => heard.length > 0, 'the alarm');
    expect(readFileSync(out, 'utf8')).toBe('--wake-at 1234');
    // A second helper that ends without a word shows when an end is heard at all.
    const other = listen();
    startWinAlarm(helper('exit 3'), 1, other.on, () => undefined);
    await until(() => other.heard.length > 0, 'the end of a helper');
    expect([heard, other.heard, lines]).toEqual([['due'], ['lost'], []]);
  });

  it.skipIf(WINDOWS)('a computer that cannot be woken by a timer is noted in the log; stopping closes the helper’s input and says nothing', async () => {
    const { on, heard } = listen();
    const lines: string[] = [];
    const gone = join(dir, 'gone');
    const alarm = startWinAlarm(helper(`echo wake:no-resume; cat > /dev/null; echo over > '${gone}'`), 1, on, (line) => void lines.push(line));
    await until(() => lines.length > 0, 'the note');
    expect(lines[0]).toContain('cannot be woken by a timer');
    alarm.stop();
    await until(() => existsSync(gone), 'the helper to end');
    expect(heard).toEqual([]);
  });

  it.skipIf(WINDOWS)('what a helper wrote last counts also when its end is noticed first', async () => {
    // The program itself has ended here before the line is written: the order in which Node may report any helper.
    const late = (line: string): string => helper(`(sleep 0.2; echo '${line}') &\nexit 0`);
    const { on, heard } = listen();
    startWinAlarm(late('wake:due'), 1, on, () => undefined);
    await until(() => heard.length > 0, 'the alarm');
    expect(heard).toEqual(['due']);
    expect(await readWinWakePolicy(late('wake:policy:1:0'))).toEqual({ allowedPlugged: true, allowedBattery: false });
  });

  it('a helper that is not there is a loss and never a crash', async () => {
    const { on, heard } = listen();
    startWinAlarm(join(dir, 'nothing-here'), 1, on, () => undefined);
    await until(() => heard.length > 0, 'the loss');
    expect(heard).toEqual(['lost']);
    expect(await readWinWakePolicy(join(dir, 'nothing-here'))).toEqual({});
  });

  it.skipIf(WINDOWS)('reads the power plan’s answer; anything else is "not known"', async () => {
    const said = (line: string): Promise<unknown> => readWinWakePolicy(helper(`echo '${line}'`));
    expect(await said('wake:policy:1:0')).toEqual({ allowedPlugged: true, allowedBattery: false });
    // 2 is "important wake timers only", which a scheduled task of an app is not.
    expect(await said('wake:policy:2:-1')).toEqual({ allowedPlugged: false });
    expect(await said('wake:policy:-1:-1')).toEqual({});
    expect(await said('something else')).toEqual({});
  });
});

/** The helper program itself, on Windows. It is built by `npm run build:helper`; the CI job does that first. */
const REAL = resolve(__dirname, '..', '..', '..', 'build', 'win', 'waivebot-run.exe');
describe.skipIf(!WINDOWS || (!existsSync(REAL) && process.env['CI'] === undefined))('the timer of Windows', () => {
  it('goes off at its moment', async () => {
    const heard: string[] = [];
    const lines: string[] = [];
    const at = Date.now() + 3000;
    let rang = 0;
    const alarm = startWinAlarm(REAL, at, { due: () => ((rang = Date.now()), void heard.push('due')), lost: () => void heard.push('lost') }, (line) => void lines.push(line));
    await until(() => heard.length > 0, 'the alarm', 60_000);
    alarm.stop();
    expect(heard, lines.join('\n')).toEqual(['due']);
    expect(rang).toBeGreaterThanOrEqual(at - 50);
  }, 70_000);

  it('answers what the power plan allows, or that it is not known', async () => {
    const said = spawnSync(REAL, ['--wake-policy'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    // Shown so that a CI log says what this Windows answered.
    console.log(`wake timers on this Windows: ${said.stdout.trim()}`);
    expect(said.stdout.trim(), said.stderr).toMatch(/^wake:policy:(-1|0|1|2):(-1|0|1|2)$/);
    expect(await readWinWakePolicy(REAL, 30_000)).toBeTypeOf('object');
  }, 70_000);

  it('ends when it is let go of, and refuses anything but a moment', async () => {
    const child = spawn(REAL, ['--wake-at', String(Date.now() + 3_600_000)], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let said = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => (said += text));
    await until(() => said.includes('\n'), 'the timer to be set', 60_000);
    console.log(`a timer that wakes the computer, on this Windows: ${said.trim()}`);
    expect(said.trim()).toMatch(/^wake:(armed|no-resume)$/);
    child.stdin.end();
    await until(() => child.exitCode !== null, 'the helper to end', 30_000);
    expect([child.exitCode, said.trim().includes('due')]).toEqual([0, false]);
    for (const wrong of ['soon', '-5', '99999999999999999999', '']) expect(spawnSync(REAL, ['--wake-at', wrong], { windowsHide: true, timeout: 30_000 }).status, wrong).not.toBe(0);
  }, 200_000);
});
