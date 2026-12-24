import { z } from 'zod';
import type { TurnExitReason, TurnOutcome, FinishReason, ProviderError } from './events';
import { PermissionPreset } from './sandbox';
import type { StatusKind } from './events';
import type { TodoItem, ToolResultStatus, ToolUiPayload } from './tools';

export interface SessionSummary {
  id: string;
  title: string;
  botId: string;
  /** ISO 8601. */
  updatedAt: string;
  messageCount: number;
  lastOutcome?: TurnOutcome;
  kind: 'chat' | 'scheduled' | 'subagent' | 'gateway' | 'background' | 'group' | 'workflow';
  /** For kind 'group': the group chat this conversation belongs to. */
  groupId?: string;
  /** A side chat about a task, or a background task started from a conversation: where it came from. */
  parent?: { sessionId: string; taskId?: string; title?: string };
  /** For kind 'gateway': the platform the conversation happens on. */
  platform?: 'discord' | 'telegram' | 'slack';
}

/** Per-conversation switches the user can flip mid-chat. */
export const ChatControls = z.object({
  permissionMode: PermissionPreset,
  thinking: z.enum(['off', 'auto', 'on']),
});
export type ChatControls = z.infer<typeof ChatControls>;

export const ChatControlsPatch = ChatControls.partial();
export type ChatControlsPatch = z.infer<typeof ChatControlsPatch>;

export interface SessionToolCallView {
  id: string;
  name: string;
  argsText: string;
  result?: { ok: boolean; status: ToolResultStatus; summary: string; preview?: string; ui?: ToolUiPayload };
}

/**
 * One row of a stored conversation, ready to draw. Built by the host from the
 * transcript; holds nothing but conversation content and outcomes.
 */
export type SessionItem =
  | { type: 'user'; id: string; text: string; images?: number; steered?: boolean }
  | {
      type: 'assistant';
      id: string;
      turnId: string;
      text: string;
      reasoning?: string;
      toolCalls: SessionToolCallView[];
      error?: ProviderError;
      finishReason?: FinishReason;
      servedBy?: { provider: string; model: string };
      usage?: { input: number; cachedInput?: number; output: number; reasoning?: number };
      /** In a group chat: which bot said this. */
      speaker?: { botId: string; name: string };
    }
  | { type: 'status'; id: string; kind: StatusKind; text: string }
  | { type: 'turnEnd'; id: string; exit: TurnExitReason; outcome: TurnOutcome; open?: { done: number; total: number }; /** Cut short because the app was closed. */ appClosed?: boolean };

export interface SessionView {
  id: string;
  botId: string;
  title: string;
  items: SessionItem[];
  controls: ChatControls;
  /**
   * True when `controls.permissionMode` was chosen for this conversation. Absent: the conversation has no level
   * of its own and runs at its bot's, and the value in `controls` is only a placeholder.
   */
  ownMode?: true;
  todo?: TodoItem[];
  /** Present when the last turn stopped with work left that can be resumed. */
  paused?: { exit: TurnExitReason; open?: { done: number; total: number }; reason?: string };
}

/**
 * The kind of a conversation by the way the agent host names it. The page uses it to say what a conversation is;
 * the main process uses it to say, in a request it sends to the owner, where the request arose, and to refuse a
 * lock or a door outside a chat the owner is in (`homeSecureMayAsk` in ./homeAssistant). The id is the host's
 * own, so this is a label and never a reason to allow anything.
 */
export function sessionKindOfId(id: string): SessionSummary['kind'] {
  if (id.startsWith('discord-') || id.startsWith('telegram-') || id.startsWith('slack-')) return 'gateway';
  if (id.startsWith('routine-')) return 'scheduled';
  if (id.startsWith('sub-')) return 'subagent';
  if (id.startsWith('task-')) return 'background';
  if (id.startsWith('group-')) return 'group';
  if (id.startsWith('flow-')) return 'workflow';
  return 'chat';
}

/** The ids of conversations held with people on a messaging platform start with the platform's name. */
const MESSAGING_SESSION_PREFIXES: readonly string[] = ['discord-', 'telegram-', 'slack-'];

/**
 * Whether a conversation is one held with people on Discord, Telegram or Slack. The agent host names such a
 * conversation by its platform; the main process reads the same prefix when it decides how much may run without
 * asking there (main/approvals/rules.ts).
 */
export function isMessagingSession(sessionId: string | undefined): boolean {
  return sessionId !== undefined && MESSAGING_SESSION_PREFIXES.some((prefix) => sessionId.startsWith(prefix));
}
