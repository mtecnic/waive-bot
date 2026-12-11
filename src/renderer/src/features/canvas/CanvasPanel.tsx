import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { CanvasReadResult } from '../../../../shared/canvas';
import { useChatStore } from '../chat/store';
import { CanvasFrame } from './CanvasFrame';
import { canvasReducer, EMPTY_CANVAS, latestLongReply, OPEN_FILE_EVENT, replyFileName, writtenFiles } from './canvasLogic';
import type { CanvasTab } from './canvasLogic';
import { CANVAS_COPY } from './copy';
import { rendererFor } from './fileTypes';
import './canvas.css';

export interface CanvasPanelProps {
  /** The bot whose folder the files are in. */
  botId: string;
  sessionId: string;
  /** Simple mode: the panel stays out of the way until a file is opened. */
  simple: boolean;
}

/** How many of the conversation's files are offered as buttons; the newest ones. */
const MAX_FILE_BUTTONS = 6;

const failedRead: CanvasReadResult = { ok: false, message: CANVAS_COPY.failed };

/**
 * The panel beside a chat that shows a file a bot is working on, by kind
 * (text, Markdown, a page preview that cannot run or load anything, a
 * picture, a table), with its earlier versions and an edit mode (ledger
 * rows P-371 to P-374).
 *
 * Which files there are is read from the conversation's own tool results;
 * what is in them is fetched from the host, which resolves every path
 * inside the bot's folder. This component holds no file content of its own
 * beyond what is on screen: the state is in canvasLogic.ts, the drawing in
 * views.ts.
 *
 * For a bot whose changes are reviewed first, the files are read from the
 * copy it works in and the pane says so: they are not in the owner's
 * folder yet, and cannot be edited or stepped back from here.
 *
 * In simple mode a tab opens only when the owner asks for one. Otherwise a
 * file a bot writes during a turn opens by itself, as in the earlier
 * projects' viewer.
 */
