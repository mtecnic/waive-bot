import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import type { ChatControlsPatch } from '../../../../shared/sessions';
import type { Settings } from '../../../../shared/settings';
import { BrandMark } from '../../shell/BrandMark';
import { Icon } from '../../shell/icons';
import { useAppStore } from '../../state/appStore';
import { placeInChat } from '../approvals/placement';
import { ChecklistPill, Guide } from '../onboarding';
import { attachmentLimits } from '../../../../shared/attachmentLimits';
import { addFiles } from '../attachments/composerFiles';
import { PreviewPane } from '../attachments/PreviewPane';
import { CanvasPanel } from '../canvas/CanvasPanel';
import { PushToTalk } from '../voice/PushToTalk';
import type { PreviewSource } from '../attachments/PreviewPane';
import { MAX_ATTACHMENT_BYTES, budgetProblem, byteLength, withAttachments } from '../onboarding/attachments';
import type { Attachment } from '../onboarding/attachments';
import { copy } from '../onboarding/copy';
import { withTrustConfirmed } from '../bots/botCopy';
import type { ConfirmedLevel } from '../bots/botCopy';
import { ChatControls } from './ChatControls';
import { chatLevel } from './levelModel';
import { canSendPictures, turnWithoutTask } from './chatLogic';
import { Composer } from './Composer';
import { ContextWarning } from './ContextWarning';
import { MessageList } from './MessageList';
import { ModelPicker } from './ModelPicker';
import type { Picture } from './pictures';
import type { FleetInboxItem } from '../../../../shared/fleet';
import type { SessionSummary } from '../../../../shared/sessions';
import { GroupHeader, InboxCards, SideChatHeader } from '../fleet/chatSlots';
import { kindOfSessionId, READ_ONLY_KINDS } from './sessionKinds';
import { loadSession, refreshOpenSession } from './sessionLoader';
import { CARRY_ON_COPY, READ_ONLY_COPY, reviewWaitingText } from './statusCopy';
import { chatStore, useChatStore } from './store';
import './chat.css';

/** While the owner types, the host is told so at most this often. */
const TYPING_EVERY_MS = 2000;

/** The longest message the host accepts as an addition to a running task. */
const MAX_STEER_CHARS = 20_000;

/**
 * Shown when setup was put aside before any model was connected. One clear
 * way forward (the guide, which does the looking), with Settings for people
 * who would rather do it by hand.
 */
function EmptyState() {
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const updateOnboarding = useAppStore((s) => s.updateOnboarding);
  return (
    <div className="empty-state" data-testid="empty-state">
      <BrandMark size={44} />
      <h2>{copy.emptyTitle}</h2>
      <p>{copy.emptyBody}</p>
      <div className="empty-actions">
        <button
          type="button"
          className="primary"
          data-testid="empty-finish-setup"
          onClick={() => {
            // The guide works out the right step from what is saved when it opens.
            void updateOnboarding({ status: 'in-progress' });
          }}
        >
          {copy.emptyFinish}
        </button>
        <button
          type="button"
          className="ob-link"
          data-testid="empty-open-settings"
          onClick={() => {
            setSettingsOpen(true, 'add-provider');
          }}
        >
          {copy.emptySettings}
        </button>
      </div>
    </div>
  );
}

/** Which sentence explains why a conversation cannot be continued here. */
function readOnlyKind(kind: SessionSummary['kind']): keyof typeof READ_ONLY_COPY {
  return kind === 'scheduled' || kind === 'subagent' || kind === 'gateway' || kind === 'background' ? kind : 'generic';
}

/**
 * Results of background tasks waiting for one conversation, kept up to date as the host reports changes. When one
 * of them turns out to be left for the owner while the conversation is on screen, the app may have written a line
 * there that says why, so the stored conversation is read again.
 */
