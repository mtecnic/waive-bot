import type { Budget } from './budget';
import { ParseFailure } from './budget';
import type { OleFile } from './ole';
import { LEGACY_DAMAGED_MESSAGE, LEGACY_ENCRYPTED_MESSAGE, StreamView } from './ole';
import type { DeckContent, SlideContent } from './pptx';

/**
 * The text of a PowerPoint presentation in the binary format of PowerPoint
 * 97 to 2003 (.ppt). The file is one stream of records inside records. Text
 * sits in small records ("text atoms"), each preceded by one that says what
 * kind of text it is: a title, body text, notes. A list in the document
 * names the slides in order; the file's own index says where each slide's
 * record lies. Nothing is drawn and no layout is worked out.
 */

const MAX_STREAM_BYTES = 200 * 1024 * 1024;
const MAX_RECORDS = 2_000_000;
const MAX_DEPTH = 40;

const DOCUMENT = 0x03e8;
const SLIDE = 0x03ee;
const NOTES = 0x03f0;
const NOTES_ATOM = 0x03f1;
const SLIDE_PERSIST = 0x03f3;
const SLIDE_LIST = 0x0ff0;
const TEXT_HEADER = 0x0f9f;
const TEXT_CHARS = 0x0fa0;
const TEXT_BYTES = 0x0fa8;
const USER_EDIT = 0x0ff5;
const PERSIST_DIRECTORY = 0x1772;
/** Parts of a drawing that hold records although they are not always marked as holding any. */
const DRAWING_HOLDERS: ReadonlySet<number> = new Set([0xf00d, 0xf011]);

const SHAPE = 0xf004;
const CLIENT_DATA = 0xf011;
const PLACEHOLDER = 0x0bc3;
/** Placeholder kinds: date, slide number, footer, header. */
const FURNITURE: ReadonlySet<number> = new Set([7, 8, 9, 10]);

const DOC_INFO_LIST = 0x07d0;
const VBA_INFO = 0x03ff;
const VBA_INFO_ATOM = 0x0400;
const MACRO_MESSAGE = 'This presentation contains macros (small programs). Documents with macros are never opened.';

const ENCRYPTED_TOKEN = 0xf3d1c4df;

function damaged(): ParseFailure {
  return new ParseFailure('malformed', LEGACY_DAMAGED_MESSAGE);
}

/** Whether the presentation says it is encrypted. False when that cannot be read. */
export function pptIsEncrypted(ole: OleFile): boolean {
  try {
    if (ole.find('EncryptedSummary') !== undefined) return true;
    const current = ole.find('Current User');
    if (current === undefined || current.size < 20) return false;
    return new StreamView(ole.read(current, 1024 * 1024)).u32(12) === ENCRYPTED_TOKEN;
  } catch {
    return false;
  }
}

interface Rec {
  type: number;
  instance: number;
  container: boolean;
  /** Offset of the record's content. */
  at: number;
  size: number;
}

interface TextRun {
  /** 0 title, 1 body, 2 notes, 4 other, 5 centred body, 6 centred title, 7 half body, 8 quarter body. */
  kind: number;
  text: string;
}

const latin1 = new TextDecoder('latin1');
const utf16 = new TextDecoder('utf-16le');

class Walker {
  private records = 0;
  constructor(
    private readonly stream: StreamView,
    private readonly budget: Budget,
  ) {}

  record(at: number, end: number): Rec | null {
    if (at + 8 > end) return null;
    const head = this.stream.u16(at);
    const size = this.stream.u32(at + 4);
    if (at + 8 + size > end) return null;
    this.records += 1;
    if (this.records > MAX_RECORDS) throw new ParseFailure('too-large', 'This presentation holds more parts than are read from one file.');
    if (this.records % 4096 === 0) this.budget.check();
    const type = this.stream.u16(at + 2);
    return { type, instance: head >> 4, container: (head & 0x0f) === 0x0f || DRAWING_HOLDERS.has(type), at: at + 8, size };
  }

  children(parent: Rec): Rec[] {
    const out: Rec[] = [];
    const end = parent.at + parent.size;
    for (let at = parent.at; ; ) {
      const record = this.record(at, end);
      if (record === null) break;
      out.push(record);
      at = record.at + record.size;
    }
    return out;
  }

