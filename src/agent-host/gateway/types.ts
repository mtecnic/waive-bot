import type { BotDefinition } from '../../shared/bots';
import type { ChatMessage, StreamEvent } from '../../shared/events';
import type { GatewayKnowledge, GatewayPlatform, GatewayStatus, GatewayTier, GatewayTokenCheck, GatewayTokens } from '../../shared/gateway';
import type { ModelRef, Settings } from '../../shared/settings';
import type { Timers } from '../../providers/types';
import type { Log } from '../contracts';

/**
 * The messaging gateway: one core that knows about pairing, policy, pacing
 * and turns, and one adapter per platform that knows that platform's wire
 * protocol and nothing else. Everything an adapter hands the core came from
 * a stranger: it is untrusted input and can never grant a tool or approve
 * anything.
 */

/** Where a reply goes. Opaque to the core; made and read by the adapter. */
export interface GatewayTarget {
  /** The channel, chat or direct-message conversation. */
  channelId: string;
  /** A thread inside it, where the platform has them. */
  threadId?: string;
  /** The message being answered, where the platform shows replies as such. */
  replyTo?: string;
}

/** One message from outside, as every adapter reports it. */
export interface GatewayInbound {
  platform: GatewayPlatform;
  /** Stable per conversation; the core derives the session id from it. */
  conversationId: string;
  /**
   * 'message' is a message in a shared place that was not addressed to the
   * bot. An adapter reports those only while `allMessages()` says the owner
   * asked for them, and the policy answers them only in a place the owner
   * ticked.
   */
  kind: 'dm' | 'mention' | 'command' | 'message';
  sender: { id: string; name: string; isBot: boolean };
  /** The text with the bot's own mention removed. Untrusted. */
  text: string;
  target: GatewayTarget;
  /** The platform's id of the message, used to drop a duplicate delivery. */
  messageId: string;
  /** A command typed in a direct conversation. A 'dm' is always direct; a 'mention' never is. */
  direct?: boolean;
  /** Several people share this conversation, so the model is told who is speaking. The name is shown, never used to decide anything. */
  shared?: boolean;
  /**
   * The adapter received the message but could not read it (on Discord, a
   * mention of the bot's role arrives without its text). When the sender
   * would have been answered, the core says this instead, at most once a
   * minute per conversation. Fixed text written by the adapter.
   */
  unreadable?: string;
}

export interface GatewayAdapterContext {
  /** A token from the vault. 'app' is Slack's second token. Ask when needed; do not keep it longer than the connection. */
  resolveToken(name: 'bot' | 'app'): Promise<string | null>;
  /**
   * The `fetch` to make the platform's calls with. Where the broker carries
   * the token, `resolveToken` returns a handle and this fetch is the only
   * one on which the handle means anything.
   */
  fetch: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
  /** API base without a trailing slash; absent means the platform's own. Tests point it at a mock server. */
  apiBase?: string;
  /** Replaces the wait between two polls. Test builds only. */
  pollMs?: number;
  onInbound(message: GatewayInbound): void;
  /**
   * The connection changed. Names and links given once are kept until the
   * next start. `retry` on an error means the service could not be reached
   * (not that it refused): the core then tries again by itself, waiting
   * longer each time.
   */
  onState(state: { state: GatewayStatus['state']; botName?: string; botUserId?: string; applicationId?: string; error?: string; inviteUrl?: string; retry?: boolean }): void;
  /** The places the bot can see changed; the core reads `channels()` again. */
  onChannels(): void;
  /**
   * Whether the owner chose "every message in the ticked channels" for this
   * platform, read from the settings as they are now. Absent means no. An
   * adapter that cannot report such messages ignores it.
   */
  allMessages?(): boolean;
  /** `<userData>/gateway/<platform>/state.json`: where reading left off. Offsets only. */
  stateFile: string;
  now(): number;
  timers: Timers;
  log: Log;
}

export interface GatewayAdapter {
  platform: GatewayPlatform;
  limits: {
    maxMessageChars: number;
    /** The least time between two edits of one message, so a streamed reply does not trip the platform's rate limit. */
    minEditIntervalMs: number;
    supportsEdit: boolean;
    /** How often "is typing" has to be sent again to stay shown; 0 when the platform has no such thing. */
    typingRepeatMs: number;
  };
  /** Asks the platform who the tokens belong to. Never rejects and never stores them. */
  checkToken(tokens: GatewayTokens, ctx: Pick<GatewayAdapterContext, 'fetch' | 'apiBase' | 'log'>): Promise<GatewayTokenCheck>;
  /** Connects. Resolves once the outcome is known; failures are reported through `onState`, not thrown. */
  start(ctx: GatewayAdapterContext): Promise<void>;
  stop(): Promise<void>;
  /** Sends one message; resolves with its id. `first` is false for the further parts of a long reply. */
  send(target: GatewayTarget, text: string, options: { first: boolean }): Promise<string>;
  edit(target: GatewayTarget, messageId: string, text: string): Promise<void>;
  typing(target: GatewayTarget): Promise<void>;
  channels(): { id: string; name: string; group?: string }[];
  /** The service's name as people know it, for the fixed sentences the core writes. Defaults to the platform id. */
  label?: string;
  /** How this service marks bold text; plain when it has no markup the bot may use. */
  bold?(text: string): string;
  /** Replaces single sentences of the core's fixed wording (see core/texts.ts). Never built from a message. */
  texts?: Partial<Record<string, string>>;
  /** Fixed rules for writing on this service, handed to the model with every turn. */
  surfaceRules?: string;
  /**
   * Called once when a message is about to be queued for an answer, where the
   * service wants an acknowledgement at once (Discord's "thinking" for a
   * command). A rejection drops the message.
   */
  accept?(target: GatewayTarget): Promise<void> | undefined;
  /**
   * Asked when a place is not on the owner's list: finds the channel a thread
   * belongs to. Resolves with the same target when there is nothing more to
   * learn, and null when the service could not be asked.
   */
  locate?(target: GatewayTarget): Promise<GatewayTarget | null>;
  /** Whether a failed send means the connection was lost (worth delivering again later) rather than refused. */
  lostConnection?(err: unknown): boolean;
  /**
   * True when `allMessages()` is read once, when connecting (Discord asks for
   * a permission in its first frame). The core then connects again when the
   * owner changes that setting.
   */
  allMessagesAtConnect?: boolean;
}

