import { describe, expect, it } from 'vitest';
import { createContextBudget } from '../../src/agent-host/context/budget';
import type { ContextBudget, ContextMeasure } from '../../src/agent-host/context/budget';
import {
  MECHANICAL_HEADING,
  RETRY_NUDGE,
  SUMMARY_END,
  SUMMARY_GUARD_OPEN,
  SUMMARY_HEADING,
  TRANSCRIPT_TRAILER,
  compactIfNeeded,
  progressNote,
  renderTranscript,
  validateSummary,
} from '../../src/agent-host/context/compaction';
import type { CompactionDeps, CompactionState } from '../../src/agent-host/context/compaction';
import { renderRequest, toStoredMessages } from '../../src/agent-host/context/requestRenderer';
import { createRetention, emptyMarks } from '../../src/agent-host/context/retention';
import type { CompactionRecord, StoredMessage, TranscriptRecord, TrimRecord } from '../../src/agent-host/contracts';
import { STANDARD_PROFILE } from '../../src/agent-host/profile';
import { createLedger } from '../../src/agent-host/runs/ledger';
import type { ChatMessage, StreamEvent } from '../../src/shared/events';

const P = STANDARD_PROFILE.compaction;
const at = '2026-03-01T09:00:00.000Z';

const GOOD = [
  '## Active Task',
  'Finish the March invoice summary for Acme and save it as reports/march.md.',
  '',
  '## Completed Actions',
  '1. Read invoices/acme-0301.md and invoices/acme-0315.md.',
  '2. Created reports/draft.md with the two totals.',
  '',
  '## In Progress',
  'The VAT line is not yet added to reports/draft.md.',
  '',
  '## Files',
  'reports/draft.md; scratch/session-1/spill-0000000000001-0001-run-command.txt',
].join('\n');

/** A history of `turns` question-and-tool rounds, each with a tool result of `resultChars`. */
function history(turns: number, resultChars = 3000): StoredMessage[] {
  const out: StoredMessage[] = [];
  for (let n = 1; n <= turns; n += 1) {
    out.push({ id: `u${n}`, role: 'user', content: `Question ${n} about the invoices`, turnId: `t${n}`, at });
    out.push({ id: `a${n}`, role: 'assistant', content: `Looking at file ${n}.`, turnId: `t${n}`, at, toolCalls: [{ id: `c${n}`, name: 'read_file', args: { path: `invoices/${n}.md` } }] });
    out.push({ id: `r${n}`, role: 'tool', content: `LINE${n} `.repeat(Math.ceil(resultChars / 6)), toolCallId: `c${n}`, toolName: 'read_file', turnId: `t${n}`, at });
    out.push({ id: `b${n}`, role: 'assistant', content: `Answer ${n}.`, turnId: `t${n}`, at });
  }
  return out;
}

interface Script {
  text?: string;
  finish?: 'stop' | 'length' | 'error';
  reasoning?: string;
  error?: boolean;
}

function harness(script: Script[], extra: Partial<CompactionDeps> = {}) {
  const requests: { messages: ChatMessage[]; maxOutputTokens: number | undefined }[] = [];
  const logs: string[] = [];
  const events: StreamEvent[] = [];
  let ids = 0;
  const deps: CompactionDeps = {
    async *complete(req): AsyncIterable<StreamEvent> {
      requests.push({ messages: req.messages, maxOutputTokens: req.maxOutputTokens });
      const step = script[requests.length - 1] ?? { text: GOOD };
      await Promise.resolve();
      if (step.error === true) {
        yield { type: 'error', error: { kind: 'network', message: 'down' } };
        yield { type: 'finish', reason: 'error' };
        return;
      }
      if (step.reasoning !== undefined) yield { type: 'reasoning-delta', text: step.reasoning };
      if (step.text !== undefined) yield { type: 'text-delta', text: step.text };
      yield { type: 'finish', reason: step.finish ?? 'stop' };
    },
    profile: P,
    newId: () => `id-${(ids += 1)}`,
    now: () => new Date(at),
    log: (message) => void logs.push(message),
    emit: (event) => void events.push(event),
    ...extra,
  };
  return { deps, requests, logs, events };
}

