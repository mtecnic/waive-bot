import { crc32, deflateSync } from 'node:zlib';

/**
 * A minimal PNG writer: 8-bit grey, RGB or RGBA pixels in, a valid PNG out.
 * It exists so a picture decoded from a PDF can leave the parser as an
 * ordinary image without a graphics library in this process.
 */

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** `channels`: 1 grey, 3 RGB, 4 RGBA. Returns null when the numbers do not describe the pixel data. */
export function encodePng(pixels: Uint8Array | Uint8ClampedArray, width: number, height: number, channels: number): Uint8Array | null {
  const colorType = channels === 1 ? 0 : channels === 3 ? 2 : channels === 4 ? 6 : -1;
  if (colorType < 0 || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) return null;
  const stride = width * channels;
  if (pixels.length < stride * height) return null;
  // Each row is preceded by its filter type; 0 (none) keeps this writer trivially correct.
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  header[9] = colorType;
  const parts = [Uint8Array.from(SIGNATURE), chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 3 })), chunk('IEND', new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
