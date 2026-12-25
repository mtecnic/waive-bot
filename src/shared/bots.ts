import { z } from 'zod';
import { BudgetLimitsPatch } from './budgets';
import { BotId, ID_PATTERN, ModelRef } from './ids';
import { BotTrustLevel, NetworkPolicy } from './sandbox';
import { SkillName } from './skills';
import type { BuiltinToolName } from './tools';

export { BotId } from './ids';

export const DEFAULT_BOT_ID = 'assistant';

/** A secret a bot may use: its name and where it may be sent. The value lives only in the vault. */
export const BotCredentialRef = z.object({
  name: z.string().regex(ID_PATTERN),
  origin: z
    .string()
    .url()
    .max(2048)
    .refine((value) => /^https:\/\//i.test(value), 'Only https origins can receive a secret.'),
});
export type BotCredentialRef = z.infer<typeof BotCredentialRef>;

export const MemoryScopeKind = z.enum(['none', 'bot', 'shared']);
export type MemoryScopeKind = z.infer<typeof MemoryScopeKind>;

/** A named bot is a role definition, not a process: prompt, model, tools, memory, credentials, limits. */
export const BotDefinition = z.object({
  id: BotId,
  name: z.string().min(1).max(80),
  /** The bot's standing instructions. Empty means the built-in default. */
  prompt: z.string().max(20_000).default(''),
  /** Unset means the main model. */
  model: ModelRef.optional(),
  /** True for bots that only talk: no tool is offered whatever the allowlist says. */
  chatOnly: z.boolean().default(false),
  /** Allowlist of tool names. A tool not named here is never offered to this bot. */
  tools: z.array(z.string().min(1).max(64)).max(200).default([]),
  memoryScope: MemoryScopeKind.default('bot'),
  /** Absolute path. Unset means <Documents>/waivebot/<botId>, resolved by the main process. */
  workspaceRoot: z.string().min(1).max(4096).optional(),
  /**
   * Set when the bot came from another PC in a backup and its folder there has no place here that the owner agreed
   * to: the folder as it was called there. While it is set and `workspaceRoot` is not, the bot has no folder at all,
   * and none of its tools for files and commands works; choosing a folder on its page takes it away. Optional, so a file written before it
   * existed is read unchanged.
   */
  folderToChoose: z.string().min(1).max(4096).optional(),
  extraFolders: z
    .array(z.object({ path: z.string().min(1).max(4096), write: z.boolean() }))
    .max(32)
    .default([]),
  credentials: z.array(BotCredentialRef).max(64).default([]),
  limits: BudgetLimitsPatch.optional(),
  /**
   * How much it may do without asking (shared/sandbox.ts). Absent, or a value this build does not know, reads
   * as 'ask'.
   */
  preset: BotTrustLevel,
  network: NetworkPolicy.default({ mode: 'off' }),
  /** Bots this one may hand work to. Empty means it cannot delegate. */
  delegateTo: z.array(BotId).max(32).default([]),
  /** Skills switched on for this bot. A skill is offered only while it is also reviewed (see shared/skills.ts). */
  skills: z.array(SkillName).max(100).default([]),
  /**
   * 'worktree': what this bot writes goes to a separate copy of its folder (which must be a git folder) and
   * lands only when the owner accepts it, file by file. 'off': it writes into the folder directly.
   */
  review: z.enum(['off', 'worktree']).default('off'),
  /**
   * The owner's explicit yes to this bot reading strangers' content, holding private data and having a way
   * out, all at once (SEC5). While false, such a bot's unasked outbound channels go back to asking.
   */
  allowRiskyCombination: z.boolean().default(false),
  /**
   * Full auto only: the owner's "I accept this risk for this bot". While the bot is set to Full auto, its own
   * requests are no longer asked about because of the rule on risky combinations (SEC5). It changes nothing for
   * any other bot, and nothing at any other level. Optional, so a file written before it existed is read
   * unchanged; absent means false.
   */
  acceptsGateRisk: z.boolean().optional(),
  /**
   * The looser levels the owner has already been asked to confirm for this bot, so the question is put once per
   * bot and level. Only what the page shows depends on it; it gives no right. Optional; absent means none.
   */
  trustConfirmed: z.array(z.enum(['trusted', 'full'])).max(2).optional(),
  /**
   * False switches learned trust off for this bot: its requests to send and to run Git outside the container
   * are not counted and no learned rule answers for it (shared/learnedTrust.ts). Optional, so a file written
   * before it existed is read unchanged; absent means on.
   */
  learnsTrust: z.boolean().optional(),
  /**
   * The lead bot: given a goal, it splits the work into tasks, hands them to the bots in `delegateTo` (or to
   * copies of itself) and writes the final answer (shared/goals.ts). Optional, so a file written before goals
   * existed is read unchanged; absent means false. Only one bot is the lead: the first one marked counts.
   */
  lead: z.boolean().optional(),
});
export type BotDefinition = z.infer<typeof BotDefinition>;

/**
 * What the default bot starts with: files, commands, the web, its notes and
 * memory. Written out rather than derived from the list of built-ins, so a
 * tool added later (mail, calendar, documents, connectors) is never switched
 * on for anyone by an update: the owner turns those on.
 */
export const DEFAULT_BOT_TOOLS: readonly BuiltinToolName[] = [
  'read_file',
  'list_files',
  'search_files',
  'write_file',
  'edit_file',
  'delete_file',
  'run_command',
  'web_fetch',
  'manage_todos',
  'notes',
  'memory_search',
  'remember',
  'daily_note',
  'remind_me',
];

/** The bot every profile has. It can be edited but not removed. */
export function defaultBot(): BotDefinition {
  return {
    id: DEFAULT_BOT_ID,
    name: 'Assistant',
    prompt: '',
    chatOnly: false,
    tools: [...DEFAULT_BOT_TOOLS],
    memoryScope: 'bot',
    extraFolders: [],
    credentials: [],
    preset: 'ask',
    network: { mode: 'off' },
    delegateTo: [],
    skills: [],
    review: 'off',
    allowRiskyCombination: false,
  };
}
