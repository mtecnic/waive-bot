import { createHash } from 'node:crypto';
import { FORMAT_TABLE, blockedKindForName, formatForName } from '../shared/attachments';
import type { BlockedKind, DocFormat, SniffResult } from '../shared/attachments';
import type { Budget } from './budget';
import { ParseFailure } from './budget';
import type { TextEncoding } from './textDecode';
import { decodeText, detectEncoding } from './textDecode';
import { attr, decodeXmlBytes, parseXml } from './xml';
import type { ZipArchive } from './zip';
import { looksLikeZip, openZip } from './zip';
import { docIsEncrypted } from './doc';
import type { OleFile } from './ole';
import { openOle } from './ole';
import { pptIsEncrypted } from './ppt';
import { xlsIsEncrypted } from './xls';

/**
 * Decides what a file is from its content. The name and the declared type
 * are claims by whoever sent the file; they are compared with what the bytes
 * turn out to be and never choose a reader by themselves.
 *
 * A container is opened through its directory and judged by the parts it
 * really holds. The earlier project looked for the text "word/" in the first
 * 4,000 bytes, which any file can contain and which a real document need
 * not have there; nothing here searches for a marker in a prefix.
 */

export type Detected = SniffResult['detected'];

export interface Sniffed {
  sniff: SniffResult;
  /** The opened archive, when the file is an Office document, so it is not opened twice. */
  zip?: ZipArchive;
  /** The opened compound file, when the file is a Word, Excel or PowerPoint document from before 2007. */
  ole?: OleFile;
  /** Why a container could not be judged (a bomb, a broken directory). The file is then not read at all. */
  failure?: ParseFailure;
  textEncoding?: TextEncoding;
  /** The encoding was worked out from what the bytes look like, so the reader is told which one was assumed. */
  textEncodingAssumed?: boolean;
}

const CONTENT_TYPES_MAX = 1024 * 1024;

function startsWith(bytes: Uint8Array, magic: readonly number[], at = 0): boolean {
  if (bytes.length < at + magic.length) return false;
  for (let i = 0; i < magic.length; i += 1) if (bytes[at + i] !== magic[i]) return false;
  return true;
}

const ascii = (text: string): number[] => Array.from(text, (char) => char.charCodeAt(0));

const OLE2 = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

function executableKind(bytes: Uint8Array): BlockedKind | null {
  // Windows programs and libraries (and the DOS programs before them).
  if (startsWith(bytes, ascii('MZ')) || startsWith(bytes, ascii('ZM'))) return 'executable';
  if (startsWith(bytes, [0x7f, 0x45, 0x4c, 0x46])) return 'executable';
  // Mach-O in both byte orders and widths, and the "fat" wrapper (which Java class files share).
  for (const magic of [
    [0xfe, 0xed, 0xfa, 0xce],
    [0xfe, 0xed, 0xfa, 0xcf],
    [0xce, 0xfa, 0xed, 0xfe],
    [0xcf, 0xfa, 0xed, 0xfe],
    [0xca, 0xfe, 0xba, 0xbe],
  ]) {
    if (startsWith(bytes, magic)) return 'executable';
  }
  if (startsWith(bytes, ascii('dex\n')) || startsWith(bytes, [0x00, 0x61, 0x73, 0x6d])) return 'executable';
  if (startsWith(bytes, ascii('#!'))) return 'script';
  // A Windows shortcut: header size 0x4C and the link class id.
  if (startsWith(bytes, [0x4c, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00])) return 'shortcut';
  return null;
}

