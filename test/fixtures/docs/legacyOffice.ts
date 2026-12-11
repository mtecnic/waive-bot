/**
 * Writers for the Office formats used before 2007 (.doc, .xls, .ppt), for
 * the tests of the readers in src/parser-child. Every file is built here,
 * byte by byte, from the published descriptions of the formats; nothing was
 * copied from a real document. The writers produce the smallest files the
 * readers need and are not complete: a real Office program would open some
 * of them and complain about others.
 *
 * The file imports only Node's own modules, like make.ts beside it.
 */

const SECTOR = 512;
const MINI_SECTOR = 64;
const MINI_CUTOFF = 4096;
const END = 0xfffffffe;
const FREE = 0xffffffff;
const FAT_SECTOR = 0xfffffffd;

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function u16(value: number): Uint8Array {
  return new Uint8Array([value & 0xff, (value >>> 8) & 0xff]);
}

export function u32(value: number): Uint8Array {
  return new Uint8Array([value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff]);
}

export function f64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, value, true);
  return out;
}

export function utf16le(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i += 1) {
    out[i * 2] = text.charCodeAt(i) & 0xff;
    out[i * 2 + 1] = text.charCodeAt(i) >>> 8;
  }
  return out;
}

/** One byte per character; every character must be below 256. */
export function latin1(text: string): Uint8Array {
  return Uint8Array.from(text, (char) => char.charCodeAt(0) & 0xff);
}

function padTo(data: Uint8Array, unit: number): Uint8Array {
  const rest = data.length % unit;
  return rest === 0 ? data : concatBytes([data, new Uint8Array(unit - rest)]);
}

// ------------------------------------------------------- compound file writer

export interface OleStream {
  /** A name, or a path such as "Macros/VBA/dir": the folders are made as storages. */
  name: string;
  data: Uint8Array;
}

export interface OleOptions {
  /** Changes made to the finished file's allocation table: sector number to the value written for it. */
  patchFat?: (fat: number[]) => void;
  /** Overrides the size a stream's directory entry states. */
  claimSize?: Record<string, number>;
}

interface DirNode {
  name: string;
  type: 1 | 2 | 5;
  children: DirNode[];
  data?: Uint8Array;
  start: number;
  size: number;
  index: number;
}

