import { z } from 'zod';

/**
 * Everything the app agrees on about files that arrive from outside: which
 * formats exist, what the parser may spend on one, and the shapes its answers
 * take. An attachment, a fetched PDF and a file dropped on the chat all go
 * through the same isolated parser; their content is untrusted input.
 */

export const DocFormat = z.enum([
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'doc',
  'xls',
  'ppt',
  'csv',
  'tsv',
  'txt',
  'md',
  'html',
  'json',
  'xml',
  'yaml',
  'log',
  'eml',
  'code',
  'png',
  'jpeg',
  'webp',
  'gif',
]);
export type DocFormat = z.infer<typeof DocFormat>;

export type FormatFamily = 'document' | 'spreadsheet' | 'slides' | 'text' | 'image';

export interface FormatRow {
  format: DocFormat;
  /** Lower case, without the dot. */
  extensions: readonly string[];
  mimeTypes: readonly string[];
  family: FormatFamily;
  /** Whether the file picker in the chat offers it. */
  picker: boolean;
}

/**
 * THE one list of formats. The picker's accept string, the name-to-format
 * lookup, the parser's dispatch and the preview pane all read this table;
 * a format that is not here does not exist for any of them.
 */
export const FORMAT_TABLE: readonly FormatRow[] = [
  { format: 'pdf', extensions: ['pdf'], mimeTypes: ['application/pdf'], family: 'document', picker: true },
  {
    format: 'docx',
    extensions: ['docx'],
    mimeTypes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    family: 'document',
    picker: true,
  },
  {
    format: 'xlsx',
    extensions: ['xlsx'],
    mimeTypes: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    family: 'spreadsheet',
    picker: true,
  },
  {
    format: 'pptx',
    extensions: ['pptx'],
    mimeTypes: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    family: 'slides',
    picker: true,
  },
  // The formats Office used before 2007. Read by the app's own readers for their text; see src/parser-child/ole.ts.
  { format: 'doc', extensions: ['doc', 'dot'], mimeTypes: ['application/msword'], family: 'document', picker: true },
  { format: 'xls', extensions: ['xls', 'xlt'], mimeTypes: ['application/vnd.ms-excel'], family: 'spreadsheet', picker: true },
  { format: 'ppt', extensions: ['ppt', 'pps', 'pot'], mimeTypes: ['application/vnd.ms-powerpoint'], family: 'slides', picker: true },
  { format: 'csv', extensions: ['csv'], mimeTypes: ['text/csv', 'application/csv'], family: 'spreadsheet', picker: true },
  { format: 'tsv', extensions: ['tsv', 'tab'], mimeTypes: ['text/tab-separated-values'], family: 'spreadsheet', picker: true },
  { format: 'txt', extensions: ['txt', 'text'], mimeTypes: ['text/plain'], family: 'text', picker: true },
  { format: 'md', extensions: ['md', 'markdown'], mimeTypes: ['text/markdown', 'text/x-markdown'], family: 'text', picker: true },
  { format: 'html', extensions: ['html', 'htm'], mimeTypes: ['text/html', 'application/xhtml+xml'], family: 'text', picker: true },
  { format: 'json', extensions: ['json', 'jsonl', 'ndjson'], mimeTypes: ['application/json', 'application/x-ndjson'], family: 'text', picker: true },
  { format: 'xml', extensions: ['xml'], mimeTypes: ['application/xml', 'text/xml'], family: 'text', picker: true },
  { format: 'yaml', extensions: ['yaml', 'yml'], mimeTypes: ['application/yaml', 'application/x-yaml', 'text/yaml'], family: 'text', picker: true },
  { format: 'log', extensions: ['log'], mimeTypes: [], family: 'text', picker: true },
  { format: 'eml', extensions: ['eml'], mimeTypes: ['message/rfc822'], family: 'document', picker: true },
  {
    format: 'code',
    // Read as text and shown fenced. Nothing here is ever run by opening it.
    extensions: ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'cs', 'c', 'h', 'cpp', 'hpp', 'php', 'swift', 'sql', 'css', 'scss', 'toml', 'ini', 'cfg', 'conf', 'env'],
    mimeTypes: ['text/javascript', 'application/javascript', 'text/x-python', 'text/css', 'application/sql', 'application/toml'],
    family: 'text',
    picker: false,
  },
  { format: 'png', extensions: ['png'], mimeTypes: ['image/png'], family: 'image', picker: true },
  { format: 'jpeg', extensions: ['jpg', 'jpeg'], mimeTypes: ['image/jpeg'], family: 'image', picker: true },
  { format: 'webp', extensions: ['webp'], mimeTypes: ['image/webp'], family: 'image', picker: true },
  { format: 'gif', extensions: ['gif'], mimeTypes: ['image/gif'], family: 'image', picker: true },
];

