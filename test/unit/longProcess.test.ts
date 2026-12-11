import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startLongProcess } from '../../src/agent-host/sandbox/longProcess';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waivebot-long-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const script = async (name: string, code: string): Promise<string> => {
  const path = join(dir, name);
  await writeFile(path, code);
  return path;
};
const collect = (subscribe: (cb: (text: string) => void) => void): { text: () => string; until: (needle: string) => Promise<void> } => {
  let all = '';
  const waiters: { needle: string; done: () => void }[] = [];
  subscribe((text) => {
    all += text;
    for (const w of [...waiters]) {
      if (all.includes(w.needle)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.done();
      }
    }
  });
  return {
    text: () => all,
    until: (needle) => (all.includes(needle) ? Promise.resolve() : new Promise((done) => waiters.push({ needle, done }))),
  };
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('a long-running process', () => {
  it('is given exactly the environment it was started with, and answers what is written to it', async () => {
    const file = await script(
      'echo.mjs',
      `process.stdout.write('env ' + JSON.stringify(Object.keys(process.env).sort()) + '\\n');
       process.stdin.setEncoding('utf8');
       process.stdin.on('data', (line) => process.stdout.write('got ' + line));
       process.stdin.on('end', () => process.exit(0));`,
    );
    process.env.WB_LONG_CANARY = 'must-not-leak';
    try {
      const child = startLongProcess({ file: process.execPath, args: [file], cwd: dir, env: { ONLY_THIS: '1', PATH: process.env.PATH ?? '' }, maxLogBytes: 100_000 });
      const out = collect(child.onStdout);
      await out.until('env ');
      expect(child.write('hello\n')).toBe(true);
      await out.until('got hello');
      const names = JSON.parse(/env (\[.*\])/.exec(out.text())?.[1] ?? '[]') as string[];
      expect(names).toContain('ONLY_THIS');
      expect(names).not.toContain('WB_LONG_CANARY');
      expect(names).not.toContain('HOME');
      // Closing its input is the polite request; it ends by itself well inside the grace period.
      await child.stop(5000);
      expect(await child.exited).toEqual({ code: 0, signal: null });
      expect(child.write('late\n')).toBe(false);
    } finally {
      delete process.env.WB_LONG_CANARY;
    }
  });

  it.skipIf(process.platform === 'win32')('is ended together with everything it started when it does not stop by itself', async () => {
    const file = await script(
      'stubborn.mjs',
      `import { spawn } from 'node:child_process';
       const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
       process.on('SIGTERM', () => {});
       process.stdout.write('child ' + child.pid + '\\n');
       setInterval(() => {}, 1000);`,
    );
    const child = startLongProcess({ file: process.execPath, args: [file], cwd: dir, env: { PATH: process.env.PATH ?? '' }, maxLogBytes: 100_000 });
    const out = collect(child.onStdout);
    await out.until('child ');
    const grandchild = Number(/child (\d+)/.exec(out.text())?.[1]);
    expect(alive(grandchild)).toBe(true);
    await child.stop(50);
    const ended = await child.exited;
    expect(ended.code).toBeNull();
    // The grandchild was in the same process group and went with it.
    for (let i = 0; i < 40 && alive(grandchild); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(alive(grandchild)).toBe(false);
  }, 15_000);

  it('hands on output up to the cap and keeps reading past it', async () => {
    const file = await script('noisy.mjs', `process.stdout.write('x'.repeat(50000)); process.stderr.write('e'.repeat(300)); setTimeout(() => process.exit(3), 50);`);
    const child = startLongProcess({ file: process.execPath, args: [file], cwd: dir, env: {}, maxLogBytes: 1000 });
    const out = collect(child.onStdout);
    const err = collect(child.onStderr);
    expect(await child.exited).toEqual({ code: 3, signal: null });
    expect(out.text().length).toBe(1000);
    expect(err.text().length).toBe(300);
  });

  it('reports a program that cannot be started as gone, without throwing', async () => {
    const child = startLongProcess({ file: join(dir, 'no-such-program'), args: [], cwd: dir, env: {}, maxLogBytes: 1000 });
    expect(await child.exited).toEqual({ code: null, signal: null });
    expect(child.write('x')).toBe(false);
    await child.stop(10);
  });
});
