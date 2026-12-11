import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import * as hostRetry from '../../src/agent-host/fsRetry';
import { isBusyError, removeWithRetry, REMOVE_WAITS_MS, renameWithRetry, RENAME_WAITS_MS, writeFileAtomic } from '../../src/main/fsRetry';
import { createFsRetry } from '../../src/shared/fsRetry';
import { makeTempDir, removeTempDir } from '../fixtures/platform';

const failing = (code: string): Error => Object.assign(new Error(code), { code });

/** A file call that fails with `code` the first `times` times. */
function flaky(code: string, times: number): { call: () => Promise<void>; calls: () => number; waits: number[]; wait: (ms: number) => Promise<void> } {
  let calls = 0;
  const waits: number[] = [];
  return {
    call: async () => {
      calls += 1;
      if (calls <= times) throw failing(code);
    },
    calls: () => calls,
    waits,
    wait: async (ms) => void waits.push(ms),
  };
}

describe('removeWithRetry and renameWithRetry', () => {
  it('a removal refused with EBUSY N times goes through on the next try, having waited between tries', async () => {
    for (const code of ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']) {
      const f = flaky(code, 4);
      await removeWithRetry('/x', { removeTree: f.call, wait: f.wait });
      expect(f.calls()).toBe(5);
      expect(f.waits).toEqual(REMOVE_WAITS_MS.slice(0, 4));
    }
  });

  it('gives up after the last wait and throws what the system said', async () => {
    const f = flaky('EBUSY', Number.POSITIVE_INFINITY);
    await expect(removeWithRetry('/x', { removeTree: f.call, wait: f.wait })).rejects.toMatchObject({ code: 'EBUSY' });
    expect(f.calls()).toBe(REMOVE_WAITS_MS.length + 1);
    expect(f.waits).toEqual([...REMOVE_WAITS_MS]);
  });

  it('an error that waiting cannot cure is thrown at once', async () => {
    const f = flaky('ENOSPC', 1);
    await expect(removeWithRetry('/x', { removeTree: f.call, wait: f.wait })).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(f.calls()).toBe(1);
    expect(f.waits).toEqual([]);
    expect(isBusyError(new Error('plain'))).toBe(false);
    expect(isBusyError(null)).toBe(false);
  });

  it('a rename onto a file somebody holds for a moment is tried again the same way', async () => {
    const f = flaky('EPERM', 2);
    await renameWithRetry('/a', '/b', { rename: f.call, wait: f.wait });
    expect(f.calls()).toBe(3);
    expect(f.waits).toEqual(RENAME_WAITS_MS.slice(0, 2));
    const never = flaky('EBUSY', Number.POSITIVE_INFINITY);
    await expect(renameWithRetry('/a', '/b', { rename: never.call, wait: never.wait })).rejects.toMatchObject({ code: 'EBUSY' });
    expect(never.calls()).toBe(RENAME_WAITS_MS.length + 1);
  });
});

