import type { DiscordStatus, DiscordTokenCheck } from '../../../shared/discord';
import type { DiscordApprovalEdit, DiscordApprovalPost, DiscordApprovalPosted, DiscordApprovalPress, DiscordApprovalVerdict } from '../../../shared/discordApprovals';
import type { DiscordResultPost, DiscordResultPosted } from '../../../shared/discordResults';
import type { ChatMessage, StreamEvent } from '../../../shared/events';
import type { ModelRef, Settings } from '../../../shared/settings';
import type { GatewayCoreDeps } from '../types';

/** One reply to generate for a Discord conversation. */
export interface DiscordTurnArgs {
  /** Unique per turn, at most 64 characters. */
  turnId: string;
  /**
   * Conversation id; one per channel or DM. Must match /^[a-zA-Z0-9_-]{1,64}$/
   * because it names the transcript file (e.g. "discord-<channelId>").
   */
  sessionId: string;
  model: ModelRef;
  /** The bot the owner chose to answer here (settings and policy decide it, never the message). Absent means the default bot. */
  botId?: string;
  /** Full history for this conversation, ending with the new user message. */
  messages: Pick<ChatMessage, 'role' | 'content'>[];
  /** Receives the normalized stream; ends with exactly one `finish`. */
  emit: (event: StreamEvent) => void;
  signal: AbortSignal;
}

export interface DiscordIntegrationDeps {
  /** Current settings; may throw while the host has not been initialised. */
  getSettings(): Settings;
  /** The bot token from the vault, or null when none is saved. Call when needed; do not keep it longer than the connection. */
  resolveToken(): Promise<string | null>;
  /** Runs one chat turn through the normal provider path. Never rejects. */
  runTurn(args: DiscordTurnArgs): Promise<void>;
  /** Called with a complete snapshot whenever the status changes. */
  onStatus(status: DiscordStatus): void;
  /** REST base without a trailing slash. Defaults to DISCORD_API_BASE; tests point it at a mock server. */
  apiBase?: string;
  fetch?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
  /** Epoch milliseconds. Defaults to Date.now. */
  now?: () => number;
  log?: (message: string, err?: unknown) => void;
  /**
   * What a Discord turn with tools needs. Absent means Discord is chat-only
   * whatever the owner's settings say: no name is a tool, so the policy can
   * never offer one. When present, a turn above the 'chat' tier goes to
   * `gateway.runTurn`; a chat turn always goes to `runTurn` above, unchanged.
   */
  gateway?: Pick<GatewayCoreDeps, 'runTurn' | 'toolEffect' | 'bot' | 'defaultBotId' | 'audit'>;
  /** What a reply may be told from this computer (gateway/knowledge.ts). Absent means nothing, whatever the owner's setting. */
  knowledge?: GatewayCoreDeps['knowledge'];
  /** Goals for the lead bot. Absent means no goal can be started or asked about from Discord. */
  goals?: GatewayCoreDeps['goals'];
  /** Where conversations are kept when the owner chose to keep them across a restart. Absent means they are not kept. */
  historyFile?: string;
  /**
   * The real token for the gateway's Identify frame, for when `resolveToken`
   * hands out a broker handle that only `fetch` can use. Absent means
   * `resolveToken` serves both.
   */
  resolveIdentifyToken?(): Promise<string | null>;
  /**
   * A button under one of the bot's approval messages was pressed. Handed on to the main process, which
   * decides; the answer only says what to tell the presser. Absent means such a press is dropped.
   */
  onApprovalPress?(press: DiscordApprovalPress): Promise<DiscordApprovalVerdict>;
}

export interface DiscordIntegration {
  /** Asks Discord who the token belongs to. Never rejects and never stores the token. */
  checkToken(token: string): Promise<DiscordTokenCheck>;
  /** Connects with the saved token. Resolves once the outcome is known; failures are reported through status(), not thrown. Safe to call when already running: it then does nothing, unless the saved token has changed, in which case the bot reconnects with the new one. */
  start(): Promise<void>;
  /** Disconnects and clears pending pairings. Safe to call when not running. Conversations the owner chose to keep stay on disk. */
  stop(): Promise<void>;
  /** Deletes the conversations kept for the bot, in memory and on disk. Called when the owner disconnects it. */
  forgetConversations(): Promise<void>;
  status(): DiscordStatus;
  /**
   * True when the code matched a waiting person, who is then answered for the
   * rest of this run. Persisting the approval is not this module's job: the
   * main process adds the person to settings.integrations.discord.allowedUserIds
   * (it reads the user id from status().pendingPairings before calling), and
   * the change comes back through onSettingsChanged.
   */
  approvePairing(code: string): boolean;
  denyPairing(code: string): void;
  /** New settings arrived (allowed channels, people, model). */
  onSettingsChanged(settings: Settings): void;
  /**
   * Posts a message the main process wrote into the direct-message conversation with one account, and takes
   * the buttons off such a message later (shared/discordApprovals.ts). No model and no tool reaches these: only
   * the main process calls them.
   */
  postApproval(message: DiscordApprovalPost): Promise<DiscordApprovalPosted>;
  editApproval(edit: DiscordApprovalEdit): Promise<boolean>;
  /**
   * Posts one message of a scheduled task's result into the direct-message conversation with one account
   * (shared/discordResults.ts). Like the two above, only the main process calls it, with text it wrote.
   */
  postResult(message: DiscordResultPost): Promise<DiscordResultPosted>;
  /** The message `postResult` is busy with is not wanted any more: it is not posted if that has not begun. */
  withdrawResult(): void;
}