/** What a file can be that the app refuses to open at all. */
export const BlockedKind = z.enum(['executable', 'script', 'installer', 'shortcut', 'macro-office', 'legacy-office', 'archive']);
export type BlockedKind = z.infer<typeof BlockedKind>;

/**
 * Extensions refused by name alone, before any byte is read. The parser's
 * content check is what decides in the end (a renamed program is still a
 * program); this list only lets the page say no early and in plain words.
 */
export const BLOCKED_EXTENSIONS: Readonly<Record<BlockedKind, readonly string[]>> = {
  executable: ['exe', 'dll', 'com', 'scr', 'sys', 'cpl', 'so', 'dylib', 'bin', 'elf', 'app', 'apk', 'jar'],
  script: ['bat', 'cmd', 'ps1', 'psm1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta', 'sh', 'bash', 'zsh', 'command', 'reg'],
  installer: ['msi', 'msix', 'msp', 'appx', 'pkg', 'dmg', 'deb', 'rpm', 'iso', 'img'],
  shortcut: ['lnk', 'url', 'scf', 'desktop', 'webloc', 'pif'],
  'macro-office': ['docm', 'dotm', 'xlsm', 'xltm', 'xlam', 'pptm', 'potm', 'ppsm', 'ppam'],
  // Word, Excel and PowerPoint files from before 2007 are read (see FORMAT_TABLE). What is left here is not.
  'legacy-office': ['rtf', 'wps', 'pub', 'msg'],
  archive: ['zip', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'cab'],
};

function extensionOf(name: string): string {
  const base = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1).trim();
  const dot = base.lastIndexOf('.');
  // A leading dot is a hidden file with no extension, not an extension with no name.
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase();
}

/**
 * The format a file name claims, or null. A name is a claim by whoever sent
 * the file: it chooses nothing by itself and is compared with what the bytes
 * turn out to be.
 */
export function formatForName(name: string): DocFormat | null {
  const ext = extensionOf(name);
  if (ext === '') return null;
  return FORMAT_TABLE.find((row) => row.extensions.includes(ext))?.format ?? null;
}

/**
 * The kind of file the name alone says must be refused when it arrives from
 * outside (mail, the web, a drop on the chat), or null. Callers handling such
 * a file ask this BEFORE `formatForName`: a `.js` file is readable code in a
 * workspace and a script when a stranger sends it.
 */
export function blockedKindForName(name: string): BlockedKind | null {
  const ext = extensionOf(name);
  if (ext === '') return null;
  for (const kind of BlockedKind.options) {
    if (BLOCKED_EXTENSIONS[kind].includes(ext)) return kind;
  }
  return null;
}

export function formatRow(format: DocFormat): FormatRow {
  const row = FORMAT_TABLE.find((entry) => entry.format === format);
  // Every member of DocFormat has a row; a test holds that.
  if (row === undefined) throw new Error(`no format row for ${format}`);
  return row;
}

/** The `accept` value of the chat's file picker: every extension the picker offers, with its dot. */
export function pickerAccept(): string {
  return FORMAT_TABLE.filter((row) => row.picker)
    .flatMap((row) => row.extensions.map((ext) => `.${ext}`))
    .join(',');
}

/** What the owner can change about attachments. The parser's own limits below are not settings. */
export const AttachmentSettings = z.object({
  /** Files larger than this are refused before they are read. */
  maxFileMb: z.number().int().min(1).max(100).default(25),
  maxPerMessage: z.number().int().min(1).max(10).default(5),
  /** A scanned PDF with no text layer is read by the picture model, page by page. */
  visionForScans: z.boolean().default(true),
  visionPageCap: z.number().int().min(1).max(20).default(5),
});
export type AttachmentSettings = z.infer<typeof AttachmentSettings>;

/**
 * What one parse may cost. Enforced by the process that starts the parser
 * (wall clock, heap) and by the parser itself (everything else); a file that
 * passes any of them is refused, never cut to fit.
 */
export const PARSER_LIMITS = {
  wallMs: 20_000,
  heapMb: 256,
  maxInflatedBytes: 200 * 1024 * 1024,
  maxZipEntries: 2000,
  maxCompressionRatio: 200,
  /** An archive inside a document is not opened. */
  maxArchiveDepth: 1,
  maxOutputChars: 2_000_000,
  maxPdfPages: 500,
} as const;

