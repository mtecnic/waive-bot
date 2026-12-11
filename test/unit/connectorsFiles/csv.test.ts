/**
 * CSV as spreadsheets really write it: quoting, line endings and the
 * byte-order mark all survive a round trip, and what is appended is the
 * rows that were asked for and nothing else.
 */
import { describe, expect, it } from 'vitest';
import { appendText, cellNumber, detectDelimiter, encodeCell, encodeRow, formulaRisk, parseCsv } from '../../../src/agent-host/connectors/files/csv';

describe('parseCsv', () => {
  it('reads commas, quotes and line breaks inside quoted cells', () => {
    const text = 'name,note,total\r\n"Smith, Ana","said ""hello""",12.50\r\n"two\r\nlines",,"3"\r\n';
    const parsed = parseCsv(text);
    expect(parsed.rows).toEqual([
      ['name', 'note', 'total'],
      ['Smith, Ana', 'said "hello"', '12.50'],
      ['two\r\nlines', '', '3'],
    ]);
    expect(parsed).toMatchObject({ delimiter: ',', eol: '\r\n', bom: false, endsWithEol: true, unterminated: false });
  });

  it('notes a byte-order mark without making it part of the first cell', () => {
    const parsed = parseCsv('﻿id,name\n1,Ana\n');
    expect(parsed.bom).toBe(true);
    expect(parsed.rows[0]).toEqual(['id', 'name']);
    expect(parsed.eol).toBe('\n');
  });

  it('knows whether the last line is closed, and takes the first line ending as the file’s own', () => {
    expect(parseCsv('a,b\n1,2')).toMatchObject({ endsWithEol: false, eol: '\n', rows: [['a', 'b'], ['1', '2']] });
    expect(parseCsv('a,b\r1,2\r')).toMatchObject({ endsWithEol: true, eol: '\r', rows: [['a', 'b'], ['1', '2']] });
    expect(parseCsv('a,b')).toMatchObject({ endsWithEol: false, eol: null, rows: [['a', 'b']] });
    expect(parseCsv('')).toMatchObject({ endsWithEol: true, eol: null, rows: [] });
    // A line ending inside a quoted cell is not the file's line ending.
    expect(parseCsv('"x\ny",b\r\n1,2\r\n').eol).toBe('\r\n');
  });

  it('keeps empty cells, an empty quoted cell and a trailing empty cell', () => {
    expect(parseCsv('a,,c\n,,\n""\n').rows).toEqual([['a', '', 'c'], ['', '', ''], ['']]);
    expect(parseCsv('a,b,\n').rows).toEqual([['a', 'b', '']]);
  });

  it('reads semicolons and tabs when the first line uses them', () => {
    expect(detectDelimiter('name;total;note\nAna;12,50;x')).toBe(';');
    expect(parseCsv('name;total\nAna;12,50\n').rows).toEqual([['name', 'total'], ['Ana', '12,50']]);
    expect(parseCsv('name\ttotal\nAna\t3\n').rows).toEqual([['name', 'total'], ['Ana', '3']]);
    // A separator inside quotes does not count towards the choice.
    expect(detectDelimiter('"a;b;c;d",x,y\n')).toBe(',');
  });

  it('says when a quoted cell never closes', () => {
    expect(parseCsv('a,b\n"open,2\n3,4\n').unterminated).toBe(true);
  });
});