/** A budget whose pressure is whatever the test says. */
function stateFor(messages: StoredMessage[], pressure: number, extra: Partial<CompactionState> = {}): CompactionState {
  const real = createContextBudget({ window: 65_536, thinking: false, windowSource: 'measured' });
  const measure: ContextMeasure = { system: 0, tools: 0, messages: Math.round(pressure * 1000), note: 0, overhead: 0, used: Math.round(pressure * 1000), budget: 1000 };
  const budget: ContextBudget = Object.assign(Object.create(real) as ContextBudget, {
    pressure: (m: ContextMeasure) => m.used / m.budget,
    wouldOverflow: (m: ContextMeasure) => m.used > m.budget,
  });
  return { sessionId: 's1', turnId: 'turn-9', history: messages, measure, budget, ledger: createLedger(), afterOverflow: false, signal: new AbortController().signal, ...extra };
}

describe('validateSummary (P-255)', () => {
  it('accepts a summary that opens with the required heading and has some length', () => {
    expect(validateSummary(GOOD, 40_000)).toEqual({ ok: true });
    expect(validateSummary(`Here is the summary:\n\n${GOOD}`, 40_000)).toEqual({ ok: true });
  });

  it('rejects the one-sentence continuations that replaced hundreds of messages in the earlier project', () => {
    for (const bad of ['Let me verify the final state of the code and run the full gate.', '', '   ', 'I cannot help with that.']) {
      expect(validateSummary(bad, 200_000).ok, bad).toBe(false);
    }
  });

  it('rejects a heading that only appears far into the reply', () => {
    expect(validateSummary(`${'Thinking about what to write. '.repeat(20)}\n${GOOD}`, 40_000).ok).toBe(false);
  });

  it('wants a minimum length relative to what is replaced, with a cap', () => {
    const short = `${SUMMARY_HEADING}\nDo the report.`;
    expect(validateSummary(short, 2000)).toEqual({ ok: true });
    expect(validateSummary(short, 200_000).ok).toBe(false);
    // The floor stops growing: a very long conversation does not demand an essay.
    const sixHundred = `${SUMMARY_HEADING}\n${'x'.repeat(600)}`;
    expect(validateSummary(sixHundred, 50_000_000)).toEqual({ ok: true });
  });

  it('rejects a summary longer than what it replaces', () => {
    expect(validateSummary(`${SUMMARY_HEADING}\n${'x'.repeat(500)}`, 300).ok).toBe(false);
  });
});

