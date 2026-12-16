import type { ChatMessage, StreamEvent } from '../shared/events';
import { textOf } from '../shared/events';
import type { GatewayPlatform, GatewayTier } from '../shared/gateway';
import type { ChatImage } from '../shared/ipc';
import type { AdapterKind, ModelRef, ProviderConfig, Settings } from '../shared/settings';
import type { WireAdapter } from '../providers/types';
import type { AgentLoopDeps, AgentTurnRequest, SteerSource, TranscriptSink } from './contracts';
import { runAgentTurn } from './loop/agentLoop';
import { sessionKindOf } from './transcriptStore';

export interface ChatTurnRequest {
  turnId: string;
  sessionId: string;
  model: ModelRef;
  /**
   * Full history including the new user message. Used only when `start` is
   * absent (a gateway reply): the caller owns the history and nothing is
   * read from disk. For a chat the loop reads the conversation's own
   * transcript, and this field is ignored.
   */
  messages: Pick<ChatMessage, 'role' | 'content'>[];
  /**
   * What the page asked for, as it arrived on the chat port. Present for
   * chats only; its presence is what makes the turn an agent turn with tools.
   */
  start?: {
    botId?: string;
    text: string;
    images?: ChatImage[];
    pinModel?: boolean;
    resume?: boolean;
    planFirst?: boolean;
    /** Rules the host adds for this conversation (a side chat about a task). Never text from the page. */
    surfaceRules?: string;
  };
  /** Guidance the user adds while the turn runs. Chats only. */
  steer?: SteerSource;
  /**
   * For a gateway reply: which bot answers and what the sender may make it
   * do, as the caller already decided from the owner's settings. Absent
   * means the default bot, words only. Nothing in here comes from the
   * message itself.
   */
  gateway?: {
    platform: GatewayPlatform;
    botId: string;
    tier: GatewayTier;
    toolNames: string[];
    surfaceRules?: string;
    /**
     * The turn answers the owner's own direct messages, and the owner switched on answering requests from there
     * (gateway/types.ts, `ownerPresent`). Then a request that needs a yes is waited on, as in the app's own chat.
     */
    ownerPresent?: boolean;
  };
}

/**
 * What the host hands a turn. Only `loop` is used to run it. The other
 * members are how the host was wired before the agent loop existed; they are
 * kept so the host's wiring does not change shape, and nothing here reads
 * them: model routing, keys and transcripts are all reached through `loop`.
 */
export interface ChatSessionDeps {
  /** Current settings; may throw while the host has not been initialised. */
  getSettings(): Settings;
  resolveModel(settings: Settings, ref: ModelRef): { provider: ProviderConfig; modelId: string } | undefined;
  getAdapter(kind: AdapterKind): WireAdapter;
  /** Vault lookup in the main process; the key is the provider id. */
  resolveSecret(key: string): Promise<string | null>;
  transcripts: Pick<TranscriptSink, 'append'>;
  now?: () => Date;
  newId?: () => string;
  /** Everything the agent loop needs, wired by the host once it has been initialised. */
  loop?: AgentLoopDeps;
  log?: (message: string, err?: unknown) => void;
}

/**
 * Runs one chat turn through the agent loop. Never rejects: every outcome is
 * reported through `emit` and ends with exactly one `finish`.
 *
 * Two kinds of caller:
 * - A chat page (`start` present): a full agent turn. The loop reads the
 *   conversation from its transcript, offers the bot's tools and keeps turn
 *   state.
 * - A gateway such as Discord (`start` absent): chat only unless the caller
 *   named a tier and tools, with the history the caller passes. Without
 *   tools no tool definition is ever sent and nothing a stranger types can
 *   cause an action. No memory is added to the prompt here and no
 *   transcript is read: what such a reply may know from this computer is in
 *   the system message the caller built (gateway/knowledge.ts).
 */
export async function runChatTurn(
  deps: ChatSessionDeps,
  req: ChatTurnRequest,
  emit: (e: StreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const log = deps.log ?? (() => undefined);
  const send = (event: StreamEvent): void => {
    try {
      emit(event);
    } catch (err) {
      log('chat event listener threw', err);
    }
  };
  const refuse = (message: string): void => {
    send({ type: 'error', error: { kind: 'bad_request', message } });
    send({ type: 'finish', reason: 'error' });
  };

  const loop = deps.loop;
  if (loop === undefined) {
    // Fail closed: without the loop there are no budgets and no permissions, so no model call is made at all.
    refuse('The app is still starting. Try again in a moment.');
    return;
  }

  let request: AgentTurnRequest;
  try {
    const defaultBot = loop.roster.defaultBot().id;
    if (req.start !== undefined) {
      const start = req.start;
      const resume = start.resume === true && start.text.trim() === '' && (start.images?.length ?? 0) === 0;
      request = {
        turnId: req.turnId,
        sessionId: req.sessionId,
        runKind: 'chat',
        botId: start.botId ?? defaultBot,
        model: req.model,
        input: resume ? { resume: true } : { text: start.text, ...(start.images !== undefined ? { images: start.images } : {}) },
        ...(start.pinModel !== undefined ? { pinModel: start.pinModel } : {}),
        ...(start.planFirst !== undefined ? { planFirst: start.planFirst } : {}),
        ...(start.surfaceRules !== undefined ? { surfaceRules: start.surfaceRules } : {}),
        ...(req.steer !== undefined ? { steer: req.steer } : {}),
      };
    } else {
      const last = req.messages[req.messages.length - 1];
      if (last === undefined || last.role !== 'user') {
        refuse('There is no message to answer.');
        return;
      }
      const images = typeof last.content === 'string' ? [] : last.content.flatMap((part) => (part.type === 'image' ? [{ mediaType: part.mediaType, data: part.data }] : []));
      const gateway = req.gateway;
      // Tools reach a gateway turn only when the caller named a tier above 'chat' and at least one tool; the caller
      // has already checked the owner's switch for the platform. Everything else is words only.
      const withTools = gateway !== undefined && gateway.tier !== 'chat' && gateway.toolNames.length > 0;
      request = {
        turnId: req.turnId,
        sessionId: req.sessionId,
        runKind: sessionKindOf(req.sessionId) === 'gateway' ? 'gateway' : 'chat',
        botId: gateway?.botId ?? defaultBot,
        model: req.model,
        input: { text: textOf(last), ...(images.length > 0 ? { images } : {}) },
        // What makes this path safe for strangers: no tools unless the owner granted them, and nobody to approve
        // anything, so whatever needs a yes is queued for the owner and not done. The one exception is the
        // owner's own direct messages, where the owner said they answer requests: there somebody is present, and
        // the main process agrees or leaves the request for later all the same (the inbox's `ownerAtMessaging`).
        ...(withTools ? { toolNames: [...gateway.toolNames] } : { chatOnly: true }),
        unattended: gateway?.ownerPresent !== true,
        history: req.messages.slice(0, -1).map((message) => ({ role: message.role, content: message.content })),
        ...(gateway?.surfaceRules !== undefined ? { surfaceRules: gateway.surfaceRules } : {}),
      };
    }
  } catch (err) {
    log('chat turn could not be started', err);
    refuse('The app is still starting. Try again in a moment.');
    return;
  }

  await runAgentTurn(loop, request, send, signal);
}
