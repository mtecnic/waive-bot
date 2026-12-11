import { describe, expect, it } from 'vitest';
import { FORMAT_TABLE, PARSER_LIMITS, blockedKindForName, formatForName } from '../../../src/shared/attachments';
import type { Budget } from '../../../src/parser-child/budget';
import { ParseFailure } from '../../../src/parser-child/budget';
import { wordTextToBlocks } from '../../../src/parser-child/doc';
import { openOle } from '../../../src/parser-child/ole';
import { decodeRk } from '../../../src/parser-child/xls';
import { docStreams, latin1, makeDoc, makeOle, makePpt, makeXls, pptStreams, rkInt, utf16le, xlsStream } from '../../fixtures/docs/legacyOffice';
import { filler } from '../../fixtures/docs/make';
import { extract, preview, run, sniff, textOf } from './helpers';

/**
 * The readers for Word, Excel and PowerPoint files from before 2007. Every
 * file here is written by test/fixtures/docs/legacyOffice.ts from nothing.
 * The same readers were also tried by hand on files saved by LibreOffice;
 * that is not part of the automated tests (no such file is in the repository).
 */

const budget: Budget = { limits: PARSER_LIMITS, check: () => undefined };

function failure(action: () => unknown): ParseFailure {
  try {
    action();
  } catch (err) {
    if (err instanceof ParseFailure) return err;
    throw err;
  }
  throw new Error('expected a refusal');
}

describe('the compound file (the container of old Office files)', () => {
  const small = latin1('a small stream, kept in the 64-byte sectors');
  const large = filler(10_000, 7);

  it('lists streams by path and reads small and large ones back byte for byte', () => {
    const ole = openOle(makeOle([{ name: 'Small', data: small }, { name: 'Large', data: large }, { name: 'Folder/Inner/Deep', data: latin1('deep') }, { name: 'Empty', data: new Uint8Array() }]), budget);
    expect(ole.entries.map((entry) => `${entry.kind}:${entry.path}`).sort()).toEqual(['storage:Folder', 'storage:Folder/Inner', 'stream:Empty', 'stream:Folder/Inner/Deep', 'stream:Large', 'stream:Small']);
    const read = (path: string): Uint8Array => {
      const entry = ole.find(path);
      if (entry === undefined) throw new Error(`no ${path}`);
      return ole.read(entry, 1024 * 1024);
    };
    expect(Array.from(read('Small'))).toEqual(Array.from(small));
    expect(Buffer.from(read('Large')).equals(Buffer.from(large))).toBe(true);
    expect(new TextDecoder().decode(read('Folder/Inner/Deep'))).toBe('deep');
    expect(read('Empty').length).toBe(0);
    // Names are compared without regard to case; a folder is not a stream.
    expect(ole.find('small')?.name).toBe('Small');
    expect(ole.find('Folder')).toBeUndefined();
    expect(ole.find('Missing')).toBeUndefined();
  });

  it('refuses a stream over the size it is asked to stay under', () => {
    const ole = openOle(makeOle([{ name: 'Large', data: large }]), budget);
    const entry = ole.find('Large');
    if (entry === undefined) throw new Error('no entry');
    expect(failure(() => ole.read(entry, 9999)).reason).toBe('too-large');
  });

  it('ends on a chain of sectors that runs in a circle instead of following it for ever', () => {
    // The large stream's first sector is made to point at itself.
    const bytes = makeOle([{ name: 'Large', data: large }], {
      patchFat: (fat) => {
        const first = fat.length - Math.ceil(large.length / 512);
        fat[first] = first;
      },
    });
    const ole = openOle(bytes, budget);
    const entry = ole.find('Large');
    if (entry === undefined) throw new Error('no entry');
    expect(failure(() => ole.read(entry, 1024 * 1024)).reason).toBe('malformed');
  });

  it('refuses a stream that says it is larger than the file, a chain that leaves the file, and a file cut short', () => {
    const claimed = openOle(makeOle([{ name: 'Large', data: large }], { claimSize: { Large: 50_000_000 } }), budget);
    const entry = claimed.find('Large');
    if (entry === undefined) throw new Error('no entry');
    expect(failure(() => claimed.read(entry, 100_000_000)).reason).toBe('malformed');

    const outside = makeOle([{ name: 'Large', data: large }], {
      patchFat: (fat) => {
        fat[fat.length - 3] = 90_000;
      },
    });
    const ole = openOle(outside, budget);
    const lost = ole.find('Large');
    if (lost === undefined) throw new Error('no entry');
    expect(failure(() => ole.read(lost, 1024 * 1024)).reason).toBe('malformed');

    const whole = makeOle([{ name: 'Large', data: large }]);
    expect(failure(() => openOle(whole.subarray(0, 700), budget)).reason).toBe('malformed');
    expect(failure(() => openOle(new Uint8Array(100), budget)).reason).toBe('malformed');
  });

  it('refuses a directory whose entries point at each other in a circle', () => {
    const bytes = makeOle([{ name: 'A', data: small }, { name: 'B', data: small }]);
    // Directory entry 2 (B) gets entry 1 (A) as its right-hand neighbour; A already has B.
    const directoryAt = 512 * 2;
    new DataView(bytes.buffer).setUint32(directoryAt + 2 * 128 + 72, 1, true);
    expect(failure(() => openOle(bytes, budget)).reason).toBe('malformed');
  });
});

