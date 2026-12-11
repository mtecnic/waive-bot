import type { Block, TableCaps } from './blocks';
import { TableBuilder } from './blocks';
import type { Budget } from './budget';
import { ParseFailure } from './budget';
import type { OleFile } from './ole';
import { LEGACY_DAMAGED_MESSAGE, LEGACY_ENCRYPTED_MESSAGE, StreamView } from './ole';

/**
 * The text of a Word document in the binary format of Word 97 to 2003
 * (.doc). The file keeps its text in pieces: a table (the "piece table")
 * says where each run of characters lies in the main stream and whether it
 * is stored as one byte per character or two. This reader follows that
 * table and nothing else: no styles, no pictures, no fields are worked out.
 * Headings therefore come out as ordinary paragraphs.
 */

export interface DocContent {
  blocks: Block[];
  /** Footnotes and endnotes, in the order the file holds them. */
  notes: string[];
  warnings: string[];
}

const WORD_97 = 0xa5ec;
const MAX_STREAM_BYTES = 100 * 1024 * 1024;
const TOO_OLD = 'This Word file is in a format older than Word 97, which is not read. Saving it again as a current Word file, or as a PDF, makes it readable.';
const TOO_MUCH_TEXT = 'This file holds more text than can be read from one file.';

function damaged(): ParseFailure {
  return new ParseFailure('malformed', LEGACY_DAMAGED_MESSAGE);
}

/** Whether the document says it is encrypted. Read from the first bytes of the main stream; false when they cannot be read. */
export function docIsEncrypted(ole: OleFile): boolean {
  const main = ole.find('WordDocument');
  if (main === undefined || main.size < 12) return false;
  try {
    const head = new StreamView(ole.read(main, MAX_STREAM_BYTES));
    const flags = head.u16(10);
    // Bit 8: encrypted. Bit 15 (with bit 8): the weaker scrambling of old versions. Either way the text is not readable.
    return (flags & 0x0100) !== 0;
  } catch {
    return false;
  }
}

interface Piece {
  cpStart: number;
  cpEnd: number;
  /** Offset of the piece's first character in the main stream. */
  offset: number;
  /** One byte per character (Windows-1252) instead of two (UTF-16). */
  compressed: boolean;
}

function readPieces(table: StreamView, fcClx: number, lcbClx: number): Piece[] {
  const end = fcClx + lcbClx;
  let at = fcClx;
  // Formatting records come first; each says how long it is.
  while (at < end && table.u8(at) === 1) at += 3 + table.u16(at + 1);
  if (at >= end || table.u8(at) !== 2) throw damaged();
  const size = table.u32(at + 1);
  at += 5;
  if (at + size > end || size < 16 || (size - 4) % 12 !== 0) throw damaged();
  const count = (size - 4) / 12;
  const pieces: Piece[] = [];
  for (let i = 0; i < count; i += 1) {
    const cpStart = table.u32(at + i * 4);
    const cpEnd = table.u32(at + (i + 1) * 4);
    const descriptor = at + (count + 1) * 4 + i * 8;
    const fc = table.u32(descriptor + 2);
    const compressed = (fc & 0x40000000) !== 0;
    const position = fc & 0x3fffffff;
    if (cpEnd < cpStart) throw damaged();
    pieces.push({ cpStart, cpEnd, offset: compressed ? Math.floor(position / 2) : position, compressed });
  }
  return pieces;
}

const cp1252 = new TextDecoder('windows-1252');
const utf16 = new TextDecoder('utf-16le');

/**
 * Turns Word's stored characters into paragraphs and tables. The marks Word
 * uses inside its text: 13 ends a paragraph, 7 ends a table cell (and, once
 * more, a table row), 11 is a line break, 12 a page break, 19/20/21 open,
 * split and close a field (the part before the split is an instruction such
 * as "HYPERLINK ...", the part after it is what the reader sees).
 */
