import { constants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/** Reading files that somebody else may be writing to, and looking through folders without following a link. */

const PART = 256 * 1024;
/** Up to this size a file is read in one go, which takes a moment only. */
export const SMALL_BYTES = 8 * 1024 * 1024;
/** How often a file that changed while it was read is read again. */
export const TRIES = 5;

const codeOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | null)?.code;
export const isGone = (err: unknown): boolean => codeOf(err) === 'ENOENT' || codeOf(err) === 'ENOTDIR';

/** Opened for reading, never through a link in the last place. */
export function openPlain(path: string): Promise<FileHandle> {
  // O_NOFOLLOW does not exist on Windows; there the look before (`lstat`) is what keeps links out.
  return open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
}

/** Reads `size` bytes from the start in parts. Stops early at the end of the file. */
export async function pour(file: FileHandle, size: number, put: (data: Uint8Array) => Promise<void>, signal?: AbortSignal): Promise<void> {
  const buffer = Buffer.allocUnsafe(Math.min(PART, Math.max(1, size)));
  let at = 0;
  while (at < size) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - at), at);
    if (bytesRead === 0) return;
    await put(buffer.subarray(0, bytesRead));
    at += bytesRead;
  }
}

/** Whether a file was the same before and after: nobody wrote to it in between. */
export function unchanged(before: { size: number; mtimeMs: number; ino: number }, after: { size: number; mtimeMs: number; ino: number }): boolean {
  return before.size === after.size && before.mtimeMs === after.mtimeMs && before.ino === after.ino;
}

/** How far a file of lines reaches with its last complete one. What follows is a line being written, or half of one from a crash. */
export async function wholeLines(file: FileHandle, size: number): Promise<number> {
  const buffer = Buffer.alloc(64 * 1024);
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - buffer.length);
    const { bytesRead } = await file.read(buffer, 0, end - start, start);
    const at = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (at !== -1) return start + at + 1;
    end = start;
  }
  return 0;
}

export interface Found {
  /** Below the folder, with forward slashes. */
  path: string;
  bytes: number;
}

export interface Walk {
  files: Found[];
  bytes: number;
  /** Below the folder: links, devices and folders that could not be opened. */
  passedOver: string[];
}

/**
 * Every plain file below a folder. Links are not followed and not taken: what they lead to may be anywhere. `skip`
 * names whole paths (on disk) to leave out without a word. A folder that is not there is empty. Throws when there
 * are more than `max` files.
 */
export async function walk(folder: string, options: { max: number; skip?: (abs: string) => boolean; signal?: AbortSignal }): Promise<Walk> {
  const out: Walk = { files: [], bytes: 0, passedOver: [] };
  const open: string[] = [''];
  for (let below = open.pop(); below !== undefined; below = open.pop()) {
    options.signal?.throwIfAborted();
    const abs = below === '' ? folder : join(folder, ...below.split('/'));
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch (err) {
      if (!isGone(err) && below !== '') out.passedOver.push(below);
      else if (!isGone(err)) throw err;
      continue;
    }
    // A fixed order, so that two looks at the same folder read alike.
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const path = below === '' ? entry.name : `${below}/${entry.name}`;
      const whole = join(abs, entry.name);
      if (options.skip?.(whole) === true) continue;
      if (entry.isDirectory()) open.push(path);
      else if (entry.isFile()) {
        const info = await lstat(whole).catch(() => null);
        if (info === null || !info.isFile()) continue;
        if (out.files.length >= options.max) throw new RangeError('too many files');
        out.files.push({ path, bytes: info.size });
        out.bytes += info.size;
      } else out.passedOver.push(path);
    }
  }
  return out;
}
