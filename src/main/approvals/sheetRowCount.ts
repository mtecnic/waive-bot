import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { SHEETS_UNASKED_ROWS_A_DAY } from '../../shared/googleSheets';
import { quarantineFile, writeFileAtomic } from '../settingsStore';
import { localDay } from './sendRules';

const COUNTS_VERSION = 1;

const CountsFile = z.object({
  version: z.literal(COUNTS_VERSION),
  /** The local calendar day these counts belong to. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Rows let through by the owner's tick, by the id of the spreadsheet. */
  perSpreadsheet: z.record(z.string().max(128), z.number().int().min(0)),
  /** The day on which the counts could not be read, so nothing goes by a tick until the day after. */
  distrustDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
type CountsFile = z.infer<typeof CountsFile>;

interface Reservation {
  spreadsheetId: string;
  rows: number;
  expiresMs: number;
}

/**
 * How many rows went into each spreadsheet today by the owner's tick "Bots
 * may add rows here without asking" (main/sheetTicks.ts), so that a bot that
 * was tricked, or that runs in circles, is stopped after
 * `SHEETS_UNASKED_ROWS_A_DAY` rows and the owner is asked again.
 *
 * Counted as sends by a rule are (sendRules.ts): per local calendar day, in
 * a file of its own beside the inbox (approvals/sheet-row-counts.json), so a
 * restart does not begin a new count; what was let through and not written
 * yet holds its place for as long as its token lives; and where the count
 * cannot be read, nothing goes by a tick for the rest of that day. The count
 * belongs to the spreadsheet: not to a bot, a connection or a task, so none
 * of them can begin a new one. Rows the owner allowed one by one are not in it.
 */
export class SheetRowCount {
  private readonly file: string;
  private counts: CountsFile | null = null;
  private loaded = false;
  private distrustDay: string | null = null;
  /** By the approval they were let through with. */
  private readonly held = new Map<string, Reservation>();
  private writing: Promise<void> = Promise.resolve();

  /** `dir`: approvals/ under the profile folder. */
  constructor(dir: string) {
    this.file = join(dir, 'sheet-row-counts.json');
  }

  /** Holds a place for these rows until `expiresMs`. False when they would go past today's number, or it is not known. */
  reserve(approvalId: string, spreadsheetId: string, rows: number, now: Date, expiresMs: number): boolean {
    this.load(now);
    if (this.distrustDay === localDay(now)) return false;
    for (const [id, entry] of this.held) if (entry.expiresMs <= now.getTime()) this.held.delete(id);
    const waiting = [...this.held.values()].filter((entry) => entry.spreadsheetId === spreadsheetId).reduce((sum, entry) => sum + entry.rows, 0);
    if (this.today(now, spreadsheetId) + waiting + rows > SHEETS_UNASKED_ROWS_A_DAY) return false;
    this.held.set(approvalId, { spreadsheetId, rows, expiresMs });
    return true;
  }

  /** Gives a held place back: the rows will not be written. */
  release(approvalId: string): void {
    this.held.delete(approvalId);
  }

  /** The rows are about to be written. In memory at once, so the next request is judged against it even if the disk is slow. */
  note(approvalId: string, spreadsheetId: string, rows: number, now: Date): Promise<void> {
    this.load(now);
    this.held.delete(approvalId);
    const day = localDay(now);
    const before = this.counts?.day === day ? this.counts.perSpreadsheet : {};
    this.counts = {
      version: COUNTS_VERSION,
      day,
      perSpreadsheet: { ...before, [spreadsheetId]: (before[spreadsheetId] ?? 0) + rows },
      ...(this.distrustDay === day ? { distrustDay: day } : {}),
    };
    return this.save(this.counts);
  }

  /** Resolves when nothing is being written any more. Never rejects. */
  saved(): Promise<void> {
    return this.writing;
  }

  private today(now: Date, spreadsheetId: string): number {
    return this.counts?.day === localDay(now) ? (this.counts.perSpreadsheet[spreadsheetId] ?? 0) : 0;
  }

  /** Reads the file once. Synchronous on purpose: the inbox asks in the middle of deciding one request. */
  private load(now: Date): void {
    if (this.loaded) return;
    this.loaded = true;
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.distrustDay = localDay(now);
      return;
    }
    try {
      const parsed = CountsFile.safeParse(JSON.parse(raw));
      if (parsed.success) {
        this.counts = parsed.data;
        this.distrustDay = parsed.data.distrustDay ?? null;
        return;
      }
    } catch {
      // Not JSON.
    }
    // How many were added today is unknown. The damaged file is kept aside, and what is known is written down at
    // once, so closing and reopening the app today does not begin a new count.
    const day = localDay(now);
    this.distrustDay = day;
    this.counts = { version: COUNTS_VERSION, day, perSpreadsheet: {}, distrustDay: day };
    this.writing = this.writing.then(() => quarantineFile(this.file)).then(
      () => undefined,
      () => undefined,
    );
    void this.save(this.counts).catch(() => undefined);
  }

  private save(counts: CountsFile): Promise<void> {
    const run = this.writing.then(() => writeFileAtomic(this.file, `${JSON.stringify(counts, null, 2)}\n`));
    this.writing = run.catch(() => undefined);
    return run;
  }
}
