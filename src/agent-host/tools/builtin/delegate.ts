import { z } from 'zod';
import type { ToolSpec } from '../../contracts';
import { dataNote, statusLine } from '../guardrails';
import { RefusedBeforeAsking, refusalText } from '../refusals';

const Args = z.object({
  bot: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .describe('The id of the bot to hand the task to. Only the bots listed in your instructions can be used.'),
  task: z
    .string()
    .trim()
    .min(1)
    .max(20_000)
    .describe(
      'The whole task, written so that it stands alone: the helper sees nothing of this conversation. Say what to find or make, which files or pages matter, and what to send back.',
    ),
  read_only: z
    .boolean()
    .optional()
    .describe('True when the helper should only look things up and report. It then cannot change files or run commands.'),
});
type Args = z.infer<typeof Args>;

/**
 * Longer than any helper's own time limit. The helper's limit is kept by the
 * runner, which asks for a report when time is up; this only bounds a helper
 * that is waiting for the owner's answer to an approval.
 */
const TOOL_TIMEOUT_MS = 4 * 60 * 60 * 1000;

/**
 * Hands one self-contained task to another bot and returns its report.
 *
 * Whom a bot may hand work to is the owner's choice (`delegateTo`), checked
 * here and never taken from the model's word. How deep, how many at once and
 * how much it may cost are the owner's limits, checked by the runner.
 *
 * The report that comes back is content from another model: it is framed as
 * data, and nothing in it can approve anything.
 */
export const delegateTool: ToolSpec<Args> = {
  name: 'delegate',
  description:
    'Hand one self-contained task to another bot and get its report back. Use it for work that can be described completely in the task text, such as looking through many files for an answer. The helper does not see this conversation and cannot ask questions. Check its report before relying on it.',
  category: 'fleet',
  // It starts work that can change files, so it runs one at a time and never from a cut-off call.
  effect: 'write',
  schema: Args,
  timeoutMs: TOOL_TIMEOUT_MS,
  maxInputBytes: 65_536,
  maxOutputBytes: 32_768,
  network: 'none',
  contentKind: 'external',
  available: (ctx) => !ctx.chatOnly && !ctx.bot.chatOnly && ctx.runKind !== 'gateway' && ctx.bot.delegateTo.length > 0,

  approval(args, ctx) {
    const target = ctx.bot.delegateTo.includes(args.bot) ? ctx.services.roster.get(args.bot) : undefined;
    // A hand-over this bot may not make is refused here; `run` is not reached.
    if (target === undefined) {
      return Promise.reject(new RefusedBeforeAsking({ ok: false, status: 'policy_refused', modelText: refusalText('cannotDelegateTo'), summary: 'Not handed over: this bot may not use that bot' }));
    }
    const readOnly = args.read_only === true;
    return Promise.resolve({
      kind: 'tool-call',
      action: 'delegate',
      ruleKey: `tool:delegate:${target.id}`,
      summary: `Hand work to the bot "${target.name}"${readOnly ? ' (look things up only)' : ''}`,
      payload: { bot: target.id, task: args.task, read_only: readOnly },
      reason: readOnly
        ? 'The helper bot will work on this by itself. It may only read; it uses the same spending limits as this task.'
        : 'The helper bot will work on this by itself with its own tools and folder. It uses the same spending limits as this task.',
      alwaysAllowOffered: true,
    });
  },

  async run(args, ctx) {
    const target = ctx.bot.delegateTo.includes(args.bot) ? ctx.services.roster.get(args.bot) : undefined;
    if (target === undefined) {
      return { ok: false, status: 'policy_refused', modelText: refusalText('cannotDelegateTo'), summary: 'Not handed over: this bot may not use that bot' };
    }
    const report = await ctx.services.runSubagent({ botId: target.id, task: args.task, readOnly: args.read_only === true }, ctx);
    // The runner adds the helper's session id to the contract's report; it is read defensively because the contract does not promise it.
    const sessionId = 'sessionId' in report && typeof report.sessionId === 'string' ? report.sessionId : undefined;
    const written = report.filesWritten;

    if (!report.ok && report.exit === 'budget_stop' && sessionId === undefined) {
      // Refused before anything started (depth, workers or budget): the runner's text is the fixed refusal.
      return { ok: false, status: 'policy_refused', modelText: report.summary, summary: `Not handed to ${target.name}: a limit was reached` };
    }
    const stopped = report.exit === 'cancelled_pre_iteration' || report.exit === 'cancelled_pre_tools' || report.exit === 'cancelled_stream';
    const what = report.ok ? `${target.name} sent back a report` : stopped ? `${target.name} was stopped` : `${target.name} did not finish`;
    return {
      ok: report.ok,
      status: report.ok ? 'ok' : stopped ? 'cancelled' : 'error',
      modelText: `${statusLine(report.ok, what)}\n${dataNote(report.summary, `the helper bot ${target.id}`)}`,
      summary: what,
      ...(sessionId !== undefined ? { ui: { kind: 'subagent' as const, botId: target.id, sessionId } } : {}),
      meta: {
        // Files a helper wrote are this task's work: the parent's own record counts them.
        ...(written.length > 0 ? { written } : {}),
        // Already capped by the runner, with the full report named inside it: cutting it again would hide that path.
        spillExempt: true,
        dataFramed: true,
      },
    };
  },
};
