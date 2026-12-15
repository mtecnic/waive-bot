import { describe, expect, it } from 'vitest';
import type { TranscriptRecord } from '../../src/agent-host/contracts';
import { TranscriptStore } from '../../src/agent-host/transcriptStore';
import type { StreamEvent } from '../../src/shared/events';
import type { SessionView } from '../../src/shared/sessions';
import { emptyDisplay, emptyTurn, stepsOf, turnText, turnToolCalls } from '../../src/renderer/src/features/chat/model';
import type { AssistantMessage, ChatDisplay } from '../../src/renderer/src/features/chat/model';
import { applyTurnEvent, comparable, fromSessionView, reduceTurn } from '../../src/renderer/src/features/chat/reducer';

const TURN = 'turn-1';

function ids(prefix = 'n'): () => string {
  let n = 0;
  return () => `${prefix}-${String(++n)}`;
}

/** A display holding one user message and the empty block of its turn, as the store makes it on send. */
function started(text = 'do the thing', turnId = TURN): ChatDisplay {
  return { ...emptyDisplay(), messages: [{ role: 'user', id: 'u1', text }, emptyTurn('a1', turnId)] };
}

function feed(display: ChatDisplay, events: StreamEvent[], turnId = TURN, newId = ids()): ChatDisplay {
  return events.reduce((d, event) => applyTurnEvent(d, turnId, event, newId), display);
}

function lastTurn(display: ChatDisplay): AssistantMessage {
  const turns = display.messages.filter((m): m is AssistantMessage => m.role === 'assistant');
  const last = turns.at(-1);
  if (last === undefined) throw new Error('no turn');
  return last;
}

describe('one model call (a step)', () => {
  it('collects text, thinking and usage, and closes on step-end', () => {
    let turn = emptyTurn('a', TURN);
    for (const event of [
      { type: 'start', turnId: TURN, provider: 'ollama', model: 'qwen3:8b' },
      { type: 'reasoning-delta', text: 'hm ' },
      { type: 'reasoning-delta', text: 'ok' },
      { type: 'text-delta', text: 'Hel' },
      { type: 'text-delta', text: 'lo' },
      { type: 'usage', input: 12, cachedInput: 4, output: 7, reasoning: 2 },
      { type: 'step-end', step: 1, round: 1, reason: 'stop' },
    ] satisfies StreamEvent[]) {
      turn = reduceTurn(turn, event);
    }
    expect(stepsOf(turn)).toEqual([
      {
        kind: 'step',
        text: 'Hello',
        reasoning: 'hm ok',
        reasoningDone: true,
        toolCalls: [],
        usage: { input: 12, cachedInput: 4, output: 7, reasoning: 2 },
        finishReason: 'stop',
        servedBy: { provider: 'ollama', model: 'qwen3:8b' },
        closed: true,
      },
    ]);
    expect(turn.progress).toEqual({ step: 1, round: 1 });
    expect(turn.streaming).toBe(true);
  });

  it('keeps a turn as one block with one step per model call', () => {
    const display = feed(started(), [
      { type: 'start', turnId: TURN, provider: 'p', model: 'm' },
      { type: 'text-delta', text: 'Looking.' },
      { type: 'step-end', step: 1, round: 1, reason: 'tool-calls' },
      { type: 'start', turnId: TURN, provider: 'p', model: 'm' },
      { type: 'text-delta', text: 'Done.' },
      { type: 'step-end', step: 2, round: 1, reason: 'stop' },
      { type: 'finish', reason: 'stop' },
    ]);
    expect(display.messages).toHaveLength(2);
    expect(stepsOf(lastTurn(display)).map((s) => s.text)).toEqual(['Looking.', 'Done.']);
    expect(turnText(lastTurn(display))).toBe('Looking.\n\nDone.');
    expect(lastTurn(display)).toMatchObject({ streaming: false, finishReason: 'stop', progress: { step: 2, round: 1 } });
  });

  it('treats a second start before step-end as the same step being tried again', () => {
    const display = feed(started(), [
      { type: 'start', turnId: TURN, provider: 'a', model: 'one', attempt: 1 },
      { type: 'start', turnId: TURN, provider: 'a', model: 'one', attempt: 2 },
      { type: 'text-delta', text: 'hi' },
    ]);
    expect(stepsOf(lastTurn(display))).toHaveLength(1);
  });

  it('drops a step that was opened and never said anything when the turn finishes', () => {
    const display = feed(started(), [{ type: 'start', turnId: TURN, provider: 'a', model: 'one' }, { type: 'finish', reason: 'error' }]);
    expect(lastTurn(display).parts).toEqual([]);
  });
});

