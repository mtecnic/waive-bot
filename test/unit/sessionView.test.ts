import { describe, expect, it } from 'vitest';
import type { TranscriptRecord } from '../../src/agent-host/contracts';
import { emptyTurnState } from '../../src/agent-host/runs/turnState';
import { TranscriptStore } from '../../src/agent-host/transcriptStore';
import type { StreamEvent } from '../../src/shared/events';
import type { SessionItem } from '../../src/shared/sessions';

const store = new TranscriptStore('/nonexistent');
const at = '2026-01-01T00:00:00.000Z';

/**
 * One turn as it happens: each stream event the page receives, next to the
 * record the host stores at that moment. The page builds its items from the
 * events; a reload builds them from the records. Both must come out alike.
 */
const TURN: { event?: StreamEvent; record?: TranscriptRecord }[] = [
  { record: { kind: 'user', id: 'u1', turnId: 't1', at, content: 'Total the two invoices and save the result' } },
  { event: { type: 'start', turnId: 't1', provider: 'local', model: 'm' } },
  { event: { type: 'text-delta', text: 'I will read ' } },
  { event: { type: 'text-delta', text: 'both files.' } },
  { event: { type: 'tool-call-end', index: 0, id: 'c1', name: 'read_file', args: { path: 'a.md' } } },
  { event: { type: 'tool-call-end', index: 1, id: 'c2', name: 'read_file', args: { path: 'b.md' } } },
  { event: { type: 'usage', input: 900, output: 40 } },
  { event: { type: 'finish', reason: 'tool-calls' } },
  {
    record: {
      kind: 'assistant',
      id: 'a1',
      turnId: 't1',
      at,
      model: 'local/m',
      servedBy: { provider: 'local', model: 'm' },
      content: 'I will read both files.',
      toolCalls: [
        { id: 'c1', name: 'read_file', args: { path: 'a.md' } },
        { id: 'c2', name: 'read_file', args: { path: 'b.md' } },
      ],
      finish: 'tool-calls',
      usage: { input: 900, output: 40 },
    },
  },
  {
    event: { type: 'tool-result', callId: 'c1', name: 'read_file', ok: true, status: 'ok', summary: 'Read a.md', preview: 'Total: 15', ui: { kind: 'file', path: 'a.md', change: 'modified' } },
    record: { kind: 'tool', id: 'r1', turnId: 't1', at, callId: 'c1', name: 'read_file', ok: true, status: 'ok', modelText: 'Total: 15', summary: 'Read a.md', preview: 'Total: 15', ui: { kind: 'file', path: 'a.md', change: 'modified' } },
  },
  {
    event: { type: 'tool-result', callId: 'c2', name: 'read_file', ok: false, status: 'error', summary: 'b.md was not found' },
    record: { kind: 'tool', id: 'r2', turnId: 't1', at, callId: 'c2', name: 'read_file', ok: false, status: 'error', modelText: 'Not found: b.md', summary: 'b.md was not found' },
  },
  {
    event: { type: 'status', kind: 'retry', text: 'The model did not answer. Trying again.' },
    record: { kind: 'status', id: 's1', turnId: 't1', at, statusKind: 'retry', text: 'The model did not answer. Trying again.' },
  },
  { event: { type: 'start', turnId: 't1', provider: 'local', model: 'm' } },
  { event: { type: 'text-delta', text: 'Only a.md exists; its total is 15.' } },
  { event: { type: 'finish', reason: 'stop' } },
  { record: { kind: 'assistant', id: 'a2', turnId: 't1', at, model: 'local/m', servedBy: { provider: 'local', model: 'm' }, content: 'Only a.md exists; its total is 15.', finish: 'stop' } },
  {
    event: { type: 'status', kind: 'report', text: 'What was done: read 1 file.' },
    record: { kind: 'status', id: 's2', turnId: 't1', at, statusKind: 'report', text: 'What was done: read 1 file.' },
  },
  {
    event: { type: 'turn-end', exit: 'stalled', outcome: 'paused', open: { done: 1, total: 2 }, resumable: true },
    record: { kind: 'turn-end', id: 'e1', turnId: 't1', at, exit: 'stalled', outcome: 'paused', open: { done: 1, total: 2 } },
  },
];

