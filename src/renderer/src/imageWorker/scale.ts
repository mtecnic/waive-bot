/**
 * The arithmetic of shrinking a picture, apart from the page that does the
 * drawing so it can be checked without a browser.
 */

export interface Size {
  width: number;
  height: number;
}

/** The size a picture is drawn at so its long side is at most `maxEdge`. Never enlarged, never a zero side. */
export function scaledSize(width: number, height: number, maxEdge: number): Size {
  const long = Math.max(width, height);
  if (long <= maxEdge) return { width, height };
  const factor = maxEdge / long;
  return { width: Math.max(1, Math.round(width * factor)), height: Math.max(1, Math.round(height * factor)) };
}

/** JPEG qualities tried in turn, best first, until the result is under the byte cap. */
export const JPEG_QUALITIES: readonly number[] = [0.85, 0.75, 0.65, 0.5, 0.4];

/**
 * When every quality is still too big (or the picture must stay a PNG to
 * keep its transparency), the picture is drawn smaller and tried again.
 * Each round takes a quarter off the long side; null when it cannot shrink further.
 */
export function nextSmallerEdge(edge: number): number | null {
  const next = Math.floor(edge * 0.75);
  return next >= 64 ? next : null;
}

/** True when any pixel of RGBA data is not fully opaque. Looks at every `step`-th pixel: enough to tell a cut-out from a photo. */
export function hasTransparency(rgba: Uint8ClampedArray, step = 1): boolean {
  for (let i = 3; i < rgba.length; i += 4 * Math.max(1, step)) if ((rgba[i] ?? 255) < 255) return true;
  return false;
}

/** What main sends the worker. */
export interface ImageJob {
  id: number;
  bytes: Uint8Array;
  mediaType: string;
  maxEdge: number;
  maxBytes: number;
}

/** What the worker answers. */
export type ImageJobResult =
  | { id: number; ok: true; mediaType: 'image/png' | 'image/jpeg'; bytes: Uint8Array; width: number; height: number }
  | { id: number; ok: false; reason: string };

/** The bridge the worker's preload exposes: these two functions and nothing else. */
export interface ImageWorkerBridge {
  onJob(handler: (job: ImageJob) => void): void;
  sendResult(result: ImageJobResult): void;
}
