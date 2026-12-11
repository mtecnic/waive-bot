import { z } from 'zod';
import type { FleetTask } from '../../../shared/fleet';
import type { ToolSpec } from '../../contracts';
import { statusLine } from '../guardrails';
import { taskToolsOffered } from './handOff';

/** The longest one call waits. Long enough to be worth a step, short enough that the bot comes back to its other work. */
const MAX_WAIT_SECONDS = 120;

const Args = z.object({
  wait_seconds: z
    .number()
    .int()
    .min(0)
    .max(MAX_WAIT_SECONDS)
    .optional()
    .describe(`Wait up to this many seconds (at most ${MAX_WAIT_SECONDS}) for one of the open tasks to finish before answering. Leave out to answer at once.`),
});
type Args = z.infer<typeof Args>;

/** How many tasks one answer lists; the newest are the ones a bot is asking about. */
const MAX_LISTED = 20;

const STATE_WORDS: Record<FleetTask['state'], string> = {
  queued: 'waiting for its turn',
  running: 'running',
  'waiting-approval': 'waiting for the owner to approve something',
  done: 'finished',
  failed: 'did not finish',
  stopped: 'stopped',
};

const oneLine = (text: string, max: number): string => text.replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * The tasks this conversation handed over, and how each is getting on.
 *
 * It lists states only. A finished task's result is not repeated here: it
 * reaches the conversation once, through the app's delivery between steps,
 * where it is framed as another bot's text. Titles are this bot's own words
 * from its own earlier call, cut to one line.
 */
export const checkTasksTool: ToolSpec<Args> = {
  name: 'check_tasks',
  description:
    'See how the tasks you handed to other bots from this conversation are getting on: waiting, running, finished or stopped. With wait_seconds it first waits for one of the open tasks to finish, which is how to wait for a result you need before you can go on. It does not return the results itself; a finished task\'s result is delivered to this conversation by the app right after this call.',
  shortDescription: 'List the tasks you handed over and their states.',
  category: 'fleet-task',
  effect: 'read',
  // Looking at the list is not progress on the work itself.
  bookkeeping: true,
  schema: Args,
  // Covers the longest wait, with room to answer.
  timeoutMs: (MAX_WAIT_SECONDS + 15) * 1000,
  maxInputBytes: 1024,
  maxOutputBytes: 8192,
  network: 'none',
  available: taskToolsOffered,

  async run(args, ctx) {
    const wait = args.wait_seconds ?? 0;
    // Waiting ends as soon as one of this conversation's tasks ends; its result is then handed over by the
    // app at the top of the next step, the one place a result may enter a conversation.
    if (wait > 0) await ctx.services.fleet.waitForTask({ sessionId: ctx.sessionId, botId: ctx.botId }, wait * 1000, ctx.signal);
    // Only this conversation's own tasks: one bot cannot read what another conversation started.
    const mine = ctx.services.fleet
      .tasks()
      .filter((task) => task.origin?.sessionId === ctx.sessionId && task.fromBotId === ctx.botId)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    if (mine.length === 0) {
      return { ok: true, modelText: `${statusLine(true, 'no tasks have been handed over from this conversation')}`, summary: 'No tasks handed over' };
    }
    const shown = mine.slice(0, MAX_LISTED);
    const lines = shown.map((task) => {
      const result = task.state === 'done' || task.state === 'failed' || task.state === 'stopped' ? (task.delivered ? '; its result was delivered to this conversation' : '; its result will be delivered here by the app') : '';
      return `- ${task.id} to ${task.toBotId}: ${STATE_WORDS[task.state]}${result}. "${oneLine(task.title, 120)}"`;
    });
    const open = mine.filter((task) => task.state === 'queued' || task.state === 'running' || task.state === 'waiting-approval').length;
    return {
      ok: true,
      modelText: [statusLine(true, `${mine.length} task${mine.length === 1 ? '' : 's'} handed over, ${open} still open`), ...lines, ...(mine.length > shown.length ? [`(${mine.length - shown.length} older ones are not listed.)`] : [])].join('\n'),
      summary: `${mine.length} task${mine.length === 1 ? '' : 's'}, ${open} still open`,
    };
  },
};
