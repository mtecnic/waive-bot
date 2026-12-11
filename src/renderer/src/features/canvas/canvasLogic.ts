import type { PreviewResult } from '../../../../shared/attachments';
import type { CanvasReadResult, FileRevision } from '../../../../shared/canvas';
import { turnText } from '../chat/model';
import type { ChatItem } from '../chat/model';
import type { CanvasMode } from './fileTypes';

// The file panel's state, as plain functions: what the conversation says
// about files, which tabs are open, and what each one is showing. The
// component in CanvasPanel.tsx only fetches and draws.

/** A file a tool of this conversation wrote (or deleted), as its results say. */
export interface WrittenFile {
  path: string;
  change: 'created' | 'modified' | 'deleted';
  /** How many results have named this file so far. It goes up when the file is written again. */
  version: number;
}

/**
 * The files this conversation's tools changed, oldest first by their last
 * change. Read from the results the chat already holds (`ui.kind ===
 * 'file'`): the app's own record of what a tool did, never the model's
 * words about it.
 */
export function writtenFiles(messages: readonly ChatItem[]): WrittenFile[] {
  const byPath = new Map<string, WrittenFile>();
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const part of message.parts) {
      if (part.kind !== 'step') continue;
      for (const call of part.toolCalls) {
        const ui = call.result?.ok === true ? call.result.ui : undefined;
        if (ui?.kind !== 'file' || ui.path === '') continue;
        const version = (byPath.get(ui.path)?.version ?? 0) + 1;
        // Re-inserted, so the order is that of the last change.
        byPath.delete(ui.path);
        byPath.set(ui.path, { path: ui.path, change: ui.change, version });
      }
    }
  }
  return [...byPath.values()];
}

/** Sent on the window by a file's card in the conversation: "show this file in the pane". Its detail is `{ path }`. */
export const OPEN_FILE_EVENT = 'waivebot:open-file';

/** A reply at least this long is offered "save as a file". Shorter ones are messages, not documents. */
export const LONG_REPLY_CHARS = 1200;

/** The newest finished reply, when it is long enough to be worth keeping as a file. Null while it is still being written. */
export function latestLongReply(messages: readonly ChatItem[]): { id: string; text: string } | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message === undefined || message.role !== 'assistant') continue;
    if (message.streaming) return null;
    const text = turnText(message).trim();
    return text.length >= LONG_REPLY_CHARS ? { id: message.id, text } : null;
  }
  return null;
}

/**
 * A file name for a saved reply, from its first heading or first line. The
 * words are the model's, so they are held to letters, digits, spaces and
 * hyphens; the host checks the name again and adds the ending.
 */