function packedKind(bytes: Uint8Array): BlockedKind | null {
  if (startsWith(bytes, ascii('!<arch>\n'))) return 'installer';
  if (startsWith(bytes, [0xed, 0xab, 0xee, 0xdb])) return 'installer';
  if (startsWith(bytes, ascii('xar!'))) return 'installer';
  if (bytes.length >= 512 && startsWith(bytes, ascii('koly'), bytes.length - 512)) return 'installer';
  if (startsWith(bytes, ascii('CD001'), 0x8001)) return 'installer';
  if (startsWith(bytes, ascii('MSCF'))) return 'archive';
  if (startsWith(bytes, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return 'archive';
  if (startsWith(bytes, ascii('Rar!'))) return 'archive';
  if (startsWith(bytes, [0x1f, 0x8b])) return 'archive';
  if (startsWith(bytes, ascii('BZh'))) return 'archive';
  if (startsWith(bytes, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) return 'archive';
  if (startsWith(bytes, [0x28, 0xb5, 0x2f, 0xfd])) return 'archive';
  if (startsWith(bytes, ascii('ustar'), 257)) return 'archive';
  if (startsWith(bytes, ascii('{\\rtf'))) return 'legacy-office';
  return null;
}

function imageFormat(bytes: Uint8Array): DocFormat | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (startsWith(bytes, ascii('GIF87a')) || startsWith(bytes, ascii('GIF89a'))) return 'gif';
  if (startsWith(bytes, ascii('RIFF')) && startsWith(bytes, ascii('WEBP'), 8)) return 'webp';
  return null;
}

/** A PDF's header may follow a little leading junk; readers accept it within the first 1,024 bytes. */
function isPdf(bytes: Uint8Array): boolean {
  const head = bytes.subarray(0, 1024);
  const magic = ascii('%PDF-');
  for (let at = 0; at + magic.length <= head.length; at += 1) {
    if (head[at] === 0x25 && startsWith(head, magic, at)) return true;
  }
  return false;
}

/** A PDF says it is encrypted in its trailer; the reader confirms it. This is only the early flag. */
function pdfLooksEncrypted(bytes: Uint8Array): boolean {
  const tail = new TextDecoder('latin1').decode(bytes.subarray(Math.max(0, bytes.length - 4096)));
  const trailer = tail.lastIndexOf('trailer');
  return trailer >= 0 && /\/Encrypt\s+\d+\s+\d+\s+R/.test(tail.slice(trailer));
}

interface Ole2Info {
  encryptedPackage: boolean;
  installer: boolean;
  macros: boolean;
}

/**
 * Reads the directory of an OLE2 compound file (the pre-2007 Office
 * container, also used for password-protected new documents and Windows
 * installers) far enough to name what it is. Only stream names and the root
 * class id are read; no stream is opened.
 */
function readOle2(bytes: Uint8Array): Ole2Info | null {
  try {
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sectorShift = data.getUint16(30, true);
    if (sectorShift !== 9 && sectorShift !== 12) return null;
    const sectorSize = 1 << sectorShift;
    const sectorAt = (sector: number): number => (sector + 1) * sectorSize;
    const fatSectors: number[] = [];
    // The first 109 FAT sector numbers are in the header; larger files chain more, which is not followed.
    for (let i = 0; i < 109; i += 1) {
      const sector = data.getUint32(76 + i * 4, true);
      if (sector < 0xfffffffa) fatSectors.push(sector);
    }
    const perSector = sectorSize / 4;
    const next = (sector: number): number => {
      const fat = fatSectors[Math.floor(sector / perSector)];
      if (fat === undefined) return 0xfffffffe;
      const at = sectorAt(fat) + (sector % perSector) * 4;
      return at + 4 <= bytes.length ? data.getUint32(at, true) : 0xfffffffe;
    };
    const info: Ole2Info = { encryptedPackage: false, installer: false, macros: false };
    let sector = data.getUint32(48, true);
    for (let hops = 0; hops < 256 && sector < 0xfffffffa; hops += 1) {
      const base = sectorAt(sector);
      if (base + sectorSize > bytes.length) break;
      for (let offset = 0; offset < sectorSize; offset += 128) {
        const entry = base + offset;
        const nameBytes = Math.min(64, data.getUint16(entry + 64, true));
        const type = data.getUint8(entry + 66);
        if (type === 0 || nameBytes < 2) continue;
        const name = new TextDecoder('utf-16le').decode(bytes.subarray(entry, entry + nameBytes - 2));
        if (name === 'EncryptedPackage') info.encryptedPackage = true;
        if (name === 'Macros' || name === '_VBA_PROJECT_CUR' || name === 'VBA' || name === '_VBA_PROJECT') info.macros = true;
        // The root entry of a Windows installer package carries the installer's class id.
        if (type === 5 && data.getUint32(entry + 80, true) === 0x000c1084) info.installer = true;
      }
      sector = next(sector);
    }
    return info;
  } catch {
    return null;
  }
}

const MACRO_STORAGES: ReadonlySet<string> = new Set(['macros', '_vba_project_cur', 'vba', '_vba_project']);

const MACRO_CONTENT_TYPE = /macroenabled|vnd\.ms-office\.vbaproject|vnd\.ms-excel\.addin|vnd\.ms-powerpoint\.addin/i;

interface ContainerVerdict {
  detected: Detected;
  macro: boolean;
}

/** Judges an opened archive by the parts it holds. */
function judgeContainer(zip: ZipArchive): ContainerVerdict {
  const names = new Set(zip.entries.map((entry) => entry.name));
  const lower = zip.entries.map((entry) => entry.name.toLowerCase());
  const hasVba = lower.some((name) => name === 'vbaproject.bin' || name.endsWith('/vbaproject.bin'));
  if (lower.includes('meta-inf/manifest.mf') || lower.includes('classes.dex') || lower.includes('androidmanifest.xml')) return { detected: 'executable', macro: false };
  if (lower.includes('appxmanifest.xml') || lower.includes('appxblockmap.xml')) return { detected: 'installer', macro: false };

  const types = zip.find('[Content_Types].xml');
  if (types === undefined) return { detected: 'archive', macro: hasVba };
  let macroType = false;
  let wellFormed = true;
  try {
    parseXml(decodeXmlBytes(zip.read(types, CONTENT_TYPES_MAX)), {
      open(name, attrs): void {
        if ((name === 'Override' || name === 'Default') && MACRO_CONTENT_TYPE.test(attr(attrs, 'ContentType') ?? '')) macroType = true;
      },
    });
  } catch (err) {
    // A bomb in the very first part read is reported as one; anything else means "not a document we know".
    if (err instanceof ParseFailure && err.reason === 'bomb') throw err;
    wellFormed = false;
  }
  const word = names.has('word/document.xml');
  const excel = names.has('xl/workbook.xml');
  const slides = names.has('ppt/presentation.xml');
  const office = word || excel || slides;
  if (office && (hasVba || macroType)) return { detected: 'macro-office', macro: true };
  if (!wellFormed) return { detected: 'archive', macro: hasVba };
  if (word) return { detected: 'docx', macro: false };
  if (excel) return { detected: 'xlsx', macro: false };
  if (slides) return { detected: 'pptx', macro: false };
  return { detected: 'archive', macro: hasVba };
}

const TEXT_FORMATS: ReadonlySet<DocFormat> = new Set(['csv', 'tsv', 'txt', 'md', 'html', 'json', 'xml', 'yaml', 'log', 'eml', 'code']);

export function isTextFormat(format: Detected): boolean {
  return TEXT_FORMATS.has(format as DocFormat);
}

function declaredFormat(name: string, mime: string | undefined): DocFormat | null {
  const byName = formatForName(name);
  if (byName !== null) return byName;
  const type = (mime ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  // "text/plain" and "application/octet-stream" are what a sender says when it says nothing.
  if (type === '' || type === 'text/plain' || type === 'application/octet-stream') return null;
  return FORMAT_TABLE.find((row) => row.mimeTypes.includes(type))?.format ?? null;
}

/** What text is, when nothing in its name says: decided by how it begins. */
function textFormatByContent(text: string): DocFormat {
  const start = text.slice(0, 2048).trimStart();
  if (/^<!doctype html/i.test(start) || /^<html[\s>]/i.test(start)) return 'html';
  if (start.startsWith('<?xml')) return 'xml';
  return 'txt';
}

/** Text that is a program or a system file whatever it is called. */
function scriptByContent(text: string): BlockedKind | null {
  const start = text.slice(0, 1024).trimStart();
  if (/^(Windows Registry Editor Version|REGEDIT4)/.test(start)) return 'script';
  if (/^\[InternetShortcut\]/i.test(start) || /^\[Desktop Entry\]/.test(start) || /^\[Shell\]/i.test(start)) return 'shortcut';
  if (/<hta:application/i.test(start)) return 'script';
  return null;
}

export function sniffBytes(bytes: Uint8Array, declaredName: string, declaredMime: string | undefined, budget: Budget): Sniffed {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const declared = declaredFormat(declaredName, declaredMime);
  const declaredBlocked = blockedKindForName(declaredName);
  const extra: Pick<Sniffed, 'zip' | 'ole' | 'failure' | 'textEncoding' | 'textEncodingAssumed'> = {};
  let detected: Detected = 'unknown';
  let macro = false;
  let encrypted = false;
  let byExtension = false;

  const early = bytes.length === 0 ? null : executableKind(bytes);
  if (bytes.length === 0) detected = 'unknown';
  else if (early !== null) detected = early;
  else if (isPdf(bytes)) {
    detected = 'pdf';
    encrypted = pdfLooksEncrypted(bytes);
  } else if (looksLikeZip(bytes)) {
    try {
      const zip = openZip(bytes, budget);
      const verdict = judgeContainer(zip);
      detected = verdict.detected;
      macro = verdict.macro;
      if (detected === 'docx' || detected === 'xlsx' || detected === 'pptx') extra.zip = zip;
    } catch (err) {
      if (!(err instanceof ParseFailure)) throw err;
      // A ZIP that cannot be judged is still a ZIP, and is not opened any further.
      detected = 'archive';
      encrypted = err.reason === 'encrypted';
      extra.failure = err;
    }
  } else if (startsWith(bytes, OLE2)) {
    const info = readOle2(bytes);
    detected = info?.installer === true ? 'installer' : 'legacy-office';
    macro = info?.macros === true;
    encrypted = info?.encryptedPackage === true;
    if (detected === 'legacy-office' && !encrypted) {
      // Which of the old Office programs wrote it is decided by the stream that holds its content, not by its name.
      try {
        const ole = openOle(bytes, budget);
        const kind = ole.find('WordDocument') !== undefined ? 'doc' : ole.find('Workbook') !== undefined || ole.find('Book') !== undefined ? 'xls' : ole.find('PowerPoint Document') !== undefined ? 'ppt' : null;
        if (kind !== null) {
          // Program code is kept in storages of its own; a document that has any is refused like a macro document of today.
          if (ole.entries.some((entry) => MACRO_STORAGES.has(entry.name.toLowerCase()))) macro = true;
          detected = macro ? 'macro-office' : kind;
          encrypted = kind === 'doc' ? docIsEncrypted(ole) : kind === 'xls' ? xlsIsEncrypted(ole) : pptIsEncrypted(ole);
          if (!macro) extra.ole = ole;
        }
      } catch (err) {
        if (!(err instanceof ParseFailure)) throw err;
        // A compound file that cannot be opened stays what it was: an old Office file that is not read.
        if (declared === 'doc' || declared === 'xls' || declared === 'ppt') extra.failure = err;
      }
    }
  } else {
    const packed = packedKind(bytes);
    const image = packed === null ? imageFormat(bytes) : null;
    if (packed !== null) detected = packed;
    else if (image !== null) detected = image;
    else {
      const found = detectEncoding(bytes);
      if (found !== null) {
        const encoding = found.encoding;
        extra.textEncoding = encoding;
        if (!found.certain) extra.textEncodingAssumed = true;
        const head = decodeText(bytes.subarray(0, 4096), encoding);
        const content = scriptByContent(head);
        if (content !== null) detected = content;
        else if (declaredBlocked === 'script' || declaredBlocked === 'shortcut') {
          // Script text has no signature: a batch file is just lines. Text with a script's extension is one.
          detected = declaredBlocked;
          byExtension = true;
        } else if (declared !== null && TEXT_FORMATS.has(declared)) {
          // Inside the text family the name decides: a CSV and a log differ only in what they are called.
          detected = declared;
          byExtension = true;
        } else detected = textFormatByContent(head);
      }
    }
  }

  // The claim: what the name (or, without a telling name, the stated type) says the file is.
  let mismatch = false;
  if (!byExtension) {
    if (declared !== null && declared !== detected) mismatch = !(TEXT_FORMATS.has(declared) && isTextFormat(detected));
    if (declared === null && declaredBlocked !== null && declaredBlocked !== detected) mismatch = true;
    // A blocked extension on a file that also has a readable-format reading (".js") is judged by the stricter claim.
    if (declaredBlocked !== null && declaredBlocked === detected) mismatch = false;
  }
  if (detected === 'unknown' && declared === null && declaredBlocked === null) mismatch = false;

  return { sniff: { detected, declared, mismatch, macro, encrypted, sizeBytes: bytes.length, sha256 }, ...extra };
}

/** The reason a detected kind is not read, in the owner's words. Null when it may be read. */
export function blockedReason(detected: Detected): { reason: 'blocked-type' | 'macro' | 'legacy-office' | 'unsupported'; message: string } | null {
  switch (detected) {
    case 'executable':
      return { reason: 'blocked-type', message: 'This file is a program, whatever its name says. Programs are never opened.' };
    case 'script':
      return { reason: 'blocked-type', message: 'This file is a script (a list of commands for the computer). Scripts are never opened.' };
    case 'installer':
      return { reason: 'blocked-type', message: 'This file is an installer or a disk image. Those are never opened.' };
    case 'shortcut':
      return { reason: 'blocked-type', message: 'This file is a shortcut that points somewhere else. Shortcuts are never opened.' };
    case 'archive':
      return { reason: 'blocked-type', message: 'This file is an archive (a bundle of other files). Archives are never unpacked.' };
    case 'macro-office':
      return { reason: 'macro', message: 'This document contains macros (small programs). Documents with macros are never opened.' };
    case 'legacy-office':
      return {
        reason: 'legacy-office',
        message: 'This is an older file format that is not read (Word, Excel and PowerPoint files from before 2007 are; this is something else). Saving it again as a current Word, Excel or PowerPoint file, or as a PDF, makes it readable.',
      };
    case 'unknown':
      return { reason: 'unsupported', message: 'This kind of file is not one that can be read.' };
    default:
      return null;
  }
}
