import { createElement as h } from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { CanvasFile } from '../../../../shared/canvas';
import { PreviewDocView } from '../attachments/previewDoc';
import { Markdown } from '../chat/MarkdownView';
import type { CanvasTab } from './canvasLogic';
import { CANVAS_COPY } from './copy';
import { CSV_MAX_COLS, CSV_MAX_ROWS, delimiterFor, parseCsv } from './csv';
import { extensionOf, fileNameOf, rendererFor } from './fileTypes';
import type { CanvasMode, CanvasRenderer } from './fileTypes';
import { foldUnchanged, lineDiff } from './lineDiff';

// How a file is drawn, by kind (ledger rows P-371 to P-373). Written with
// createElement, like the document preview, so every view can be rendered
// and checked outside a window.
//
// One rule holds for all of them: a file's content reaches the page as
// text. React escapes it; nothing here builds markup from it. The one view
// that shows a page as a page (the HTML preview) hands the text to a frame
// that can run nothing and load nothing, and is the only place that does.

const note = (text: string, key?: string): ReactElement => h('p', { className: 'muted canvas-note', key }, text);

/** Plain text with line numbers beside it. The numbers are a separate column, so selecting the text does not pick them up. */
export function CodeView({ text }: { text: string }): ReactElement {
  const count = text === '' ? 1 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  const numbers = Array.from({ length: Math.max(1, count) }, (_, i) => String(i + 1)).join('\n');
  return h(
    'div',
    { className: 'canvas-code', 'data-testid': 'canvas-code' },
    h('pre', { className: 'canvas-line-numbers', 'aria-hidden': true }, numbers),
    h('pre', { className: 'canvas-code-text' }, h('code', null, text)),
  );
}

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

/** Past these the tree stops opening new branches and says how much it left out. */
const JSON_MAX_NODES = 3000;
const JSON_MAX_DEPTH = 40;
const JSON_OPEN_DEPTH = 2;

function leaf(value: unknown): ReactElement {
  if (value === null) return h('span', { className: 'json-null' }, 'null');
  if (typeof value === 'string') return h('span', { className: 'json-string' }, JSON.stringify(value));
  if (typeof value === 'number') return h('span', { className: 'json-number' }, String(value));
  return h('span', { className: 'json-boolean' }, String(value));
}

function jsonNode(label: string | null, value: unknown, depth: number, budget: { left: number }, key: string): ReactElement {
  const name = label === null ? null : [h('span', { className: 'json-key', key: 'k' }, label), ': '];
  if (typeof value !== 'object' || value === null) return h('div', { className: 'json-leaf', key }, name, leaf(value));
  const entries: [string, unknown][] = Array.isArray(value) ? value.map((item, i): [string, unknown] => [String(i), item]) : Object.entries(value as Record<string, unknown>);
  const size = `${Array.isArray(value) ? '[' : '{'}${String(entries.length)} ${entries.length === 1 ? 'item' : 'items'}${Array.isArray(value) ? ']' : '}'}`;
  if (entries.length === 0) return h('div', { className: 'json-leaf', key }, name, h('span', { className: 'json-size' }, Array.isArray(value) ? '[]' : '{}'));
  const children: ReactNode[] = [];
  if (depth >= JSON_MAX_DEPTH) children.push(note('Nested too deep to show.', 'deep'));
  else {
    for (const [childLabel, child] of entries) {
      if (budget.left <= 0) {
        children.push(note('The rest is not shown here. Switch to Text to see all of it.', 'more'));
        break;
      }
      budget.left -= 1;
      children.push(jsonNode(childLabel, child, depth + 1, budget, childLabel));
    }
  }
  return h('details', { className: 'json-branch', key, open: depth < JSON_OPEN_DEPTH }, h('summary', null, name, h('span', { className: 'json-size' }, size)), h('div', { className: 'json-children' }, children));
}