describe('P-121: who really answered', () => {
  it('records the answering model and marks it only when it is not the one asked', () => {
    const asked = feed(started(), [{ type: 'start', turnId: TURN, provider: 'ollama', model: 'qwen3:8b', requested: 'ollama/qwen3:8b' }]);
    expect(stepsOf(lastTurn(asked))[0]).toMatchObject({ servedBy: { provider: 'ollama', model: 'qwen3:8b' } });
    expect(stepsOf(lastTurn(asked))[0]?.requested).toBeUndefined();

    const backup = feed(started(), [{ type: 'start', turnId: TURN, provider: 'openai', model: 'gpt-4.1-mini', requested: 'ollama/qwen3:8b' }]);
    expect(stepsOf(lastTurn(backup))[0]).toMatchObject({
      servedBy: { provider: 'openai', model: 'gpt-4.1-mini' },
      requested: 'ollama/qwen3:8b',
    });
  });

  it('takes the marker away again when a retry is answered by the model that was asked', () => {
    const display = feed(started(), [
      { type: 'start', turnId: TURN, provider: 'b', model: 'two', requested: 'a/one' },
      { type: 'start', turnId: TURN, provider: 'a', model: 'one', requested: 'a/one' },
    ]);
    expect(stepsOf(lastTurn(display))[0]?.requested).toBeUndefined();
  });
});

describe('P-113: text-retract', () => {
  it('removes the whole text of the current step', () => {
    const display = feed(started(), [
      { type: 'text-delta', text: 'half an ans' },
      { type: 'text-retract', reason: 'retry' },
    ]);
    expect(turnText(lastTurn(display))).toBe('');
  });

  it('removes only the given number of characters', () => {
    const display = feed(started(), [
      { type: 'text-delta', text: 'I will read it. <tool_call>{"name":' },
      { type: 'text-retract', reason: 'tool-call-text', chars: 19 },
    ]);
    expect(turnText(lastTurn(display))).toBe('I will read it. ');
  });

  it('leaves earlier steps alone and reaches the step that just closed', () => {
    const display = feed(started(), [
      { type: 'text-delta', text: 'first' },
      { type: 'step-end', step: 1, round: 1, reason: 'tool-calls' },
      { type: 'text-delta', text: 'All files are updated.' },
      { type: 'step-end', step: 2, round: 1, reason: 'stop' },
      { type: 'text-retract', reason: 'claim', chars: 100 },
    ]);
    expect(stepsOf(lastTurn(display)).map((s) => s.text)).toEqual(['first', '']);
  });
});

