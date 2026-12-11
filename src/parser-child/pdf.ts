import type { Budget } from './budget';
import { ParseFailure } from './budget';
import { PDF_CMAP_OPTIONS } from './pdfCmaps';
import { encodePng } from './png';

export interface PdfPageImage {
  page: number;
  mediaType: 'image/png';
  bytes: Uint8Array;
}

export interface PdfContent {
  pages: number;
  /** Text per page, in order; '' for a page without any. */
  pageTexts: string[];
  textlessPages: number[];
  pageImages: PdfPageImage[];
  warnings: string[];
}

/** Pictures are made for at most this many text-less pages (the owner's cap for the picture model tops out here). */
export const MAX_PAGE_IMAGES = 20;
const MAX_IMAGE_PIXELS = 40_000_000;
const MAX_IMAGE_BYTES_TOTAL = 48 * 1024 * 1024;

const BROKEN_MESSAGE = 'This PDF is damaged or not a real PDF, so it could not be read.';
const ENCRYPTED_MESSAGE = 'This PDF is protected with a password, so it could not be read.';

/** The library hands out RGBA. A scan has no transparency, and without the fourth channel the picture is a quarter smaller. */
function encodeRgba(rgba: Uint8Array, width: number, height: number): Uint8Array | null {
  const pixels = width * height;
  if (rgba.length < pixels * 4) return null;
  let opaque = true;
  for (let i = 3; i < pixels * 4; i += 4) {
    if (rgba[i] !== 255) {
      opaque = false;
      break;
    }
  }
  if (!opaque) return encodePng(rgba, width, height, 4);
  const rgb = new Uint8Array(pixels * 3);
  for (let from = 0, to = 0; to < rgb.length; from += 4, to += 3) {
    rgb[to] = rgba[from] ?? 0;
    rgb[to + 1] = rgba[from + 1] ?? 0;
    rgb[to + 2] = rgba[from + 2] ?? 0;
  }
  return encodePng(rgb, width, height, 3);
}

interface TextItemLike {
  str?: unknown;
  hasEOL?: unknown;
}

function failureFor(err: unknown): ParseFailure {
  if (err instanceof ParseFailure) return err;
  const name = (err as { name?: unknown } | null)?.name;
  if (name === 'PasswordException') return new ParseFailure('encrypted', ENCRYPTED_MESSAGE);
  // Whatever else the PDF library objects to is a file it could not make sense of.
  return new ParseFailure('malformed', BROKEN_MESSAGE);
}

/**
 * Reads a PDF's text page by page. A page with no text layer (a scan) is
 * reported by number, and the largest picture on it is returned as a PNG so
 * that a picture model can be asked to read it. Pages are not drawn: there
 * is no canvas in this process, so a text-less page made of line art only
 * yields no picture.
 */
