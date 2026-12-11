/**
 * Builds every file in this folder from nothing. No fixture here was taken
 * from anywhere else: the documents are written by the minimal writers
 * below, and the "program" and the "macro" are invented bytes that only
 * look like what they imitate.
 *
 * Run from the repository root:   node test/fixtures/docs/make.ts
 * (Node 22.18 or newer runs TypeScript files directly. The file imports only
 * Node's own modules for that reason.) The tests also import the writers to
 * make variants of these files in memory.
 */
import { crc32, deflateRawSync, deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const encoder = new TextEncoder();
export const utf8 = (text: string): Uint8Array => encoder.encode(text);

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Bytes that look random and are the same on every run. */
export function filler(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed >>> 0 || 1;
  for (let i = 0; i < length; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = state >>> 24;
  }
  return out;
}

// ---------------------------------------------------------------- ZIP writer

export interface ZipInput {
  name: string;
  data: Uint8Array | string;
  /** Store without compression. */
  store?: boolean;
  /** Lie about the unpacked size in the directory (a bomb that hides its size). */
  declaredSize?: number;
  /** Extra general-purpose flag bits (bit 0 marks the entry as password-protected). */
  flags?: number;
}

export function makeZip(inputs: ZipInput[]): Uint8Array {
  const locals: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const input of inputs) {
    const data = typeof input.data === 'string' ? utf8(input.data) : input.data;
    const name = utf8(input.name);
    const packed = input.store === true ? data : deflateRawSync(data, { level: 9 });
    const method = input.store === true ? 0 : 8;
    const flags = 0x0800 | (input.flags ?? 0);
    const size = input.declaredSize ?? data.length;
    const crc = crc32(data);

    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x21, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, packed.length, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    locals.push(local, packed);

    const entry = new Uint8Array(46 + name.length);
    const cv = new DataView(entry.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x21, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, packed.length, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    entry.set(name, 46);
    central.push(entry);
    offset += local.length + packed.length;
  }
  const directory = concat(central);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, inputs.length, true);
  ev.setUint16(10, inputs.length, true);
  ev.setUint32(12, directory.length, true);
  ev.setUint32(16, offset, true);
  return concat([...locals, directory, end]);
}

// ---------------------------------------------------------------- PDF writer

const latin1 = (text: string): Uint8Array => Uint8Array.from(text, (char) => char.charCodeAt(0) & 0xff);

type PdfPicture = { width: number; height: number; rgb: Uint8Array };
export type PdfPage = { text: string[] } | { image: PdfPicture } | { images: PdfPicture[] };

