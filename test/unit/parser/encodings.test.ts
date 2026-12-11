import { describe, expect, it } from 'vitest';
import { assumedEncodingNote, detectEncoding, guessSingleByte } from '../../../src/parser-child/textDecode';
import { extract, preview, sniff, textOf } from './helpers';

/**
 * Text files that are not UTF-8: a spreadsheet exported as CSV on a Windows
 * computer is in that computer's code page, or in UTF-16 when it was saved
 * as "Unicode text". The bytes below are written out by the tests; the
 * encoders are the tables themselves, not a library.
 */

/** Bytes of a text in a single-byte code page, from a map of the letters above 127 that the text uses. */
function encode(text: string, table: Readonly<Record<string, number>>): Uint8Array {
  return Uint8Array.from(text, (char) => {
    const code = char.charCodeAt(0);
    if (code < 0x80) return code;
    const byte = table[char];
    if (byte === undefined) throw new Error(`no byte for ${char}`);
    return byte;
  });
}

const CP1252 = { á: 0xe1, ê: 0xea, í: 0xed, ó: 0xf3, Å: 0xc5, û: 0xfb, é: 0xe9, è: 0xe8, ü: 0xfc, ö: 0xf6, ß: 0xdf, ñ: 0xf1, '€': 0x80, '¿': 0xbf, '£': 0xa3, '³': 0xb3, ø: 0xf8, å: 0xe5, '’': 0x92 };
const CP1250 = { ł: 0xb3, ą: 0xb9, ż: 0xbf, ś: 0x9c, ź: 0x9f, ę: 0xea, ó: 0xf3, ń: 0xf1, ć: 0xe6, Ł: 0xa3, č: 0xe8, ř: 0xf8, š: 0x9a, ž: 0x9e, ě: 0xec, ť: 0x9d, á: 0xe1, í: 0xed, ý: 0xfd, ů: 0xf9, Ż: 0xaf, ú: 0xfa };
/** Windows-1251: А..Я are 0xC0..0xDF, а..я are 0xE0..0xFF. */
function cp1251(text: string): Uint8Array {
  return Uint8Array.from(text, (char) => {
    const code = char.charCodeAt(0);
    if (code < 0x80) return code;
    if (code >= 0x410 && code <= 0x44f) return code - 0x410 + 0xc0;
    throw new Error(`no byte for ${char}`);
  });
}
/** KOI8-R keeps the Cyrillic letters in the order of their Latin look-alikes; small letters come first. */
const KOI8_SMALL = 'юабцдефгхийклмнопярстужвьызшэщчъ';
function koi8r(text: string): Uint8Array {
  return Uint8Array.from(text, (char) => {
    const code = char.charCodeAt(0);
    if (code < 0x80) return code;
    const small = KOI8_SMALL.indexOf(char);
    if (small >= 0) return 0xc0 + small;
    const capital = KOI8_SMALL.indexOf(char.toLowerCase());
    if (capital >= 0) return 0xe0 + capital;
    throw new Error(`no byte for ${char}`);
  });
}

function utf16(text: string, order: 'le' | 'be', mark: boolean): Uint8Array {
  const out: number[] = mark ? (order === 'le' ? [0xff, 0xfe] : [0xfe, 0xff]) : [];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (order === 'le') out.push(code & 0xff, code >>> 8);
    else out.push(code >>> 8, code & 0xff);
  }
  return Uint8Array.from(out);
}

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const WESTERN = 'Name;City;Note\nMüller;Köln;Größe 42, 12,50 €\nGarcía;Logroño;¿Qué? ¿Cómo?\nJørgensen;Århus;3 m³, £5\n';
const WESTERN_TABLE = '| Name | City | Note |\n| --- | --- | --- |\n| Müller | Köln | Größe 42, 12,50 € |\n| García | Logroño | ¿Qué? ¿Cómo? |\n| Jørgensen | Århus | 3 m³, £5 |';