describe('compactIfNeeded: when it runs (P-252, P-253, P-254)', () => {
  it('does nothing under the threshold and makes no model call', async () => {
    const h = harness([]);
    expect(await compactIfNeeded(h.deps, stateFor(history(10), P.at - 0.01))).toEqual({ compacted: false });
    expect(h.requests).toHaveLength(0);
    expect(h.events).toHaveLength(0);
  });

  it('is only ever asked for by the caller: the module holds no timer and no after-reply hook', async () => {
    // Runs where a turn starts, on the state it is given, and returns a record; it never appends or schedules anything itself.
    const h = harness([{ text: GOOD }]);
    const messages = history(10);
    const before = JSON.stringify(messages);
    const result = await compactIfNeeded(h.deps, stateFor(messages, 0.9));
    expect(result.compacted).toBe(true);
    expect(JSON.stringify(messages)).toBe(before);
  });

  it('keeps the most recent 8 messages at about 85 % and summarises the rest', async () => {
    const h = harness([{ text: GOOD }]);
    const messages = history(10);
    const result = await compactIfNeeded(h.deps, stateFor(messages, P.at));
    const record = result.record as CompactionRecord;
    expect(record.kind).toBe('compaction');
    expect(record.replacedCount).toBe(messages.length - P.keepRecent);
    expect(record.hidesThroughId).toBe(messages[messages.length - P.keepRecent - 1]?.id);
    expect(record).toMatchObject({ id: 'id-1', turnId: 'turn-9', at });
    expect(h.events).toEqual([{ type: 'status', kind: 'compacting', text: expect.any(String) as string }]);
    expect(result.notice).toBe('Earlier messages were summarised to save space.');
  });

  it('keeps only 4 after an overflow, and never starts what is kept with an orphaned tool result', async () => {
    const h = harness([{ text: GOOD }]);
    const messages = history(10);
    const result = await compactIfNeeded(h.deps, stateFor(messages, 0.5, { afterOverflow: true }));
    const record = result.record as CompactionRecord;
    expect(record.replacedCount).toBe(messages.length - P.keepOnOverflow);

    // Four kept would start on a tool result: the cut moves back to its call.
    const odd = history(4).slice(0, 14);
    expect(odd.slice(-P.keepOnOverflow)[0]?.role).toBe('tool');
    const h2 = harness([{ text: GOOD }]);
    const r2 = (await compactIfNeeded(h2.deps, stateFor(odd, 0.5, { afterOverflow: true }))).record as CompactionRecord;
    expect(r2.hidesThroughId).toBe('u3');
    expect(r2.replacedCount).toBe(9);
  });

  it('comes after eviction: when stubbing old tool output is enough, no summary is made (P-252)', async () => {
    const messages = history(12, 6000);
    const budget = createContextBudget({ window: 32_768, thinking: false, windowSource: 'measured' });
    const measureWith = (marks = emptyMarks()): ContextMeasure => budget.measure(renderRequest({ system: 'S', history: messages, marks, strictAlternation: false }), []);
    const before = measureWith();
    expect(budget.pressure(before)).toBeGreaterThan(STANDARD_PROFILE.retention.high);

    // Summarising first would spend a slow model call on output that can simply be read back.
    const direct = harness([{ text: GOOD }]);
    const state = (measure: ContextMeasure): CompactionState => ({ sessionId: 's1', turnId: 't', history: messages, measure, budget, ledger: createLedger(), afterOverflow: false, signal: new AbortController().signal });
    expect((await compactIfNeeded(direct.deps, state(before))).compacted).toBe(true);
    expect(direct.requests).toHaveLength(1);

    const retention = createRetention(STANDARD_PROFILE.retention);
    const applied = retention.apply(messages, (marks) => budget.pressure(measureWith(marks)), 1);
    expect(applied.changed).toBe(true);
    const after = measureWith(applied.marks);
    expect(budget.pressure(after)).toBeLessThan(P.at);
    const h = harness([{ text: GOOD }]);
    expect(await compactIfNeeded(h.deps, state(after))).toEqual({ compacted: false });
    expect(h.requests).toHaveLength(0);
  });

  it('does not spend a model call on a history too small to be worth it', async () => {
    const h = harness([]);
    expect(await compactIfNeeded(h.deps, stateFor(history(4, 60), 0.9))).toEqual({ compacted: false });
    expect(h.requests).toHaveLength(0);
  });

  it('does nothing when it was stopped', async () => {
    const h = harness([]);
    const stopped = new AbortController();
    stopped.abort();
    expect(await compactIfNeeded(h.deps, stateFor(history(10), 0.95, { signal: stopped.signal }))).toEqual({ compacted: false });
  });
});

describe('compactIfNeeded: what the summariser is given (P-254, P-257, P-258)', () => {
  it('sends fixed sections, clips tool output to 1,000 characters and restates the instruction after the transcript', async () => {
    const h = harness([{ text: GOOD }]);
    await compactIfNeeded(h.deps, stateFor(history(10), 0.9));
    const [system, user] = h.requests[0]?.messages ?? [];
    expect(system?.role).toBe('system');
    for (const heading of ['## Active Task', '## Completed Actions', '## In Progress', '## Blocked', '## Decisions', '## Files']) {
      expect(system?.content as string, heading).toContain(heading);
    }
    expect(system?.content as string).toContain('PAST tense');
    expect(system?.content as string).toContain('scratch-folder path, copied exactly');
    const payload = user?.content as string;
    expect(payload.endsWith(TRANSCRIPT_TRAILER)).toBe(true);
    expect(payload.indexOf('CONVERSATION TO SUMMARISE')).toBeLessThan(payload.indexOf('[End of transcript.'));
    expect(payload).toContain(`[... ${3000 - P.toolClipChars} more characters ...]`);
    expect(payload).not.toContain('LINE1 '.repeat(200));
    expect(payload).toContain('assistant [called read_file({"path":"invoices/1.md"})]');
    // The newest request is quoted for the Active Task section even though it is not in the part being replaced.
    expect(payload).toContain('Question 10 about the invoices');
    expect(h.requests[0]?.maxOutputTokens).toBeGreaterThan(0);
  });

  it('clips only tool output: what the user and the model said goes whole', () => {
    const long = 'w'.repeat(5000);
    const text = renderTranscript(
      [
        { id: 'u', role: 'user', content: long, turnId: 't', at },
        { id: 'r', role: 'tool', content: long, toolCallId: 'c', toolName: 'run_command', turnId: 't', at },
      ],
      P.toolClipChars,
    );
    expect(text).toContain(`user: ${long}`);
    expect(text).toContain(`tool run_command: ${'w'.repeat(1000)}\n[... 4000 more characters ...]`);
  });

  it('feeds a transcript larger than the summariser window in pieces, folding each into the summary so far', async () => {
    const long = `${GOOD}\n\n## Decisions\n${'The owner wants totals in euros with VAT shown on its own line. '.repeat(6)}`;
    const h = harness(Array.from({ length: 12 }, () => ({ text: long })), { summariserWindow: 12_000 });
    const messages = history(40);
    const result = await compactIfNeeded(h.deps, stateFor(messages, 0.9));
    expect(result.compacted).toBe(true);
    expect(h.requests.length).toBeGreaterThan(1);
    expect(h.requests[0]?.messages[1]?.content as string).toContain('CONVERSATION TO SUMMARISE');
    for (const request of h.requests.slice(1)) {
      expect(request.messages[1]?.content as string).toContain('SUMMARY SO FAR:\n## Active Task');
      expect(request.messages[1]?.content as string).toContain('NEWER MESSAGES TO FOLD IN:');
    }
    // Nothing is skipped: every replaced round reaches the summariser in exactly one piece.
    const all = h.requests.map((r) => r.messages[1]?.content as string).join('\n');
    for (let n = 1; n <= 38; n += 1) expect(all.split(`user: Question ${n} about`).length - 1, `round ${n}`).toBe(1);
    expect((result.record as CompactionRecord).replacedCount).toBe(messages.length - P.keepRecent);
  });
});

