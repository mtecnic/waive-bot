/**
 * Ported from the earlier project's tests: the
 * cases that describe eviction by pressure, its order, its stickiness and
 * the wording of placeholders. Cases about that project's line re-trimming
 * and its progress note have no counterpart here (the request renderer and
 * the compaction module cover those jobs differently).
 */
import { describe, expect, it } from 'vitest';
import type { ReadTracker, StoredMessage, StoredToolCall } from '../../src/agent-host/contracts';
import { renderRequest } from '../../src/agent-host/context/requestRenderer';
import { createReadTracker } from '../../src/agent-host/loop/readTracker';
import { capArguments, createRetention, emptyMarks, placeholderFor, shortenSearchResult } from '../../src/agent-host/context/retention';
import type { ContextMarks, StoredToolMessage } from '../../src/agent-host/context/retention';
import { STANDARD_PROFILE } from '../../src/agent-host/profile';

const T = STANDARD_PROFILE.retention;
const at = '2026-01-01T00:00:00.000Z';
const user = (id: string, content = `task ${id}`): StoredMessage => ({ id, role: 'user', content, turnId: 't', at });
const assistant = (id: string, toolCalls: StoredToolCall[], content = ''): StoredMessage => ({ id, role: 'assistant', content, turnId: 't', at, toolCalls });
const result = (id: string, callId: string, content: string, extra: Partial<StoredToolMessage> = {}): StoredToolMessage => ({
  id,
  role: 'tool',
  content,
  toolCallId: callId,
  toolName: 'read_file',
  turnId: 't',
  at,
  ok: true,
  ...extra,
});

/** One step: a call and its result. */
function step(n: number, chars: number, opts: { name?: string; args?: Record<string, unknown>; extra?: Partial<StoredToolMessage> } = {}): StoredMessage[] {
  const name = opts.name ?? 'read_file';
  const args = opts.args ?? { path: `file${n}.md` };
  return [
    assistant(`a${n}`, [{ id: `c${n}`, name, args }]),
    result(`r${n}`, `c${n}`, String(n % 10).repeat(chars), { toolName: name, durable: { path: `file${n}.md`, startLine: 1, endLine: 100 }, ...opts.extra }),
  ];
}

/** Pressure of the request the marks would produce, against a budget in characters. */
function pressureOf(view: StoredMessage[], budgetChars: number): { measure: (marks: ContextMarks) => number; calls: () => number } {
  let calls = 0;
  return {
    measure: (marks) => {
      calls += 1;
      return JSON.stringify(renderRequest({ system: 'S', history: view, marks, strictAlternation: false })).length / budgetChars;
    },
    calls: () => calls,
  };
}

const body = (view: StoredMessage[], marks: ContextMarks, note?: string): string =>
  JSON.stringify(renderRequest({ system: 'S', history: view, marks, strictAlternation: false, ...(note !== undefined ? { note } : {}) }));