describe('old Word files (.doc)', () => {
  it('reads text stored one byte and two bytes per character, in the order the piece table gives', async () => {
    const bytes = makeDoc({
      pieces: [
        { text: 'Invoice 2041 for Northwind Traders\r', compressed: true },
        { text: 'Größe: 東京 office – “agreed”\r' },
        { text: 'Café total: 1,250.00 \u0080\r', compressed: true },
      ],
    });
    const result = await extract('letter.doc', bytes);
    expect(result).toMatchObject({ ok: true, format: 'doc', warnings: [] });
    // Byte 0x80 of a one-byte piece is the euro sign of Windows-1252.
    expect(textOf(result)).toBe('Invoice 2041 for Northwind Traders\n\nGröße: 東京 office – “agreed”\n\nCafé total: 1,250.00 €');
    expect(await sniff('letter.doc', bytes)).toMatchObject({ detected: 'doc', declared: 'doc', mismatch: false, macro: false, encrypted: false });
  });

  it('keeps what a field shows and drops its instruction; makes a table of cell marks; drops marks for pictures', async () => {
    const body =
      'See \u0013 HYPERLINK "https://example.com/terms" \u0014our terms\u0015 for details.\r' +
      'Name\u0007Amount\u0007\u0007Anna\u000712.50\u0007\u0007' +
      'After the table\u0001 and a soft\u001fhy\u001ephen.\u000b' +
      'Page \u0013 PAGE \u00143\u0015\r';
    const result = await extract('fields.doc', makeDoc({ pieces: [{ text: body }] }));
    expect(textOf(result)).toBe('See our terms for details.\n\n| Name | Amount |\n| --- | --- |\n| Anna | 12.50 |\n\nAfter the table and a softhy-phen.\n\nPage 3');
    expect(textOf(result)).not.toContain('HYPERLINK');
  });

  it('puts footnotes and endnotes under their own heading and leaves headers out', async () => {
    const result = await extract(
      'notes.doc',
      makeDoc({ pieces: [{ text: 'Body text\u0002.\r', compressed: true }], footnotes: '\u0002 First footnote\r', headers: 'Company header\r', endnotes: '\u0002 An endnote\r', textboxes: 'Text in a box\r' }),
    );
    expect(textOf(result)).toBe('Body text.\n\nText in a box\n\n## Footnotes\n\nFirst footnote\nAn endnote');
  });

  it('shows a preview as paragraphs and tables and says what an old file cannot show', async () => {
    const reply = await preview('old.doc', makeDoc({ pieces: [{ text: 'Hello\rA\u0007B\u0007\u0007' }] }));
    if (!reply.ok) throw new Error(reply.message);
    expect(reply.doc.format).toBe('doc');
    expect(reply.doc.blocks).toEqual([
      { kind: 'paragraph', text: 'Hello' },
      { kind: 'table', rows: [['A', 'B']], moreRows: 0, moreCols: 0 },
    ]);
    expect(reply.doc.notes.join(' ')).toContain('older Word file');
  });

  it('refuses an encrypted file in plain words, and a file older than Word 97', async () => {
    const locked = makeDoc({ pieces: [{ text: 'secret\r' }], encrypted: true });
    expect(await sniff('locked.doc', locked)).toMatchObject({ detected: 'doc', encrypted: true });
    expect(await extract('locked.doc', locked)).toMatchObject({ ok: false, reason: 'encrypted', message: 'This document is protected with a password, so it could not be read.' });
    const old = await extract('word6.doc', makeDoc({ pieces: [{ text: 'old\r' }], version: 100 }));
    expect(old).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(!old.ok && old.message).toContain('older than Word 97');
  });

  it('refuses a piece table that names the same text over and over (a small file that unpacks to a huge one)', async () => {
    const bytes = makeDoc({ pieces: [{ text: 'x'.repeat(60_000), compressed: true }], repeatLastPiece: 200 });
    expect(bytes.length).toBeLessThan(100_000);
    expect(await extract('bomb.doc', bytes)).toMatchObject({ ok: false, reason: 'too-large' });
  });

  it('refuses a broken piece table and a document without its table stream as damaged, not with a crash', async () => {
    const streams = docStreams({ pieces: [{ text: 'Hello\r' }] });
    const table = streams[1];
    if (table === undefined) throw new Error('no table stream');
    // The piece table's size is made to say more than the stream holds.
    const broken = table.data.slice();
    new DataView(broken.buffer).setUint32(64 + 6, 0x00ffffff, true);
    expect(await extract('broken.doc', makeOle([streams[0] ?? table, { name: '1Table', data: broken }]))).toMatchObject({ ok: false, reason: 'malformed' });
    // A piece that points past the end of the main stream.
    const far = docStreams({ pieces: [{ text: 'Hello\r' }] });
    const farTable = (far[1]?.data ?? new Uint8Array()).slice();
    new DataView(farTable.buffer).setUint32(64 + 11 + 8 + 2, 0x00ffff00, true);
    expect(await extract('far.doc', makeOle([far[0] ?? table, { name: '1Table', data: farTable }]))).toMatchObject({ ok: false, reason: 'malformed' });
  });

  it('stops within its time when the clock runs out', async () => {
    const bytes = makeDoc({ pieces: [{ text: 'Hello\r' }] });
    let now = 0;
    const outcome = await run('extract', 'slow.doc', bytes, { wallMs: 1000 });
    expect(outcome.reply.ok).toBe(true);
    const { runJob } = await import('../../../src/parser-child/run');
    const late = await runJob({ mode: 'extract', sha256: 'a'.repeat(64), declaredName: 'slow.doc' }, bytes, { ...PARSER_LIMITS, wallMs: 1000 }, { now: () => (now += 400) });
    expect(late.reply).toMatchObject({ ok: false, reason: 'timeout' });
  });

  it('turns Word’s marks into blocks', () => {
    const caps = { rows: 10, cols: 10 };
    expect(wordTextToBlocks('One\rTwo\u000cThree', caps)).toEqual([
      { kind: 'paragraph', text: 'One' },
      { kind: 'paragraph', text: 'Two' },
      { kind: 'paragraph', text: 'Three' },
    ]);
    // A field inside a field: only what is shown stays.
    expect(wordTextToBlocks('\u0013 IF \u0013 PAGE \u00142\u0015 = 2 \u0014shown\u0015\r', caps)).toEqual([{ kind: 'paragraph', text: 'shown' }]);
    // More rows than the cap are counted, not kept.
    const rows = Array.from({ length: 12 }, (_, i) => `r${i}\u0007x\u0007\u0007`).join('');
    const table = wordTextToBlocks(rows, caps)[0];
    expect(table).toMatchObject({ kind: 'table', moreRows: 2 });
  });
});

