import { z } from 'zod';
import { BotId, OpaqueId } from './ids';
import { stricterLevel } from './sandbox';
import type { PermissionPreset } from './sandbox';

/**
 * Contract for goals: one bot, marked as the lead, is given a goal by the
 * owner, splits it into tasks, hands the tasks to other bots (or to copies
 * of itself), and writes the final answer from what comes back.
 *
 * A goal is the lead's own conversation plus a tree of tasks. Every task is
 * an ordinary helper run of the bot it was given to, with a conversation of
 * its own. Nothing here is a second way of running a model: the lead and
 * every task go through the same loop, budgets, approvals and audit log as
 * any other work.
 */
export type GoalState = 'queued' | 'running' | 'done' | 'failed' | 'stopped' | 'interrupted';

export type GoalTaskState = 'queued' | 'running' | 'waiting-approval' | 'done' | 'failed' | 'stopped' | 'interrupted';

export interface GoalCost {
  /** Input plus output tokens of every model call made for it so far. */
  tokens: number;
  /** How many model calls were made for it so far. */
  calls: number;
  /** Sum over the calls whose price was known; absent when none was. */
  costUsd?: number;
  /** False as soon as one call had no known price: the money figure is then a lower bound. */
  costKnown: boolean;
}

export interface GoalTask {
  id: string;
  /** The task whose bot handed this one out; absent for a task the lead handed out. */
  parentTaskId?: string;
  /** 1 for a task the lead handed out, 2 for a task one of those handed on. */
  depth: number;
  title: string;
  /** The whole task text: the bot that takes it sees nothing else. */
  prompt: string;
  /** The bot that does the task. */
  botId: string;
  botName: string;
  /** True when no bot was named for the task and it went to a copy of the bot that handed it out. */
  copy: boolean;
  state: GoalTaskState;
  /** ISO 8601. */
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** The task's own conversation, where its whole transcript can be read. */
  sessionId: string;
  /** A short account of the result, or of why there is none. */
  summary?: string;
  /** The file holding the whole report, in the scratch folder of the bot that handed the task out. */
  reportPath?: string;
  cost: GoalCost;
  /**
   * The task read material from outside (web pages, mail, an add-on's
   * answers, another helper that did). Its report is then untrusted content
   * to whoever receives it.
   */
  readUntrusted: boolean;
  /** What this task was not given although its bot normally has it, in plain words. Empty when nothing was taken away. */
  narrowed: string[];
  /** Set on a task that is `interrupted` because the owner chose "Pause all bots", not because the app closed. */
  heldByPause?: true;
}

export interface Goal {
  id: string;
  title: string;
  /** The owner's goal, in their words. */
  prompt: string;
  leadBotId: string;
  leadBotName: string;
  state: GoalState;
  /** The lead is waiting for the owner's answer to a request. Read live, never stored. */
  waitingApproval?: boolean;
  /** ISO 8601. */
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** The lead's own conversation. */
  sessionId: string;
  /** Where the goal was started: the app, or a messaging platform. */
  origin: 'app' | 'discord' | 'telegram' | 'slack';
  tasks: GoalTask[];
  /** The lead's final answer. */
  answer?: string;
  /** Why the goal ended without an answer, or what the owner should know about how it ended. */
  note?: string;
  /** The lead's own model calls. The tasks carry theirs. */
  leadCost: GoalCost;
  /** The lead and every task together. */
  cost: GoalCost;
  /** The limits this goal runs under, as they stood when it started or was last continued. */
  limits: { goalTokens: number; goalMinutes: number; goalSteps: number };
  /**
   * Set on a goal that is `interrupted` because the owner chose "Pause all bots" while it was going, not
   * because the app closed. It is on hold: nothing of it runs, and "Continue the goal" carries it on once the
   * bots are resumed. Cleared when it is continued.
   */
  heldByPause?: true;
}

/** Task states in which work is still going on or waiting its turn. */
export const LIVE_TASK_STATES: ReadonlySet<GoalTaskState> = new Set(['queued', 'running', 'waiting-approval']);
export const LIVE_GOAL_STATES: ReadonlySet<GoalState> = new Set(['queued', 'running']);

export const MIN_GOAL_CHARS = 10;

export const GoalStartRequest = z.object({
  /** The goal, in the owner's words. */
  prompt: z.string().trim().min(MIN_GOAL_CHARS).max(20_000),
  /** A few words to recognise it by. Made from the goal when left out. */
  title: z.string().trim().min(1).max(120).optional(),
});
export type GoalStartRequest = z.infer<typeof GoalStartRequest>;

export const GoalIdReq = z.object({ id: OpaqueId });
export const GoalTaskIdReq = z.object({ id: OpaqueId, taskId: OpaqueId });

