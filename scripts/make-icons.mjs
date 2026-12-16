// Renders the app icon files from the one drawing of the mark, build/icon.svg:
//
//   build/icon.png   512 by 512, for Linux and as the window icon
//   build/icon.ico   16, 20, 24, 32, 40, 48, 64, 128 and 256 pixels, for the Windows program and its installer
//
// The pictures are drawn by the Chromium that Playwright already brings (a development dependency), so nothing
// new is installed: `node scripts/make-icons.mjs`. Run it again after changing the drawing and commit the result.
//
// An .ico file is a small table in front of the pictures, and since Windows Vista a picture in it may be a whole
// PNG file. That is what is written here: six bytes of header, sixteen bytes for each size, then the PNG files.
import { Buffer } from 'node:buffer';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const svg = readFileSync(join(root, 'build', 'icon.svg'), 'utf8');

const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const PNG_SIZE = 512;

/** The table of an .ico file followed by its pictures. `pictures` are whole PNG files, smallest first. */
export function icoFile(pictures) {
  const header = Buffer.alloc(6 + 16 * pictures.length);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // 1 = icon
  header.writeUInt16LE(pictures.length, 4);
  let offset = header.length;
  pictures.forEach(({ size, png }, index) => {
    const at = 6 + 16 * index;
    header.writeUInt8(size >= 256 ? 0 : size, at); // width; 0 stands for 256
    header.writeUInt8(size >= 256 ? 0 : size, at + 1); // height
    header.writeUInt8(0, at + 2); // no colour table
    header.writeUInt8(0, at + 3); // reserved
    header.writeUInt16LE(1, at + 4); // colour planes
    header.writeUInt16LE(32, at + 6); // bits per pixel
    header.writeUInt32LE(png.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...pictures.map((picture) => picture.png)]);
}

async function main() {
  const browser = await chromium.launch();
  try {
    const draw = async (size) => {
      const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
      const sized = svg.replace('width="64" height="64"', `width="${size}" height="${size}"`);
      await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">${sized}</body></html>`);
      const png = await page.screenshot({ type: 'png', omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
      await page.close();
      return png;
    };
    const pictures = [];
    for (const size of ICO_SIZES) pictures.push({ size, png: await draw(size) });
    writeFileSync(join(root, 'build', 'icon.ico'), icoFile(pictures));
    writeFileSync(join(root, 'build', 'icon.png'), await draw(PNG_SIZE));
    console.log(`Wrote build/icon.ico (${ICO_SIZES.join(', ')}) and build/icon.png (${PNG_SIZE}).`);
  } finally {
    await browser.close();
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) await main();