describe('retention by pressure (P-245)', () => {
  it('evicts nothing while the conversation fits: six 4 KB reads stay whole through twenty steps', () => {
    const retention = createRetention(T);
    const view: StoredMessage[] = [user('u1')];
    for (let n = 1; n <= 6; n += 1) view.push(...step(n, 4000));
    for (let n = 7; n <= 20; n += 1) {
      view.push(...step(n, 100));
      const { measure } = pressureOf(view, 60_000);
      const applied = retention.apply(view, measure, n);
      expect(applied.changed).toBe(false);
      expect(applied.marks).toEqual(emptyMarks());
    }
    // Age alone never evicts: the oldest read is still whole after twenty steps.
    expect(body(view, emptyMarks())).toContain('1'.repeat(4000));
  });

  it('touches nothing just under the high mark and evicts in one batch down to the low mark once past it', () => {
    const view: StoredMessage[] = [user('u1')];
    for (let n = 1; n <= 10; n += 1) view.push(...step(n, 4000));
    const size = body(view, emptyMarks()).length;

    const under = createRetention(T);
    expect(under.apply(view, pressureOf(view, size / 0.89).measure, 10).changed).toBe(false);

    const retention = createRetention(T);
    const { measure } = pressureOf(view, size / 0.95);
    const applied = retention.apply(view, measure, 10);
    expect(applied.changed).toBe(true);
    const after = measure(applied.marks);
    expect(after).toBeLessThanOrEqual(T.low);
    // No more than needed: with one stub fewer the request would still be over the low mark.
    const ids = Object.keys(applied.marks.stubbed);
    const fewer: ContextMarks = { ...applied.marks, stubbed: Object.fromEntries(ids.slice(0, -1).map((id) => [id, applied.marks.stubbed[id]!])) };
    expect(measure(fewer)).toBeGreaterThan(T.low);
    // Least recently used first: the oldest results went, in order.
    expect(ids).toEqual(ids.map((_, i) => `r${i + 1}`));
  });

  it('never evicts the latest step, even when everything else is not enough', () => {
    const view: StoredMessage[] = [user('u1'), ...step(1, 3000), ...step(2, 3000), ...step(3, 50_000)];
    const retention = createRetention(T);
    const applied = retention.apply(view, pressureOf(view, 20_000).measure, 3);
    expect(applied.marks.stubbed['r3']).toBeUndefined();
    expect(Object.keys(applied.marks.stubbed).sort()).toEqual(['r1', 'r2']);
  });

  it('keeps the last results protected when a retry added none (a cut-off call, an empty reply)', () => {
    const view: StoredMessage[] = [
      user('u1'),
      ...step(1, 5000),
      ...step(2, 5000),
      // A reply whose call was cut off: no result follows it.
      assistant('a3', [{ id: 'c3', name: 'write_file', argsText: '{"path":"x', truncated: true }]),
    ];
    const applied = createRetention(T).apply(view, pressureOf(view, 8000).measure, 3);
    expect(Object.keys(applied.marks.stubbed)).toEqual(['r1']);
  });

  it('leaves results under 600 characters alone', () => {
    const view: StoredMessage[] = [user('u1'), ...step(1, T.minEvictChars), ...step(2, T.minEvictChars + 1), ...step(3, 5000), ...step(4, 10)];
    const applied = createRetention(T).apply(view, pressureOf(view, 4000).measure, 4);
    expect(applied.marks.stubbed['r1']).toBeUndefined();
    expect(applied.marks.stubbed['r2']).toBeDefined();
  });

  it('orders classes: a superseded copy and failed payloads go first, files read twice go last', () => {
    const view: StoredMessage[] = [
      user('u1'),
      // A file the model keeps coming back to: two different ranges of it.
      ...step(1, 3000, { args: { path: 'hot.md', startLine: 1 } }),
      ...step(2, 3000, { args: { path: 'hot.md', startLine: 200 } }),
      ...step(3, 3000),
      ...step(4, 3000, { name: 'run_command', args: { command: 'build' }, extra: { ok: false, durable: undefined } }),
      ...step(5, 3000, { args: { path: 'again.md' } }),
      ...step(6, 3000, { args: { path: 'again.md' } }),
      ...step(7, 100),
    ];
    const order: string[] = [];
    const seen = new Set<string>();
    const retention = createRetention(T);
    // A budget so tight that every candidate is taken; the order of marking is the order of the classes.
    retention.apply(
      view,
      (marks) => {
        for (const id of Object.keys(marks.stubbed)) {
          if (!seen.has(id)) {
            seen.add(id);
            order.push(id);
          }
        }
        return Object.keys(marks.stubbed).length === 0 ? 2 : 2 - Object.keys(marks.stubbed).length * 0.3;
      },
      7,
    );
    const applied = retention.apply(view, () => 0, 7);
    expect(applied.marks.stubbed['r5']).toMatchObject({ reason: 'superseded' });
    expect(applied.marks.stubbed['r6']?.reason ?? 'pressure').toBe('pressure');
    const rank = (id: string): number => Object.keys(applied.marks.stubbed).indexOf(id);
    expect(rank('r5')).toBeLessThan(rank('r4'));
    expect(rank('r4')).toBeLessThan(rank('r3'));
    expect(rank('r3')).toBeLessThan(rank('r1'));
    expect(rank('r3')).toBeLessThan(rank('r2'));
  });

  it('shortens a search result before it stubs it', () => {
    const hits = Array.from({ length: 30 }, (_, i) => `notes/file${i}.md:${i}: ${'match '.repeat(60)}`).join('\n');
    const view: StoredMessage[] = [
      user('u1'),
      assistant('a1', [{ id: 'c1', name: 'search_files', args: { query: 'match' } }]),
      result('r1', 'c1', hits, { toolName: 'search_files' }),
      ...step(2, 200),
    ];
    const size = body(view, emptyMarks()).length;
    const shortened = body(view, { ...emptyMarks(), shortened: { r1: true } }).length;
    // A budget the shortened form satisfies: the stub is not needed.
    const gentle = createRetention(T).apply(view, pressureOf(view, shortened / 0.7).measure, 2);
    expect(size / (shortened / 0.7)).toBeGreaterThan(T.high);
    expect(gentle.marks.shortened).toEqual({ r1: true });
    expect(gentle.marks.stubbed).toEqual({});
    expect(body(view, gentle.marks)).toContain('notes/file29.md:29:');
    // A tighter one takes the stub as well.
    const hard = createRetention(T).apply(view, pressureOf(view, shortened / 1.5).measure, 2);
    expect(hard.marks.stubbed['r1']).toBeDefined();
    expect(shortenSearchResult('x'.repeat(500)).split('\n')[1]).toHaveLength(140);
  });

  it('clips long call arguments of old steps as part of the same pass (P-248)', () => {
    const view: StoredMessage[] = [
      user('u1'),
      assistant('a1', [{ id: 'c1', name: 'write_file', args: { path: 'big.md', content: 'W'.repeat(9000) } }]),
      result('r1', 'c1', 'Wrote big.md', { toolName: 'write_file' }),
      ...step(2, 300),
    ];
    const applied = createRetention(T).apply(view, pressureOf(view, 6000).measure, 2);
    expect(applied.marks.argsClipped).toEqual({ a1: true });
    const sent = body(view, applied.marks);
    expect(sent).not.toContain('W'.repeat(401));
    expect(sent).toContain('big.md');
    expect(capArguments({ path: 'a.md', content: 'x'.repeat(T.argHeadChars * 2) }, T.argHeadChars)).toBeUndefined();
  });
});