describe('writeFileAtomic', () => {
  /** A made-up disk: files by path, and a rename that fails `failures` times with `code` before it works. */
  function fakeDisk(code: string, failures: number) {
    const files = new Map<string, string>();
    const log: string[] = [];
    const waits: number[] = [];
    let left = failures;
    const ops = {
      writeFile: async (path: string, data: string | Uint8Array, options: { mode?: number }) => {
        log.push(`write ${path}${options.mode !== undefined ? ` mode ${options.mode.toString(8)}` : ''}`);
        files.set(path, typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
      },
      rename: async (from: string, to: string) => {
        log.push(`rename ${from} -> ${to}`);
        if (left > 0) {
          left -= 1;
          throw failing(code);
        }
        files.set(to, files.get(from) ?? '');
        files.delete(from);
      },
      removeTree: async (path: string) => {
        log.push(`remove ${path}`);
        files.delete(path);
      },
      wait: async (ms: number) => void waits.push(ms),
      token: () => 'tok',
    };
    return { files, log, waits, ops };
  }

  it('writes a draft beside the file and renames it over the file, in that order', async () => {
    const disk = fakeDisk('EPERM', 0);
    disk.files.set('/data/state.json', 'old');
    await writeFileAtomic('/data/state.json', 'new', { mode: 0o600, ops: disk.ops });
    expect(disk.log).toEqual(['write /data/state.json.tok.tmp mode 600', 'rename /data/state.json.tok.tmp -> /data/state.json']);
    expect([...disk.files]).toEqual([['/data/state.json', 'new']]);
  });

  it('a rename refused N times because the file is held goes through on the next try, with a wait before each', async () => {
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      for (let n = 1; n <= RENAME_WAITS_MS.length; n += 1) {
        const disk = fakeDisk(code, n);
        disk.files.set('/f', 'old');
        await writeFileAtomic('/f', 'new', { ops: disk.ops });
        expect(disk.files.get('/f'), `${code} x${n}`).toBe('new');
        expect(disk.waits).toEqual(RENAME_WAITS_MS.slice(0, n));
        expect(disk.log.filter((line) => line.startsWith('rename'))).toHaveLength(n + 1);
        // One draft, written once, and nothing left behind.
        expect(disk.log.filter((line) => line.startsWith('write'))).toHaveLength(1);
        expect([...disk.files.keys()]).toEqual(['/f']);
      }
    }
  });

  it('when the file stays held, the old content is untouched, the draft is removed and the error is thrown', async () => {
    const disk = fakeDisk('EBUSY', Number.POSITIVE_INFINITY);
    disk.files.set('/f', 'old');
    await expect(writeFileAtomic('/f', 'new', { ops: disk.ops })).rejects.toMatchObject({ code: 'EBUSY' });
    expect([...disk.files]).toEqual([['/f', 'old']]);
    expect(disk.log.at(-1)).toBe('remove /f.tok.tmp');
    expect(disk.waits).toEqual([...RENAME_WAITS_MS]);
  });

  it('does not wait on an error that waiting cannot cure, and removes the draft when the write itself fails', async () => {
    const full = fakeDisk('ENOSPC', 1);
    await expect(writeFileAtomic('/f', 'new', { ops: full.ops })).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(full.waits).toEqual([]);
    const disk = fakeDisk('EPERM', 0);
    await expect(writeFileAtomic('/f', 'new', { ops: { ...disk.ops, writeFile: () => Promise.reject(failing('EIO')) } })).rejects.toMatchObject({ code: 'EIO' });
    expect(disk.log).toEqual(['remove /f.tok.tmp']);
  });

  it('is the same logic in both processes, bound to each one\'s own file calls', async () => {
    const disk = fakeDisk('EPERM', 2);
    await hostRetry.writeFileAtomic('/f', 'new', { ops: disk.ops });
    expect(disk.files.get('/f')).toBe('new');
    expect(disk.waits).toEqual(RENAME_WAITS_MS.slice(0, 2));
    const own = createFsRetry(disk.ops);
    await own.renameWithRetry('/f', '/g');
    expect(disk.files.get('/g')).toBe('new');
  });

  const dir = makeTempDir('wb-atomic-');
  afterAll(() => removeTempDir(dir));

  it('on a real disk: replaces the file, leaves no draft, and uses a different draft name each time', async () => {
    mkdirSync(join(dir, 'a'));
    const file = join(dir, 'a', 'state.json');
    writeFileSync(file, 'old');
    await Promise.all([writeFileAtomic(file, 'one'), hostRetry.writeFileAtomic(file, Buffer.from('two'))]);
    expect(['one', 'two']).toContain(readFileSync(file, 'utf8'));
    expect(readdirSync(join(dir, 'a'))).toEqual(['state.json']);
    await expect(writeFileAtomic(join(dir, 'missing', 'x.json'), 'x')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
