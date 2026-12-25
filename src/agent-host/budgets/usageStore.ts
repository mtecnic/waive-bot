import { appendFile, chmod, mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { UsageEvent } from '../../shared/budgets';

export interface UsageStore {
  /** Appends one line to usage/usage-YYYY-MM.jsonl. */
  append(e: UsageEvent): Promise<void>;
  /** Every event on or after local midnight of `day` (YYYY-MM-DD), oldest first. Torn lines are skipped. */
  readSince(day: string): Promise<UsageEvent[]>;
  flush(): Promise<void>;
}

/** YYYY-MM-DD in local time. The day boundary of every budget is the owner's own midnight. */
export function localDay(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The local day an event belongs to; an unreadable time belongs to no day. */
export function dayOfEvent(at: string): string | null {
  const time = new Date(at);
  return Number.isNaN(time.getTime()) ? null : localDay(time);
}

const count = z.number().finite().min(0);

/**
 * One stored line. Counts and names only: there is no field a key, a
 * header or a prompt could be written into.
 */
const StoredEvent = z.object({
  at: z.string().min(1).max(40),
  runId: z.string().max(200),
  taskId: z.string().min(1).max(200),
  botId: z.string().min(1).max(200),
  sessionId: z.string().max(200),
  // 'memory' came with finding memory by meaning. A build from before that skips such a line, as it does any it cannot read.
  role: z.enum(['main', 'planner', 'fast', 'vision', 'memory']),
  provider: z.string().max(200),
  model: z.string().max(400),
  input: count,
  cachedInput: count.optional(),
  output: count,
  reasoning: count.optional(),
  durationMs: count,
  outcome: z.enum(['stop', 'length', 'tool-calls', 'content-filter', 'aborted', 'error']),
  costUsd: count.optional(),
});

const FILE = /^usage-(\d{4})-(\d{2})\.jsonl$/;

/** Only the fields of the contract are written, in a fixed order, so a caller's extra property never reaches disk. */
function toLine(e: UsageEvent): string {
  const stored: UsageEvent = {
    at: e.at,
    runId: e.runId,
    taskId: e.taskId,
    botId: e.botId,
    sessionId: e.sessionId,
    role: e.role,
    provider: e.provider,
    model: e.model,
    input: e.input,
    ...(e.cachedInput !== undefined ? { cachedInput: e.cachedInput } : {}),
    output: e.output,
    ...(e.reasoning !== undefined ? { reasoning: e.reasoning } : {}),
    durationMs: e.durationMs,
    outcome: e.outcome,
    ...(e.costUsd !== undefined ? { costUsd: e.costUsd } : {}),
  };
  return `${JSON.stringify(stored)}\n`;
}

/**
 * Append-only usage log, one file per local month. Nothing is ever rewritten:
 * totals are rebuilt from these lines at start, so a figure on screen can
 * always be traced back to the calls that made it.
 *
 * Appends and reads share one queue, so a read started first never sees a
 * line appended after it (the meter relies on that to count nothing twice).
 */
export function createUsageStore(dir: string): UsageStore {
  let queue: Promise<unknown> = Promise.resolve();
  let dirReady = false;
  const tightened = new Set<string>();

  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  return {
    append(e) {
      return enqueue(async () => {
        if (!dirReady) {
          await mkdir(dir, { recursive: true, mode: 0o700 });
          dirReady = true;
        }
        const day = dayOfEvent(e.at) ?? localDay(new Date());
        const file = join(dir, `usage-${day.slice(0, 7)}.jsonl`);
        await appendFile(file, toLine(e), { encoding: 'utf8', mode: 0o600 });
        if (!tightened.has(file)) {
          tightened.add(file);
          // The mode above only applies when the file is created; an older file is tightened once.
          await chmod(file, 0o600).catch(() => undefined);
        }
      });
    },

    readSince(day) {
      return enqueue(async () => {
        let names: string[];
        try {
          names = await readdir(dir);
        } catch {
          return [];
        }
        const month = day.slice(0, 7);
        const files = names.filter((name) => {
          const match = FILE.exec(name);
          return match !== null && `${match[1]}-${match[2]}` >= month;
        });
        files.sort();
        const events: UsageEvent[] = [];
        for (const name of files) {
          let text: string;
          try {
            text = await readFile(join(dir, name), 'utf8');
          } catch {
            continue;
          }
          for (const line of text.split('\n')) {
            if (line.trim() === '') continue;
            let raw: unknown;
            try {
              raw = JSON.parse(line);
            } catch {
              // A line cut short by a crash: the calls before and after it still count.
              continue;
            }
            const parsed = StoredEvent.safeParse(raw);
            if (!parsed.success) continue;
            const eventDay = dayOfEvent(parsed.data.at);
            if (eventDay === null || eventDay < day) continue;
            const { cachedInput, reasoning, costUsd, ...rest } = parsed.data;
            events.push({
              ...rest,
              ...(cachedInput !== undefined ? { cachedInput } : {}),
              ...(reasoning !== undefined ? { reasoning } : {}),
              ...(costUsd !== undefined ? { costUsd } : {}),
            });
          }
        }
        // Stable sort: lines with the same time keep the order they were written in.
        return events
          .map((event, index) => ({ event, index }))
          .sort((a, b) => (a.event.at < b.event.at ? -1 : a.event.at > b.event.at ? 1 : a.index - b.index))
          .map((entry) => entry.event);
      });
    },

    flush: () => enqueue(() => Promise.resolve()),
  };
}