describe('sticky marks and batching (P-246, P-247)', () => {
  it('keeps request N a byte prefix of request N+1 while no new eviction happens', () => {
    const retention = createRetention(T);
    const view: StoredMessage[] = [user('u1')];
    for (let n = 1; n <= 8; n += 1) view.push(...step(n, 4000));
    const budget = body(view, emptyMarks()).length / 0.95;
    let marks = retention.apply(view, pressureOf(view, budget).measure, 8).marks;
    expect(Object.keys(marks.stubbed).length).toBeGreaterThan(0);

    let previous = body(view, marks);
    let passes = 0;
    for (let n = 9; n <= 30; n += 1) {
      view.push(...step(n, 400));
      const applied = retention.apply(view, pressureOf(view, budget).measure, n);
      const next = body(view, applied.marks);
      if (applied.changed) passes += 1;
      else {
        // Drop the closing bracket of the JSON array: everything before it must be unchanged.
        expect(next.startsWith(previous.slice(0, -1))).toBe(true);
        expect(applied.marks).toBe(marks);
      }
      marks = applied.marks;
      previous = next;
    }
    // The transcript regrew from the low mark to the high mark at most once in these steps.
    expect(passes).toBeLessThanOrEqual(1);
  });

  it('holds the prefix with a note folded into the last result', () => {
    const view: StoredMessage[] = [user('u1'), ...step(1, 900), ...step(2, 900)];
    const first = renderRequest({ system: 'S', history: view, marks: emptyMarks(), strictAlternation: false, note: 'NOTE 1' });
    view.push(...step(3, 900));
    const second = renderRequest({ system: 'S', history: view, marks: emptyMarks(), strictAlternation: false, note: 'NOTE 2' });
    // The note sat in the last message only, so all but that message is a prefix of the next request.
    expect(JSON.stringify(second.slice(0, first.length - 1))).toBe(JSON.stringify(first.slice(0, -1)));
    expect(second[first.length - 1]?.content).toBe('2'.repeat(900));
  });

  it('does not run a pass that would reclaim too little, and does not ask again until the transcript has regrown', () => {
    // Everything large sits in the protected latest step: there is next to nothing to gain.
    const view: StoredMessage[] = [user('u1'), ...step(1, 700), ...step(2, 60_000)];
    const retention = createRetention(T);
    const budget = body(view, emptyMarks()).length / 0.95;
    expect(retention.apply(view, pressureOf(view, budget).measure, 2)).toEqual({ changed: false, marks: emptyMarks() });
    // The same on the next step: still no one-message pass.
    expect(retention.apply(view, pressureOf(view, budget).measure, 3)).toEqual({ changed: false, marks: emptyMarks() });
  });

  it('after a pass that could not reach the low mark, waits until enough new output can go', () => {
    // What the user pasted is never evicted, and here it is most of the request.
    const view: StoredMessage[] = [user('u1', 'P'.repeat(30_000)), ...step(1, 6000), ...step(2, 6000), ...step(3, 100)];
    const retention = createRetention(T);
    const budget = 30_000;
    const first = retention.apply(view, pressureOf(view, budget).measure, 3);
    expect(Object.keys(first.marks.stubbed)).toEqual(['r1', 'r2']);
    expect(pressureOf(view, budget).measure(first.marks)).toBeGreaterThan(T.high);

    // Two small steps later one 800-character result could go: about 2 % of the budget. Not worth losing the cache for.
    view.push(...step(4, 800), ...step(5, 800));
    const second = retention.apply(view, pressureOf(view, budget).measure, 5);
    expect(second).toEqual({ changed: false, marks: first.marks });

    // Once several have piled up the pass is made, in one batch.
    view.push(...step(6, 800), ...step(7, 800), ...step(8, 800));
    const third = retention.apply(view, pressureOf(view, budget).measure, 8);
    expect(third.changed).toBe(true);
    expect(Object.keys(third.marks.stubbed)).toEqual(['r1', 'r2', 'r4', 'r5', 'r6', 'r7']);
  });

  it('round-trips its marks and its hysteresis through serialize and load, and survives a damaged file', () => {
    const view: StoredMessage[] = [user('u1')];
    for (let n = 1; n <= 8; n += 1) view.push(...step(n, 4000));
    const budget = body(view, emptyMarks()).length / 0.95;
    const first = createRetention(T);
    const marks = first.apply(view, pressureOf(view, budget).measure, 8).marks;

    const second = createRetention(T);
    second.load(first.serialize());
    const again = second.apply(view, pressureOf(view, budget).measure, 9);
    expect(again.changed).toBe(false);
    expect(again.marks).toEqual(marks);
    expect(body(view, again.marks)).toBe(body(view, marks));

    const third = createRetention(T);
    third.load('{"version":1,"marks":{"stubbed":{"x":"nonsense","y":{"reason":"other","chars":5}},"argsClipped":7}');
    third.load('not json');
    third.load('{"version":1,"marks":{"stubbed":{"x":"nonsense","y":{"reason":"other","chars":5}},"argsClipped":7}}');
    expect(third.apply(view, () => 0, 1).marks).toEqual({ stubbed: { y: { reason: 'pressure', chars: 5 } }, argsClipped: {} });
  });
});

