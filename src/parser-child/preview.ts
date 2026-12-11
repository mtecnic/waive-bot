import { PREVIEW_CAPS } from '../shared/attachments';
import type { DocFormat, ParserJob, PreviewBlock, PreviewDoc } from '../shared/attachments';
import { leftOutNote } from './blocks';
import type { Budget } from './budget';
import { ParseFailure } from './budget';
import { FAULT_MESSAGE, extractFormat, textOf } from './extract';
import { detectDelimiter, readDelimited } from './delimited';
import { readDoc } from './doc';
import { readDocx } from './docx';
import { readPdf, textlessNote } from './pdf';
import { readPpt } from './ppt';
import { readPptx } from './pptx';
import { readXls } from './xls';
import { readXlsx } from './xlsx';
import type { Sniffed } from './sniff';
import { previewImages } from './previewImages';
import { assumedEncodingNote } from './textDecode';

const PREVIEW_MAX_SHEETS = 30;
const PREVIEW_MAX_PARAGRAPHS = 5000;

/** A file name as a harmless title: no control characters, no direction overrides, bounded. */
function cleanTitle(name: string): string {
  let flat = '';
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    const hidden = code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
    flat += hidden ? ' ' : char;
  }
  flat = flat.replace(/\s+/g, ' ').trim();
  return flat === '' ? 'Document' : flat.slice(0, 120);
}

function tableBlock(rows: string[][], moreRows: number, moreCols: number, name?: string): PreviewBlock {
  return { kind: 'table', ...(name !== undefined ? { name } : {}), rows, moreRows, moreCols };
}

/**
 * Builds the preview of a document as STRUCTURED DATA: headings, paragraphs,
 * tables, slides and pictures as plain values. It is never an HTML string.
 * The earlier project converted documents to HTML and sanitised it; here no
 * markup leaves the parser at all, so there is nothing to sanitise and
 * nothing a document can smuggle into the page.
 */