export function wordTextToBlocks(raw: string, caps: TableCaps): Block[] {
  const blocks: Block[] = [];
  let paragraph = '';
  let row: string[] = [];
  let table: TableBuilder | null = null;
  // One entry per open field: true while inside its instruction.
  const fields: boolean[] = [];
  const endTable = (): void => {
    if (table === null) return;
    if (row.length > 0) table.add(row);
    row = [];
    if (table.rows.length > 0) blocks.push({ kind: 'table', rows: table.rows, moreRows: table.moreRows, moreCols: table.moreCols });
    table = null;
  };
  const endParagraph = (): void => {
    const text = paragraph.replace(/[ \t]+/g, ' ').trim();
    paragraph = '';
    if (text === '') return;
    endTable();
    blocks.push({ kind: 'paragraph', text });
  };
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x13) {
      fields.push(true);
      continue;
    }
    if (code === 0x14) {
      if (fields.length > 0) fields[fields.length - 1] = false;
      continue;
    }
    if (code === 0x15) {
      fields.pop();
      continue;
    }
    if (fields.includes(true)) continue;
    if (code === 0x0d || code === 0x0b || code === 0x0c) {
      // Inside a table cell a paragraph end is a line of the cell; the cell mark decides where the text goes.
      if (table !== null && row.length > 0) paragraph += ' ';
      else endParagraph();
    } else if (code === 0x07) {
      const cell = paragraph.replace(/\s+/g, ' ').trim();
      paragraph = '';
      table ??= new TableBuilder(caps);
      // A cell mark straight after a cell mark closes the row.
      if (cell === '' && row.length > 0 && raw.charCodeAt(i - 1) === 0x07) {
        table.add(row);
        row = [];
      } else row.push(cell);
    } else if (code === 0x1e) paragraph += '-';
    else if (code === 0xa0) paragraph += ' ';
    else if (code === 0x09) paragraph += '\t';
    else if (code >= 0x20 && code !== 0x7f) paragraph += raw[i];
  }
  endParagraph();
  endTable();
  return blocks;
}

export function readDoc(ole: OleFile, budget: Budget, caps: TableCaps): DocContent {
  const mainEntry = ole.find('WordDocument');
  if (mainEntry === undefined) throw damaged();
  const main = new StreamView(ole.read(mainEntry, MAX_STREAM_BYTES));
  const ident = main.u16(0);
  const version = main.u16(2);
  if (ident !== WORD_97 || version < 101) throw new ParseFailure('unsupported', TOO_OLD);
  const flags = main.u16(10);
  if ((flags & 0x0100) !== 0) throw new ParseFailure('encrypted', LEGACY_ENCRYPTED_MESSAGE);

  // The header is a row of counted blocks; the block of offsets is the third.
  const shorts = main.u16(32);
  const longsAt = 34 + shorts * 2;
  const longs = main.u16(longsAt);
  const longBase = longsAt + 2;
  const pairsAt = longBase + longs * 4;
  const pairs = main.u16(pairsAt);
  const pairBase = pairsAt + 2;
  if (longs < 11) throw damaged();
  const ccpText = main.u32(longBase + 12);
  const ccpFootnotes = main.u32(longBase + 16);
  const ccpHeaders = main.u32(longBase + 20);
  const ccpComments = main.u32(longBase + 28);
  const ccpEndnotes = main.u32(longBase + 32);
  const ccpTextboxes = main.u32(longBase + 36);

  let text = '';
  let total = 0;
  const maxChars = budget.limits.maxOutputChars * 2;
  const tableEntry = ole.find((flags & 0x0200) !== 0 ? '1Table' : '0Table');
  const hasPieces = pairs > 33 && main.u32(pairBase + 33 * 8 + 4) > 0 && tableEntry !== undefined;
  if (hasPieces) {
    const table = new StreamView(ole.read(tableEntry, MAX_STREAM_BYTES));
    const pieces = readPieces(table, main.u32(pairBase + 33 * 8), main.u32(pairBase + 33 * 8 + 4));
    for (const piece of pieces) {
      const chars = piece.cpEnd - piece.cpStart;
      total += chars;
      // The same bytes may be named by many pieces, so the sum is what is bounded, not the size of the stream.
      if (total > maxChars) throw new ParseFailure('too-large', TOO_MUCH_TEXT);
      text += piece.compressed ? cp1252.decode(main.slice(piece.offset, chars)) : utf16.decode(main.slice(piece.offset, chars * 2));
      budget.check();
    }
  } else {
    // A file without a piece table keeps its text in one run, one byte per character, between two stated offsets.
    const from = main.u32(24);
    const to = main.u32(28);
    if (to < from || to - from > maxChars) throw damaged();
    text = cp1252.decode(main.slice(from, to - from));
  }

  // The text is one string: the body first, then footnotes, headers, comments, endnotes and text boxes.
  let at = 0;
  const take = (chars: number): string => {
    const part = text.slice(at, at + chars);
    at += chars;
    return part;
  };
  const body = take(ccpText);
  const footnotes = take(ccpFootnotes);
  // Headers and footers repeat on every page and say little about the document; comments are not the document.
  take(ccpHeaders);
  take(ccpComments);
  const endnotes = take(ccpEndnotes);
  const textboxes = take(ccpTextboxes);

  const blocks = wordTextToBlocks(body, caps);
  budget.check();
  for (const block of wordTextToBlocks(textboxes, caps)) blocks.push(block);
  const notes: string[] = [];
  for (const part of [footnotes, endnotes]) {
    for (const block of wordTextToBlocks(part, caps)) if (block.kind === 'paragraph') notes.push(block.text);
  }
  return { blocks, notes, warnings: [] };
}