/** A small, valid PDF: text pages in Helvetica, picture pages holding one image and nothing else. */
export function makePdf(pages: PdfPage[], options: { encrypted?: boolean } = {}): Uint8Array {
  const objects: Uint8Array[] = [];
  const add = (body: Uint8Array | string): number => {
    objects.push(typeof body === 'string' ? latin1(body) : body);
    return objects.length;
  };
  const stream = (dict: string, data: Uint8Array): Uint8Array => concat([latin1(`<< ${dict} /Length ${data.length} >>\nstream\n`), data, latin1('\nendstream')]);
  const escape = (text: string): string => text.replace(/[\\()]/g, (char) => `\\${char}`);

  const catalog = add('');
  const tree = add('');
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const kids: number[] = [];
  for (const page of pages) {
    if ('text' in page) {
      const lines = page.text.map((line, index) => `${index === 0 ? '72 720 Td' : '0 -18 Td'} (${escape(line)}) Tj`).join('\n');
      const content = add(stream('', latin1(`BT\n/F1 12 Tf\n${lines}\nET`)));
      kids.push(add(`<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`));
    } else if ('images' in page) {
      // A scan stored as strips, one above the other, the way fax and copier software writes them.
      const refs = page.images.map(({ width, height, rgb }) => add(stream(`/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`, deflateSync(rgb))));
      const strip = Math.floor(648 / Math.max(1, refs.length));
      const content = add(stream('', latin1(refs.map((_, index) => `q\n468 0 0 ${strip} 72 ${72 + index * strip} cm\n/Im${index + 1} Do\nQ`).join('\n'))));
      kids.push(add(`<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 612 792] /Resources << /XObject << ${refs.map((ref, index) => `/Im${index + 1} ${ref} 0 R`).join(' ')} >> >> /Contents ${content} 0 R >>`));
    } else {
      const { width, height, rgb } = page.image;
      const image = add(stream(`/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`, deflateSync(rgb)));
      const content = add(stream('', latin1('q\n468 0 0 648 72 72 cm\n/Im1 Do\nQ')));
      kids.push(add(`<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 ${image} 0 R >> >> /Contents ${content} 0 R >>`));
    }
  }
  objects[catalog - 1] = latin1(`<< /Type /Catalog /Pages ${tree} 0 R >>`);
  objects[tree - 1] = latin1(`<< /Type /Pages /Kids [${kids.map((kid) => `${kid} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  let encrypt = 0;
  if (options.encrypted === true) {
    // The owner and user entries are invented, so no password (not even the empty one) opens this file.
    const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    encrypt = add(`<< /Filter /Standard /V 1 /R 2 /O <${hex(filler(32, 7))}> /U <${hex(filler(32, 8))}> /P -4 >>`);
  }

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
  const id = '<0123456789abcdef0123456789abcdef>';
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R${encrypt !== 0 ? ` /Encrypt ${encrypt} 0 R` : ''} /ID [${id} ${id}] >>\nstartxref\n${at}\n%%EOF\n`;
  parts.push(latin1(xref), latin1(trailer));
  return concat(parts);
}

/** A picture with a pattern, so it is recognisably the same picture after a round trip. */
export function testImage(width: number, height: number): Uint8Array {
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 3;
      rgb[at] = (x * 4) & 0xff;
      rgb[at + 1] = (y * 5) & 0xff;
      rgb[at + 2] = (x + y) % 16 < 8 ? 240 : 20;
    }
  }
  return rgb;
}

// ------------------------------------------------------------ Office writers

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

const contentTypes = (overrides: [string, string][]): string =>
  `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides
    .map(([part, type]) => `<Override PartName="${part}" ContentType="${type}"/>`)
    .join('')}</Types>`;

const rels = (items: [string, string, string][]): string =>
  `${XML}<Relationships xmlns="${REL_NS}">${items.map(([id, type, target]) => `<Relationship Id="${id}" Type="${OFFICE_REL}/${type}" Target="${target}"/>`).join('')}</Relationships>`;

const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';

export const DOCX_BODY = [
  '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly report</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t xml:space="preserve">Sales grew by 12 % &amp; costs fell</w:t></w:r><w:r><w:footnoteReference w:id="2"/></w:r><w:r><w:t>.</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Next steps</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Call the supplier</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Order</w:t></w:r><w:r><w:t xml:space="preserve"> packaging</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>First numbered</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>Second numbered</w:t></w:r></w:p>',
  '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Price</w:t></w:r></w:p></w:tc></w:tr>',
  '<w:tr><w:tc><w:p><w:r><w:t>Tea | green</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>4.50</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
  '<w:p><w:r><w:t>Closing line.</w:t></w:r></w:p>',
].join('');

export function docxParts(body: string, extra: ZipInput[] = [], overrides: [string, string][] = []): ZipInput[] {
  return [
    { name: '[Content_Types].xml', data: contentTypes([['/word/document.xml', DOCX_TYPE], ...overrides]) },
    { name: '_rels/.rels', data: rels([['rId1', 'officeDocument', 'word/document.xml']]) },
    { name: 'word/document.xml', data: `${XML}<w:document xmlns:w="${W_NS}"><w:body>${body}</w:body></w:document>` },
    {
      name: 'word/styles.xml',
      data: `${XML}<w:styles xmlns:w="${W_NS}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style></w:styles>`,
    },
    {
      name: 'word/numbering.xml',
      data: `${XML}<w:numbering xmlns:w="${W_NS}"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="lowerLetter"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`,
    },
    {
      name: 'word/footnotes.xml',
      data: `${XML}<w:footnotes xmlns:w="${W_NS}"><w:footnote w:type="separator" w:id="0"><w:p><w:r><w:t>sep</w:t></w:r></w:p></w:footnote><w:footnote w:id="2"><w:p><w:r><w:t>Compared with the same quarter last year.</w:t></w:r></w:p></w:footnote></w:footnotes>`,
    },
    ...extra,
  ];
}

const S_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';

