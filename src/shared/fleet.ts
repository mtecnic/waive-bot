import { z } from 'zod';
import { BotId, ID_PATTERN, OpaqueId, SessionId } from './ids';
import { MIN_ROUTINE_PROMPT_CHARS } from './routines';
import type { RunSummary } from './runs';

/**
 * Contract for the team board: background tasks one bot runs for the owner
 * or for another bot, the inbox their results wait in, and group chats.
 *
 * A result is delivered into a conversation only between steps, never into
 * the middle of one, and it is text another bot wrote: it is shown to the
 * receiving bot as data and gives it no permission it did not have.
 */
export type FleetTaskState = 'queued' | 'running' | 'waiting-approval' | 'done' | 'failed' | 'stopped';

export interface FleetTask {
  id: string;
  /** The bot that handed the work over; absent when the owner started it. */
  fromBotId?: string;
  toBotId: string;
  title: string;
  prompt: string;
  state: FleetTaskState;
  /** ISO 8601. */
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** The task's own conversation. */
  sessionId: string;
  /** The conversation the result goes back to. */
  origin?: { sessionId: string; botId: string };
  summary?: string;
  /** The result was handed to the conversation that asked. */
  delivered: boolean;
  /**
   * The task ended with something left undone because it needed the owner's yes and nobody was there to
   * give it. The request waits on the Approvals page; the task has to be run again after it is answered.
   */
  needsOk?: boolean;
  /** The owner ran a job again that a bot had handed out: its result goes to that bot like the first one's. */
  again?: boolean;
  /** The task holds words that are not the owner's, such as a file: its run starts as one that has read such words (learned trust). */
  othersWords?: boolean;
}

/**
 * What the app does by itself with a result that came back. `due`: the bot that handed the job out gets a turn
 * of its own for it soon. `started`: that turn has been started; it is never started twice. `held`: it is not
 * started, and the result waits for the owner's next message. Absent: never anything but waiting.
 */
export type CarryOnMark = 'due' | 'started' | 'held';

export interface FleetInboxItem {
  id: string;
  taskId: string;
  toSessionId: string;
  fromBotId: string;
  fromBotName: string;
  title: string;
  text: string;
  ok: boolean;
  /** See `FleetTask.needsOk`. */
  needsOk?: boolean;
  carryOn?: CarryOnMark;
  /** ISO 8601. */
  createdAt: string;
}

export const FleetTaskRequest = z.object({
  toBotId: BotId,
  title: z.string().trim().min(1).max(120),
  /** The whole task: the bot that takes it knows nothing else. */
  prompt: z.string().min(MIN_ROUTINE_PROMPT_CHARS).max(20_000),
  originSessionId: SessionId.optional(),
  /** See `FleetTask.othersWords`. It can only make a run stricter, so whoever asks may say it. */
  othersWords: z.boolean().optional(),
});
export type FleetTaskRequest = z.infer<typeof FleetTaskRequest>;

/** The request that starts a task once more, exactly as it was given: same bot, same words, the result back to the same conversation. */
export function againRequest(task: Pick<FleetTask, 'toBotId' | 'title' | 'prompt' | 'origin' | 'othersWords'>): FleetTaskRequest {
  return {
    toBotId: task.toBotId,
    title: task.title,
    prompt: task.prompt,
    ...(task.origin !== undefined && task.origin.sessionId !== '' ? { originSessionId: task.origin.sessionId } : {}),
    ...(task.othersWords === true ? { othersWords: true } : {}),
  };
}

export const GROUP_MIN_MEMBERS = 2;
export const GROUP_MAX_MEMBERS = 6;

export const GroupChat = z.object({
  id: z.string().regex(ID_PATTERN),
  name: z.string().trim().min(1).max(80),
  members: z
    .array(BotId)
    .min(GROUP_MIN_MEMBERS)
    .max(GROUP_MAX_MEMBERS)
    .refine((members) => new Set(members).size === members.length, 'A bot can be in a group only once.'),
  /** ISO 8601. */
  createdAt: z.string().max(64),
});
export type GroupChat = z.infer<typeof GroupChat>;

export type FinishedRun = RunSummary & {
  /** ISO 8601. */
  endedAt: string;
  outcome: 'done' | 'stopped' | 'failed';
};

export interface FleetBotCard {
  botId: string;
  name: string;
  state: 'working' | 'waiting' | 'idle';
  runs: RunSummary[];
  today: { tokens: number; cost?: number };
  lastActivityAt?: string;
}

export interface FleetBoard {
  bots: FleetBotCard[];
  tasks: FleetTask[];
  inbox: FleetInboxItem[];
  recent: FinishedRun[];
}

export const FleetTaskIdReq = z.object({ id: OpaqueId });

export type FleetStartResult = { ok: true; task: FleetTask } | { ok: false; message: string };

export function emptyBoard(): FleetBoard {
  return { bots: [], tasks: [], inbox: [], recent: [] };
}
