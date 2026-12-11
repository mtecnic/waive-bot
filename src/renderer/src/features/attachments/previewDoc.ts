import { createElement as h } from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { PreviewBlock, PreviewDoc, PreviewResult } from '../../../../shared/attachments';
import { ATTACH_COPY } from './copy';

// The drawing of a document preview, written with createElement (like the
// chat's Markdown view) so that it can be rendered and checked outside a
// window. PreviewPane.tsx adds the fetching around it.

/** What to preview. A file is always named by where it is; the page never holds a path outside a bot's folder. */
export type PreviewSource =
  | { kind: 'mail'; mailboxId: string; messageId: string; attachmentId: string; name: string }
  | { kind: 'workspace'; botId: string; path: string }
  | { kind: 'bytes'; name: string; bytes: Uint8Array };

/** The part of the page's bridge the pane uses, so it can be handed a stand-in. */
export interface PreviewApi {
  attachments: {
    preview(name: string, bytes: Uint8Array): Promise<PreviewResult>;
    previewWorkspaceFile(botId: string, path: string): Promise<PreviewResult>;
  };
  mail: { previewAttachment(mailboxId: string, messageId: string, attachmentId: string): Promise<PreviewResult> };
}

export function sourceName(source: PreviewSource): string {
  if (source.kind !== 'workspace') return source.name;
  const cut = Math.max(source.path.lastIndexOf('/'), source.path.lastIndexOf('\\'));
  return source.path.slice(cut + 1) || source.path;
}

/** Identifies the file a source points at, so the pane asks again when the file changes and not on every render. */
export function sourceKey(source: PreviewSource): string {
  if (source.kind === 'bytes') return `bytes:${source.name}:${String(source.bytes.byteLength)}`;
  if (source.kind === 'workspace') return `workspace:${source.botId}:${source.path}`;
  return `mail:${source.mailboxId}:${source.messageId}:${source.attachmentId}`;
}

/**
 * Asks for the structured description of a file. Wherever the file is, it
 * is read by the isolated parser; this page gets headings, text and table
 * cells, never the file's own markup. Never rejects.
 */
export async function loadPreview(source: PreviewSource, api: PreviewApi): Promise<PreviewResult> {
  try {
    if (source.kind === 'bytes') return await api.attachments.preview(source.name, source.bytes);
    if (source.kind === 'workspace') return await api.attachments.previewWorkspaceFile(source.botId, source.path);
    return await api.mail.previewAttachment(source.mailboxId, source.messageId, source.attachmentId);
  } catch {
    return { ok: false, reason: 'unavailable', message: ATTACH_COPY.previewFailed };
  }
}

const PICTURE_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * The address of an embedded picture, or null. Only the four picture types
 * (never SVG, which is a document that can carry scripts) and only plain
 * base64: what the parser sent is checked again here, where it is used.
 */
export function pictureSrc(mediaType: string, dataBase64: string): string | null {
  if (!PICTURE_TYPES.has(mediaType) || dataBase64 === '' || !BASE64.test(dataBase64)) return null;
  return `data:${mediaType};base64,${dataBase64}`;
}

function note(text: string, key?: string): ReactElement {
  return h('p', { className: 'preview-note', 'data-testid': 'preview-note', key }, text);
}