/** A compound file with 512-byte sectors holding the given streams. */
export function makeOle(streams: readonly OleStream[], options: OleOptions = {}): Uint8Array {
  const root: DirNode = { name: 'Root Entry', type: 5, children: [], start: END, size: 0, index: 0 };
  for (const stream of streams) {
    const parts = stream.name.split('/');
    let folder = root;
    for (const part of parts.slice(0, -1)) {
      let next = folder.children.find((child) => child.name === part && child.type === 1);
      if (next === undefined) {
        next = { name: part, type: 1, children: [], start: 0, size: 0, index: 0 };
        folder.children.push(next);
      }
      folder = next;
    }
    folder.children.push({ name: parts[parts.length - 1] ?? '', type: 2, children: [], data: stream.data, start: END, size: stream.data.length, index: 0 });
  }
  // Directory order: every node gets a number; siblings hang off each other to the right, in the format's sort order.
  const nodes: DirNode[] = [];
  const number = (node: DirNode): void => {
    node.index = nodes.length;
    nodes.push(node);
    node.children.sort((a, b) => a.name.length - b.name.length || (a.name.toUpperCase() < b.name.toUpperCase() ? -1 : 1));
    for (const child of node.children) number(child);
  };
  number(root);

  // Small streams share the mini stream; large ones get sectors of their own.
  const miniParts: Uint8Array[] = [];
  const miniFat: number[] = [];
  const large: DirNode[] = [];
  for (const node of nodes) {
    if (node.type !== 2 || node.data === undefined) continue;
    if (node.data.length >= MINI_CUTOFF) {
      large.push(node);
      continue;
    }
    if (node.data.length === 0) continue;
    const sectors = Math.ceil(node.data.length / MINI_SECTOR);
    node.start = miniFat.length;
    for (let i = 0; i < sectors; i += 1) miniFat.push(i === sectors - 1 ? END : node.start + i + 1);
    miniParts.push(padTo(node.data, MINI_SECTOR));
  }
  const miniStream = concatBytes(miniParts);
  const miniFatBytes = padTo(concatBytes(miniFat.map(u32)), SECTOR);
  for (let i = miniFat.length * 4; i < miniFatBytes.length; i += 1) miniFatBytes[i] = 0xff;

  const dirSectors = Math.ceil(nodes.length / 4);
  const miniFatSectors = miniFatBytes.length / SECTOR;
  const miniStreamSectors = Math.ceil(miniStream.length / SECTOR);
  const largeSectors = large.map((node) => Math.ceil(node.size / SECTOR));
  const dataSectors = dirSectors + miniFatSectors + miniStreamSectors + largeSectors.reduce((sum, n) => sum + n, 0);
  let fatSectors = 1;
  while (fatSectors * (SECTOR / 4) < dataSectors + fatSectors) fatSectors += 1;
  if (fatSectors > 109) throw new Error('makeOle: the file is too large for this writer');

  const fat: number[] = [];
  for (let i = 0; i < fatSectors; i += 1) fat.push(FAT_SECTOR);
  const run = (count: number): number => {
    if (count === 0) return END;
    const first = fat.length;
    for (let i = 0; i < count; i += 1) fat.push(i === count - 1 ? END : first + i + 1);
    return first;
  };
  const dirStart = run(dirSectors);
  const miniFatStart = run(miniFatSectors);
  root.start = run(miniStreamSectors);
  root.size = miniStream.length;
  large.forEach((node, i) => {
    node.start = run(largeSectors[i] ?? 0);
  });
  options.patchFat?.(fat);

  const directory = new Uint8Array(dirSectors * SECTOR);
  const dirView = new DataView(directory.buffer);
  for (let i = 0; i < dirSectors * 4; i += 1) {
    const at = i * 128;
    const node = nodes[i];
    dirView.setUint32(at + 68, FREE, true);
    dirView.setUint32(at + 72, FREE, true);
    dirView.setUint32(at + 76, FREE, true);
    if (node === undefined) continue;
    directory.set(utf16le(node.name).subarray(0, 62), at);
    dirView.setUint16(at + 64, Math.min(64, node.name.length * 2 + 2), true);
    directory[at + 66] = node.type;
    directory[at + 67] = 1;
    const parent = nodes.find((candidate) => candidate.children.includes(node));
    const siblings = parent?.children ?? [];
    const nextSibling = siblings[siblings.indexOf(node) + 1];
    if (nextSibling !== undefined) dirView.setUint32(at + 72, nextSibling.index, true);
    const firstChild = node.children[0];
    if (firstChild !== undefined) dirView.setUint32(at + 76, firstChild.index, true);
    dirView.setUint32(at + 116, node.type === 1 ? 0 : node.start, true);
    dirView.setUint32(at + 120, options.claimSize?.[node.name] ?? node.size, true);
  }

  const header = new Uint8Array(SECTOR);
  const view = new DataView(header.buffer);
  header.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  view.setUint16(24, 0x003e, true);
  view.setUint16(26, 3, true);
  view.setUint16(28, 0xfffe, true);
  view.setUint16(30, 9, true);
  view.setUint16(32, 6, true);
  view.setUint32(44, fatSectors, true);
  view.setUint32(48, dirStart, true);
  view.setUint32(56, MINI_CUTOFF, true);
  view.setUint32(60, miniFatSectors === 0 ? END : miniFatStart, true);
  view.setUint32(64, miniFatSectors, true);
  view.setUint32(68, END, true);
  for (let i = 0; i < 109; i += 1) view.setUint32(76 + i * 4, i < fatSectors ? i : FREE, true);

  const fatBytes = new Uint8Array(fatSectors * SECTOR).fill(0xff);
  fatBytes.set(concatBytes(fat.map(u32)));
  return concatBytes([header, fatBytes, directory, miniFatBytes, padTo(miniStream, SECTOR), ...large.map((node) => padTo(node.data ?? new Uint8Array(), SECTOR))]);
}

// --------------------------------------------------------------------- Word

export interface DocPiece {
  text: string;
  /** Stored one byte per character (every character below 256) instead of two. */
  compressed?: boolean;
}

export interface DocOptions {
  /** The body, in pieces. Paragraphs end with "\r". */
  pieces: DocPiece[];
  footnotes?: string;
  headers?: string;
  endnotes?: string;
  textboxes?: string;
  encrypted?: boolean;
  /** The version number in the header; below 101 is older than Word 97. */
  version?: number;
  /** Repeats the piece table's last piece this many times (a file that names the same bytes over and over). */
  repeatLastPiece?: number;
  extraStreams?: OleStream[];
}

