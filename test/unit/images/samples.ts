// Hand-built picture headers. Nothing here is a real picture: the code under
// test reads only the first bytes and never decodes.

const be32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const be16 = (n: number): number[] => [(n >>> 8) & 255, n & 255];
const le16 = (n: number): number[] => [n & 255, (n >>> 8) & 255];
const le24 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255];
const ascii = (text: string): number[] => Array.from(text, (ch) => ch.charCodeAt(0));

function padded(head: number[], total: number): Uint8Array {
  const out = new Uint8Array(Math.max(total, head.length));
  out.set(head);
  return out;
}

export function pngBytes(width: number, height: number, total = 64): Uint8Array {
  return padded([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...be32(13), ...ascii('IHDR'), ...be32(width), ...be32(height), 8, 6, 0, 0, 0], total);
}

export function jpegBytes(width: number, height: number, total = 64, sof = 0xc0): Uint8Array {
  return padded(
    [
      0xff, 0xd8,
      // An application segment and a table first, as real files have: the size is not at a fixed place.
      0xff, 0xe0, ...be16(16), ...ascii('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0,
      0xff, 0xc4, ...be16(4), 0, 0,
      0xff, sof, ...be16(17), 8, ...be16(height), ...be16(width), 3,
    ],
    total,
  );
}

export function gifBytes(width: number, height: number, total = 64): Uint8Array {
  return padded([...ascii('GIF89a'), ...le16(width), ...le16(height)], total);
}

export function webpLossyBytes(width: number, height: number, total = 64): Uint8Array {
  return padded([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), ...ascii('VP8 '), 0, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(width), ...le16(height)], total);
}

export function webpLosslessBytes(width: number, height: number, total = 64): Uint8Array {
  const bits = (width - 1) | ((height - 1) << 14);
  return padded([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), ...ascii('VP8L'), 0, 0, 0, 0, 0x2f, bits & 255, (bits >>> 8) & 255, (bits >>> 16) & 255, (bits >>> 24) & 255], total);
}

export function webpExtendedBytes(width: number, height: number, total = 64): Uint8Array {
  return padded([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), ...ascii('VP8X'), 10, 0, 0, 0, 0, 0, 0, 0, ...le24(width - 1), ...le24(height - 1)], total);
}
