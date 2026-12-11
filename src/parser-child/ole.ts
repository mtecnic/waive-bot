import type { Budget } from './budget';
import { ParseFailure } from './budget';

/**
 * A reader for the OLE compound file: the container of Office files written
 * before 2007 (.doc, .xls, .ppt). It is a small file system in one file:
 * fixed-size sectors, a table saying which sector follows which, and a
 * directory of named streams. Only what text extraction needs is here: the
 * directory is listed and a stream can be read whole.
 *
 * Everything in the file is a claim. Every sector number is checked against
 * the size of the file, every chain of sectors is followed for at most as
 * many steps as the file has sectors (so a loop ends), and a stream that
 * says it is larger than the file is refused.
 */

export const OLE_MAGIC: readonly number[] = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

export interface OleEntry {
  /** The entry's own name, as stored. */
  name: string;
  /** The names from the top of the file down to this entry, joined with "/". */
  path: string;
  kind: 'storage' | 'stream';
  size: number;
  /** First sector of the stream's data. */
  start: number;
}

export interface OleFile {
  entries: readonly OleEntry[];
  /** A stream by its path, without regard to case (the format compares names that way). */
  find(path: string): OleEntry | undefined;
  /** The whole stream. Refused with 'too-large' when it holds more than `maxBytes`. */
  read(entry: OleEntry, maxBytes: number): Uint8Array;
}

const END_OF_CHAIN = 0xfffffffe;
const FREE = 0xffffffff;
const MAX_REGULAR = 0xfffffffa;
const NO_STREAM = 0xffffffff;
const MAX_DIRECTORY_ENTRIES = 16_384;
const MAX_DEPTH = 32;

const DAMAGED = 'This file is damaged or is not a real Office document, so it could not be read.';

function damaged(): ParseFailure {
  return new ParseFailure('malformed', DAMAGED);
}

export function looksLikeOle(bytes: Uint8Array): boolean {
  if (bytes.length < 512) return false;
  for (let i = 0; i < OLE_MAGIC.length; i += 1) if (bytes[i] !== OLE_MAGIC[i]) return false;
  return true;
}