export function xlsxParts(): ZipInput[] {
  const sheet1 = [
    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row>',
    '<row r="2"><c r="A2" t="s"><v>4</v></c><c r="B2"><v>3</v></c><c r="C2"><v>4.5</v></c><c r="D2"><f>B2*C2</f><v>13.5</v></c></row>',
    '<row r="3"><c r="A3" t="inlineStr"><is><t>Coffee</t></is></c><c r="B3"><v>2</v></c><c r="C3"><v>0.30000000000000004</v></c><c r="D3" s="1"><v>45291</v></c></row>',
    // A value far to the right: counted as left out, not padded into a wide row.
    '<row r="4"><c r="A4" t="b"><v>1</v></c><c r="BZ4" t="str"><v>far away</v></c></row>',
  ].join('');
  return [
    {
      name: '[Content_Types].xml',
      data: contentTypes([
        ['/xl/workbook.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'],
        ['/xl/worksheets/sheet1.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'],
        ['/xl/worksheets/sheet2.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'],
      ]),
    },
    { name: '_rels/.rels', data: rels([['rId1', 'officeDocument', 'xl/workbook.xml']]) },
    {
      name: 'xl/workbook.xml',
      data: `${XML}<workbook xmlns="${S_NS}" xmlns:r="${OFFICE_REL}"><sheets><sheet name="Orders" sheetId="1" r:id="rId1"/><sheet name="Notes &amp; rates" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: rels([
        ['rId1', 'worksheet', 'worksheets/sheet1.xml'],
        ['rId2', 'worksheet', 'worksheets/sheet2.xml'],
        ['rId3', 'sharedStrings', 'sharedStrings.xml'],
        ['rId4', 'styles', 'styles.xml'],
      ]),
    },
    {
      name: 'xl/sharedStrings.xml',
      data: `${XML}<sst xmlns="${S_NS}"><si><t>Item</t></si><si><t>Qty</t></si><si><t>Price</t></si><si><t>Total / date</t></si><si><r><t>Green</t></r><r><t xml:space="preserve"> tea</t></r></si><si><t>Rate</t></si></sst>`,
    },
    {
      name: 'xl/styles.xml',
      data: `${XML}<styleSheet xmlns="${S_NS}"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>`,
    },
    { name: 'xl/worksheets/sheet1.xml', data: `${XML}<worksheet xmlns="${S_NS}"><sheetData>${sheet1}</sheetData></worksheet>` },
    {
      name: 'xl/worksheets/sheet2.xml',
      data: `${XML}<worksheet xmlns="${S_NS}"><sheetData><row r="1"><c r="A1" t="s"><v>5</v></c><c r="B1"><v>0.19</v></c></row></sheetData></worksheet>`,
    },
  ];
}

const P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';

function slideXml(title: string, lines: string[], root = 'sld'): string {
  const shape = (placeholder: string, paragraphs: string[]): string =>
    `<p:sp><p:nvSpPr><p:cNvPr id="2" name="x"/><p:cNvSpPr/><p:nvPr><p:ph type="${placeholder}"/></p:nvPr></p:nvSpPr><p:txBody><a:bodyPr/>${paragraphs.map((text) => `<a:p><a:r><a:t>${text}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sp>`;
  const shapes = root === 'notes' ? shape('sldNum', ['7']) + shape('body', lines) : shape('title', [title]) + shape('body', lines) + shape('sldNum', ['7']);
  return `${XML}<p:${root} xmlns:p="${P_NS}" xmlns:a="${A_NS}"><p:cSld><p:spTree>${shapes}</p:spTree></p:cSld></p:${root}>`;
}

export function pptxParts(): ZipInput[] {
  return [
    { name: '[Content_Types].xml', data: contentTypes([['/ppt/presentation.xml', 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml']]) },
    { name: '_rels/.rels', data: rels([['rId1', 'officeDocument', 'ppt/presentation.xml']]) },
    // The deck shows slide2.xml first: the order is this list, not the file names.
    { name: 'ppt/presentation.xml', data: `${XML}<p:presentation xmlns:p="${P_NS}" xmlns:r="${OFFICE_REL}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>` },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      data: rels([
        ['rId1', 'slide', 'slides/slide1.xml'],
        ['rId2', 'slide', 'slides/slide2.xml'],
      ]),
    },
    { name: 'ppt/slides/slide1.xml', data: slideXml('Pricing', ['Starter: 9 per month', 'Team: 29 per month']) },
    { name: 'ppt/slides/slide2.xml', data: slideXml('Welcome', ['Autumn update for the shop']) },
    { name: 'ppt/slides/_rels/slide2.xml.rels', data: rels([['rId1', 'notesSlide', '../notesSlides/notesSlide1.xml']]) },
    { name: 'ppt/notesSlides/notesSlide1.xml', data: slideXml('', ['Thank everyone for coming.'], 'notes') },
  ];
}

// ------------------------------------------------------------ hostile files

/** The first bytes of a Windows program: invented, but shaped like the real header. Nothing here can run. */
export function fakeProgram(): Uint8Array {
  const out = new Uint8Array(512);
  out.set(latin1('MZ'), 0);
  new DataView(out.buffer).setUint32(0x3c, 0x80, true);
  out.set(latin1('PE\0\0'), 0x80);
  out.set(latin1('This is a test file shaped like a program. It is not one.'), 0x100);
  return out;
}

export function nestedArchive(depth: number): Uint8Array {
  let inner = makeZip([{ name: 'innermost.txt', data: 'nothing to see' }]);
  for (let level = 0; level < depth; level += 1) inner = makeZip([{ name: `level-${level}.zip`, data: inner, store: true }]);
  return inner;
}

const ENTITY_BOMB = `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;"><!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;"><!ENTITY lol4 "&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;">]><w:document xmlns:w="${W_NS}"><w:body><w:p><w:r><w:t>&lol4;</w:t></w:r></w:p></w:body></w:document>`;

export function buildFixtures(): Record<string, Uint8Array> {
  const macroTypes: [string, string][] = [['/word/vbaProject.bin', 'application/vnd.ms-office.vbaProject']];
  return {
    'text.pdf': makePdf([{ text: ['Invoice 2041 for Northwind Traders', 'Total due: 1,250.00 EUR'] }, { text: ['Payment within 30 days.'] }]),
    'scan.pdf': makePdf([{ image: { width: 64, height: 48, rgb: testImage(64, 48) } }]),
    'mixed.pdf': makePdf([{ text: ['Cover sheet'] }, { image: { width: 32, height: 32, rgb: testImage(32, 32) } }, { text: ['Last page'] }]),
    'encrypted.pdf': makePdf([{ text: ['secret'] }], { encrypted: true }),
    'malformed.pdf': concat([latin1('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R\n'), filler(2048, 3), latin1('\nstartxref\n999999\n%%EOF\n')]),
    'sample.docx': makeZip(docxParts(DOCX_BODY)),
    'sample.xlsx': makeZip(xlsxParts()),
    'sample.pptx': makeZip(pptxParts()),
    'sample.csv': utf8('Name;City;Note\n"Meyer; Anna";Berlin;"said ""hello""\nand left"\nOkafor;Lagos;\n'),
    // X-45: the parts that mark a Word file come after 6,000 bytes of something else.
    'late-marker.docx': makeZip([{ name: 'customXml/padding.bin', data: filler(6000, 5), store: true }, ...docxParts('<w:p><w:r><w:t>Found by structure.</w:t></w:r></w:p>')]),
    // X-45 the other way round: the marker text is right at the start, and the file is no document.
    'decoy.zip': makeZip([{ name: 'readme.txt', data: 'word/document.xml xl/workbook.xml [Content_Types].xml', store: true }]),
    'renamed-program.pdf': fakeProgram(),
    'macro.docx': makeZip(docxParts('<w:p><w:r><w:t>Enable content to view.</w:t></w:r></w:p>', [{ name: 'word/vbaProject.bin', data: filler(256, 9) }], macroTypes)),
    // 20 MB of spaces in a file of a few kilobytes.
    'bomb.docx': makeZip(docxParts('').map((part) => (part.name === 'word/document.xml' ? { ...part, data: new Uint8Array(20 * 1024 * 1024).fill(0x20) } : part))),
    // The same idea, but the directory claims the part is 1,000 bytes long.
    'lying-bomb.docx': makeZip(docxParts('').map((part) => (part.name === 'word/document.xml' ? { ...part, data: new Uint8Array(5 * 1024 * 1024).fill(0x20), declaredSize: 1000 } : part))),
    'nested.zip': nestedArchive(12),
    'embedded-archive.docx': makeZip(docxParts('<w:p><w:r><w:t>See the attached archive.</w:t></w:r></w:p>', [{ name: 'word/embeddings/inner.zip', data: nestedArchive(3), store: true }])),
    // 2,000 rows, one of them carrying markup that must stay text wherever the sheet is shown.
    'big-sheet.xlsx': makeZip(
      xlsxParts().map((part) =>
        part.name === 'xl/worksheets/sheet1.xml'
          ? {
              ...part,
              data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${Array.from({ length: 2000 }, (_, i) => {
                const r = i + 1;
                const label = r === 3 ? '&lt;img src=x onerror=&quot;window.__pwned=1&quot;&gt;&lt;script&gt;window.__pwned=1&lt;/script&gt;' : `Row ${r}`;
                return `<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>${label}</t></is></c><c r="B${r}"><v>${r * 2}</v></c></row>`;
              }).join('')}</sheetData></worksheet>`,
            }
          : part,
      ),
    ),
    'entity-bomb.docx': makeZip(docxParts('').map((part) => (part.name === 'word/document.xml' ? { ...part, data: ENTITY_BOMB } : part))),
  };
}

export const FIXTURE_DIR = dirname(fileURLToPath(import.meta.url));

if (process.argv[1] !== undefined && /[\\/]make\.ts$/.test(process.argv[1])) {
  mkdirSync(FIXTURE_DIR, { recursive: true });
  for (const [name, bytes] of Object.entries(buildFixtures())) writeFileSync(join(FIXTURE_DIR, name), bytes);
}