describe('which character set a text file is in', () => {
  it('UTF-8 with and without a byte-order mark is certain and gets no note', async () => {
    const plain = utf8(WESTERN);
    const marked = Uint8Array.from([0xef, 0xbb, 0xbf, ...plain]);
    expect(detectEncoding(plain)).toEqual({ encoding: 'utf-8', certain: true });
    expect(detectEncoding(marked)).toEqual({ encoding: 'utf-8', certain: true });
    for (const bytes of [plain, marked]) {
      const result = await extract('export.csv', bytes);
      expect(textOf(result)).toBe(WESTERN_TABLE);
      expect(result.ok && result.warnings).toEqual([]);
    }
  });

  it('UTF-16 in both byte orders, with a mark (certain) and without one (assumed, and said)', async () => {
    for (const order of ['le', 'be'] as const) {
      const marked = utf16(WESTERN, order, true);
      expect(detectEncoding(marked)).toEqual({ encoding: `utf-16${order}`, certain: true });
      const withMark = await extract('export.csv', marked);
      expect(textOf(withMark)).toBe(WESTERN_TABLE);
      expect(withMark.ok && withMark.warnings).toEqual([]);

      const bare = utf16(WESTERN, order, false);
      expect(detectEncoding(bare)).toEqual({ encoding: `utf-16${order}`, certain: false });
      const withoutMark = await extract('export.csv', bare);
      expect(textOf(withoutMark)).toBe(WESTERN_TABLE);
      expect(withoutMark.ok && withoutMark.warnings).toEqual([assumedEncodingNote(`utf-16${order}`)]);
    }
  });

  it('a CSV in Windows-1252 comes out with its letters, not with broken characters, and says what was assumed', async () => {
    const bytes = encode(WESTERN, CP1252);
    expect(detectEncoding(bytes)).toEqual({ encoding: 'windows-1252', certain: false });
    const result = await extract('export.csv', bytes);
    expect(textOf(result)).toBe(WESTERN_TABLE);
    expect(textOf(result)).not.toContain('�');
    expect(result.ok && result.warnings).toEqual([
      'This file does not say which character set it uses and is not UTF-8. It was read as Windows-1252 (Western European). If names or letters look wrong, save the file as UTF-8 and try again.',
    ]);
    const shown = await preview('export.csv', bytes);
    expect(shown.ok && shown.doc.notes.join(' ')).toContain('Windows-1252 (Western European)');
  });

  it('a long file of plain letters with one accented name far from the start is still read in its code page', async () => {
    // The first 64 KB are plain ASCII; the earlier check looked only there and then decoded the rest as UTF-8.
    const rows = Array.from({ length: 900 }, (_, i) => `${i},customer ${i},${'plain words without any accent '.repeat(4)}`).join('\n');
    const bytes = encode(`id,name,note\n${rows}\n900,Müller,Größe\n`, CP1252);
    expect(bytes.length).toBeGreaterThan(100_000);
    const result = await extract('long.csv', bytes);
    expect(textOf(result)).toContain('| 900 | Müller | Größe |');
    expect(textOf(result)).not.toContain('�');
  });

  it('Polish and Czech text is read as Windows-1250', async () => {
    const polish = 'Nazwa;Miasto\nJabłoński;Łódź\nWąsowski;Gdańsk\nŻółć gęślą jaźń;była\nPiękny;został\n';
    const bytes = encode(polish, CP1250);
    expect(detectEncoding(bytes)).toEqual({ encoding: 'windows-1250', certain: false });
    const result = await extract('klienci.csv', bytes);
    expect(textOf(result)).toContain('| Jabłoński | Łódź |');
    expect(textOf(result)).toContain('| Wąsowski | Gdańsk |');
    expect(result.ok && result.warnings[0]).toContain('Windows-1250 (Central European)');
    // Czech with the letter ť inside words is recognised; Czech whose accented letters are all letters of the
    // Western table too (č, ř, ě, ů are è, ø, ì, ù there) is not, and is read as Western. That is the limit of a cheap guess.
    expect(guessSingleByte(encode('šťastný den, zaťatý, pouťový, koťátko', CP1250))).toBe('windows-1250');
    expect(guessSingleByte(encode('černý večer, řeka, těšíme se', CP1250))).toBe('windows-1252');
  });

  it('Russian text is read as Windows-1251 or KOI8-R by where its small letters lie', async () => {
    const russian = 'Имя;Город\nИванов;Москва\nПетрова;Казань\nСидоров;Новосибирск\n';
    const win = cp1251(russian);
    expect(detectEncoding(win)).toEqual({ encoding: 'windows-1251', certain: false });
    expect(textOf(await extract('клиенты.csv', win))).toBe('| Имя | Город |\n| --- | --- |\n| Иванов | Москва |\n| Петрова | Казань |\n| Сидоров | Новосибирск |');
    const koi = koi8r(russian);
    expect(detectEncoding(koi)).toEqual({ encoding: 'koi8-r', certain: false });
    const result = await extract('клиенты.csv', koi);
    expect(textOf(result)).toContain('| Иванов | Москва |');
    expect(result.ok && result.warnings[0]).toContain('KOI8-R (Cyrillic)');
  });

  it('Western text with signs that are letters elsewhere stays Western', () => {
    // Inverted question marks, superscripts and a pound sign: none of them stands inside a word.
    expect(guessSingleByte(encode('¿Qué pasa? ¿Cómo estás? 3 m³ de agua, £5, señor', CP1252))).toBe('windows-1252');
    expect(guessSingleByte(encode('Crème brûlée, élève, être', CP1252))).toBe('windows-1252');
    expect(guessSingleByte(utf8('plain ascii only'))).toBe('windows-1252');
  });

  it('binary data is still not text: zeros that are not UTF-16, and control characters', async () => {
    expect(detectEncoding(Uint8Array.from([0x41, 0x00, 0x00, 0x00, 0x42, 0x00, 0x00, 0x00, 0x43, 0x44, 0x00, 0x00]))).toBeNull();
    expect(detectEncoding(new Uint8Array(64))).toBeNull();
    expect(detectEncoding(Uint8Array.from({ length: 200 }, (_, i) => (i % 7) + 1))).toBeNull();
    expect(await sniff('data.csv', new Uint8Array(64))).toMatchObject({ detected: 'unknown' });
  });

  it('other text formats get the same note, and a UTF-16 script is still a script', async () => {
    const note = await extract('notes.txt', encode('Größe: 42\n', CP1252));
    expect(textOf(note)).toBe('Größe: 42\n');
    expect(note.ok && note.warnings).toEqual([assumedEncodingNote('windows-1252')]);
    expect(await sniff('run.bat', utf16('@echo off\r\ndel /q *.*\r\n', 'le', false))).toMatchObject({ detected: 'script' });
  });
});