const DOC_TEXT_AT = 1536;

/** The two streams of a Word 97 document: the main one (header and text) and the table stream (the piece table). */
export function docStreams(options: DocOptions): OleStream[] {
  const tail: DocPiece[] = [options.footnotes, options.headers, undefined, options.endnotes, options.textboxes].map((text) => ({ text: text ?? '' }));
  const all = [...options.pieces, ...tail.filter((piece) => piece.text !== '')];
  const stored: { cp: number; chars: number; offset: number; compressed: boolean }[] = [];
  const textParts: Uint8Array[] = [];
  let offset = DOC_TEXT_AT;
  let cp = 0;
  for (const piece of all) {
    const bytes = piece.compressed === true ? latin1(piece.text) : utf16le(piece.text);
    stored.push({ cp, chars: piece.text.length, offset, compressed: piece.compressed === true });
    textParts.push(bytes);
    offset += bytes.length;
    cp += piece.text.length;
  }
  const last = stored[stored.length - 1];
  for (let i = 0; i < (options.repeatLastPiece ?? 0) && last !== undefined; i += 1) {
    stored.push({ ...last, cp });
    cp += last.chars;
  }

  // The piece table: character positions, then one descriptor per piece.
  const positions = concatBytes([...stored.map((piece) => u32(piece.cp)), u32(cp)]);
  const descriptors = concatBytes(stored.map((piece) => concatBytes([u16(0), u32(piece.compressed ? (piece.offset * 2) | 0x40000000 : piece.offset), u16(0)])));
  const plc = concatBytes([positions, descriptors]);
  // One formatting record first, as real files have, so the reader has something to pass over.
  const clx = concatBytes([new Uint8Array([1]), u16(2), new Uint8Array([0, 0]), new Uint8Array([2]), u32(plc.length), plc]);
  const clxAt = 64;
  const table = concatBytes([new Uint8Array(clxAt), clx]);

  const fib = new Uint8Array(DOC_TEXT_AT);
  const view = new DataView(fib.buffer);
  view.setUint16(0, 0xa5ec, true);
  view.setUint16(2, options.version ?? 193, true);
  // Bit 9: the table stream is "1Table". Bit 8: encrypted.
  view.setUint16(10, 0x0200 | (options.encrypted === true ? 0x0100 : 0), true);
  view.setUint32(24, DOC_TEXT_AT, true);
  view.setUint32(28, offset, true);
  view.setUint16(32, 14, true);
  view.setUint16(62, 22, true);
  const longs = 64;
  const count = (text: string | undefined): number => (text ?? '').length;
  view.setUint32(longs + 12, options.pieces.reduce((sum, piece) => sum + piece.text.length, 0), true);
  view.setUint32(longs + 16, count(options.footnotes), true);
  view.setUint32(longs + 20, count(options.headers), true);
  view.setUint32(longs + 32, count(options.endnotes), true);
  view.setUint32(longs + 36, count(options.textboxes), true);
  view.setUint16(152, 93, true);
  view.setUint32(154 + 33 * 8, clxAt, true);
  view.setUint32(154 + 33 * 8 + 4, clx.length, true);
  return [{ name: 'WordDocument', data: concatBytes([fib, ...textParts]) }, { name: '1Table', data: table }, ...(options.extraStreams ?? [])];
}

export function makeDoc(options: DocOptions): Uint8Array {
  return makeOle(docStreams(options));
}

// -------------------------------------------------------------------- Excel

export type XlsCell =
  | { row: number; col: number; shared: number }
  | { row: number; col: number; label: string }
  | { row: number; col: number; number: number; xf?: number }
  | { row: number; col: number; rk: number; xf?: number }
  | { row: number; col: number; mulrk: number[] }
  | { row: number; col: number; bool: boolean }
  | { row: number; col: number; error: number }
  | { row: number; col: number; formulaNumber: number; xf?: number }
  | { row: number; col: number; formulaText: string }
  | { row: number; col: number; formulaBool: boolean };

export interface XlsSheet {
  name: string;
  hidden?: boolean;
  /** 0 a worksheet (the default), 1 a macro sheet, 2 a chart. */
  type?: number;
  cells: XlsCell[];
}