describe('duplicates (P-249)', () => {
  it('never collapses a duplicate inside the protected tail, and collapses nothing without pressure', () => {
    const same = { path: 'same.md' };
    const view: StoredMessage[] = [
      user('u1'),
      ...step(1, 3000),
      // The latest step read the same file twice.
      assistant('a2', [
        { id: 'c2', name: 'read_file', args: same },
        { id: 'c3', name: 'read_file', args: same },
      ]),
      result('r2', 'c2', 'S'.repeat(3000)),
      result('r3', 'c3', 'S'.repeat(3000)),
    ];
    expect(createRetention(T).apply(view, pressureOf(view, 1_000_000).measure, 2).marks).toEqual(emptyMarks());
    const applied = createRetention(T).apply(view, pressureOf(view, 5000).measure, 2);
    expect(applied.marks.stubbed['r2']).toBeUndefined();
    expect(applied.marks.stubbed['r3']).toBeUndefined();
  });

  it('marks an older copy of a repeated call as superseded once pressure calls for a pass', () => {
    const view: StoredMessage[] = [user('u1'), ...step(1, 4000, { args: { path: 'same.md' } }), ...step(2, 500), ...step(3, 4000, { args: { path: 'same.md' } }), ...step(4, 100)];
    const applied = createRetention(T).apply(view, pressureOf(view, 9000).measure, 4);
    expect(applied.marks.stubbed['r1']).toEqual({ reason: 'superseded', chars: 4000 });
    expect(body(view, applied.marks)).toContain('The same call was made again later; its newer result is further down.');
  });
});

