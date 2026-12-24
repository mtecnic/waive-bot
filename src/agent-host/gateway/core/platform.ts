import { readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { BotDefinition } from '../../../shared/bots';
import { textOf } from '../../../shared/events';
import type { ChatMessage, ProviderErrorKind, StreamEvent } from '../../../shared/events';
import { gatewayKnowledge, gatewayOff, GATEWAY_KEEP_MESSAGES_DEFAULT } from '../../../shared/gateway';
import type { GatewayBehaviour, GatewayKnowledge, GatewayStatus, GatewayTokenCheck, GatewayTokens } from '../../../shared/gateway';
import { discordModel, slackModel, telegramModel } from '../../../shared/settings';
import type { ModelRef, Settings } from '../../../shared/settings';
import { allowedPlaces, approvedPeople, effectivePolicy } from '../policy';
import type { EffectivePolicy } from '../policy';
import type { GatewayAdapter, GatewayAdapterContext, GatewayGoals, GatewayInbound, GatewayTarget, GatewayTurnArgs } from '../types';
import type { GatewayClock } from './clock';
import { PairingStore } from './pairing';
import { createReplyStream } from './replyStream';
import type { ReplyTarget } from './replyStream';
import { gatewaySystemPrompt, pairingText, reasonText, textsFor } from './texts';
import { writeFileAtomic } from '../../fsRetry';

/**
 * Everything about one messaging platform that is the same on all of them:
 * one conversation per channel or direct message (or per person, when the
 * owner chose that), one reply at a time per conversation, pairing for
 * strangers, the policy check, what a reply may know from this computer,
 * pacing and splitting of replies, and what happens when the connection
 * comes and goes. The adapter underneath only speaks the platform's wire
 * protocol.
 *
 * How the bot behaves here is the owner's setting (`behaviour`, in
 * shared/gateway.ts). With nothing chosen it is what it has always been:
 * the bot is told nothing from this computer, answers when spoken to, and
 * keeps its conversations in memory until the app closes.
 *
 * It opens no port: every connection an adapter makes is outbound (SEC3).
 * Everything an adapter reports was written by someone outside: it is
 * conversation for the model and can never change a setting, approve a
 * pairing or satisfy an approval (SEC6). Those happen in the app's own
 * window, through `approvePairing`, `denyPairing` and `onSettingsChanged`.
 */

type TurnMessage = Pick<ChatMessage, 'role' | 'content'>;

const GOAL_TEXTS = {
  ownerOnly: 'Goals can only be started and asked about by the owner, in a private conversation with this bot.',
  toolsOff: (label: string): string => `Starting a goal from ${label} is switched off: tool use for ${label} is off in the app. Start the goal on the Team page instead.`,
  unknown: 'That did not work. Open the Team page in the app to see your goals.',
} as const;

/** "goal: tidy the invoices" starts a goal; "progress" (or "status") asks how it is going. Anything else is an ordinary message. */
export function parseGoalMessage(prompt: string): { kind: 'start'; text: string } | { kind: 'progress' } | null {
  const text = prompt.trim();
  if (/^(progress|status)\s*[?.!]?$/i.test(text)) return { kind: 'progress' };
  const start = /^goal\s*:\s*([\s\S]+)$/i.exec(text);
  if (start === null) return null;
  const goal = (start[1] ?? '').trim();
  return goal === '' ? null : { kind: 'start', text: goal };
}

export interface PlatformDeps {
  /** Current settings; may throw while the host has not been initialised. */
  settings(): Settings;
  resolveToken(name: 'bot' | 'app'): Promise<string | null>;
  runTurn(args: GatewayTurnArgs): Promise<void>;
  onStatus(status: GatewayStatus): void;
  toolEffect(name: string): 'read' | 'write' | undefined;
  bot(id: string): BotDefinition | undefined;
  defaultBotId(): string;
  audit(entry: { botId?: string; action: string; status: string; resource?: string; detail?: string }): void;
  fetch: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
  apiBase?: string;
  pollMs?: number;
  stateFile: string;
  /**
   * Where conversations are kept when the owner chose to keep them across a
   * restart. Absent or empty means they cannot be kept, whatever the setting.
   */
  historyFile?: string;
  /** What a reply may be told from this computer. Absent means nothing, whatever the setting. */
  knowledge?(request: GatewayKnowledge & { botId: string }): Promise<string>;
  /** Goals, when the bot that answers here is the lead bot. Absent means messages are only ever answered in words. */
  goals?: GatewayGoals;
  clock: GatewayClock;
  log(message: string, err?: unknown): void;
}

export interface PlatformRunner {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Deletes the conversations kept for this platform, in memory and on disk. For when the owner disconnects it. */
  forgetConversations(): Promise<void>;
  /** Resolves when the conversations file on disk holds everything asked of it so far (or is gone, when that was asked). Never rejects. */
  conversationsSettled(): Promise<void>;
  status(): GatewayStatus;
  /** Ids the adapter reported about the bot itself; empty while off. */
  identity(): { botUserId?: string; applicationId?: string };
  checkToken(tokens: GatewayTokens): Promise<GatewayTokenCheck>;
  approvePairing(code: string): boolean;
  denyPairing(code: string): void;
  onSettingsChanged(settings: Settings): void;
}

const TURN_TIMEOUT_MS = 5 * 60 * 1000;
/** Wait before trying again when the service could not be reached at start; doubles up to the cap. */
const START_RETRY_MS = 15_000;
const MAX_START_RETRY_MS = 5 * 60_000;

const MAX_HISTORY_CHARS = 24_000;
const MAX_PROMPT_CHARS = 4000;
export const MAX_CONVERSATIONS = 200;
export const HISTORY_FILE_VERSION = 1;
/** A conversation's key: the place, or the place and the person. Read back from a file, so only these characters. */
const HISTORY_KEY = /^[A-Za-z0-9_-]{1,48}(?:\.[A-Za-z0-9_-]{1,32})?$/;
const PERSON_ID = /^[A-Za-z0-9_-]{1,32}$/;
/** The longest session id the transcript store takes. */
const MAX_SESSION_ID_CHARS = 64;
export const MAX_QUEUED_PER_CONVERSATION = 5;
/** A stranger who keeps writing gets the pairing instructions again at most this often. */
const STRANGER_REPLY_INTERVAL_MS = 60_000;
/** Across all strangers, so a crowd cannot make the bot send a flood of messages. */
const MAX_STRANGER_REPLIES_PER_MINUTE = 10;
/** A conversation is told that a message could not be read at most this often. */
const UNREADABLE_HINT_INTERVAL_MS = 60_000;
const MAX_REMEMBERED_MESSAGES = 500;
/** Part of the transcript's file name, so only these characters and a bounded length. */
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,48}$/;

