/**
 * Which view shows a file, chosen by its name (ledger row P-371). The
 * earlier projects' table mapped some sixty extensions to renderers that
 * ran in the page; here every view draws text (or a picture the host
 * checked), so the table only has to say how a file is best read.
 */
export type CanvasRenderer =
  /** Program text and configuration: plain, with line numbers. */
  | 'code'
  /** Ordinary text: plain, with line numbers. */
  | 'text'
  | 'markdown'
  /** A web page: a still preview in a frame that can run nothing, or its text. */
  | 'html'
  | 'image'
  /** A tree that opens and closes, or its text. */
  | 'json'
  /** A table, or its text. */
  | 'csv'
  /** PDF and Office files: read by the isolated document reader, drawn from its description. */
  | 'document'
  /** Nothing here can show it: the owner is told where it is. */
  | 'fallback';

const BY_EXTENSION: Readonly<Record<string, CanvasRenderer>> = {
  md: 'markdown',
  markdown: 'markdown',
  html: 'html',
  htm: 'html',
  json: 'json',
  csv: 'csv',
  tsv: 'csv',
  txt: 'text',
  log: 'text',
  text: 'text',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  pdf: 'document',
  docx: 'document',
  xlsx: 'document',
  pptx: 'document',
};

const CODE_EXTENSIONS: ReadonlySet<string> = new Set(
  'py js mjs cjs ts jsx tsx css scss sh bash ps1 bat sql yaml yml toml ini cfg conf xml svg c h cpp java rs go rb php swift kt lua r pl env gitignore dockerfile makefile jsonl'.split(' '),
);

export function extensionOf(path: string): string {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1).toLowerCase();
  const dot = name.lastIndexOf('.');
  // "Makefile" and ".gitignore" are known by their whole name.
  return dot <= 0 ? name.replace(/^\./, '') : name.slice(dot + 1);
}

export function fileNameOf(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1) || path;
}

/**
 * The view for a file, from its name and from what the host found in it.
 * What the host found wins over the name: a file called `logo.png` that
 * holds text is shown as text, and one whose bytes are not text is never
 * handed to a view that would draw them as text.
 */
export function rendererFor(path: string, kind: 'text' | 'image' | 'binary'): CanvasRenderer {
  const ext = extensionOf(path);
  const named = BY_EXTENSION[ext];
  if (kind === 'image') return 'image';
  if (kind === 'binary') return named === 'document' ? 'document' : 'fallback';
  // Text from here on. A PDF or an Office file is never text; a picture's name on a text file means nothing.
  if (named === 'document' || named === 'image') return 'text';
  if (named !== undefined) return named;
  // SVG is among these on purpose: it is shown as the text it is, never drawn.
  if (CODE_EXTENSIONS.has(ext)) return 'code';
  return 'text';
}

export type CanvasMode = 'preview' | 'raw';

/** Views that have both a drawn form and a plain-text form. The others have one. */
export function hasTwoModes(renderer: CanvasRenderer): boolean {
  return renderer === 'markdown' || renderer === 'html' || renderer === 'json' || renderer === 'csv';
}

/** Whether the file can be edited on the page: text only, and all of it must be there. */
export function editable(renderer: CanvasRenderer, kind: 'text' | 'image' | 'binary', truncated: boolean): boolean {
  return kind === 'text' && !truncated && renderer !== 'document' && renderer !== 'fallback' && renderer !== 'image';
}
