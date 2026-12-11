import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { describeProcesses, pidsWithCommandLine, readUnlocked } from '../fixtures/platform';
import type { FileReads } from '../fixtures/platform';

/** A file as Windows shows it to a second program: reads that touch a locked byte fail whole, with EBUSY. */
function lockedFile(content: string, locked: [number, number][], opts: { openFails?: boolean } = {}): FileReads & { reads: number; closed: number } {
  const bytes = Buffer.from(content, 'latin1');
  const busy = (): Error => Object.assign(new Error('EBUSY: resource busy or locked, read'), { code: 'EBUSY' });
  const io = {
    reads: 0,
    closed: 0,
    size: () => bytes.length,
    open: () => {
      if (opts.openFails === true) throw busy();
      return 7;
    },
    read: (_fd: number, into: Uint8Array, offset: number, length: number, position: number) => {
      io.reads += 1;
      const end = Math.min(position + length, bytes.length);
      if (locked.some(([from, to]) => position < to && end > from)) throw busy();
      bytes.copy(into, offset, position, end);
      return end - position;
    },
    close: () => {
      io.closed += 1;
    },
  };
  return io;
}

describe('readUnlocked', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wb-read-unlocked-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads a real file byte for byte, and an empty one as nothing', () => {
    writeFileSync(join(dir, 'a.bin'), Buffer.from([0x41, 0xff, 0x00, 0x0a, 0x42]));
    writeFileSync(join(dir, 'empty'), '');
    expect(readUnlocked(join(dir, 'a.bin'))).toBe('A\u00ff\u0000\nB');
    expect(readUnlocked(join(dir, 'empty'))).toBe('');
  });

  it('with bytes locked by another program (Windows) returns everything except exactly those bytes', () => {
    const content = `${'x'.repeat(120)}LOCKED!!${'y'.repeat(500)}the-secret-is-here${'z'.repeat(3000)}`;
    const io = lockedFile(content, [[120, 128]]);
    const text = readUnlocked('C:\\profile\\mail\\cache.sqlite-shm', io);
    expect(text).toBe(`${'x'.repeat(120)}\n${'y'.repeat(500)}the-secret-is-here${'z'.repeat(3000)}`);
    expect(io.closed).toBe(1);
    // Halving, not byte by byte through the whole file.
    expect(io.reads).toBeLessThan(200);
  });

  it('a file locked from end to end gives nothing; an empty file is never opened; a file with content that cannot be opened is an error that names it', () => {
    expect(readUnlocked('LOCK', lockedFile('abcdefgh', [[0, 8]]))).toBe('');
    expect(readUnlocked('lockfile', lockedFile('', [], { openFails: true }))).toBe('');
    expect(() => readUnlocked('C:\\profile\\held.db', lockedFile('content', [], { openFails: true }))).toThrow(/held\.db holds 7 bytes/);
  });

  it('passes on any failure that is not a lock, and still closes the file', () => {
    const io = lockedFile('abc', []);
    io.read = () => {
      throw Object.assign(new Error('EIO'), { code: 'EIO' });
    };
    expect(() => readUnlocked('x', io)).toThrow('EIO');
    expect(io.closed).toBe(1);
  });
});

describe('pidsWithCommandLine', () => {
  it('finds nothing for a text no command line holds, and never this process', () => {
    expect(pidsWithCommandLine(`no-such-command-line-${String(Date.now())}-${String(process.pid)}`)).toEqual([]);
    expect(pidsWithCommandLine(process.argv[1] ?? 'vitest')).not.toContain(process.pid);
  });
});

describe('describeProcesses', () => {
  it('names a running process with its parent, leaves out one that is not there, and says so when there is nothing to describe', () => {
    const lines = describeProcesses([process.pid]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`pid ${String(process.pid)} parent ${String(process.ppid)} `);
    expect(describeProcesses([])).toEqual(['(none found on a second look)']);
    // A number no process has: nothing is listed for it (on Linux `ps` ends with an error, which is said instead).
    expect(describeProcesses([2 ** 22 - 3]).join('\n')).not.toContain('parent');
  });
});