const TURN_PREFIX = { discord: 'dc', telegram: 'tg', slack: 'sl' } as const;

interface Job {
  inbound: GatewayInbound;
  prompt: string;
  target: ReplyTarget;
}

interface ConversationState {
  busy: boolean;
  queue: Job[];
}

export function trimHistory(history: TurnMessage[], keepMessages: number = GATEWAY_KEEP_MESSAGES_DEFAULT): TurnMessage[] {
  let out = history.slice(-Math.max(2, Math.floor(keepMessages)));
  let chars = out.reduce((n, m) => n + textOf(m.content).length, 0);
  while (out.length > 2 && chars > MAX_HISTORY_CHARS) {
    chars -= textOf(out[0]?.content ?? '').length;
    out = out.slice(1);
  }
  // A conversation must not open with half an exchange.
  while (out.length > 0 && out[0]?.role !== 'user') out = out.slice(1);
  return out;
}

/**
 * Which stored conversation a message belongs to. One per place, unless the
 * owner chose one per person: then, in a place several people share, each
 * person has their own. A direct message is one person's already.
 */
export function historyKeyOf(scope: GatewayBehaviour['conversations']['scope'], inbound: Pick<GatewayInbound, 'conversationId' | 'kind' | 'sender' | 'direct' | 'shared'>): string {
  const direct = inbound.kind === 'dm' || inbound.direct === true;
  if (scope !== 'person' || direct || !PERSON_ID.test(inbound.sender.id)) return inbound.conversationId;
  return `${inbound.conversationId}.${inbound.sender.id}`;
}

/** Conversations as they are written to disk and read back. Anything not shaped like one is dropped on reading. */
export function parseHistoryFile(raw: unknown): [string, TurnMessage[]][] {
  if (typeof raw !== 'object' || raw === null || (raw as { version?: unknown }).version !== HISTORY_FILE_VERSION) return [];
  const list = (raw as { conversations?: unknown }).conversations;
  if (!Array.isArray(list)) return [];
  const out: [string, TurnMessage[]][] = [];
  for (const item of list.slice(-MAX_CONVERSATIONS)) {
    if (typeof item !== 'object' || item === null) continue;
    const { key, messages } = item as { key?: unknown; messages?: unknown };
    if (typeof key !== 'string' || !HISTORY_KEY.test(key) || !Array.isArray(messages)) continue;
    const kept: TurnMessage[] = [];
    for (const message of messages) {
      if (typeof message !== 'object' || message === null) continue;
      const { role, content } = message as { role?: unknown; content?: unknown };
      // Only what was said: a stored line can never become a rule for the model.
      if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string' || content.length > MAX_HISTORY_CHARS) continue;
      kept.push({ role, content });
    }
    if (kept.length > 0) out.push([key, kept]);
  }
  return out;
}

/** A display name is chosen by its owner: one line and short wherever it is shown. */
function tidyName(raw: string): string {
  return (
    raw
      .replace(/[\r\n\t]+/g, ' ')
      .trim()
      .slice(0, 40) || 'Someone'
  );
}

