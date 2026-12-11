import { describe, expect, it } from 'vitest';
import { HARD_MAX_BYTES, PASS_MAX_BYTES, PASS_MAX_EDGE, planImage, readImageHeader } from '../../../src/main/images/imageHeader';
import { hasTransparency, JPEG_QUALITIES, nextSmallerEdge, scaledSize } from '../../../src/renderer/src/imageWorker/scale';
import { gifBytes, jpegBytes, pngBytes, webpExtendedBytes, webpLosslessBytes, webpLossyBytes } from './samples';

const LIMITS = { maxEdge: 1568, maxBytes: 4 * 1024 * 1024 };

describe('readImageHeader (P-101, P-314): size and type from the first bytes, nothing decoded', () => {
  it('reads PNG, JPEG, GIF and the three kinds of WebP', () => {
    expect(readImageHeader(pngBytes(630, 138))).toEqual({ type: 'png', width: 630, height: 138 });
    expect(readImageHeader(jpegBytes(4032, 3024))).toEqual({ type: 'jpeg', width: 4032, height: 3024 });
    // A progressive JPEG keeps its size in a different frame marker.
    expect(readImageHeader(jpegBytes(800, 600, 64, 0xc2))).toEqual({ type: 'jpeg', width: 800, height: 600 });
    expect(readImageHeader(gifBytes(320, 200))).toEqual({ type: 'gif', width: 320, height: 200 });
    expect(readImageHeader(webpLossyBytes(1024, 768))).toEqual({ type: 'webp', width: 1024, height: 768 });
    expect(readImageHeader(webpLosslessBytes(1920, 1080))).toEqual({ type: 'webp', width: 1920, height: 1080 });
    expect(readImageHeader(webpExtendedBytes(5000, 4000))).toEqual({ type: 'webp', width: 5000, height: 4000 });
  });

  it('reads a PNG that claims an enormous size without trying to hold it', () => {
    expect(readImageHeader(pngBytes(0x7fffffff, 0x7fffffff))).toEqual({ type: 'png', width: 0x7fffffff, height: 0x7fffffff });
  });

  it('answers null for anything else, and for a file cut short or claiming no size', () => {
    expect(readImageHeader(new Uint8Array(0))).toBeNull();
    expect(readImageHeader(new TextEncoder().encode('%PDF-1.7 not a picture at all, however long it is'))).toBeNull();
    expect(readImageHeader(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'))).toBeNull();
    expect(readImageHeader(pngBytes(10, 10).subarray(0, 20))).toBeNull();
    expect(readImageHeader(pngBytes(0, 10))).toBeNull();
    expect(readImageHeader(gifBytes(0, 0))).toBeNull();
    // A JPEG whose segments run out before any frame header.
    expect(readImageHeader(jpegBytes(10, 10).subarray(0, 24))).toBeNull();
    // A segment length that points past the end must end the search, not loop.
    expect(readImageHeader(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff, 0, 0]))).toBeNull();
    expect(readImageHeader(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2, 0, 0, 0, 0]))).toBeNull();
    const badWebp = webpLossyBytes(10, 10);
    badWebp[23] = 0;
    expect(readImageHeader(badWebp)).toBeNull();
  });
});