export async function previewFormat(format: DocFormat, bytes: Uint8Array, sniffed: Sniffed, job: ParserJob, budget: Budget): Promise<PreviewDoc> {
  const caps = { rows: PREVIEW_CAPS.rows, cols: PREVIEW_CAPS.cols };
  const doc: PreviewDoc = { title: cleanTitle(job.declaredName), format, blocks: [], notes: [] };
  const cutNote = (what: string, moreRows: number, moreCols: number): void => {
    const note = leftOutNote(moreRows, moreCols);
    if (note !== '') doc.notes.push(`${what}: ${note.slice(1, -1)}`);
  };
  const zip = sniffed.zip;
  switch (format) {
    case 'docx': {
      if (zip === undefined) throw new ParseFailure('malformed', FAULT_MESSAGE);
      const content = readDocx(zip, budget, caps);
      let tables = 0;
      for (const block of content.blocks.slice(0, PREVIEW_MAX_PARAGRAPHS)) {
        if (block.kind === 'heading') doc.blocks.push({ kind: 'heading', level: block.level, text: block.text });
        else if (block.kind === 'paragraph') doc.blocks.push({ kind: 'paragraph', text: block.text });
        else if (block.kind === 'list') doc.blocks.push({ kind: 'paragraph', text: `${'    '.repeat(block.level)}${block.ordered ? `${block.n}.` : '•'} ${block.text}` });
        else {
          tables += 1;
          doc.blocks.push(tableBlock(block.rows, block.moreRows, block.moreCols));
          cutNote(`Table ${tables}`, block.moreRows, block.moreCols);
        }
      }
      if (content.blocks.length > PREVIEW_MAX_PARAGRAPHS) doc.notes.push(`${content.blocks.length - PREVIEW_MAX_PARAGRAPHS} more paragraphs were left out of this preview.`);
      if (content.notes.length > 0) {
        doc.blocks.push({ kind: 'heading', level: 2, text: 'Footnotes' });
        for (const note of content.notes) doc.blocks.push({ kind: 'paragraph', text: `${note.mark} ${note.text}` });
      }
      doc.notes.push(...content.warnings);
      const pictures = previewImages(zip, 'word/media/', PREVIEW_CAPS.imageBytes, budget);
      doc.blocks.push(...pictures.blocks);
      doc.notes.push(...pictures.notes);
      return doc;
    }
    case 'xlsx': {
      if (zip === undefined) throw new ParseFailure('malformed', FAULT_MESSAGE);
      const book = readXlsx(zip, budget, caps, PREVIEW_MAX_SHEETS);
      for (const sheet of book.sheets) {
        const name = sheet.hidden ? `${sheet.name} (hidden sheet)` : sheet.name;
        doc.blocks.push(tableBlock(sheet.rows, sheet.moreRows, sheet.moreCols, name));
        cutNote(`Sheet "${cleanTitle(sheet.name)}"`, sheet.moreRows, sheet.moreCols);
      }
      if (book.moreSheets > 0) doc.notes.push(`${book.moreSheets} more sheet${book.moreSheets === 1 ? ' was' : 's were'} left out of this preview.`);
      doc.notes.push(...book.warnings);
      return doc;
    }
    case 'pptx': {
      if (zip === undefined) throw new ParseFailure('malformed', FAULT_MESSAGE);
      const deck = readPptx(zip, budget, PREVIEW_CAPS.slides);
      for (const slide of deck.slides) {
        doc.blocks.push({ kind: 'slide', n: slide.n, ...(slide.title !== undefined ? { title: slide.title } : {}), lines: slide.lines, ...(slide.notes !== undefined ? { notes: slide.notes } : {}) });
      }
      if (deck.moreSlides > 0) doc.notes.push(`${deck.moreSlides} more slide${deck.moreSlides === 1 ? ' was' : 's were'} left out of this preview.`);
      const pictures = previewImages(zip, 'ppt/media/', PREVIEW_CAPS.imageBytes, budget);
      if (pictures.blocks.length > 0) doc.notes.push(`This presentation holds ${pictures.blocks.length} picture${pictures.blocks.length === 1 ? '' : 's'}, shown after the slides.`);
      doc.blocks.push(...pictures.blocks);
      doc.notes.push(...pictures.notes);
      return doc;
    }
    case 'doc': {
      if (sniffed.ole === undefined) throw new ParseFailure('malformed', FAULT_MESSAGE);
      const content = readDoc(sniffed.ole, budget, caps);
      let tables = 0;
      for (const block of content.blocks.slice(0, PREVIEW_MAX_PARAGRAPHS)) {
        if (block.kind === 'paragraph') doc.blocks.push({ kind: 'paragraph', text: block.text });
        else if (block.kind === 'table') {
          tables += 1;
          doc.blocks.push(tableBlock(block.rows, block.moreRows, block.moreCols));
          cutNote(`Table ${tables}`, block.moreRows, block.moreCols);
        }
      }
      if (content.blocks.length > PREVIEW_MAX_PARAGRAPHS) doc.notes.push(`${content.blocks.length - PREVIEW_MAX_PARAGRAPHS} more paragraphs were left out of this preview.`);
      if (content.notes.length > 0) {
        doc.blocks.push({ kind: 'heading', level: 2, text: 'Footnotes' });
        for (const note of content.notes) doc.blocks.push({ kind: 'paragraph', text: note });
      }
      doc.notes.push('This is an older Word file. Its text is shown; headings, pictures and layout are not.');
      return doc;
    }
    case 'xls': {
      if (sniffed.ole === undefined) throw new ParseFailure('malformed', FAULT_MESSAGE);
      const book = readXls(sniffed.ole, budget, caps, PREVIEW_MAX_SHEETS);
      for (const sheet of book.sheets) {
        const name = sheet.hidden ? `${sheet.name} (hidden sheet)` : sheet.name;
        doc.blocks.push(tableBlock(sheet.rows, sheet.moreRows, sheet.moreCols, name));
        cutNote(`Sheet "${cleanTitle(sheet.name)}"`, sheet.moreRows, sheet.moreCols);
      }
      if (book.moreSheets > 0) doc.notes.push(`${book.moreSheets} more sheet${book.moreSheets === 1 ? ' was' : 's were'} left out of this preview.`);
      doc.notes.push(...book.warnings);
      return doc;
    }
    case 'ppt': {
      if (sniffed.ole === undefined) throw new ParseFailure('malformed', FAULT_MESSAGE);
      const deck = readPpt(sniffed.ole, budget, PREVIEW_CAPS.slides);
      for (const slide of deck.slides) {
        doc.blocks.push({ kind: 'slide', n: slide.n, ...(slide.title !== undefined ? { title: slide.title } : {}), lines: slide.lines, ...(slide.notes !== undefined ? { notes: slide.notes } : {}) });
      }
      if (deck.moreSlides > 0) doc.notes.push(`${deck.moreSlides} more slide${deck.moreSlides === 1 ? ' was' : 's were'} left out of this preview.`);
      doc.notes.push('This is an older PowerPoint file. Its text is shown; pictures and layout are not.');
      return doc;
    }
    case 'csv':
    case 'tsv': {
      const text = textOf(bytes, sniffed);
      const table = readDelimited(text, format === 'tsv' ? '\t' : detectDelimiter(text), caps, budget);
      doc.blocks.push(tableBlock(table.rows, table.moreRows, table.moreCols));
      cutNote('This table', table.moreRows, table.moreCols);
      if (sniffed.textEncodingAssumed === true && sniffed.textEncoding !== undefined) doc.notes.push(assumedEncodingNote(sniffed.textEncoding));
      return doc;
    }
    case 'pdf': {
      const pdf = await readPdf(bytes, budget, { images: true, maxPages: budget.limits.maxPdfPages });
      const shown = Math.min(pdf.pages, PREVIEW_CAPS.slides);
      let imageBytes = 0;
      let imagesCut = 0;
      for (let n = 1; n <= shown; n += 1) {
        doc.blocks.push({ kind: 'heading', level: 2, text: `Page ${n}` });
        const text = pdf.pageTexts[n - 1] ?? '';
        if (text !== '') {
          for (const paragraph of text.split(/\n{2,}/)) doc.blocks.push({ kind: 'paragraph', text: paragraph });
          continue;
        }
        const picture = pdf.pageImages.find((image) => image.page === n);
        if (picture !== undefined && imageBytes + picture.bytes.length <= PREVIEW_CAPS.imageBytes) {
          imageBytes += picture.bytes.length;
          doc.blocks.push({ kind: 'image', mediaType: 'image/png', dataBase64: Buffer.from(picture.bytes).toString('base64') });
        } else {
          if (picture !== undefined) imagesCut += 1;
          doc.blocks.push({ kind: 'note', text: 'This page has no text that could be read.' });
        }
      }
      if (pdf.pages > shown) doc.notes.push(`${pdf.pages - shown} more page${pdf.pages - shown === 1 ? ' was' : 's were'} left out of this preview.`);
      if (pdf.textlessPages.length > 0) doc.notes.push(textlessNote(pdf.textlessPages));
      if (imagesCut > 0) doc.notes.push(`${imagesCut} page picture${imagesCut === 1 ? ' was' : 's were'} left out because the pictures in a preview may total ${PREVIEW_CAPS.imageBytes / (1024 * 1024)} MB.`);
      doc.notes.push(...pdf.warnings);
      return doc;
    }
    default: {
      // Text of every other kind is shown as it would be read.
      const extracted = await extractFormat(format, bytes, sniffed, job, budget);
      if (extracted.text !== '') doc.blocks.push({ kind: 'paragraph', text: extracted.text });
      for (const warning of extracted.warnings) doc.blocks.push({ kind: 'note', text: warning });
      return doc;
    }
  }
}

export function previewChars(doc: PreviewDoc): number {
  let chars = doc.title.length;
  for (const note of doc.notes) chars += note.length;
  for (const block of doc.blocks) {
    if (block.kind === 'heading' || block.kind === 'paragraph' || block.kind === 'note') chars += block.text.length;
    else if (block.kind === 'table') for (const row of block.rows) for (const cell of row) chars += cell.length;
    else if (block.kind === 'slide') chars += (block.title?.length ?? 0) + (block.notes?.length ?? 0) + block.lines.reduce((sum, line) => sum + line.length, 0);
  }
  return chars;
}