export interface XlsOptions {
  sheets: XlsSheet[];
  shared?: string[];
  /**
   * Cuts the table of shared texts into records at these byte offsets of its
   * content, the way Excel does when the table is longer than one record.
   * A cut inside a text's characters gets the flag byte the format requires.
   */
  splitSharedAt?: number[];
  /** Number formats by cell style: style 0 is General; each entry here adds a style with that format code. */
  styles?: string[];
  date1904?: boolean;
  encrypted?: boolean;
  /** The version in the first record: 0x0600 is Excel 97 and later, 0x0500 is Excel 95. */
  version?: number;
  streamName?: string;
}

export function biffRecord(id: number, data: Uint8Array): Uint8Array {
  if (data.length > 8224) throw new Error('biffRecord: a record holds at most 8,224 bytes');
  return concatBytes([u16(id), u16(data.length), data]);
}

const isNarrow = (text: string): boolean => Array.from(text).every((char) => char.charCodeAt(0) < 256);

function biffString(text: string, lengthBytes: 1 | 2): Uint8Array {
  const narrow = isNarrow(text);
  return concatBytes([lengthBytes === 1 ? new Uint8Array([text.length]) : u16(text.length), new Uint8Array([narrow ? 0 : 1]), narrow ? latin1(text) : utf16le(text)]);
}

/** A whole number packed the way Excel packs small numbers into four bytes. */
export function rkInt(value: number, hundredths = false): number {
  return ((value << 2) | 0x02 | (hundredths ? 0x01 : 0)) >>> 0;
}

function sharedRecords(strings: readonly string[], cuts: readonly number[]): Uint8Array {
  // The content as pieces that may not be cut (headers) and pieces that may (characters, one unit at a time).
  const out: Uint8Array[] = [];
  let record: number[] = [];
  let produced = 0;
  let first = true;
  const pending = [...cuts].sort((a, b) => a - b);
  const flush = (): void => {
    out.push(biffRecord(first ? 0x00fc : 0x003c, Uint8Array.from(record)));
    first = false;
    record = [];
  };
  const push = (bytes: Uint8Array): void => {
    for (const byte of bytes) record.push(byte);
    produced += bytes.length;
  };
  const cutDue = (): boolean => pending.length > 0 && produced >= (pending[0] ?? 0);
  push(concatBytes([u32(strings.length), u32(strings.length)]));
  for (const text of strings) {
    const narrow = isNarrow(text);
    if (cutDue()) {
      pending.shift();
      flush();
    }
    push(concatBytes([u16(text.length), new Uint8Array([narrow ? 0 : 1])]));
    for (let i = 0; i < text.length; i += 1) {
      if (cutDue()) {
        pending.shift();
        flush();
        // The rest of a text cut by a record border starts with its own flag byte. It is written narrow where it can be,
        // as Excel does, so one text may change from two bytes per character to one in the middle.
        const restNarrow = isNarrow(text.slice(i));
        record.push(restNarrow ? 0 : 1);
        for (let j = i; j < text.length; j += 1) push(restNarrow ? latin1(text[j] ?? '') : utf16le(text[j] ?? ''));
        break;
      }
      push(narrow ? latin1(text[i] ?? '') : utf16le(text[i] ?? ''));
    }
  }
  flush();
  return concatBytes(out);
}

function cellRecord(cell: XlsCell): Uint8Array {
  const head = (xf = 0): Uint8Array => concatBytes([u16(cell.row), u16(cell.col), u16(xf)]);
  if ('shared' in cell) return biffRecord(0x00fd, concatBytes([head(), u32(cell.shared)]));
  if ('label' in cell) return biffRecord(0x0204, concatBytes([head(), biffString(cell.label, 2)]));
  if ('number' in cell) return biffRecord(0x0203, concatBytes([head(cell.xf), f64(cell.number)]));
  if ('rk' in cell) return biffRecord(0x027e, concatBytes([head(cell.xf), u32(cell.rk)]));
  if ('mulrk' in cell) {
    return biffRecord(0x00bd, concatBytes([u16(cell.row), u16(cell.col), ...cell.mulrk.map((rk) => concatBytes([u16(0), u32(rk)])), u16(cell.col + cell.mulrk.length - 1)]));
  }
  if ('bool' in cell) return biffRecord(0x0205, concatBytes([head(), new Uint8Array([cell.bool ? 1 : 0, 0])]));
  if ('error' in cell) return biffRecord(0x0205, concatBytes([head(), new Uint8Array([cell.error, 1])]));
  const formula = (result: Uint8Array, xf = 0): Uint8Array => biffRecord(0x0006, concatBytes([head(xf), result, u16(0), u32(0), u16(0)]));
  if ('formulaNumber' in cell) return formula(f64(cell.formulaNumber), cell.xf);
  if ('formulaBool' in cell) return formula(new Uint8Array([1, 0, cell.formulaBool ? 1 : 0, 0, 0, 0, 0xff, 0xff]));
  return concatBytes([formula(new Uint8Array([0, 0, 0, 0, 0, 0, 0xff, 0xff])), biffRecord(0x0207, biffString(cell.formulaText, 2))]);
}

