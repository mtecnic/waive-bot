import { createElement as h } from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { CanvasAction, CanvasState, CanvasTab } from './canvasLogic';
import { CANVAS_COPY } from './copy';
import { editable, fileNameOf, hasTwoModes, rendererFor } from './fileTypes';
import { CanvasFileView, DiffView, modeFor } from './views';

// What the file panel looks like for a given state. No fetching and no
// state of its own, and written with createElement (like the document
// preview), so it can be rendered and checked outside a window.
// CanvasPanel.tsx holds the state and talks to the host.

function when(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export interface CanvasFrameProps {
  state: CanvasState;
  /** Paths of the conversation's files that are offered as buttons. */
  buttons: readonly string[];
  /** Whether "save this reply as a file" is offered, and whether a save is under way. */
  reply: 'none' | 'offered' | 'saving';
  replyError?: string;
  dispatch(action: CanvasAction): void;
  onSaveReply(): void;
  onSave(tab: CanvasTab): void;
  onSelectRevision(path: string, id: string): void;
  onRestore(path: string, id: string): void;
}

type Handlers = Pick<CanvasFrameProps, 'dispatch' | 'onSave' | 'onSelectRevision' | 'onRestore'>;

const status = (text: string, key?: string): ReactElement => h('p', { className: 'muted', role: 'status', key }, text);

function strip({ buttons, reply, replyError, dispatch, onSaveReply }: CanvasFrameProps): ReactElement {
  return h(
    'div',
    { className: 'canvas-strip', 'data-testid': 'canvas-strip', key: 'strip' },
    buttons.length > 0 ? h('span', { className: 'muted canvas-strip-label' }, CANVAS_COPY.filesLabel) : null,
    buttons.map((path) =>
      h(
        'button',
        {
          key: path,
          type: 'button',
          className: 'ghost canvas-file-button',
          'data-testid': 'canvas-file',
          title: path,
          'aria-label': CANVAS_COPY.open(path),
          onClick: () => {
            dispatch({ type: 'open', path });
          },
        },
        fileNameOf(path),
      ),
    ),
    reply !== 'none'
      ? h(
          'button',
          { type: 'button', className: 'ghost', 'data-testid': 'save-reply', title: CANVAS_COPY.saveReplyTitle, disabled: reply === 'saving', onClick: onSaveReply },
          reply === 'saving' ? CANVAS_COPY.savingReply : CANVAS_COPY.saveReply,
        )
      : null,
    replyError !== undefined ? h('span', { role: 'alert', className: 'canvas-error' }, replyError) : null,
  );
}

function tabs(state: CanvasState, active: CanvasTab, dispatch: CanvasFrameProps['dispatch']): ReactElement {
  return h(
    'div',
    { className: 'canvas-tabs', role: 'tablist', key: 'tabs' },
    state.tabs.map((tab) =>
      h(
        'span',
        { key: tab.path, className: tab.path === active.path ? 'canvas-tab-wrap active' : 'canvas-tab-wrap' },
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            className: 'canvas-tab',
            'data-testid': 'canvas-tab',
            'aria-selected': tab.path === active.path,
            title: tab.path,
            onClick: () => {
              dispatch({ type: 'activate', path: tab.path });
            },
          },
          // The dot says there are changes that are not saved yet.
          `${fileNameOf(tab.path)}${tab.edit !== null ? ' •' : ''}`,
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'canvas-close',
            'data-testid': 'canvas-close',
            'aria-label': CANVAS_COPY.close(fileNameOf(tab.path)),
            onClick: () => {
              dispatch({ type: 'close', path: tab.path });
            },
          },
          '×',
        ),
      ),
    ),
  );
}