/** What the page shows for a turn, built from the live events alone. Ids are left out: the page makes its own. */
function liveItems(userText: string, events: StreamEvent[]): unknown[] {
  const items: Record<string, unknown>[] = [{ type: 'user', text: userText }];
  type Step = { type: 'assistant'; text: string; toolCalls: { id: string; name: string; argsText: string; result?: unknown }[]; finishReason?: string; servedBy?: unknown; usage?: unknown };
  let step: Step | undefined;
  const calls = new Map<string, Step['toolCalls'][number]>();
  for (const event of events) {
    if (event.type === 'start') {
      step = { type: 'assistant', text: '', toolCalls: [], servedBy: { provider: event.provider, model: event.model } };
      items.push(step);
    } else if (event.type === 'text-delta' && step !== undefined) step.text += event.text;
    else if (event.type === 'tool-call-end' && step !== undefined) {
      const call = { id: event.id, name: event.name, argsText: JSON.stringify(event.args) };
      step.toolCalls.push(call);
      calls.set(event.id, call);
    } else if (event.type === 'usage' && step !== undefined) step.usage = { input: event.input, output: event.output };
    else if (event.type === 'finish' && step !== undefined) step.finishReason = event.reason;
    else if (event.type === 'tool-result') {
      const call = calls.get(event.callId);
      if (call !== undefined) {
        call.result = { ok: event.ok, status: event.status, summary: event.summary, ...(event.preview !== undefined ? { preview: event.preview } : {}), ...(event.ui !== undefined ? { ui: event.ui } : {}) };
      }
    } else if (event.type === 'status') items.push({ type: 'status', kind: event.kind, text: event.text });
    else if (event.type === 'turn-end') items.push({ type: 'turnEnd', exit: event.exit, outcome: event.outcome, ...(event.open !== undefined ? { open: event.open } : {}) });
  }
  return items;
}

const withoutIds = (items: SessionItem[]): unknown[] =>
  items.map((item) => {
    const { id: _id, ...rest } = item as SessionItem & { turnId?: string };
    delete rest.turnId;
    return rest;
  });

const records = TURN.flatMap((entry) => (entry.record !== undefined ? [entry.record] : []));
const events = TURN.flatMap((entry) => (entry.event !== undefined ? [entry.event] : []));