export function xlsStream(options: XlsOptions): Uint8Array {
  const bof = (type: number): Uint8Array => biffRecord(0x0809, concatBytes([u16(options.version ?? 0x0600), u16(type), u16(0x0dbb), u16(0x07cc), u32(0), u32(6)]));
  const eof = biffRecord(0x000a, new Uint8Array());
  const sheets = options.sheets.map((sheet) => concatBytes([bof(sheet.type === 2 ? 0x0020 : 0x0010), ...sheet.cells.map(cellRecord), eof]));
  const globalsFor = (offsets: number[]): Uint8Array =>
    concatBytes([
      bof(0x0005),
      ...(options.encrypted === true ? [biffRecord(0x002f, concatBytes([u16(1), u16(1), u16(1)]))] : []),
      biffRecord(0x0022, u16(options.date1904 === true ? 1 : 0)),
      ...(options.styles ?? []).map((code, i) => biffRecord(0x041e, concatBytes([u16(164 + i), biffString(code, 2)]))),
      // Style 0: General. Then one style per custom format.
      biffRecord(0x00e0, concatBytes([u16(0), u16(0), new Uint8Array(16)])),
      ...(options.styles ?? []).map((_, i) => biffRecord(0x00e0, concatBytes([u16(0), u16(164 + i), new Uint8Array(16)]))),
      ...options.sheets.map((sheet, i) => biffRecord(0x0085, concatBytes([u32(offsets[i] ?? 0), new Uint8Array([sheet.hidden === true ? 1 : 0, sheet.type ?? 0]), biffString(sheet.name, 1)]))),
      ...(options.shared !== undefined ? [sharedRecords(options.shared, options.splitSharedAt ?? [])] : []),
      eof,
    ]);
  // The globals name each sheet's offset, which depends on the globals' own length: built once to measure, once for real.
  const length = globalsFor(options.sheets.map(() => 0)).length;
  const offsets: number[] = [];
  let at = length;
  for (const sheet of sheets) {
    offsets.push(at);
    at += sheet.length;
  }
  return concatBytes([globalsFor(offsets), ...sheets]);
}

export function makeXls(options: XlsOptions): Uint8Array {
  return makeOle([{ name: options.streamName ?? 'Workbook', data: xlsStream(options) }]);
}

// --------------------------------------------------------------- PowerPoint

export interface PptText {
  /** 0 title, 1 body, 2 notes, 4 other. */
  kind: number;
  text: string;
  /** Stored as one byte per character. */
  bytes?: boolean;
  /** Put the text in the document's outline for the slide instead of on the slide itself. */
  outline?: boolean;
  /** Marks the shape as the date (7), slide number (8), footer (9) or header (10) placeholder. */
  placeholder?: number;
}

export interface PptSlide {
  texts: PptText[];
  notes?: string;
}

export interface PptOptions {
  slides: PptSlide[];
  encrypted?: boolean;
  /** The document says it carries program code (macros). */
  macros?: boolean;
  /** Leave out the stream that says where the newest index is; the reader then has to go by the order of the records. */
  noCurrentUser?: boolean;
  /**
   * An earlier state of the file kept in front of the current one, as
   * PowerPoint does when it saves quickly: these slides are in the stream
   * but no longer part of the presentation.
   */
  earlier?: PptSlide[];
}

function pptRecord(type: number, data: Uint8Array, options: { container?: boolean; instance?: number } = {}): Uint8Array {
  return concatBytes([u16(((options.instance ?? 0) << 4) | (options.container === true ? 0x0f : 0)), u16(type), u32(data.length), data]);
}

const pptContainer = (type: number, children: Uint8Array[], instance = 0): Uint8Array => pptRecord(type, concatBytes(children), { container: true, instance });

function pptTextAtoms(text: PptText): Uint8Array[] {
  return [pptRecord(0x0f9f, u32(text.kind)), text.bytes === true ? pptRecord(0x0fa8, latin1(text.text)) : pptRecord(0x0fa0, utf16le(text.text))];
}

