import type { BotDefinition } from '../../../../shared/bots';
import type { PermissionPreset } from '../../../../shared/sandbox';
import { chatLevelNote, readOnlyBotNote } from '../bots/botCopy';

export interface ChatLevelInput {
  /** The conversation has a level of its own (see the chat store's `modeChosen`). */
  modeChosen: boolean;
  /** That level; only meaningful while `modeChosen` is true. */
  mode: PermissionPreset;
  /** The bot the conversation is with; undefined when it was deleted. */
  bot: Pick<BotDefinition, 'name' | 'preset'> | undefined;
  /** A group conversation: several bots answer, each at its own level until one is chosen for the conversation. */
  group: boolean;
}

export interface ChatLevel {
  /**
   * The level this conversation runs at, which is what the "Asking" picker shows: the one chosen for it, or
   * else its bot's. Null where no single level can be named (a group nobody chose a level for, a deleted bot).
   */
  shown: PermissionPreset | null;
  /** The bot's own level, for the picker to carry so it is on the page whatever the conversation is set to. */
  botLevel: PermissionPreset | null;
  /** The bot is set to "Read only": a conversation cannot loosen that, so the picker offers nothing. */
  fixed: boolean;
  /** Said beside the picker when the conversation runs at another level than its bot, and when it cannot be changed here. */
  note: string | null;
}

/**
 * What the chat's "Asking" picker shows. Pure, so it can be tested without a window, and it mirrors how the main
 * process reads the two settings (main/approvals/inbox.ts): a read-only bot stays read only; otherwise the
 * conversation's own level counts when one was chosen, and the bot's when none was.
 */
export function chatLevel(input: ChatLevelInput): ChatLevel {
  const bot = input.group ? undefined : input.bot;
  const botLevel = bot?.preset ?? null;
  if (bot?.preset === 'locked') return { shown: 'locked', botLevel, fixed: true, note: readOnlyBotNote(bot.name) };
  const shown = input.modeChosen ? input.mode : botLevel;
  const note = bot !== undefined && shown !== null && shown !== bot.preset ? chatLevelNote(bot.name, bot.preset) : null;
  return { shown, botLevel, fixed: false, note };
}