describe('old Excel files (.xls)', () => {
  const shared = ['Item', 'Qty', 'Price', 'Green tea', 'Größe 東京', 'Total'];
  const book = {
    shared,
    styles: ['yyyy-mm-dd', '0.00'],
    sheets: [
      {
        name: 'Orders',
        cells: [
          { row: 0, col: 0, shared: 0 },
          { row: 0, col: 1, shared: 1 },
          { row: 0, col: 2, shared: 2 },
          { row: 0, col: 3, shared: 5 },
          { row: 1, col: 0, shared: 3 },
          { row: 1, col: 1, rk: rkInt(3) },
          { row: 1, col: 2, number: 4.5 },
          { row: 1, col: 3, formulaNumber: 13.5 },
          { row: 2, col: 0, shared: 4 },
          { row: 2, col: 1, mulrk: [rkInt(2), rkInt(1250, true)] },
          { row: 2, col: 3, number: 45291, xf: 1 },
          { row: 3, col: 0, bool: true },
          { row: 3, col: 1, error: 0x07 },
          { row: 3, col: 2, formulaText: 'joined text' },
          { row: 3, col: 3, formulaBool: false },
          { row: 4, col: 0, label: 'plain label' },
          { row: 4, col: 1, number: 0.1 + 0.2 },
        ],
      },
      { name: 'Rates & notes', hidden: true, cells: [{ row: 0, col: 0, label: 'Rate' }, { row: 0, col: 1, number: 0.19, xf: 2 }] },
      { name: 'Chart 1', type: 2, cells: [] },
    ],
  };

  it('reads sheet names, shared texts, numbers, dates, yes/no, errors and the stored results of formulas', async () => {
    const result = await extract('orders.xls', makeXls(book));
    expect(result).toMatchObject({ ok: true, format: 'xls' });
    expect(textOf(result)).toBe(
      [
        '## Sheet: Orders',
        '',
        '| Item | Qty | Price | Total |',
        '| --- | --- | --- | --- |',
        '| Green tea | 3 | 4.5 | 13.5 |',
        '| Größe 東京 | 2 | 12.5 | 2023-12-31 |',
        '| TRUE | #DIV/0! | joined text | FALSE |',
        '| plain label | 0.3 |  |  |',
        '',
        '## Sheet: Rates & notes (hidden sheet)',
        '',
        '| Rate | 0.19 |',
        '| --- | --- |',
      ].join('\n'),
    );
    expect(result.ok && result.warnings).toEqual(['1 chart sheet was left out: a chart holds no text.', 'This workbook has hidden sheets; they are included and marked.']);
    expect(await sniff('orders.xls', makeXls(book))).toMatchObject({ detected: 'xls', mismatch: false, encrypted: false });
  });

  it('reads a table of shared texts that is cut into several records, also where the cut falls inside a text', async () => {
    const texts = ['first', 'Größe 東京 and then plain letters to the end', 'third text', 'fourth'];
    const cells = texts.map((_, i) => ({ row: i, col: 0, shared: i }));
    const whole = textOf(await extract('a.xls', makeXls({ shared: texts, sheets: [{ name: 'S', cells }] })));
    expect(whole).toContain('Größe 東京 and then plain letters to the end');
    // Every cut position from the first text to the last: before a text, inside its two-byte part, inside its one-byte rest.
    const length = xlsStream({ shared: texts, sheets: [] }).length;
    let tried = 0;
    for (let cut = 9; cut < length; cut += 1) {
      const cutBook = makeXls({ shared: texts, splitSharedAt: [cut, cut + 40], sheets: [{ name: 'S', cells }] });
      expect(textOf(await extract('a.xls', cutBook)), `cut at ${cut}`).toBe(whole);
      tried += 1;
    }
    expect(tried).toBeGreaterThan(100);
  });

  it('packs and unpacks small numbers the way the format does', () => {
    expect(decodeRk(rkInt(3))).toBe(3);
    expect(decodeRk(rkInt(-7))).toBe(-7);
    expect(decodeRk(rkInt(1250, true))).toBe(12.5);
    // The other form: the upper half of a decimal number. 1.5 is 0x3FF80000 00000000.
    expect(decodeRk(0x3ff80000)).toBe(1.5);
    expect(decodeRk(0x3ff80001)).toBe(0.015);
  });

  it('reads dates in the 1904 system and treats only date formats as dates', async () => {
    const result = await extract('mac.xls', makeXls({ date1904: true, styles: ['d/m/yy', '#,##0'], sheets: [{ name: 'S', cells: [{ row: 0, col: 0, number: 1, xf: 1 }, { row: 0, col: 1, number: 45291, xf: 2 }] }] }));
    expect(textOf(result)).toBe('## Sheet: S\n\n| 1904-01-02 | 45291 |\n| --- | --- |');
  });

  it('shows a preview as one table per sheet', async () => {
    const reply = await preview('orders.xls', makeXls(book));
    if (!reply.ok) throw new Error(reply.message);
    expect(reply.doc.blocks.map((block) => (block.kind === 'table' ? block.name : block.kind))).toEqual(['Orders', 'Rates & notes (hidden sheet)']);
  });

  it('refuses a workbook with a password, one with macro sheets, and one older than Excel 97', async () => {
    const locked = makeXls({ ...book, encrypted: true });
    expect(await sniff('locked.xls', locked)).toMatchObject({ detected: 'xls', encrypted: true });
    expect(await extract('locked.xls', locked)).toMatchObject({ ok: false, reason: 'encrypted', message: 'This document is protected with a password, so it could not be read.' });
    const macro = await extract('macro.xls', makeXls({ sheets: [{ name: 'Macro1', type: 1, cells: [{ row: 0, col: 0, label: '=EXEC("calc")' }] }] }));
    expect(macro).toMatchObject({ ok: false, reason: 'macro' });
    const old = await extract('excel95.xls', makeXls({ version: 0x0500, streamName: 'Book', sheets: [{ name: 'S', cells: [] }] }));
    expect(old).toMatchObject({ ok: false, reason: 'unsupported' });
    expect(!old.ok && old.message).toContain('older than Excel 97');
  });

  it('answers a cut-off or scrambled workbook with a refusal or with what could be read, never with a crash', async () => {
    const stream = xlsStream(book);
    for (const cut of [10, 60, 200, stream.length - 30]) {
      const result = await extract('cut.xls', makeOle([{ name: 'Workbook', data: stream.subarray(0, cut) }]));
      expect(['malformed', 'unsupported', undefined]).toContain(result.ok ? undefined : result.reason);
    }
    for (let seed = 1; seed <= 25; seed += 1) {
      const noisy = stream.slice();
      const noise = filler(40, seed);
      for (let i = 0; i < 20; i += 1) noisy[30 + (((noise[i * 2] ?? 0) << 8) | (noise[i * 2 + 1] ?? 0)) % (noisy.length - 30)] = noise[i] ?? 0;
      const result = await extract('noise.xls', makeOle([{ name: 'Workbook', data: noisy }]));
      if (!result.ok) expect(['malformed', 'unsupported', 'encrypted', 'macro', 'too-large'], `seed ${seed}: ${result.message}`).toContain(result.reason);
    }
  });
});

