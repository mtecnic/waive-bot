/**
 * A PDF whose text is set in fonts that are NOT inside the file, written
 * here from nothing. Such a file can only be read by a program that brings
 * its own tables: for Chinese, Japanese and Korean text the "CMaps" that say
 * which bytes mean which character, and for the 14 standard fonts the lists
 * of what each character code stands for.
 *
 * The file imports only Node's own modules, like make.ts beside it.
 */

const latin1 = (text: string): Uint8Array => Uint8Array.from(text, (char) => char.charCodeAt(0) & 0xff);

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const hex = (bytes: readonly number[]): string => bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('');

export interface FontLine {
  /** The font resource name: one of the keys of FONT_PDF_FONTS. */
  font: keyof typeof FONT_PDF_FONTS;
  /** The bytes shown, in the font's own encoding. */
  bytes: readonly number[];
}

/**
 * The fonts of the file. None is embedded.
 * - J: Japanese, bytes in Shift-JIS (the CMap "90ms-RKSJ-H").
 * - C: Simplified Chinese, bytes in GBK (the CMap "GBK-EUC-H").
 * - K: Korean, two bytes per character in Unicode order (the CMap "UniKS-UCS2-H").
 * - T: Times-Roman, Western European.
 * - S: Symbol (Greek letters and mathematical signs).
 * - Z: ZapfDingbats (ticks, crosses, arrows): read as the plain characters behind them.
 */
export const FONT_PDF_FONTS = {
  J: { base: 'HeiseiKakuGo-W5', cmap: '90ms-RKSJ-H', ordering: 'Japan1', supplement: 2 },
  C: { base: 'STSong-Light', cmap: 'GBK-EUC-H', ordering: 'GB1', supplement: 2 },
  K: { base: 'HYSMyeongJo-Medium', cmap: 'UniKS-UCS2-H', ordering: 'Korea1', supplement: 1 },
  T: { base: 'Times-Roman' },
  S: { base: 'Symbol' },
  Z: { base: 'ZapfDingbats' },
} as const;

/** What the default page says, font by font. The bytes are written out here; no encoder is used. */
export const FONT_PDF_LINES: readonly FontLine[] = [
  // 請求書 (invoice) in Shift-JIS.
  { font: 'J', bytes: [0x90, 0xbf, 0x8b, 0x81, 0x8f, 0x91] },
  // 发票 (invoice) in GBK.
  { font: 'C', bytes: [0xb7, 0xa2, 0xc6, 0xb1] },
  // 한국 (Korea) as two-byte Unicode values.
  { font: 'K', bytes: [0xd5, 0x5c, 0xad, 0x6d] },
  // "Café" in the Western European table: é is 0xE9.
  { font: 'T', bytes: [0x43, 0x61, 0x66, 0xe9] },
  // "abg" in Symbol is alpha, beta, gamma.
  { font: 'S', bytes: [0x61, 0x62, 0x67] },
  // "4" in ZapfDingbats is drawn as a tick. Its text comes out as the "4" it is typed with: the PDF library
  // does not turn dingbats into the matching Unicode signs, with or without the font's own file.
  { font: 'Z', bytes: [0x34] },
];

export const FONT_PDF_TEXT = '請求書\n发票\n한국\nCafé\nαβγ\n4';

export function makeFontPdf(lines: readonly FontLine[] = FONT_PDF_LINES): Uint8Array {
  const objects: Uint8Array[] = [];
  const add = (body: string): number => {
    objects.push(latin1(body));
    return objects.length;
  };
  const catalog = add('');
  const tree = add('');
  const fontRefs: string[] = [];
  for (const [name, font] of Object.entries(FONT_PDF_FONTS)) {
    if ('cmap' in font) {
      const descriptor = add(`<< /Type /FontDescriptor /FontName /${font.base} /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >>`);
      const descendant = add(
        `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /${font.base} /CIDSystemInfo << /Registry (Adobe) /Ordering (${font.ordering}) /Supplement ${font.supplement} >> /FontDescriptor ${descriptor} 0 R /DW 1000 >>`,
      );
      fontRefs.push(`/${name} ${add(`<< /Type /Font /Subtype /Type0 /BaseFont /${font.base}-${font.cmap} /Encoding /${font.cmap} /DescendantFonts [${descendant} 0 R] >>`)} 0 R`);
    } else {
      const encoding = font.base === 'Times-Roman' ? ' /Encoding /WinAnsiEncoding' : '';
      fontRefs.push(`/${name} ${add(`<< /Type /Font /Subtype /Type1 /BaseFont /${font.base}${encoding} >>`)} 0 R`);
    }
  }
  const text = lines.map((line, index) => `/${line.font} 12 Tf\n${index === 0 ? '72 720 Td' : '0 -18 Td'} <${hex(line.bytes)}> Tj`).join('\n');
  const stream = latin1(`BT\n${text}\nET`);
  objects.push(concat([latin1(`<< /Length ${stream.length} >>\nstream\n`), stream, latin1('\nendstream')]));
  const content = objects.length;
  const page = add(`<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 612 792] /Resources << /Font << ${fontRefs.join(' ')} >> >> /Contents ${content} 0 R >>`);
  objects[catalog - 1] = latin1(`<< /Type /Catalog /Pages ${tree} 0 R >>`);
  objects[tree - 1] = latin1(`<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);

  const parts: Uint8Array[] = [latin1('%PDF-1.4\n')];
  const offsets: number[] = [];
  let at = parts[0]?.length ?? 0;
  objects.forEach((body, index) => {
    offsets.push(at);
    const piece = concat([latin1(`${index + 1} 0 obj\n`), body, latin1('\nendobj\n')]);
    parts.push(piece);
    at += piece.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n', ...offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)].join('');
  parts.push(latin1(xref), latin1(`trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${at}\n%%EOF\n`));
  return concat(parts);
}
