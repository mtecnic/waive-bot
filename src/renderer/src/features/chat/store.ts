import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';
import type { StoreApi } from 'zustand/vanilla';
import { DEFAULT_BOT_ID } from '../../../../shared/bots';
import type { MeterSnapshot } from '../../../../shared/budgets';
import { HOST_LOST_MESSAGE, HOST_UNAVAILABLE_MESSAGE } from '../../../../shared/chatLink';
import type { ProviderError, StreamEvent } from '../../../../shared/events';
import type { ChatHostMessage, ChatImage, ChatStartRequest } from '../../../../shared/ipc';
import type { ChatControls, ChatControlsPatch, SessionView } from '../../../../shared/sessions';
import type { ModelRef } from '../../../../shared/settings';
import { emptyTurn } from './model';
import type { AssistantMessage, ChatDisplay, ChatItem, UserMessage } from './model';
import { applyTurnEvent, fromSessionView } from './reducer';

export type {
  AssistantMessage,
  ChatDisplay,
  ChatItem,
  PlanView,
  QueuedSteer,
  StatusPart,
  StepPart,
  TodoView,
  TokenUsage,
  ToolCallView,
  ToolResultView,
  TurnEndView,
  TurnPart,
  UserMessage,
} from './model';
export { stepsOf, turnText, turnToolCalls } from './model';

export const DEFAULT_CONTROLS: ChatControls = { permissionMode: 'ask', thinking: 'auto' };

export interface BeginTurnOptions {
  images?: ChatImage[];
  planFirst?: boolean;
  /** Carry on with the task that was paused or stopped; no new message is added. */
  resume?: boolean;
}

export interface ChatState extends ChatDisplay {
  sessionId: string;
  /** The bot this conversation is with. Fixed once the first message is sent. */
  botId: string;
  /** The model chosen for this conversation only; null means the bot's usual model. */
  pinnedModel: ModelRef | null;
  controls: ChatControls;
  /**
   * Whether this conversation has a level of its own (the "Asking" picker was used in it). While false the
   * conversation runs at its bot's level, whatever `controls.permissionMode` holds, and the picker shows that.
   */
  modeChosen: boolean;
  /** A conversation that was not typed here (a routine's run, a helper bot's work): it can be read, not continued. */
  readOnly: boolean;
  /** The turn currently streaming, or null when idle. */
  activeTurnId: string | null;
  /** A stored conversation is being fetched; what is on screen may be out of date. */
  loading: boolean;
  /** The host lost this conversation's run; the stored conversation should be read again. */
  stale: boolean;
  /** Latest figures of the running task, including how full the model's working memory is. */
  meter: MeterSnapshot | null;
  /** Set when this conversation is a group chat: every message goes to that group. */
  groupId: string | null;
  /** Set for a side chat that has not sent its first message yet: the conversation and task it is about. */
  /** `title` and `botName` are for the line above an empty side chat; only the two ids are sent to the host. */
  sideOf: { sessionId: string; taskId?: string; title?: string; botName?: string } | null;

  /**
   * Records the message and an empty reply block, and returns the request to
   * hand to the bridge. Returns null (and changes nothing) when there is
   * nothing to send, a turn is already running or the conversation is
   * read-only. The request carries only the new message: the agent host keeps
   * the conversation and rebuilds what the model sees from its own record.
   */
  beginTurn(text: string, model: ModelRef, options?: BeginTurnOptions): ChatStartRequest | null;
  applyEvent(msg: ChatHostMessage): void;
  /**
   * Notes a message typed while a turn runs. Returns the turn to add it to,
   * or null when no turn is running or the text is blank.
   */
  queueSteer(text: string): string | null;
  /** Ends the active turn locally. Returns its id so the caller can tell the host, or null when idle. */
  abortTurn(): string | null;
  /**
   * Starts a fresh session. A task still running in the one that was open is
   * left running in the host (the run badge shows it and can stop it); its
   * further events are no longer drawn. Returns that turn's id, or null.
   */
  newChat(): string | null;
  /** Starts a fresh conversation with a group of bots. Returns the id of a turn left running, as newChat does. */
  newGroupChat(groupId: string): string | null;
  /** Starts a fresh conversation with one bot about a task of another conversation. */
  newSideChat(parent: { sessionId: string; taskId?: string; title?: string; botName?: string }, botId: string): string | null;
  /**
   * Switches to a stored conversation; its content arrives through acceptView. `groupId` is given for a group's
   * conversation, so it can be continued. Returns the id of a turn left running, as newChat does.
   */
  openSession(id: string, readOnly?: boolean, groupId?: string): string | null;
  /** Shows a conversation as the host stored it. Ignored when it is not the one open, or a turn started meanwhile. */
  acceptView(sessionId: string, view: SessionView | null): void;
  /**
   * Changes this conversation's switches. Returns what to send to the host, or null when nothing changed.
   * `shownMode` is the level the picker showed when the owner chose: for a conversation with no level of its
   * own that is its bot's, and choosing anything else, "ask for everything" included, must reach the host.
   * Null means the picker showed no level (a group nobody chose one for), so whatever is chosen is a change.
   */
  setControls(patch: ChatControlsPatch, shownMode?: ChatControls['permissionMode'] | null): ChatControlsPatch | null;
  setBot(botId: string): void;
  pinModel(model: ModelRef | null): void;
  /** Notes which task a turn belonged to, on every block of that turn. */
  setTaskId(turnId: string, taskId: string): void;
}