function toolbar(tab: CanvasTab, handlers: Handlers): ReactElement | null {
  if (tab.load.phase !== 'done' || !tab.load.result.ok) return null;
  const { dispatch, onSave } = handlers;
  const { path } = tab;
  const file = tab.load.result.file;
  const renderer = rendererFor(file.path, file.kind);
  const mode = modeFor(renderer, tab.mode);
  const edit = tab.edit;
  const modeButton = (which: 'preview' | 'raw'): ReactElement =>
    h(
      'button',
      {
        key: which,
        type: 'button',
        className: 'ghost',
        'data-testid': `canvas-mode-${which}`,
        'aria-pressed': mode === which,
        title: which === 'preview' ? CANVAS_COPY.previewTitle : CANVAS_COPY.rawTitle,
        onClick: () => {
          dispatch({ type: 'mode', path, mode: which });
        },
      },
      which === 'preview' ? CANVAS_COPY.preview : CANVAS_COPY.raw,
    );
  return h(
    'div',
    { className: 'canvas-toolbar', key: 'toolbar' },
    // The two forms of a file are a choice for looking at it, not for editing it or for comparing versions.
    edit === null && !tab.revisions.open && hasTwoModes(renderer) ? h('span', { className: 'canvas-modes', role: 'group' }, modeButton('preview'), modeButton('raw')) : null,
    h('span', { className: 'spacer' }),
    // A file in a reviewed bot's copy is looked at here and decided on under "Changes to review"; it is not edited or stepped back from the panel.
    edit === null && file.inReviewCopy !== true && editable(renderer, file.kind, file.truncated)
      ? h(
          'button',
          {
            type: 'button',
            className: 'ghost',
            'data-testid': 'canvas-edit',
            onClick: () => {
              dispatch({ type: 'edit-start', path });
            },
          },
          CANVAS_COPY.edit,
        )
      : null,
    edit !== null
      ? h(
          'button',
          {
            type: 'button',
            'data-testid': 'canvas-save',
            disabled: edit.saving,
            onClick: () => {
              onSave(tab);
            },
          },
          edit.saving ? CANVAS_COPY.saving : CANVAS_COPY.save,
        )
      : null,
    edit !== null
      ? h(
          'button',
          {
            type: 'button',
            className: 'ghost',
            'data-testid': 'canvas-discard',
            disabled: edit.saving,
            onClick: () => {
              dispatch({ type: 'edit-discard', path });
            },
          },
          CANVAS_COPY.discard,
        )
      : null,
    edit === null && file.inReviewCopy !== true
      ? h(
          'button',
          {
            type: 'button',
            className: 'ghost',
            'data-testid': 'canvas-revisions',
            'aria-expanded': tab.revisions.open,
            onClick: () => {
              dispatch({ type: 'revisions-toggle', path });
            },
          },
          CANVAS_COPY.revisions,
        )
      : null,
  );
}

function editor(tab: CanvasTab, edit: NonNullable<CanvasTab['edit']>, dispatch: CanvasFrameProps['dispatch']): ReactNode[] {
  const { path } = tab;
  return [
    edit.stale ? h('p', { className: 'canvas-warning', role: 'alert', key: 'stale' }, CANVAS_COPY.changedWhileEditing) : null,
    edit.error !== undefined ? h('p', { className: 'canvas-error', role: 'alert', 'data-testid': 'canvas-save-error', key: 'error' }, edit.error) : null,
    h('textarea', {
      key: 'editor',
      className: 'canvas-editor',
      'data-testid': 'canvas-editor',
      'aria-label': CANVAS_COPY.editorLabel(fileNameOf(path)),
      spellCheck: false,
      value: edit.draft,
      readOnly: edit.saving,
      onChange: (e: { target: { value: string } }) => {
        dispatch({ type: 'edit-change', path, draft: e.target.value });
      },
    }),
  ];
}

