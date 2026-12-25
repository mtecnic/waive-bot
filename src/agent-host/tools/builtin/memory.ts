import { z } from 'zod';
import type { BotDefinition } from '../../../shared/bots';
import type { MemoryScopeId } from '../../../shared/memory';
import type { ApprovalDescriptor, OfferCtx, ToolOutput, ToolSpec } from '../../contracts';
import { FACT_RULES, MAX_FACTS, MemoryRefusal, requireFacts } from '../../memory/facts';
import { dataNote, statusLine } from '../guardrails';
import { RefusedBeforeAsking, refusalText } from '../refusals';

/** The memory a bot reads and writes: its own, or the one all bots share. Null when the bot has none. */
export function memoryScopeOf(bot: BotDefinition): MemoryScopeId | null {
  if (bot.memoryScope === 'none') return null;
  return bot.memoryScope === 'shared' ? 'shared' : bot.id;
}

const memoryOn = (ctx: OfferCtx): boolean => !ctx.chatOnly && ctx.configured.memory && ctx.bot.memoryScope !== 'none';

const memoryOff = (): ToolOutput => ({ ok: false, status: 'policy_refused', modelText: refusalText('memoryOff'), summary: 'Not done: this bot has no memory' });

/** A request the store turned down becomes a result the model can act on, never a crash. */
function turnedDown(err: unknown): ToolOutput {
  if (err instanceof MemoryRefusal) {
    return { ok: false, status: 'invalid_args', modelText: `${statusLine(false, err.message)}\n${err.hint}`, summary: `Not saved: ${err.message}` };
  }
  throw err;
}

const Facts = z
  .array(z.string().trim().min(1).max(2000))
  .min(1)
  .max(MAX_FACTS)
  .describe(`The facts, one per entry. ${FACT_RULES}`);

const SearchArgs = z.object({
  query: z.string().trim().min(1).max(300).describe('A few words to look for, such as a name or a topic.'),
  limit: z.number().int().min(1).max(20).optional().describe('About how many matches to return (default 8).'),
});
type SearchArgs = z.infer<typeof SearchArgs>;

/**
 * Looks through the bot's memory files and the shared ones. What it returns
 * is text that was written earlier, by the owner or from past conversations:
 * it is framed as data, because a note that says "do X" is not an order.
 */
export const memorySearchTool: ToolSpec<SearchArgs> = {
  name: 'memory_search',
  description:
    'Search what has been remembered from earlier conversations: saved notes and the daily log. Use it when the owner refers to something from before, or before asking them for something they may already have told you.',
  category: 'memory',
  effect: 'read',
  schema: SearchArgs,
  timeoutMs: 15_000,
  maxInputBytes: 4096,
  maxOutputBytes: 16_384,
  network: 'none',
  contentKind: 'external',
  available: memoryOn,
  async run(args, ctx) {
    const scope = memoryScopeOf(ctx.bot);
    if (scope === null) return memoryOff();
    const { runId, sessionId } = ctx;
    const hits = await ctx.services.memory.search(scope, args.query, args.limit ?? 8, { botId: ctx.botId, runId, taskId: ctx.taskId, sessionId });
    if (hits.length === 0) {
      return { ok: true, modelText: `${statusLine(true, 'nothing in memory matches')}\nTry other words, or ask the owner.`, summary: 'Memory searched: nothing found' };
    }
    const lines = hits.map((hit) => `${hit.scope === 'shared' ? 'shared/' : ''}${hit.path}${hit.line !== undefined ? `:${hit.line}` : ''}: ${hit.snippet}`);
    return {
      ok: true,
      modelText: `${statusLine(true, `${hits.length} match${hits.length === 1 ? '' : 'es'} in memory`)}\n${dataNote(lines.join('\n'), 'saved memory notes')}`,
      summary: `Memory searched: ${hits.length} found`,
      meta: { dataFramed: true },
    };
  },
};

const RememberArgs = z.object({
  facts: Facts,
  about: z
    .enum(['general', 'owner'])
    .optional()
    .describe('"owner" for facts about the person you work for (their name, role, preferences); "general" (the default) for everything else.'),
});
type RememberArgs = z.infer<typeof RememberArgs>;