/** The part of Web Storage the store needs; injectable so tests need no browser. */
export interface SessionMemory {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ChatStoreOptions {
  /** Injectable so tests get predictable ids. */
  newId?: () => string;
  /** Where the open conversation is remembered across a reload. Defaults to the window's sessionStorage. */
  memory?: SessionMemory | null;
}

export const SESSION_MEMORY_KEY = 'waivebot.chat.session';

interface Remembered {
  id: string;
  readOnly: boolean;
  groupId?: string;
}

/** The host tells a group's conversation by this start of its id (transcriptStore.ts SESSION_PREFIX.group). */
const GROUP_SESSION_PREFIX = 'group-';

function recall(memory: SessionMemory | null): Remembered | null {
  if (memory === null) return null;
  try {
    const raw = memory.getItem(SESSION_MEMORY_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { id, readOnly, groupId } = parsed as { id?: unknown; readOnly?: unknown; groupId?: unknown };
    // The same alphabet the host accepts for a conversation id; anything else is not ours.
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return null;
    return { id, readOnly: readOnly === true, ...(typeof groupId === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(groupId) ? { groupId } : {}) };
  } catch {
    return null;
  }
}

function remember(memory: SessionMemory | null, value: Remembered): void {
  try {
    memory?.setItem(SESSION_MEMORY_KEY, JSON.stringify(value));
  } catch {
    // Storage that is full or switched off only costs the reopen after a reload.
  }
}

function defaultMemory(): SessionMemory | null {
  try {
    const storage = (globalThis as { sessionStorage?: SessionMemory }).sessionStorage;
    return storage ?? null;
  } catch {
    return null;
  }
}

/**
 * What a turn may still say after Stop was pressed: how it ended and what it
 * leaves behind. Its text and actions are over.
 */
const AFTER_STOP: ReadonlySet<StreamEvent['type']> = new Set(['turn-end', 'todo', 'plan', 'meter', 'status', 'tool-result']);

function isHostLoss(error: ProviderError | undefined): boolean {
  return error !== undefined && (error.message === HOST_LOST_MESSAGE || error.message === HOST_UNAVAILABLE_MESSAGE);
}

function lastAssistant(messages: ChatItem[]): AssistantMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m !== undefined && m.role === 'assistant') return m;
  }
  return undefined;
}