  text(record: Rec): string {
    const bytes = this.stream.slice(record.at, record.size);
    // "Bytes" text is the low half of each character only: characters up to 255, which is what Latin-1 names.
    return record.type === TEXT_CHARS ? utf16.decode(bytes.subarray(0, bytes.length - (bytes.length % 2))) : latin1.decode(bytes);
  }

  /** A shape that stands for the date, the slide number, the footer or the header: the same on every slide, and no part of its text. */
  private isFurniture(shape: Rec): boolean {
    if (shape.type !== SHAPE) return false;
    for (const child of this.children(shape)) {
      if (child.type !== CLIENT_DATA) continue;
      for (const inner of this.children(child)) {
        if (inner.type === PLACEHOLDER && inner.size >= 5 && FURNITURE.has(this.stream.u8(inner.at + 4))) return true;
      }
    }
    return false;
  }

  /** Every text found under `parent`, in file order, each with the kind stated just before it. */
  texts(parent: Rec, depth = 0): TextRun[] {
    const out: TextRun[] = [];
    if (depth > MAX_DEPTH) return out;
    let kind = 4;
    for (const record of this.children(parent)) {
      if (record.type === TEXT_HEADER && record.size >= 4) kind = this.stream.u32(record.at);
      else if (record.type === TEXT_CHARS || record.type === TEXT_BYTES) out.push({ kind, text: this.text(record) });
      else if (record.container && !this.isFurniture(record)) out.push(...this.texts(record, depth + 1));
    }
    return out;
  }
}

/** A stored text as lines: 13 ends a paragraph, 11 is a line break inside one. */
function linesOf(text: string): string[] {
  const lines: string[] = [];
  for (const raw of text.split('\r').flatMap((part) => part.split('\n')).flatMap((part) => part.split('\u000b'))) {
    // eslint-disable-next-line no-control-regex
    const line = raw.replace(/[\u0000-\u0008\u000c\u000e-\u001f]/g, '').replace(/\s+/g, ' ').trim();
    if (line !== '') lines.push(line);
  }
  return lines;
}

const isTitle = (kind: number): boolean => kind === 0 || kind === 6;

/** The file's index of its parts: number to offset. Later edits are read first and win. */
function persistOffsets(stream: StreamView, walker: Walker, editOffset: number): { offsets: Map<number, number>; documentRef: number } {
  const offsets = new Map<number, number>();
  let documentRef = 0;
  let at = editOffset;
  const visited = new Set<number>();
  while (at !== 0 && !visited.has(at) && visited.size < 10_000) {
    visited.add(at);
    const edit = walker.record(at, stream.length);
    if (edit === null || edit.type !== USER_EDIT || edit.size < 20) throw damaged();
    // A longer record names a part that holds the keys of an encrypted file.
    if (edit.size >= 32) throw new ParseFailure('encrypted', LEGACY_ENCRYPTED_MESSAGE);
    if (documentRef === 0) documentRef = stream.u32(edit.at + 16);
    const directory = walker.record(stream.u32(edit.at + 12), stream.length);
    if (directory === null || directory.type !== PERSIST_DIRECTORY) throw damaged();
    const end = directory.at + directory.size;
    for (let entry = directory.at; entry + 4 <= end; ) {
      const head = stream.u32(entry);
      const first = head & 0x000fffff;
      const count = head >>> 20;
      entry += 4;
      for (let i = 0; i < count && entry + 4 <= end; i += 1, entry += 4) {
        if (!offsets.has(first + i)) offsets.set(first + i, stream.u32(entry));
      }
    }
    at = stream.u32(edit.at + 8);
  }
  return { offsets, documentRef };
}

interface Listed {
  ref: number;
  slideId: number;
  texts: TextRun[];
}

/** The entries of one list in the document (slides, or notes pages), each with the outline text that follows it. */
function listed(walker: Walker, stream: StreamView, list: Rec): Listed[] {
  const out: Listed[] = [];
  let kind = 4;
  for (const record of walker.children(list)) {
    if (record.type === SLIDE_PERSIST && record.size >= 16) {
      out.push({ ref: stream.u32(record.at), slideId: stream.u32(record.at + 12), texts: [] });
      kind = 4;
    } else if (record.type === TEXT_HEADER && record.size >= 4) kind = stream.u32(record.at);
    else if (record.type === TEXT_CHARS || record.type === TEXT_BYTES) out[out.length - 1]?.texts.push({ kind, text: walker.text(record) });
  }
  return out;
}