/** A shape holding one text, inside the nesting a drawing has. */
function pptShape(text: PptText): Uint8Array {
  const clientData = text.placeholder !== undefined ? [pptContainer(0xf011, [pptRecord(0x0bc3, concatBytes([u32(0), new Uint8Array([text.placeholder, 0, 0, 0])]))])] : [];
  // The text box is written without the "holds records" mark, which the format allows and some programs do.
  return pptContainer(0xf004, [...clientData, pptRecord(0xf00d, concatBytes(pptTextAtoms(text)))]);
}

const pptDrawing = (shapes: Uint8Array[]): Uint8Array => pptContainer(0x040c, [pptContainer(0xf002, [pptContainer(0xf003, shapes)])]);

function pptParts(slides: PptSlide[], firstRef: number, macros = false): { document: Uint8Array; parts: Uint8Array[] } {
  const parts: Uint8Array[] = [];
  const slideList: Uint8Array[] = [];
  const notesList: Uint8Array[] = [];
  let ref = firstRef;
  slides.forEach((slide, i) => {
    const slideId = 256 + i;
    slideList.push(pptRecord(0x03f3, concatBytes([u32(ref), u32(0), u32(0), u32(slideId), u32(0)])));
    for (const text of slide.texts.filter((item) => item.outline === true)) slideList.push(...pptTextAtoms(text));
    parts.push(pptContainer(0x03ee, [pptRecord(0x03ef, new Uint8Array(24)), pptDrawing(slide.texts.filter((item) => item.outline !== true).map(pptShape))]));
    ref += 1;
  });
  slides.forEach((slide, i) => {
    if (slide.notes === undefined) return;
    notesList.push(pptRecord(0x03f3, concatBytes([u32(ref), u32(0), u32(0), u32(512 + i), u32(0)])));
    parts.push(pptContainer(0x03f0, [pptRecord(0x03f1, concatBytes([u32(256 + i), u16(0), u16(0)])), pptDrawing([pptShape({ kind: 2, text: slide.notes }), pptShape({ kind: 4, text: '*', placeholder: 8 })])]));
    ref += 1;
  });
  const document = pptContainer(0x03e8, [
    pptRecord(0x03e9, new Uint8Array(40)),
    // The list of things about the document; one entry says whether it has program code, and where.
    ...(macros ? [pptContainer(0x07d0, [pptContainer(0x03ff, [pptRecord(0x0400, concatBytes([u32(99), u32(1), u32(2)]), { instance: 2 })], 1)])] : []),
    pptContainer(0x0ff0, slideList, 0),
    ...(notesList.length > 0 ? [pptContainer(0x0ff0, notesList, 2)] : []),
    pptRecord(0x03ea, new Uint8Array()),
  ]);
  return { document, parts };
}

export function pptStreams(options: PptOptions): OleStream[] {
  const records: Uint8Array[] = [];
  let at = 0;
  let lastEdit = 0;
  const add = (record: Uint8Array): number => {
    const offset = at;
    records.push(record);
    at += record.length;
    return offset;
  };
  // Each state of the file: its document, its slides and notes, an index of where they are, and a record naming the index.
  const state = (slides: PptSlide[]): void => {
    const built = pptParts(slides, 2, options.macros === true);
    const offsets = [add(built.document), ...built.parts.map(add)];
    const directory = add(pptRecord(0x1772, concatBytes([u32((offsets.length << 20) | 1), ...offsets.map(u32)])));
    const edit = add(
      pptRecord(0x0ff5, concatBytes([u32(0), u16(0), new Uint8Array([0, 3]), u32(lastEdit), u32(directory), u32(1), u32(offsets.length + 1), u16(0), u16(0), ...(options.encrypted === true ? [u32(99)] : [])])),
    );
    lastEdit = edit;
  };
  if (options.earlier !== undefined) state(options.earlier);
  state(options.slides);
  const currentUser = pptRecord(0x0ff6, concatBytes([u32(0x14), u32(options.encrypted === true ? 0xf3d1c4df : 0xe391c05f), u32(lastEdit), u16(0), u16(0x03f4), new Uint8Array([3, 0]), u16(0)]));
  return [{ name: 'PowerPoint Document', data: concatBytes(records) }, ...(options.noCurrentUser === true ? [] : [{ name: 'Current User', data: currentUser }])];
}

export function makePpt(options: PptOptions): Uint8Array {
  return makeOle(pptStreams(options));
}