describe('writing rows', () => {
  it('quotes only what needs it, and doubles quotes', () => {
    expect(encodeCell('plain', ',')).toBe('plain');
    expect(encodeCell('a,b', ',')).toBe('"a,b"');
    expect(encodeCell('a,b', ';')).toBe('a,b');
    expect(encodeCell('a;b', ';')).toBe('"a;b"');
    expect(encodeCell('say "hi"', ',')).toBe('"say ""hi"""');
    expect(encodeCell('two\nlines', ',')).toBe('"two\nlines"');
    expect(encodeCell(' padded ', ',')).toBe('" padded "');
    expect(encodeRow([''], ',')).toBe('""');
    expect(encodeRow(['', ''], ',')).toBe(',');
  });

  const NASTY: string[][] = [
    ['Smith, Ana', 'said "hello"', 'two\nlines', 'cr\r\nlf', '', ' x ', 'draft..md', 'Q;A.md', 'onset=3', 'tab\there'],
    ['', '', '', '', '', '', '', '', '', ''],
    ['"', '""', ',', ';', '\n', '\r', 'ünïcödé ✓', '0012', '-12.50', "it's"],
  ];

  it.each([
    ['comma, LF, closed', 'h1,h2,h3,h4,h5,h6,h7,h8,h9,h10\n'],
    ['comma, CRLF, closed', 'h1,h2,h3,h4,h5,h6,h7,h8,h9,h10\r\n1,2,3,4,5,6,7,8,9,10\r\n'],
    ['comma, CRLF, last line open', 'h1,h2,h3,h4,h5,h6,h7,h8,h9,h10\r\n1,2,3,4,5,6,7,8,9,10'],
    ['byte-order mark, CRLF', '﻿h1,h2,h3,h4,h5,h6,h7,h8,h9,h10\r\n'],
    ['semicolons, LF, last line open', 'h1;h2;h3;h4;h5;h6;h7;h8;h9;h10\n1;2;3;4;5;6;7;8;9;10'],
    ['tabs', 'h1\th2\th3\th4\th5\th6\th7\th8\th9\th10\n'],
    ['old Mac line endings', 'h1,h2,h3,h4,h5,h6,h7,h8,h9,h10\r'],
    ['a heading with no line ending yet', 'h1,h2,h3,h4,h5,h6,h7,h8,h9,h10'],
  ])('appended rows read back exactly, and the file keeps its own shape: %s', (_name, before) => {
    const parsed = parseCsv(before);
    const after = `${before}${appendText(NASTY, parsed, '\n')}`;
    const again = parseCsv(after);
    // What was there is untouched, byte for byte.
    expect(after.startsWith(before)).toBe(true);
    expect(again.rows.slice(0, parsed.rows.length)).toEqual(parsed.rows);
    // What was added is exactly the rows asked for.
    expect(again.rows.slice(parsed.rows.length)).toEqual(NASTY);
    expect(again.delimiter).toBe(parsed.delimiter);
    expect(again.bom).toBe(parsed.bom);
    expect(again.endsWithEol).toBe(true);
    // Every line ending outside a quoted cell is the file's own.
    const eol = parsed.eol ?? '\n';
    expect(again.eol).toBe(eol);
    if (eol === '\r\n') expect(appendText([['a', 'b']], parsed, '\n').endsWith('a,b\r\n')).toBe(true);
  });

  it('starts on a new line only when the last line is not closed', () => {
    expect(appendText([['3', '4']], parseCsv('a,b\n1,2\n'), '\n')).toBe('3,4\n');
    expect(appendText([['3', '4']], parseCsv('a,b\n1,2'), '\n')).toBe('\n3,4\n');
    expect(appendText([['3', '4']], parseCsv('a,b\r\n1,2'), '\n')).toBe('\r\n3,4\r\n');
    expect(appendText([['3', '4']], parseCsv(''), '\r\n')).toBe('3,4\r\n');
  });
});

describe('cells a spreadsheet would run', () => {
  it('refuses formula starts and lets numbers and ordinary text through', () => {
    for (const bad of ['=1+1', '=HYPERLINK("http://x")', '@SUM(A1)', '+cmd|calc', '-2+3', '\t=1', '\r=1', '- =1']) expect([bad, formulaRisk(bad) !== null]).toEqual([bad, true]);
    for (const fine of ['', 'hello', '-12.50', '+3', '- 5', '-1,200.00', '12%', '-5%', 'a=b', 'onset=3', 'x@y.example', '-', '+', 'Q;A.md', 'draft..md']) expect([fine, formulaRisk(fine)]).toEqual([fine, null]);
  });
});

describe('cellNumber', () => {
  it.each([
    ['1200', 1200],
    ['-3.5', -3.5],
    ['1,200.50', 1200.5],
    ['1.200,50', 1200.5],
    ['12,5', 12.5],
    ['1,200', 1200],
    ['1,200,000', 1200000],
    ['1.200.000', 1200000],
    [' 42 ', 42],
    ['+7', 7],
    ["1'000", 1000],
  ])('%s is %d', (text, value) => {
    expect(cellNumber(text)).toBe(value);
  });
  it.each(['', 'abc', '12a', '2026-03-01', '1.2.3', '1,2,3', '12:30', '€5', '--1'])('%s is not a number', (text) => {
    expect(cellNumber(text)).toBeNull();
  });
});
