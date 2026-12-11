import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PDF_CMAP_COUNT, PDF_CMAP_SHA256, PDF_CMAP_VERSION } from '../../../src/parser-child/pdfCmapData';
import { PackedCmapFactory, PDF_CMAP_OPTIONS, packedCmap, packedCmapNames } from '../../../src/parser-child/pdfCmaps';
import { FONT_PDF_TEXT, makeFontPdf } from '../../fixtures/docs/fontPdf';
import { extract, textOf } from './helpers';

const ROOT = join(__dirname, '../../..');

describe('PDFs whose fonts are not inside the file', () => {
  it('reads Japanese, Chinese and Korean text set in fonts the file only names, and text in the standard fonts', async () => {
    // The PDF is written by the test. Before the character tables were compiled in, the first three lines were
    // not garbled but missing: the page came back as "Café / αβγ / 4" and nothing said that text had been lost.
    const result = await extract('invoice.pdf', makeFontPdf());
    expect(result).toMatchObject({ ok: true, format: 'pdf', pages: 1, warnings: [] });
    expect(textOf(result)).toBe(`## Page 1\n\n${FONT_PDF_TEXT}`);
    expect(result.ok && result.textlessPages).toBeUndefined();
  });

  it('reads each of the three scripts on its own, so one table does not stand in for another', async () => {
    expect(textOf(await extract('ja.pdf', makeFontPdf([{ font: 'J', bytes: [0x90, 0xbf, 0x8b, 0x81, 0x8f, 0x91] }])))).toBe('## Page 1\n\n請求書');
    expect(textOf(await extract('zh.pdf', makeFontPdf([{ font: 'C', bytes: [0xb7, 0xa2, 0xc6, 0xb1] }])))).toBe('## Page 1\n\n发票');
    expect(textOf(await extract('ko.pdf', makeFontPdf([{ font: 'K', bytes: [0xd5, 0x5c, 0xad, 0x6d] }])))).toBe('## Page 1\n\n한국');
  });

  it('holds the tables in the app: a fixed set, unchanged, of the version of PDF.js that unpdf bundles', async () => {
    const names = await packedCmapNames();
    expect(names).toHaveLength(PDF_CMAP_COUNT);
    expect(PDF_CMAP_COUNT).toBe(168);
    // One per writing system and direction, and the tables that turn their characters into Unicode.
    for (const name of ['90ms-RKSJ-H', 'UniJIS-UCS2-H', 'GBK-EUC-H', 'UniGB-UCS2-V', 'UniKS-UCS2-H', 'B5pc-H', 'Adobe-Japan1-UCS2', 'Adobe-GB1-UCS2', 'Adobe-CNS1-UCS2', 'Adobe-Korea1-UCS2']) {
      expect((await packedCmap(name))?.length ?? 0, name).toBeGreaterThan(0);
    }
    // The hash of the tables as they were packed; the loader checks the same hash before it uses them. A change
    // here means the data file was made again (scripts/pack-pdf-cmaps.mjs): say so in docs/DEPENDENCIES.md.
    expect(PDF_CMAP_SHA256).toBe('e092859a015ccdfde8f6f431a451645fa02403a905f82c96a4086bd54e77960e');
    // unpdf names the PDF.js it was built from; the tables must be from the same release.
    const unpdf = JSON.parse(readFileSync(join(ROOT, 'node_modules/unpdf/package.json'), 'utf8')) as { devDependencies?: Record<string, string> };
    expect(unpdf.devDependencies?.['pdfjs-dist']?.replace(/^[~^]/, '')).toBe(PDF_CMAP_VERSION);
    expect(readFileSync(join(ROOT, 'src/parser-child/pdfCmaps.LICENSE'), 'utf8')).toContain('Adobe Systems Incorporated');
  });

  it('answers the library from memory only: a table by name, and nothing else', async () => {
    const factory = new PackedCmapFactory({ cMapUrl: 'https://example.com/cmaps/' });
    const table = await factory.fetch({ kind: 'cMapUrl', filename: 'UniJIS-UCS2-H.bcmap' });
    expect(table.length).toBeGreaterThan(1000);
    // A copy: what the library does to it does not change the next answer.
    const first = table[0];
    table.fill(first === 0 ? 1 : 0);
    expect((await factory.fetch({ kind: 'cMapUrl', filename: 'UniJIS-UCS2-H.bcmap' }))[0]).toBe(first);
    await expect(factory.fetch({ kind: 'cMapUrl', filename: '../../etc/passwd.bcmap' })).rejects.toThrow('No such character table');
    await expect(factory.fetch({ kind: 'cMapUrl', filename: 'UniJIS-UCS2-H' })).rejects.toThrow('Not available');
    await expect(factory.fetch({ kind: 'standardFontDataUrl', filename: 'FoxitSerif.pfb' })).rejects.toThrow('Not available');
    await expect(factory.fetch({ kind: 'wasmUrl', filename: 'openjpeg.wasm' })).rejects.toThrow('Not available');
    expect(PDF_CMAP_OPTIONS.useWorkerFetch).toBe(false);
  });

  it('keeps the reader without any way to open a file or reach the network', () => {
    for (const file of ['pdf.ts', 'pdfCmaps.ts']) {
      const source = readFileSync(join(ROOT, 'src/parser-child', file), 'utf8');
      expect(source, file).not.toMatch(/from 'node:(fs|net|http|https|child_process|path|url)/);
      expect(source, file).not.toMatch(/\bfetch\(\s*['"`]/);
    }
  });
});
