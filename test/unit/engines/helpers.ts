import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { vi } from 'vitest';
import { createEngineService } from '../../../src/agent-host/engines/service';
import type { EngineService, EngineServiceDeps } from '../../../src/agent-host/engines/service';
import { runHostProgram } from '../../../src/agent-host/sandbox/hostProgram';
import type { EngineEntry, EngineId } from '../../../src/shared/engines';
import { Settings } from '../../../src/shared/settings';
import { ENGINE_FIXTURES, standInProgram } from '../../fixtures/engines/standIns';
import { makeTempDir, removeTempDirAsync, WINDOWS } from '../../fixtures/platform';
import { WAIT_MS } from '../../fixtures/waits';

export const FIXTURES = ENGINE_FIXTURES;
/**
 * The stand-ins as programs: each script itself, or on Windows the `.cmd` file written beside it, which is
 * how such a program is installed there (see test/fixtures/engines/standIns.ts).
 */
export const FAKE: Readonly<Record<EngineId | 'acp', string>> = {
  'claude-code': standInProgram('fakeClaude'),
  codex: standInProgram('fakeCodex'),
  copilot: standInProgram('fakeCopilot'),
  acp: standInProgram('fakeAcpAgent'),
};

/**
 * On Windows every start goes through cmd.exe and then Node, and ending a program reads the whole process
 * list through PowerShell first (a few seconds each time on a hosted runner). The tests that import this
 * file get the time for that; a test's own, shorter limit is given through `SLOW`.
 */
if (WINDOWS) vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
export const SLOW = WINDOWS ? 90_000 : 15_000;

export const NOW = new Date('2026-12-05T10:00:00.000Z');

export type AuditEntry = Parameters<EngineServiceDeps['audit']>[0];

export interface Rig {
  dir: string;
  home: string;
  work: string;
  settings: Settings;
  audits: AuditEntry[];
  logs: string[];
  service: EngineService;
  /** What a stand-in wrote with --fake-record. */
  recorded(file: string): Promise<{ argv: string[]; cwd: string; env: Record<string, string>; received?: Record<string, unknown>[] }>;
  setEntry(id: EngineId, entry: Partial<EngineEntry>): void;
  cleanup(): Promise<void>;
}

/** The app's own environment as a hostile case: secret-looking names and a broker handle beside PATH. */
export const DIRTY_ENV: Record<string, string | undefined> = {
  PATH: process.env['PATH'],
  LANG: 'C.UTF-8',
  OPENAI_API_KEY: 'sk-app-own-key',
  ANTHROPIC_API_KEY: 'sk-ant-app-own-key',
  GITHUB_TOKEN: 'ghp_app',
  WAIVEBOT_SESSION_ID: 'abc',
  MY_PASSWORD: 'hunter2',
  HARMLESS_LOOKING: `wbh_${'a'.repeat(40)}`,
  PLAIN: 'kept',
};

export async function createRig(entries: Partial<Record<EngineId, Partial<EngineEntry>>> = {}, over: Partial<EngineServiceDeps> = {}, engines: { requireReview?: boolean } = {}): Promise<Rig> {
  const { mkdir } = await import('node:fs/promises');
  // Under the long name of the temporary folder: a stand-in reports the folder it was started in, and that is compared.
  const dir = makeTempDir('wb-engines-');
  const home = join(dir, 'home');
  const work = join(dir, 'work');
  await mkdir(home);
  await mkdir(work);
  const rig = {
    dir,
    home,
    work,
    settings: Settings.parse({ engines: { entries, ...engines } }),
    audits: [] as AuditEntry[],
    logs: [] as string[],
  };
  const service = createEngineService({
    settings: () => rig.settings,
    findProgram: () => Promise.resolve(null),
    runProgram: runHostProgram,
    baseEnv: DIRTY_ENV,
    homeDir: home,
    audit: (entry) => rig.audits.push(entry),
    now: () => new Date(),
    log: (message) => rig.logs.push(message),
    ...over,
  });
  return Object.assign(rig, {
    service,
    recorded: async (file: string) => JSON.parse(await readFile(file, 'utf8')) as Awaited<ReturnType<Rig['recorded']>>,
    setEntry(id: EngineId, entry: Partial<EngineEntry>): void {
      const current = JSON.parse(JSON.stringify(rig.settings)) as { engines: { entries: Record<string, unknown> } };
      current.engines.entries[id] = { ...(current.engines.entries[id] as object | undefined), ...entry };
      rig.settings = Settings.parse(current);
    },
    cleanup: () => removeTempDirAsync(dir),
  });
}

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export async function waitFor(check: () => boolean | Promise<boolean>, ms = WINDOWS ? 30_000 : WAIT_MS): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
}
