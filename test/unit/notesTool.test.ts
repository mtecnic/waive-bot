import { describe, expect, it } from 'vitest';
import type { ToolRunContext } from '../../src/agent-host/contracts';
import { memoryTurnStateHandle, TurnState } from '../../src/agent-host/runs/turnState';
import { coerceArgs } from '../../src/agent-host/tools/argShape';
import { formatNotes, MAX_NOTE_CHARS, MAX_NOTES, notesTool, parseNotes } from '../../src/agent-host/tools/builtin/notes';

function context(): { ctx: ToolRunContext; state: ReturnType<typeof memoryTurnStateHandle> } {
  const state = memoryTurnStateHandle();
  return { ctx: { turnId: 't1', turnState: state, emit: () => undefined } as unknown as ToolRunContext, state };
}

async function call(c: ReturnType<typeof context>, raw: unknown): Promise<{ ok: boolean; text: string }> {
  const parsed = coerceArgs(notesTool.schema, raw);
  if (!parsed.ok) throw new Error(parsed.error);
  const out = await notesTool.run(parsed.args, c.ctx);
  return { ok: out.ok, text: out.modelText };
}

describe('notes (P-304)', () => {
  it('is a bookkeeping tool with no approval', () => {
    expect(notesTool.name).toBe('notes');
    expect(notesTool.bookkeeping).toBe(true);
    expect(notesTool.effect).toBe('read');
    expect(notesTool.approval).toBeUndefined();
  });

  it('keeps notes in turn state as the numbered lines the model is shown', async () => {
    const c = context();
    const out = await call(c, { add: ['config.py: PORT=8080 (line 12)', 'The owner wants totals in euros'] });
    expect(out.ok).toBe(true);
    expect(out.text.split('\n')[0]).toBe('OK: Saved 2 notes.');
    expect(out.text).toContain('You have 2 notes');
    expect(c.state.get().notes).toBe('[1] config.py: PORT=8080 (line 12)\n[2] The owner wants totals in euros');
  });

  it('removes by id, never reuses an id that is still in the list, and clears', async () => {
    const c = context();
    await call(c, { add: ['one', 'two', 'three'] });
    const removed = await call(c, { remove: [2, 9] });
    expect(removed.text).toContain('Removed [2]');
    expect(removed.text).toContain('There is no note [9]');
    expect(c.state.get().notes).toBe('[1] one\n[3] three');
    await call(c, { add: ['four'] });
    expect(c.state.get().notes).toBe('[1] one\n[3] three\n[4] four');
    const cleared = await call(c, { clear: true });
    expect(cleared.text).toContain('Cleared 3 notes');
    expect(cleared.text).toContain('You have no notes now.');
    expect(c.state.get().notes).toBe('');
  });

  it('keeps one fact per line, drops a copied id or list marker, and ignores duplicates', async () => {
    const c = context();
    await call(c, { add: ['[3] first   fact\n- second fact', '* third fact'] });
    expect(parseNotes(c.state.get().notes).map((n) => n.text)).toEqual(['first fact', 'second fact', 'third fact']);
    const again = await call(c, { add: ['First fact.', 'fourth'] });
    expect(again.text).toContain('Saved 1 note (1 already there)');
    expect(parseNotes(c.state.get().notes)).toHaveLength(4);
    expect((await call(c, { add: ['fourth'] })).text).toContain('Nothing new');
  });

  it('accepts the shapes models send: one string, numbers as text', async () => {
    const c = context();
    await call(c, { add: 'a single fact' });
    await call(c, { add: '["x fact", "y fact"]' });
    expect(parseNotes(c.state.get().notes).map((n) => n.text)).toEqual(['a single fact', 'x fact', 'y fact']);
    await call(c, { remove: ['1'], clear: 'false' });
    expect(parseNotes(c.state.get().notes).map((n) => n.id)).toEqual([2, 3]);
  });

  it(`refuses a note over ${MAX_NOTE_CHARS} characters instead of cutting it`, async () => {
    const c = context();
    const out = await call(c, { add: ['x'.repeat(MAX_NOTE_CHARS + 1)] });
    expect(out.ok).toBe(false);
    expect(out.text.split('\n')[0]).toMatch(/^FAILED: Not saved: 1 note longer than 600 characters/);
    expect(c.state.get().notes).toBe('');
    // A note of exactly the limit is kept whole, alongside the refusal of a longer one.
    const mixed = await call(c, { add: ['y'.repeat(MAX_NOTE_CHARS), 'z'.repeat(MAX_NOTE_CHARS + 5)] });
    expect(mixed.ok).toBe(true);
    expect(parseNotes(c.state.get().notes)[0]?.text).toHaveLength(MAX_NOTE_CHARS);
  });

  it(`holds at most ${MAX_NOTES} notes: the oldest go, and the result names them`, async () => {
    const c = context();
    await call(c, { add: Array.from({ length: MAX_NOTES }, (_, i) => `fact number ${i + 1}`) });
    const out = await call(c, { add: ['one more', 'and another'] });
    const notes = parseNotes(c.state.get().notes);
    expect(notes).toHaveLength(MAX_NOTES);
    expect(notes[0]?.id).toBe(3);
    expect(notes[notes.length - 1]).toEqual({ id: MAX_NOTES + 2, text: 'and another' });
    expect(out.text).toContain('the oldest 2 notes were dropped: [1] "fact number 1", [2] "fact number 2"');
  });

  it('a full scratchpad of full-length notes fits what turn state accepts', () => {
    const full = formatNotes(Array.from({ length: MAX_NOTES }, (_, i) => ({ id: 1000 + i, text: 'n'.repeat(MAX_NOTE_CHARS) })));
    expect(TurnState.safeParse({ notes: full }).success).toBe(true);
  });

  it('says what to send when a call changes nothing', async () => {
    const c = context();
    const out = await call(c, {});
    expect(out.ok).toBe(false);
    expect(out.text).toContain('Nothing changed: send add');
  });
});