export function readPpt(ole: OleFile, budget: Budget, maxSlides: number): DeckContent {
  const entry = ole.find('PowerPoint Document');
  if (entry === undefined) throw damaged();
  if (pptIsEncrypted(ole)) throw new ParseFailure('encrypted', LEGACY_ENCRYPTED_MESSAGE);
  const stream = new StreamView(ole.read(entry, MAX_STREAM_BYTES));
  const walker = new Walker(stream, budget);
  const whole: Rec = { type: 0, instance: 0, container: true, at: 0, size: stream.length };

  // Where the newest index of the file's parts is: stated in a small stream beside the document.
  let offsets = new Map<number, number>();
  let document: Rec | null = null;
  const current = ole.find('Current User');
  if (current !== undefined && current.size >= 20) {
    const editOffset = new StreamView(ole.read(current, 1024 * 1024)).u32(16);
    const index = persistOffsets(stream, walker, editOffset);
    offsets = index.offsets;
    const at = offsets.get(index.documentRef);
    const found = at === undefined ? null : walker.record(at, stream.length);
    if (found !== null && found.type === DOCUMENT) document = found;
  }
  // Without a usable index the last document record in the stream is the current one.
  const topLevel = document === null ? walker.children(whole) : [];
  if (document === null) document = topLevel.filter((record) => record.type === DOCUMENT).pop() ?? null;
  if (document === null) throw damaged();

  const parts = walker.children(document);
  // Program code in a presentation is not a storage of its own, as in Word and Excel: the document says in one
  // small record whether it has any. One that does is refused like a macro document of today.
  for (const info of parts.filter((record) => record.type === DOC_INFO_LIST && record.container)) {
    for (const vba of walker.children(info).filter((record) => record.type === VBA_INFO && record.container)) {
      if (walker.children(vba).some((atom) => atom.type === VBA_INFO_ATOM && atom.size >= 8 && stream.u32(atom.at + 4) !== 0)) throw new ParseFailure('macro', MACRO_MESSAGE);
    }
  }
  const lists = parts.filter((record) => record.type === SLIDE_LIST);
  const slideList = lists.find((list) => list.instance === 0);
  const notesList = lists.find((list) => list.instance === 2);
  const slideEntries = slideList === undefined ? [] : listed(walker, stream, slideList);
  const noteEntries = notesList === undefined ? [] : listed(walker, stream, notesList);

  const partFor = (ref: number, type: number): Rec | null => {
    const at = offsets.get(ref);
    if (at === undefined) return null;
    const record = walker.record(at, stream.length);
    return record !== null && record.type === type ? record : null;
  };
  // Without the index, slide records are matched to the list by their order in the file.
  const looseSlides = topLevel.filter((record) => record.type === SLIDE);
  const useLoose = offsets.size === 0 && looseSlides.length === slideEntries.length;

  // Notes pages say which slide they belong to.
  const notesBySlide = new Map<number, string>();
  for (const note of noteEntries) {
    const part = partFor(note.ref, NOTES);
    if (part === null) continue;
    const atom = walker.children(part).find((record) => record.type === NOTES_ATOM && record.size >= 4);
    if (atom === undefined) continue;
    const lines = [...note.texts, ...walker.texts(part)].filter((run) => run.kind === 2).flatMap((run) => linesOf(run.text));
    if (lines.length > 0) notesBySlide.set(stream.u32(atom.at), [...new Set(lines)].join('\n'));
    budget.check();
  }

  const slides: SlideContent[] = [];
  slideEntries.slice(0, maxSlides).forEach((item, index) => {
    const part = useLoose ? (looseSlides[index] ?? null) : partFor(item.ref, SLIDE);
    const runs = [...item.texts, ...(part === null ? [] : walker.texts(part))];
    let title: string | undefined;
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const run of runs) {
      const parts = linesOf(run.text);
      const key = `${run.kind}:${parts.join('\n')}`;
      // Some programs store a placeholder's text both in the outline and on the slide.
      if (parts.length === 0 || seen.has(key)) continue;
      seen.add(key);
      if (isTitle(run.kind) && title === undefined) title = parts.join(' ');
      else if (run.kind !== 2) lines.push(...parts);
    }
    const notes = notesBySlide.get(item.slideId);
    slides.push({ n: index + 1, ...(title !== undefined ? { title } : {}), lines, ...(notes !== undefined ? { notes } : {}) });
    budget.check();
  });
  return { slides, moreSlides: Math.max(0, slideEntries.length - maxSlides) };
}