describe('placeholders (P-208, P-251)', () => {
  const mark = { reason: 'pressure' as const, chars: 4321 };

  it('points a read at its file and lines and never tells the model to read an unchanged file again', () => {
    const text = placeholderFor(result('r1', 'c1', 'x', { durable: { path: 'docs/plan.md', startLine: 10, endLine: 80 } }), mark);
    expect(text).toBe(
      "[read_file 'docs/plan.md' lines 10-80 (4,321 characters): no longer shown, to save room. The file still holds this content. If you need its exact text, read only the lines you need.]",
    );
    expect(text).not.toMatch(/read (it|the file) again|call read_file again|re-read/i);
    // A read has its file: it is never pointed at a second copy.
    const both = placeholderFor(result('r1', 'c1', 'x', { durable: { path: 'docs/plan.md' }, spill: '/scratch/s/spill-1.txt' }), mark);
    expect(both).not.toContain('spill');
  });

  it('names the saved copy for output that has no file of its own', () => {
    const text = placeholderFor(result('r1', 'c1', 'out', { toolName: 'run_command', spill: '/scratch/s/spill-1.txt' }), mark);
    expect(text).toContain("read_file '/scratch/s/spill-1.txt'");
    expect(text).toContain('Do not repeat the call for facts you already have.');
  });

  it('keeps the start of a result that can be recovered from nowhere, and of an error', () => {
    const lost = placeholderFor(result('r1', 'c1', 'Total due:   1,250.00 EUR\nmore', { toolName: 'web_fetch' }), mark);
    expect(lost).toBe('[web_fetch result (4,321 characters): no longer shown, to save room. It began: "Total due: 1,250.00 EUR more"]');
    const failed = placeholderFor(result('r1', 'c1', 'Error: file not found', { toolName: 'run_command', ok: false }), mark);
    expect(failed).toContain('[run_command error (4,321 characters)');
    expect(failed).toContain('It began: "Error: file not found"');
  });

  it("takes the read tracker's word on whether the file changed, and tells it which reads left the view", async () => {
    const view: StoredMessage[] = [user('u1'), ...step(1, 4000), ...step(2, 4000, { name: 'run_command', args: { command: 'x' }, extra: { durable: undefined } }), ...step(3, 100)];
    const retention = createRetention(T);
    retention.apply(view, pressureOf(view, 5000).measure, 3);
    const evicted: string[] = [];
    let state = 'Unchanged since it was read.';
    const tracker: Pick<ReadTracker, 'markEvicted' | 'placeholder'> = {
      markEvicted: (id) => void evicted.push(id),
      placeholder: (id) => Promise.resolve(`[read_file file1.md (${id}): no longer shown. ${state}]`),
    };
    const settled = await retention.settle!(view, tracker);
    expect(settled.changed).toBe(true);
    // Only the read is the tracker's business; the command output keeps the renderer's wording.
    expect(evicted).toEqual(['r1']);
    expect(settled.marks.stubbed['r1']?.text).toBe('[read_file file1.md (r1): no longer shown. Unchanged since it was read.]');
    expect(settled.marks.stubbed['r2']?.text).toBeUndefined();
    expect(body(view, settled.marks)).toContain('Unchanged since it was read.');

    // Nothing changed: the same marks object, so the request prefix is the same bytes.
    const again = await retention.settle!(view, tracker);
    expect(again).toEqual({ changed: false, marks: settled.marks });
    expect(evicted).toEqual(['r1']);

    // The file changed on disk: the placeholder says so from the next request on.
    state = 'The file has changed since: read it again before relying on it.';
    const stale = await retention.settle!(view, tracker);
    expect(stale.marks.stubbed['r1']?.text).toContain('has changed since');
    expect(retention.apply(view, () => 0, 4).marks).toBe(stale.marks);
  });
});

