/**
 * Width, height and type of a picture, read from the first bytes of the
 * file. Nothing here decodes pixel data: decoding a stranger's picture is
 * done only inside the image worker's sandboxed page. These few fields are
 * enough to refuse an oversized picture before any decoder sees it, and to
 * let an already small one through with no decoding at all.
 */

export type ImageType = 'png' | 'jpeg' | 'webp' | 'gif';

export interface ImageHeader {
  type: ImageType;
  width: number;
  height: number;
}

/**
 * The limits of the earlier project: a picture is sent at
 * most 1,568 pixels on its long side and 3.5 MB. Past the hard caps a
 * picture is not even handed to the worker: a few kilobytes can claim a
 * billion pixels, and the decoder would try to allocate them.
 */
export const PASS_MAX_EDGE = 1568;
export const PASS_MAX_BYTES = Math.floor(3.5 * 1024 * 1024);
export const HARD_MAX_PIXELS = 50_000_000;
export const HARD_MAX_BYTES = 10 * 1024 * 1024;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startsWith(bytes: Uint8Array, at: number, expected: readonly number[]): boolean {
  if (bytes.length < at + expected.length) return false;
  return expected.every((value, i) => bytes[at + i] === value);
}

function ascii(text: string): number[] {
  return Array.from(text, (ch) => ch.charCodeAt(0));
}

function u8(bytes: Uint8Array, at: number): number {
  return bytes[at] ?? 0;
}

function be16(bytes: Uint8Array, at: number): number {
  return (u8(bytes, at) << 8) | u8(bytes, at + 1);
}

function le16(bytes: Uint8Array, at: number): number {
  return u8(bytes, at) | (u8(bytes, at + 1) << 8);
}

function le24(bytes: Uint8Array, at: number): number {
  return u8(bytes, at) | (u8(bytes, at + 1) << 8) | (u8(bytes, at + 2) << 16);
}

function be32(bytes: Uint8Array, at: number): number {
  return u8(bytes, at) * 0x1000000 + ((u8(bytes, at + 1) << 16) | (u8(bytes, at + 2) << 8) | u8(bytes, at + 3));
}

function png(bytes: Uint8Array): ImageHeader | null {
  // The header chunk must come first: length 13, type IHDR, then width and height.
  if (!startsWith(bytes, 0, PNG_SIGNATURE) || !startsWith(bytes, 12, ascii('IHDR')) || bytes.length < 24) return null;
  return { type: 'png', width: be32(bytes, 16), height: be32(bytes, 20) };
}

function gif(bytes: Uint8Array): ImageHeader | null {
  if ((!startsWith(bytes, 0, ascii('GIF87a')) && !startsWith(bytes, 0, ascii('GIF89a'))) || bytes.length < 10) return null;
  return { type: 'gif', width: le16(bytes, 6), height: le16(bytes, 8) };
}

function jpeg(bytes: Uint8Array): ImageHeader | null {
  if (!startsWith(bytes, 0, [0xff, 0xd8])) return null;
  let at = 2;
  // Segments until the frame header. Bounded by the file: a segment whose length runs past the end ends the search.
  while (at + 4 <= bytes.length) {
    if (u8(bytes, at) !== 0xff) return null;
    const marker = u8(bytes, at + 1);
    if (marker === 0xff) {
      at += 1; // fill byte
      continue;
    }
    // Markers that stand alone, with no length after them.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // end of image, or pixel data, before any frame header
    const length = be16(bytes, at + 2);
    if (length < 2) return null;
    // SOF0..SOF15 hold the size; C4, C8 and CC share the range but are tables, not frame headers.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 9 > bytes.length) return null;
      return { type: 'jpeg', height: be16(bytes, at + 5), width: be16(bytes, at + 7) };
    }
    at += 2 + length;
  }
  return null;
}

function webp(bytes: Uint8Array): ImageHeader | null {
  if (!startsWith(bytes, 0, ascii('RIFF')) || !startsWith(bytes, 8, ascii('WEBP')) || bytes.length < 30) return null;
  if (startsWith(bytes, 12, ascii('VP8X'))) {
    // Extended form: the canvas size, each stored minus one in 24 bits.
    return { type: 'webp', width: le24(bytes, 24) + 1, height: le24(bytes, 27) + 1 };
  }
  if (startsWith(bytes, 12, ascii('VP8L'))) {
    if (u8(bytes, 20) !== 0x2f) return null;
    const bits = u8(bytes, 21) | (u8(bytes, 22) << 8) | (u8(bytes, 23) << 16) | (u8(bytes, 24) * 0x1000000);
    return { type: 'webp', width: (bits & 0x3fff) + 1, height: (Math.floor(bits / 0x4000) & 0x3fff) + 1 };
  }
  if (startsWith(bytes, 12, ascii('VP8 '))) {
    if (!startsWith(bytes, 23, [0x9d, 0x01, 0x2a])) return null;
    return { type: 'webp', width: le16(bytes, 26) & 0x3fff, height: le16(bytes, 28) & 0x3fff };
  }
  return null;
}

/** The header of a PNG, JPEG, WebP or GIF, or null when the bytes are none of them or claim no size. */
export function readImageHeader(bytes: Uint8Array): ImageHeader | null {
  const header = png(bytes) ?? jpeg(bytes) ?? gif(bytes) ?? webp(bytes);
  if (header === null || header.width < 1 || header.height < 1) return null;
  return header;
}

export type ImagePlan =
  /** Small enough already: sent as it is, never decoded. */
  | { action: 'pass'; header: ImageHeader; mediaType: 'image/png' | 'image/jpeg' | 'image/webp' }
  /** Must be scaled down or re-encoded by the image worker. */
  | { action: 'scale'; header: ImageHeader }
  | { action: 'refuse'; reason: 'not-an-image' | 'too-large' | 'too-many-pixels' };

const PASS_TYPES = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' } as const;

/**
 * What to do with a picture, from its header and size alone.
 *
 * A GIF is never passed through: models are sent PNG, JPEG or WebP only, so
 * its first frame is re-encoded by the worker.
 */
export function planImage(bytes: Uint8Array, opts: { maxEdge: number; maxBytes: number }): ImagePlan {
  if (bytes.byteLength > HARD_MAX_BYTES) return { action: 'refuse', reason: 'too-large' };
  const header = readImageHeader(bytes);
  if (header === null) return { action: 'refuse', reason: 'not-an-image' };
  if (header.width * header.height > HARD_MAX_PIXELS) return { action: 'refuse', reason: 'too-many-pixels' };
  const edge = Math.min(opts.maxEdge, PASS_MAX_EDGE);
  const size = Math.min(opts.maxBytes, PASS_MAX_BYTES);
  if (header.type !== 'gif' && Math.max(header.width, header.height) <= edge && bytes.byteLength <= size) {
    return { action: 'pass', header, mediaType: PASS_TYPES[header.type] };
  }
  return { action: 'scale', header };
}
