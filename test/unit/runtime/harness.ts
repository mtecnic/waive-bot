import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createManagedRuntime } from '../../../src/agent-host/runtime/supervisor';
import type { ManagedRuntime, ManagedRuntimeDeps, RuntimeTuning } from '../../../src/agent-host/runtime/supervisor';
import { startLongProcess } from '../../../src/agent-host/sandbox/longProcess';
import type { LongProcess, LongProcessSpec } from '../../../src/agent-host/sandbox/longProcess';
import { REAL_TIMERS } from '../../../src/providers/types';
import { ManagedRuntimeSettings } from '../../../src/shared/runtime';
import type { HardwareInfo, ManagedRuntimeStatus } from '../../../src/shared/runtime';
import { Settings } from '../../../src/shared/settings';
import { WAIT_MS } from '../../fixtures/waits';

export const MOCK_BINARY = resolve(__dirname, '../../fixtures/mockLlamaBinary.mjs');

export const NO_GPU: HardwareInfo = { platform: 'linux', arch: 'x64', ramBytes: 32 * 1024 ** 3, cpuCores: 8, gpus: [] };

export const FAST: Partial<RuntimeTuning> = { loadDeadlineMs: 8000, healthPollMs: 25, backoffMs: [20, 20, 20], stopGraceMs: 20, replyWaitMs: 8000, stableMs: 60_000, progressEveryMs: 0 };

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Waits for something a started program does. The limit is for a failure, not a delay: starting a program takes a slow machine seconds. */
export async function until(check: () => boolean | Promise<boolean>, ms = WAIT_MS): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error('the condition did not come true in time');
    await new Promise((r) => setTimeout(r, 15));
  }
}

export interface Rig {
  dir: string;
  modelPath: string;
  runtime: ManagedRuntime;
  statuses: ManagedRuntimeStatus[];
  reported: unknown[];
  audits: { action: string; status: string; detail?: string }[];
  specs: LongProcessSpec[];
  procs: LongProcess[];
  /** Replaces the runner settings and tells the supervisor, as the host does on a settings change. */
  set(patch: Partial<ManagedRuntimeSettings>): void;
  settings(): ManagedRuntimeSettings;
  cleanup(): Promise<void>;
}

export async function makeRig(options: { settings?: Partial<ManagedRuntimeSettings>; deps?: Partial<ManagedRuntimeDeps>; standInEnv?: Record<string, string> | ((dir: string) => Record<string, string>); announce?: boolean } = {}): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), 'waivebot-runtime-'));
  const modelPath = join(dir, 'stand-in-model.gguf');
  await writeFile(modelPath, 'GGUF stand-in');
  let current = ManagedRuntimeSettings.parse({ enabled: true, binaryPath: MOCK_BINARY, modelPath, ...options.settings });
  const statuses: ManagedRuntimeStatus[] = [];
  const reported: unknown[] = [];
  const audits: Rig['audits'] = [];
  const specs: LongProcessSpec[] = [];
  const procs: LongProcess[] = [];
  const runtime = createManagedRuntime({
    dir: join(dir, 'runtime'),
    settings: () => current,
    hardware: () => Promise.resolve(NO_GPU),
    startProcess: (spec) => {
      specs.push(spec);
      const proc = startLongProcess(spec);
      procs.push(proc);
      return proc;
    },
    fetch: (input, init) => fetch(input, init),
    reportProvider: (info) => void reported.push(info),
    onStatus: (status) => statuses.push(status),
    audit: (entry) => audits.push(entry),
    overrides: { nodeBinary: true },
    execPath: process.execPath,
    platform: process.platform,
    arch: process.arch,
    timers: REAL_TIMERS,
    now: () => new Date(),
    log: () => undefined,
    tuning: FAST,
    hostEnv: { PATH: '/usr/bin:/bin', OPENAI_API_KEY: 'sk-never-passed-on', SECRET_TOKEN: 'never', LANG: 'C.UTF-8' },
    ...(options.standInEnv !== undefined ? { standInEnv: typeof options.standInEnv === 'function' ? options.standInEnv(dir) : options.standInEnv } : {}),
    ...options.deps,
  });
  const tell = (): void => runtime.onSettingsChanged(Settings.parse({ runtime: current }));
  if (options.announce !== false) tell();
  return {
    dir,
    modelPath,
    runtime,
    statuses,
    reported,
    audits,
    specs,
    procs,
    set(patch) {
      current = ManagedRuntimeSettings.parse({ ...current, ...patch });
      tell();
    },
    settings: () => current,
    async cleanup() {
      await runtime.shutdown();
      for (const proc of procs) await proc.stop(0);
      await rm(dir, { recursive: true, force: true });
    },
  };
}
