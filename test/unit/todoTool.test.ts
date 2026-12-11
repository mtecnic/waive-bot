import { describe, expect, it } from 'vitest';
import type { ToolRunContext } from '../../src/agent-host/contracts';
import { memoryTurnStateHandle } from '../../src/agent-host/runs/turnState';
import { coerceArgs } from '../../src/agent-host/tools/argShape';
import { MAX_TODO_ITEMS, todoTool } from '../../src/agent-host/tools/builtin/todo';
import type { StreamEvent } from '../../src/shared/events';

function context(turnId = 'turn-1', state = memoryTurnStateHandle()): { ctx: ToolRunContext; events: StreamEvent[]; state: ReturnType<typeof memoryTurnStateHandle> } {
  const events: StreamEvent[] = [];
  const ctx = { turnId, turnState: state, emit: (e: StreamEvent) => events.push(e) } as unknown as ToolRunContext;
  return { ctx, events, state };
}

async function write(raw: unknown, c = context()): Promise<{ text: string; ok: boolean; c: ReturnType<typeof context> }> {
  const parsed = coerceArgs(todoTool.schema, raw);
  if (!parsed.ok) throw new Error(parsed.error);
  const out = await todoTool.run(parsed.args, c.ctx);
  return { text: out.modelText, ok: out.ok, c };
}

describe('manage_todos (P-305, P-158)', () => {
  it('is a bookkeeping tool that reads nothing, changes no file and asks for no approval', () => {
    expect(todoTool.name).toBe('manage_todos');
    expect(todoTool.bookkeeping).toBe(true);
    expect(todoTool.effect).toBe('read');
    expect(todoTool.approval).toBeUndefined();
    expect(todoTool.network).toBe('none');
  });

  it('rewrites the whole list, stamps it with the turn, and emits it for the progress card', async () => {
    const c = context('turn-7');
    const first = await write({ items: [{ text: 'Read the invoices' }, { text: 'Add them up', status: 'in_progress' }], deliverable: 'totals.md in the workspace' }, c);
    expect(first.ok).toBe(true);
    expect(first.text.split('\n')[0]).toBe('OK: Task list saved: 0 of 2 done');
    expect(first.text).toContain('Next: Add them up');
    expect(first.text).toContain('Deliverable: totals.md in the workspace');
    expect(c.state.get().todo).toEqual({
      turnId: 'turn-7',
      items: [
        { id: '1', text: 'Read the invoices', status: 'pending' },
        { id: '2', text: 'Add them up', status: 'in_progress' },
      ],
      deliverable: 'totals.md in the workspace',
    });
    expect(c.events).toEqual([{ type: 'todo', items: c.state.get().todo!.items, deliverable: 'totals.md in the workspace' }]);

    // The next call replaces the list; it does not merge into it. The deliverable declared this turn stands.
    await write({ items: [{ id: 'a', text: 'Add them up', status: 'done' }] }, c);
    expect(c.state.get().todo?.items).toEqual([{ id: 'a', text: 'Add them up', status: 'done' }]);
    expect(c.state.get().todo?.deliverable).toBe('totals.md in the workspace');
    expect(c.events).toHaveLength(2);
  });

  it('a list from an earlier turn is replaced with a new stamp and does not lend its deliverable', async () => {
    const state = memoryTurnStateHandle();
    await write({ items: [{ text: 'Old step' }], deliverable: 'old.md' }, context('turn-1', state));
    const later = context('turn-2', state);
    await write({ items: [{ text: 'New step' }] }, later);
    expect(state.get().todo).toEqual({ turnId: 'turn-2', items: [{ id: '1', text: 'New step', status: 'pending' }] });
    expect(later.events[0]).toEqual({ type: 'todo', items: [{ id: '1', text: 'New step', status: 'pending' }] });
  });

  it('an empty list clears it', async () => {
    const c = context();
    await write({ items: ['one'] }, c);
    const cleared = await write({ items: [] }, c);
    expect(cleared.text.split('\n')[0]).toBe('OK: Task list cleared');
    expect(c.state.get().todo).toBeUndefined();
    expect(c.events[1]).toEqual({ type: 'todo', items: [] });
  });

  it('says when every step is done', async () => {
    const done = await write({ items: [{ text: 'a', status: 'done' }] });
    expect(done.text).toContain('1 of 1 done');
    expect(done.text).toContain('Every step is done');
  });

  it(`takes at most ${MAX_TODO_ITEMS} steps and says so instead of dropping the rest`, () => {
    const many = Array.from({ length: MAX_TODO_ITEMS + 1 }, (_, i) => ({ text: `step ${i}` }));
    const refused = coerceArgs(todoTool.schema, { items: many });
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error).toContain('- items:');
    expect(coerceArgs(todoTool.schema, { items: many.slice(0, MAX_TODO_ITEMS) }).ok).toBe(true);
  });

  it('reads the shapes models actually send as what they meant (vectors from the earlier project)', async () => {
    const objects = await write({
      items: [
        { content: 'Reconcile main.js', status: 'completed' },
        { content: 'Make the bundle load', status: 'in_progress' },
        { description: 'Boot in headless Chrome', status: 'pending' },
        { id: 7, text: 'Verify the claims' },
      ],
    });
    expect(objects.c.state.get().todo?.items).toEqual([
      { id: '1', text: 'Reconcile main.js', status: 'done' },
      { id: '2', text: 'Make the bundle load', status: 'in_progress' },
      { id: '3', text: 'Boot in headless Chrome', status: 'pending' },
      { id: '7', text: 'Verify the claims', status: 'pending' },
    ]);
    // Bare strings, and the whole list as a JSON string.
    expect((await write({ items: ['Explore the folder', 'Write the summary'] })).c.state.get().todo?.items.map((i) => i.text)).toEqual(['Explore the folder', 'Write the summary']);
    expect((await write({ items: '[{"text":"a"},{"text":"b","status":"done"}]' })).c.state.get().todo?.items).toHaveLength(2);
  });

  it('still refuses a step with no text and a state that means nothing', () => {
    expect(coerceArgs(todoTool.schema, { items: [{ files: ['a.py'] }] }).ok).toBe(false);
    expect(coerceArgs(todoTool.schema, { items: [{ text: '   ' }] }).ok).toBe(false);
    expect(coerceArgs(todoTool.schema, { items: [{ text: 'a', status: 'someday' }] }).ok).toBe(false);
    expect(coerceArgs(todoTool.schema, {}).ok).toBe(false);
  });

  it('keeps ids unique so the card ticks the right step', async () => {
    const c = (await write({ items: [{ id: 'x', text: 'a' }, { id: 'x', text: 'b' }] })).c;
    expect(c.state.get().todo?.items.map((i) => i.id)).toEqual(['x', 'x-2']);
  });
});
