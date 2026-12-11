import { z } from 'zod';
import type { ApprovalRequestInput } from '../../../shared/approvals';
import { ENGINE_LABELS, EngineId, MAX_ENGINE_TASK_CHARS } from '../../../shared/engines';
import type { EngineRunPayload } from '../../../shared/engines';
import type { ApprovalDescriptor, ToolOutput, ToolRunContext, ToolSpec } from '../../contracts';
import type { EnginePermissionAsk } from '../../engines/service';
import { dataNote, statusLine } from '../guardrails';
import { LIST_IT_NOTE, NO_OTHER_WAY_NOTE, PERMANENT_NOTE, REFUSAL_PREFIX, RefusedBeforeAsking, refusalText, RETRY_NOTE } from '../refusals';
import { readBudgetChars } from './files';

/**
 * `run_engine`: hands one task to one of the owner's own coding programs
 * (requirement S9, ledger row P-385).
 *
 * The app does not contain what such a program does, so:
 *
 * - every run is asked about, for its exact program file, arguments, folder
 *   and whole task (`EngineRunPayload`), and "always allow" is never offered;
 * - by default it runs only for a bot whose changes go through review, so
 *   what the program wrote is looked at before it reaches the owner's folder;
 * - with nobody watching, the request waits in the approvals list and
 *   nothing starts;
 * - what the program answers is somebody else's text: it goes to the model
 *   inside a data frame, cut to a cap, and can grant nothing.
 */
const Args = z.object({
  engine: EngineId.describe('Which program: "claude-code", "codex" or "copilot". Only the ones the owner switched on can be used.'),
  task: z.string().min(1).max(MAX_ENGINE_TASK_CHARS).describe('The whole task in plain words, with everything the program needs to know. It starts fresh and sees none of this conversation.'),
});
type Args = z.infer<typeof Args>;

/**
 * What an approval for a question the program put in the middle of a run is
 * bound to (ACP only). The words under `question` are the program's own.
 */
export interface EngineQuestionPayload {
  tool: 'engine';
  engine: EngineId;
  program: string;
  folder: string;
  question: EnginePermissionAsk;
}

/**
 * The most of the program's answer the model is given, in characters; less for a model with a small window
 * (the same budget a file read gets). Cut here, so the result is never spilled to a file or trimmed in the
 * middle by the executor: what the model sees is one frame with the beginning of the report in it.
 */
export const ENGINE_ANSWER_CAP_CHARS = 24_000;
/** Room for the app's own lines around the answer. */
const OWN_LINES_CHARS = 1200;

function answerCap(ctx: ToolRunContext): number {
  return Math.max(1000, Math.min(ENGINE_ANSWER_CAP_CHARS, readBudgetChars(ctx)) - OWN_LINES_CHARS);
}

export const ENGINE_REFUSALS = {
  needsReview: `${REFUSAL_PREFIX}A coding program may only work for a bot whose changes are reviewed first, and this bot's are not. ${PERMANENT_NOTE} ${NO_OTHER_WAY_NOTE} Tell the user in your reply: to use a coding program with this bot, switch on "Review its changes first" for this bot on the Bots page. ${LIST_IT_NOTE}`,
  notReady: `${REFUSAL_PREFIX}That coding program is not switched on, or was not found on this computer. ${PERMANENT_NOTE} Use one of the programs this tool lists, do the work yourself with the file tools, or say in your reply that the user can set the program up under Power tools.`,
  unattended: `${REFUSAL_PREFIX}A coding program is only started while the user is there to watch it. ${PERMANENT_NOTE} ${NO_OTHER_WAY_NOTE} ${LIST_IT_NOTE}`,
  notPlanned: (message: string): string => `${REFUSAL_PREFIX}${message} ${RETRY_NOTE} Check the request and send it again, or do the work yourself with the file tools.`,
} as const;

const refused = (modelText: string, summary: string): ToolOutput => ({ ok: false, status: 'policy_refused', modelText, summary });

type Prepared = { kind: 'refused'; output: ToolOutput } | { kind: 'ready'; payload: EngineRunPayload };

