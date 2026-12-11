import type { DocFormat, ParserJob } from '../shared/attachments';
import type { Block } from './blocks';
import { EXTRACT_TABLE_CAPS, blocksToMarkdown } from './blocks';
import type { Budget } from './budget';
import { ParseFailure } from './budget';
import { detectDelimiter, readDelimited } from './delimited';
import { readDoc } from './doc';
import { readDocx } from './docx';
import { htmlToText } from './html';
import type { PdfPageImage } from './pdf';
import { pdfToMarkdown, readPdf } from './pdf';
import { readPpt } from './ppt';
import { deckToMarkdown, readPptx } from './pptx';
import { fenceLanguage, fenced } from './text';
import { readXls } from './xls';
import { readXlsx } from './xlsx';
import type { Sniffed } from './sniff';
import { assumedEncodingNote, decodeText } from './textDecode';

/**
 * Text extraction, one fixed output shape per format, so whatever reads the
 * result (a model, a search index) can rely on "## Page N", "## Sheet: name"
 * and "## Slide N" meaning the same thing in every file.
 */

const EXTRACT_MAX_SHEETS = 100;
const EXTRACT_MAX_SLIDES = 500;

export const FAULT_MESSAGE = 'This file could not be read: the reader ran into something it did not expect.';

export function textOf(bytes: Uint8Array, sniffed: Sniffed): string {
  return decodeText(bytes, sniffed.textEncoding ?? 'utf-8');
}

/** The note for a text file whose character set had to be assumed; nothing for one that states it or is UTF-8. */
function encodingWarnings(sniffed: Sniffed): string[] {
  return sniffed.textEncodingAssumed === true && sniffed.textEncoding !== undefined ? [assumedEncodingNote(sniffed.textEncoding)] : [];
}

export interface Extracted {
  text: string;
  pages?: number;
  textlessPages?: number[];
  pageImages?: PdfPageImage[];
  warnings: string[];
}

export async function extractFormat(format: DocFormat, bytes: Uint8Array, sniffed: Sniffed, job: ParserJob, budget: Budget): Promise<Extracted> {
  const zip = sniffed.zip;
  switch (format) {
    case 'pdf': {
      const pdf = await readPdf(bytes, budget, { images: true, maxPages: budget.limits.maxPdfPages });
      return {
        text: pdfToMarkdown(pdf),
        pages: pdf.pages,
        ...(pdf.textlessPages.length > 0 ? { textlessPages: pdf.textlessPages, pageImages: pdf.pageImages } : {}),
        warnings: pdf.warnings,
      };
    }
    case 'docx': {
      if (zip === undefined) throw new ParseFailure('malformed', FAULT_MESSAGE);
      const doc = readDocx(zip, budget, EXTRACT_TABLE_CAPS);
      const parts = [blocksToMarkdown(doc.blocks)];
      if (doc.notes.length > 0) parts.push(`## Footnotes\n\n${doc.notes.map((note) => `${note.mark}: ${note.text}`).join('\n')}`);
      return { text: parts.filter((part) => part !== '').join('\n\n'), warnings: doc.warnings };
    }
    case 'xlsx': {
      if (zip === undefined) throw new ParseFailure('malformed', FAULT_MESSAGE);
      const book = readXlsx(zip, budget, EXTRACT_TABLE_CAPS, EXTRACT_MAX_SHEETS);
      const blocks: Block[] = book.sheets.map((sheet) => ({ kind: 'table', name: sheet.hidden ? `${sheet.name} (hidden sheet)` : sheet.name, rows: sheet.rows, moreRows: sheet.moreRows, moreCols: sheet.moreCols }));
      const parts = [blocksToMarkdown(blocks)];
      if (book.moreSheets > 0) parts.push(`[${book.moreSheets} more sheet${book.moreSheets === 1 ? ' was' : 's were'} left out.]`);
      return { text: parts.join('\n\n'), warnings: book.warnings };
    }
    case 'pptx': {
      if (zip === undefined) throw new ParseFailure('malformed', FAULT_MESSAGE);
      return { text: deckToMarkdown(readPptx(zip, budget, EXTRACT_MAX_SLIDES)), warnings: [] };
    }
    case 'doc': {
      if (sniffed.ole === undefined) throw new ParseFailure('malformed', FAULT_MESSAGE);
      const doc = readDoc(sniffed.ole, budget, EXTRACT_TABLE_CAPS);
      const parts = [blocksToMarkdown(doc.blocks)];
      if (doc.notes.length > 0) parts.push(`## Footnotes\n\n${doc.notes.join('\n')}`);
      return { text: parts.filter((part) => part !== '').join('\n\n'), warnings: doc.warnings };
    }
    case 'xls': {
      if (sniffed.ole === undefined) throw new ParseFailure('malformed', FAULT_MESSAGE);
      const book = readXls(sniffed.ole, budget, EXTRACT_TABLE_CAPS, EXTRACT_MAX_SHEETS);
      const blocks: Block[] = book.sheets.map((sheet) => ({ kind: 'table', name: sheet.hidden ? `${sheet.name} (hidden sheet)` : sheet.name, rows: sheet.rows, moreRows: sheet.moreRows, moreCols: sheet.moreCols }));
      const parts = [blocksToMarkdown(blocks)];
      if (book.moreSheets > 0) parts.push(`[${book.moreSheets} more sheet${book.moreSheets === 1 ? ' was' : 's were'} left out.]`);
      return { text: parts.join('\n\n'), warnings: book.warnings };
    }
    case 'ppt': {
      if (sniffed.ole === undefined) throw new ParseFailure('malformed', FAULT_MESSAGE);
      return { text: deckToMarkdown(readPpt(sniffed.ole, budget, EXTRACT_MAX_SLIDES)), warnings: [] };
    }
    case 'csv':
    case 'tsv': {
      const text = textOf(bytes, sniffed);
      const table = readDelimited(text, format === 'tsv' ? '\t' : detectDelimiter(text), EXTRACT_TABLE_CAPS, budget);
      return { text: blocksToMarkdown([{ kind: 'table', rows: table.rows, moreRows: table.moreRows, moreCols: table.moreCols }]), warnings: encodingWarnings(sniffed) };
    }
    case 'html': {
      const page = htmlToText(textOf(bytes, sniffed));
      return { text: page.title !== undefined ? `# ${page.title}\n\n${page.text}` : page.text, warnings: encodingWarnings(sniffed) };
    }
    case 'json':
    case 'xml':
    case 'yaml':
    case 'code':
      return { text: fenced(textOf(bytes, sniffed), fenceLanguage(job.declaredName, format === 'code' ? '' : format)), warnings: encodingWarnings(sniffed) };
    case 'txt':
    case 'md':
    case 'log':
    case 'eml':
      return { text: textOf(bytes, sniffed), warnings: encodingWarnings(sniffed) };
    case 'png':
    case 'jpeg':
    case 'webp':
    case 'gif':
      // A picture has no text to hand over; it is passed on by reference by whoever asked.
      return { text: '', warnings: ['This file is a picture. It holds no text; it can be looked at by a model that reads pictures.'] };
  }
}