describe('tool calls, runs and results', () => {
  const call: StreamEvent[] = [
    { type: 'tool-call-start', index: 0, id: 'c1', name: 'write_file' },
    { type: 'tool-call-delta', index: 0, argsText: '{"path":' },
    { type: 'tool-call-delta', index: 0, argsText: '"a.txt"}' },
    { type: 'tool-call-end', index: 0, id: 'c1', name: 'write_file', args: { path: 'a.txt' } },
    { type: 'step-end', step: 1, round: 1, reason: 'tool-calls' },
  ];

  it('assembles parallel calls by index', () => {
    const display = feed(started(), [
      { type: 'tool-call-start', index: 1, id: 'b', name: 'read_file' },
      { type: 'tool-call-start', index: 0, id: 'a', name: 'search_files' },
      { type: 'tool-call-delta', index: 0, argsText: '{"q":' },
      { type: 'tool-call-delta', index: 1, argsText: '{"path":"a.txt"}' },
      { type: 'tool-call-delta', index: 0, argsText: '"cats"}' },
      { type: 'tool-call-end', index: 0, id: 'a', name: 'search_files', args: { q: 'cats' } },
      { type: 'tool-call-end', index: 1, id: 'b', name: 'read_file', argsError: 'Unexpected end of JSON' },
    ]);
    expect(turnToolCalls(lastTurn(display))).toEqual([
      { index: 0, id: 'a', name: 'search_files', argsText: '{"q":"cats"}', args: { q: 'cats' }, done: true },
      { index: 1, id: 'b', name: 'read_file', argsText: '{"path":"a.txt"}', argsError: 'Unexpected end of JSON', done: true },
    ]);
  });

  it('joins waiting, running and the result to the call by its id', () => {
    let display = feed(started(), [...call, { type: 'tool-run', callId: 'c1', name: 'write_file', phase: 'waiting-approval', approvalId: 'ap-1', summary: 'Write a.txt' }]);
    expect(turnToolCalls(lastTurn(display))[0]).toMatchObject({ phase: 'waiting-approval', approvalId: 'ap-1', runSummary: 'Write a.txt' });

    display = feed(display, [{ type: 'tool-run', callId: 'c1', name: 'write_file', phase: 'running' }]);
    expect(turnToolCalls(lastTurn(display))[0]).toMatchObject({ phase: 'running' });

    display = feed(display, [
      {
        type: 'tool-result',
        callId: 'c1',
        name: 'write_file',
        ok: true,
        status: 'ok',
        summary: 'Wrote a.txt',
        preview: 'hello',
        ui: { kind: 'file', path: 'a.txt', change: 'created', bytes: 5 },
      },
    ]);
    const done = turnToolCalls(lastTurn(display))[0];
    expect(done?.result).toEqual({ ok: true, status: 'ok', summary: 'Wrote a.txt', preview: 'hello', ui: { kind: 'file', path: 'a.txt', change: 'created', bytes: 5 } });
    expect(done?.phase).toBeUndefined();
    // The request the call waited on stays named, so its card can still say how the owner answered it.
    expect(done?.approvalId).toBe('ap-1');
  });

  it('a call that was not allowed to run says so before its result arrives, and keeps the reason', () => {
    // Two calls wait in one step. The owner refuses the second; the first is still waiting, so no result is sent yet.
    let display = feed(started(), [
      { type: 'tool-call-end', index: 0, id: 'c1', name: 'web_fetch', args: { url: 'http://a.test/' } },
      { type: 'tool-call-end', index: 1, id: 'c2', name: 'web_fetch', args: { url: 'http://b.test/' } },
      { type: 'tool-run', callId: 'c1', name: 'web_fetch', phase: 'waiting-approval', approvalId: 'ap-1', summary: 'Read a.test' },
      { type: 'tool-run', callId: 'c2', name: 'web_fetch', phase: 'waiting-approval', approvalId: 'ap-2', summary: 'Read b.test' },
      { type: 'tool-run', callId: 'c2', name: 'web_fetch', phase: 'not-run', summary: 'Not done: you said no' },
    ]);
    const [first, second] = turnToolCalls(lastTurn(display));
    expect(first).toMatchObject({ phase: 'waiting-approval', approvalId: 'ap-1', runSummary: 'Read a.test' });
    expect(second).toMatchObject({ phase: 'not-run', approvalId: 'ap-2', runSummary: 'Not done: you said no' });
    expect(second?.result).toBeUndefined();

    // The result, when it comes with the rest of the step, takes over.
    display = feed(display, [{ type: 'tool-result', callId: 'c2', name: 'web_fetch', ok: false, status: 'denied', summary: 'Not done: you said no' }]);
    const settled = turnToolCalls(lastTurn(display))[1];
    expect(settled?.phase).toBeUndefined();
    expect(settled?.result).toMatchObject({ ok: false, status: 'denied' });
  });

  it('a call that runs without anybody being asked is never marked as waiting and names no request', () => {
    const display = feed(started(), [...call, { type: 'tool-run', callId: 'c1', name: 'write_file', phase: 'running', summary: 'Write a.txt' }]);
    const only = turnToolCalls(lastTurn(display))[0];
    expect(only).toMatchObject({ phase: 'running', runSummary: 'Write a.txt' });
    expect(only?.approvalId).toBeUndefined();
  });

  it('P-005: when a later step reuses a call id, each result goes to the call it belongs to', () => {
    // Small local models number their calls from zero again at every step.
    const display = feed(started(), [
      { type: 'tool-call-end', index: 0, id: 'call_0', name: 'read_file', args: { path: 'a.txt' } },
      { type: 'step-end', step: 1, round: 1, reason: 'tool-calls' },
      { type: 'tool-result', callId: 'call_0', name: 'read_file', ok: true, status: 'ok', summary: 'Read a.txt' },
      { type: 'tool-call-end', index: 0, id: 'call_0', name: 'read_file', args: { path: 'b.txt' } },
      { type: 'step-end', step: 2, round: 1, reason: 'tool-calls' },
      { type: 'tool-run', callId: 'call_0', name: 'read_file', phase: 'running' },
      { type: 'tool-result', callId: 'call_0', name: 'read_file', ok: false, status: 'error', summary: 'b.txt is missing' },
    ]);
    const calls = turnToolCalls(lastTurn(display));
    expect(calls.map((c) => c.result?.summary)).toEqual(['Read a.txt', 'b.txt is missing']);
  });

  it('gives a card to a call the page never saw being written', () => {
    const display = feed(started(), [
      { type: 'text-delta', text: 'ok' },
      { type: 'step-end', step: 1, round: 1, reason: 'stop' },
      { type: 'tool-result', callId: 'recovered', name: 'list_files', ok: true, status: 'ok', summary: 'Listed 3 files' },
    ]);
    expect(turnToolCalls(lastTurn(display))).toEqual([
      { index: 0, id: 'recovered', name: 'list_files', argsText: '', done: true, result: { ok: true, status: 'ok', summary: 'Listed 3 files' } },
    ]);
  });

  it('does not let a result of another turn in the same conversation land here', () => {
    const display = feed(started(), call);
    const other = applyTurnEvent(display, 'turn-0', { type: 'tool-result', callId: 'c1', name: 'write_file', ok: true, status: 'ok', summary: 'x' }, ids());
    expect(other).toBe(display);
  });
});