describe('planImage: pass through, scale, or refuse', () => {
  it('lets a picture that is already small through with no decoding', () => {
    expect(planImage(pngBytes(1568, 900), LIMITS)).toEqual({ action: 'pass', header: { type: 'png', width: 1568, height: 900 }, mediaType: 'image/png' });
    expect(planImage(jpegBytes(900, 1568), LIMITS)).toMatchObject({ action: 'pass', mediaType: 'image/jpeg' });
    expect(planImage(webpLossyBytes(100, 100), LIMITS)).toMatchObject({ action: 'pass', mediaType: 'image/webp' });
    expect(planImage(pngBytes(100, 100, PASS_MAX_BYTES), LIMITS)).toMatchObject({ action: 'pass' });
  });

  it('sends a picture over 1,568 px or 3.5 MB to the worker', () => {
    expect(PASS_MAX_EDGE).toBe(1568);
    expect(PASS_MAX_BYTES).toBe(3_670_016);
    expect(planImage(pngBytes(1569, 10), LIMITS)).toMatchObject({ action: 'scale' });
    expect(planImage(jpegBytes(10, 1569), LIMITS)).toMatchObject({ action: 'scale' });
    expect(planImage(pngBytes(100, 100, PASS_MAX_BYTES + 1), LIMITS)).toMatchObject({ action: 'scale' });
  });

  it('honours a caller that asks for less than the usual limits, and never more', () => {
    expect(planImage(pngBytes(800, 600), { maxEdge: 512, maxBytes: LIMITS.maxBytes })).toMatchObject({ action: 'scale' });
    expect(planImage(pngBytes(100, 100, 5000), { maxEdge: 1568, maxBytes: 4096 })).toMatchObject({ action: 'scale' });
    expect(planImage(pngBytes(4000, 100), { maxEdge: 8192, maxBytes: LIMITS.maxBytes })).toMatchObject({ action: 'scale' });
  });

  it('never passes a GIF through: models are sent PNG, JPEG or WebP only', () => {
    expect(planImage(gifBytes(10, 10), LIMITS)).toEqual({ action: 'scale', header: { type: 'gif', width: 10, height: 10 } });
  });

  it('refuses over 50 megapixels, over 10 MB, and anything that is not a picture', () => {
    expect(planImage(pngBytes(10_000, 5_000), LIMITS)).toMatchObject({ action: 'scale' });
    expect(planImage(pngBytes(10_000, 5_001), LIMITS)).toEqual({ action: 'refuse', reason: 'too-many-pixels' });
    expect(planImage(pngBytes(0x7fffffff, 0x7fffffff), LIMITS)).toEqual({ action: 'refuse', reason: 'too-many-pixels' });
    expect(planImage(pngBytes(10, 10, HARD_MAX_BYTES), LIMITS)).toMatchObject({ action: 'scale' });
    expect(planImage(pngBytes(10, 10, HARD_MAX_BYTES + 1), LIMITS)).toEqual({ action: 'refuse', reason: 'too-large' });
    expect(planImage(new TextEncoder().encode('MZ this is a program'), LIMITS)).toEqual({ action: 'refuse', reason: 'not-an-image' });
  });
});

describe("the worker's arithmetic", () => {
  it('scales the long side to the limit and keeps the proportions', () => {
    expect(scaledSize(4032, 3024, 1568)).toEqual({ width: 1568, height: 1176 });
    expect(scaledSize(3024, 4032, 1568)).toEqual({ width: 1176, height: 1568 });
    expect(scaledSize(3136, 3136, 1568)).toEqual({ width: 1568, height: 1568 });
    expect(scaledSize(1569, 1000, 1568)).toEqual({ width: 1568, height: 999 });
  });

  it('never enlarges and never produces a side of zero', () => {
    expect(scaledSize(800, 600, 1568)).toEqual({ width: 800, height: 600 });
    expect(scaledSize(1568, 1568, 1568)).toEqual({ width: 1568, height: 1568 });
    expect(scaledSize(20_000, 2, 1568)).toEqual({ width: 1568, height: 1 });
  });

  it('steps quality down, then size, and gives up at a floor', () => {
    expect([...JPEG_QUALITIES]).toEqual([...JPEG_QUALITIES].sort((a, b) => b - a));
    expect(JPEG_QUALITIES.length).toBeGreaterThan(2);
    expect(nextSmallerEdge(1568)).toBe(1176);
    let edge: number | null = 1568;
    let rounds = 0;
    while (edge !== null && rounds < 100) {
      edge = nextSmallerEdge(edge);
      rounds += 1;
    }
    expect(edge).toBeNull();
    expect(rounds).toBeLessThan(20);
  });

  it('tells a picture with see-through parts from an opaque one', () => {
    expect(hasTransparency(new Uint8ClampedArray([1, 2, 3, 255, 4, 5, 6, 255]))).toBe(false);
    expect(hasTransparency(new Uint8ClampedArray([1, 2, 3, 255, 4, 5, 6, 254]))).toBe(true);
    expect(hasTransparency(new Uint8ClampedArray([]))).toBe(false);
  });
});