export function replyFileName(text: string, fallback = 'reply'): string {
  const first = text.split('\n').find((line) => line.trim() !== '') ?? '';
  const name = first
    .replace(/^#+\s*/, '')
    .replace(/[^\p{L}\p{N} -]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim();
  return name === '' ? fallback : name;
}

export interface CanvasTab {
  path: string;
  /** Null: the view's usual mode. */
  mode: CanvasMode | null;
  load: { phase: 'loading' } | { phase: 'done'; result: CanvasReadResult };
  /** Goes up when the file should be read again. */
  version: number;
  /** For PDF and Office files: what the document reader made of it. */
  doc: { phase: 'none' } | { phase: 'loading' } | { phase: 'done'; result: PreviewResult };
  edit: { draft: string; saving: boolean; error?: string; stale: boolean } | null;
  notice?: string;
  revisions: {
    open: boolean;
    list: FileRevision[] | null;
    selected?: { id: string; state: 'loading' | CanvasReadResult };
    restoring: boolean;
    error?: string;
  };
}

export interface CanvasState {
  tabs: CanvasTab[];
  active: string | null;
}

export const EMPTY_CANVAS: CanvasState = { tabs: [], active: null };

/** More tabs than this and the oldest one that is not being edited makes room. */
export const MAX_TABS = 8;

export type CanvasAction =
  | { type: 'reset' }
  | { type: 'open'; path: string }
  | { type: 'close'; path: string }
  | { type: 'activate'; path: string }
  | { type: 'reload'; path: string }
  | { type: 'reload-all' }
  | { type: 'loaded'; path: string; version: number; result: CanvasReadResult }
  | { type: 'doc'; path: string; doc: CanvasTab['doc'] }
  | { type: 'mode'; path: string; mode: CanvasMode }
  | { type: 'edit-start'; path: string }
  | { type: 'edit-change'; path: string; draft: string }
  | { type: 'edit-discard'; path: string }
  | { type: 'save-start'; path: string }
  | { type: 'save-failed'; path: string; message: string }
  | { type: 'saved'; path: string; hash: string; content: string; notice: string }
  | { type: 'revisions-toggle'; path: string }
  | { type: 'revisions-loaded'; path: string; list: FileRevision[] }
  | { type: 'revision-select'; path: string; id: string }
  | { type: 'revision-loaded'; path: string; id: string; result: CanvasReadResult }
  | { type: 'restore-start'; path: string }
  | { type: 'restore-done'; path: string; ok: boolean; message: string };

const newTab = (path: string): CanvasTab => ({ path, mode: null, load: { phase: 'loading' }, version: 1, doc: { phase: 'none' }, edit: null, revisions: { open: false, list: null, restoring: false } });

function withoutNotice(tab: CanvasTab): CanvasTab {
  const { notice: _notice, ...rest } = tab;
  return rest;
}

function update(state: CanvasState, path: string, change: (tab: CanvasTab) => CanvasTab): CanvasState {
  let found = false;
  const tabs = state.tabs.map((tab) => {
    if (tab.path !== path) return tab;
    found = true;
    return change(tab);
  });
  return found ? { ...state, tabs } : state;
}

/** Asks for the file again, unless the owner is in the middle of editing it: then the edit is kept and marked as behind. */
function refreshed(tab: CanvasTab): CanvasTab {
  if (tab.edit !== null) return tab.edit.stale ? tab : { ...tab, edit: { ...tab.edit, stale: true } };
  // The versions list is fetched again when it is next looked at.
  const selected = tab.revisions.open ? tab.revisions.selected : undefined;
  return { ...tab, version: tab.version + 1, revisions: { open: tab.revisions.open, list: null, restoring: false, ...(selected !== undefined ? { selected } : {}) } };
}

export function canvasReducer(state: CanvasState, action: CanvasAction): CanvasState {
  switch (action.type) {
    case 'reset':
      return EMPTY_CANVAS;
    case 'open': {
      if (action.path === '') return state;
      if (state.tabs.some((tab) => tab.path === action.path)) return { ...state, active: action.path };
      let tabs = [...state.tabs, newTab(action.path)];
      if (tabs.length > MAX_TABS) {
        // An edit in progress is never closed to make room.
        const drop = tabs.findIndex((tab) => tab.edit === null && tab.path !== action.path);
        if (drop !== -1) tabs = tabs.filter((_, i) => i !== drop);
      }
      return { tabs, active: action.path };
    }
    case 'close': {
      const at = state.tabs.findIndex((tab) => tab.path === action.path);
      if (at === -1) return state;
      const tabs = state.tabs.filter((_, i) => i !== at);
      const active = state.active !== action.path ? state.active : (tabs[Math.min(at, tabs.length - 1)]?.path ?? null);
      return { tabs, active };
    }
    case 'activate':
      return state.tabs.some((tab) => tab.path === action.path) ? { ...state, active: action.path } : state;
    case 'reload':
      return update(state, action.path, refreshed);
    case 'reload-all':
      return { ...state, tabs: state.tabs.map(refreshed) };
    case 'loaded':
      // An answer for a request that was since asked again is dropped: the newer one is on its way.
      return update(state, action.path, (tab) => (tab.version === action.version ? { ...tab, load: { phase: 'done', result: action.result } } : tab));
    case 'doc':
      return update(state, action.path, (tab) => ({ ...tab, doc: action.doc }));
    case 'mode':
      return update(state, action.path, (tab) => ({ ...tab, mode: action.mode }));
    case 'edit-start':
      return update(state, action.path, (tab) => {
        if (tab.load.phase !== 'done' || !tab.load.result.ok) return tab;
        const file = tab.load.result.file;
        if (file.kind !== 'text' || file.truncated || file.text === undefined) return tab;
        return { ...withoutNotice(tab), edit: { draft: file.text, saving: false, stale: false }, revisions: { open: false, list: tab.revisions.list, restoring: false } };
      });
    case 'edit-change':
      return update(state, action.path, (tab) => (tab.edit === null || tab.edit.saving ? tab : { ...tab, edit: { ...tab.edit, draft: action.draft } }));
    case 'edit-discard':
      return update(state, action.path, (tab) => {
        if (tab.edit === null) return tab;
        // Read again: the file may have moved on while it was being edited, whether or not the page was told
        // (a save that was refused because the file had changed says exactly that).
        return { ...tab, edit: null, version: tab.version + 1 };
      });
    case 'save-start':
      return update(state, action.path, (tab) => {
        if (tab.edit === null) return tab;
        const { error: _error, ...edit } = tab.edit;
        return { ...tab, edit: { ...edit, saving: true } };
      });
    case 'save-failed':
      return update(state, action.path, (tab) => (tab.edit === null ? tab : { ...tab, edit: { ...tab.edit, saving: false, error: action.message } }));
    case 'saved':
      return update(state, action.path, (tab) => {
        if (tab.load.phase !== 'done' || !tab.load.result.ok) return { ...tab, edit: null, version: tab.version + 1 };
        const file = { ...tab.load.result.file, text: action.content, hash: action.hash, bytes: new TextEncoder().encode(action.content).byteLength };
        // Read again as well: the host may have kept the file's own line endings, which the page does not see.
        return { ...tab, load: { phase: 'done', result: { ok: true, file } }, edit: null, notice: action.notice, version: tab.version + 1, revisions: { open: false, list: null, restoring: false } };
      });
    case 'revisions-toggle':
      return update(state, action.path, (tab) => ({ ...tab, revisions: tab.revisions.open ? { open: false, list: tab.revisions.list, restoring: false } : { open: true, list: null, restoring: false } }));
    case 'revisions-loaded':
      return update(state, action.path, (tab) => ({ ...tab, revisions: { ...tab.revisions, list: action.list } }));
    case 'revision-select':
      return update(state, action.path, (tab) => {
        const { error: _error, ...rest } = tab.revisions;
        return { ...tab, revisions: { ...rest, selected: { id: action.id, state: 'loading' } } };
      });
    case 'revision-loaded':
      return update(state, action.path, (tab) => (tab.revisions.selected?.id === action.id ? { ...tab, revisions: { ...tab.revisions, selected: { id: action.id, state: action.result } } } : tab));
    case 'restore-start':
      return update(state, action.path, (tab) => ({ ...tab, revisions: { ...tab.revisions, restoring: true } }));
    case 'restore-done':
      return update(state, action.path, (tab) =>
        action.ok
          ? { ...tab, notice: action.message, version: tab.version + 1, revisions: { open: false, list: null, restoring: false } }
          : { ...tab, revisions: { ...tab.revisions, restoring: false, error: action.message } },
      );
    default:
      return state;
  }
}