export function openOle(bytes: Uint8Array, budget: Budget): OleFile {
  if (!looksLikeOle(bytes)) throw damaged();
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sectorShift = data.getUint16(30, true);
  const miniShift = data.getUint16(32, true);
  if ((sectorShift !== 9 && sectorShift !== 12) || miniShift !== 6) throw damaged();
  const sectorSize = 1 << sectorShift;
  const miniSize = 1 << miniShift;
  // The header takes the place of one sector whatever the sector size is.
  const sectorCount = Math.floor((bytes.length - sectorSize) / sectorSize);
  if (sectorCount < 1) throw damaged();
  const sectorAt = (sector: number): number => {
    if (!Number.isInteger(sector) || sector < 0 || sector >= sectorCount) throw damaged();
    return (sector + 1) * sectorSize;
  };
  const perSector = sectorSize / 4;

  // The list of sectors that hold the allocation table: 109 in the header, more in a chain of their own.
  const fatSectors: number[] = [];
  for (let i = 0; i < 109; i += 1) {
    const sector = data.getUint32(76 + i * 4, true);
    if (sector <= MAX_REGULAR) fatSectors.push(sector);
  }
  let difat = data.getUint32(68, true);
  for (let hops = 0; difat <= MAX_REGULAR; hops += 1) {
    if (hops > sectorCount) throw damaged();
    const base = sectorAt(difat);
    for (let i = 0; i < perSector - 1; i += 1) {
      const sector = data.getUint32(base + i * 4, true);
      if (sector <= MAX_REGULAR) fatSectors.push(sector);
    }
    difat = data.getUint32(base + (perSector - 1) * 4, true);
    budget.check();
  }
  if (fatSectors.length > sectorCount) throw damaged();
  const fatBases = fatSectors.map(sectorAt);
  const next = (sector: number): number => {
    const base = fatBases[Math.floor(sector / perSector)];
    if (base === undefined) throw damaged();
    return data.getUint32(base + (sector % perSector) * 4, true);
  };

  /** The sectors of one chain, in order. Ends on a loop or on a sector outside the file. */
  const chain = (start: number, maxSectors: number): number[] => {
    const out: number[] = [];
    let sector = start;
    while (sector !== END_OF_CHAIN) {
      if (sector > MAX_REGULAR || sector === FREE || out.length >= maxSectors) throw damaged();
      sectorAt(sector);
      out.push(sector);
      sector = next(sector);
      if (out.length % 4096 === 0) budget.check();
    }
    return out;
  };

  const readChain = (start: number, size: number): Uint8Array => {
    const need = Math.ceil(size / sectorSize);
    const sectors = need === 0 ? [] : chain(start, sectorCount);
    if (sectors.length < need) throw damaged();
    const out = new Uint8Array(size);
    for (let i = 0; i < need; i += 1) {
      const from = sectorAt(sectors[i] ?? -1);
      out.set(bytes.subarray(from, Math.min(from + sectorSize, from + size - i * sectorSize)), i * sectorSize);
    }
    return out;
  };

  // The directory: 128-byte entries in a chain of sectors.
  const directory = chain(data.getUint32(48, true), sectorCount);
  const perDirSector = sectorSize / 128;
  if (directory.length * perDirSector > MAX_DIRECTORY_ENTRIES) throw new ParseFailure('too-large', 'This file holds more parts than are read from one file.');
  interface RawEntry {
    name: string;
    type: number;
    left: number;
    right: number;
    child: number;
    start: number;
    size: number;
  }
  const raw: RawEntry[] = [];
  const utf16 = new TextDecoder('utf-16le');
  for (const sector of directory) {
    const base = sectorAt(sector);
    for (let i = 0; i < perDirSector; i += 1) {
      const at = base + i * 128;
      const nameBytes = Math.min(64, data.getUint16(at + 64, true));
      const sizeLow = data.getUint32(at + 120, true);
      // Files with 512-byte sectors may leave rubbish in the upper half of the size; they cannot hold 4 GB anyway.
      const sizeHigh = sectorShift === 12 ? data.getUint32(at + 124, true) : 0;
      raw.push({
        name: nameBytes >= 2 ? utf16.decode(bytes.subarray(at, at + nameBytes - 2)) : '',
        type: data.getUint8(at + 66),
        left: data.getUint32(at + 68, true),
        right: data.getUint32(at + 72, true),
        child: data.getUint32(at + 76, true),
        start: data.getUint32(at + 116, true),
        size: sizeHigh !== 0 ? Number.MAX_SAFE_INTEGER : sizeLow,
      });
    }
  }
  const root = raw[0];
  if (root === undefined || root.type !== 5) throw damaged();

  // Names are found by walking the tree from the root, so an entry nothing points to does not exist.
  const entries: OleEntry[] = [];
  const seen = new Set<number>();
  const walk = (index: number, prefix: string, depth: number): void => {
    const stack: number[] = [index];
    while (stack.length > 0) {
      const at = stack.pop() ?? NO_STREAM;
      if (at === NO_STREAM) continue;
      const entry = raw[at];
      if (entry === undefined || seen.has(at)) throw damaged();
      seen.add(at);
      stack.push(entry.left, entry.right);
      if (entry.type !== 1 && entry.type !== 2) continue;
      const path = `${prefix}${entry.name}`;
      entries.push({ name: entry.name, path, kind: entry.type === 1 ? 'storage' : 'stream', size: entry.type === 2 ? entry.size : 0, start: entry.start });
      if (entry.type === 1 && depth < MAX_DEPTH) walk(entry.child, `${path}/`, depth + 1);
    }
  };
  walk(root.child, '', 0);

  // Streams under the cut-off (4,096 bytes) live in 64-byte sectors inside one stream that belongs to the root entry.
  const cutoff = data.getUint32(56, true);
  let mini: { stream: Uint8Array; next: (sector: number) => number } | undefined;
  const miniStream = (): { stream: Uint8Array; next: (sector: number) => number } => {
    if (mini !== undefined) return mini;
    if (root.size > bytes.length) throw damaged();
    const stream = readChain(root.start, root.size);
    const table = chain(data.getUint32(60, true), sectorCount).map(sectorAt);
    mini = {
      stream,
      next: (sector) => {
        const base = table[Math.floor(sector / perSector)];
        if (base === undefined) throw damaged();
        return data.getUint32(base + (sector % perSector) * 4, true);
      },
    };
    return mini;
  };

  const byPath = new Map<string, OleEntry>();
  for (const entry of entries) if (!byPath.has(entry.path.toLowerCase())) byPath.set(entry.path.toLowerCase(), entry);

  return {
    entries,
    find: (path) => {
      const entry = byPath.get(path.toLowerCase());
      return entry !== undefined && entry.kind === 'stream' ? entry : undefined;
    },
    read(entry, maxBytes): Uint8Array {
      if (entry.kind !== 'stream') throw damaged();
      // A stream cannot be larger than the file it is in.
      if (entry.size > bytes.length) throw damaged();
      if (entry.size > maxBytes) throw new ParseFailure('too-large', 'This file holds more than can be read from one file.');
      budget.check();
      if (entry.size >= cutoff) return readChain(entry.start, entry.size);
      const { stream, next: nextMini } = miniStream();
      const out = new Uint8Array(entry.size);
      const limit = Math.ceil(stream.length / miniSize);
      let sector = entry.start;
      for (let done = 0, steps = 0; done < entry.size; done += miniSize, steps += 1) {
        if (sector > MAX_REGULAR || steps > limit) throw damaged();
        const from = sector * miniSize;
        if (from + Math.min(miniSize, entry.size - done) > stream.length) throw damaged();
        out.set(stream.subarray(from, from + Math.min(miniSize, entry.size - done)), done);
        sector = nextMini(sector);
      }
      return out;
    },
  };
}

/** A view over one stream that refuses to read past its end. */
export class StreamView {
  readonly view: DataView;
  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  get length(): number {
    return this.bytes.length;
  }
  private need(at: number, size: number): void {
    if (!Number.isInteger(at) || at < 0 || at + size > this.bytes.length) throw damaged();
  }
  u8(at: number): number {
    this.need(at, 1);
    return this.view.getUint8(at);
  }
  u16(at: number): number {
    this.need(at, 2);
    return this.view.getUint16(at, true);
  }
  u32(at: number): number {
    this.need(at, 4);
    return this.view.getUint32(at, true);
  }
  f64(at: number): number {
    this.need(at, 8);
    return this.view.getFloat64(at, true);
  }
  slice(at: number, size: number): Uint8Array {
    this.need(at, size);
    return this.bytes.subarray(at, at + size);
  }
}

export const LEGACY_ENCRYPTED_MESSAGE = 'This document is protected with a password, so it could not be read.';
export const LEGACY_DAMAGED_MESSAGE = DAMAGED;