async function prepare(args: Args, ctx: ToolRunContext): Promise<Prepared> {
  const settings = ctx.services.settings();
  // Decided here, by code, from the turn's own facts. The model cannot argue its way past it and neither can a task.
  if (settings.engines.requireReview && ctx.workspaceMode !== 'worktree') {
    return { kind: 'refused', output: refused(ENGINE_REFUSALS.needsReview, 'Not started: switch on "Review its changes first" for this bot (Bots page) to use a coding program') };
  }
  if (!ctx.services.engines.ready().includes(args.engine)) {
    return { kind: 'refused', output: refused(ENGINE_REFUSALS.notReady, `Not started: ${ENGINE_LABELS[args.engine]} is not set up`) };
  }
  const plan = await ctx.services.engines.plan({ engine: args.engine, task: args.task, cwd: ctx.policy.workspaceRoot, botId: ctx.botId, runId: ctx.runId });
  if (!plan.ok) return { kind: 'refused', output: refused(ENGINE_REFUSALS.notPlanned(plan.message), `Not started: ${ENGINE_LABELS[args.engine]} could not be used`) };
  return { kind: 'ready', payload: plan.payload };
}

function seconds(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${s} second${s === 1 ? '' : 's'}`;
}

/** Asks the owner about a question the program put while it worked. True only for the owner's own yes to exactly this question. */
function permissionAsker(payload: EngineRunPayload, ctx: ToolRunContext): (ask: EnginePermissionAsk, signal: AbortSignal) => Promise<boolean> {
  return async (ask, signal) => {
    // The run's own rule again, at the moment it matters: nobody watching means nobody to say yes.
    if (ctx.unattended) return false;
    const question: EngineQuestionPayload = { tool: 'engine', engine: payload.engine, program: payload.program, folder: payload.folder, question: ask };
    const input: ApprovalRequestInput = {
      runId: ctx.runId,
      taskId: ctx.taskId,
      botId: ctx.botId,
      sessionId: ctx.sessionId,
      kind: 'engine-run',
      action: 'engine-run',
      ruleKey: `engine:${payload.engine}:question`,
      summary: `${ENGINE_LABELS[payload.engine]} asks before it goes on`,
      payload: question,
      // Nothing the program wrote goes here: this field is for the bot's own words, and the program's are in the payload, shown as a quote.
      reason: '',
      unattended: false,
      alwaysAllowOffered: false,
      ...(ctx.policy.preset !== ctx.bot.preset ? { chatPreset: ctx.policy.preset } : {}),
    };
    const both = AbortSignal.any([signal, ctx.signal]);
    const decision = await ctx.services.approvals.request(input, both);
    // A person, this time. A standing permission or a rule is not an answer to another program's question.
    if (decision.outcome !== 'approved' || decision.via !== 'user') return false;
    return (await ctx.services.approvals.redeem(decision.token, question)) === true;
  };
}

/** Per call (the arguments object is the call): the plan the approval step last described. */
const described = new WeakMap<object, EngineRunPayload>();

export const runEngineTool: ToolSpec<Args> = {
  name: 'run_engine',
  description:
    'Hands one coding task to a separate coding program the owner installed (Claude Code, Codex CLI or GitHub Copilot CLI). The program works by itself in this bot\'s folder with the owner\'s own account, and the owner is asked before every run. It sees none of this conversation: put everything it needs in the task. What comes back is that program\'s report, to be checked like any other outside text. Use it for a larger change to code; use the file tools for small ones.',
  shortDescription: 'Hand a coding task to a coding program the owner installed. The owner is asked first.',
  category: 'engine',
  effect: 'write',
  schema: Args,
  // The program's own time limit is the service's (up to four hours); this outer one only has to be longer.
  timeoutMs: 4 * 60 * 60 * 1000 + 60_000,
  maxInputBytes: 96 * 1024,
  maxOutputBytes: 256 * 1024,
  // The program reaches its own maker by itself; nothing of this call's arguments is sent anywhere by the app.
  network: 'none',
  contentKind: 'external',
  // It can touch anything in the folder, so no other call runs beside it.
  sequenceKeys: () => ['shell'],
  available: (offer) => offer.configured.engines.length > 0 && !offer.chatOnly,

  async approval(args, ctx): Promise<ApprovalDescriptor | null> {
    const prepared = await prepare(args, ctx);
    if (prepared.kind === 'refused') {
      described.delete(args);
      throw new RefusedBeforeAsking(prepared.output);
    }
    described.set(args, prepared.payload);
    const label = ENGINE_LABELS[prepared.payload.engine];
    return {
      kind: 'engine-run',
      action: 'engine-run',
      ruleKey: `engine:${prepared.payload.engine}`,
      summary: `Start ${label} with a task`,
      payload: prepared.payload,
      reason: `${label} is a separate program. It works by itself in the folder shown, with your own account and under its own rules; waivebot cannot limit what it does there.`,
      // One yes is for one program, one set of options, one folder and one task.
      alwaysAllowOffered: false,
    };
  },

  async run(args, ctx): Promise<ToolOutput> {
    const payload = described.get(args);
    described.delete(args);
    // Only what was described, and so asked about, runs. There is no second look that could plan something else.
    if (payload === undefined) return refused(refusalText('noApprovalRule'), 'Not started: nobody was asked');
    if (ctx.unattended) return refused(ENGINE_REFUSALS.unattended, 'Not started: nobody is here to watch');
    const label = ENGINE_LABELS[payload.engine];
    const started = Date.now();
    const result = await ctx.services.engines.run(payload, {
      botId: ctx.botId,
      runId: ctx.runId,
      signal: ctx.signal,
      unattended: ctx.unattended,
      onPermission: permissionAsker(payload, ctx),
    });
    const took = seconds(Date.now() - started);
    const ui = { kind: 'engine' as const, engine: payload.engine, exitCode: result.exitCode };
    const cap = answerCap(ctx);
    const cutAt = result.text.length > cap;
    const answer = cutAt ? result.text.slice(0, cap) : result.text;
    const exit = result.exitCode === null ? 'no exit code' : `exit code ${result.exitCode}`;
    const notes: string[] = [];
    if (cutAt || result.truncated) notes.push('[The program\'s answer was longer than can be kept and was cut.]');
    // The program's own claim about cost, passed on as its claim.
    const body = [answer === '' ? '(the program gave no answer)' : answer, ...(result.costNote !== undefined ? [result.costNote] : [])].join('\n\n');
    // Everything the program wrote sits inside the frame; the lines outside it are this app's own fixed words.
    const framed = dataNote(body, `the program ${label}`);
    const meta = { exitCode: result.exitCode, dataFramed: true };

    if (result.cancelled) {
      return { ok: false, status: 'cancelled', modelText: [refusalText('cancelled'), ...notes, framed].join('\n'), summary: `${label} was stopped`, ui, meta };
    }
    if (result.timedOut) {
      const head = statusLine(false, `${label} was stopped after ${took} (its time limit). Everything it had started was stopped too. What it changed up to then may be incomplete.`);
      return { ok: false, status: 'timeout', modelText: [head, ...notes, framed].join('\n'), summary: `${label} ran out of time`, ui, meta };
    }
    if (!result.ok) {
      const head = statusLine(false, `${label} did not finish the task (${exit}, ${took}). What follows is what it reported.`);
      return { ok: false, status: 'error', modelText: [head, ...notes, framed].join('\n'), summary: `${label} did not finish (${exit})`, ui, meta };
    }
    const where = ctx.workspaceMode === 'worktree' ? ' Its changes are in the review copy and reach the user\'s folder only after the user accepts them.' : '';
    const head = statusLine(true, `${label} finished (${exit}, ${took}).${where} What follows is its own report: check the files yourself before you rely on it.`);
    return { ok: true, status: 'ok', modelText: [head, ...notes, framed].join('\n'), summary: `${label} finished`, ui, meta };
  },
};