describe('old PowerPoint files (.ppt)', () => {
  const deck = {
    slides: [
      {
        texts: [
          { kind: 0, text: 'Welcome' },
          { kind: 1, text: 'Autumn update for the shop\rSecond point\u000bsame point, next line', bytes: true },
          { kind: 4, text: '*', placeholder: 8 },
          { kind: 4, text: 'Confidential', placeholder: 9 },
        ],
        notes: 'Thank everyone for coming.',
      },
      {
        texts: [
          { kind: 0, text: 'Pricing 東京', outline: true },
          { kind: 1, text: 'Starter: 9 per month\rTeam: 29 per month', outline: true },
          { kind: 4, text: 'A loose text box' },
        ],
      },
    ],
  };

  it('reads titles, body text and notes slide by slide, and leaves out the date, number and footer placeholders', async () => {
    const result = await extract('deck.ppt', makePpt(deck));
    expect(result).toMatchObject({ ok: true, format: 'ppt', warnings: [] });
    expect(textOf(result)).toBe(
      '## Slide 1: Welcome\n\nAutumn update for the shop\nSecond point\nsame point, next line\n\nNotes: Thank everyone for coming.\n\n## Slide 2: Pricing 東京\n\nStarter: 9 per month\nTeam: 29 per month\nA loose text box',
    );
    expect(await sniff('deck.ppt', makePpt(deck))).toMatchObject({ detected: 'ppt', mismatch: false, encrypted: false });
  });

  it('reads the current state of a file that still holds an earlier one', async () => {
    const result = await extract('saved-twice.ppt', makePpt({ ...deck, earlier: [{ texts: [{ kind: 0, text: 'A slide that was deleted' }] }] }));
    expect(textOf(result)).not.toContain('deleted');
    expect(textOf(result)).toContain('## Slide 1: Welcome');
    expect(textOf(result)).toContain('## Slide 2: Pricing 東京');
  });

  it('still finds the slides when the stream that names the newest index is missing', async () => {
    const result = await extract('no-index.ppt', makePpt({ ...deck, noCurrentUser: true }));
    expect(textOf(result)).toContain('## Slide 1: Welcome\n\nAutumn update for the shop');
    expect(textOf(result)).toContain('## Slide 2: Pricing 東京');
  });

  it('shows a preview as slides', async () => {
    const reply = await preview('deck.ppt', makePpt(deck));
    if (!reply.ok) throw new Error(reply.message);
    expect(reply.doc.blocks[0]).toEqual({ kind: 'slide', n: 1, title: 'Welcome', lines: ['Autumn update for the shop', 'Second point', 'same point, next line'], notes: 'Thank everyone for coming.' });
    expect(reply.doc.blocks).toHaveLength(2);
  });

  it('refuses an encrypted presentation in plain words', async () => {
    const locked = makePpt({ ...deck, encrypted: true });
    expect(await sniff('locked.ppt', locked)).toMatchObject({ detected: 'ppt', encrypted: true });
    expect(await extract('locked.ppt', locked)).toMatchObject({ ok: false, reason: 'encrypted', message: 'This document is protected with a password, so it could not be read.' });
  });

  it('refuses a presentation that says it carries program code, and reads none of its text', async () => {
    // PowerPoint keeps macros inside the document itself, not in a storage the container shows.
    const withMacros = makePpt({ ...deck, macros: true });
    const result = await extract('show.ppt', withMacros);
    expect(result).toMatchObject({ ok: false, reason: 'macro', message: 'This presentation contains macros (small programs). Documents with macros are never opened.' });
    expect(await preview('show.ppt', withMacros)).toMatchObject({ ok: false, reason: 'macro' });
    expect(JSON.stringify(result)).not.toContain('Welcome');
  });

  it('answers a cut-off or scrambled presentation with a refusal or with what could be read, never with a crash', async () => {
    const streams = pptStreams(deck);
    const main = streams[0]?.data ?? new Uint8Array();
    const user = streams[1];
    if (user === undefined) throw new Error('no current user stream');
    for (const cut of [4, 100, Math.floor(main.length / 2), main.length - 10]) {
      const result = await extract('cut.ppt', makeOle([{ name: 'PowerPoint Document', data: main.subarray(0, cut) }, user]));
      if (!result.ok) expect(result.reason).toBe('malformed');
    }
    for (let seed = 1; seed <= 25; seed += 1) {
      const noisy = main.slice();
      const noise = filler(60, seed);
      for (let i = 0; i < 20; i += 1) noisy[(((noise[i * 2] ?? 0) << 8) | (noise[i * 2 + 1] ?? 0)) % noisy.length] = noise[40 + i] ?? 0;
      const result = await extract('noise.ppt', makeOle([{ name: 'PowerPoint Document', data: noisy }, user]));
      if (!result.ok) expect(['malformed', 'encrypted', 'too-large', 'macro'], `seed ${seed}: ${result.message}`).toContain(result.reason);
    }
  });
});