describe('compactIfNeeded: the stored summary (P-258, P-259, P-260, P-261)', () => {
  it('wraps the summary in a reference-only guard and says where notes, the task list and scratch files survive', async () => {
    const h = harness([{ text: GOOD }], { survives: { scratchDir: '/data/scratch/s1', workspaceRoot: '/docs/waivebot/assistant' } });
    const record = (await compactIfNeeded(h.deps, stateFor(history(10), 0.9))).record as CompactionRecord;
    expect(record.summary.startsWith(SUMMARY_GUARD_OPEN)).toBe(true);
    expect(record.summary).toContain("The user's LATEST message always takes precedence");
    expect(record.summary).toContain('written 2026-03-01');
    expect(record.summary).not.toMatch(/\d\d:\d\d/);
    expect(record.summary).toContain(GOOD);
    expect(record.summary).toContain('your pinned notes and your task list');
    expect(record.summary).toContain('/data/scratch/s1');
    expect(record.summary).toContain('/docs/waivebot/assistant');
    expect(record.summary.indexOf(GOOD)).toBeLessThan(record.summary.indexOf('[waivebot, not the user]'));
    expect(record.summary.endsWith(SUMMARY_END)).toBe(true);
  });

  it('is one appended record that both stores the summary and hides the originals, rendered as a user-role message', async () => {
    const h = harness([{ text: GOOD }]);
    const records: TranscriptRecord[] = [];
    for (let n = 1; n <= 10; n += 1) {
      records.push({ kind: 'user', id: `u${n}`, turnId: `t${n}`, at, content: `Question ${n} ${'q'.repeat(900)}` });
      records.push({ kind: 'assistant', id: `a${n}`, turnId: `t${n}`, at, model: 'p/m', content: `Answer ${n} ${'a'.repeat(900)}`, finish: 'stop' });
    }
    const before = toStoredMessages(records);
    const result = await compactIfNeeded(h.deps, stateFor(before, 0.9));
    expect(result.record).toBeDefined();
    // The one append: nothing else changes in the transcript.
    const after = toStoredMessages([...records, result.record as CompactionRecord]);
    expect(after).toHaveLength(P.keepRecent + 1);
    expect(after[0]).toMatchObject({ id: 'id-1', role: 'user', kind: 'summary' });
    expect(after.slice(1).map((m) => m.id)).toEqual(before.slice(-P.keepRecent).map((m) => m.id));
    const wire = renderRequest({ system: 'S', history: after, marks: emptyMarks(), strictAlternation: true });
    expect(wire.filter((m) => m.role === 'system')).toHaveLength(1);
    expect(wire[1]?.role).toBe('user');
    expect(wire[1]?.content as string).toContain(SUMMARY_GUARD_OPEN);
  });
});

