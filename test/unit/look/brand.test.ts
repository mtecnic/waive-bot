import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { trayIconBitmap } from '../../../src/main/background/trayIcon';

const ROOT = join(__dirname, '../../..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

/** Every drawn shape of an SVG source, as "tag attributes" with the attributes that say where and how large. */
function shapes(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/<(rect|path|circle)\b([^>]*?)\/?>/g)) {
    const attrs = [...match[2]!.matchAll(/(?<=\s)(x|y|width|height|rx|d|cx|cy|r|fill|stroke)="([^"]*)"/g)].map((a) => `${a[1]!}=${a[2]!}`);
    found.push(`${match[1]!} ${attrs.sort().join(' ')}`);
  }
  return found;
}

describe('the waivebot mark', () => {
  it('is drawn the same in the app as in the file the icons are made from', () => {
    const file = shapes(read('build/icon.svg'));
    const component = shapes(read('src/renderer/src/shell/BrandMark.tsx'));
    expect(file).toHaveLength(4);
    expect(component).toEqual(file);
  });

  it('uses no picture, font or address from anywhere else', () => {
    const svg = read('build/icon.svg');
    expect(svg).not.toMatch(/<image|<use|<text|href=|url\(|@import/);
  });

  it('agrees with the icon the notification area draws in code: the same blue tile, eyes and mouth in the same places', () => {
    // The tray icon is drawn by src/main/background/trayIcon.ts and is left as it is. The mark is laid out on the
    // same plan, so the two read as one thing: sampled here on the mark's own 64 by 64 grid.
    const size = 64;
    const pixels = trayIconBitmap(size);
    const at = (x: number, y: number): number[] => [...pixels.subarray((y * size + x) * 4, (y * size + x) * 4 + 4)];
    const svg = read('build/icon.svg');
    // The tile's colour is the tray's (blue, green, red, alpha there).
    expect(svg).toContain('fill="#1f5fd1"');
    expect(at(32, 12)).toEqual([0xd1, 0x5f, 0x1f, 255]);
    // The centres of the mark's two eyes (rect x 18 and 38, y 20, 8 by 12) are white in the tray icon too.
    expect(at(22, 26)).toEqual([255, 255, 255, 255]);
    expect(at(42, 26)).toEqual([255, 255, 255, 255]);
    // And so is the middle of its mouth.
    expect(at(32, 42)).toEqual([255, 255, 255, 255]);
    // Outside the rounded corner there is nothing in either.
    expect(at(1, 1)[3]).toBe(0);
  });
});

describe('the app icon files', () => {
  const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  /** Width and height of a PNG file, from its first chunk. */
  const pngSize = (png: Buffer): [number, number] => {
    expect(png.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    expect(png.toString('latin1', 12, 16)).toBe('IHDR');
    return [png.readUInt32BE(16), png.readUInt32BE(20)];
  };

  it('build/icon.png is a square picture of 512 pixels', () => {
    expect(pngSize(readFileSync(join(ROOT, 'build/icon.png')))).toEqual([512, 512]);
  });

  it('build/icon.ico holds the usual Windows sizes up to 256, each a whole picture of the size its entry says', () => {
    const ico = readFileSync(join(ROOT, 'build/icon.ico'));
    expect(ico.readUInt16LE(0)).toBe(0);
    expect(ico.readUInt16LE(2)).toBe(1);
    const count = ico.readUInt16LE(4);
    const sizes: number[] = [];
    let end = 6 + 16 * count;
    for (let index = 0; index < count; index += 1) {
      const entry = 6 + 16 * index;
      const size = ico.readUInt8(entry) === 0 ? 256 : ico.readUInt8(entry);
      expect(ico.readUInt8(entry + 1) === 0 ? 256 : ico.readUInt8(entry + 1)).toBe(size);
      expect(ico.readUInt16LE(entry + 4)).toBe(1);
      expect(ico.readUInt16LE(entry + 6)).toBe(32);
      const bytes = ico.readUInt32LE(entry + 8);
      const offset = ico.readUInt32LE(entry + 12);
      // The pictures follow the table one after another, with nothing between them.
      expect(offset).toBe(end);
      end = offset + bytes;
      expect(pngSize(ico.subarray(offset, offset + bytes))).toEqual([size, size]);
      sizes.push(size);
    }
    expect(end).toBe(ico.length);
    expect(sizes).toEqual([16, 20, 24, 32, 40, 48, 64, 128, 256]);
  });

  it('are the ones the installer and the window are told to use', () => {
    const builder = read('electron-builder.yml');
    expect(builder).toMatch(/^win:\n(?: {2}#.*\n)* {2}icon: build\/icon\.ico$/m);
    expect(builder).toMatch(/^linux:\n {2}icon: build\/icon\.png$/m);
    // The window's icon is read from inside the packaged app, so the file has to be packed with it.
    expect(builder).toMatch(/^files:\n(?: {2}- .*\n)* {2}- build\/icon\.png$/m);
    expect(read('src/main/window.ts')).toContain("join(__dirname, '../../build/icon.png')");
  });
});
