import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { FlowDefinition } from '../../shared/flows';
import type { FlowRun } from '../../shared/flows';
import type { Log } from '../contracts';
import { writeFileAtomic } from '../workspace/revisions';

/**
 * A run's progress on disk: one file per run under `flows/runs`, replaced in
 * one step after every change, so a run that was cut off by quitting can be
 * listed and carried on. The file carries a layout version; a file from a
 * newer version of the app is left exactly as it is and not shown.
 *
 * What is stored: the flow as it was when the run began, each step's state
 * and result, each item of a fan-out with its own state, and for a goal
 * loop the state of its repeated-call detector. No key or token is ever in
 * it: a run holds none.
 */
export const FLOW_RUN_STORE_VERSION = 1;

/** How the run last came to rest. Kept beside the state the page shows, which has fewer words. */
export type FlowEndKind = 'finished' | 'failed' | 'stopped' | 'budget' | 'waiting' | 'interrupted';

export interface StoredItem {
  item: string;
  status: 'todo' | 'done' | 'failed' | 'waiting';
  output?: string;
  message?: string;
  /** Why it is being done again after a failed check. */
  retry?: string;
}

export interface StoredStep {
  output?: string;
  items?: StoredItem[];
  /** Times a `verify` step has sent its step back. */
  attempts?: number;
  /** The repeated-call detector's state, handed from turn to turn. */
  guard?: unknown;
  idle?: number;
  loopStatus?: string;
  /** A failed check the run was told to carry on past: not run again when the run is resumed. */
  settled?: boolean;
  /** Why the step is being done again after a failed check. */
  retry?: string;
}

export interface StoredRun {
  version: typeof FLOW_RUN_STORE_VERSION;
  run: FlowRun;
  /** One id for everything the run spends, so the meter adds it up as one task. */
  taskId: string;
  ended?: FlowEndKind;
  /** Which limit stopped it, when one did. */
  limit?: string;
  /** Time the run has spent running, over every start and resume. */
  activeMs: number;
  data: Record<string, StoredStep>;
}

export const RUN_ID_PATTERN = /^[a-z0-9]{8,32}$/;

const Item = z.object({
  item: z.string().max(4000),
  status: z.enum(['todo', 'done', 'failed', 'waiting']),
  output: z.string().optional(),
  message: z.string().optional(),
  retry: z.string().optional(),
});
const Step = z.object({
  output: z.string().optional(),
  items: z.array(Item).max(1024).optional(),
  attempts: z.number().int().min(0).max(10).optional(),
  guard: z.unknown().optional(),
  idle: z.number().int().min(0).max(1000).optional(),
  loopStatus: z.string().optional(),
  settled: z.boolean().optional(),
  retry: z.string().optional(),
});
const StepState = z.object({
  stepId: z.string(),
  kind: z.enum(['ask', 'each', 'verify', 'until', 'report']),
  status: z.enum(['waiting', 'running', 'passed', 'failed', 'skipped', 'stopped']),
  agentRuns: z.number().int().min(0),
  items: z.object({ total: z.number().int().min(0), done: z.number().int().min(0), failed: z.number().int().min(0) }).optional(),
  turns: z.number().int().min(0).optional(),
  preview: z.string().optional(),
  message: z.string().optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
});
const Stored = z.object({
  version: z.literal(FLOW_RUN_STORE_VERSION),
  run: z.object({
    runId: z.string().regex(RUN_ID_PATTERN),
    flowId: z.string(),
    flowName: z.string(),
    state: z.enum(['running', 'paused', 'interrupted', 'budget', 'finished', 'failed', 'stopped']),
    startedAt: z.string(),
    updatedAt: z.string(),
    agentRuns: z.number().int().min(0),
    maxAgentRuns: z.number().int().min(1),
    message: z.string().optional(),
    definition: FlowDefinition,
    input: z.string().optional(),
    steps: z.array(StepState).max(50),
    tokens: z.number().min(0),
    costUsd: z.number().min(0).optional(),
    report: z.string().optional(),
    resumable: z.boolean(),
  }),
  taskId: z.string().min(1).max(128),
  ended: z.enum(['finished', 'failed', 'stopped', 'budget', 'waiting', 'interrupted']).optional(),
  limit: z.string().optional(),
  activeMs: z.number().min(0),
  data: z.record(z.string(), Step),
});

/** Reads one stored run. Null for anything that is not a run this version understands. */
export function parseStoredRun(text: string): StoredRun | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = Stored.safeParse(raw);
  // zod leaves optional keys out when they are absent, which is the shape StoredRun has.
  return parsed.success ? (parsed.data as StoredRun) : null;
}

export interface FlowRunStore {
  /** Queued behind earlier saves of the same run, so the file always ends as the newest state. */
  save(run: StoredRun): Promise<void>;
  load(runId: string): Promise<StoredRun | null>;
  /** Every readable run, in no particular order. */
  list(): Promise<StoredRun[]>;
  /** Removes the oldest runs that have come to rest, keeping `keep` files in all. */
  prune(keep: number, isLive: (runId: string) => boolean): Promise<void>;
  flush(): Promise<void>;
}

export function createFlowRunStore(dir: string, log: Log): FlowRunStore {
  const fileOf = (runId: string): string => join(dir, `${runId}.json`);
  const queues = new Map<string, Promise<void>>();
  let made = false;

  const load = async (runId: string): Promise<StoredRun | null> => {
    if (!RUN_ID_PATTERN.test(runId)) return null;
    try {
      const found = parseStoredRun(await readFile(fileOf(runId), 'utf8'));
      return found !== null && found.run.runId === runId ? found : null;
    } catch {
      return null;
    }
  };

  const list = async (): Promise<StoredRun[]> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return [];
    }
    const out: StoredRun[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const found = await load(name.slice(0, -'.json'.length));
      if (found !== null) out.push(found);
    }
    return out;
  };

  return {
    save(run) {
      const runId = run.run.runId;
      if (!RUN_ID_PATTERN.test(runId)) return Promise.resolve();
      // The text is taken now: what is written is the state at the moment of the change, not a later one.
      const text = JSON.stringify(run);
      const next = (queues.get(runId) ?? Promise.resolve()).then(async () => {
        try {
          if (!made) {
            await mkdir(dir, { recursive: true });
            made = true;
          }
          await writeFileAtomic(fileOf(runId), text);
        } catch (err) {
          log('a workflow run could not be saved', err);
        }
      });
      queues.set(runId, next);
      void next.then(() => {
        if (queues.get(runId) === next) queues.delete(runId);
      });
      return next;
    },
    load,
    list,
    async prune(keep, isLive) {
      const all = (await list()).sort((a, b) => (a.run.startedAt < b.run.startedAt ? 1 : a.run.startedAt > b.run.startedAt ? -1 : 0));
      for (const old of all.slice(Math.max(0, keep))) {
        if (isLive(old.run.runId)) continue;
        await rm(fileOf(old.run.runId), { force: true }).catch((err: unknown) => log('an old workflow run could not be removed', err));
      }
    },
    async flush() {
      await Promise.all([...queues.values()]);
    },
  };
}
