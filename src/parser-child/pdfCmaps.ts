import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

/**
 * The character tables ("CMaps") the PDF library needs for Chinese, Japanese
 * and Korean text whose font is not inside the PDF. Without them such text
 * is not garbled but simply missing: the library drops what it cannot map,
 * and a Japanese invoice came back as an empty page.
 *
 * The library would normally fetch the tables from a folder or a web
 * address. This process may open no file and reach no network, so the
 * tables are compiled into the app (pdfCmapData.ts, made by
 * scripts/pack-pdf-cmaps.mjs) and handed to the library from memory. They
 * are loaded only when a PDF asks for one; most never do.
 *
 * The 14 standard fonts (Helvetica, Times, Symbol and so on) need nothing
 * here: the library carries their character lists in its own code, which is
 * all that reading text uses. The font programs themselves are only needed
 * to draw a page, and this app never draws one.
 */

let tables: Promise<ReadonlyMap<string, Uint8Array>> | undefined;

async function unpack(): Promise<ReadonlyMap<string, Uint8Array>> {
  const data = await import('./pdfCmapData');
  const raw = inflateRawSync(Buffer.from(data.PDF_CMAP_PACK.join(''), 'base64'), { maxOutputLength: data.PDF_CMAP_RAW_BYTES });
  // The block is part of the app, not of the file being read; a wrong hash means a damaged build, and is said as one.
  if (raw.length !== data.PDF_CMAP_RAW_BYTES || createHash('sha256').update(raw).digest('hex') !== data.PDF_CMAP_SHA256) throw new Error('The character tables for PDFs are damaged.');
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const out = new Map<string, Uint8Array>();
  let at = 4;
  for (let i = 0; i < view.getUint32(0, true); i += 1) {
    const nameLength = view.getUint16(at, true);
    const name = raw.toString('ascii', at + 2, at + 2 + nameLength);
    const size = view.getUint32(at + 2 + nameLength, true);
    const start = at + 2 + nameLength + 4;
    out.set(name, new Uint8Array(raw.buffer, raw.byteOffset + start, size));
    at = start + size;
  }
  return out;
}

/** The packed table of that name (for example "90ms-RKSJ-H"), or undefined. */
export async function packedCmap(name: string): Promise<Uint8Array | undefined> {
  tables ??= unpack();
  return (await tables).get(name);
}

export async function packedCmapNames(): Promise<string[]> {
  tables ??= unpack();
  return [...(await tables).keys()];
}

/**
 * What the PDF library calls when it needs a file of its own. Only character
 * tables are answered, from memory; anything else it asks for (a font
 * program, a decoder) is refused, so nothing here ever turns into a read
 * from a disk or a network.
 */
export class PackedCmapFactory {
  // The library constructs this with the addresses it was given; none is used.
  constructor(_options?: unknown) {}

  async fetch(request: { kind?: string; filename?: string }): Promise<Uint8Array> {
    const file = request.filename ?? '';
    if (request.kind !== 'cMapUrl' || !file.endsWith('.bcmap')) throw new Error(`Not available: ${request.kind ?? ''}`);
    const table = await packedCmap(file.slice(0, -'.bcmap'.length));
    if (table === undefined) throw new Error(`No such character table: ${file}`);
    // The library takes ownership of what it is given, so it gets a copy.
    return table.slice();
  }
}

/** The options that make the PDF library take its character tables from this file. */
export const PDF_CMAP_OPTIONS = {
  // Never used as an address: the library only insists that one is set before it asks for a table.
  cMapUrl: 'cmaps/',
  cMapPacked: true,
  useWorkerFetch: false,
  BinaryDataFactory: PackedCmapFactory,
} as const;
