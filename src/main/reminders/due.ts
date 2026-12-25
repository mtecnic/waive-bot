import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { clip } from '../../shared/plainText';
import { DueReminder } from '../../shared/reminders';
import { MAX_REMINDER_CHARS, reminderName, Routine } from '../../shared/routines';
import type { RoutineRun } from '../../shared/routines';
import { withoutTexts } from '../results/delivery';
import { quarantineFile, readFileIfExists, writeFileAtomic } from '../settingsStore';

/**
 * The reminders that came due, until the owner says "Done". Kept in a file, so one that came while nobody was at
 * the computer is still there the next morning, also when the app was closed in between.
 *
 * Nothing is decided here: a reminder is a text that is shown. It starts no bot, and no answer to it reaches one.
 *
 * After a restore the file has those of the other PC under `held` (backup/clean.ts). They are words out of a file,
 * so they are shown nowhere until the owner has pressed Resume, like everything else that waits for it.
 */
export interface DueRemindersDeps {
  /** <userData>/reminders/due.json */
  file: string;
  /** Hands a scheduled task to the scheduler. Used for "remind me again later". */
  saveRoutine(routine: Routine): Promise<unknown>;
  onChanged(list: DueReminder[]): void;
  /** Whether all bots are paused. Those that are held stay where they are until that ends. */
  paused(): boolean;
  now?(): number;
}

/** More than this at once is not read by anybody. The oldest leave the bar, those a bot wrote first; the page still has each one's history. */
const MAX_SHOWN = 50;
/** How many of those out of a backup are looked at. The file may have been made by hand. */
const MAX_HELD = 1000;

const File = z.object({ version: z.literal(1), due: z.array(z.unknown()), held: z.array(z.unknown()).default([]) });

export class DueReminders {
  private due: DueReminder[] = [];
  private held: DueReminder[] = [];
  private work: Promise<unknown> = Promise.resolve();
  /** What the file holds is not known (another program has it open, say). Until it is, nothing is written over it. */
  private unread = false;

  constructor(private readonly deps: DueRemindersDeps) {}

  async load(): Promise<void> {
    await this.sweep();
    await this.read();
    // Resumed, and closed before they could be put in the bar.
    await this.release();
  }

  /** The bots may have been resumed. */
  onSettingsChanged(): void {
    if (this.canRelease()) void this.inOrder(() => this.release()).catch(logFault);
  }

  private canRelease(): boolean {
    return this.held.length > 0 && !this.deps.paused();
  }

  private async release(): Promise<void> {
    if (!this.canRelease()) return;
    const { held } = this;
    this.held = [];
    // One that came due again since is there with its newest time.
    await this.keep(this.fit([...held.filter((entry) => !this.due.some((newer) => newer.routineId === entry.routineId)), ...this.due]));
  }

  private fit(list: readonly DueReminder[]): DueReminder[] {
    const due = [...list];
    while (due.length > MAX_SHOWN) {
      // The owner's own words are the last to go: a bot that sets many must not push them out.
      const bots = due.findIndex((other) => other.by === 'bot');
      due.splice(Math.max(0, bots), 1);
    }
    return due;
  }

  /** What a crash in the middle of a write left beside the file: it can hold words that are long gone from the file itself. */
  private async sweep(): Promise<void> {
    const folder = dirname(this.deps.file);
    const names = await readdir(folder).catch((): string[] => []);
    for (const name of names) if (name.startsWith(`.${basename(this.deps.file)}.`) && name.endsWith('.tmp')) await rm(join(folder, name), { force: true }).catch(logFault);
  }

  private async read(): Promise<void> {
    let text: string | null;
    try {
      text = await readFileIfExists(this.deps.file);
      this.unread = false;
    } catch (err) {
      logFault(err);
      this.unread = true;
      return;
    }
    if (text === null) return;
    try {
      // One that cannot be read does not take the others with it.
      const file = File.parse(JSON.parse(text));
      const readable = (list: unknown[]): DueReminder[] =>
        list.flatMap((entry) => {
          const read = DueReminder.safeParse(entry);
          return read.success ? [read.data] : [];
        });
      const kept = readable(file.due);
      this.held = this.fit(readable(file.held.slice(-MAX_HELD)));
      this.due = [...kept.filter((entry) => !this.due.some((newer) => newer.routineId === entry.routineId)), ...this.due];
    } catch {
      await this.putAside(text);
    }
  }

  /** Keeps a file that cannot be read for whoever wants to know why, without the words that were in it. */
  private async putAside(text: string): Promise<void> {
    try {
      await writeFileAtomic(this.deps.file, withoutTexts(text));
      await quarantineFile(this.deps.file);
    } catch (err) {
      logFault(err);
      await rm(this.deps.file, { force: true }).catch(logFault);
    }
  }

  list(): DueReminder[] {
    return structuredClone(this.due);
  }

  /** A scheduled run ended. Only a reminder that came due is of interest here. */
  onRunFinished(run: RoutineRun): void {
    const text = clip((run.summary ?? '').trim(), MAX_REMINDER_CHARS);
    if (run.reminder === undefined || run.status !== 'success' || text === '') return;
    const entry: DueReminder = { id: run.id, routineId: run.routineId, text, by: run.reminder.by, botId: run.reminder.botId, dueAt: run.scheduledFor, late: run.lateByMs !== undefined };
    void this.inOrder(async () => {
      if (this.due.some((other) => other.id === entry.id)) return;
      // One that repeats and was not dealt with is there once, with its newest time.
      await this.keep(this.fit([...this.due.filter((other) => other.routineId !== entry.routineId), entry]));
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
    if (this.unread) return;
    await writeFileAtomic(this.deps.file, `${JSON.stringify({ version: 1, due, ...(this.held.length > 0 ? { held: this.held } : {}) })}\n`).catch(logFault);
  }

  private inOrder<T>(task: () => Promise<T>): Promise<T> {
    const next = async (): Promise<T> => {
      if (this.unread) {
        await this.read();
        await this.release();
      }
      return task();
    };
    const run = this.work.then(next, next);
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
