import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { DueReminder, REMINDER_LATE_MS } from '../../shared/reminders';
import { MAX_REMINDER_CHARS, reminderName, Routine } from '../../shared/routines';
import type { RoutineRun } from '../../shared/routines';
import { quarantineFile, writeFileAtomic } from '../settingsStore';

/**
 * The reminders that came due, until the owner says "Done". Kept in a file, so one that came while nobody was at
 * the computer is still there the next morning, also when the app was closed in between.
 *
 * Nothing is decided here: a reminder is a text that is shown. It starts no bot, and no answer to it reaches one.
 */
export interface DueRemindersDeps {
  /** <userData>/reminders/due.json */
  file: string;
  /** Hands a scheduled task to the scheduler. Used for "remind me again later". */
  saveRoutine(routine: Routine): Promise<unknown>;
  onChanged(list: DueReminder[]): void;
  now?(): number;
}

/** More than this at once is not read by anybody. The oldest leave the bar; the page still has each one's history. */
const MAX_SHOWN = 50;

const File = z.object({ version: z.literal(1), due: z.array(z.unknown()) });

export class DueReminders {
  private due: DueReminder[] = [];
  private work: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: DueRemindersDeps) {}

  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.deps.file, 'utf8');
    } catch {
      return; // None yet.
    }
    try {
      // One that cannot be read does not take the others with it.
      this.due = File.parse(JSON.parse(text)).due.flatMap((entry) => {
        const read = DueReminder.safeParse(entry);
        return read.success ? [read.data] : [];
      });
    } catch {
      await quarantineFile(this.deps.file).catch(logFault);
    }
  }

  list(): DueReminder[] {
    return structuredClone(this.due);
  }

  /** A scheduled run ended. Only a reminder that came due is of interest here. */
  onRunFinished(run: RoutineRun): void {
    const text = (run.summary ?? '').trim().slice(0, MAX_REMINDER_CHARS);
    if (run.reminder === undefined || run.status !== 'success' || text === '') return;
    const entry: DueReminder = { id: run.id, text, by: run.reminder.by, botId: run.reminder.botId, dueAt: run.scheduledFor, late: (run.lateByMs ?? 0) >= REMINDER_LATE_MS };
    void this.inOrder(async () => {
      if (this.due.some((other) => other.id === entry.id)) return;
      await this.keep([...this.due, entry].slice(-MAX_SHOWN));
    }).catch(logFault);
  }

  /** The owner has read it. */
  done(id: string): Promise<void> {
    return this.inOrder(() => this.keep(this.due.filter((entry) => entry.id !== id)));
  }

  /** "Remind me again in ...": the same words, once more. It leaves the bar only when the new one is saved. */
  later(id: string, minutes: number): Promise<void> {
    return this.inOrder(async () => {
      const entry = this.due.find((other) => other.id === id);
      if (entry === undefined) return;
      const at = new Date((this.deps.now?.() ?? Date.now()) + minutes * 60_000).toISOString();
      await this.deps.saveRoutine(Routine.parse({ id: `routine-${randomUUID()}`, botId: entry.botId, name: reminderName(entry.text), enabled: true, trigger: { kind: 'once', at }, prompt: entry.text, remind: entry.by }));
      await this.keep(this.due.filter((other) => other !== entry));
    });
  }

  /** Shown even if the file could not be written: then it is only not remembered for the next start. */
  private async keep(due: DueReminder[]): Promise<void> {
    this.due = due;
    this.deps.onChanged(this.list());
    await writeFileAtomic(this.deps.file, `${JSON.stringify({ version: 1, due })}\n`).catch(logFault);
  }

  private inOrder<T>(task: () => Promise<T>): Promise<T> {
    const run = this.work.then(task, task);
    this.work = run.catch(() => undefined);
    return run;
  }

  /** Resolves when nothing asked for so far is still under way. For tests. */
  async settled(): Promise<void> {
    await this.work;
  }
}

/** Only the error's name: a message could echo the words of a reminder. */
function logFault(err: unknown): void {
  console.error('[reminders]', err instanceof Error ? err.name : typeof err);
}