export function createChatStore(options: ChatStoreOptions = {}): StoreApi<ChatState> {
  const newId = options.newId ?? (() => globalThis.crypto.randomUUID());
  const memory = options.memory === undefined ? defaultMemory() : options.memory;
  const remembered = recall(memory);
  /** A turn that was stopped here and may still report how it ended. Cleared by anything that starts something new. */
  let settlingTurnId: string | null = null;
  /**
   * What the page showed of a turn whose host went away, with the error that
   * says so. The host cannot have stored that error, and may not have stored
   * the half-written reply either; both are shown again after the reload.
   */
  let carried: { turn: AssistantMessage; error: ProviderError } | null = null;

  const fresh = (): Pick<ChatState, 'messages' | 'queuedSteers' | 'todo' | 'plan' | 'activeTurnId' | 'meter' | 'stale' | 'pinnedModel' | 'groupId' | 'sideOf'> => ({
    groupId: null,
    sideOf: null,
    messages: [],
    queuedSteers: [],
    todo: undefined,
    plan: undefined,
    activeTurnId: null,
    meter: null,
    stale: false,
    pinnedModel: null,
  });

  return createStore<ChatState>()((set, get) => ({
    sessionId: remembered?.id ?? newId(),
    botId: DEFAULT_BOT_ID,
    controls: DEFAULT_CONTROLS,
    modeChosen: false,
    readOnly: remembered?.readOnly ?? false,
    // A remembered conversation is fetched by the view as soon as it mounts.
    loading: remembered !== null,
    ...fresh(),
    groupId: remembered?.groupId ?? null,

    beginTurn(text, model, opts = {}) {
      const state = get();
      if (state.activeTurnId !== null || state.readOnly) return null;
      const images = opts.images ?? [];
      const resume = opts.resume === true;
      if (!resume && text.trim() === '' && images.length === 0) return null;
      settlingTurnId = null;
      const turnId = newId();
      const added: ChatItem[] = [];
      if (!resume) {
        const user: UserMessage = { role: 'user', id: newId(), text };
        if (images.length > 0) user.images = images.length;
        added.push(user);
      }
      added.push(emptyTurn(newId(), turnId));
      // What was left over from the turn before is no longer waiting for anything.
      set({
        messages: [...state.messages, ...added],
        activeTurnId: turnId,
        queuedSteers: [],
        stale: false,
        loading: false,
        // Where a side chat belongs is said once, with its first message.
        sideOf: null,
        ...(resume ? {} : { plan: undefined }),
      });
      remember(memory, { id: state.sessionId, readOnly: false, ...(state.groupId !== null ? { groupId: state.groupId } : {}) });
      const request: ChatStartRequest = {
        turnId,
        sessionId: state.sessionId,
        model: state.pinnedModel ?? model,
        botId: state.botId,
        text: resume ? '' : text,
      };
      if (images.length > 0) request.images = images;
      if (state.pinnedModel !== null) request.pinModel = true;
      if (resume) request.resume = true;
      if (opts.planFirst === true) request.planFirst = true;
      if (state.groupId !== null) request.groupId = state.groupId;
      if (state.sideOf !== null && state.messages.length === 0) request.sideOf = { sessionId: state.sideOf.sessionId, ...(state.sideOf.taskId !== undefined ? { taskId: state.sideOf.taskId } : {}) };
      return request;
    },

    applyEvent(msg) {
      const state = get();
      const { event, turnId } = msg;
      // Events are accepted by turn id. Late ones from a stopped turn, an
      // earlier conversation or another window must not touch this one: a
      // message sent right after Stop can never bring the stopped turn back.
      const live = state.activeTurnId !== null && turnId === state.activeTurnId;
      const settling = settlingTurnId !== null && turnId === settlingTurnId && AFTER_STOP.has(event.type);
      if (!live && !settling) return;

      const display = applyTurnEvent(
        { messages: state.messages, queuedSteers: state.queuedSteers, todo: state.todo, plan: state.plan },
        turnId,
        event,
        newId,
        msg.speaker,
      );
      const next: Partial<ChatState> = { ...display };
      if (event.type === 'meter') next.meter = event.snapshot;
      if (event.type === 'turn-end' && settling) settlingTurnId = null;
      if (event.type === 'finish' && live) {
        next.activeTurnId = null;
        const turn = lastAssistant(display.messages);
        const lost = turn !== undefined && turn.end === undefined && [turn.error, ...turn.parts.map((p) => (p.kind === 'step' ? p.error : undefined))].find(isHostLoss);
        if (lost !== undefined && lost !== false) {
          // The host that ran this turn is gone and a new one has taken over.
          // What it managed to store is the truth now; the page asks for it again.
          carried = { turn, error: lost };
          next.stale = true;
        }
      }
      set(next);
    },

    queueSteer(text) {
      const { activeTurnId, queuedSteers } = get();
      if (activeTurnId === null || text.trim() === '') return null;
      set({ queuedSteers: [...queuedSteers, { id: newId(), turnId: activeTurnId, text }] });
      return activeTurnId;
    },

    abortTurn() {
      const { activeTurnId, messages, queuedSteers } = get();
      if (activeTurnId === null) return null;
      settlingTurnId = activeTurnId;
      // Ended here rather than on the host's own ending: if the agent host
      // died mid-turn that never comes, and Stop must still work.
      set({
        activeTurnId: null,
        queuedSteers: queuedSteers.map((s) => ({ ...s, missed: true })),
        messages: messages.map((m) =>
          m.role === 'assistant' && m.turnId === activeTurnId && m.streaming
            ? {
                ...m,
                finishReason: 'aborted' as const,
                streaming: false,
                parts: m.parts.map((p) => (p.kind === 'step' ? { ...p, closed: true, reasoningDone: true } : p)),
              }
            : m,
        ),
      });
      return activeTurnId;
    },

    newChat() {
      const { activeTurnId } = get();
      settlingTurnId = null;
      carried = null;
      const sessionId = newId();
      set({ ...fresh(), sessionId, readOnly: false, loading: false, controls: DEFAULT_CONTROLS, modeChosen: false, botId: get().botId });
      remember(memory, { id: sessionId, readOnly: false });
      return activeTurnId;
    },

    newGroupChat(groupId) {
      const { activeTurnId } = get();
      settlingTurnId = null;
      carried = null;
      // The id says what kind of conversation this is; the host refuses a group message under any other.
      const sessionId = `${GROUP_SESSION_PREFIX}${newId()}`.slice(0, 64);
      set({ ...fresh(), sessionId, groupId, readOnly: false, loading: false, controls: DEFAULT_CONTROLS, modeChosen: false });
      remember(memory, { id: sessionId, readOnly: false, groupId });
      return activeTurnId;
    },

    newSideChat(parent, botId) {
      const { activeTurnId } = get();
      settlingTurnId = null;
      carried = null;
      const sessionId = newId();
      set({
        ...fresh(),
        sessionId,
        botId,
        sideOf: {
          sessionId: parent.sessionId,
          ...(parent.taskId !== undefined ? { taskId: parent.taskId } : {}),
          ...(parent.title !== undefined ? { title: parent.title } : {}),
          ...(parent.botName !== undefined ? { botName: parent.botName } : {}),
        },
        readOnly: false,
        loading: false,
        controls: DEFAULT_CONTROLS,
        modeChosen: false,
      });
      remember(memory, { id: sessionId, readOnly: false });
      return activeTurnId;
    },

    openSession(id, readOnly = false, groupId) {
      const { activeTurnId } = get();
      settlingTurnId = null;
      carried = null;
      set({ ...fresh(), sessionId: id, readOnly, loading: true, controls: DEFAULT_CONTROLS, modeChosen: false, groupId: groupId ?? null });
      remember(memory, { id, readOnly, ...(groupId !== undefined ? { groupId } : {}) });
      return activeTurnId;
    },

    acceptView(sessionId, view) {
      const state = get();
      // An answer for a conversation that is no longer open, or one that
      // arrives after the user already sent something, would overwrite newer truth.
      if (sessionId !== state.sessionId || state.activeTurnId !== null) return;
      if (view === null) {
        // Nothing stored: a brand-new conversation, or one that was deleted.
        set({ loading: false, stale: false });
        return;
      }
      const display = fromSessionView(view);
      if (carried !== null) {
        const { turn, error } = carried;
        carried = null;
        const stored = display.messages.filter((m): m is AssistantMessage => m.role === 'assistant' && m.turnId === turn.turnId);
        const last = stored[stored.length - 1];
        if (last !== undefined && last.parts.some((p) => p.kind === 'step')) {
          // The host saved part of the turn: that part is what the model will remember.
          last.error = error;
        } else {
          // Nothing of the reply was saved. What was on screen stays, marked by
          // the error as cut off; it is not presented as a finished answer.
          const kept: AssistantMessage = { ...turn, parts: [...(last?.parts ?? []), ...turn.parts], streaming: false };
          if (last !== undefined) display.messages.splice(display.messages.indexOf(last), 1, kept);
          else display.messages.push(kept);
        }
      }
      set({
        ...display,
        todo: display.todo,
        plan: undefined,
        botId: view.botId,
        controls: view.controls,
        modeChosen: view.ownMode === true,
        loading: false,
        stale: false,
      });
    },

    setControls(patch, shownMode) {
      const { controls } = get();
      const changed: ChatControlsPatch = {};
      const before = shownMode === undefined ? controls.permissionMode : shownMode;
      if (patch.permissionMode !== undefined && patch.permissionMode !== before) changed.permissionMode = patch.permissionMode;
      if (patch.thinking !== undefined && patch.thinking !== controls.thinking) changed.thinking = patch.thinking;
      if (Object.keys(changed).length === 0) return null;
      set({ controls: { ...controls, ...changed }, ...(changed.permissionMode !== undefined ? { modeChosen: true } : {}) });
      return changed;
    },

    setBot(botId) {
      // The host ties a conversation to the bot that started it; a different bot means a different conversation.
      if (get().messages.length > 0) return;
      set({ botId });
    },

    pinModel(model) {
      set({ pinnedModel: model });
    },

    setTaskId(turnId, taskId) {
      set({ messages: get().messages.map((m) => (m.role === 'assistant' && m.turnId === turnId ? { ...m, taskId } : m)) });
    },
  }));
}

/** The app's single chat store. */
export const chatStore = createChatStore();

export function useChatStore<T>(selector: (state: ChatState) => T): T {
  return useStore(chatStore, selector);
}
