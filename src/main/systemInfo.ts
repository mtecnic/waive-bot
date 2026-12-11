import { app } from 'electron';
import { arch, cpus, platform, totalmem } from 'node:os';
import type { SystemInfo } from '../shared/models';
import type { HardwareInfo } from '../shared/runtime';

const GPU_TIMEOUT_MS = 2000;

/** PCI vendor ids; the basic GPU report carries ids, not names. */
const GPU_VENDORS: Record<number, string> = {
  0x10de: 'NVIDIA',
  0x1002: 'AMD',
  0x1022: 'AMD',
  0x8086: 'Intel',
  0x106b: 'Apple',
  0x5143: 'Qualcomm',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function gpuNames(): Promise<string[]> {
  try {
    // The GPU process can be slow or absent (headless machines); hardware
    // advice is not worth holding the screen for.
    const info: unknown = await Promise.race([
      app.getGPUInfo('basic'),
      new Promise<undefined>((r) => setTimeout(() => r(undefined), GPU_TIMEOUT_MS)),
    ]);
    if (!isRecord(info) || !Array.isArray(info.gpuDevice)) return [];
    const names: string[] = [];
    for (const device of info.gpuDevice) {
      if (!isRecord(device)) continue;
      const described = typeof device.deviceString === 'string' ? device.deviceString.trim() : '';
      const vendor = typeof device.vendorId === 'number' ? GPU_VENDORS[device.vendorId] : undefined;
      const name = described !== '' ? described : vendor;
      if (name !== undefined && !names.includes(name)) names.push(name);
    }
    return names;
  } catch {
    return [];
  }
}

/** Basic hardware facts for model advice. Never throws; unknown values come back empty. */
export async function readSystemInfo(): Promise<SystemInfo> {
  let cpuModel = '';
  let totalMemoryGb = 0;
  try {
    cpuModel = cpus()[0]?.model.trim() ?? '';
    totalMemoryGb = Math.round((totalmem() / 1024 ** 3) * 10) / 10;
  } catch {
    /* leave the defaults */
  }
  return { platform: platform(), arch: arch(), totalMemoryGb, cpuModel, gpuNames: await gpuNames() };
}

/**
 * The graphics cards in Electron's basic GPU report, as vendor and device
 * ids. Pure, so the mapping can be tested without a graphics process:
 *
 * - only entries with a numeric vendor id count, and a vendor id of 0 is
 *   "no card" (what a headless machine or a software renderer reports);
 * - the same card listed twice is one card;
 * - the name is the report's own text when it has one, else the vendor's
 *   name from the table above, else nothing. A name is for display only:
 *   every decision is made on the ids.
 *
 * The report holds no memory size for a card, so none is returned.
 */
export function gpusFromReport(info: unknown): HardwareInfo['gpus'] {
  const gpus: HardwareInfo['gpus'] = [];
  if (!isRecord(info) || !Array.isArray(info.gpuDevice)) return gpus;
  for (const device of info.gpuDevice) {
    if (!isRecord(device)) continue;
    const vendorId = device.vendorId;
    if (typeof vendorId !== 'number' || !Number.isInteger(vendorId) || vendorId <= 0) continue;
    const deviceId = typeof device.deviceId === 'number' && Number.isInteger(device.deviceId) && device.deviceId >= 0 ? device.deviceId : 0;
    if (gpus.some((gpu) => gpu.vendorId === vendorId && gpu.deviceId === deviceId)) continue;
    const described = typeof device.deviceString === 'string' ? device.deviceString.trim().slice(0, 120) : '';
    const name = described !== '' ? described : GPU_VENDORS[vendorId];
    gpus.push({ vendorId, deviceId, ...(name !== undefined ? { name } : {}) });
  }
  return gpus;
}

export interface HardwareProbes {
  /** Electron's basic GPU report. */
  gpuInfo(): Promise<unknown>;
  totalMemory(): number;
  cpuCount(): number;
  platform(): string;
  arch(): string;
  /** How long to wait for the GPU report before going on without it. */
  gpuTimeoutMs: number;
}

const REAL_PROBES: HardwareProbes = {
  gpuInfo: () => app.getGPUInfo('basic'),
  totalMemory: () => totalmem(),
  cpuCount: () => cpus().length,
  platform: () => platform(),
  arch: () => arch(),
  gpuTimeoutMs: GPU_TIMEOUT_MS,
};

/**
 * What this computer has, for choosing a build of the model runner and a
 * model size: memory, processor cores and the graphics cards' ids. Never
 * throws; what cannot be read is zero or absent.
 *
 * The probes can be replaced, which is how the mapping is tested. The real
 * GPU report has not been read on real graphics hardware from this build
 * environment (a container has no card), on any platform.
 */
export async function readHardwareInfo(probes: Partial<HardwareProbes> = {}): Promise<HardwareInfo> {
  const use: HardwareProbes = { ...REAL_PROBES, ...probes };
  let gpus: HardwareInfo['gpus'] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // The GPU process can be slow or absent (headless machines); hardware advice is not worth holding the screen for.
    const info: unknown = await Promise.race([
      use.gpuInfo(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), use.gpuTimeoutMs);
      }),
    ]);
    gpus = gpusFromReport(info);
  } catch {
    /* no graphics card is reported */
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  let ramBytes = 0;
  let cpuCores = 0;
  try {
    ramBytes = Math.max(0, Math.floor(use.totalMemory()));
    cpuCores = Math.max(0, Math.floor(use.cpuCount()));
  } catch {
    /* leave the defaults */
  }
  return { platform: use.platform(), arch: use.arch(), ramBytes, cpuCores, gpus };
}