export type GoalStartResult = { ok: true; goal: Goal } | { ok: false; message: string };
export type GoalActionResult = { ok: true } | { ok: false; message: string };

/**
 * What a request for the owner's yes carries when it comes from work on a
 * goal. `chain` names every bot whose rights the asking run is held to
 * besides its own: the lead, and any bot between the lead and the asker. A
 * standing answer (an "always", a send rule) lets such a request through
 * only when it would let it through for every bot of the chain as well.
 */
export const DelegatedLabel = z.object({
  goalId: OpaqueId,
  goalTitle: z.string().max(200),
  taskId: OpaqueId.optional(),
  taskTitle: z.string().max(200).optional(),
  chain: z.array(BotId).max(8),
});
export type DelegatedLabel = z.infer<typeof DelegatedLabel>;

/**
 * The owner's limits for goals. Every field has a default, and the whole
 * section is optional in the settings file, so a file written before goals
 * existed is read unchanged. Read it through `delegationOf`.
 */
export const DelegationSettings = z.object({
  /**
   * Tasks that may use a model on this computer or network at the same
   * time. Most local servers answer one request at a time: more than one
   * only makes each of them slower and likelier to time out.
   */
  parallelLocal: z.number().int().min(1).max(8).default(1),
  /** Tasks that may use one online model service at the same time. */
  parallelHosted: z.number().int().min(1).max(16).default(4),
  /** Tokens one task may use. */
  taskTokens: z.number().int().min(1_000).max(1_000_000_000).default(300_000),
  /** Minutes one task may take before it is asked for a report of what it has. */
  taskMinutes: z.number().int().min(1).max(720).default(15),
  /** Model calls one task may make. */
  taskSteps: z.number().int().min(1).max(200).default(20),
  /** Tokens a whole goal may use: the lead and every task together. The app-wide limit per task applies as well. */
  goalTokens: z.number().int().min(1_000).max(1_000_000_000).default(1_500_000),
  /** Minutes a whole goal may take. */
  goalMinutes: z.number().int().min(1).max(1_440).default(120),
  /** Model calls a whole goal may make: the lead's and every task's together. */
  goalSteps: z.number().int().min(1).max(10_000).default(400),
  /** Tasks one goal may hand out in all. */
  maxTasks: z.number().int().min(1).max(64).default(24),
  /** Whether a bot working on a task may hand part of it on. Off: only the lead hands out tasks. */
  tasksMayDelegate: z.boolean().default(false),
});
export type DelegationSettings = z.infer<typeof DelegationSettings>;

export const DEFAULT_DELEGATION: DelegationSettings = DelegationSettings.parse({});

/** A task handed out by a task is as deep as it goes, whatever the settings say. */
export const MAX_TASK_DEPTH = 2;

/** The limits for goals in force: what the owner set, with the defaults for whatever is unset or unreadable. */
export function delegationOf(settings: { delegation?: unknown }): DelegationSettings {
  const parsed = DelegationSettings.safeParse(settings.delegation ?? {});
  return parsed.success ? parsed.data : { ...DEFAULT_DELEGATION };
}

/** The bot marked as the lead. When the file marks several, the first in the list counts. */
export function leadBotOf<B extends { id: string; lead?: boolean | undefined }>(bots: readonly B[]): B | undefined {
  return bots.find((bot) => bot.lead === true);
}

/** The tool a lead hands out tasks with. On the lead's allowlist like any other tool. */
export const DELEGATE_TASKS_TOOL = 'delegate_tasks';

/**
 * A settings change that marks one bot as the lead (or unmarks it). Only one
 * bot is the lead, so marking one unmarks the rest; the lead gets the tool
 * it hands out tasks with, and loses it when it stops being the lead.
 */
export function markLead<B extends { id: string; lead?: boolean | undefined; tools: string[] }>(bots: readonly B[], botId: string, lead: boolean): B[] {
  return bots.map((bot) => {
    const { lead: _was, ...rest } = bot;
    const without = bot.tools.filter((name) => name !== DELEGATE_TASKS_TOOL);
    if (bot.id === botId && lead) return { ...rest, lead: true, tools: [...without, DELEGATE_TASKS_TOOL] } as B;
    // Another bot that was the lead, or this one being unmarked.
    if (bot.lead === true || bot.id === botId) return { ...rest, tools: without } as B;
    return bot;
  });
}

/**
 * The stricter of two levels: read only, then ask for everything, then auto inside its folder, then trusted,
 * then full auto. An unknown one counts as the strictest. Work on a goal runs at the strictest level of the
 * asking bot and every bot above it.
 */
export function stricterPreset(a: PermissionPreset, b: PermissionPreset): PermissionPreset {
  return stricterLevel(a, b);
}

export function emptyCost(): GoalCost {
  return { tokens: 0, calls: 0, costKnown: true };
}