/** The same limits with other numbers (a test shortens the wall clock). */
export type ParserLimits = { readonly [K in keyof typeof PARSER_LIMITS]: number };

export const PREVIEW_CAPS = { rows: 500, cols: 50, slides: 100, imageBytes: 10 * 1024 * 1024 } as const;

/** How much of one document's text reaches a model; the rest is left out with a marker (see boundText). */
export const EXTRACT_ALLOWANCE_TOKENS = 15_000;

export interface SniffResult {
  /** What the bytes are. */
  detected: DocFormat | BlockedKind | 'unknown';
  /** What the name and the declared type claimed. */
  declared: DocFormat | null;
  /** The claim and the bytes disagree. */
  mismatch: boolean;
  macro: boolean;
  encrypted: boolean;
  sizeBytes: number;
  sha256: string;
}

export type ExtractionFailure =
  | 'blocked-type'
  | 'macro'
  | 'legacy-office'
  | 'too-large'
  | 'bomb'
  | 'timeout'
  | 'memory'
  | 'crash'
  | 'malformed'
  | 'encrypted'
  | 'unsupported'
  | 'unavailable';

export type ExtractionResult =
  | {
      ok: true;
      sniff: SniffResult;
      format: DocFormat;
      text: string;
      approxTokens: number;
      truncated?: { omittedChars: number };
      pages?: number;
      /** 1-based numbers of PDF pages that had no text layer. */
      textlessPages?: number[];
      /** Pictures of text-less pages, by reference into the quarantine folder. */
      pageImages?: { page: number; sha256: string; mediaType: 'image/png' | 'image/jpeg' }[];
      visionUsed?: boolean;
      warnings: string[];
    }
  | { ok: false; reason: ExtractionFailure; message: string; sniff?: SniffResult };

/**
 * One piece of a preview. The page draws these with its own components: no
 * markup crosses from the parser to the page, so there is nothing to sanitise
 * and nothing a document can smuggle in.
 */
export type PreviewBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'table'; name?: string; rows: string[][]; moreRows: number; moreCols: number }
  | { kind: 'slide'; n: number; title?: string; lines: string[]; notes?: string }
  | { kind: 'image'; mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; dataBase64: string }
  | { kind: 'note'; text: string };

export interface PreviewDoc {
  title: string;
  format: DocFormat;
  blocks: PreviewBlock[];
  /** Plain statements about what was left out (rows beyond the cap, pictures over the size limit). */
  notes: string[];
}

export type PreviewResult = { ok: true; doc: PreviewDoc } | { ok: false; reason: ExtractionFailure; message: string };

/** The reply to a `sniff` job. */
export interface SniffReply {
  ok: true;
  sniff: SniffResult;
}

export type ParserReply = ExtractionResult | PreviewResult | SniffReply;

export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/** One job for the parser child. The bytes are named by hash: the parser is handed them, it opens no file. */
export const ParserJob = z.object({
  mode: z.enum(['sniff', 'extract', 'preview']),
  sha256: Sha256Hex,
  declaredName: z.string().max(255),
  declaredMime: z.string().max(100).optional(),
});
export type ParserJob = z.infer<typeof ParserJob>;

/** A file name as one harmless line: no line breaks, no brackets that could close the header, bounded. */
function safeLine(name: string): string {
  let flat = '';
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    // Control characters, line and paragraph separators, and the direction overrides used to disguise extensions.
    const hidden =
      code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
    flat += hidden || char === '[' || char === ']' ? ' ' : char;
  }
  const cleaned = flat.replace(/\s+/g, ' ').trim();
  const bounded = cleaned.length > 120 ? `${cleaned.slice(0, 117)}...` : cleaned;
  return bounded === '' ? 'unnamed file' : bounded;
}

/**
 * The header that precedes a document's text wherever it is shown to a
 * model: `[Document: <name> (<FORMAT>, ~<N> tokens)]`. The name comes from
 * outside, so it is flattened to one line that cannot end the header early.
 */
export function attachmentHeader(name: string, format: DocFormat, approxTokens: number): string {
  const tokens = Number.isFinite(approxTokens) && approxTokens > 0 ? Math.round(approxTokens) : 0;
  return `[Document: ${safeLine(name)} (${format.toUpperCase()}, ~${tokens} tokens)]`;
}

export interface BoundedText {
  text: string;
  approxTokens: number;
  truncated?: { omittedChars: number; omittedTokens: number };
}

