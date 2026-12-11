import { z } from 'zod';
import type { ToolSpec } from '../../contracts';
import { statusLine } from '../guardrails';

export const MAX_NOTES = 30;
export const MAX_NOTE_CHARS = 600;

export interface PinnedNote {
  id: number;
  text: string;
}

const LINE = /^\[(\d+)\] (.*)$/;

/** The notes kept in turn state, one `[id] text` per line: the same text the model is shown, so nothing is translated. */
export function parseNotes(stored: string): PinnedNote[] {
  const out: PinnedNote[] = [];
  for (const line of stored.split('\n')) {
    const match = LINE.exec(line);
    if (match === null) continue;
    const text = (match[2] ?? '').trim();
    if (text !== '') out.push({ id: Number(match[1]), text });
  }
  return out;
}

export function formatNotes(notes: readonly PinnedNote[]): string {
  return notes.map((note) => `[${note.id}] ${note.text}`).join('\n');
}

/** A note as kept: one line, without a copied "[3] " id or a list marker. Never shortened. */
function cleanNote(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:\[\d+\]\s*|[-*•]\s+)+/, '')
    .trim();
}

/** Two notes that differ only in case, spacing or closing punctuation are one note. */
function sameKey(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').replace(/[\s.;,]+$/, '');
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

const Args = z.object({
  add: z.array(z.string()).max(MAX_NOTES).optional().describe(`Facts to keep, one short fact each (at most ${MAX_NOTE_CHARS} characters), e.g. "config.py: PORT=8080 (line 12)"`),
  remove: z.array(z.number().int().min(1)).max(MAX_NOTES).optional().describe('Notes to remove: their ids, the numbers shown in [brackets]'),
  clear: z.boolean().optional().describe('true removes every note'),
});
type Args = z.infer<typeof Args>;

/**
 * A pinned scratchpad. What is written here is shown again at the end of
 * every request from the second step on and is never removed to save room,
 * so a fact the model banks survives whatever context pressure takes away.
 * Never refused for room: past the limit the oldest notes go, and the result
 * names them.
 */
export const notesTool: ToolSpec<Args> = {
  name: 'notes',
  description:
    `Your pinned notes for this conversation. Add short facts you will need again (names, paths, line numbers, values, decisions): they stay in view at every step even when older results are removed to save room. Up to ${MAX_NOTES} notes of ${MAX_NOTE_CHARS} characters; when full, the oldest are dropped. Remove notes by the id shown in [brackets].`,
  category: 'planning',
  effect: 'read',
  bookkeeping: true,
  schema: Args,
  timeoutMs: 5000,
  maxInputBytes: 65_536,
  maxOutputBytes: 8192,
  network: 'none',
  contentKind: 'other',
  run(args, ctx) {
    let notes = parseNotes(ctx.turnState.get().notes);
    let nextId = notes.reduce((max, note) => Math.max(max, note.id), 0) + 1;
    const said: string[] = [];

    if (args.clear === true) {
      said.push(notes.length > 0 ? `Cleared ${plural(notes.length, 'note')}` : 'There were no notes to clear');
      notes = [];
    }

    const ids = [...new Set(args.remove ?? [])];
    if (ids.length > 0) {
      const present = new Set(notes.map((note) => note.id));
      const gone = ids.filter((id) => present.has(id));
      const missing = ids.filter((id) => !present.has(id));
      notes = notes.filter((note) => !gone.includes(note.id));
      if (gone.length > 0) said.push(`Removed ${gone.map((id) => `[${id}]`).join(', ')}`);
      if (missing.length > 0) said.push(`There is no note ${missing.map((id) => `[${id}]`).join(', ')}`);
    }

    // One fact per line: a block of lines sent as one note is several notes.
    const texts = (args.add ?? []).flatMap((entry) => entry.split('\n')).map(cleanNote).filter((text) => text !== '');
    const tooLong = texts.filter((text) => text.length > MAX_NOTE_CHARS);
    let added = 0;
    let duplicates = 0;
    for (const text of texts) {
      if (text.length > MAX_NOTE_CHARS) continue;
      if (notes.some((note) => sameKey(note.text) === sameKey(text))) {
        duplicates += 1;
        continue;
      }
      notes.push({ id: nextId, text });
      nextId += 1;
      added += 1;
    }
    if (added > 0) said.push(`Saved ${plural(added, 'note')}${duplicates > 0 ? ` (${duplicates} already there)` : ''}`);
    else if (duplicates > 0) said.push('Nothing new: already in your notes');
    // A long note is refused rather than cut: half a fact is worse than being asked to split it.
    if (tooLong.length > 0) said.push(`Not saved: ${plural(tooLong.length, 'note')} longer than ${MAX_NOTE_CHARS} characters; split ${tooLong.length === 1 ? 'it' : 'them'} into shorter facts`);

    const dropped: PinnedNote[] = [];
    while (notes.length > MAX_NOTES) {
      const oldest = notes.shift();
      if (oldest !== undefined) dropped.push(oldest);
    }

    const changed = said.length > 0;
    if (!changed) said.push('Nothing changed: send add (short facts), remove (ids in [brackets]) or clear: true');
    if (changed) {
      ctx.turnState.update((state) => {
        state.notes = formatNotes(notes);
      });
    }

    const ok = changed && !(added === 0 && tooLong.length > 0 && ids.length === 0 && args.clear !== true);
    const summary = notes.length === 0 ? 'No notes kept' : `${plural(notes.length, 'note')} kept`;
    const lines = [statusLine(ok, `${said.join('. ')}.`)];
    lines.push(notes.length > 0 ? `You have ${plural(notes.length, 'note')} (the most is ${MAX_NOTES}); they are shown to you at every step.` : 'You have no notes now.');
    if (dropped.length > 0) {
      lines.push(`To make room, the oldest ${dropped.length === 1 ? 'note was' : `${dropped.length} notes were`} dropped: ${dropped.map((note) => `[${note.id}] "${note.text.slice(0, 60)}"`).join(', ')}.`);
    }
    return Promise.resolve({ ok, modelText: lines.join('\n'), summary });
  },
};