describe('P-052: what the app says is never mixed into what the model said', () => {
  it('keeps a status as its own part with its kind, and the model text untouched', () => {
    const display = feed(started(), [
      { type: 'text-delta', text: 'Working on it.' },
      { type: 'step-end', step: 1, round: 1, reason: 'tool-calls' },
      { type: 'status', kind: 'continuing', text: 'Continuing automatically, round 2 of 4.' },
      { type: 'text-delta', text: 'Finished.' },
    ]);
    const turn = lastTurn(display);
    expect(turn.parts.map((p) => p.kind)).toEqual(['step', 'status', 'step']);
    expect(turn.parts[1]).toEqual({ kind: 'status', statusKind: 'continuing', text: 'Continuing automatically, round 2 of 4.' });
    expect(turnText(turn)).toBe('Working on it.\n\nFinished.');
    expect(turnText(turn)).not.toContain('Continuing');
  });

  it('puts a retry notice above the attempt it announces', () => {
    const display = feed(started(), [
      { type: 'start', turnId: TURN, provider: 'a', model: 'one', attempt: 1 },
      { type: 'text-delta', text: 'par' },
      { type: 'text-retract', reason: 'retry' },
      { type: 'status', kind: 'retry', text: 'The model server is busy. Trying again, 1 of 3, in 2 s.' },
      { type: 'start', turnId: TURN, provider: 'a', model: 'one', attempt: 2 },
      { type: 'text-delta', text: 'whole answer' },
    ]);
    const turn = lastTurn(display);
    expect(turn.parts.map((p) => p.kind)).toEqual(['status', 'step']);
    expect(turnText(turn)).toBe('whole answer');
  });
});