const HEAD_SHARE = 0.6;
const TAIL_SHARE = 0.2;
/** Whole lines that fill less than this part of a share are topped up by cutting into the next line. */
const FILL_BELOW = 0.5;

/**
 * Keeps a long text inside an allowance without a model: the first 60 % and
 * the last 20 % of the allowance are kept, cut on line boundaries, and a
 * marker in between says how much was left out. This is a cut, not a
 * summary, so nothing in the result was written by anything but the file.
 *
 * `estimate` is the app's shared token estimator; no tokenizer is loaded.
 */
export function boundText(text: string, allowanceTokens: number, estimate: (text: string) => number): BoundedText {
  const total = estimate(text);
  if (total <= allowanceTokens || allowanceTokens <= 0) {
    if (allowanceTokens <= 0 && text !== '') {
      return { text: omissionMarker(total, text.length), approxTokens: 0, truncated: { omittedChars: text.length, omittedTokens: total } };
    }
    return { text, approxTokens: total };
  }
  const headBudget = Math.floor(allowanceTokens * HEAD_SHARE);
  const tailBudget = Math.floor(allowanceTokens * TAIL_SHARE);
  const lines = text.split('\n');

  // Whole lines first, counted as offsets into the text so a cut inside a line can be added afterwards.
  let headEnd = 0;
  let headSpent = 0;
  let headOffset = 0;
  while (headEnd < lines.length) {
    const cost = estimate(`${lines[headEnd] ?? ''}\n`);
    if (headSpent + cost > headBudget) break;
    headSpent += cost;
    headOffset = Math.min(text.length, headOffset + (lines[headEnd] ?? '').length + 1);
    headEnd += 1;
  }
  let tailStart = lines.length;
  let tailSpent = 0;
  let tailOffset = text.length;
  while (tailStart > headEnd) {
    const cost = estimate(`${lines[tailStart - 1] ?? ''}\n`);
    if (tailSpent + cost > tailBudget) break;
    tailSpent += cost;
    tailOffset = Math.max(headOffset, tailOffset - (lines[tailStart - 1] ?? '').length - 1);
    tailStart -= 1;
  }

  // An enormous line (a minified file, a table exported without breaks) has no boundary to cut on. It need not be
  // the only line: a code fence or a header row before it fits easily, and stopping there would keep the fence and
  // drop the file. So whenever whole lines left most of a share unused, the rest is filled by cutting into the
  // line that did not fit: from its start for the head, from its end for the tail.
  if (headSpent < headBudget * FILL_BELOW && headOffset < tailOffset) {
    headOffset += sliceToBudget(text.slice(headOffset, tailOffset), headBudget - headSpent, estimate, 'start').length;
  }
  if (tailSpent < tailBudget * FILL_BELOW && headOffset < tailOffset) {
    tailOffset -= sliceToBudget(text.slice(headOffset, tailOffset), tailBudget - tailSpent, estimate, 'end').length;
  }

  // The separating line break belongs to neither part; the marker stands between them on lines of its own.
  const head = text.slice(0, headOffset).replace(/\n$/, '');
  const tail = text.slice(tailOffset).replace(/^\n/, '');

  const omittedChars = Math.max(0, text.length - head.length - tail.length);
  const kept = estimate(head) + estimate(tail);
  const omittedTokens = Math.max(0, total - kept);
  const out = [head, omissionMarker(omittedTokens, omittedChars), tail].filter((part) => part !== '').join('\n\n');
  return { text: out, approxTokens: estimate(out), truncated: { omittedChars, omittedTokens } };
}

function omissionMarker(omittedTokens: number, omittedChars: number): string {
  return `[... about ${omittedTokens} tokens (${omittedChars} characters) in the middle of this file were left out because it is long ...]`;
}

/** The longest piece from one end of `text` that fits the budget, found by halving. */
function sliceToBudget(text: string, budget: number, estimate: (text: string) => number, from: 'start' | 'end'): string {
  if (budget <= 0 || text === '') return '';
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const piece = from === 'start' ? text.slice(0, mid) : text.slice(text.length - mid);
    if (estimate(piece) <= budget) low = mid;
    else high = mid - 1;
  }
  return from === 'start' ? text.slice(0, low) : text.slice(text.length - low);
}

/** The longest edge of a picture sent to a model; larger ones are scaled down first. */
export const IMAGE_MAX_EDGE = 1568;
/** A picture is re-encoded until it is under this many bytes, or refused. */
export const IMAGE_MAX_BYTES = 4 * 1024 * 1024;