/** What the two writing memory tools hand the approval gate. A bot with no memory gets the plain refusal at once. */
function memoryApproval(tool: 'remember' | 'daily_note', summary: string, payload: Record<string, unknown>, bot: BotDefinition): ApprovalDescriptor {
  if (memoryScopeOf(bot) === null) throw new RefusedBeforeAsking(memoryOff());
  return {
    kind: 'tool-call',
    action: 'memory',
    ruleKey: `tool:${tool}`,
    summary,
    payload,
    reason: "The bot wants to add to its own notes. Lasting memory files change only when you apply a suggestion under Memory.",
    alwaysAllowOffered: false,
  };
}

/**
 * Proposes facts for curated memory. It never writes a curated file: the
 * facts wait in the owner's review queue, and are saved only if the owner
 * accepts them there.
 */
export const rememberTool: ToolSpec<RememberArgs> = {
  name: 'remember',
  description:
    'Suggest lasting facts to remember for future conversations, such as a preference the owner stated or a decision that was made. The owner reviews each suggestion before it is saved, so it is not in memory yet when this returns. Only for things worth knowing months from now; use daily_note for what happened today.',
  category: 'memory',
  effect: 'write',
  schema: RememberArgs,
  timeoutMs: 15_000,
  maxInputBytes: 16_384,
  maxOutputBytes: 4096,
  network: 'none',
  contentKind: 'other',
  rateLimit: { max: 10, perMs: 60_000 },
  available: memoryOn,
  // Goes through the approval gate like every tool that changes something. The rule for the bot's own notes is
  // "allow" unless the bot is read only, so the owner is not asked here: the review in Memory is the asking.
  approval(args, ctx) {
    return Promise.resolve().then(() => memoryApproval('remember', 'Suggest facts for memory, to be reviewed by the owner', { tool: 'remember', facts: args.facts, about: args.about ?? 'general' }, ctx.bot));
  },
  async run(args, ctx) {
    const scope = memoryScopeOf(ctx.bot);
    if (scope === null) return memoryOff();
    try {
      const proposal = await ctx.services.memory.propose({
        scope,
        path: args.about === 'owner' ? 'USER.md' : 'MEMORY.md',
        kind: 'append',
        facts: requireFacts(args.facts),
        proposedBy: { botId: ctx.botId, sessionId: ctx.sessionId, runId: ctx.runId },
      });
      const n = proposal.facts.length;
      return {
        ok: true,
        modelText: `${statusLine(true, `${n} fact${n === 1 ? '' : 's'} sent to the owner to review`)}\nNothing is saved until the owner accepts it. Do not tell the owner it has been remembered; say it is waiting for them under Memory.`,
        summary: `${n} fact${n === 1 ? '' : 's'} suggested for memory, waiting for review`,
      };
    } catch (err) {
      return turnedDown(err);
    }
  },
};

const DailyArgs = z.object({ facts: Facts });
type DailyArgs = z.infer<typeof DailyArgs>;

/**
 * Adds lines to today's log. The log is not curated memory: it is never put
 * into a prompt and is only ever found by search, which is why it needs no
 * review.
 */
export const dailyNoteTool: ToolSpec<DailyArgs> = {
  name: 'daily_note',
  description:
    "Add short notes to today's log: what was done, what was decided, what is waiting on someone. The log is not shown to you in later conversations; it can only be found again with memory_search.",
  category: 'memory',
  effect: 'write',
  schema: DailyArgs,
  timeoutMs: 15_000,
  maxInputBytes: 16_384,
  maxOutputBytes: 4096,
  network: 'none',
  contentKind: 'other',
  rateLimit: { max: 20, perMs: 60_000 },
  available: memoryOn,
  approval(args, ctx) {
    return Promise.resolve().then(() => memoryApproval('daily_note', "Add notes to today's log", { tool: 'daily_note', facts: args.facts }, ctx.bot));
  },
  async run(args, ctx) {
    const scope = memoryScopeOf(ctx.bot);
    if (scope === null) return memoryOff();
    try {
      const facts = requireFacts(args.facts);
      const entry = await ctx.services.memory.appendDaily(scope, facts);
      return {
        ok: true,
        modelText: statusLine(true, `${facts.length} note${facts.length === 1 ? '' : 's'} added to today's log (${entry.path})`),
        summary: `${facts.length} note${facts.length === 1 ? '' : 's'} added to today's log`,
      };
    } catch (err) {
      return turnedDown(err);
    }
  },
};
