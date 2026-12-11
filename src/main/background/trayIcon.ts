/**
 * The icon for the notification area, drawn here instead of shipped as a
 * picture file: a rounded square in the app's blue with a small face (two
 * eyes and a mouth), grey while the bots are paused. Returned as raw pixels,
 * four bytes each in the order blue, green, red, alpha with colour already
 * multiplied by alpha, which is what Electron's `nativeImage.createFromBitmap`
 * takes. Pure, so the drawing can be checked without Electron.
 */
export function trayIconBitmap(size: number, paused = false): Buffer {
  const n = Math.max(8, Math.floor(size));
  const out = Buffer.alloc(n * n * 4);
  const [red, green, blue] = paused ? [0x7a, 0x80, 0x8c] : [0x1f, 0x5f, 0xd1];
  const radius = n * 0.22;
  const inset = n * 0.06;
  /** How much of the pixel's centre lies inside the rounded square: 1 inside, 0 outside, between at the edge. */
  const coverage = (x: number, y: number): number => {
    const half = n / 2 - inset;
    const dx = Math.abs(x + 0.5 - n / 2) - (half - radius);
    const dy = Math.abs(y + 0.5 - n / 2) - (half - radius);
    const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) - radius;
    return Math.min(1, Math.max(0, 0.5 - outside));
  };
  const eyeRadius = n * 0.09;
  const isFace = (x: number, y: number): boolean => {
    const cx = x + 0.5;
    const cy = y + 0.5;
    for (const ex of [n * 0.34, n * 0.66]) if (Math.hypot(cx - ex, cy - n * 0.4) <= eyeRadius) return true;
    return cx >= n * 0.3 && cx <= n * 0.7 && cy >= n * 0.62 && cy <= n * 0.62 + Math.max(1, n * 0.08);
  };
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      const alpha = coverage(x, y);
      if (alpha <= 0) continue;
      const white = alpha === 1 && isFace(x, y);
      const at = (y * n + x) * 4;
      out[at] = Math.round((white ? 255 : blue) * alpha);
      out[at + 1] = Math.round((white ? 255 : green) * alpha);
      out[at + 2] = Math.round((white ? 255 : red) * alpha);
      out[at + 3] = Math.round(255 * alpha);
    }
  }
  return out;
}
