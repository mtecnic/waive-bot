import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import type { WakeStatus } from '../../shared/background';
import type { WakeAlarm, WakeAlarmEvents } from './waker';

/**
 * The part of waking the computer that is Windows' own: the helper program beside the app
 * (native/waivebot-run, `WakeTimer`) holds the timer, because the app itself has no way to set one that ends a
 * sleep. It is given a moment and nothing else, and it ends when its input is closed, which also happens when
 * the app is gone.
 */

/** What the helper needs to start: where Windows is. Nothing of the app's own environment. */
export function wakeHelperEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ['SystemRoot', 'SystemDrive', 'windir', 'TEMP', 'TMP']) {
    const value = env[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

const start = (helper: string, args: string[]): ReturnType<typeof spawn> => spawn(helper, args, { cwd: dirname(helper), env: wakeHelperEnv(process.env), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });

/** Calls `line` for each whole line; the helper writes only a few short ones. */
function readLines(child: ReturnType<typeof spawn>, line: (text: string) => void): void {
  let rest = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    const lines = (rest + chunk).slice(-4096).split('\n');
    rest = lines.pop() ?? '';
    for (const text of lines) line(text.trim());
  });
}

export function startWinAlarm(helper: string, at: number, on: WakeAlarmEvents, log: (message: string, err?: unknown) => void): WakeAlarm {
  const child = start(helper, ['--wake-at', String(Math.max(0, Math.round(at)))]);
  let over = false;
  const lost = (): void => {
    if (over) return;
    over = true;
    on.lost();
  };
  child.on('error', (err) => {
    log('the alarm that wakes the computer could not be started', err);
    lost();
  });
  // Not 'exit': that can come before the last line the helper wrote has been read, and "due" is its last line.
  child.on('close', lost);
  // Closed under it when the helper has ended: nothing is ever written, so there is nothing to lose.
  child.stdin?.on('error', () => undefined);
  readLines(child, (text) => {
    if (text === 'wake:no-resume') log('this computer cannot be woken by a timer; the task runs when it is awake');
    if (text !== 'wake:due' || over) return;
    over = true;
    on.due();
  });
  return {
    stop() {
      over = true;
      child.stdin?.end();
    },
  };
}

/** What the power plan in use says about timers that wake the computer. Never rejects. */
export function readWinWakePolicy(helper: string, timeoutMs = 10_000): Promise<Omit<WakeStatus, 'available'>> {
  return new Promise((resolve) => {
    if (!existsSync(helper)) return resolve({});
    const child = start(helper, ['--wake-policy']);
    const timer = setTimeout(() => {
      child.kill();
      resolve({});
    }, timeoutMs);
    const done = (value: Omit<WakeStatus, 'available'>): void => {
      clearTimeout(timer);
      resolve(value);
    };
    readLines(child, (text) => {
      const found = /^wake:policy:(-1|0|1|2):(-1|0|1|2)$/.exec(text);
      if (found === null) return;
      const [plugged, battery] = [Number(found[1]), Number(found[2])];
      done({ ...(plugged >= 0 ? { allowedPlugged: plugged === 1 } : {}), ...(battery >= 0 ? { allowedBattery: battery === 1 } : {}) });
    });
    child.stdin?.on('error', () => undefined);
    child.on('error', () => done({}));
    // As above: the answer may still be on its way when the helper has ended.
    child.on('close', () => done({}));
  });
}