/** One reply to generate for a conversation on a platform. */
export interface GatewayTurnArgs {
  /** Unique per turn, at most 64 characters. */
  turnId: string;
  /** `<platform>-<conversation>`; matches /^[a-zA-Z0-9_-]{1,64}$/ because it names the transcript file. */
  sessionId: string;
  platform: GatewayPlatform;
  botId: string;
  model?: ModelRef;
  /**
   * What this sender may make the bot do here. The composition root checks it
   * again: without the platform's own switch it is treated as 'chat', and
   * for 'read' every tool that changes something is removed.
   */
  tier: GatewayTier;
  /** For 'read' and 'act': the tools offered. Can never widen the bot's allowlist. */
  toolNames: string[];
  /** Full history for this conversation, ending with the new message. */
  messages: Pick<ChatMessage, 'role' | 'content'>[];
  /** Rules for answering on this platform (length, no markup it cannot show). Written by the core, never taken from a message. */
  surfaceRules?: string;
  /**
   * True when this turn answers the owner in their own direct messages and the owner switched on answering
   * requests there: the sender is the account marked as the owner and still on the approved list, the message
   * is a direct one nobody else reads, and the connection is up. Decided by the core from the settings and the
   * envelope of the message, never from its text. With it, a request of this turn that needs a yes is waited on
   * (the owner gets it with buttons in that same conversation) and not left for later.
   */
  ownerPresent?: boolean;
  /** Receives the normalized stream; ends with exactly one `finish`. */
  emit(event: StreamEvent): void;
  signal: AbortSignal;
}

/** What the gateway asks of the goal service. Supplied by the composition root; nothing a sender wrote decides any of it. */
export interface GatewayGoals {
  /** Whether this bot is the lead bot right now. */
  isLead(botId: string): boolean;
  /**
   * Starts a goal for the owner and returns what to say now. `whenEnded` is called at most once, with what
   * to say when the goal has ended, and never when it could not be started. The answer may take a moment:
   * whether the lead bot is held back on messaging depends on what the command runner measured here.
   */
  start(platform: GatewayPlatform, prompt: string, whenEnded: (text: string) => void): string | Promise<string>;
  /** How the latest goal started from this platform is going, in plain words. */
  progress(platform: GatewayPlatform): string;
}

export interface GatewayCoreDeps {
  settings(): Settings;
  /** `via: 'broker'` asks for a handle instead of the token (see shared/broker.ts). */
  resolveToken(platform: GatewayPlatform, name: 'bot' | 'app', via?: 'broker'): Promise<string | null>;
  /** Runs one turn through the agent loop. Never rejects. */
  runTurn(args: GatewayTurnArgs): Promise<void>;
  /** Called with a complete snapshot of one platform whenever it changes. */
  onStatus(status: GatewayStatus): void;
  /** Whether a registered tool changes something; undefined for a name that is not registered. */
  toolEffect(name: string): 'read' | 'write' | undefined;
  bot(id: string): BotDefinition | undefined;
  defaultBotId(): string;
  audit(entry: { botId?: string; action: string; status: string; resource?: string; detail?: string }): void;
  fetch: typeof fetch;
  /** Requests made by the main process, which swaps a handle for the token. Absent until the broker is switched on. */
  brokerFetch?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
  /** Test builds only: mock servers per platform. */
  apiBases?: Partial<Record<GatewayPlatform, string>>;
  pollMs?: number;
  /** `<userData>/gateway`. */
  stateDir: string;
  /** What a reply may be told from this computer (gateway/knowledge.ts). Absent means nothing. */
  knowledge?(request: GatewayKnowledge & { botId: string }): Promise<string>;
  /** Goals for the lead bot. Absent means no goal can be started or asked about from a platform. */
  goals?: GatewayGoals;
  now(): number;
  timers: Timers;
  log: Log;
}

export interface GatewayCore {
  register(adapter: GatewayAdapter): void;
  /** Connects a platform with its saved tokens. Never rejects: the outcome is in `status`. */
  start(platform: GatewayPlatform): Promise<void>;
  /** The owner disconnects a platform: the connection ends and the conversations kept for it are deleted. */
  stop(platform: GatewayPlatform): Promise<void>;
  /** The app is closing: connections end, and conversations the owner chose to keep stay on disk. */
  stopAll(): Promise<void>;
  /** Resolves when every platform's kept-conversations file holds what was last asked of it. Never rejects. For closing down and for tests. */
  conversationsSettled(): Promise<void>;
  /** One platform's status, or every registered platform's. */
  status(platform?: GatewayPlatform): GatewayStatus[];
  checkToken(platform: GatewayPlatform, tokens: GatewayTokens): Promise<GatewayTokenCheck>;
  /**
   * True when the code matched a waiting person, who is then answered for
   * the rest of this run. Saving the approval is the main process's job: it
   * reads who the code belongs to from `status` first, and the change comes
   * back through `onSettingsChanged`.
   */
  approvePairing(platform: GatewayPlatform, code: string): boolean;
  denyPairing(platform: GatewayPlatform, code: string): void;
  onSettingsChanged(settings: Settings): void;
}