describe('what an old Office file is, is decided by what it holds', () => {
  it('names the three formats and offers them in the file picker', () => {
    expect(formatForName('old.doc')).toBe('doc');
    expect(formatForName('template.dot')).toBe('doc');
    expect(formatForName('Budget.XLS')).toBe('xls');
    expect(formatForName('show.pps')).toBe('ppt');
    for (const name of ['old.doc', 'old.xls', 'old.ppt']) expect(blockedKindForName(name)).toBeNull();
    expect(blockedKindForName('letter.rtf')).toBe('legacy-office');
    expect(FORMAT_TABLE.filter((row) => ['doc', 'xls', 'ppt'].includes(row.format)).every((row) => row.picker)).toBe(true);
  });

  it('a workbook named .doc is read as the workbook it is, and the mismatch is said', async () => {
    const bytes = makeXls({ sheets: [{ name: 'S', cells: [{ row: 0, col: 0, label: 'cell' }] }] });
    expect(await sniff('report.doc', bytes)).toMatchObject({ detected: 'xls', declared: 'doc', mismatch: true });
    const result = await extract('report.doc', bytes);
    expect(result).toMatchObject({ ok: true, format: 'xls' });
    expect(result.ok && result.warnings[0]).toBe('The name of this file does not match what it contains.');
  });

  it('an old document that carries program code is refused as a macro document, and none of its text is read', async () => {
    const streams = [...docStreams({ pieces: [{ text: 'Enable content to see this document\r' }] }), { name: 'Macros/VBA/dir', data: utf16le('Sub AutoOpen()') }];
    const bytes = makeOle(streams);
    expect(await sniff('invoice.doc', bytes)).toMatchObject({ detected: 'macro-office', macro: true });
    expect(await extract('invoice.doc', bytes)).toMatchObject({ ok: false, reason: 'macro' });
    const workbook = makeOle([{ name: 'Workbook', data: xlsStream({ sheets: [{ name: 'S', cells: [] }] }) }, { name: '_VBA_PROJECT_CUR/VBA/dir', data: utf16le('x') }]);
    expect(await extract('book.xls', workbook)).toMatchObject({ ok: false, reason: 'macro' });
  });

  it('a compound file that is none of the three is still an old file that is not read', async () => {
    const other = makeOle([{ name: 'Contents', data: latin1('a publisher file, say') }]);
    expect(await sniff('flyer.pub', other)).toMatchObject({ detected: 'legacy-office' });
    const result = await extract('flyer.pub', other);
    expect(result).toMatchObject({ ok: false, reason: 'legacy-office' });
    expect(!result.ok && result.message).toContain('Word, Excel and PowerPoint files from before 2007 are');
  });

  it('a file with the right first bytes and nothing behind them is refused as damaged when it is named like a document', async () => {
    const stub = new Uint8Array(600);
    stub.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    expect(await extract('broken.doc', stub)).toMatchObject({ ok: false, reason: 'malformed' });
    expect(await extract('broken.bin', stub)).toMatchObject({ ok: false });
  });
});
