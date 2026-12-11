import { crc32, inflateRawSync } from 'node:zlib';
import type { Budget } from './budget';
import { ParseFailure } from './budget';

/**
 * A ZIP reader that trusts nothing in the file. It reads the directory at
 * the end of the archive (never the first bytes: the first entry of a
 * document can be anything), and inflates one named entry at a time under
 * hard size limits. It never opens an archive found inside an archive.
 */

export interface ZipEntry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  encrypted: boolean;
  localOffset: number;
}

export interface ZipArchive {
  entries: ZipEntry[];
  find(name: string): ZipEntry | undefined;
  /** The inflated bytes of one entry. `maxBytes` is the caller's own cap for that kind of part. */
  read(entry: ZipEntry, maxBytes: number): Uint8Array;
}

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const EOCD_MIN = 22;
const MAX_COMMENT = 0xffff;
/** Below this size a high ratio is ordinary (a small sheet of repeated cells) and harmless. */
const RATIO_FLOOR_BYTES = 1024 * 1024;

const BOMB_MESSAGE = 'This file unpacks to far more than its size (a "decompression bomb"), so it was not opened.';
const BROKEN_MESSAGE = 'This file is damaged or not what it claims to be, so it could not be read.';

const bomb = (): ParseFailure => new ParseFailure('bomb', BOMB_MESSAGE);
const broken = (): ParseFailure => new ParseFailure('malformed', BROKEN_MESSAGE);

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** True when the bytes begin like a ZIP file or an empty one. */
export function looksLikeZip(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const sig = view(bytes).getUint32(0, true);
  return sig === LOCAL_SIG || sig === EOCD_SIG;
}

function findEocd(bytes: Uint8Array): number {
  const data = view(bytes);
  const lowest = Math.max(0, bytes.length - EOCD_MIN - MAX_COMMENT);
  for (let at = bytes.length - EOCD_MIN; at >= lowest; at -= 1) {
    if (data.getUint32(at, true) !== EOCD_SIG) continue;
    // A real record's comment runs exactly to the end of the file.
    if (at + EOCD_MIN + data.getUint16(at + 20, true) === bytes.length) return at;
  }
  return -1;
}

const latin1 = new TextDecoder('latin1');
const utf8 = new TextDecoder('utf-8');

/**
 * Opens the directory. Throws 'malformed' for a broken archive, 'encrypted'
 * for one with protected entries, 'unsupported' for zip64 and multi-disk
 * archives, and 'bomb' when the directory itself promises too much.
 */
export function openZip(bytes: Uint8Array, budget: Budget): ZipArchive {
  const limits = budget.limits;
  const eocd = findEocd(bytes);
  if (eocd < 0) throw broken();
  const data = view(bytes);
  if (eocd >= 20 && data.getUint32(eocd - 20, true) === ZIP64_LOCATOR_SIG) {
    throw new ParseFailure('unsupported', 'This file uses a very large archive layout (zip64) that is not read.');
  }
  const disk = data.getUint16(eocd + 4, true);
  const directoryDisk = data.getUint16(eocd + 6, true);
  const countHere = data.getUint16(eocd + 8, true);
  const count = data.getUint16(eocd + 10, true);
  const directorySize = data.getUint32(eocd + 12, true);
  const directoryOffset = data.getUint32(eocd + 16, true);
  if (disk !== 0 || directoryDisk !== 0 || countHere !== count) {
    throw new ParseFailure('unsupported', 'This file is one part of an archive split over several files, which is not read.');
  }
  if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new ParseFailure('unsupported', 'This file uses a very large archive layout (zip64) that is not read.');
  }
  if (count > limits.maxZipEntries) throw bomb();
  if (directoryOffset + directorySize > eocd) throw broken();

  const entries: ZipEntry[] = [];
  const offsets = new Set<number>();
  let total = 0;
  let at = directoryOffset;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > eocd || data.getUint32(at, true) !== CENTRAL_SIG) throw broken();
    const flags = data.getUint16(at + 8, true);
    const method = data.getUint16(at + 10, true);
    const crc = data.getUint32(at + 16, true);
    const compressedSize = data.getUint32(at + 20, true);
    const size = data.getUint32(at + 24, true);
    const nameLength = data.getUint16(at + 28, true);
    const extraLength = data.getUint16(at + 30, true);
    const commentLength = data.getUint16(at + 32, true);
    const localOffset = data.getUint32(at + 42, true);
    const nameEnd = at + 46 + nameLength;
    if (nameEnd + extraLength + commentLength > eocd) throw broken();
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      throw new ParseFailure('unsupported', 'This file uses a very large archive layout (zip64) that is not read.');
    }
    const rawName = bytes.subarray(at + 46, nameEnd);
    const name = (flags & 0x0800) !== 0 ? utf8.decode(rawName) : latin1.decode(rawName);
    // Two names for the same stored bytes is how a small file is made to unpack many times over.
    if (!name.endsWith('/')) {
      if (offsets.has(localOffset)) throw bomb();
      offsets.add(localOffset);
    }
    total += size;
    if (total > limits.maxInflatedBytes) throw bomb();
    if (size > RATIO_FLOOR_BYTES && size > Math.max(1, compressedSize) * limits.maxCompressionRatio) throw bomb();
    // Method 99 is the AES scheme; bit 0 is the classic password scheme.
    entries.push({ name, method, crc, compressedSize, size, encrypted: (flags & 0x0001) !== 0 || method === 99, localOffset });
    at = nameEnd + extraLength + commentLength;
    if ((i & 0xff) === 0xff) budget.check();
  }
  if (total > RATIO_FLOOR_BYTES && total > bytes.length * limits.maxCompressionRatio) throw bomb();

  const byName = new Map<string, ZipEntry>();
  for (const entry of entries) if (!byName.has(entry.name)) byName.set(entry.name, entry);
  let inflated = 0;

  return {
    entries,
    find: (name) => byName.get(name),
    read(entry, maxBytes): Uint8Array {
      budget.check();
      if (entry.encrypted) throw new ParseFailure('encrypted', 'This file is protected with a password, so it could not be read.');
      if (entry.method !== 0 && entry.method !== 8) throw new ParseFailure('unsupported', 'This file is packed in a way that is not read.');
      if (entry.size > maxBytes) throw new ParseFailure('too-large', 'One part of this file is larger than can be read.');
      const local = entry.localOffset;
      if (local + 30 > bytes.length || data.getUint32(local, true) !== LOCAL_SIG) throw broken();
      const start = local + 30 + data.getUint16(local + 26, true) + data.getUint16(local + 28, true);
      const end = start + entry.compressedSize;
      if (end > bytes.length) throw broken();
      const packed = bytes.subarray(start, end);
      inflated += entry.size;
      if (inflated > limits.maxInflatedBytes) throw bomb();
      if (entry.method === 0) {
        if (entry.compressedSize !== entry.size || crc32(packed) !== entry.crc) throw broken();
        return packed;
      }
      let out: Uint8Array;
      try {
        // The directory's size is a promise by the file. zlib is told to stop at it, so an entry that
        // inflates to more than it declared is cut off there instead of filling memory.
        out = inflateRawSync(packed, { maxOutputLength: Math.max(1, entry.size) });
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        if (code === 'ERR_BUFFER_TOO_LARGE') throw bomb();
        throw broken();
      }
      // The checksum is what tells a damaged part from a whole one; without it garbage can inflate "successfully".
      if (out.length !== entry.size || crc32(out) !== entry.crc) throw broken();
      return out;
    },
  };
}
