import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { DoAgain, SHOWN_NAMES } from '../../shared/backup';
import type { RestoredNote } from '../../shared/backup';
import { readFileIfExists, writeFileAtomic } from '../settingsStore';

/**
 * `backup/state.json`: how the last restore went, for the window to say it
 * and for Settings to keep the list of what is left to do. It is written into
 * the prepared restore and comes into place with it.
 */
export const StoredNote = z
  .object({
    v: z.literal(1),
    outcome: z.enum(['done', 'put-back']),
    /** When the backup was made. Unknown when the note about the restore could not be trusted. */
    madeAt: z.iso.datetime().optional(),
    /** The name of the folder in the data folder with what was here before. */
    before: z.string().regex(/^before-restore-\d{8}-\d{6}(?:-\d{1,3})?$/).optional(),
    /** After one that was put back: where files out of the backup are, by the whole path. */
    files: z.array(z.string().max(4400)).max(SHOWN_NAMES).optional(),
    again: z.array(DoAgain).max(60),
    seen: z.boolean(),
    /** Whether the activity log has its entry about it. */
    logged: z.boolean(),
  })
  .strict();
export type StoredNote = z.infer<typeof StoredNote>;

export const NOTE_PATH = ['backup', 'state.json'] as const;

export async function writeNote(dir: string, note: StoredNote): Promise<void> {
  await writeFileAtomic(join(dir, ...NOTE_PATH), `${JSON.stringify(StoredNote.parse(note))}\n`);
}

export async function readNote(dir: string): Promise<StoredNote | null> {
  try {
    const raw = await readFileIfExists(join(dir, ...NOTE_PATH));
    return raw === null ? null : StoredNote.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** The note as the window is told it: the folder by its full path, and only while it is there with something in it. */
export function noteForWindow(dir: string, note: StoredNote): RestoredNote {
  const before = note.before === undefined ? undefined : join(dir, note.before);
  const kept = before !== undefined && existsSync(before) && readdirSync(before).length > 0;
  const files = (note.files ?? []).filter((path) => existsSync(path));
  return { outcome: note.outcome, ...(note.madeAt !== undefined ? { madeAt: note.madeAt } : {}), ...(kept ? { before } : {}), ...(files.length > 0 ? { files } : {}), again: note.again, seen: note.seen };
}