export function CanvasPanel({ botId, sessionId, simple }: CanvasPanelProps) {
  const messages = useChatStore((s) => s.messages);
  const streaming = useChatStore((s) => s.activeTurnId !== null);
  const [state, dispatch] = useReducer(canvasReducer, EMPTY_CANVAS);
  const [replySave, setReplySave] = useState<{ id: string; phase: 'saving' | 'saved' } | { id: string; phase: 'failed'; message: string } | null>(null);

  const files = useMemo(() => writtenFiles(messages), [messages]);
  const reply = useMemo(() => latestLongReply(messages), [messages]);

  /** The version of each file that was last acted on, and whether this conversation's first look is done. */
  const seen = useRef<{ key: string; versions: Map<string, number>; started: boolean }>({ key: '', versions: new Map(), started: false });
  /** The version of each open tab that was last asked for. */
  const fetched = useRef(new Map<string, number>());
  const listing = useRef(new Set<string>());
  const openPaths = state.tabs.map((tab) => tab.path).join('\n');

  // Another conversation or another bot: the tabs belonged to the one before.
  useEffect(() => {
    dispatch({ type: 'reset' });
    fetched.current.clear();
    listing.current.clear();
    setReplySave(null);
  }, [botId, sessionId]);

  // A file a tool wrote: an open tab is read again; in the full view a new file opens by itself while a turn runs.
  useEffect(() => {
    const key = `${botId}\n${sessionId}`;
    const memo = seen.current;
    const first = memo.key !== key || !memo.started;
    if (memo.key !== key) seen.current = { key, versions: new Map(), started: false };
    const versions = seen.current.versions;
    const open = new Set(openPaths === '' ? [] : openPaths.split('\n'));
    for (const file of files) {
      if (versions.get(file.path) === file.version) continue;
      versions.set(file.path, file.version);
      // What was already in the conversation when it was opened is not news.
      if (first) continue;
      if (open.has(file.path)) dispatch({ type: 'reload', path: file.path });
      else if (!simple && streaming && file.change !== 'deleted') dispatch({ type: 'open', path: file.path });
    }
    seen.current.started = true;
    // `openPaths` is read, not watched: a tab opening is not a file changing.
  }, [files, botId, sessionId, simple, streaming]);

  // A file's card in the conversation asked for it. Only a path this conversation's own tool results name is opened.
  useEffect(() => {
    const onOpen = (event: Event): void => {
      const path = (event as CustomEvent<{ path?: unknown }>).detail?.path;
      if (typeof path === 'string' && files.some((file) => file.path === path && file.change !== 'deleted')) dispatch({ type: 'open', path });
    };
    window.addEventListener(OPEN_FILE_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_FILE_EVENT, onOpen);
  }, [files]);

  // Anything else that changes the bot's files (an undo, a restore, a save from here): open tabs are read again.
  useEffect(
    () =>
      window.waivebot.files.onChanged((changedBot) => {
        if (changedBot === botId) dispatch({ type: 'reload-all' });
      }),
    [botId],
  );

  // A review was applied or thrown away: a file that was read from the bot's copy is now read from the folder.
  useEffect(() => window.waivebot.review.onChanged(() => dispatch({ type: 'reload-all' })), []);

  // Read every tab whose file was asked for (again).
  useEffect(() => {
    for (const tab of state.tabs) {
      if (fetched.current.get(tab.path) === tab.version) continue;
      fetched.current.set(tab.path, tab.version);
      const { path, version } = tab;
      // With the conversation named: a reviewed bot's files are in its copy until the owner accepts them.
      void window.waivebot.files.readText(botId, path, sessionId).then(
        (result) => {
          dispatch({ type: 'loaded', path, version, result });
          if (!result.ok || rendererFor(result.file.path, result.file.kind) !== 'document') return;
          // PDF and Office files are read by the isolated document reader; the page draws its description.
          dispatch({ type: 'doc', path, doc: { phase: 'loading' } });
          void window.waivebot.attachments.previewWorkspaceFile(botId, path, sessionId).then(
            (doc) => dispatch({ type: 'doc', path, doc: { phase: 'done', result: doc } }),
            () => dispatch({ type: 'doc', path, doc: { phase: 'done', result: { ok: false, reason: 'unavailable', message: CANVAS_COPY.documentFailed } } }),
          );
        },
        () => dispatch({ type: 'loaded', path, version, result: failedRead }),
      );
    }
    for (const path of [...fetched.current.keys()]) if (!state.tabs.some((tab) => tab.path === path)) fetched.current.delete(path);
  }, [state.tabs, botId, sessionId]);

  // The list of earlier versions, whenever the menu is open and has none yet.
  useEffect(() => {
    for (const tab of state.tabs) {
      if (!tab.revisions.open || tab.revisions.list !== null || listing.current.has(tab.path)) continue;
      const { path } = tab;
      listing.current.add(path);
      void window.waivebot.files
        .revisions(botId, path)
        .then(
          (list) => dispatch({ type: 'revisions-loaded', path, list }),
          () => dispatch({ type: 'revisions-loaded', path, list: [] }),
        )
        .finally(() => listing.current.delete(path));
    }
  }, [state.tabs, botId]);

  const selectRevision = (path: string, id: string): void => {
    dispatch({ type: 'revision-select', path, id });
    void window.waivebot.files.revisionText(botId, id).then(
      (result) => dispatch({ type: 'revision-loaded', path, id, result }),
      () => dispatch({ type: 'revision-loaded', path, id, result: failedRead }),
    );
  };

  const restore = (path: string, id: string): void => {
    dispatch({ type: 'restore-start', path });
    void window.waivebot.files.restoreRevision(botId, id).then(
      (result) => dispatch({ type: 'restore-done', path, ok: result.ok, message: result.ok ? CANVAS_COPY.restored : (result.message ?? CANVAS_COPY.failed) }),
      () => dispatch({ type: 'restore-done', path, ok: false, message: CANVAS_COPY.failed }),
    );
  };

  const save = (tab: CanvasTab): void => {
    if (tab.edit === null || tab.load.phase !== 'done' || !tab.load.result.ok) return;
    const { path } = tab;
    const content = tab.edit.draft;
    dispatch({ type: 'save-start', path });
    // The hash of the file as it was read: the host refuses the save when the file has changed since.
    void window.waivebot.files.saveText(botId, path, content, tab.load.result.file.hash).then(
      (result) => dispatch(result.ok ? { type: 'saved', path, hash: result.hash, content, notice: CANVAS_COPY.saved } : { type: 'save-failed', path, message: result.message }),
      () => dispatch({ type: 'save-failed', path, message: CANVAS_COPY.failed }),
    );
  };

  // Only ever on a click: a reply is never turned into a file by itself.
  const saveReply = (): void => {
    if (reply === null) return;
    const { id, text } = reply;
    setReplySave({ id, phase: 'saving' });
    void window.waivebot.files.saveReply(botId, replyFileName(text), text).then(
      (result) => {
        if (result.ok && result.path !== undefined) {
          setReplySave({ id, phase: 'saved' });
          dispatch({ type: 'open', path: result.path });
        } else setReplySave({ id, phase: 'failed', message: result.message ?? CANVAS_COPY.failed });
      },
      () => setReplySave({ id, phase: 'failed', message: CANVAS_COPY.failed }),
    );
  };

  const paneOpen = state.tabs.length > 0;
  const buttons = files.filter((file) => file.change !== 'deleted').slice(-MAX_FILE_BUTTONS);
  const replyState = reply !== null && replySave?.id === reply.id ? replySave : null;
  // In simple mode the offer appears once the panel is in use; the file buttons are always the way in.
  const offerReply = reply !== null && replyState?.phase !== 'saved' && (!simple || paneOpen);
  if (!paneOpen && buttons.length === 0 && !offerReply) return null;

  return (
    <CanvasFrame
      state={state}
      buttons={buttons.map((file) => file.path)}
      reply={offerReply ? (replyState?.phase === 'saving' ? 'saving' : 'offered') : 'none'}
      {...(replyState?.phase === 'failed' ? { replyError: replyState.message } : {})}
      dispatch={dispatch}
      onSaveReply={saveReply}
      onSave={save}
      onSelectRevision={selectRevision}
      onRestore={restore}
    />
  );
}