/** JSON as a tree that opens and closes. Text that is not JSON is shown as the text it is. */
export function JsonTreeView({ text }: { text: string }): ReactElement {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return h('div', null, note(CANVAS_COPY.jsonInvalid), h(CodeView, { text }));
  }
  return h('div', { className: 'canvas-json', 'data-testid': 'canvas-json' }, jsonNode(null, value, 0, { left: JSON_MAX_NODES }, 'root'));
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

export function CsvTableView({ path, text }: { path: string; text: string }): ReactElement {
  const table = parseCsv(text, delimiterFor(path, text));
  if (table.rows.length === 0) return note(CANVAS_COPY.csvEmpty);
  const [head, ...body] = table.rows;
  return h(
    'div',
    { className: 'canvas-table-wrap' },
    h(
      'table',
      { className: 'canvas-table', 'data-testid': 'canvas-table' },
      h('thead', null, h('tr', null, (head ?? []).map((cell, i) => h('th', { key: i, scope: 'col' }, cell)))),
      h('tbody', null, body.map((row, r) => h('tr', { key: r }, row.map((cell, c) => h('td', { key: c }, cell))))),
    ),
    table.moreRows > 0 || table.moreCols > 0 ? note(`Only the first ${String(CSV_MAX_ROWS)} rows and ${String(CSV_MAX_COLS)} columns are shown: ${CANVAS_COPY.csvMore(table.moreRows, table.moreCols)}`) : null,
  );
}

// ---------------------------------------------------------------------------
// HTML preview (P-372)
// ---------------------------------------------------------------------------

/**
 * The frame's own content policy, put at the top of the document it shows.
 * It is the page's second fence, not its first: the frame is sandboxed with
 * no permissions at all (see below), and the app's content policy and
 * request filter apply to it as to the rest of the window. This one makes
 * the preview load nothing but what is written into the file itself, even
 * in a development build where the app's strict policy is relaxed.
 */
export const HTML_FRAME_POLICY = "default-src 'none'; img-src data:; media-src data:; font-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";

/** The document the frame is given: the file's text with the frame's policy ahead of it (after a doctype, so the page keeps its layout mode). */
export function htmlFrameDocument(text: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${HTML_FRAME_POLICY}">`;
  const doctype = /^\s*<!doctype[^>]*>/i.exec(text);
  return doctype === null ? `${meta}${text}` : `${doctype[0]}${meta}${text.slice(doctype[0].length)}`;
}

/**
 * A page a bot wrote, shown as a page.
 *
 * The earlier projects gave this frame `sandbox="allow-scripts"`, so a page
 * a model wrote (or copied from a site) ran its scripts inside the app.
 * Here the `sandbox` attribute is empty: no scripts, no forms, no pop-ups,
 * no navigation of the window, and an origin of its own that is not the
 * app's, so it can reach neither the page around it nor the bridge to the
 * main process. The text goes in through `srcdoc`; there is no address to
 * load. What the owner sees is the page's layout and words, standing still.
 */
export function HtmlPreview({ name, text }: { name: string; text: string }): ReactElement {
  return h(
    'div',
    { className: 'canvas-html' },
    note(CANVAS_COPY.htmlNote),
    h('iframe', { className: 'canvas-html-frame', 'data-testid': 'canvas-html-frame', title: CANVAS_COPY.htmlFrameTitle(name), sandbox: '', referrerPolicy: 'no-referrer', srcDoc: htmlFrameDocument(text) }),
  );
}

// ---------------------------------------------------------------------------
// Pictures, and what cannot be shown
// ---------------------------------------------------------------------------

const PICTURE_TYPES: Readonly<Record<string, string>> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The address of a picture the host handed over, or null. Only the four picture types, only plain base64; checked again here, where it is used. */
export function pictureAddress(path: string, dataBase64: string | undefined): string | null {
  const type = PICTURE_TYPES[extensionOf(path)];
  if (type === undefined || dataBase64 === undefined || dataBase64 === '' || !BASE64.test(dataBase64)) return null;
  return `data:${type};base64,${dataBase64}`;
}