function useInbox(sessionId: string): FleetInboxItem[] {
  const [items, setItems] = useState<FleetInboxItem[]>([]);
  useEffect(() => {
    let cancelled = false;
    let left: number | null = null;
    const load = (): void => {
      void window.waivebot.fleet.board().then(
        (board) => {
          if (cancelled) return;
          const mine = board.inbox.filter((item) => item.toSessionId === sessionId);
          setItems(mine);
          const now = mine.filter((item) => item.carryOn === 'held').length;
          // A plan on screen is not in the stored conversation, and nothing is written beside one that waits.
          if (left !== null && now > left && chatStore.getState().plan === undefined) void refreshOpenSession();
          left = now;
        },
        () => undefined,
      );
    };
    load();
    const off = window.waivebot.fleet.onChanged(load);
    return () => {
      cancelled = true;
      off();
    };
  }, [sessionId]);
  return items;
}

export function ChatView({ settings }: { settings: Settings }) {
  const groupId = useChatStore((s) => s.groupId);
  const sideOf = useChatStore((s) => s.sideOf);
  const messages = useChatStore((s) => s.messages);
  const streaming = useChatStore((s) => s.activeTurnId !== null);
  const todo = useChatStore((s) => s.todo);
  const plan = useChatStore((s) => s.plan);
  const queuedSteers = useChatStore((s) => s.queuedSteers);
  const meter = useChatStore((s) => s.meter);
  const controls = useChatStore((s) => s.controls);
  const modeChosen = useChatStore((s) => s.modeChosen);
  const botId = useChatStore((s) => s.botId);
  const pinnedModel = useChatStore((s) => s.pinnedModel);
  const readOnly = useChatStore((s) => s.readOnly);
  const loading = useChatStore((s) => s.loading);
  const stale = useChatStore((s) => s.stale);
  const sessionId = useChatStore((s) => s.sessionId);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const settingsError = useAppStore((s) => s.settingsError);
  const runs = useAppStore((s) => s.runs);
  const modelLists = useAppStore((s) => s.models);

  const simple = settings.ui.simpleMode;
  const group = groupId === null ? undefined : settings.groups.find((entry) => entry.id === groupId);
  const inbox = useInbox(sessionId);
  const waitingReview = useAppStore((s) => s.reviews.find((review) => review.sessionId === sessionId && review.pending > 0));
  const setView = useAppStore((s) => s.setView);
  // What a bot is waiting on the owner for in this conversation is answered here, beside the call it is about.
  const approvalItems = useAppStore((s) => s.approvals);
  const approvals = useMemo(() => placeInChat(approvalItems, { sessionId, messages, plan }), [approvalItems, sessionId, messages, plan]);
  const model = pinnedModel ?? settings.roles.main;
  const hasProviders = settings.providers.length > 0;
  // First-run setup owns the chat area until it is finished or skipped. It
  // never blocks the composer: a model that is ready can be used straight away.
  const onboarding = settings.onboarding.status;
  const guideActive = onboarding === 'new' || onboarding === 'in-progress';

  // A conversation remembered from before a reload, or one whose run the host
  // lost, is shown as the host stored it.
  useEffect(() => {
    if (loading || stale) void refreshOpenSession();
    // Asked once per conversation and per loss; the answer clears both flags.
  }, [sessionId, loading, stale]);

  // A task can run in this conversation without this page having started it
  // in its present life: one begun before a reload, or one left running when
  // another chat was opened. Its events do not reach the page, so the stored
  // conversation is read again whenever the host reports progress on it.
  const ownRuns = useRef(new Set<string>());
  const sessionRun = runs.find((run) => run.sessionId === sessionId && run.parentId === undefined);
  if (sessionRun !== undefined && streaming) ownRuns.current.add(sessionRun.id);
  const elsewhere = sessionRun !== undefined && !streaming && !ownRuns.current.has(sessionRun.id) ? sessionRun : undefined;
  const elsewhereKey = elsewhere === undefined ? null : `${elsewhere.id}:${String(elsewhere.step)}:${elsewhere.state}`;
  // A turn the app started by itself leaves the box open: the owner's message goes first, and the host stops that
  // turn for it. What it had written by then is in the stored conversation, which is read again afterwards.
  const carryingOn = elsewhere?.carryOn !== undefined;
  const cutIn = useRef<string | null>(null);
  if (streaming && sessionRun?.carryOn !== undefined) cutIn.current = sessionId;
  useEffect(() => {
    if (streaming || cutIn.current === null) return;
    const here = cutIn.current === sessionId;
    cutIn.current = null;
    if (here) void refreshOpenSession();
  }, [streaming, sessionId]);
  const typedAt = useRef(0);
  const typing = useCallback((): void => {
    const now = Date.now();
    if (now - typedAt.current < TYPING_EVERY_MS) return;
    typedAt.current = now;
    window.waivebot.chat.typing(chatStore.getState().sessionId);
  }, []);

  const watched = useRef(false);
  useEffect(() => {
    if (elsewhereKey === null && !watched.current) return;
    // Once more after the run has gone, for its ending.
    watched.current = elsewhereKey !== null;
    void refreshOpenSession();
  }, [elsewhereKey]);

  const noTaskFor = turnWithoutTask(messages);
  useEffect(() => {
    if (noTaskFor === null) return;
    let cancelled = false;
    // The host numbers tasks itself; the newest one of this conversation is the turn that just ended.
    void window.waivebot.usage.summary().then(
      (summary) => {
        const task = summary.recentTasks.find((t) => t.sessionId === sessionId);
        if (!cancelled && task !== undefined) chatStore.getState().setTaskId(noTaskFor, task.taskId);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [noTaskFor, sessionId]);

  const blockedReason = readOnly
    ? READ_ONLY_COPY[readOnlyKind(kindOfSessionId(sessionId))]
    : elsewhere !== undefined && !carryingOn
      ? 'A task is running in this conversation. You can stop it in the bar above.'
      : !hasProviders
        ? 'Connect a model to start chatting'
        : model === undefined
          ? 'Choose a model to start chatting'
          : null;

  // Files and long pastes wait here as chips until the next message takes them along.
  const [attachments, setAttachmentState] = useState<Attachment[]>([]);
  // Files are read one after another; the limits must count the ones added a moment ago, before React has rendered them.
  const waiting = useRef<Attachment[]>([]);
  const setAttachments = (next: Attachment[]): void => {
    waiting.current = next;
    setAttachmentState(next);
  };
  const [pictures, setPictureState] = useState<Picture[]>([]);
  const waitingPictures = useRef<Picture[]>([]);
  const setPictures = (next: Picture[]): void => {
    waitingPictures.current = next;
    setPictureState(next);
  };
  const [attachNote, setAttachNote] = useState<string | null>(null);
  /** Something worth knowing about a file that was attached (not a refusal). */
  const [attachInfo, setAttachInfo] = useState<string | null>(null);
  /** The waiting file the owner is looking at, if any. */
  const [preview, setPreview] = useState<PreviewSource | null>(null);
  // Text for the message box from outside it: what was spoken, or typed into the quick-entry window. It lands
  // in the box as a draft; only the owner pressing send turns it into a message.
  const [insertion, setInsertion] = useState<{ seq: number; text: string } | null>(null);
  const insertText = useCallback((text: string): void => {
    setInsertion((previous) => ({ seq: (previous?.seq ?? 0) + 1, text }));
  }, []);
  useEffect(() => window.waivebot.voice.onQuickEntry(insertText), [insertText]);
  /** Files are read one batch after another, so a second drop waits for the first and sees what it added. */
  const reading = useRef<Promise<void>>(Promise.resolve());
  const [planFirst, setPlanFirst] = useState(false);
  const [dragging, setDragging] = useState(false);
  // dragenter and dragleave fire for every child element; only the outermost pair counts.
  const dragDepth = useRef(0);

  // Pictures are an advanced feature for now: simple mode keeps the one friendly note about file types.
  const picturesAllowed = !simple && !readOnly && canSendPictures(settings, model, modelLists);

  const send = (text: string): boolean => {
    if (model === undefined) return false;
    const request = chatStore.getState().beginTurn(withAttachments(text, attachments), model, {
      ...(pictures.length > 0 ? { images: pictures.map((p) => p.image) } : {}),
      ...(planFirst && !simple ? { planFirst: true } : {}),
    });
    if (request === null) return false;
    window.waivebot.chat.send(request);
    setAttachments([]);
    setPictures([]);
    setAttachNote(null);
    setAttachInfo(null);
    setPreview(null);
    return true;
  };

  /** A message typed while a task runs joins that task at its next step instead of waiting for it to end. */
  const steer = (text: string): boolean => {
    const whole = withAttachments(text, attachments);
    if (whole.length > MAX_STEER_CHARS) {
      setAttachNote('That is too long to add to a running task. Send it when the task has finished.');
      return false;
    }
    const turnId = chatStore.getState().queueSteer(whole);
    if (turnId === null) return false;
    window.waivebot.chat.steer(turnId, whole);
    setAttachments([]);
    setAttachNote(null);
    setAttachInfo(null);
    setPreview(null);
    return true;
  };

  const continueRun = (): void => {
    if (model === undefined) return;
    const request = chatStore.getState().beginTurn('', model, { resume: true });
    if (request !== null) window.waivebot.chat.send(request);
  };

  const changeControls = (patch: ChatControlsPatch): void => {
    const state = chatStore.getState();
    // What the "Asking" picker showed when the owner chose: for a conversation with no level of its own that is
    // its bot's, so choosing anything else is a change even when it is the level the store starts with.
    const shown = chatLevel({ modeChosen: state.modeChosen, mode: state.controls.permissionMode, bot: settings.bots.find((entry) => entry.id === state.botId), group: state.groupId !== null }).shown;
    const changed = state.setControls(patch, shown);
    // Sent even between turns: the host keeps it with the conversation and a running task reads it before its next step.
    if (changed !== null) window.waivebot.chat.setControls(chatStore.getState().sessionId, changed);
  };

  /** The owner confirmed "Trusted" or "Full auto" for a bot from a chat: kept with the bot, so it is asked once. */
  const rememberLevelConfirmed = (id: string, level: ConfirmedLevel): void => {
    const current = useAppStore.getState().settings;
    if (current === null) return;
    const bots = current.bots.map((entry) => (entry.id === id ? { ...entry, trustConfirmed: withTrustConfirmed(entry.trustConfirmed, level) } : entry));
    void useAppStore.getState().saveSettings({ ...current, bots });
  };

  const addAttachment = (name: string, text: string, pasted = false): void => {
    setAttachments([...waiting.current, { id: globalThis.crypto.randomUUID(), name, text, ...(pasted ? { pasted: true } : {}) }]);
  };

  /**
   * Which files exist, how large and how many they may be is decided in one
   * place (composerFiles.ts, from the shared format table and the owner's
   * settings); the picker and a drop both end up here. Text files are read
   * by the page, documents by the isolated parser, pictures by the image
   * worker. A file that is refused is not attached in part.
   */
  const attachFiles = (files: File[]): Promise<void> => {
    const run = reading.current.then(async () => {
      const start = { attachments: waiting.current, pictures: waitingPictures.current };
      const had = new Set([...start.attachments.map((a) => a.id), ...start.pictures.map((p) => p.id)]);
      const result = await addFiles(files, start, {
        api: window.waivebot.attachments,
        limits: settings,
        picturesAllowed,
        newId: () => globalThis.crypto.randomUUID(),
      });
      // Added to what is waiting NOW: a chip removed, or text pasted, while the files were being read stays as it is.
      setAttachments([...waiting.current, ...result.attachments.filter((a) => !had.has(a.id))]);
      setPictures([...waitingPictures.current, ...result.pictures.filter((p) => !had.has(p.id))]);
      setAttachNote(result.refusal);
      setAttachInfo(result.note);
    });
    reading.current = run.catch(() => undefined);
    return run;
  };

  const attachPastedText = (text: string): boolean => {
    // Measured in bytes like a file, so the same limit means the same thing.
    const size = byteLength(text);
    if (size > MAX_ATTACHMENT_BYTES) {
      setAttachNote(copy.attachPasteTooBig);
      return true;
    }
    const { maxPerMessage } = attachmentLimits(settings);
    if (waiting.current.length + waitingPictures.current.length >= maxPerMessage) {
      setAttachNote(copy.attachTooMany(copy.attachPastedName, maxPerMessage));
      return true;
    }
    if (budgetProblem(waiting.current.filter((a) => a.header === undefined), size) === 'total') {
      setAttachNote(copy.attachTotalTooBig(copy.attachPastedName));
      return true;
    }
    addAttachment(copy.attachPastedName, text, true);
    setAttachNote(null);
    return true;
  };

  const hasFiles = (e: DragEvent): boolean => Array.from(e.dataTransfer.types).includes('Files');

  const stop = (): void => {
    const turnId = chatStore.getState().abortTurn();
    if (turnId !== null) window.waivebot.chat.abort(turnId);
  };

  const newChat = (): void => {
    // A task still running in the conversation being left carries on; the bar above shows it and can stop it.
    chatStore.getState().newChat();
    setPlanFirst(false);
    setPictures([]);
    setPreview(null);
  };

  const list = (embedded: boolean) => (
    <MessageList
      messages={messages}
      autoScroll={settings.ui.autoScroll}
      simple={simple}
      embedded={embedded}
      todo={todo}
      plan={plan}
      queuedSteers={queuedSteers}
      meter={meter}
      extraRounds={settings.limits.extraRounds.chat}
      approvals={approvals}
      onContinue={!streaming && !readOnly && elsewhere === undefined && model !== undefined ? continueRun : undefined}
    />
  );

  return (
    <main
      className={dragging ? 'chat ob-dragging' : 'chat'}
      data-testid="chat-drop"
      data-session-id={sessionId}
      onDragEnter={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        dragDepth.current += 1;
        setDragging(true);
      }}
      onDragOver={(e) => {
        // Without this the window would navigate to the dropped file.
        if (hasFiles(e)) e.preventDefault();
      }}
      onDragLeave={(e) => {
        if (!hasFiles(e)) return;
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        void attachFiles(Array.from(e.dataTransfer.files));
      }}
    >
      {dragging && (
        <div className="ob-drop-hint" aria-hidden="true">
          {copy.attachDropHint}
        </div>
      )}
      <header className="chat-header">
        <ModelPicker
          settings={settings}
          pinned={pinnedModel}
          onPin={
            messages.length > 0
              ? (ref) => {
                  chatStore.getState().pinModel(ref);
                }
              : undefined
          }
        />
        <span className="spacer" />
        <ChecklistPill settings={settings} />
        <button type="button" className="with-icon" data-testid="new-chat" onClick={newChat} disabled={messages.length === 0 && !readOnly}>
          <Icon name="plus" size={16} />
          New chat
        </button>
        <button
          type="button"
          className="with-icon"
          data-testid="open-settings"
          onClick={() => {
            setSettingsOpen(true);
          }}
        >
          <Icon name="settings" size={16} />
          Settings
        </button>
      </header>
      {settingsError !== null && (
        <div className="banner banner-error" role="alert">
          Settings problem: {settingsError}
        </div>
      )}
      <ContextWarning settings={settings} />
      {group !== undefined && <GroupHeader group={group} bots={settings.bots} />}
      {sideOf !== null && <SideChatHeader title={sideOf.title} botName={sideOf.botName} />}
      <InboxCards
        sessionId={sessionId}
        items={inbox}
        onOpenSession={(id) => {
          void loadSession(id, READ_ONLY_KINDS.has(kindOfSessionId(id)));
        }}
        onDismiss={(id) => {
          void window.waivebot.fleet.dismissInbox(id);
        }}
        onContinue={typing}
      />
      {readOnly && (
        <div className="banner" role="note" data-testid="session-read-only">
          {blockedReason}
        </div>
      )}
      {guideActive ? (
        // The guide decides where the real conversation sits among its own steps.
        <Guide settings={settings} onStarter={send}>
          {messages.length > 0 ? list(true) : null}
        </Guide>
      ) : !hasProviders && messages.length === 0 ? (
        <EmptyState />
      ) : messages.length === 0 ? (
        <div className="empty-state">
          <span className="empty-icon" aria-hidden="true">
            <Icon name="chat" size={22} />
          </span>
          <p className="muted">
            {loading ? 'Opening the conversation…' : model === undefined ? 'Choose a model above to begin.' : 'Send a message to begin.'}
          </p>
        </div>
      ) : (
        list(false)
      )}
      {waitingReview !== undefined && (
        // A reviewed bot wrote in its own copy. Said here, where the owner is looking, and not only as a number in the menu.
        <div className="banner banner-ok review-waiting" role="note" data-testid="review-waiting">
          <span>{reviewWaitingText(waitingReview.pending)}</span>
          <button
            type="button"
            data-testid="review-waiting-open"
            onClick={() => {
              setView('review');
            }}
          >
            Review the changes
          </button>
        </div>
      )}
      {!guideActive && hasProviders && !readOnly && (
        <ChatControls
          settings={settings}
          controls={controls}
          modeChosen={modeChosen}
          botId={botId}
          botChangeable={messages.length === 0 && sideOf === null}
          {...(group !== undefined ? { groupName: group.name } : {})}
          planFirst={planFirst}
          disabled={elsewhere !== undefined && !carryingOn}
          onControls={changeControls}
          onLevelConfirmed={rememberLevelConfirmed}
          onBot={(id) => {
            chatStore.getState().setBot(id);
          }}
          onPlanFirst={setPlanFirst}
        />
      )}
      {preview !== null && (
        <PreviewPane
          source={preview}
          onClose={() => {
            setPreview(null);
          }}
        />
      )}
      {/* Phase 3 slots: each shows nothing until its part is built and, for voice, until the owner switched it on. */}
      <CanvasPanel botId={botId} sessionId={sessionId} simple={settings.ui.simpleMode} />
      {carryingOn && (
        <div className="banner" role="note" data-testid="carry-on-note">
          {CARRY_ON_COPY.running}
        </div>
      )}
      <PushToTalk settings={settings} disabled={readOnly || (elsewhere !== undefined && !carryingOn)} onText={insertText} />
      <Composer
        insertion={insertion}
        sendKey={settings.ui.sendKey}
        streaming={streaming}
        blockedReason={blockedReason}
        attachments={attachments}
        pictures={pictures}
        attachNote={attachNote}
        attachInfo={attachInfo}
        onRemoveAttachment={(id) => {
          setAttachments(waiting.current.filter((a) => a.id !== id));
        }}
        onRemovePicture={(id) => {
          setPictures(waitingPictures.current.filter((p) => p.id !== id));
        }}
        onPreviewAttachment={(id) => {
          const original = waiting.current.find((a) => a.id === id)?.original;
          if (original !== undefined) setPreview({ kind: 'bytes', name: original.name, bytes: original.bytes });
        }}
        onPickFiles={
          readOnly
            ? undefined
            : (files) => {
                void attachFiles(files);
              }
        }
        picturesAllowed={picturesAllowed}
        onPasteText={attachPastedText}
        onSend={send}
        onSteer={steer}
        onStop={stop}
        onTyping={typing}
      />
    </main>
  );
}