describe('todo, plan, meter and the end of a turn', () => {
  it('keeps the newest to-do list and plan', () => {
    const display = feed(started(), [
      { type: 'todo', items: [{ id: '1', text: 'Read', status: 'done' }, { id: '2', text: 'Write', status: 'in_progress' }], deliverable: 'A summary' },
      { type: 'plan', steps: [{ n: 1, text: 'Read the file', status: 'pending' }], state: 'proposed' },
      { type: 'plan', steps: [{ n: 1, text: 'Read the file', status: 'in_progress' }], state: 'approved' },
    ]);
    expect(display.todo).toEqual({
      items: [{ id: '1', text: 'Read', status: 'done' }, { id: '2', text: 'Write', status: 'in_progress' }],
      deliverable: 'A summary',
    });
    expect(display.plan).toEqual({ steps: [{ n: 1, text: 'Read the file', status: 'in_progress' }], state: 'approved' });
  });

  it('records how the turn ended, with what is left and whether it can be continued', () => {
    const display = feed(started(), [
      { type: 'text-delta', text: 'So far so good.' },
      { type: 'step-end', step: 50, round: 4, reason: 'stop' },
      { type: 'turn-end', exit: 'max_iterations_forced_summary', outcome: 'paused', open: { done: 4, total: 7 }, reason: 'This task was paused before it was finished.', resumable: true },
      { type: 'finish', reason: 'stop' },
    ]);
    expect(lastTurn(display).end).toEqual({
      exit: 'max_iterations_forced_summary',
      outcome: 'paused',
      open: { done: 4, total: 7 },
      reason: 'This task was paused before it was finished.',
      resumable: true,
    });
    expect(lastTurn(display).streaming).toBe(false);
  });

  it('puts an error on the step it happened in, or on the turn when no step is open', () => {
    const inStep = feed(started(), [{ type: 'text-delta', text: 'x' }, { type: 'error', error: { kind: 'timeout', message: 'slow' } }]);
    expect(stepsOf(lastTurn(inStep))[0]?.error).toEqual({ kind: 'timeout', message: 'slow' });
    const whole = feed(started(), [{ type: 'error', error: { kind: 'auth', status: 401, message: 'bad key' } }, { type: 'finish', reason: 'error' }]);
    expect(lastTurn(whole).error).toEqual({ kind: 'auth', status: 401, message: 'bad key' });
    expect(lastTurn(whole).parts).toEqual([]);
  });

  it('ignores a meter event: the figures live beside the conversation, not in it', () => {
    const display = started();
    const limits = { perTaskCostUsd: 1, perDayCostUsd: 5, perTaskTokens: 1, perDayTokens: 1, maxWorkers: 1, maxDepth: 1, maxRetries: 1, stepBudget: 1, extraRounds: { chat: 3, scheduled: 1, subagent: 0 } };
    const totals = { input: 1, output: 1, costKnown: false, calls: 1 };
    expect(applyTurnEvent(display, TURN, { type: 'meter', snapshot: { task: totals, bot: totals, day: totals, limits } }, ids())).toBe(display);
  });
});

describe('steer-injected', () => {
  it('moves the waiting message into the conversation at the point the model reads it', () => {
    const base: ChatDisplay = { ...started(), queuedSteers: [{ id: 'q1', turnId: TURN, text: 'use the blue logo' }] };
    const display = feed(base, [
      { type: 'text-delta', text: 'Drafting.' },
      { type: 'step-end', step: 1, round: 1, reason: 'tool-calls' },
      { type: 'steer-injected', text: 'use the blue logo' },
      { type: 'text-delta', text: 'Blue it is.' },
      { type: 'finish', reason: 'stop' },
    ]);
    expect(display.queuedSteers).toEqual([]);
    expect(display.messages.map((m) => (m.role === 'user' ? `user:${m.text}:${String(m.steered === true)}` : `bot:${turnText(m)}`))).toEqual([
      'user:do the thing:false',
      'bot:Drafting.',
      'user:use the blue logo:true',
      'bot:Blue it is.',
    ]);
    // Both blocks belong to the one turn; only the newest is still live while it runs.
    const turns = display.messages.filter((m): m is AssistantMessage => m.role === 'assistant');
    expect(turns.map((t) => t.turnId)).toEqual([TURN, TURN]);
    expect(turns.map((t) => t.streaming)).toEqual([false, false]);
  });

  it('marks what was still waiting as missed when the turn ends first', () => {
    const base: ChatDisplay = { ...started(), queuedSteers: [{ id: 'q1', turnId: TURN, text: 'too late' }] };
    const display = feed(base, [{ type: 'finish', reason: 'stop' }]);
    expect(display.queuedSteers).toEqual([{ id: 'q1', turnId: TURN, text: 'too late', missed: true }]);
  });
});