export function FallbackView({ path }: { path: string }): ReactElement {
  return h('p', { className: 'canvas-fallback', 'data-testid': 'canvas-fallback' }, CANVAS_COPY.fallback(path));
}

export function ImageView({ path, dataBase64 }: { path: string; dataBase64: string | undefined }): ReactElement {
  const src = pictureAddress(path, dataBase64);
  if (src === null) return h(FallbackView, { path });
  return h('div', { className: 'canvas-image-wrap' }, h('img', { className: 'canvas-image', 'data-testid': 'canvas-image', src, alt: CANVAS_COPY.imageAlt(fileNameOf(path)) }));
}

// ---------------------------------------------------------------------------
// Earlier versions (P-373)
// ---------------------------------------------------------------------------

/** What changed between an earlier version and the file now, line by line. */
export function DiffView({ older, newer }: { older: string; newer: string }): ReactElement {
  const diff = lineDiff(older, newer);
  if (diff.tooLong) return h('div', { 'data-testid': 'canvas-diff' }, note(CANVAS_COPY.diffTooLong), h(CodeView, { text: older }));
  if (diff.added === 0 && diff.removed === 0) return h('div', { 'data-testid': 'canvas-diff' }, note(CANVAS_COPY.diffSame));
  const mark = { same: ' ', removed: '−', added: '+' } as const;
  return h(
    'div',
    { className: 'canvas-diff', 'data-testid': 'canvas-diff' },
    note(`${CANVAS_COPY.diffLegend} (${CANVAS_COPY.lineCount(diff.removed)} gone, ${CANVAS_COPY.lineCount(diff.added)} new.)`),
    h(
      'pre',
      { className: 'canvas-diff-lines' },
      foldUnchanged(diff.lines).map((line, i) =>
        line === null
          ? h('span', { className: 'diff-gap', key: i }, '⋯\n')
          : h('span', { className: `diff-${line.kind}`, key: i }, `${mark[line.kind]} ${line.text}\n`),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------
// One file
// ---------------------------------------------------------------------------

/** The mode a view starts in: drawn where there is a drawn form. */
export function modeFor(renderer: CanvasRenderer, chosen: CanvasMode | null): CanvasMode {
  if (renderer === 'code' || renderer === 'text') return 'raw';
  if (renderer === 'image' || renderer === 'document' || renderer === 'fallback') return 'preview';
  return chosen ?? 'preview';
}

export function CanvasFileView({ file, mode, doc }: { file: CanvasFile; mode: CanvasMode | null; doc: CanvasTab['doc'] }): ReactElement {
  const renderer = rendererFor(file.path, file.kind);
  const text = file.text ?? '';
  const shown = modeFor(renderer, mode);
  let body: ReactNode;
  if (renderer === 'image') body = h(ImageView, { path: file.path, dataBase64: file.dataBase64 });
  else if (renderer === 'fallback') body = h(FallbackView, { path: file.path });
  else if (renderer === 'document') {
    if (doc.phase === 'done') body = doc.result.ok ? h(PreviewDocView, { doc: doc.result.doc }) : h('p', { role: 'alert' }, doc.result.message !== '' ? doc.result.message : CANVAS_COPY.documentFailed);
    else body = h('p', { className: 'muted', role: 'status' }, CANVAS_COPY.documentLoading);
  } else if (shown === 'raw') body = h(CodeView, { text });
  else if (renderer === 'markdown') body = h('div', { className: 'canvas-markdown' }, h(Markdown, { text }));
  else if (renderer === 'html') body = h(HtmlPreview, { name: fileNameOf(file.path), text });
  else if (renderer === 'json') body = h(JsonTreeView, { text });
  else if (renderer === 'csv') body = h(CsvTableView, { path: file.path, text });
  else body = h(CodeView, { text });
  return h('div', { className: 'canvas-file', 'data-renderer': renderer, 'data-mode': shown }, file.truncated ? note(CANVAS_COPY.truncated, 'cut') : null, body);
}