function block(b: PreviewBlock, key: number): ReactNode {
  switch (b.kind) {
    case 'heading': {
      // The pane has its own title, so a document's headings start one level down and stay within h2..h6.
      const level = Math.min(6, Math.max(2, Math.round(Number.isFinite(b.level) ? b.level : 1) + 1));
      return h(`h${String(level)}`, { className: 'preview-heading', key }, b.text);
    }
    case 'paragraph':
      return h('p', { className: 'preview-paragraph', key }, b.text);
    case 'table':
      return h(
        'div',
        { className: 'preview-table-wrap', 'data-testid': 'preview-table', key },
        h(
          'table',
          { className: 'preview-table' },
          b.name !== undefined && b.name !== '' ? h('caption', null, b.name) : null,
          h(
            'tbody',
            null,
            b.rows.map((row, r) =>
              h(
                'tr',
                { key: r },
                row.map((cell, c) => h('td', { key: c }, cell)),
              ),
            ),
          ),
        ),
        b.moreRows > 0 ? h('p', { className: 'preview-more' }, ATTACH_COPY.moreRows(b.moreRows)) : null,
        b.moreCols > 0 ? h('p', { className: 'preview-more' }, ATTACH_COPY.moreCols(b.moreCols)) : null,
      );
    case 'slide':
      return h(
        'section',
        { className: 'preview-slide', 'data-testid': `preview-slide-${String(b.n)}`, 'aria-label': ATTACH_COPY.slide(b.n), key },
        h('div', { className: 'preview-slide-number' }, ATTACH_COPY.slide(b.n)),
        b.title !== undefined && b.title !== '' ? h('h3', { className: 'preview-slide-title' }, b.title) : null,
        b.lines.length > 0
          ? h(
              'ul',
              { className: 'preview-slide-lines' },
              b.lines.map((line, i) => h('li', { key: i }, line)),
            )
          : null,
        b.notes !== undefined && b.notes !== ''
          ? h('p', { className: 'preview-slide-notes' }, h('span', { className: 'preview-slide-notes-label' }, `${ATTACH_COPY.slideNotes}: `), b.notes)
          : null,
      );
    case 'image': {
      const src = pictureSrc(b.mediaType, b.dataBase64);
      return src === null ? note(ATTACH_COPY.pictureUnshown, String(key)) : h('img', { className: 'preview-image', src, alt: ATTACH_COPY.pictureAlt, key });
    }
    case 'note':
      return note(b.text, String(key));
    default:
      // A block kind this build does not know is left out rather than guessed at.
      return null;
  }
}

/**
 * Draws a document from its structured description: every piece of the
 * file's content is placed as text by React, which escapes it. There is no
 * markup from the file anywhere on the page, no frame and no script: a
 * document cannot do anything here, it can only be looked at.
 */
export function PreviewDocView({ doc }: { doc: PreviewDoc }): ReactElement {
  return h(
    'div',
    { className: 'preview-doc' },
    doc.notes.map((text, i) => note(text, `n${String(i)}`)),
    doc.blocks.length === 0 && doc.notes.length === 0 ? note(ATTACH_COPY.empty, 'empty') : null,
    doc.blocks.map((b, i) => block(b, i)),
  );
}

export type PaneState = { phase: 'loading' } | { phase: 'done'; result: PreviewResult };

/** The pane around a result: title, close button, and either the document or one plain sentence. */
export function PreviewFrame({ name, state, onClose }: { name: string; state: PaneState; onClose: () => void }): ReactElement {
  let body: ReactNode;
  if (state.phase === 'loading') body = h('p', { className: 'muted', role: 'status', 'data-testid': 'preview-loading' }, ATTACH_COPY.previewLoading);
  else if (state.result.ok) body = [h('p', { className: 'muted preview-intro', key: 'intro' }, ATTACH_COPY.previewIntro), h(PreviewDocView, { doc: state.result.doc, key: 'doc' })];
  else body = h('p', { role: 'alert', 'data-testid': 'preview-error' }, state.result.message !== '' ? state.result.message : ATTACH_COPY.previewFailed);
  return h(
    'aside',
    { className: 'preview-pane', 'data-testid': 'preview-pane', 'aria-label': ATTACH_COPY.previewTitle(name) },
    h(
      'header',
      { className: 'preview-header' },
      h('h2', { className: 'preview-title' }, name),
      h('button', { type: 'button', className: 'ghost', 'data-testid': 'preview-close', onClick: onClose }, ATTACH_COPY.previewClose),
    ),
    h('div', { className: 'preview-body' }, body),
  );
}