describe('toSessionView', () => {
  it('yields on reload the same view the live events produced', () => {
    const view = store.toSessionView('s1', records);
    expect(withoutIds(view.items)).toEqual(liveItems('Total the two invoices and save the result', events));
  });

  it('joins each assistant step with the results of its own calls', () => {
    const view = store.toSessionView('s1', records);
    expect(view.items.map((item) => item.type)).toEqual(['user', 'assistant', 'status', 'assistant', 'status', 'turnEnd']);
    const first = view.items[1] as Extract<SessionItem, { type: 'assistant' }>;
    expect(first.toolCalls).toEqual([
      { id: 'c1', name: 'read_file', argsText: '{"path":"a.md"}', result: { ok: true, status: 'ok', summary: 'Read a.md', preview: 'Total: 15', ui: { kind: 'file', path: 'a.md', change: 'modified' } } },
      { id: 'c2', name: 'read_file', argsText: '{"path":"b.md"}', result: { ok: false, status: 'error', summary: 'b.md was not found' } },
    ]);
    // What the model was given as the result is not page material.
    expect(JSON.stringify(view)).not.toContain('Not found: b.md');
  });

  it('attaches a result to the right call when ids repeat across turns', () => {
    const repeated: TranscriptRecord[] = [
      { kind: 'user', id: 'u1', turnId: 't1', at, content: 'one' },
      { kind: 'assistant', id: 'a1', turnId: 't1', at, model: 'p/m', content: '', toolCalls: [{ id: 'call_0', name: 'read_file', args: { path: 'a.md' } }], finish: 'tool-calls' },
      { kind: 'tool', id: 'r1', turnId: 't1', at, callId: 'call_0', name: 'read_file', ok: true, status: 'ok', modelText: 'A', summary: 'Read a.md' },
      { kind: 'user', id: 'u2', turnId: 't2', at, content: 'two' },
      { kind: 'assistant', id: 'a2', turnId: 't2', at, model: 'p/m', content: '', toolCalls: [{ id: 'call_0', name: 'read_file', args: { path: 'b.md' } }], finish: 'tool-calls' },
      { kind: 'tool', id: 'r2', turnId: 't2', at, callId: 'call_0', name: 'read_file', ok: true, status: 'ok', modelText: 'B', summary: 'Read b.md' },
      { kind: 'tool', id: 'r3', turnId: 't2', at, callId: 'nobody', name: 'read_file', ok: true, status: 'ok', modelText: 'C', summary: 'orphan' },
    ];
    const view = store.toSessionView('s1', repeated);
    const steps = view.items.filter((item): item is Extract<SessionItem, { type: 'assistant' }> => item.type === 'assistant');
    expect(steps.map((s) => s.toolCalls[0]?.result?.summary)).toEqual(['Read a.md', 'Read b.md']);
    expect(JSON.stringify(view)).not.toContain('orphan');
  });

  it('shows raw argument text for a call that never parsed, and an error on a failed step', () => {
    const view = store.toSessionView('s1', [
      { kind: 'user', id: 'u1', turnId: 't1', at, content: [{ type: 'text', text: 'see ' }, { type: 'image', mediaType: 'image/png', data: 'AAAA' }, { type: 'image', mediaType: 'image/png', data: 'BBBB' }], steered: true },
      { kind: 'assistant', id: 'a1', turnId: 't1', at, model: 'p/m', content: '', toolCalls: [{ id: 'c1', name: 'write_file', argsText: '{"path": "a', argsError: 'cut off', truncated: true }], finish: 'length' },
      { kind: 'assistant', id: 'a2', turnId: 't1', at, model: 'p/m', content: 'partial', finish: 'error', error: { kind: 'network', message: 'Connection lost' }, aborted: true },
    ]);
    expect(view.items[0]).toEqual({ type: 'user', id: 'u1', text: 'see ', images: 2, steered: true });
    expect((view.items[1] as Extract<SessionItem, { type: 'assistant' }>).toolCalls).toEqual([{ id: 'c1', name: 'write_file', argsText: '{"path": "a' }]);
    expect(view.items[2]).toMatchObject({ type: 'assistant', text: 'partial', finishReason: 'error', error: { kind: 'network', message: 'Connection lost' } });
    // Picture data never goes to the list view.
    expect(JSON.stringify(view)).not.toContain('AAAA');
  });

  it('shows a summary and a trim as plain status lines and keeps everything before them on the page', () => {
    const view = store.toSessionView('s1', [
      { kind: 'user', id: 'u1', turnId: 't1', at, content: 'old question' },
      { kind: 'assistant', id: 'a1', turnId: 't1', at, model: 'p/m', content: 'old answer', finish: 'stop' },
      { kind: 'compaction', id: 'k1', turnId: 't2', at, summary: '[Reference only ...] ## Active Task ...', hidesThroughId: 'a1', replacedCount: 2 },
      { kind: 'trim', id: 'x1', turnId: 't2', at, droppedThroughId: 'a1', notice: '2 earlier messages were left out.' },
      { kind: 'title', id: 'y1', turnId: 't2', at, title: 'Invoices' },
    ]);
    expect(view.title).toBe('Invoices');
    // The user still sees what was said: hiding is for the model's view only.
    expect(view.items.map((item) => (item.type === 'status' ? `${item.kind}:${item.text}` : item.type))).toEqual([
      'user',
      'assistant',
      'compacting:Earlier messages were summarised to save space.',
      'notice:2 earlier messages were left out.',
    ]);
    expect(JSON.stringify(view)).not.toContain('Reference only');
  });

  it('takes the paused state from the last turn-end, and only while nothing was said after it', () => {
    const paused = store.toSessionView('s1', records);
    expect(paused.paused).toEqual({ exit: 'stalled', open: { done: 1, total: 2 } });

    const state = { ...emptyTurnState(), botId: 'bookkeeper', last: { turnId: 't1', exit: 'stalled' as const, outcome: 'paused' as const, reason: 'No progress in the last round.', at } };
    const withReason = store.toSessionView('s1', records, state);
    expect(withReason.paused).toEqual({ exit: 'stalled', open: { done: 1, total: 2 }, reason: 'No progress in the last round.' });
    expect(withReason.botId).toBe('bookkeeper');
    // A reason recorded for another turn is not this pause's reason.
    expect(store.toSessionView('s1', records, { ...state, last: { ...state.last, turnId: 't0' } }).paused?.reason).toBeUndefined();

    const answered: TranscriptRecord[] = [...records, { kind: 'user', id: 'u2', turnId: 't2', at, content: 'never mind' }];
    expect(store.toSessionView('s1', answered).paused).toBeUndefined();
    expect(store.toSessionView('s1', answered, state).paused).toBeUndefined();

    const done: TranscriptRecord[] = [...answered, { kind: 'turn-end', id: 'e2', turnId: 't2', at, exit: 'completed', outcome: 'done' }];
    expect(store.toSessionView('s1', done).paused).toBeUndefined();
    expect(store.toSessionView('empty', []).paused).toBeUndefined();
  });

  it('carries controls and the task list from turn state, with defaults when there is none', () => {
    const bare = store.toSessionView('s1', []);
    expect(bare).toEqual({ id: 's1', botId: 'assistant', title: 'New chat', items: [], controls: { permissionMode: 'ask', thinking: 'auto' } });
    const state = { ...emptyTurnState(), controls: { permissionMode: 'locked' as const }, todo: { turnId: 't1', items: [{ id: '1', text: 'Read', status: 'done' as const }] } };
    const view = store.toSessionView('s1', [], state);
    expect(view.controls).toEqual({ permissionMode: 'locked', thinking: 'auto' });
    // Only a level chosen for the conversation is marked as its own; without one it runs at its bot's.
    expect(view.ownMode).toBe(true);
    expect(bare.ownMode).toBeUndefined();
    expect(store.toSessionView('s1', [], { ...emptyTurnState(), controls: { thinking: 'on' as const } }).ownMode).toBeUndefined();
    expect(view.todo).toEqual([{ id: '1', text: 'Read', status: 'done' }]);
  });
});