describe('compactIfNeeded: rejected, cut off and failed summaries (P-255, P-256, P-264)', () => {
  const sentence = 'Let me verify the final state of the files and carry on.';

  it('retries once with a changed prompt and accepts a good second answer', async () => {
    const h = harness([{ text: sentence }, { text: GOOD }]);
    const result = await compactIfNeeded(h.deps, stateFor(history(10), 0.9));
    expect(result.compacted).toBe(true);
    expect(h.requests).toHaveLength(2);
    const first = h.requests[0]?.messages[1]?.content as string;
    const second = h.requests[1]?.messages[1]?.content as string;
    expect(second).toBe(`${first}${RETRY_NUDGE}`);
    expect(second).not.toBe(first);
  });

  it('after two rejections reports it and removes nothing while the request still fits', async () => {
    const h = harness([{ text: sentence }, { text: sentence }]);
    const result = await compactIfNeeded(h.deps, stateFor(history(10), 0.9));
    expect(result).toEqual({ compacted: false, failed: true, notice: 'The earlier conversation could not be summarised this time. Nothing was removed.' });
    expect(h.requests).toHaveLength(2);
    expect(h.logs.join('\n')).toContain('summary rejected twice');
  });

  it('after two rejections falls through to trimming when the request cannot be sent: keeps the last 4, persists the drop, tells user and model', async () => {
    const h = harness([{ text: sentence }, { text: sentence }]);
    const messages = history(10);
    const result = await compactIfNeeded(h.deps, stateFor(messages, 1.2));
    const record = result.record as TrimRecord;
    expect(result.failed).toBe(true);
    expect(record.kind).toBe('trim');
    expect(record.droppedThroughId).toBe(messages[messages.length - P.keepOnOverflow - 1]?.id);
    expect(record.notice).toBe(`${messages.length - 4} earlier messages were left out because the conversation no longer fits what the model can read at once. Their content is no longer available.`);
    expect(result.notice).toBe(record.notice);
  });

  it('retries a cut-off summary with more room, then falls back to the tail of the conversation itself', async () => {
    const h = harness([{ text: '## Active Task\nFinish the', finish: 'length' }, { reasoning: 'thinking for the whole reply', text: '' }]);
    const ledger = createLedger();
    ledger.record({ type: 'tool', name: 'write_file', status: 'ok', ok: true, effect: 'write', written: ['/w/reports/draft.md'], summary: 'Wrote reports/draft.md' });
    const messages = history(10);
    const result = await compactIfNeeded(h.deps, stateFor(messages, 0.9, { ledger }));
    expect(h.requests).toHaveLength(2);
    expect(h.requests[1]?.maxOutputTokens).toBeGreaterThan(h.requests[0]?.maxOutputTokens ?? 0);
    const record = result.record as CompactionRecord;
    // The reduction still happens.
    expect(record.kind).toBe('compaction');
    expect(record.replacedCount).toBe(messages.length - P.keepRecent);
    expect(record.summary).toContain(MECHANICAL_HEADING);
    expect(record.summary).toContain('## Active Task\nQuestion 10 about the invoices');
    expect(record.summary).toContain('/w/reports/draft.md');
    // Word for word from the end of what is replaced, starting at a line.
    expect(record.summary).toContain('assistant: Answer 8.');
    expect(record.summary).not.toContain('Question 1 about');
    expect(result.notice).toContain('could not be written');
  });

  it('treats a failed model call as a failure, not as a summary', async () => {
    const h = harness([{ error: true }]);
    expect(await compactIfNeeded(h.deps, stateFor(history(10), 0.9))).toMatchObject({ compacted: false, failed: true });
    const thrown = harness([], {
      complete: () => {
        throw new Error('no model');
      },
    });
    const result = await compactIfNeeded(thrown.deps, stateFor(history(10), 1.5));
    expect(result.failed).toBe(true);
    expect(result.record?.kind).toBe('trim');
  });
});