function revisions(tab: CanvasTab, currentText: string | undefined, handlers: Handlers): ReactElement {
  const { onSelectRevision, onRestore } = handlers;
  const { path } = tab;
  const { list, selected } = tab.revisions;
  let listing: ReactNode;
  if (list === null) listing = status(CANVAS_COPY.loading, 'loading');
  else if (list.length === 0) listing = h('p', { className: 'muted', key: 'none' }, CANVAS_COPY.revisionsNone);
  else {
    listing = [
      h('p', { className: 'muted canvas-note', key: 'intro' }, CANVAS_COPY.revisionsIntro),
      h(
        'ul',
        { className: 'canvas-revision-list', key: 'list' },
        list.map((revision) =>
          h(
            'li',
            { key: revision.id },
            h(
              'button',
              {
                type: 'button',
                className: 'ghost',
                'data-testid': 'canvas-revision',
                'aria-pressed': selected?.id === revision.id,
                onClick: () => {
                  onSelectRevision(path, revision.id);
                },
              },
              `${when(revision.at)}, ${CANVAS_COPY.revisionBy(revision.taskId)}`,
            ),
          ),
        ),
      ),
    ];
  }
  let chosen: ReactNode = null;
  if (selected !== undefined) {
    if (selected.state === 'loading') chosen = status(CANVAS_COPY.loading, 'chosen');
    else if (!selected.state.ok) chosen = h('p', { role: 'alert', key: 'chosen' }, selected.state.message);
    else {
      const older = selected.state.file;
      chosen = h(
        'div',
        { className: 'canvas-revision-view', key: 'chosen' },
        h(
          'div',
          { className: 'canvas-revision-head' },
          h('strong', null, CANVAS_COPY.diffTitle),
          h(
            'button',
            {
              type: 'button',
              'data-testid': 'canvas-restore',
              disabled: tab.revisions.restoring,
              onClick: () => {
                onRestore(path, selected.id);
              },
            },
            tab.revisions.restoring ? CANVAS_COPY.restoring : CANVAS_COPY.restore,
          ),
        ),
        // Two texts are compared line by line; anything else (a picture) is shown as it was.
        older.kind === 'text' && currentText !== undefined ? h(DiffView, { older: older.text ?? '', newer: currentText }) : h(CanvasFileView, { file: older, mode: null, doc: { phase: 'none' } }),
      );
    }
  }
  return h(
    'div',
    { className: 'canvas-revisions' },
    listing,
    tab.revisions.error !== undefined ? h('p', { className: 'canvas-error', role: 'alert', key: 'error' }, tab.revisions.error) : null,
    chosen,
  );
}

function body(tab: CanvasTab, handlers: Handlers): ReactElement {
  let content: ReactNode;
  if (tab.load.phase === 'loading') content = status(CANVAS_COPY.loading);
  else if (!tab.load.result.ok) content = h('p', { role: 'alert', 'data-testid': 'canvas-error' }, tab.load.result.message);
  else {
    const file = tab.load.result.file;
    content = [
      file.inReviewCopy === true ? h('p', { className: 'canvas-notice', role: 'note', 'data-testid': 'canvas-review-copy', key: 'copy' }, CANVAS_COPY.inReviewCopy) : null,
      tab.notice !== undefined ? h('p', { className: 'canvas-notice', role: 'status', key: 'notice' }, tab.notice) : null,
      tab.edit !== null
        ? editor(tab, tab.edit, handlers.dispatch)
        : tab.revisions.open
          ? h('div', { key: 'revisions', className: 'canvas-revisions-wrap' }, revisions(tab, file.kind === 'text' ? (file.text ?? '') : undefined, handlers))
          : h(CanvasFileView, { key: 'file', file, mode: tab.mode, doc: tab.doc }),
    ];
  }
  return h('div', { className: 'canvas-body', role: 'tabpanel', key: 'body' }, content);
}

/** The strip of file buttons and, once a file is open, the pane with its tabs. Null when there is nothing to show. */
export function CanvasFrame(props: CanvasFrameProps): ReactElement | null {
  const { state, buttons, reply } = props;
  const active = state.tabs.find((tab) => tab.path === state.active) ?? state.tabs[0];
  if (active === undefined && buttons.length === 0 && reply === 'none') return null;
  return h(
    'div',
    { className: 'canvas-root' },
    buttons.length > 0 || reply !== 'none' ? strip(props) : null,
    active !== undefined
      ? h('aside', { className: 'canvas-pane', 'data-testid': 'canvas-pane', 'aria-label': CANVAS_COPY.paneLabel, key: 'pane' }, tabs(state, active, props.dispatch), toolbar(active, props), body(active, props))
      : null,
  );
}