describe('a conversation looks the same after a reload', () => {
  /**
   * One scripted turn, told twice: as the events the page receives live, and
   * as the records the host writes to disk at the same moments.
   */
  function script(): { events: StreamEvent[]; records: TranscriptRecord[] } {
    let n = 0;
    const base = () => ({ id: `r${String(++n)}`, turnId: TURN, at: '2026-01-01T00:00:00.000Z' });
    const events: StreamEvent[] = [];
    const records: TranscriptRecord[] = [{ ...base(), kind: 'user', content: 'tidy the notes' }];

    events.push(
      { type: 'status', kind: 'retry', text: 'The model server is busy. Trying again, 1 of 3, in 2 s.' },
      { type: 'start', turnId: TURN, provider: 'ollama', model: 'qwen3:8b', requested: 'ollama/qwen3:8b' },
      { type: 'reasoning-delta', text: 'think' },
      { type: 'text-delta', text: 'I will read the notes first.' },
      { type: 'tool-call-start', index: 0, id: 'call_0', name: 'read_file' },
      { type: 'tool-call-delta', index: 0, argsText: '{"path":"notes.md"}' },
      { type: 'tool-call-end', index: 0, id: 'call_0', name: 'read_file', args: { path: 'notes.md' } },
      { type: 'usage', input: 100, output: 20 },
      { type: 'step-end', step: 1, round: 1, reason: 'tool-calls' },
      { type: 'tool-run', callId: 'call_0', name: 'read_file', phase: 'running' },
      { type: 'tool-result', callId: 'call_0', name: 'read_file', ok: true, status: 'ok', summary: 'Read notes.md', preview: '# Notes' },
    );
    records.push(
      { ...base(), kind: 'status', statusKind: 'retry', text: 'The model server is busy. Trying again, 1 of 3, in 2 s.' },
      {
        ...base(),
        kind: 'assistant',
        model: 'ollama/qwen3:8b',
        servedBy: { provider: 'ollama', model: 'qwen3:8b' },
        content: 'I will read the notes first.',
        toolCalls: [{ id: 'call_0', name: 'read_file', args: { path: 'notes.md' }, argsText: '{"path":"notes.md"}' }],
        finish: 'tool-calls',
        usage: { input: 100, output: 20 },
      },
      { ...base(), kind: 'tool', callId: 'call_0', name: 'read_file', ok: true, status: 'ok', modelText: '# Notes', summary: 'Read notes.md', preview: '# Notes' },
    );

    events.push({ type: 'steer-injected', text: 'keep the headings' });
    records.push({ ...base(), kind: 'user', content: 'keep the headings', steered: true });

    events.push(
      { type: 'start', turnId: TURN, provider: 'ollama', model: 'qwen3:8b', requested: 'ollama/qwen3:8b' },
      { type: 'tool-call-end', index: 0, id: 'call_0', name: 'write_file', args: { path: 'notes.md', content: 'x' } },
      { type: 'usage', input: 150, cachedInput: 100, output: 30 },
      { type: 'step-end', step: 2, round: 1, reason: 'tool-calls' },
      {
        type: 'tool-result',
        callId: 'call_0',
        name: 'write_file',
        ok: true,
        status: 'ok',
        summary: 'Wrote notes.md',
        ui: { kind: 'file', path: 'notes.md', change: 'modified', bytes: 1 },
      },
      { type: 'status', kind: 'report', text: 'This task was paused before it was finished.\n1 file changed.' },
      { type: 'turn-end', exit: 'max_iterations_forced_summary', outcome: 'paused', open: { done: 1, total: 3 }, reason: 'paused', resumable: true },
      { type: 'finish', reason: 'stop' },
    );
    records.push(
      {
        ...base(),
        kind: 'assistant',
        model: 'ollama/qwen3:8b',
        servedBy: { provider: 'ollama', model: 'qwen3:8b' },
        content: '',
        toolCalls: [{ id: 'call_0', name: 'write_file', args: { path: 'notes.md', content: 'x' } }],
        finish: 'tool-calls',
        usage: { input: 150, cachedInput: 100, output: 30 },
      },
      {
        ...base(),
        kind: 'tool',
        callId: 'call_0',
        name: 'write_file',
        ok: true,
        status: 'ok',
        modelText: 'ok',
        summary: 'Wrote notes.md',
        ui: { kind: 'file', path: 'notes.md', change: 'modified', bytes: 1 },
      },
      { ...base(), kind: 'status', statusKind: 'report', text: 'This task was paused before it was finished.\n1 file changed.' },
      { ...base(), kind: 'turn-end', exit: 'max_iterations_forced_summary', outcome: 'paused', open: { done: 1, total: 3 } },
    );
    return { events, records };
  }

  it('events applied live give the same items as the stored conversation built from them', () => {
    const { events, records } = script();
    const live = feed(started('tidy the notes'), events);
    const view = new TranscriptStore('/nowhere').toSessionView('s1', records);
    expect(view.paused).toBeDefined();
    const reloaded = fromSessionView(view);

    expect(comparable(reloaded)).toEqual(comparable(live));
    // And the comparison is not vacuous: the picture has the parts that matter.
    expect(reloaded.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(turnToolCalls(lastTurn(reloaded))[0]?.result?.ui).toEqual({ kind: 'file', path: 'notes.md', change: 'modified', bytes: 1 });
    expect(lastTurn(reloaded).end).toMatchObject({ outcome: 'paused', open: { done: 1, total: 3 }, resumable: true });
  });

  it('notices a difference in content', () => {
    const { events, records } = script();
    const live = feed(started('tidy the notes'), events);
    const changed = records.map((r) => (r.kind === 'tool' && r.name === 'write_file' ? { ...r, summary: 'Wrote other.md' } : r));
    const reloaded = fromSessionView(new TranscriptStore('/nowhere').toSessionView('s1', changed));
    expect(comparable(reloaded)).not.toEqual(comparable(live));
  });

  it('builds blocks from a stored conversation: a continued task starts a new one, and only the newest ending can be continued', () => {
    const view: SessionView = {
      id: 's',
      botId: 'assistant',
      title: 't',
      controls: { permissionMode: 'ask', thinking: 'auto' },
      items: [
        { type: 'user', id: 'u', text: 'go', images: 2 },
        { type: 'assistant', id: 'a1', turnId: 't1', text: 'one', toolCalls: [] },
        { type: 'turnEnd', id: 'e1', exit: 'round_end', outcome: 'paused', open: { done: 1, total: 2 } },
        { type: 'assistant', id: 'a2', turnId: 't2', text: 'two', toolCalls: [] },
        { type: 'turnEnd', id: 'e2', exit: 'budget_stop', outcome: 'paused' },
      ],
      todo: [{ id: '1', text: 'x', status: 'pending' }],
      paused: { exit: 'budget_stop', reason: 'The daily limit of $5 was reached.' },
    };
    const display = fromSessionView(view);
    expect(display.messages).toHaveLength(3);
    expect(display.messages[0]).toMatchObject({ role: 'user', images: 2 });
    const [first, second] = display.messages.filter((m): m is AssistantMessage => m.role === 'assistant');
    expect(first).toMatchObject({ turnId: 't1', streaming: false, end: { exit: 'round_end', resumable: false } });
    expect(second).toMatchObject({ turnId: 't2', end: { exit: 'budget_stop', resumable: true, reason: 'The daily limit of $5 was reached.' } });
    expect(display.todo).toEqual({ items: [{ id: '1', text: 'x', status: 'pending' }] });
  });

  it('does not offer to continue once something was said after the pause', () => {
    const display = fromSessionView({
      id: 's',
      botId: 'assistant',
      title: 't',
      controls: { permissionMode: 'ask', thinking: 'auto' },
      items: [
        { type: 'user', id: 'u', text: 'go' },
        { type: 'turnEnd', id: 'e1', exit: 'round_end', outcome: 'paused' },
        { type: 'user', id: 'u2', text: 'never mind' },
      ],
      paused: { exit: 'round_end' },
    });
    const turn = display.messages.find((m): m is AssistantMessage => m.role === 'assistant');
    expect(turn?.end?.resumable).toBe(false);
  });
});

describe('group chats: every bot speaks under its own name', () => {
  const SALES = { botId: 'sales', name: 'Sales' };
  const BOOKS = { botId: 'books', name: 'Books' };
  const say = (display: ChatDisplay, speaker: { botId: string; name: string } | undefined, events: StreamEvent[], newId: () => string): ChatDisplay =>
    events.reduce((d, event) => applyTurnEvent(d, TURN, event, newId, speaker), display);
  const turns = (display: ChatDisplay): AssistantMessage[] => display.messages.filter((m): m is AssistantMessage => m.role === 'assistant');

  it('gives the empty block to the first speaker and starts a new block when another bot begins', () => {
    const newId = ids();
    let display = say(started(), SALES, [{ type: 'text-delta', text: 'Up 4 %.' }, { type: 'step-end', step: 1, round: 1, reason: 'stop' }], newId);
    expect(turns(display).map((turn) => [turn.speaker?.botId, turnText(turn)])).toEqual([['sales', 'Up 4 %.']]);
    display = say(display, BOOKS, [{ type: 'text-delta', text: 'Costs ' }, { type: 'text-delta', text: 'are flat.' }], newId);
    display = say(display, SALES, [{ type: 'text-delta', text: 'Agreed.' }], newId);
    expect(turns(display).map((turn) => [turn.speaker?.name, turnText(turn), turn.streaming])).toEqual([['Sales', 'Up 4 %.', false], ['Books', 'Costs are flat.', false], ['Sales', 'Agreed.', true]]);
    // One turn all along: Stop and the ending belong to all of it.
    expect(turns(display).map((turn) => turn.turnId)).toEqual([TURN, TURN, TURN]);
    display = say(display, SALES, [{ type: 'turn-end', exit: 'completed', outcome: 'done', resumable: false }, { type: 'finish', reason: 'stop' }], newId);
    expect(turns(display).at(-1)).toMatchObject({ streaming: false, end: { outcome: 'done' } });
    expect(turns(display)).toHaveLength(3);
  });

  it('closes what the bot before was writing when the next one starts, and an event without a speaker joins the newest block', () => {
    const newId = ids();
    let display = say(started(), SALES, [{ type: 'text-delta', text: 'Half a thou' }], newId);
    display = say(display, BOOKS, [{ type: 'text-delta', text: 'My turn.' }], newId);
    const [first, second] = turns(display);
    expect(stepsOf(first as AssistantMessage)[0]).toMatchObject({ text: 'Half a thou', closed: true });
    expect(second?.speaker).toEqual(BOOKS);
    display = say(display, undefined, [{ type: 'text-delta', text: ' Still me.' }], newId);
    expect(turns(display).map((turn) => turnText(turn))).toEqual(['Half a thou', 'My turn. Still me.']);
  });

  it('an ordinary chat is untouched: no speaker, no extra block', () => {
    const display = feed(started(), [{ type: 'text-delta', text: 'Hello.' }, { type: 'finish', reason: 'stop' }]);
    expect(turns(display)).toHaveLength(1);
    expect(turns(display)[0]).not.toHaveProperty('speaker');
    expect(comparable(display)).toEqual(comparable(feed(started(), [{ type: 'text-delta', text: 'Hello.' }, { type: 'finish', reason: 'stop' }])));
  });

  it('a stored group conversation looks as it did while it ran', () => {
    const view: SessionView = {
      id: 'group-1',
      botId: 'sales',
      title: 'Numbers',
      controls: { permissionMode: 'ask', thinking: 'auto' },
      items: [
        { type: 'user', id: 'u1', text: 'do the thing' },
        { type: 'assistant', id: 'a1', turnId: 't-sales', text: 'Up 4 %.', toolCalls: [], finishReason: 'stop', speaker: SALES },
        { type: 'assistant', id: 'a2', turnId: 't-books', text: 'Costs are flat.', toolCalls: [], finishReason: 'stop', speaker: BOOKS },
        { type: 'assistant', id: 'a3', turnId: 't-books', text: 'And one more thing.', toolCalls: [], finishReason: 'stop', speaker: BOOKS },
        { type: 'turnEnd', id: 'e1', exit: 'completed', outcome: 'done' },
      ],
    };
    const stored = fromSessionView(view);
    expect(turns(stored).map((turn) => [turn.speaker?.botId, stepsOf(turn).map((step) => step.text)])).toEqual([['sales', ['Up 4 %.']], ['books', ['Costs are flat.', 'And one more thing.']]]);

    const newId = ids();
    let live = say(started(), SALES, [{ type: 'text-delta', text: 'Up 4 %.' }, { type: 'step-end', step: 1, round: 1, reason: 'stop' }], newId);
    live = say(live, BOOKS, [{ type: 'text-delta', text: 'Costs are flat.' }, { type: 'step-end', step: 1, round: 1, reason: 'stop' }, { type: 'text-delta', text: 'And one more thing.' }, { type: 'step-end', step: 2, round: 1, reason: 'stop' }], newId);
    live = say(live, BOOKS, [{ type: 'turn-end', exit: 'completed', outcome: 'done', resumable: false }, { type: 'finish', reason: 'stop' }], newId);
    const speakers = (display: ChatDisplay): unknown => (comparable(display) as { messages: { speaker?: string }[] }).messages.map((m) => m.speaker ?? null);
    expect(speakers(stored)).toEqual(speakers(live));
    expect(speakers(live)).toEqual([null, 'sales', 'books']);
  });
});