describe('memory before a summary (P-281)', () => {
  it('offers the messages about to be replaced to the memory hook first, and writes nothing itself', async () => {
    const order: string[] = [];
    const offered: StoredMessage[][] = [];
    const h = harness([{ text: GOOD }], {
      offerFacts: async (messages) => {
        await Promise.resolve();
        order.push('offer');
        offered.push(messages);
      },
    });
    const complete = h.deps.complete;
    h.deps.complete = (req, signal) => {
      order.push('summarise');
      return complete(req, signal);
    };
    const messages = history(10);
    await compactIfNeeded(h.deps, stateFor(messages, 0.9));
    expect(order).toEqual(['offer', 'summarise']);
    expect(offered[0]?.map((m) => m.id)).toEqual(messages.slice(0, -P.keepRecent).map((m) => m.id));
  });

  it('still summarises when the hook fails, and does not call it when nothing is summarised', async () => {
    let calls = 0;
    const h = harness([{ text: GOOD }], {
      offerFacts: () => {
        calls += 1;
        throw new Error('memory is off');
      },
    });
    expect((await compactIfNeeded(h.deps, stateFor(history(10), 0.9))).compacted).toBe(true);
    expect(await compactIfNeeded(h.deps, stateFor(history(10), 0.2))).toEqual({ compacted: false });
    expect(calls).toBe(1);
  });
});

describe('progressNote (P-263)', () => {
  it('lists what was done in the replaced messages, adds the ledger when it has something, and says how many messages stay in full', () => {
    const ledger = createLedger();
    ledger.record({ type: 'tool', name: 'read_file', status: 'ok', ok: true, effect: 'read', read: ['/w/in.md'], summary: 'Read in.md' });
    ledger.record({ type: 'tool', name: 'write_file', status: 'ok', ok: true, effect: 'write', written: ['/w/out.md'], summary: 'Wrote out.md' });
    const note = progressNote(ledger, 8);
    expect(note.startsWith('[waivebot, not the user]')).toBe(true);
    expect(note).toContain('The last 8 messages are shown in full below.');
    expect(note).toContain('/w/out.md');
    expect(note).toContain('Do not redo finished steps');
    expect(progressNote(createLedger(), 1)).toContain('No tool call has completed yet.');
    expect(progressNote(createLedger(), 1)).toContain('The last message is shown in full below.');
    // Never a budget or a step count the model could start managing.
    expect(note).not.toMatch(/steps? (left|remaining)|budget|tokens/i);
  });

  it('with an empty ledger (a summary is made at a turn\'s first step) it never says nothing was done above finished work', () => {
    const replaced: StoredMessage[] = [];
    for (let n = 1; n <= 3; n += 1) {
      replaced.push({ id: `a${n}`, role: 'assistant', content: '', turnId: 't', at, toolCalls: [{ id: `c${n}`, name: 'write_file', args: { path: `out/${n}.md`, content: 'x' } }] });
      replaced.push({ id: `r${n}`, role: 'tool', content: n === 2 ? 'FAILED: The file could not be written.' : 'DONE: Wrote the file.', toolCallId: `c${n}`, toolName: 'write_file', turnId: 't', at });
    }
    // A call whose result is not among the replaced messages is not listed as done.
    replaced.push({ id: 'a9', role: 'assistant', content: '', turnId: 't', at, toolCalls: [{ id: 'c9', name: 'run_command', args: { command: 'npm test' } }] });
    const note = progressNote(createLedger(), 8, replaced);
    expect(note).not.toContain('No tool call has completed yet.');
    expect(note).toContain('(3 in all)');
    expect(note).toContain('- write_file out/1.md\n- write_file out/2.md (failed)\n- write_file out/3.md');
    expect(note).not.toContain('run_command');
  });

  it('compactIfNeeded after a double cut-off, with the empty ledger of a new turn: the stored summary names the finished calls and the real number of messages kept', async () => {
    const h = harness([{ text: '## Active Task\nFinish the', finish: 'length' }, { text: '## Active Task\nFinish', finish: 'length' }]);
    const messages = history(10);
    const result = await compactIfNeeded(h.deps, stateFor(messages, 0.9));
    const record = result.record as CompactionRecord;
    expect(record.kind).toBe('compaction');
    expect(record.summary).toContain(MECHANICAL_HEADING);
    expect(record.summary).not.toContain('No tool call has completed yet.');
    expect(record.summary).not.toContain('No action was taken');
    expect(record.summary).toContain('- read_file invoices/1.md');
    expect(record.summary).toContain(`The last ${P.keepRecent} messages are shown in full below.`);
    expect(messages.length - record.replacedCount).toBe(P.keepRecent);
  });
});