export function createPlatformRunner(adapter: GatewayAdapter, deps: PlatformDeps): PlatformRunner {
  const { clock } = deps;
  const platform = adapter.platform;
  const label = adapter.label ?? platform;
  const log = (message: string, err?: unknown): void => deps.log(`${platform} ${message}`, err);
  const texts = textsFor(adapter.texts);
  const bold = adapter.bold?.bind(adapter) ?? ((text: string): string => text);

  let current: GatewayStatus = gatewayOff(platform);
  let ids: { botUserId?: string; applicationId?: string } = {};
  /** Raised on every start and stop, so work begun under an older connection can tell it is stale. */
  let generation = 0;
  let running = false;
  /** Aborts the turns of the current connection when it is stopped for good. */
  let abort = new AbortController();
  /** Kept only to notice when the saved tokens have been replaced; never logged or published. */
  let liveTokens: { bot: string | null; app: string | null } | null = null;
  let latestSettings: Settings | null = null;
  let turnCounter = 0;

  const pairings = new PairingStore<GatewayTarget>();
  let pairingTimer: unknown = null;

  // People who were given a code are written down beside the platform's own state, so that closing the app
  // does not silently drop them: they were told to wait, and the owner has not seen them yet. Only the code,
  // the id and name the platform gave, when the code runs out and where to answer are kept; never a message.
  const waitingFile = deps.stateFile === '' ? null : `${deps.stateFile}.waiting.json`;
  let waitingWrites: Promise<void> = Promise.resolve();
  const saveWaiting = (): void => {
    if (waitingFile === null) return;
    const people = pairings.snapshot(clock.now());
    waitingWrites = waitingWrites
      .then(async () => {
        if (people.length === 0) {
          await rm(waitingFile, { force: true });
          return;
        }
        await mkdir(dirname(waitingFile), { recursive: true, mode: 0o700 });
        // Written beside the file and moved into place: whoever reads the file (the next start, after a crash
        // in the middle of this) finds the old list or the new one, never an empty file.
        await writeFileAtomic(waitingFile, `${JSON.stringify({ version: 1, waiting: people })}\n`, { mode: 0o600 });
      })
      .catch((err: unknown) => log('could not remember who is waiting', err instanceof Error ? new Error(err.name) : undefined));
  };
  const targetOf = (value: unknown): GatewayTarget | null => {
    if (typeof value !== 'object' || value === null) return null;
    const { channelId, threadId, replyTo } = value as Record<string, unknown>;
    const short = (text: unknown): text is string => typeof text === 'string' && text !== '' && text.length <= 128;
    if (!short(channelId)) return null;
    return { channelId, ...(short(threadId) ? { threadId } : {}), ...(short(replyTo) ? { replyTo } : {}) };
  };
  /** Takes back the people who were waiting when the app last closed. Somebody the owner has approved since is not among them. */
  const restoreWaiting = (): void => {
    if (waitingFile === null) return;
    let raw: unknown;
    try {
      // Read in one go, without waiting: a few hundred bytes at most, and a start must not be held up by it.
      raw = JSON.parse(readFileSync(waitingFile, 'utf8'));
    } catch {
      return;
    }
    const list = typeof raw === 'object' && raw !== null && (raw as { version?: unknown }).version === 1 ? (raw as { waiting?: unknown }).waiting : undefined;
    const cfg = settings();
    const known = new Set(cfg === null ? [] : approvedPeople(cfg, platform));
    const waiting = Array.isArray(list) ? list.filter((item) => !(typeof item === 'object' && item !== null && known.has(String((item as { userId?: unknown }).userId)))) : [];
    pairings.restore(waiting, clock.now(), targetOf);
  };
  /**
   * Approved in the app, not yet seen in settings. Once settings list the
   * person they alone decide, so removing someone there takes effect at once.
   */
  const approvedThisRun = new Set<string>();
  /** Person -> their direct conversation, so a removed person's conversation can be dropped. */
  const directConversations = new Map<string, string>();
  const histories = new Map<string, TurnMessage[]>();

  // Conversations are kept on disk only when the owner chose that for this platform ("remember"). The file holds
  // what was said and nothing else, is written whole and moved into place, and is deleted when the owner
  // disconnects the platform, replaces its token or switches the setting off again.
  const historyFile = deps.historyFile === undefined || deps.historyFile === '' ? null : deps.historyFile;
  type StoredConversation = { key: string; messages: { role: TurnMessage['role']; content: string }[] };
  // One writer at a time, and never a queue of stale files: while a write is under way the newest state waits in
  // `historyWanted` (replacing any older one that had not started), and the writer goes round again when it is
  // done. So a change made during a write is never lost, and a burst of messages costs two writes, not hundreds.
  // An empty list means "no file".
  let historyWanted: StoredConversation[] | null = null;
  let historyWriter: Promise<void> | null = null;
  const drainHistory = async (file: string): Promise<void> => {
    while (historyWanted !== null) {
      const wanted = historyWanted;
      historyWanted = null;
      try {
        if (wanted.length === 0) {
          await rm(file, { force: true });
          continue;
        }
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await writeFileAtomic(file, `${JSON.stringify({ version: HISTORY_FILE_VERSION, conversations: wanted })}\n`, { mode: 0o600 });
      } catch (err) {
        log(wanted.length === 0 ? 'could not delete the kept conversations' : 'could not keep the conversations', err instanceof Error ? new Error(err.name) : undefined);
      }
    }
    // Cleared in the same step as the check above, so a change can never arrive between the two and be left waiting.
    historyWriter = null;
  };
  /** Resolves when the file on disk is what was last asked for, including anything asked for while it waited. Never rejects. */
  const historySettled = async (): Promise<void> => {
    while (historyWriter !== null) await historyWriter;
  };
  const wantHistory = (wanted: StoredConversation[]): Promise<void> => {
    if (historyFile === null) return Promise.resolve();
    historyWanted = wanted;
    // The writer always waits on the disk at least once before it ends, so this assignment lands before its own clearing.
    historyWriter ??= drainHistory(historyFile);
    return historySettled();
  };
  const behaviourNow = (): GatewayBehaviour | null => settings()?.integrations[platform].behaviour ?? null;
  const remembering = (): boolean => historyFile !== null && behaviourNow()?.conversations.remember === true;
  const writeHistories = (): void => {
    if (historyFile === null) return;
    // What is true now is what gets written: closing the connection right after this must not empty the file.
    void wantHistory(remembering() ? [...histories].slice(-MAX_CONVERSATIONS).map(([key, messages]) => ({ key, messages: messages.map((m) => ({ role: m.role, content: textOf(m.content) })) })) : []);
  };
  const deleteHistoryFile = (): Promise<void> => wantHistory([]);
  /** Takes back the conversations kept when the app last closed. A file left from before the owner switched keeping off is deleted. */
  const restoreHistories = (): void => {
    if (historyFile === null) return;
    if (!remembering()) {
      void deleteHistoryFile();
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(historyFile, 'utf8'));
    } catch {
      return;
    }
    const keep = behaviourNow()?.conversations.keepMessages;
    for (const [key, messages] of parseHistoryFile(raw)) {
      const trimmed = trimHistory(messages, keep);
      if (trimmed.length > 0 && !histories.has(key)) histories.set(key, trimmed);
    }
  };
  const conversations = new Map<string, ConversationState>();
  /** Places already told that the owner has to allow them. */
  const notedPlaces = new Set<string>();
  const unreadableHintAt = new Map<string, number>();
  const strangerReplyAt = new Map<string, number>();
  let strangerReplyTimes: number[] = [];
  /** Recently handled message ids: a platform may deliver one twice after a reconnect. */
  const seenMessages = new Set<string>();
  let onlineWaiters: ((online: boolean) => void)[] = [];
  let retryTimer: unknown = null;
  let retryAttempt = 0;

  function publish(patch: Partial<GatewayStatus> = {}): void {
    const next: GatewayStatus = { ...current, ...patch, platform, pendingPairings: pairings.list(clock.now()).map((p) => ({ platform, ...p })) };
    // A cleared field is left out rather than sent as an explicit undefined.
    for (const key of Object.keys(next) as (keyof GatewayStatus)[]) if (next[key] === undefined) delete next[key];
    current = next;
    schedulePairingExpiry();
    if (current.state === 'online') settleOnline(true);
    try {
      deps.onStatus(current);
    } catch (err) {
      log('status listener failed', err);
    }
  }

  /** Republishes when a code runs out, so the app stops showing it. */
  function schedulePairingExpiry(): void {
    if (pairingTimer !== null) clock.clearTimeout(pairingTimer);
    pairingTimer = null;
    const next = pairings.nextExpiry();
    if (next === null) return;
    pairingTimer = clock.setTimeout(
      () => {
        pairingTimer = null;
        publish();
      },
      Math.max(0, next - clock.now()) + 50,
    );
  }

  function settleOnline(online: boolean): void {
    const waiting = onlineWaiters;
    onlineWaiters = [];
    for (const waiter of waiting) waiter(online);
  }

  function whenOnline(ms: number): Promise<boolean> {
    if (current.state === 'online') return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = clock.setTimeout(() => {
        onlineWaiters = onlineWaiters.filter((w) => w !== waiter);
        resolve(false);
      }, ms);
      const waiter = (online: boolean): void => {
        clock.clearTimeout(timer);
        resolve(online);
      };
      onlineWaiters.push(waiter);
    });
  }

  function settings(): Settings | null {
    if (latestSettings !== null) return latestSettings;
    try {
      return deps.settings();
    } catch {
      return null;
    }
  }

  function modelFor(cfg: Settings): ModelRef | undefined {
    return platform === 'discord' ? discordModel(cfg) : platform === 'telegram' ? telegramModel(cfg) : slackModel(cfg);
  }

  function policyFor(cfg: Settings, inbound: GatewayInbound): EffectivePolicy {
    return effectivePolicy({
      settings: cfg,
      platform,
      inbound,
      pairedNow: approvedThisRun,
      defaultBotId: deps.defaultBotId(),
      botTools: (botId) => {
        const bot = deps.bot(botId);
        return bot === undefined || bot.chatOnly ? [] : bot.tools;
      },
      toolEffect: deps.toolEffect,
      botExists: (botId) => deps.bot(botId) !== undefined,
    });
  }

  // ---- conversations -------------------------------------------------------

  function replyTarget(target: GatewayTarget): ReplyTarget {
    return {
      typing: () => adapter.typing(target),
      send: (content, first) => adapter.send(target, content, { first }),
      edit: (messageId, content) => adapter.edit(target, messageId, content),
    };
  }

  function say(target: ReplyTarget, content: string): void {
    target.send(content, true).catch((err: unknown) => log('could not send a note', err));
  }

  function conversationState(id: string): ConversationState {
    let state = conversations.get(id);
    if (state === undefined) {
      state = { busy: false, queue: [] };
      conversations.set(id, state);
    }
    return state;
  }

  function queueFull(id: string): boolean {
    const state = conversations.get(id);
    return state?.busy === true && state.queue.length >= MAX_QUEUED_PER_CONVERSATION;
  }

  function enqueue(job: Job): void {
    const state = conversationState(job.inbound.conversationId);
    if (!state.busy) {
      void runJobs(state, job);
      return;
    }
    if (state.queue.length >= MAX_QUEUED_PER_CONVERSATION) {
      say(job.target, texts.busy);
      return;
    }
    state.queue.push(job);
  }

  /** One reply at a time per conversation, so answers arrive in the order the questions were asked. */
  async function runJobs(state: ConversationState, first: Job): Promise<void> {
    const startedIn = generation;
    state.busy = true;
    let job: Job | undefined = first;
    while (job !== undefined && generation === startedIn) {
      try {
        await answer(job, startedIn);
      } catch (err) {
        log('reply failed', err);
      }
      job = state.queue.shift();
    }
    state.busy = false;
    // After a stop the table was cleared and may already hold a newer entry for this conversation.
    const id = first.inbound.conversationId;
    if (state.queue.length === 0 && conversations.get(id) === state) conversations.delete(id);
  }

  async function answer(job: Job, startedIn: number): Promise<void> {
    const cfg = settings();
    if (!running || cfg === null) return;
    // Decided again now, on today's settings: a message that waited in the queue gets no more than its sender may have at this moment.
    const policy = policyFor(cfg, job.inbound);
    if (!policy.allowed) return;
    const model = modelFor(cfg);
    if (model === undefined) {
      say(job.target, texts.noModel);
      return;
    }

    const conversationId = job.inbound.conversationId;
    const behaviour = cfg.integrations[platform].behaviour;
    const direct = job.inbound.kind === 'dm' || job.inbound.direct === true;
    // What this reply may be told from this computer, decided from the owner's settings and from who is asking
    // and where. The message's text is not looked at.
    const know = gatewayKnowledge({
      behaviour,
      ownerUserId: cfg.integrations[platform].ownerUserId,
      approved: approvedPeople(cfg, platform),
      senderId: job.inbound.sender.id,
      direct,
      shared: job.inbound.shared === true || !direct,
    });
    let knowledge = '';
    if (know.botMemory && deps.knowledge !== undefined) {
      try {
        knowledge = await deps.knowledge({ ...know, botId: policy.botId });
      } catch (err) {
        // Without it the reply is simply the one the bot would have given knowing nothing.
        log('could not read what the bot may know', err);
      }
      if (generation !== startedIn || !running) return;
    }

    const historyKey = historyKeyOf(behaviour.conversations.scope, job.inbound);
    const keepMessages = behaviour.conversations.keepMessages;
    const history = trimHistory(histories.get(historyKey) ?? [], keepMessages);
    const userMessage: TurnMessage = {
      role: 'user',
      content: job.inbound.shared === true ? `${tidyName(job.inbound.sender.name)}: ${job.prompt}` : job.prompt,
    };
    const withTools = policy.tier !== 'chat';
    const system = gatewaySystemPrompt({
      label,
      tools: withTools,
      markdown: adapter.surfaceRules === undefined,
      replyLength: behaviour.replyLength,
      ...(behaviour.instruction !== undefined ? { instruction: behaviour.instruction } : {}),
      knowledge,
    });
    const messages: TurnMessage[] = [{ role: 'system', content: system }, ...history, userMessage];
    // A person's own conversation in a shared place is a conversation of its own in the app's list too.
    const ownSession = `${platform}-${historyKey.replace('.', '-u-')}`;
    const sessionId = historyKey !== conversationId && ownSession.length <= MAX_SESSION_ID_CHARS ? ownSession : `${platform}-${conversationId}`;

    const runAbort = abort;
    const stream = createReplyStream({
      target: job.target,
      limits: adapter.limits,
      clock,
      log,
      online: () => current.state === 'online',
      whenOnline,
      lost: (err) => adapter.lostConnection?.(err) === true,
      alive: () => generation === startedIn,
      onDropped: () => deps.audit({ botId: policy.botId, action: 'reply', status: 'dropped', resource: platform, detail: 'The connection did not come back in time.' }),
    });
    const controller = new AbortController();
    const onStop = (): void => controller.abort();
    runAbort.signal.addEventListener('abort', onStop, { once: true });
    let timedOut = false;
    const giveUp = (): void => {
      timedOut = true;
      controller.abort();
    };
    let timeout: unknown = clock.setTimeout(giveUp, TURN_TIMEOUT_MS);
    // What is left of the turn's own time, and since when it is running: a wait for the owner stops the count
    // and does not start it afresh.
    let timeLeft = TURN_TIMEOUT_MS;
    let countingSince = clock.now();
    // The owner's own direct messages, with answering requests from there switched on (Discord and Telegram): a
    // request of this turn that needs a yes is waited on. Decided from the settings and the envelope of the message.
    const place = platform === 'slack' ? null : cfg.integrations[platform];
    const ownerPresent =
      place !== null &&
      place.approvalsInDm &&
      withTools &&
      direct &&
      job.inbound.shared !== true &&
      current.state === 'online' &&
      place.ownerUserId !== undefined &&
      job.inbound.sender.id === place.ownerUserId &&
      approvedPeople(cfg, platform).includes(job.inbound.sender.id);
    /** Calls of this turn that wait for the owner's answer. While one does, the turn's own time limit stands still. */
    const waitingCalls = new Set<string>();

    let text = '';
    let errorKind: ProviderErrorKind | null = null;
    const emit = (event: StreamEvent): void => {
      if (event.type === 'text-delta') {
        text += event.text;
        stream.update(text);
      } else if (event.type === 'error') {
        errorKind = event.error.kind;
      } else if (event.type === 'tool-run' || event.type === 'tool-result') {
        // The wait for the owner is bounded by the main process (ten minutes for one request, and a few requests
        // for one turn: OWNER_DM_WAIT_MS, OWNER_DM_WAITS_PER_TURN), not by this turn's limit. The limit is for the
        // work itself: it stands still while the owner is asked and goes on, with what was left of it, when the
        // answer is in. A turn that asks, works and asks again therefore still runs out of time.
        const waits = event.type === 'tool-run' && event.phase === 'waiting-approval';
        const was = waitingCalls.size;
        if (waits) waitingCalls.add(event.callId);
        else waitingCalls.delete(event.callId);
        if (was === 0 && waitingCalls.size > 0) {
          clock.clearTimeout(timeout);
          timeLeft = Math.max(0, timeLeft - (clock.now() - countingSince));
        } else if (was > 0 && waitingCalls.size === 0 && !timedOut) {
          countingSince = clock.now();
          timeout = clock.setTimeout(giveUp, timeLeft);
        }
      }
    };

    turnCounter += 1;
    if (withTools) deps.audit({ botId: policy.botId, action: 'turn', status: policy.tier, resource: platform, detail: `${policy.toolNames.length} tool(s) offered` });
    try {
      await deps.runTurn({
        turnId: `${TURN_PREFIX[platform]}-${conversationId}-${turnCounter.toString(36)}`,
        sessionId,
        platform,
        botId: policy.botId,
        model,
        tier: policy.tier,
        toolNames: policy.toolNames,
        messages,
        ...(adapter.surfaceRules !== undefined ? { surfaceRules: adapter.surfaceRules } : {}),
        ...(ownerPresent ? { ownerPresent: true } : {}),
        emit,
        signal: controller.signal,
      });
    } catch (err) {
      log('turn failed', err);
      errorKind = errorKind ?? 'unknown';
    } finally {
      clock.clearTimeout(timeout);
      runAbort.signal.removeEventListener('abort', onStop);
    }

    // Stopped while answering: the connection is gone for good and nothing more should be posted. A connection
    // that merely dropped does not come here: the turn belongs to the host, and its reply is delivered later.
    if (generation !== startedIn) {
      stream.cancel();
      return;
    }
    // Reassigned inside the callback above, which narrowing cannot see.
    let failure = errorKind as ProviderErrorKind | null;
    if (timedOut) failure = 'timeout';

    const body = text.trim();
    let finalText: string;
    if (failure !== null) {
      // Only the kind of problem: the provider's own words can name hosts and keys and stay in the app.
      finalText = body === '' ? `Sorry, I couldn't answer that. ${reasonText(failure)}` : `${body}\n\n(The reply stopped early. ${reasonText(failure)})`;
      if (failure === 'context_overflow' && histories.delete(historyKey)) writeHistories();
    } else if (body === '') {
      finalText = texts.emptyReply;
    } else {
      finalText = body;
      histories.delete(historyKey);
      histories.set(historyKey, trimHistory([...history, userMessage, { role: 'assistant', content: body }], keepMessages));
      if (histories.size > MAX_CONVERSATIONS) {
        const oldest = histories.keys().next();
        if (oldest.done !== true) histories.delete(oldest.value);
      }
      // Only when the owner chose to keep conversations; otherwise this makes sure no file is left behind.
      if (remembering()) writeHistories();
    }
    await stream.finish(finalText);
  }

  // ---- incoming messages ---------------------------------------------------

  /** What to tell someone the owner has not approved, or null to stay silent. Never reaches the model. */
  function strangerReply(who: { id: string; name: string }, where: GatewayTarget, force: boolean): string | null {
    const now = clock.now();
    const result = pairings.request({ id: who.id, name: tidyName(who.name) }, where, now);
    if (result.kind === 'blocked') return force ? texts.notApproved : null;
    if (result.kind === 'issued') {
      deps.audit({ action: 'pairing', status: 'waiting', resource: platform, detail: 'Someone new wrote to the bot and was given a code.' });
      saveWaiting();
      publish();
    }

    // A command always gets its (private) answer; plain messages are rate-limited so nobody can make the bot spam.
    if (!force && result.kind !== 'issued') {
      const last = strangerReplyAt.get(who.id);
      if (last !== undefined && now - last < STRANGER_REPLY_INTERVAL_MS) return null;
    }
    strangerReplyTimes = strangerReplyTimes.filter((t) => now - t < 60_000);
    if (!force && strangerReplyTimes.length >= MAX_STRANGER_REPLIES_PER_MINUTE) return null;
    strangerReplyTimes.push(now);
    if (strangerReplyAt.size > 1000) strangerReplyAt.clear();
    strangerReplyAt.set(who.id, now);

    if (result.kind === 'full') return texts.pairingFull;
    return pairingText(texts, result.code, result.kind === 'existing', bold);
  }

  function isDuplicate(inbound: GatewayInbound): boolean {
    const key = `${inbound.conversationId}:${inbound.messageId}`;
    if (seenMessages.has(key)) return true;
    if (seenMessages.size >= MAX_REMEMBERED_MESSAGES) {
      const oldest = seenMessages.values().next();
      if (oldest.done !== true) seenMessages.delete(oldest.value);
    }
    seenMessages.add(key);
    return false;
  }

  function onInbound(startedIn: number, raw: GatewayInbound): void {
    if (generation !== startedIn || raw.platform !== platform) return;
    if (!CONVERSATION_ID.test(raw.conversationId) || typeof raw.text !== 'string') return;
    if (isDuplicate(raw)) return;
    const cfg = settings();
    if (cfg === null) return;
    const first = policyFor(cfg, raw);
    if (first.allowed || first.reason !== 'channel-not-allowed' || adapter.locate === undefined) {
      decide(startedIn, raw, first);
      return;
    }
    // The place is not on the list as it stands, but it may be a thread of a channel that is.
    void adapter
      .locate(raw.target)
      .catch((err: unknown) => {
        log('could not look up a channel', err);
        return null;
      })
      .then((found) => {
        if (generation !== startedIn) return;
        const now = settings();
        if (now === null) return;
        const inbound = found === null ? raw : { ...raw, target: { ...found, ...(raw.target.replyTo !== undefined ? { replyTo: raw.target.replyTo } : {}) } };
        decide(startedIn, inbound, policyFor(now, inbound));
      });
  }

  function decide(startedIn: number, inbound: GatewayInbound, policy: EffectivePolicy): void {
    const target = replyTarget(inbound.target);
    const command = inbound.kind === 'command';
    const direct = inbound.kind === 'dm' || inbound.direct === true;
    const conversationId = inbound.conversationId;

    if (!policy.allowed) {
      switch (policy.reason) {
        case 'dms-off':
          // A command expects an answer; a plain message to a bot that does not take them gets none.
          if (command) say(target, texts.dmsOff);
          return;
        case 'not-paired': {
          directConversations.set(inbound.sender.id, conversationId);
          const { replyTo: _replyTo, ...where } = inbound.target;
          const reply = strangerReply(inbound.sender, where, command);
          if (reply !== null) say(target, reply);
          else if (command) say(target, texts.notApproved);
          return;
        }
        case 'channel-not-allowed':
          // Someone talking in a place the owner did not tick, and not to the bot: nothing is said.
          if (inbound.kind === 'message') return;
          if (command) say(target, texts.channelNotAllowed);
          else if (!notedPlaces.has(conversationId)) {
            if (notedPlaces.size > 1000) notedPlaces.clear();
            notedPlaces.add(conversationId);
            say(target, texts.channelNotAllowed);
          }
          return;
        default:
          return;
      }
    }

    if (direct) directConversations.set(inbound.sender.id, conversationId);
    if (inbound.unreadable !== undefined) {
      const now = clock.now();
      const last = unreadableHintAt.get(conversationId);
      if (last !== undefined && now - last < UNREADABLE_HINT_INTERVAL_MS) return;
      if (unreadableHintAt.size > 1000) unreadableHintAt.clear();
      unreadableHintAt.set(conversationId, now);
      say(target, inbound.unreadable);
      return;
    }
    if (command) {
      // A command is answered where only its sender sees it, so these are said before the work is accepted.
      const cfg = settings();
      if (cfg === null) return;
      if (modelFor(cfg) === undefined) return say(target, texts.noModel);
      if (queueFull(conversationId)) return say(target, texts.busy);
    }
    const prompt = inbound.text.trim().slice(0, MAX_PROMPT_CHARS);
    if (prompt === '') {
      if (inbound.kind !== 'dm' && inbound.kind !== 'message') say(target, texts.emptyPrompt);
      return;
    }
    // The lead bot, reached by the owner in a private conversation: "goal: ..." starts a goal, "progress" says how it is going.
    if (goalMessage(startedIn, inbound, policy, prompt, target)) return;
    const job: Job = { inbound, prompt, target };
    const accepted = adapter.accept?.(inbound.target);
    if (accepted === undefined) {
      enqueue(job);
      return;
    }
    accepted
      .then(() => {
        if (generation === startedIn) enqueue(job);
      })
      .catch((err: unknown) => log('could not acknowledge a command', err));
  }

  /**
   * What the lead bot does with a message from here, kept simple on purpose: the owner, and only the owner in
   * a conversation nobody else reads, can start a goal with "goal: ..." and ask with "progress" how the latest
   * one is going. The goal itself runs in the app like any other, with every approval waiting in the app; the
   * final answer is posted here when it ends. Anyone else, and any other message, is answered as before.
   * True when the message was dealt with here.
   */
  function goalMessage(startedIn: number, inbound: GatewayInbound, policy: EffectivePolicy, prompt: string, target: ReplyTarget): boolean {
    const goals = deps.goals;
    if (goals === undefined || !policy.allowed) return false;
    const asked = parseGoalMessage(prompt);
    if (asked === null) return false;
    const cfg = settings();
    if (cfg === null) return false;
    let lead: boolean;
    try {
      lead = goals.isLead(policy.botId);
    } catch {
      lead = false;
    }
    if (!lead) return false;
    const direct = inbound.kind === 'dm' || inbound.direct === true;
    const ownerId = cfg.integrations[platform].ownerUserId;
    const owner = direct && inbound.shared !== true && ownerId !== undefined && ownerId !== '' && inbound.sender.id === ownerId && approvedPeople(cfg, platform).includes(inbound.sender.id);
    if (!owner) {
      // Said once in words; nothing is started and nothing about any goal is told.
      say(target, GOAL_TEXTS.ownerOnly);
      return true;
    }
    if (asked.kind === 'progress') {
      let text: string;
      try {
        text = goals.progress(platform);
      } catch (err) {
        log('could not read how a goal is going', err);
        text = GOAL_TEXTS.unknown;
      }
      sayLong(startedIn, target, text, policy.botId);
      return true;
    }
    if (!cfg.integrations[platform].allowTools) {
      say(target, GOAL_TEXTS.toolsOff(label));
      return true;
    }
    let reply: string | Promise<string>;
    try {
      reply = goals.start(platform, asked.text, (final) => {
        // The connection this was asked on may be gone by the time the goal ends; then the answer waits in the app.
        if (generation === startedIn && running) sayLong(startedIn, target, final, policy.botId);
      });
    } catch (err) {
      log('could not start a goal', err);
      reply = GOAL_TEXTS.unknown;
    }
    deps.audit({ botId: policy.botId, action: 'goal', status: 'asked', resource: platform });
    if (typeof reply === 'string') say(target, reply);
    else {
      // The answer is on its way; the message is dealt with here either way, and is never passed on to a model.
      void reply
        .catch((err: unknown) => {
          log('could not start a goal', err);
          return GOAL_TEXTS.unknown;
        })
        .then((text) => {
          if (generation === startedIn && running) say(target, text);
        });
    }
    return true;
  }

  /** A note that may be longer than one message: split and sent the way a reply is. */
  function sayLong(startedIn: number, target: ReplyTarget, text: string, botId: string): void {
    const stream = createReplyStream({
      target,
      limits: adapter.limits,
      clock,
      log,
      online: () => current.state === 'online',
      whenOnline,
      lost: (err) => adapter.lostConnection?.(err) === true,
      alive: () => generation === startedIn,
      onDropped: () => deps.audit({ botId, action: 'reply', status: 'dropped', resource: platform, detail: 'The connection did not come back in time.' }),
    });
    stream.finish(text).catch((err: unknown) => log('could not send a note', err));
  }

  // ---- connection ----------------------------------------------------------

  function teardown(): void {
    generation += 1;
    running = false;
    abort.abort();
    abort = new AbortController();
    liveTokens = null;
    adapter.stop().catch((err: unknown) => log('did not stop cleanly', err));
    for (const t of [pairingTimer, retryTimer]) if (t !== null) clock.clearTimeout(t);
    pairingTimer = null;
    retryTimer = null;
    pairings.clear();
    approvedThisRun.clear();
    directConversations.clear();
    histories.clear();
    conversations.clear();
    notedPlaces.clear();
    unreadableHintAt.clear();
    strangerReplyAt.clear();
    strangerReplyTimes = [];
    seenMessages.clear();
    settleOnline(false);
  }

  function fail(error: string): void {
    teardown();
    publish({ state: 'error', error, channels: [] });
  }

  function onState(startedIn: number, state: Parameters<GatewayAdapterContext['onState']>[0]): void {
    if (generation !== startedIn) return;
    if (state.botUserId !== undefined) ids.botUserId = state.botUserId;
    if (state.applicationId !== undefined) ids.applicationId = state.applicationId;
    const named = {
      ...(state.botName !== undefined ? { botName: state.botName.slice(0, 100) } : {}),
      ...(state.inviteUrl !== undefined ? { inviteUrl: state.inviteUrl } : {}),
    };
    switch (state.state) {
      case 'online':
        retryAttempt = 0;
        publish({ ...named, state: 'online', error: undefined, channels: adapter.channels() });
        return;
      case 'connecting':
        // Said again only when it is news, or carries the bot's name.
        if (current.state !== 'connecting' || Object.keys(named).length > 0) publish({ ...named, state: 'connecting' });
        return;
      case 'error': {
        fail(state.error ?? `Could not connect to ${label}.`);
        // A computer that starts before its network is up should not leave the bot off for the day.
        if (state.retry === true) {
          const delay = Math.min(MAX_START_RETRY_MS, START_RETRY_MS * 2 ** retryAttempt);
          retryAttempt += 1;
          retryTimer = clock.setTimeout(() => {
            retryTimer = null;
            start().catch((e: unknown) => log('start failed', e));
          }, delay);
        }
        return;
      }
      default:
        return;
    }
  }

  /** Both tokens from the vault. `whenUnreadable` stands in for one that could not be read just now. */
  async function readTokens(whenUnreadable: { bot: string | null; app: string | null } = { bot: null, app: null }): Promise<{ bot: string | null; app: string | null }> {
    const read = (name: 'bot' | 'app'): Promise<string | null> =>
      deps.resolveToken(name).then(
        (value) => (value === '' ? null : value),
        (err: unknown) => {
          log('token could not be read', err instanceof Error ? new Error(err.name) : undefined);
          return whenUnreadable[name];
        },
      );
    return { bot: await read('bot'), app: await read('app') };
  }

  /**
   * `again` connects anew although the tokens are the same (a setting the
   * adapter reads only when connecting has changed). The conversations in
   * memory, the people waiting with a code and the approvals of this run are
   * then carried over: nothing about who is talking has changed.
   */
  async function start(again = false): Promise<void> {
    const live = liveTokens;
    let carried: [string, TurnMessage[]][] = [];
    let waiting: ReturnType<typeof pairings.snapshot> = [];
    let approvedNow: string[] = [];
    if (again) {
      carried = [...histories];
      waiting = pairings.snapshot(clock.now());
      approvedNow = [...approvedThisRun];
    } else if (running && live !== null && (current.state === 'online' || current.state === 'connecting')) {
      // Already running, but perhaps with a token that has since been replaced
      // (a new bot, or a reset after a leak). The saved one decides.
      const before = generation;
      const saved = await readTokens(live);
      if (generation !== before) return;
      if (saved.bot === live.bot && saved.app === live.app) return;
      // Another token: what was said to the bot it belonged to is not kept for the next one.
      await deleteHistoryFile();
      if (generation !== before) return;
    }
    teardown();
    for (const [key, messages] of carried) histories.set(key, messages);
    pairings.restore(waiting, clock.now(), targetOf);
    for (const id of approvedNow) approvedThisRun.add(id);
    const startedIn = generation;
    current = gatewayOff(platform);
    ids = {};
    // From here changes arrive through onSettingsChanged, which can then tell who was removed.
    if (latestSettings === null) latestSettings = settings();
    publish({ state: 'connecting' });

    const tokens = await readTokens();
    if (generation !== startedIn) return;
    if (tokens.bot === null) return fail(texts.noToken);

    running = true;
    liveTokens = tokens;
    // Whoever was waiting when the app last closed (or when the connection last dropped) is waiting again.
    restoreWaiting();
    // And so are the conversations, when the owner chose to keep them.
    restoreHistories();
    if (pairings.list(clock.now()).length > 0) publish();
    await adapter.start({
      // The tokens read for this connection; the adapter keeps them no longer than the connection lasts.
      resolveToken: (name) => Promise.resolve(tokens[name]),
      fetch: deps.fetch,
      ...(deps.WebSocketImpl !== undefined ? { WebSocketImpl: deps.WebSocketImpl } : {}),
      ...(deps.apiBase !== undefined ? { apiBase: deps.apiBase } : {}),
      ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
      onInbound: (message) => {
        try {
          onInbound(startedIn, message);
        } catch (err) {
          log('could not handle a message', err);
        }
      },
      onState: (state) => onState(startedIn, state),
      onChannels: () => {
        if (generation === startedIn) publish({ channels: adapter.channels() });
      },
      allMessages: () => behaviourNow()?.answers === 'all-in-channels',
      stateFile: deps.stateFile,
      now: clock.now,
      timers: { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now },
      log: deps.log,
    });
  }

  return {
    async checkToken(tokens: GatewayTokens): Promise<GatewayTokenCheck> {
      try {
        return await adapter.checkToken(tokens, { fetch: deps.fetch, ...(deps.apiBase !== undefined ? { apiBase: deps.apiBase } : {}), log: deps.log });
      } catch (err) {
        log('token check failed', err instanceof Error ? new Error(err.name) : undefined);
        return { ok: false, error: `Could not reach ${label}. Check your internet connection and try again.` };
      }
    },
    async start(): Promise<void> {
      retryAttempt = 0;
      try {
        await start();
      } catch (err) {
        log('start failed', err);
        fail(`Could not reach ${label}. Check your internet connection and try again.`);
      }
    },
    stop(): Promise<void> {
      retryAttempt = 0;
      teardown();
      current = gatewayOff(platform);
      ids = {};
      publish();
      // Resolves once what was being written is on disk, so closing the app does not cut a conversation file short.
      return historySettled();
    },
    forgetConversations(): Promise<void> {
      histories.clear();
      return deleteHistoryFile();
    },
    conversationsSettled: historySettled,
    status: () => current,
    identity: () => ({ ...ids }),
    approvePairing(code: string): boolean {
      // Called only from the app's own window, by way of the main process. Nothing a platform delivers leads here.
      const approved = pairings.approve(code, clock.now());
      if (approved === null) {
        // An expired code may still be listed; drop it from what the app shows.
        if (current.pendingPairings.length !== pairings.list(clock.now()).length) publish();
        return false;
      }
      approvedThisRun.add(approved.userId);
      saveWaiting();
      deps.audit({ action: 'pairing', status: 'approved', resource: platform });
      publish();
      if (running) adapter.send(approved.where, texts.approved, { first: true }).catch((err: unknown) => log('could not confirm an approval', err));
      return true;
    },
    denyPairing(code: string): void {
      if (pairings.deny(code, clock.now())) {
        saveWaiting();
        deps.audit({ action: 'pairing', status: 'declined', resource: platform });
        publish();
      }
    },
    onSettingsChanged(next: Settings): void {
      const before = settings();
      latestSettings = next;
      const was = before?.integrations[platform].behaviour;
      const now = next.integrations[platform].behaviour;
      // Keeping conversations was switched on or off: write what there is, or delete the file.
      if (was !== undefined && was.conversations.remember !== now.conversations.remember) writeHistories();
      // "One conversation per person" was switched: the stored conversations were made under the other rule.
      if (was !== undefined && was.conversations.scope !== now.conversations.scope && histories.size > 0) {
        histories.clear();
        writeHistories();
      }
      // An adapter that asks for every message when it connects has to connect again to change that.
      if (was !== undefined && was.answers !== now.answers && running && adapter.allMessagesAtConnect === true) {
        start(true).catch((err: unknown) => log('could not reconnect after a setting changed', err));
      }
      const allowed = new Set(approvedPeople(next, platform));
      // Settings have caught up with an approval made in the app: from here they alone decide.
      for (const id of approvedThisRun) if (allowed.has(id)) approvedThisRun.delete(id);
      // Someone the owner removed: stop answering at once and drop what was said.
      for (const id of before !== null ? approvedPeople(before, platform) : []) {
        if (allowed.has(id)) continue;
        approvedThisRun.delete(id);
        const conversationId = directConversations.get(id);
        if (conversationId === undefined) continue;
        if (histories.delete(conversationId)) writeHistories();
        const state = conversations.get(conversationId);
        if (state !== undefined) state.queue = [];
      }
      // A place that has just been allowed should get a normal answer; one removed later gets the note again.
      for (const id of allowedPlaces(next, platform)) notedPlaces.delete(id);
    },
  };
}
