import { z } from 'zod';
import { MIN_ROUTINE_PROMPT_CHARS } from '../../../shared/routines';
import type { OfferCtx, ToolOutput, ToolSpec } from '../../contracts';
import { resultsReach } from '../../fleet/note';
import type { ResultsReach } from '../../fleet/note';
import { FLEET_REFUSALS } from '../../fleet/service';
import { statusLine } from '../guardrails';
import { RefusedBeforeAsking, refusalText } from '../refusals';
import type { RefusalKey } from '../refusals';

const Args = z.object({
  to: z.string().trim().min(1).max(64).describe('The id of the bot to hand the task to. Only the bots listed in your instructions can be used.'),
  title: z.string().trim().min(1).max(120).describe('A few words naming the task, for the owner to recognise it by.'),
  task: z
    .string()
    .trim()
    .min(MIN_ROUTINE_PROMPT_CHARS)
    .max(20_000)
    .describe(
      'The whole task, written so that it stands alone: the other bot sees nothing of this conversation and cannot ask questions. Say what to find or make, which files or pages matter, and what to send back.',
    ),
});
type Args = z.infer<typeof Args>;

/**
 * Who may be offered the two task tools. A pure function of the run, shared
 * by both so they are always offered together.
 *
 * Not to a helper started with `delegate`: its conversation ends with its
 * report, so a result that arrives later would have nobody to go to, and the
 * deepest helper has nobody left to hand work to in any case. Not to a
 * message from a messaging platform: a stranger's message must not be able
 * to start work that runs unseen. Not when the owner listed no bot this one
 * may hand work to.
 */
export function taskToolsOffered(ctx: OfferCtx): boolean {
  return !ctx.chatOnly && !ctx.bot.chatOnly && ctx.runKind !== 'gateway' && ctx.runKind !== 'subagent' && ctx.configured.fleet;
}

/** Each reason the service gives, as the fixed refusal the model is told. Every one says whether trying again can help and what to do instead. */
const REFUSAL_FOR: readonly [message: string, key: RefusalKey, summary: string][] = [
  [FLEET_REFUSALS.noBot, 'cannotDelegateTo', 'Not handed over: this bot may not use that bot'],
  [FLEET_REFUSALS.chatOnlyBot, 'cannotDelegateTo', 'Not handed over: this bot may not use that bot'],
  [FLEET_REFUSALS.notAllowed, 'cannotDelegateTo', 'Not handed over: this bot may not use that bot'],
  [FLEET_REFUSALS.depth, 'depthExceeded', 'Not handed over: work cannot be handed on any deeper'],
  [FLEET_REFUSALS.workers, 'workersExceeded', 'Not handed over: too much is running at once'],
  [FLEET_REFUSALS.budget, 'budgetExceeded', 'Not handed over: a limit was reached'],
];

function refused(key: RefusalKey, summary: string): ToolOutput {
  return { ok: false, status: 'policy_refused', modelText: refusalText(key), summary };
}

/** What happens when the result comes back after the bot has finished its turn: the short form of what its instructions say. */
const AFTERWARDS: Record<ResultsReach, string> = {
  'a-turn-by-itself': 'If you have finished by then, the app starts a turn for you here so that you can carry on.',
  'the-next-message': 'If you have finished by then, it waits here until the owner writes again.',
  'the-owner': 'If you have finished by then, it goes to the owner on the Team page and not to you.',
};

const NOT_LISTED = (): ToolOutput => refused('cannotDelegateTo', 'Not handed over: this bot may not use that bot');

/**
 * Hands one self-contained task to another bot to do in the background, and
 * returns at once with the task's id (P-288). The asking bot carries on; the
 * result is delivered to its conversation later, between two of its steps.
 *
 * Whom a bot may hand work to is the owner's choice (`delegateTo`). It is
 * checked here before anything is asked of the owner, again when the call
 * runs, and a third time by the service, and never taken from the model's
 * word. How deep, how many at once and how much it may cost are the owner's
 * limits, checked by the service.
 *
 * The other bot's result is text a model wrote: it comes back as data, and
 * nothing in it can approve anything.
 */
export const handOffTool: ToolSpec<Args> = {
  name: 'hand_off',
  description:
    'Hand one self-contained task to another bot to do in the background, and carry on without waiting. You get the id of the task at once; its result is delivered to this conversation later, when it is ready. Your instructions say what happens when that is after you have finished your turn. Use it for work that can be described completely in the task text and that you do not need the answer to right now. The other bot does not see this conversation and cannot ask questions.',
  shortDescription: 'Hand a task to another bot to do in the background; the result arrives later.',
  category: 'fleet-task',
  // It starts work that can change files, so it runs one at a time and never from a cut-off call.
  effect: 'write',
  schema: Args,
  timeoutMs: 30_000,
  maxInputBytes: 65_536,
  maxOutputBytes: 8192,
  network: 'none',
  available: taskToolsOffered,

  approval(args, ctx) {
    const target = ctx.bot.delegateTo.includes(args.to) && args.to !== ctx.bot.id ? ctx.services.roster.get(args.to) : undefined;
    // A hand-over this bot may not make is refused here: the owner is never asked about it and `run` is not reached.
    if (target === undefined) return Promise.reject(new RefusedBeforeAsking(NOT_LISTED()));
    return Promise.resolve({
      kind: 'tool-call',
      action: 'handoff',
      ruleKey: `handoff:${target.id}`,
      summary: `Hand a task to the bot "${target.name}" to do in the background: ${args.title}`,
      payload: { to: target.id, title: args.title, task: args.task },
      reason: 'The other bot will work on this by itself, with its own tools and folder, while nobody is watching. Anything it needs your OK for will wait in this list. It uses the same spending limits as this task.',
      alwaysAllowOffered: true,
    });
  },

  async run(args, ctx) {
    const target = ctx.bot.delegateTo.includes(args.to) && args.to !== ctx.bot.id ? ctx.services.roster.get(args.to) : undefined;
    if (target === undefined) return NOT_LISTED();
    const started = await ctx.services.fleet.startTask({ toBotId: target.id, title: args.title, prompt: args.task }, { sessionId: ctx.sessionId, botId: ctx.botId });
    if (!started.ok) {
      const known = REFUSAL_FOR.find(([message]) => message === started.message);
      if (known !== undefined) return refused(known[1], known[2]);
      // Anything else (the app is closing, the request did not fit): nothing started, and a later call may work.
      return { ok: false, status: 'error', modelText: `${statusLine(false, 'the task was not started')}\nNothing was handed over. This is not final: a later call can work. Carry on with the rest of the work, or do this part directly instead.`, summary: 'Not handed over: the task could not be started' };
    }
    return {
      ok: true,
      modelText: `${statusLine(true, `task ${started.task.id} was handed to ${target.id} and is running in the background`)}\nIts result will arrive in this conversation later, as a delivery from the app. Do not report it as done before then: carry on with the rest of the work. ${AFTERWARDS[resultsReach(ctx, ctx.services.fleet)]} check_tasks shows how it is getting on, and with wait_seconds waits for it when you cannot go on without the result.`,
      summary: `Handed "${args.title}" to ${target.name}`,
      ui: { kind: 'task', taskId: started.task.id, botId: target.id },
    };
  },
};