describe('saved marks at the next turn, with a tracker that never saw the reads (P-246, P-251)', () => {
  it('keeps the stub that names the file and the lines, and leaves the request prefix as it was', async () => {
    const view: StoredMessage[] = [user('u1'), ...step(1, 4000), ...step(2, 4000), ...step(3, 100)];
    // Turn 1: the real read tracker saw the read, and words the stub.
    const disk = new Map([['/ws/a.txt', 'alpha']]);
    const io = { hashFile: (abs: string) => Promise.resolve(disk.has(abs) ? `h:${disk.get(abs) ?? ''}` : null) };
    const first = createRetention(T);
    first.apply(view, pressureOf(view, 5000).measure, 3);
    const seen = createReadTracker(io);
    seen.afterRead('/ws/a.txt', { startLine: 1, endLine: 200 }, 'h:alpha', 'r1');
    const turnOne = await first.settle!(view, seen);
    const stub = turnOne.marks.stubbed['r1']?.text ?? '';
    expect(stub).toContain('A read of /ws/a.txt lines 1 to 200 was here');
    expect(stub).toContain('The file has not changed since.');
    const sentInTurnOne = body(view, turnOne.marks);

    // Next user message (or the app restarted): the marks are loaded, the tracker is new.
    const second = createRetention(T);
    second.load(first.serialize());
    const fresh = createReadTracker(io);
    const turnTwo = await second.settle!(view, fresh);
    expect(turnTwo.changed).toBe(false);
    expect(turnTwo.marks.stubbed['r1']?.text).toBe(stub);
    expect(body(view, turnTwo.marks)).toBe(sentInTurnOne);
    expect(body(view, turnTwo.marks)).not.toContain('This result was removed to save room.');
  });
});

describe('no optional feature is needed (P-265)', () => {
  it('sheds weight for a plain history with no durable copies, no spill files, no tracker and no notes', () => {
    const view: StoredMessage[] = [user('u1')];
    for (let n = 1; n <= 6; n += 1) {
      view.push(assistant(`a${n}`, [{ id: `c${n}`, name: 'web_fetch', args: { url: `https://example.com/${n}` } }]));
      // As a history built without this module's own reader would be: no ok flag, no durable, no spill.
      view.push({ id: `r${n}`, role: 'tool', content: 'p'.repeat(5000), toolCallId: `c${n}`, turnId: 't', at });
    }
    const retention = createRetention(T);
    expect(retention.settle).toBeDefined();
    const { measure } = pressureOf(view, 20_000);
    const applied = retention.apply(view, measure, 6);
    expect(applied.changed).toBe(true);
    expect(measure(applied.marks)).toBeLessThanOrEqual(T.low);
    expect(body(view, applied.marks)).toContain('[tool result (5,000 characters): no longer shown, to save room.');
  });
});