export async function readPdf(bytes: Uint8Array, budget: Budget, options: { images: boolean; maxPages: number }): Promise<PdfContent> {
  // Loaded here, not at the top: the lockdown has to be in place before this library's code runs.
  const unpdf = await import('unpdf');
  let proxy: Awaited<ReturnType<typeof unpdf.getDocumentProxy>>;
  try {
    // The library takes ownership of the buffer it is given, so it gets its own copy.
    // Verbosity 0: the library's warnings about a hostile file go nowhere, least of all a log.
    // The character tables for Chinese, Japanese and Korean text come from memory (see pdfCmaps.ts), never from a file.
    proxy = await unpdf.getDocumentProxy(bytes.slice(), { verbosity: 0, ...PDF_CMAP_OPTIONS });
  } catch (err) {
    throw failureFor(err);
  }
  try {
    const pages = proxy.numPages;
    if (!Number.isInteger(pages) || pages < 1) throw new ParseFailure('malformed', BROKEN_MESSAGE);
    if (pages > options.maxPages) {
      throw new ParseFailure('too-large', `This PDF has ${pages} pages, more than the ${options.maxPages} that are read from one file.`);
    }
    const pageTexts: string[] = [];
    const textlessPages: number[] = [];
    const pageImages: PdfPageImage[] = [];
    const warnings: string[] = [];
    const tiledPages: number[] = [];
    let imageBytes = 0;
    let unreadable = 0;
    for (let n = 1; n <= pages; n += 1) {
      budget.check();
      let text = '';
      try {
        const page = await proxy.getPage(n);
        const content = await page.getTextContent();
        for (const item of content.items as TextItemLike[]) {
          if (typeof item.str !== 'string') continue;
          text += item.hasEOL === true ? `${item.str}\n` : item.str;
        }
        page.cleanup();
      } catch (err) {
        if (err instanceof ParseFailure) throw err;
        // One broken page does not cost the rest of the document.
        unreadable += 1;
      }
      text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      pageTexts.push(text);
      if (text !== '') continue;
      textlessPages.push(n);
      if (!options.images || pageImages.length >= MAX_PAGE_IMAGES || imageBytes >= MAX_IMAGE_BYTES_TOTAL) continue;
      try {
        const images = await unpdf.extractImages(proxy, n);
        budget.check();
        let largest: (typeof images)[number] | undefined;
        for (const image of images) {
          if (image.width * image.height > MAX_IMAGE_PIXELS) continue;
          if (largest === undefined || image.width * image.height > largest.width * largest.height) largest = image;
        }
        // Pages are not drawn here: only the largest picture stored on the page is passed on. A scan saved as
        // several strips or tiles (fax and copier output) is therefore seen only in part, and the reader is told.
        if (largest !== undefined) {
          const floor = largest.width * largest.height * SIZEABLE_SHARE;
          if (images.filter((image) => image.width * image.height >= floor).length > 1) tiledPages.push(n);
        }
        const png = largest === undefined ? null : encodeRgba(largest.data, largest.width, largest.height);
        if (png !== null && imageBytes + png.length <= MAX_IMAGE_BYTES_TOTAL) {
          imageBytes += png.length;
          pageImages.push({ page: n, mediaType: 'image/png', bytes: png });
        }
      } catch (err) {
        if (err instanceof ParseFailure) throw err;
        // A picture that cannot be decoded leaves the page reported as text-less, without one.
      }
    }
    if (unreadable > 0) warnings.push(`${unreadable} page${unreadable === 1 ? '' : 's'} of this PDF could not be read because ${unreadable === 1 ? 'it is' : 'they are'} damaged.`);
    if (tiledPages.length > 0) warnings.push(tiledNote(tiledPages));
    return { pages, pageTexts, textlessPages, pageImages, warnings };
  } catch (err) {
    throw failureFor(err);
  } finally {
    await proxy.loadingTask.destroy().catch(() => undefined);
  }
}

/** "1, 2, 5" for a short list; a long one is shortened so a 400-page scan does not become 400 numbers. */
export function pageList(pages: number[]): string {
  if (pages.length <= 30) return pages.join(', ');
  return `${pages.slice(0, 30).join(', ')} and ${pages.length - 30} more`;
}

/** A picture counts as a sizeable part of a page when it is at least this share of the page's largest picture. */
const SIZEABLE_SHARE = 0.2;

export function tiledNote(pages: number[]): string {
  const one = pages.length === 1;
  return `Page${one ? '' : 's'} ${pageList(pages)} ${one ? 'is' : 'are'} stored as several pictures. Only the largest picture of ${one ? 'the' : 'each'} page can be looked at, so part of ${one ? 'that page' : 'those pages'} was not seen.`;
}

export function textlessNote(pages: number[]): string {
  return `Note: page${pages.length === 1 ? '' : 's'} ${pageList(pages)} had no text that could be read (${pages.length === 1 ? 'it' : 'they'} may be a scan or a picture).`;
}

export function pdfToMarkdown(content: PdfContent): string {
  const parts: string[] = [];
  if (content.textlessPages.length > 0) parts.push(`*${textlessNote(content.textlessPages)}*`);
  content.pageTexts.forEach((text, index) => {
    if (text !== '') parts.push(`## Page ${index + 1}\n\n${text}`);
  });
  return parts.join('\n\n');
}
