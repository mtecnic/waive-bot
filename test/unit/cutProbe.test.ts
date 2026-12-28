import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { it } from 'vitest';
import { createHostWindowsContainer, windowsSandboxRunner } from '../../src/agent-host/sandbox/runner';
import type { SandboxPolicy } from '../../src/shared/sandbox';
import { makeTempDir } from '../fixtures/platform';

const icacls = (args: string[]): string => {
  try {
    return execFileSync('icacls.exe', args, { encoding: 'utf8', maxBuffer: 1 << 28 });
  } catch (err) {
    return String((err as { stdout?: string }).stdout ?? err);
  }
};

it('cut probe', async () => {
  const base = makeTempDir('wb-cut-');
  const dataDir = join(base, 'data');
  mkdirSync(dataDir, { recursive: true });
  const container = createHostWindowsContainer({ helperPath: resolve('build/win/waivebot-run.exe'), dataDir, homeDir: homedir(), log: () => undefined });
  await container.checked();
  for (const limit of [600, 1200, 2000]) {
    const big = join(base, `big${String(limit)}`);
    const dirs = 60;
    const files = 400;
    for (let d = 0; d < dirs; d += 1) {
      const dir = join(big, `d${String(d).padStart(3, '0')}`);
      mkdirSync(dir, { recursive: true });
      for (let f = 0; f < files; f += 1) writeFileSync(join(dir, `f${String(f)}.txt`), '');
    }
    const root = join(base, `w${String(limit)}`);
    mkdirSync(join(root, 'workspace'), { recursive: true });
    const policy = { botId: `b${String(limit)}`, workspaceRoot: join(root, 'workspace'), scratchDir: join(dataDir, 'scratch', `b${String(limit)}`), writablePaths: [], readablePaths: [], deniedPaths: [dataDir], readOnlyPaths: [], stateDir: join(dataDir, 'state'), network: { mode: 'off' }, envAllowlist: [], limits: { defaultTimeoutMs: 60_000, shellTimeoutMs: 120_000, maxTimeoutMs: 600_000, maxStdoutBytes: 1024 * 1024, maxStderrBytes: 1024 * 1024 }, preset: 'ask' };
    mkdirSync(policy.scratchDir, { recursive: true });
    const runner = windowsSandboxRunner(() => undefined, container, { files: () => Promise.resolve([]), pythonHomes: () => Promise.resolve([big]) });
    const count = (): string => {
      const all = icacls([big, '/T', '/C', '/Q']);
      const lines = all.split(/\r?\n/);
      const withEntry = lines.filter((line) => /S-1-15-2-\d+-\d+/.test(line)).length;
      const own = icacls([big]);
      const last = icacls([join(big, `d${String(dirs - 1).padStart(3, '0')}`, 'f399.txt')]);
      const first = icacls([join(big, 'd000', 'f0.txt')]);
      const has = (text: string): boolean => /S-1-15-2-\d+-\d+/.test(text);
      return `root=${String(has(own))} first=${String(has(first))} last=${String(has(last))} entries=${String(withEntry)} of ${String(dirs * files + dirs + 1)}`;
    };
    const cut = await runner.run({ shell: 'powershell', command: "'python'", timeoutMs: limit }, policy, new AbortController().signal);
    console.log(`CUT limit=${String(limit)} timedOut=${String(cut.timedOut)} ms=${String(cut.durationMs)} ${count()}`);
    const again = await runner.run({ shell: 'powershell', command: "'python'", timeoutMs: 100_000 }, policy, new AbortController().signal);
    console.log(`CUT again exit=${String(again.exitCode)} said=${(again.stdout + again.stderr).trim().slice(0, 200)} ms=${String(again.durationMs)} ${count()}`);
    const sid = /S-1-15-2-\d+(?:-\d+)+/.exec(icacls([big]))?.[0];
    if (sid !== undefined) {
      const script = `$ErrorActionPreference='Stop'; $t=[Diagnostics.Stopwatch]::StartNew(); $s=[IO.Directory]::GetAccessControl('${big}','Access'); $s.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('${sid}'),'ReadAndExecute','ContainerInherit, ObjectInherit','None','Allow')); [IO.Directory]::SetAccessControl('${big}',$s); 'same entry set again in ' + $t.ElapsedMilliseconds`;
      const said = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' });
      console.log(`CUT rewrite: ${said.trim()} ${count()}`);
    }
  }
}, 600_000);
