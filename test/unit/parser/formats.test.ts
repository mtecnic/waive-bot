import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { FORMAT_TABLE, PARSER_LIMITS, PREVIEW_CAPS } from '../../../src/shared/attachments';
import type { PreviewBlock } from '../../../src/shared/attachments';
import { TableBuilder, blocksToMarkdown, markdownTable } from '../../../src/parser-child/blocks';
import { detectDelimiter } from '../../../src/parser-child/delimited';
import { encodePng } from '../../../src/parser-child/png';
import { isDateFormatCode, serialToDate } from '../../../src/parser-child/xlsx';
import { DOCX_BODY, FIXTURE_DIR, buildFixtures, docxParts, makePdf, makeZip, testImage, xlsxParts } from '../../fixtures/docs/make';
import { makeDoc, makePpt, makeXls } from '../../fixtures/docs/legacyOffice';
import { extract, fixture, preview, run, text, textOf } from './helpers';

describe('fixtures', () => {
  it('every file the generator makes is in the folder (run `node test/fixtures/docs/make.ts` after changing it)', () => {
    for (const name of Object.keys(buildFixtures())) expect(existsSync(join(FIXTURE_DIR, name)), name).toBe(true);
  });
});

describe('E13, P-310: each format yields its text in a fixed shape', () => {
  it('PDF: text per page under "## Page N"', async () => {
    const result = await extract('text.pdf');
    expect(result).toMatchObject({ ok: true, format: 'pdf', pages: 2, warnings: [] });
    expect(textOf(result)).toBe('## Page 1\n\nInvoice 2041 for Northwind Traders\nTotal due: 1,250.00 EUR\n\n## Page 2\n\nPayment within 30 days.');
    expect(result.ok && result.textlessPages).toBeUndefined();
  });

  it('PDF: pages without text are listed in one note, returned as textlessPages, and their largest picture comes back as a PNG', async () => {
    const outcome = await run('extract', 'mixed.pdf', fixture('mixed.pdf'));
    const result = outcome.reply;
    if (!result.ok || !('text' in result)) throw new Error('expected text');
    expect(result.text).toBe('*Note: page 2 had no text that could be read (it may be a scan or a picture).*\n\n## Page 1\n\nCover sheet\n\n## Page 3\n\nLast page');
    expect(result.textlessPages).toEqual([2]);
    expect(result.pages).toBe(3);
    expect(outcome.pageImages?.map((image) => [image.page, image.mediaType])).toEqual([[2, 'image/png']]);

    // The picture is the one that was put into the file: decode the PNG by hand and compare the pixels.
    const png = outcome.pageImages?.[0]?.bytes ?? new Uint8Array();
    expect(Array.from(png.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(png.buffer, png.byteOffset);
    expect([view.getUint32(16), view.getUint32(20), png[24], png[25]]).toEqual([32, 32, 8, 2]);
    const idatLength = view.getUint32(33);
    const raw = inflateSync(png.subarray(41, 41 + idatLength));
    const original = testImage(32, 32);
    const row = 1 + 32 * 3;
    for (const y of [0, 7, 31]) expect(Array.from(raw.subarray(y * row + 1, (y + 1) * row))).toEqual(Array.from(original.subarray(y * 96, (y + 1) * 96)));
  });

  it('PDF: an image-only file is all text-less pages and still an answer, not a failure', async () => {
    const outcome = await run('extract', 'scan.pdf', fixture('scan.pdf'));
    expect(outcome.reply).toMatchObject({ ok: true, format: 'pdf', pages: 1, textlessPages: [1], text: '*Note: page 1 had no text that could be read (it may be a scan or a picture).*' });
    expect(outcome.pageImages).toHaveLength(1);
  });

  it('PDF: a password-protected file is "encrypted", and the early check already flags it', async () => {
    const result = await extract('encrypted.pdf');
    expect(result).toMatchObject({ ok: false, reason: 'encrypted', sniff: { detected: 'pdf', encrypted: true } });
  });

  it('PDF: more pages than the limit is refused, not cut', async () => {
    const result = await extract('text.pdf', fixture('text.pdf'), { maxPdfPages: 1 });
    expect(result).toMatchObject({ ok: false, reason: 'too-large' });
  });

  it('DOCX: headings, bulleted and numbered lists, a table and footnotes are kept', async () => {
    const result = await extract('sample.docx');
    expect(textOf(result)).toBe(
      [
        '# Quarterly report',
        'Sales grew by 12 % & costs fell[^2].',
        '## Next steps',
        '- Call the supplier\n- Order packaging\n1. First numbered\n2. Second numbered',
        '| Item | Price |\n| --- | --- |\n| Tea \\| green | 4.50 |',
        'Closing line.',
        '## Footnotes',
        '[^2]: Compared with the same quarter last year.',
      ].join('\n\n'),
    );
  });

  it('DOCX: nested list levels restart, a table in a cell is flattened, a text box is read once, deleted text is not read', async () => {
    const body =
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>one</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>inner a</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>two</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>inner b</w:t></w:r></w:p>' +
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>outer</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>in1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>in2</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:tc></w:tr></w:tbl>' +
      '<w:p><w:r><w:t>Before box.</w:t></w:r><w:r><mc:AlternateContent xmlns:mc="x"><mc:Choice><w:txbxContent><w:p><w:r><w:t>In the box</w:t></w:r></w:p></w:txbxContent></mc:Choice><mc:Fallback><w:txbxContent><w:p><w:r><w:t>In the box</w:t></w:r></w:p></w:txbxContent></mc:Fallback></mc:AlternateContent></w:r></w:p>' +
      '<w:p><w:r><w:t>kept</w:t></w:r><w:del><w:r><w:delText>removed</w:delText></w:r></w:del><w:r><w:br/><w:t>next line</w:t><w:tab/><w:t>after tab</w:t></w:r></w:p>';
    const result = await extract('nested.docx', makeZip(docxParts(body)));
    const out = textOf(result);
    expect(out).toContain('1. one\n  1. inner a\n2. two\n  1. inner b');
    expect(out).toContain('| outer in1 \\| in2 |');
    expect(out.match(/In the box/g)).toHaveLength(1);
    expect(out).toContain('kept\nnext line\tafter tab');
    expect(out).not.toContain('removed');
  });

  it('XLSX: shared strings, sheet names, cached formula values, dates from number formats, one table per sheet, what is left out is counted', async () => {
    const result = await extract('sample.xlsx');
    expect(textOf(result)).toBe(
      [
        '## Sheet: Orders',
        '| Item | Qty | Price | Total / date |\n| --- | --- | --- | --- |\n| Green tea | 3 | 4.5 | 13.5 |\n| Coffee | 2 | 0.3 | 2023-12-31 |\n| TRUE |  |  |  |',
        '[28 more columns were left out.]',
        '## Sheet: Notes & rates (hidden sheet)',
        '| Rate | 0.19 |\n| --- | --- |',
      ].join('\n\n'),
    );
    expect(result.ok && result.warnings).toEqual(['This workbook has hidden sheets; they are included and marked.']);
  });

  it('XLSX: rows beyond the cap are counted, and a formula with no stored result is said to be empty', async () => {
    const rows = Array.from({ length: 1205 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${i + 1}</v></c>${i === 0 ? '<c r="B1"><f>SUM(A:A)</f></c>' : ''}</row>`).join('');
    const parts = xlsxParts().map((part) => (part.name === 'xl/worksheets/sheet1.xml' ? { ...part, data: `<worksheet><sheetData>${rows}</sheetData></worksheet>` } : part));
    const result = await extract('big.xlsx', makeZip(parts));
    const out = textOf(result);
    expect(out).toContain('| 1000 |');
    expect(out).not.toContain('| 1001 |');
    expect(out).toContain('[205 more rows were left out.]');
    expect(result.ok && result.warnings[0]).toMatch(/^1 formula cell has no stored result/);
  });

  it('XLSX helpers: date formats are told from number formats, and day numbers become dates', () => {
    expect(isDateFormatCode('yyyy-mm-dd')).toBe(true);
    expect(isDateFormatCode('h:mm AM/PM')).toBe(true);
    expect(isDateFormatCode('#,##0.00')).toBe(false);
    expect(isDateFormatCode('0.00 "days"')).toBe(false);
    expect(isDateFormatCode('[Red]0.0')).toBe(false);
    expect(isDateFormatCode('General')).toBe(false);
    expect(serialToDate(45291, false)).toBe('2023-12-31');
    expect(serialToDate(45291.5, false)).toBe('2023-12-31 12:00');
    expect(serialToDate(0.25, false)).toBe('06:00');
    expect(serialToDate(0, true)).toBe('1904-01-01');
  });

  it('PPTX: slides in deck order with titles, text and notes; page furniture is left out', async () => {
    const result = await extract('sample.pptx');
    expect(textOf(result)).toBe('## Slide 1: Welcome\n\nAutumn update for the shop\n\nNotes: Thank everyone for coming.\n\n## Slide 2: Pricing\n\nStarter: 9 per month\nTeam: 29 per month');
  });

  it('CSV: the delimiter is detected and quoting honoured; TSV is split on tabs', async () => {
    expect(textOf(await extract('sample.csv'))).toBe('| Name | City | Note |\n| --- | --- | --- |\n| Meyer; Anna | Berlin | said "hello" and left |\n| Okafor | Lagos |\n'.trimEnd().replace('| Okafor | Lagos |', '| Okafor | Lagos |  |'));
    expect(detectDelimiter('a,b,c\n1,2,3\n')).toBe(',');
    expect(detectDelimiter('a|b\n1|2\n')).toBe('|');
    expect(detectDelimiter('"x,y";b\n"1,2";2\n')).toBe(';');
    expect(textOf(await extract('t.tsv', text('a\tb, c\n1\t2\n')))).toBe('| a | b, c |\n| --- | --- |\n| 1 | 2 |');
  });

  it('HTML: scripts and styles are removed, headings and list items kept', async () => {
    const html = '<html><head><title>Price list</title><style>p{color:red}</style></head><body><script>steal()</script><h1>Prices</h1><p>Tea &amp; coffee&nbsp;&euro;4</p><ul><li>One</li><li>Two</li></ul><script>never closed';
    const out = textOf(await extract('page.html', text(html)));
    expect(out).toBe('# Price list\n\n# Prices\n\nTea & coffee €4\n\n- One\n- Two');
    expect(out).not.toMatch(/steal|color|never closed/);
  });

  it('code and config come back fenced, with a fence the content cannot close; plain text and Markdown come back as they are', async () => {
    expect(textOf(await extract('settings.json', text('{"a": 1}\n')))).toBe('```json\n{"a": 1}\n```');
    expect(textOf(await extract('tool.py', text('print("```")\n')))).toBe('````py\nprint("```")\n````');
    expect(textOf(await extract('conf.yaml', text('a: 1\n')))).toBe('```yaml\na: 1\n```');
    expect(textOf(await extract('notes.md', text('# Title\n\n- item\n')))).toBe('# Title\n\n- item\n');
    expect(textOf(await extract('notes.txt', text('café\r\nline two')))).toBe('café\nline two');
    // UTF-16 with a byte-order mark, and text that is not valid UTF-8, are still text.
    expect(textOf(await extract('wide.txt', new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00])))).toBe('hi');
    expect(textOf(await extract('old.txt', new Uint8Array([0x63, 0x61, 0x66, 0xe9])))).toBe('café');
  });

  it('a picture is an answer with no text: it is passed on by reference by whoever asked', async () => {
    const png = encodePng(testImage(4, 4), 4, 4, 3) ?? new Uint8Array();
    expect(await extract('photo.png', png)).toMatchObject({ ok: true, format: 'png', text: '', sniff: { detected: 'png', mismatch: false } });
  });

  it('every format in the table has a reader: none falls through as unsupported', async () => {
    const samples: Record<string, Uint8Array> = {
      pdf: fixture('text.pdf'),
      docx: fixture('sample.docx'),
      xlsx: fixture('sample.xlsx'),
      pptx: fixture('sample.pptx'),
      doc: makeDoc({ pieces: [{ text: 'plain words\r' }] }),
      xls: makeXls({ sheets: [{ name: 'S', cells: [{ row: 0, col: 0, label: 'plain words' }] }] }),
      ppt: makePpt({ slides: [{ texts: [{ kind: 0, text: 'plain words' }] }] }),
      png: encodePng(testImage(2, 2), 2, 2, 3) ?? new Uint8Array(),
      jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]),
      gif: text('GIF89a........'),
      webp: text('RIFF....WEBPVP8 '),
    };
    for (const row of FORMAT_TABLE) {
      // Scripts are refused by name when they are text; the "code" row is checked with an extension that is not one.
      const ext = row.format === 'code' ? 'py' : row.extensions[0];
      const result = await extract(`file.${ext}`, samples[row.format] ?? text('plain words\n'));
      expect(result, row.format).toMatchObject({ ok: true, format: row.format });
    }
  });

  it('text that is too long for one file is refused, not silently cut (the caller does the one visible cut)', async () => {
    const result = await extract('long.txt', text('word '.repeat(1000)), { maxOutputChars: 1000 });
    expect(result).toMatchObject({ ok: false, reason: 'too-large' });
  });
});

describe('tables and the PNG writer', () => {
  it('a table is as wide as its widest row, pipes and line breaks in cells cannot break it, long cells are clipped', () => {
    expect(markdownTable([['a'], ['b', 'c|d\ne']])).toBe('| a |  |\n| --- | --- |\n| b | c\\|d e |');
    const builder = new TableBuilder({ rows: 2, cols: 2 });
    builder.add(['1', '2', '3']);
    builder.add(new Map([[0, 'x'.repeat(600)]]));
    builder.add(['dropped']);
    builder.add(['', '']);
    expect(builder.rows[0]).toEqual(['1', '2']);
    expect(builder.rows[1]?.[0]).toHaveLength(500);
    expect([builder.moreRows, builder.moreCols]).toEqual([1, 1]);
    expect(blocksToMarkdown([{ kind: 'table', rows: builder.rows.slice(0, 1), moreRows: 1, moreCols: 1 }])).toBe('| 1 | 2 |\n| --- | --- |\n\n[1 more row and 1 more column were left out.]');
  });

  it('the PNG writer refuses numbers that do not describe the pixels', () => {
    expect(encodePng(new Uint8Array(11), 2, 2, 3)).toBeNull();
    expect(encodePng(new Uint8Array(12), 2, 2, 5)).toBeNull();
    expect(encodePng(new Uint8Array(12), 0, 2, 3)).toBeNull();
    expect(encodePng(new Uint8Array(4), 2, 2, 1)).not.toBeNull();
  });
});

describe('P-306: the preview is structured data under caps, never markup', () => {
  const blocks = async (name: string, bytes?: Uint8Array): Promise<PreviewBlock[]> => {
    const result = await preview(name, bytes);
    if (!result.ok) throw new Error(result.message);
    return result.doc.blocks;
  };

  it('DOCX: headings, paragraphs, list items and tables as plain values', async () => {
    const result = await preview('sample.docx');
    expect(result).toMatchObject({ ok: true, doc: { title: 'sample.docx', format: 'docx', notes: [] } });
    expect(await blocks('sample.docx')).toEqual([
      { kind: 'heading', level: 1, text: 'Quarterly report' },
      { kind: 'paragraph', text: 'Sales grew by 12 % & costs fell[^2].' },
      { kind: 'heading', level: 2, text: 'Next steps' },
      { kind: 'paragraph', text: '• Call the supplier' },
      { kind: 'paragraph', text: '• Order packaging' },
      { kind: 'paragraph', text: '1. First numbered' },
      { kind: 'paragraph', text: '2. Second numbered' },
      { kind: 'table', rows: [['Item', 'Price'], ['Tea | green', '4.50']], moreRows: 0, moreCols: 0 },
      { kind: 'paragraph', text: 'Closing line.' },
      { kind: 'heading', level: 2, text: 'Footnotes' },
      { kind: 'paragraph', text: '[^2] Compared with the same quarter last year.' },
    ]);
  });

  it('markup inside a document stays text: nothing in a preview is an HTML string to be rendered', async () => {
    const body = '<w:p><w:r><w:t>&lt;img src=x onerror=alert(1)&gt;&lt;script&gt;alert(2)&lt;/script&gt;</w:t></w:r></w:p>';
    const out = await blocks('x.docx', makeZip(docxParts(body)));
    expect(out[0]).toEqual({ kind: 'paragraph', text: '<img src=x onerror=alert(1)><script>alert(2)</script>' });
    // Every block is one of the six known kinds with plain fields; there is no "html" field anywhere.
    const result = await preview('x.docx', makeZip(docxParts(body)));
    expect(JSON.stringify(result)).not.toMatch(/"html"/i);
    for (const block of out) expect(['heading', 'paragraph', 'table', 'slide', 'image', 'note']).toContain(block.kind);
  });

  it('XLSX: 500 rows and 50 columns per sheet, with a note for what was cut', async () => {
    const rows = Array.from({ length: 520 }, (_, i) => `<row r="${i + 1}">${Array.from({ length: 60 }, (_c, c) => `<c t="inlineStr"><is><t>r${i}c${c}</t></is></c>`).join('')}</row>`).join('');
    const parts = xlsxParts().map((part) => (part.name === 'xl/worksheets/sheet1.xml' ? { ...part, data: `<worksheet><sheetData>${rows}</sheetData></worksheet>` } : part));
    const result = await preview('big.xlsx', makeZip(parts));
    if (!result.ok) throw new Error(result.message);
    const table = result.doc.blocks[0];
    if (table?.kind !== 'table') throw new Error('expected a table');
    expect([table.name, table.rows.length, table.rows[0]?.length, table.moreRows, table.moreCols]).toEqual(['Orders', PREVIEW_CAPS.rows, PREVIEW_CAPS.cols, 20, 10]);
    expect(result.doc.notes).toContain('Sheet "Orders": 20 more rows and 10 more columns were left out.');
  });

  it('PPTX: slides with title, lines and notes; at most 100, with a note for the rest', async () => {
    expect(await blocks('sample.pptx')).toEqual([
      { kind: 'slide', n: 1, title: 'Welcome', lines: ['Autumn update for the shop'], notes: 'Thank everyone for coming.' },
      { kind: 'slide', n: 2, title: 'Pricing', lines: ['Starter: 9 per month', 'Team: 29 per month'] },
    ]);
    const slide = (n: number): string => `<p:sld xmlns:p="p" xmlns:a="a"><p:sp><p:txBody><a:p><a:r><a:t>Slide body ${n}</a:t></a:r></a:p></p:txBody></p:sp></p:sld>`;
    const count = 104;
    const deck = makeZip([
      { name: '[Content_Types].xml', data: '<Types/>' },
      { name: 'ppt/presentation.xml', data: `<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst>${Array.from({ length: count }, (_, i) => `<p:sldId id="${300 + i}" r:id="r${i}"/>`).join('')}</p:sldIdLst></p:presentation>` },
      { name: 'ppt/_rels/presentation.xml.rels', data: `<Relationships>${Array.from({ length: count }, (_, i) => `<Relationship Id="r${i}" Type="x/slide" Target="slides/s${i}.xml"/>`).join('')}</Relationships>` },
      ...Array.from({ length: count }, (_, i) => ({ name: `ppt/slides/s${i}.xml`, data: slide(i) })),
    ]);
    const result = await preview('many.pptx', deck);
    if (!result.ok) throw new Error(result.message);
    expect(result.doc.blocks.filter((block) => block.kind === 'slide')).toHaveLength(PREVIEW_CAPS.slides);
    expect(result.doc.notes).toContain('4 more slides were left out of this preview.');
  });

  it('CSV: a table under the same caps', async () => {
    const csv = Array.from({ length: 503 }, (_, i) => `${i},x`).join('\n');
    const result = await preview('rows.csv', text(csv));
    if (!result.ok) throw new Error(result.message);
    expect(result.doc.blocks[0]).toMatchObject({ kind: 'table', moreRows: 3, moreCols: 0 });
    expect(result.doc.notes).toEqual(['This table: 3 more rows were left out.']);
  });

  it('PDF: text per page, and a text-less page as its picture', async () => {
    const out = await blocks('mixed.pdf');
    expect(out.map((block) => block.kind)).toEqual(['heading', 'paragraph', 'heading', 'image', 'heading', 'paragraph']);
    expect(out[3]).toMatchObject({ kind: 'image', mediaType: 'image/png' });
    expect(out[1]).toEqual({ kind: 'paragraph', text: 'Cover sheet' });
  });

  it('embedded pictures: PNG and JPEG only, recognised by content, and only up to the cap in total; the rest is a note', async () => {
    const png = encodePng(testImage(8, 8), 8, 8, 3) ?? new Uint8Array();
    // 11 MB of picture-shaped bytes: over the 10 MB a preview may carry.
    const huge = new Uint8Array(11 * 1024 * 1024);
    huge.set(png.subarray(0, 8));
    for (let i = 8; i < huge.length; i += 1) huge[i] = (i * 31 + (i >> 8)) & 0xff;
    const doc = makeZip(
      docxParts(DOCX_BODY, [
        { name: 'word/media/image1.png', data: png, store: true },
        { name: 'word/media/image2.emf', data: text('not a picture a page can show'), store: true },
        { name: 'word/media/image3.png', data: huge, store: true },
      ]),
    );
    const result = await preview('pictures.docx', doc);
    if (!result.ok) throw new Error(result.message);
    const images = result.doc.blocks.filter((block) => block.kind === 'image');
    expect(images).toEqual([{ kind: 'image', mediaType: 'image/png', dataBase64: Buffer.from(png).toString('base64') }]);
    expect(result.doc.notes).toEqual([
      '1 picture was left out because the pictures in a preview may total 10 MB.',
      '1 picture is of a kind that is not shown in a preview (only PNG and JPEG are).',
    ]);
  });

  it('a blocked file has no preview either', async () => {
    expect(await preview('macro.docx')).toMatchObject({ ok: false, reason: 'macro' });
    expect(await preview('renamed-program.pdf')).toMatchObject({ ok: false, reason: 'blocked-type' });
  });

  it('a hostile file name becomes a harmless title', async () => {
    const result = await preview('in‮voice\n<b>.csv', text('a,b\n'));
    expect(result.ok && result.doc.title).toBe('in voice <b>.csv');
  });
});

describe('the limits a job is given are the limits it keeps', () => {
  it('uses PARSER_LIMITS by default', () => {
    expect(PARSER_LIMITS).toMatchObject({ wallMs: 20_000, heapMb: 256, maxArchiveDepth: 1 });
  });

  it('P-313: a scanned page stored as several strips is passed on with a warning that only part of it can be seen', async () => {
    const strip = (height: number) => ({ width: 40, height, rgb: testImage(40, height) });
    const pdf = makePdf([{ images: [strip(20), strip(24), strip(20)] }, { image: strip(30) }, { images: [strip(40), { width: 2, height: 2, rgb: testImage(2, 2) }] }]);
    const outcome = await run('extract', 'fax.pdf', pdf);
    if (!outcome.reply.ok || !('text' in outcome.reply)) throw new Error('not extracted');
    // One picture per page still: the largest. Page 3 holds a tiny logo beside its scan, which is not a strip.
    expect(outcome.pageImages?.map((image) => image.page)).toEqual([1, 2, 3]);
    expect(outcome.reply.warnings).toEqual(['Page 1 is stored as several pictures. Only the largest picture of the page can be looked at, so part of that page was not seen.']);
  });

  it('a generated PDF with many pages reads all of them in order', async () => {
    const pdf = makePdf(Array.from({ length: 12 }, (_, i) => ({ text: [`Page number ${i + 1}`] })));
    const out = textOf(await extract('many.pdf', pdf));
    expect(out.match(/## Page \d+/g)).toHaveLength(12);
    expect(out.endsWith('## Page 12\n\nPage number 12')).toBe(true);
  });
});
