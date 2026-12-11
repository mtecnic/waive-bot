import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getGPUInfo: () => Promise.reject(new Error('no graphics process in a test')) } }));

import { gpusFromReport, readHardwareInfo } from '../../../src/main/systemInfo';
import { chooseBackend } from '../../../src/providers/local/managed/catalogue';

/** The shape of Electron's `app.getGPUInfo('basic')` answer. Written from its documentation, not recorded from a real machine. */
const report = (devices: unknown[]): unknown => ({ auxAttributes: {}, gpuDevice: devices });

describe('graphics cards from the GPU report', () => {
  it('maps each device to its vendor and device id, with the report\'s own name or the vendor\'s', () => {
    expect(
      gpusFromReport(
        report([
          { active: true, vendorId: 0x10de, deviceId: 0x2684, deviceString: ' NVIDIA GeForce RTX 4090 ' },
          { active: false, vendorId: 0x8086, deviceId: 0xa780 },
          { active: false, vendorId: 0x1002, deviceId: 0x744c, deviceString: '' },
        ]),
      ),
    ).toEqual([
      { vendorId: 0x10de, deviceId: 0x2684, name: 'NVIDIA GeForce RTX 4090' },
      { vendorId: 0x8086, deviceId: 0xa780, name: 'Intel' },
      { vendorId: 0x1002, deviceId: 0x744c, name: 'AMD' },
    ]);
  });

  it('a vendor id of zero is no card (a headless machine), and the same card twice is one card', () => {
    expect(gpusFromReport(report([{ vendorId: 0, deviceId: 0 }]))).toEqual([]);
    expect(gpusFromReport(report([{ vendorId: 0x1002, deviceId: 5 }, { vendorId: 0x1002, deviceId: 5 }]))).toHaveLength(1);
  });

  it('keeps a card whose vendor it does not know, without a name, and one with no device id', () => {
    expect(gpusFromReport(report([{ vendorId: 0x1234, deviceId: 7 }, { vendorId: 0x10de }]))).toEqual([
      { vendorId: 0x1234, deviceId: 7 },
      { vendorId: 0x10de, deviceId: 0, name: 'NVIDIA' },
    ]);
  });

  it('anything that is not a report gives no cards and never throws', () => {
    for (const bad of [undefined, null, 'text', 5, {}, { gpuDevice: 'x' }, { gpuDevice: [null, 'x', 3, { vendorId: '4318' }, { vendorId: 1.5 }, { vendorId: -1 }] }]) {
      expect(gpusFromReport(bad)).toEqual([]);
    }
  });

  it('bounds a name the report states', () => {
    expect(gpusFromReport(report([{ vendorId: 0x10de, deviceId: 1, deviceString: 'x'.repeat(500) }]))[0]?.name).toHaveLength(120);
  });
});

describe('what this computer has', () => {
  const probes = { totalMemory: () => 16 * 1024 ** 3, cpuCount: () => 12, platform: () => 'win32', arch: () => 'x64', gpuTimeoutMs: 50 };

  it('reads memory, cores and cards through the probes, and the result picks the build (AMD: Vulkan)', async () => {
    const info = await readHardwareInfo({ ...probes, gpuInfo: () => Promise.resolve(report([{ vendorId: 0x1002, deviceId: 0x15bf, deviceString: 'AMD Radeon 780M' }])) });
    expect(info).toEqual({ platform: 'win32', arch: 'x64', ramBytes: 16 * 1024 ** 3, cpuCores: 12, gpus: [{ vendorId: 0x1002, deviceId: 0x15bf, name: 'AMD Radeon 780M' }] });
    expect(chooseBackend(info, 'win32', 'x64')).toBe('vulkan');
  });

  it('a graphics process that fails or never answers costs a short wait and gives no cards', async () => {
    expect((await readHardwareInfo({ ...probes, gpuInfo: () => Promise.reject(new Error('gone')) })).gpus).toEqual([]);
    const started = Date.now();
    expect((await readHardwareInfo({ ...probes, gpuInfo: () => new Promise(() => undefined) })).gpus).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('memory that cannot be read is zero, not a throw', async () => {
    const info = await readHardwareInfo({
      ...probes,
      gpuInfo: () => Promise.resolve(report([])),
      totalMemory: () => {
        throw new Error('no');
      },
    });
    expect(info.ramBytes).toBe(0);
    expect(info.cpuCores).toBe(0);
  });

  it('with no probes given it asks Electron, and survives Electron having no answer', async () => {
    const info = await readHardwareInfo();
    expect(info.gpus).toEqual([]);
    expect(info.ramBytes).toBeGreaterThan(0);
  });
});
